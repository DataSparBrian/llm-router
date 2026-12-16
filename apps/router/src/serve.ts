import {
  ASSERTION_HEADER,
  HEADER,
  errorResponse,
  sseErrorEvent,
  type ChatRequest,
  type ErrorReason,
  type LogFields,
  type Logger,
  type ReasonCode,
} from "@llm-router/contracts";
import { sha256Base64url, signAssertion } from "@llm-router/auth/assertion";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import { isJsonObject } from "@llm-router/spin-support/json";
import { isEventStream, watchSse, type StreamOutcome } from "@llm-router/spin-support/sse";

export type Timeouts = { headersMs: number; idleMs: number; totalMs: number };

export type ServeInput = {
  requestId: string;
  traceId?: string;
  tier: string;
  reason: ReasonCode; // the routing decision's reason, sent on success
  body: ChatRequest;
  startedAt: number;
};

// What the router signs each gateway request with (ADR 0016).
export type AssertionSigning = { kid: string; key: CryptoKey; audience: string; region: string };

export type ServeDeps = {
  gatewayOrigin: string;
  assertion: AssertionSigning;
  fetch: typeof fetch;
  timeouts: Timeouts;
  log: Logger;
  now: () => number;
  // Called once when the request is over: when a complete answer or an error has been produced,
  // or, for a stream, after its last event. Used to release the quota slot (ADR 0018).
  onFinished?: () => void;
};

const encoder = new TextEncoder();

type Outcome = { ok: true; text: string } | { ok: false; reason: ErrorReason };

function logBase(input: ServeInput): Pick<LogFields, "requestId" | "traceId" | "tier"> {
  return input.traceId === undefined
    ? { requestId: input.requestId, tier: input.tier }
    : { requestId: input.requestId, traceId: input.traceId, tier: input.tier };
}

function failure(input: ServeInput, deps: ServeDeps, reason: ErrorReason): Response {
  deps.onFinished?.();
  const response = errorResponse(reason, input.requestId);
  deps.log.error({
    ...logBase(input),
    event: "request_failed",
    reason,
    status: response.status,
    durationMs: deps.now() - input.startedAt,
  });
  return response;
}

function completed(input: ServeInput, deps: ServeDeps): void {
  deps.log.info({
    ...logBase(input),
    event: "request_completed",
    reason: input.reason,
    status: 200,
    durationMs: deps.now() - input.startedAt,
  });
}

function successHeaders(input: ServeInput, contentType: string): Record<string, string> {
  return {
    "content-type": contentType,
    [HEADER.requestId]: input.requestId,
    [HEADER.tier]: input.tier,
    [HEADER.reason]: input.reason,
  };
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

function discardWhenLate(pending: Promise<Response>): void {
  pending.then(discard, () => undefined);
}

// The gateway's own UPSTREAM_ERROR is passed on; any other gateway failure is GATEWAY_ERROR.
function reasonForGatewayStatus(response: Response): ErrorReason {
  const upstream =
    response.status === 502 && response.headers.get(HEADER.reason) === "UPSTREAM_ERROR";
  return upstream ? "UPSTREAM_ERROR" : "GATEWAY_ERROR";
}

async function serveStream(
  input: ServeInput,
  deps: ServeDeps,
  pending: Promise<Response>,
): Promise<Response> {
  let response: Response | typeof TIMED_OUT;
  try {
    response = await withDeadline(pending, deps.timeouts.headersMs);
  } catch {
    return failure(input, deps, "GATEWAY_UNAVAILABLE");
  }
  if (response === TIMED_OUT) {
    discardWhenLate(pending);
    return failure(input, deps, "GATEWAY_UNAVAILABLE");
  }
  if (!response.ok) {
    discard(response);
    return failure(input, deps, reasonForGatewayStatus(response));
  }
  if (response.body === null || !isEventStream(response.headers.get("content-type"))) {
    discard(response);
    return failure(input, deps, "GATEWAY_ERROR");
  }

  const onEnd = (outcome: StreamOutcome) => {
    // The stream has already sent its last event and closed when this runs.
    deps.onFinished?.();
    if (outcome === "completed") {
      completed(input, deps);
      return;
    }
    // The gateway's event always carries UPSTREAM_ERROR; the router's own carries
    // GATEWAY_UNAVAILABLE; a client that went away has no reason.
    const reasons = {
      ended_with_error_event: "UPSTREAM_ERROR",
      upstream_error: "GATEWAY_UNAVAILABLE",
      client_cancelled: undefined,
    } as const;
    const reason = reasons[outcome];
    deps.log.error({
      ...logBase(input),
      event: "request_failed",
      ...(reason === undefined ? {} : { reason }),
      status: 200,
      durationMs: deps.now() - input.startedAt,
    });
  };
  // The gateway ends a failed stream with its own error event; the router adds one only when
  // the gateway's stream itself breaks or goes quiet.
  const body = watchSse(response.body, {
    idleMs: deps.timeouts.idleMs,
    errorEvent: sseErrorEvent("GATEWAY_UNAVAILABLE", input.requestId),
    upstreamErrorEvent: "end",
    onEnd,
  });
  return new Response(body, {
    status: 200,
    headers: { ...successHeaders(input, "text/event-stream"), "cache-control": "no-cache" },
  });
}

async function readComplete(pending: Promise<Response>): Promise<Outcome> {
  let response: Response;
  try {
    response = await pending;
  } catch {
    return { ok: false, reason: "GATEWAY_UNAVAILABLE" };
  }
  if (!response.ok) {
    discard(response);
    return { ok: false, reason: reasonForGatewayStatus(response) };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false, reason: "GATEWAY_UNAVAILABLE" };
  }
  return isJsonObject(text) ? { ok: true, text } : { ok: false, reason: "GATEWAY_ERROR" };
}

async function serveComplete(
  input: ServeInput,
  deps: ServeDeps,
  pending: Promise<Response>,
): Promise<Response> {
  const outcome = await withDeadline(readComplete(pending), deps.timeouts.totalMs);
  if (outcome === TIMED_OUT) {
    // The late body is being read by text(), which locks it; it ends with the instance.
    return failure(input, deps, "GATEWAY_UNAVAILABLE");
  }
  if (!outcome.ok) return failure(input, deps, outcome.reason);
  deps.onFinished?.();
  completed(input, deps);
  return new Response(outcome.text, {
    status: 200,
    headers: successHeaders(input, "application/json"),
  });
}

// Phase 5: sends the request to the gateway for the chosen tier and relays the answer.
// Gateway error bodies are never relayed; the router answers with its own fixed error body.
// Each request carries an HMAC assertion over its method, path, request id, audience, region and
// body hash (ADR 0016); the gateway refuses anything else.
export async function serve(input: ServeInput, deps: ServeDeps): Promise<Response> {
  const path = `/v1/tiers/${encodeURIComponent(input.tier)}/chat/completions`;
  const body = encoder.encode(JSON.stringify(input.body));
  const { kid, key, audience, region } = deps.assertion;
  const assertion = await signAssertion(
    {
      method: "POST",
      pathAndQuery: path,
      requestId: input.requestId,
      audience,
      region,
      bodySha256: await sha256Base64url(body),
    },
    kid,
    key,
    Math.floor(deps.now() / 1000),
  );
  deps.log.info({ ...logBase(input), event: "upstream_started" });
  const pending = deps.fetch(`${deps.gatewayOrigin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [HEADER.requestId]: input.requestId,
      [ASSERTION_HEADER]: assertion,
    },
    body,
  });
  return input.body.stream === true
    ? serveStream(input, deps, pending)
    : serveComplete(input, deps, pending);
}
