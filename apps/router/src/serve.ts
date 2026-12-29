import {
  ASSERTION_HEADER,
  HEADER,
  droppedFieldsHeader,
  errorResponse,
  parseDroppedFields,
  sseErrorEvent,
  type ChatRequest,
  type DroppedField,
  type ErrorReason,
  type LogFields,
  type Logger,
  type ReasonCode,
  type UnsupportedFieldRule,
} from "@llm-router/contracts";
import { sha256Base64url, signAssertion } from "@llm-router/auth/assertion";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import { isEventStream, watchSse, type StreamOutcome } from "@llm-router/spin-support/sse";

export type Timeouts = { headersMs: number; idleMs: number; totalMs: number };

export type ServeInput = {
  requestId: string;
  traceId?: string;
  tier: string;
  reason: ReasonCode; // the routing decision's reason, sent on success
  body: ChatRequest;
  // The tenant's choice for fields the provider refuses (ADR 0027).
  unsupportedFields: UnsupportedFieldRule;
  startedAt: number;
};

// What the router signs each gateway request with (ADR 0016).
export type AssertionSigning = { kid: string; key: CryptoKey; audience: string; region: string };

// How a request ended, for settling its reservation and refunding its tokens (M4 plan D6, D11).
// forwarded: false only when the gateway certainly did not call a provider (the connection was
// refused, or the gateway refused the request before forwarding it). usage: the provider's token
// counts, when it reported them. completed: a whole answer reached the client.
export type Usage = { input: number; output: number };
export type RequestEnd = { forwarded: boolean; completed: boolean; usage?: Usage };

// What the gateway's answer says about the tier's and the gateway's health (M6 plan D2), told once
// per request when its headers arrive: ok (2xx); upstream (the gateway's own UPSTREAM_ERROR, with
// its failure class or null); unreachable (no connection, or no headers or answer within the
// router's timeouts, which are longer than the gateway's); other (any other gateway failure).
export type GatewayAnswer =
  | { kind: "ok" }
  | { kind: "upstream"; upstream: string | null }
  | { kind: "unreachable" }
  | { kind: "other" };

export type ServeDeps = {
  gatewayOrigin: string;
  assertion: AssertionSigning;
  fetch: typeof fetch;
  timeouts: Timeouts;
  log: Logger;
  now: () => number;
  // Called once when the request is over, and awaited: before an error or a complete answer is
  // returned, or, for a stream, after its last event is enqueued and before the stream closes.
  // Settles the reservation and releases the quota slot (ADR 0018, ADR 0019).
  onFinished?: (end: RequestEnd) => Promise<void>;
  onGatewayAnswer?: (answer: GatewayAnswer) => void;
};

// Tells deps.onGatewayAnswer at most once.
function answerOnce(deps: ServeDeps): (answer: GatewayAnswer) => void {
  let told = false;
  return (answer) => {
    if (told) return;
    told = true;
    deps.onGatewayAnswer?.(answer);
  };
}

function failedAnswer(response: Response): GatewayAnswer {
  return reasonForGatewayStatus(response) === "UPSTREAM_ERROR"
    ? { kind: "upstream", upstream: response.headers.get(HEADER.upstream) }
    : { kind: "other" };
}

const encoder = new TextEncoder();

type Outcome =
  | { ok: true; text: string; dropped: DroppedField[]; usage?: Usage }
  | { ok: false; reason: ErrorReason; forwarded: boolean };

// Reasons the gateway answers before it calls a provider: such a request cost nothing.
const NOT_FORWARDED = new Set([
  "INVALID_REQUEST",
  "NOT_FOUND",
  "UNKNOWN_TIER",
  "METHOD_NOT_ALLOWED",
  "BODY_TOO_LARGE",
  "CONFIG_INVALID",
  "ASSERTION_INVALID",
  "UNSUPPORTED_REQUEST",
]);
// A fetch that failed because no connection was made never reached the gateway.
const NEVER_CONNECTED = /connection.?refused|dns|no route to host|unreachable/iu;

function forwardedAfterError(error: unknown): boolean {
  return !(error instanceof Error && NEVER_CONNECTED.test(error.message));
}

function forwardedAfterStatus(response: Response): boolean {
  return !NOT_FORWARDED.has(response.headers.get(HEADER.reason) ?? "");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The provider's usage object (OpenAI shape), if it has two safe, non-negative token counts.
export function usageOf(value: unknown): Usage | undefined {
  if (!isObject(value) || !isObject(value.usage)) return undefined;
  const input = value.usage.prompt_tokens;
  const output = value.usage.completion_tokens;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  return count(input) && count(output) ? { input, output } : undefined;
}

// The data of one SSE event: its data lines joined with newlines.
function eventData(event: string): string {
  return event
    .split(/\r\n|\n|\r/u)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
    .join("\n");
}

function logBase(input: ServeInput): Pick<LogFields, "requestId" | "traceId" | "tier"> {
  return input.traceId === undefined
    ? { requestId: input.requestId, tier: input.tier }
    : { requestId: input.requestId, traceId: input.traceId, tier: input.tier };
}

async function failure(
  input: ServeInput,
  deps: ServeDeps,
  reason: ErrorReason,
  forwarded: boolean,
): Promise<Response> {
  await deps.onFinished?.({ forwarded, completed: false });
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

function completed(
  input: ServeInput,
  deps: ServeDeps,
  dropped: DroppedField[],
  usage: Usage | undefined,
): void {
  deps.log.info({
    ...logBase(input),
    event: "request_completed",
    reason: input.reason,
    status: 200,
    durationMs: deps.now() - input.startedAt,
    ...(usage === undefined ? {} : { outputTokens: usage.output }),
    ...(dropped.length === 0 ? {} : { droppedFields: dropped }),
  });
}

function successHeaders(
  input: ServeInput,
  contentType: string,
  dropped: DroppedField[],
): Record<string, string> {
  return {
    "content-type": contentType,
    [HEADER.requestId]: input.requestId,
    [HEADER.tier]: input.tier,
    [HEADER.reason]: input.reason,
    ...(dropped.length === 0 ? {} : { [HEADER.dropped]: droppedFieldsHeader(dropped) }),
  };
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

function discardWhenLate(pending: Promise<Response>): void {
  pending.then(discard, () => undefined);
}

// The gateway's own UPSTREAM_ERROR and UNSUPPORTED_REQUEST are passed on; any other gateway
// failure is GATEWAY_ERROR.
function reasonForGatewayStatus(response: Response): ErrorReason {
  const reason = response.headers.get(HEADER.reason);
  if (response.status === 502 && reason === "UPSTREAM_ERROR") return reason;
  if (response.status === 400 && reason === "UNSUPPORTED_REQUEST") return reason;
  return "GATEWAY_ERROR";
}

async function serveStream(
  input: ServeInput,
  deps: ServeDeps,
  pending: Promise<Response>,
): Promise<Response> {
  const tell = answerOnce(deps);
  let response: Response | typeof TIMED_OUT;
  try {
    response = await withDeadline(pending, deps.timeouts.headersMs);
  } catch (error) {
    tell({ kind: "unreachable" });
    return failure(input, deps, "GATEWAY_UNAVAILABLE", forwardedAfterError(error));
  }
  if (response === TIMED_OUT) {
    tell({ kind: "unreachable" });
    discardWhenLate(pending);
    return failure(input, deps, "GATEWAY_UNAVAILABLE", true);
  }
  if (!response.ok) {
    tell(failedAnswer(response));
    discard(response);
    return failure(input, deps, reasonForGatewayStatus(response), forwardedAfterStatus(response));
  }
  if (response.body === null || !isEventStream(response.headers.get("content-type"))) {
    tell({ kind: "other" });
    discard(response);
    return failure(input, deps, "GATEWAY_ERROR", true);
  }
  tell({ kind: "ok" });
  const dropped = parseDroppedFields(response.headers.get(HEADER.dropped));

  // The provider's usage arrives in a final chunk with no choices (the router always asks for it,
  // plan D6); that chunk is removed unless the client asked for usage itself.
  const clientWantsUsage = input.body.stream_options?.include_usage === true;
  let usage: Usage | undefined;
  const keepEvent = (event: string): boolean => {
    if (!event.includes('"usage"')) return true;
    let value: unknown;
    try {
      value = JSON.parse(eventData(event));
    } catch {
      return true;
    }
    const found = usageOf(value);
    if (found === undefined) return true;
    usage = found;
    const usageOnly = isObject(value) && Array.isArray(value.choices) && value.choices.length === 0;
    return clientWantsUsage || !usageOnly;
  };

  const onEnd = async (outcome: StreamOutcome) => {
    // The last event has been enqueued; the stream closes when this returns.
    await deps.onFinished?.({
      forwarded: true,
      completed: outcome === "completed",
      ...(usage === undefined ? {} : { usage }),
    });
    if (outcome === "completed") {
      completed(input, deps, dropped, usage);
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
    keepEvent,
  });
  return new Response(body, {
    status: 200,
    headers: {
      ...successHeaders(input, "text/event-stream", dropped),
      "cache-control": "no-cache",
    },
  });
}

async function readComplete(
  pending: Promise<Response>,
  tell: (answer: GatewayAnswer) => void,
): Promise<Outcome> {
  let response: Response;
  try {
    response = await pending;
  } catch (error) {
    tell({ kind: "unreachable" });
    return { ok: false, reason: "GATEWAY_UNAVAILABLE", forwarded: forwardedAfterError(error) };
  }
  tell(response.ok ? { kind: "ok" } : failedAnswer(response));
  if (!response.ok) {
    discard(response);
    return {
      ok: false,
      reason: reasonForGatewayStatus(response),
      forwarded: forwardedAfterStatus(response),
    };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false, reason: "GATEWAY_UNAVAILABLE", forwarded: true };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "GATEWAY_ERROR", forwarded: true };
  }
  if (typeof value !== "object" || value === null) {
    return { ok: false, reason: "GATEWAY_ERROR", forwarded: true };
  }
  const usage = usageOf(value);
  const dropped = parseDroppedFields(response.headers.get(HEADER.dropped));
  return { ok: true, text, dropped, ...(usage === undefined ? {} : { usage }) };
}

async function serveComplete(
  input: ServeInput,
  deps: ServeDeps,
  pending: Promise<Response>,
): Promise<Response> {
  const tell = answerOnce(deps);
  const outcome = await withDeadline(readComplete(pending, tell), deps.timeouts.totalMs);
  if (outcome === TIMED_OUT) {
    tell({ kind: "unreachable" }); // only if no headers came: the gateway's own deadline is shorter
    // The late body is being read by text(), which locks it; it ends with the instance.
    return failure(input, deps, "GATEWAY_UNAVAILABLE", true);
  }
  if (!outcome.ok) return failure(input, deps, outcome.reason, outcome.forwarded);
  await deps.onFinished?.({
    forwarded: true,
    completed: true,
    ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
  });
  completed(input, deps, outcome.dropped, outcome.usage);
  return new Response(outcome.text, {
    status: 200,
    headers: successHeaders(input, "application/json", outcome.dropped),
  });
}

// Phase 5: sends the request to the gateway for the chosen tier and relays the answer.
// Gateway error bodies are never relayed; the router answers with its own fixed error body.
// Each request carries an HMAC assertion over its method, path, request id, audience, region and
// body hash (ADR 0016); the gateway refuses anything else.
export async function serve(input: ServeInput, deps: ServeDeps): Promise<Response> {
  const path = `/v1/tiers/${encodeURIComponent(input.tier)}/chat/completions`;
  // Streams always ask the provider for usage (plan D6); the client's own choice is kept in
  // input.body and decides whether the usage chunk reaches it.
  const sent =
    input.body.stream === true
      ? { ...input.body, stream_options: { ...input.body.stream_options, include_usage: true } }
      : input.body;
  const body = encoder.encode(JSON.stringify(sent));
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
      ...(input.unsupportedFields === "refuse" ? { [HEADER.unsupported]: "refuse" } : {}),
    },
    body,
  });
  return input.body.stream === true
    ? serveStream(input, deps, pending)
    : serveComplete(input, deps, pending);
}
