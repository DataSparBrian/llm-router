import {
  HEADER,
  errorResponse,
  type ChatRequest,
  type ErrorReason,
  type GatewayConfig,
  type LogFields,
  type Logger,
} from "@llm-router/contracts";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import { isEventStream, watchSse, type StreamOutcome } from "./stream.ts";

export type Timeouts = { headersMs: number; idleMs: number; totalMs: number };

export type ForwardInput = {
  tier: string;
  body: ChatRequest;
  requestId: string;
  traceId?: string;
  startedAt: number;
};

export type ForwardDeps = {
  config: GatewayConfig;
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  timeouts: Timeouts;
  log: Logger;
  now: () => number;
};

type Upstream = { url: string; init: RequestInit };

// Origins only (scheme, host, optional port), so a variable cannot smuggle in a path or query.
export function parseOrigin(value: string | null): string | undefined {
  if (value === null || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const isHttp = url.protocol === "http:" || url.protocol === "https:";
  const originOnly =
    url.pathname === "/" && url.search === "" && url.hash === "" && url.username === "";
  if (!isHttp || !originOnly || value.includes("?") || value.includes("#")) return undefined;
  return url.origin;
}

export function upstreamUrl(origin: string, basePath: string): string {
  const base = basePath.replace(/\/+$/, "");
  return `${origin.replace(/\/+$/, "")}${base}/chat/completions`;
}

function logBase(input: ForwardInput): Pick<LogFields, "requestId" | "traceId"> {
  return input.traceId === undefined
    ? { requestId: input.requestId }
    : { requestId: input.requestId, traceId: input.traceId };
}

function successHeaders(requestId: string, contentType: string): Record<string, string> {
  return {
    "content-type": contentType,
    [HEADER.requestId]: requestId,
    [HEADER.reason]: "FORWARDED",
  };
}

function failure(input: ForwardInput, deps: ForwardDeps, reason: ErrorReason): Response {
  const response = errorResponse(reason, input.requestId);
  deps.log.error({
    ...logBase(input),
    event: "request_failed",
    tier: input.tier,
    reason,
    status: response.status,
    durationMs: deps.now() - input.startedAt,
  });
  return response;
}

function completed(input: ForwardInput, deps: ForwardDeps): void {
  deps.log.info({
    ...logBase(input),
    event: "request_completed",
    tier: input.tier,
    reason: "FORWARDED",
    status: 200,
    durationMs: deps.now() - input.startedAt,
  });
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

// If the deadline wins the race, the fetch may still answer later; its body is then dropped.
function discardWhenLate(pending: Promise<Response>): void {
  pending.then(discard, () => undefined);
}

function buildUpstream(input: ForwardInput, deps: ForwardDeps): Upstream | ErrorReason {
  if (!Object.hasOwn(deps.config.tiers, input.tier)) return "UNKNOWN_TIER";
  const tier = deps.config.tiers[input.tier];
  if (tier === undefined) return "UNKNOWN_TIER";

  const origin = parseOrigin(deps.getVariable(tier.origin_variable));
  if (origin === undefined) return "CONFIG_INVALID";

  const headers: Record<string, string> = {
    "content-type": "application/json",
    [HEADER.requestId]: input.requestId,
  };
  if (tier.api_key_variable !== undefined) {
    const key = deps.getVariable(tier.api_key_variable);
    if (key === null || key === "") return "CONFIG_INVALID"; // fail closed (ADR 0007)
    headers.authorization = `Bearer ${key}`;
  }

  return {
    url: upstreamUrl(origin, tier.base_path),
    init: {
      method: "POST",
      headers,
      body: JSON.stringify({ ...input.body, model: tier.model }),
    },
  };
}

async function forwardStream(
  input: ForwardInput,
  deps: ForwardDeps,
  upstream: Upstream,
): Promise<Response> {
  const pending = deps.fetch(upstream.url, upstream.init);
  let response: Response | typeof TIMED_OUT;
  try {
    response = await withDeadline(pending, deps.timeouts.headersMs);
  } catch {
    return failure(input, deps, "UPSTREAM_ERROR");
  }
  if (response === TIMED_OUT) {
    discardWhenLate(pending);
    return failure(input, deps, "UPSTREAM_ERROR");
  }
  if (
    !response.ok ||
    response.body === null ||
    !isEventStream(response.headers.get("content-type"))
  ) {
    discard(response);
    return failure(input, deps, "UPSTREAM_ERROR");
  }

  const onEnd = (outcome: StreamOutcome) => {
    if (outcome === "completed") {
      completed(input, deps);
      return;
    }
    deps.log.error({
      ...logBase(input),
      event: "request_failed",
      tier: input.tier,
      ...(outcome === "upstream_error" ? { reason: "UPSTREAM_ERROR" as const } : {}),
      status: 200,
      durationMs: deps.now() - input.startedAt,
    });
  };
  const body = watchSse(response.body, {
    idleMs: deps.timeouts.idleMs,
    requestId: input.requestId,
    onEnd,
  });
  return new Response(body, {
    status: 200,
    headers: {
      ...successHeaders(input.requestId, "text/event-stream"),
      "cache-control": "no-cache",
    },
  });
}

async function readWholeBody(pending: Promise<Response>): Promise<string | undefined> {
  const response = await pending;
  if (!response.ok) {
    discard(response);
    return undefined;
  }
  return response.text();
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}

async function forwardComplete(
  input: ForwardInput,
  deps: ForwardDeps,
  upstream: Upstream,
): Promise<Response> {
  const pending = deps.fetch(upstream.url, upstream.init);
  let text: string | undefined | typeof TIMED_OUT;
  try {
    text = await withDeadline(readWholeBody(pending), deps.timeouts.totalMs);
  } catch {
    return failure(input, deps, "UPSTREAM_ERROR");
  }
  if (text === TIMED_OUT) {
    discardWhenLate(pending);
    return failure(input, deps, "UPSTREAM_ERROR");
  }
  if (text === undefined || !isJsonObject(text)) return failure(input, deps, "UPSTREAM_ERROR");

  completed(input, deps);
  return new Response(text, {
    status: 200,
    headers: successHeaders(input.requestId, "application/json"),
  });
}

// Sends one chat request to the provider behind a tier. Provider error bodies are never
// relayed; every failure becomes a fixed error body with a reason code.
export async function forward(input: ForwardInput, deps: ForwardDeps): Promise<Response> {
  const upstream = buildUpstream(input, deps);
  if (typeof upstream === "string") return failure(input, deps, upstream);

  deps.log.info({ ...logBase(input), event: "upstream_started", tier: input.tier });
  return input.body.stream === true
    ? forwardStream(input, deps, upstream)
    : forwardComplete(input, deps, upstream);
}
