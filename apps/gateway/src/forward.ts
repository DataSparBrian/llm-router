import {
  HEADER,
  droppedFieldsHeader,
  errorResponse,
  sseErrorEvent,
  type ChatRequest,
  type DroppedField,
  type ErrorReason,
  type GatewayConfig,
  type LogFields,
  type Logger,
  type UnsupportedFieldRule,
  type UpstreamClass,
} from "@llm-router/contracts";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import { isLoopback, parseOrigin } from "@llm-router/spin-support/origin";
import { isEventStream, watchSse, type StreamOutcome } from "@llm-router/spin-support/sse";
import { adapterFor } from "./adapters/index.ts";
import type { Adapter, AdapterContext } from "./adapters/types.ts";

export type Timeouts = { headersMs: number; idleMs: number; totalMs: number };

export type ForwardInput = {
  tier: string;
  body: ChatRequest;
  requestId: string;
  traceId?: string;
  startedAt: number;
  unsupportedFields?: UnsupportedFieldRule; // absent: drop
};

export type ForwardDeps = {
  config: GatewayConfig;
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  timeouts: Timeouts;
  log: Logger;
  now: () => number;
};

type Upstream = { url: string; init: RequestInit; adapter: Adapter; dropped: DroppedField[] };

function logBase(input: ForwardInput): Pick<LogFields, "requestId" | "traceId"> {
  return input.traceId === undefined
    ? { requestId: input.requestId }
    : { requestId: input.requestId, traceId: input.traceId };
}

function successHeaders(
  requestId: string,
  contentType: string,
  dropped: DroppedField[],
): Record<string, string> {
  return {
    "content-type": contentType,
    [HEADER.requestId]: requestId,
    [HEADER.reason]: "FORWARDED",
    ...(dropped.length === 0 ? {} : { [HEADER.dropped]: droppedFieldsHeader(dropped) }),
  };
}

// A refused key, unpaid account, missing permission or unknown model: every request to the tier
// would fail the same way, whatever the client sent.
const ACCOUNT_STATUSES = new Set([401, 402, 403, 404]);

// Why a provider call failed, for the router's tier health (M6 plan D2, ADR 0023). A failure after
// the provider's headers carries no class: it does not count against the tier.
function statusClass(status: number): UpstreamClass {
  if (status === 429) return "rate";
  if (status >= 500) return "server";
  if (ACCOUNT_STATUSES.has(status)) return "account";
  return "client";
}

function failure(
  input: ForwardInput,
  deps: ForwardDeps,
  reason: ErrorReason,
  upstream?: UpstreamClass,
): Response {
  const response = errorResponse(reason, input.requestId);
  if (upstream !== undefined) response.headers.set(HEADER.upstream, upstream);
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

function adapterContext(input: ForwardInput, deps: ForwardDeps): AdapterContext {
  return {
    nowS: Math.floor(deps.now() / 1000),
    onUnknownStop: () => {
      deps.log.error({ ...logBase(input), event: "stop_reason_unknown", tier: input.tier });
    },
  };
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

  let key: string | undefined;
  if (tier.api_key_variable !== undefined) {
    // A key is sent only over https, or plain http to this machine (local testing).
    if (!origin.startsWith("https://") && !isLoopback(origin)) return "CONFIG_INVALID";
    key = deps.getVariable(tier.api_key_variable) ?? "";
    if (key === "") return "CONFIG_INVALID"; // fail closed (ADR 0007)
  }

  const adapter = adapterFor(tier.adapter);
  const request = adapter.request(input.body, tier, key);
  if (request === "UNSUPPORTED_REQUEST") return request;
  if (request.dropped.length > 0 && input.unsupportedFields === "refuse") {
    return "UNSUPPORTED_REQUEST";
  }
  return {
    adapter,
    dropped: request.dropped,
    url: `${origin.replace(/\/+$/, "")}${request.path}`,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HEADER.requestId]: input.requestId,
        ...request.headers,
      },
      body: request.body,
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
    return failure(input, deps, "UPSTREAM_ERROR", "connect");
  }
  if (response === TIMED_OUT) {
    discardWhenLate(pending);
    return failure(input, deps, "UPSTREAM_ERROR", "timeout");
  }
  if (!response.ok) {
    discard(response);
    return failure(input, deps, "UPSTREAM_ERROR", statusClass(response.status));
  }
  if (response.body === null || !isEventStream(response.headers.get("content-type"))) {
    discard(response);
    return failure(input, deps, "UPSTREAM_ERROR", "server");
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
      ...(outcome === "client_cancelled" ? {} : { reason: "UPSTREAM_ERROR" as const }),
      status: 200,
      durationMs: deps.now() - input.startedAt,
    });
  };
  const translate = upstream.adapter.events?.(adapterContext(input, deps));
  const body = watchSse(response.body, {
    idleMs: deps.timeouts.idleMs,
    errorEvent: sseErrorEvent("UPSTREAM_ERROR", input.requestId),
    upstreamErrorEvent: "replace",
    onEnd,
    ...(translate === undefined ? {} : { translate }),
  });
  return new Response(body, {
    status: 200,
    headers: {
      ...successHeaders(input.requestId, "text/event-stream", upstream.dropped),
      "cache-control": "no-cache",
    },
  });
}

// A complete answer: headers and body together within totalMs of the start. headersMs does not
// apply: a provider may send its headers only once the whole answer is ready.
async function forwardComplete(
  input: ForwardInput,
  deps: ForwardDeps,
  upstream: Upstream,
): Promise<Response> {
  const started = deps.now();
  const pending = deps.fetch(upstream.url, upstream.init);
  let response: Response | typeof TIMED_OUT;
  try {
    response = await withDeadline(pending, deps.timeouts.totalMs);
  } catch {
    return failure(input, deps, "UPSTREAM_ERROR", "connect");
  }
  if (response === TIMED_OUT) {
    discardWhenLate(pending);
    return failure(input, deps, "UPSTREAM_ERROR", "timeout");
  }
  if (!response.ok) {
    discard(response);
    return failure(input, deps, "UPSTREAM_ERROR", statusClass(response.status));
  }
  let text: string | typeof TIMED_OUT;
  const remainingMs = Math.max(deps.timeouts.totalMs - (deps.now() - started), 1);
  try {
    text = await withDeadline(response.text(), remainingMs);
  } catch {
    return failure(input, deps, "UPSTREAM_ERROR");
  }
  if (text === TIMED_OUT) {
    // The late body is being read by text(), which locks it; it ends with the instance.
    return failure(input, deps, "UPSTREAM_ERROR");
  }
  const answer = upstream.adapter.complete(text, adapterContext(input, deps));
  if (answer === undefined) return failure(input, deps, "UPSTREAM_ERROR");

  completed(input, deps);
  return new Response(answer, {
    status: 200,
    headers: successHeaders(input.requestId, "application/json", upstream.dropped),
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
