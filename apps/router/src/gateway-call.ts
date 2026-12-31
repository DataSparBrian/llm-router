// One signed call to the gateway for one tier, up to the point where the answer starts or the attempt
// has failed (M7 plan, Task 4; ADR 0026). serve.ts decides what follows a failure.
import {
  ASSERTION_HEADER,
  HEADER,
  UPSTREAM_CLASSES,
  parseDroppedFields,
  type ChatRequest,
  type DroppedField,
  type ErrorReason,
  type UnsupportedFieldRule,
  type UpstreamClass,
} from "@llm-router/contracts";
import { sha256Base64url, signAssertion } from "@llm-router/auth/assertion";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import { isEventStream, type StartedStream } from "@llm-router/spin-support/sse";
import type { FailedAttempt } from "./attempts.ts";
import { holdUntilStarted } from "./started.ts";

export type Timeouts = {
  headersMs: number; // the gateway's headers, for a stream
  firstContentMs: number; // from those headers to the start of the answer
  idleMs: number; // between two pieces of a stream that has started
  streamTotalMs: number; // a whole stream, from the request's arrival
  totalMs: number; // a whole stream:false attempt
};

// What the router signs each gateway request with (ADR 0016).
export type AssertionSigning = { kid: string; key: CryptoKey; audience: string; region: string };

// What the gateway's answer says about the tier's and the gateway's health (M6 plan D2, ADR 0026):
// ok (the answer started); upstream (the provider failed, with the gateway's failure class or null);
// unreachable (no connection, or no headers or answer within the router's timeouts, which are longer
// than the gateway's); other (any other gateway failure).
export type GatewayAnswer =
  | { kind: "ok" }
  | { kind: "upstream"; upstream: string | null }
  | { kind: "unreachable" }
  | { kind: "other" };

export type Usage = { input: number; output: number };

// An attempt that failed before its answer started, so another may follow.
export type NotStarted = {
  outcome: "not_started";
  answer: GatewayAnswer;
  reason: ErrorReason; // the client's, if this was the last attempt
  kind: FailedAttempt["kind"];
  forwarded: boolean; // false only when no provider was called
  timedOut: boolean;
  late: boolean; // it ended at a limit that gave the provider time to work: the tenant pays
  mayBill: boolean; // the provider may have worked on it
};

export type CallResult =
  | { outcome: "stream"; answer: GatewayAnswer; source: StartedStream; dropped: DroppedField[] }
  | {
      outcome: "complete";
      answer: GatewayAnswer;
      text: string;
      dropped: DroppedField[];
      usage?: Usage;
    }
  // stream:false only: the provider's headers arrived, so its tokens are paid for, but no usable
  // answer did.
  | { outcome: "cut_short"; answer: GatewayAnswer; reason: ErrorReason }
  | NotStarted;

export type GatewayCall = {
  requestId: string;
  tier: string;
  body: ChatRequest;
  unsupportedFields: UnsupportedFieldRule;
  streamRemainingMs: () => number; // what is left of streamTotalMs
};

export type GatewayDeps = {
  gatewayOrigin: string;
  assertion: AssertionSigning;
  fetch: typeof fetch;
  timeouts: Timeouts;
  now: () => number;
};

const encoder = new TextEncoder();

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

function neverConnected(error: unknown): boolean {
  return error instanceof Error && NEVER_CONNECTED.test(error.message);
}

export function isObject(value: unknown): value is Record<string, unknown> {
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

function notStarted(
  kind: NotStarted["kind"],
  answer: GatewayAnswer,
  reason: ErrorReason,
  facts: Partial<Pick<NotStarted, "forwarded" | "timedOut" | "late" | "mayBill">> = {},
): NotStarted {
  return {
    outcome: "not_started",
    answer,
    reason,
    kind,
    forwarded: true,
    timedOut: false,
    late: false,
    mayBill: false,
    ...facts,
  };
}

// The fetch to the gateway failed.
function noResponse(error: unknown): NotStarted {
  const answer = { kind: "unreachable" } as const;
  if (neverConnected(error)) {
    return notStarted("gateway_refused", answer, "GATEWAY_UNAVAILABLE", { forwarded: false });
  }
  return notStarted("gateway_other", answer, "GATEWAY_UNAVAILABLE", { mayBill: true });
}

// The router's own limit ran out before the gateway sent headers. The gateway's limits are shorter,
// so this is the gateway's failure.
function noAnswerInTime(late: boolean): NotStarted {
  const facts = { timedOut: true, late, mayBill: true };
  return notStarted("gateway_other", { kind: "unreachable" }, "GATEWAY_UNAVAILABLE", facts);
}

function upstreamClass(response: Response): UpstreamClass | undefined {
  const value = response.headers.get(HEADER.upstream);
  return UPSTREAM_CLASSES.find((known) => known === value);
}

// The gateway answered with an error status.
function errorStatus(response: Response, stream: boolean): CallResult {
  const reason = reasonForGatewayStatus(response);
  if (reason !== "UPSTREAM_ERROR") {
    const forwarded = !NOT_FORWARDED.has(response.headers.get(HEADER.reason) ?? "");
    const facts = { forwarded, mayBill: forwarded };
    return notStarted("gateway_other", { kind: "other" }, reason, facts);
  }
  const kind = upstreamClass(response);
  // Without a class the provider failed after its headers: the answer had started.
  if (kind === undefined) {
    return { outcome: "cut_short", answer: { kind: "upstream", upstream: null }, reason };
  }
  const timedOut = kind === "timeout";
  // The gateway does not say whether a failed connection was refused or lost after the request was
  // sent, so both count as possibly billed.
  const facts = { timedOut, late: timedOut && !stream, mayBill: timedOut || kind === "connect" };
  return notStarted(kind, { kind: "upstream", upstream: kind }, reason, facts);
}

async function startStream(
  call: GatewayCall,
  deps: GatewayDeps,
  pending: Promise<Response>,
): Promise<CallResult> {
  let response: Response | typeof TIMED_OUT;
  try {
    response = await withDeadline(pending, deps.timeouts.headersMs);
  } catch (error) {
    return noResponse(error);
  }
  if (response === TIMED_OUT) {
    discardWhenLate(pending);
    return noAnswerInTime(false);
  }
  if (!response.ok) {
    discard(response);
    return errorStatus(response, true);
  }
  if (response.body === null || !isEventStream(response.headers.get("content-type"))) {
    discard(response);
    return notStarted("gateway_other", { kind: "other" }, "GATEWAY_ERROR", { mayBill: true });
  }

  const limitMs = Math.max(1, Math.min(deps.timeouts.firstContentMs, call.streamRemainingMs()));
  const held = await holdUntilStarted(response.body, limitMs);
  if (held.started) {
    const dropped = parseDroppedFields(response.headers.get(HEADER.dropped));
    return { outcome: "stream", answer: { kind: "ok" }, source: held.source, dropped };
  }
  const failed = (kind: UpstreamClass, reason: ErrorReason, late: boolean) => {
    const facts = { timedOut: late, late, mayBill: true };
    return notStarted(kind, { kind: "upstream", upstream: kind }, reason, facts);
  };
  if (held.why === "timeout") return failed("timeout", "UPSTREAM_ERROR", true);
  if (held.why === "gateway_error") {
    return notStarted("gateway_other", { kind: "other" }, "GATEWAY_ERROR", { mayBill: true });
  }
  if (held.why === "error_event") return failed("server", "UPSTREAM_ERROR", false);
  return failed("connect", "GATEWAY_UNAVAILABLE", false);
}

// Reads a whole answer whose 200 headers have arrived.
async function readAnswer(response: Response): Promise<CallResult> {
  const cutShort = (reason: ErrorReason): CallResult => ({
    outcome: "cut_short",
    answer: { kind: "ok" },
    reason,
  });
  let text: string;
  try {
    text = await response.text();
  } catch {
    return cutShort("GATEWAY_UNAVAILABLE");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return cutShort("GATEWAY_ERROR");
  }
  if (typeof value !== "object" || value === null) return cutShort("GATEWAY_ERROR");
  const usage = usageOf(value);
  return {
    outcome: "complete",
    answer: { kind: "ok" },
    text,
    dropped: parseDroppedFields(response.headers.get(HEADER.dropped)),
    ...(usage === undefined ? {} : { usage }),
  };
}

// A stream:false answer: headers and body together within totalMs.
async function readComplete(deps: GatewayDeps, pending: Promise<Response>): Promise<CallResult> {
  const started = deps.now();
  let response: Response | typeof TIMED_OUT;
  try {
    response = await withDeadline(pending, deps.timeouts.totalMs);
  } catch (error) {
    return noResponse(error);
  }
  if (response === TIMED_OUT) {
    discardWhenLate(pending);
    return noAnswerInTime(true);
  }
  if (!response.ok) {
    discard(response);
    return errorStatus(response, false);
  }
  const remainingMs = Math.max(1, deps.timeouts.totalMs - (deps.now() - started));
  const answer = await withDeadline(readAnswer(response), remainingMs);
  // A late body is being read by text(), which locks it; it ends with the instance.
  return answer === TIMED_OUT
    ? { outcome: "cut_short", answer: { kind: "ok" }, reason: "GATEWAY_UNAVAILABLE" }
    : answer;
}

// Calls the gateway for one tier. Each call carries its own HMAC assertion over its method, path,
// request id, audience, region and body hash (ADR 0016); the gateway refuses anything else.
// Gateway error bodies are never relayed.
export async function callGateway(call: GatewayCall, deps: GatewayDeps): Promise<CallResult> {
  const path = `/v1/tiers/${encodeURIComponent(call.tier)}/chat/completions`;
  const stream = call.body.stream === true;
  // Streams always ask the provider for usage (M4 plan D6); the client's own choice is kept in
  // call.body and decides whether the usage chunk reaches it.
  const sent = stream
    ? { ...call.body, stream_options: { ...call.body.stream_options, include_usage: true } }
    : call.body;
  const body = encoder.encode(JSON.stringify(sent));
  const { kid, key, audience, region } = deps.assertion;
  const assertion = await signAssertion(
    {
      method: "POST",
      pathAndQuery: path,
      requestId: call.requestId,
      audience,
      region,
      bodySha256: await sha256Base64url(body),
    },
    kid,
    key,
    Math.floor(deps.now() / 1000),
  );
  const pending = deps.fetch(`${deps.gatewayOrigin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [HEADER.requestId]: call.requestId,
      [ASSERTION_HEADER]: assertion,
      ...(call.unsupportedFields === "refuse" ? { [HEADER.unsupported]: "refuse" } : {}),
    },
    body,
  });
  return stream ? startStream(call, deps, pending) : readComplete(deps, pending);
}
