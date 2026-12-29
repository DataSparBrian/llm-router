// Phase 5: gets the answer from the gateway, retrying until one has started (ADR 0026), and relays
// it to the client.
import {
  HEADER,
  UPSTREAM_CLASSES,
  droppedFieldsHeader,
  errorResponse,
  sseErrorEvent,
  type ChatRequest,
  type DroppedField,
  type ErrorReason,
  type LogFields,
  type Logger,
  type ReasonCode,
  type UnsupportedFieldRule,
} from "@llm-router/contracts";
import { eventData, watchSse, type StreamOutcome } from "@llm-router/spin-support/sse";
import { nextAttempt, retryWaitMs, type FailedAttempt, type NextAttempt } from "./attempts.ts";
import {
  callGateway,
  isObject,
  usageOf,
  type CallResult,
  type GatewayAnswer,
  type GatewayDeps,
  type NotStarted,
  type Usage,
} from "./gateway-call.ts";

export type ServeInput = {
  requestId: string;
  traceId?: string;
  tier: string; // the routing decision
  reason: ReasonCode; // the routing decision's reason, sent on success unless the request moved
  probe: boolean; // this request is the tier's probe (ADR 0023)
  body: ChatRequest;
  // The tenant's choice for fields the provider refuses (ADR 0027).
  unsupportedFields: UnsupportedFieldRule;
  startedAt: number;
};

// How a request ended, for settling its reservation and refunding its tokens (M4 plan D11,
// ADR 0026, decision 8).
export type RequestEnd = {
  tier?: string; // the tier called last: the one that served, if any did
  forwarded: boolean; // false only when certainly no provider was called
  completed: boolean; // a whole answer reached the client
  usage?: Usage; // the provider's token counts, when it reported them
  // What the tenant pays without usage: nothing; the serving tier's worst case (an answer
  // started); or the whole reservation (no answer, but the provider had time to work).
  charge: "nothing" | "worst_case" | "reserved";
  timedOut: boolean; // an attempt ended at a time limit, so a provider may have used tokens
};

export type ServeDeps = GatewayDeps & {
  log: Logger;
  random: () => number;
  retryWindowMs: number;
  // The other tiers this request may use after a failure on `tier`, best first.
  otherTiers: (tier: string) => string[];
  // Moves the request's slot to a tier; undefined when that tier cannot take it after all.
  moveTo: (tier: string) => { probe: boolean } | undefined;
  worstCaseMicro: (tier: string) => number;
  // Called once when an answer has started, before the client is sent anything of it.
  onAnswerStarted: () => void;
  // Called once when the request is over, and awaited: before an error or a complete answer is
  // returned, or, for a stream, after its last event is enqueued and before the stream closes.
  // Settles the reservation and releases the quota slot (ADR 0018, ADR 0019).
  onFinished: (end: RequestEnd) => Promise<void>;
  // Called once for each tier the request used, with its last outcome there.
  onGatewayAnswer: (answer: GatewayAnswer, tier: string, probe: boolean) => void;
};

// The attempt being made or served, and what earlier ones leave behind.
type Current = {
  tier: string;
  reason: ReasonCode;
  probe: boolean;
  attempts: number;
  forwarded: boolean; // an attempt so far reached a provider
  timedOut: boolean; // an attempt so far ended at a time limit
};

type Started = Exclude<CallResult, NotStarted>;

function logBase(
  input: ServeInput,
  current: Current,
): Pick<LogFields, "requestId" | "traceId" | "tier"> {
  return {
    requestId: input.requestId,
    ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
    tier: current.tier,
  };
}

function endOf(
  current: Current,
  charge: RequestEnd["charge"],
  completed: boolean,
  usage?: Usage,
): RequestEnd {
  return {
    tier: current.tier,
    forwarded: current.forwarded,
    completed,
    charge,
    timedOut: current.timedOut,
    ...(usage === undefined ? {} : { usage }),
  };
}

async function failure(
  input: ServeInput,
  deps: ServeDeps,
  current: Current,
  reason: ErrorReason,
  charge: RequestEnd["charge"],
): Promise<Response> {
  await deps.onFinished(endOf(current, charge, false));
  const response = errorResponse(reason, input.requestId);
  deps.log.error({
    ...logBase(input, current),
    event: "request_failed",
    reason,
    status: response.status,
    attempts: current.attempts,
    durationMs: deps.now() - input.startedAt,
  });
  return response;
}

function completed(
  input: ServeInput,
  deps: ServeDeps,
  current: Current,
  dropped: DroppedField[],
  usage: Usage | undefined,
): void {
  deps.log.info({
    ...logBase(input, current),
    event: "request_completed",
    reason: current.reason,
    status: 200,
    attempts: current.attempts,
    durationMs: deps.now() - input.startedAt,
    ...(usage === undefined ? {} : { outputTokens: usage.output }),
    ...(dropped.length === 0 ? {} : { droppedFields: dropped }),
  });
}

function successHeaders(
  input: ServeInput,
  current: Current,
  contentType: string,
  dropped: DroppedField[],
): Record<string, string> {
  return {
    "content-type": contentType,
    [HEADER.requestId]: input.requestId,
    [HEADER.tier]: current.tier,
    [HEADER.reason]: current.reason,
    ...(dropped.length === 0 ? {} : { [HEADER.dropped]: droppedFieldsHeader(dropped) }),
  };
}

function streamRemainingMs(input: ServeInput, deps: ServeDeps): number {
  return deps.timeouts.streamTotalMs - (deps.now() - input.startedAt);
}

function relayStream(
  input: ServeInput,
  deps: ServeDeps,
  current: Current,
  { source, dropped }: Extract<Started, { outcome: "stream" }>,
): Response {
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
    await deps.onFinished(endOf(current, "worst_case", outcome === "completed", usage));
    if (outcome === "completed") {
      completed(input, deps, current, dropped, usage);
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
      ...logBase(input, current),
      event: "request_failed",
      ...(reason === undefined ? {} : { reason }),
      status: 200,
      attempts: current.attempts,
      durationMs: deps.now() - input.startedAt,
    });
  };
  // The gateway ends a failed stream with its own error event; the router adds one only when
  // the gateway's stream itself breaks, goes quiet or runs past the total limit.
  const body = watchSse(source, {
    idleMs: deps.timeouts.idleMs,
    remainingMs: () => streamRemainingMs(input, deps),
    errorEvent: sseErrorEvent("GATEWAY_UNAVAILABLE", input.requestId),
    upstreamErrorEvent: "end",
    onEnd,
    keepEvent,
  });
  return new Response(body, {
    status: 200,
    headers: {
      ...successHeaders(input, current, "text/event-stream", dropped),
      "cache-control": "no-cache",
    },
  });
}

async function relayComplete(
  input: ServeInput,
  deps: ServeDeps,
  current: Current,
  { text, dropped, usage }: Extract<Started, { outcome: "complete" }>,
): Promise<Response> {
  await deps.onFinished(endOf(current, "worst_case", true, usage));
  completed(input, deps, current, dropped, usage);
  return new Response(text, {
    status: 200,
    headers: successHeaders(input, current, "application/json", dropped),
  });
}

// The step after the last failure. A tier that turns out to have no room is passed over; the
// request's slot is on the returned tier.
function chooseNext(
  input: ServeInput,
  deps: ServeDeps,
  failed: readonly FailedAttempt[],
  tier: string,
): Exclude<NextAttempt, { step: "move" }> | { step: "move"; tier: string; probe: boolean } {
  let others = deps.otherTiers(tier);
  for (;;) {
    const next = nextAttempt(failed, deps.now() - input.startedAt, deps.retryWindowMs, others);
    if (next.step !== "move") return next;
    const moved = deps.moveTo(next.tier);
    if (moved !== undefined) return { ...next, probe: moved.probe };
    others = others.filter((other) => other !== next.tier);
  }
}

// Waits before a repeat on the same tier. False when the retry window ended meanwhile.
async function waitToRepeat(input: ServeInput, deps: ServeDeps): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, retryWaitMs(deps.random())));
  return deps.now() - input.startedAt < deps.retryWindowMs;
}

function logFailedAttempt(
  input: ServeInput,
  deps: ServeDeps,
  current: Current,
  result: NotStarted,
  charged: boolean,
): void {
  const upstreamClass = UPSTREAM_CLASSES.find((known) => known === result.kind);
  const unbilledMicro = result.mayBill && !charged ? deps.worstCaseMicro(current.tier) : 0;
  deps.log.error({
    ...logBase(input, current),
    event: "attempt_failed",
    attempt: current.attempts,
    ...(upstreamClass === undefined ? {} : { upstreamClass }),
    ...(unbilledMicro === 0 ? {} : { unbilledMicro }),
  });
}

function relay(
  input: ServeInput,
  deps: ServeDeps,
  current: Current,
  result: Started,
): Response | Promise<Response> {
  if (result.outcome === "stream") return relayStream(input, deps, current, result);
  if (result.outcome === "complete") return relayComplete(input, deps, current, result);
  return failure(input, deps, current, result.reason, "worst_case");
}

// Calls the gateway for the chosen tier, then as ADR 0026 allows after a failure, until an answer
// starts. Calls are made one after another (ADR 0022), and once an answer has started nothing is
// retried, so a client never sees parts of two answers.
export async function serve(input: ServeInput, deps: ServeDeps): Promise<Response> {
  const failed: FailedAttempt[] = [];
  let firstTierReason: ErrorReason | undefined; // why the first tier failed, once it is given up
  let current: Current = {
    tier: input.tier,
    reason: input.reason,
    probe: input.probe,
    attempts: 0,
    forwarded: false,
    timedOut: false,
  };
  for (;;) {
    current = { ...current, attempts: current.attempts + 1 };
    const { tier, probe } = current;
    deps.log.info({
      ...logBase(input, current),
      event: "upstream_started",
      attempt: current.attempts,
    });
    const result = await callGateway(
      {
        requestId: input.requestId,
        tier,
        body: input.body,
        unsupportedFields: input.unsupportedFields,
        streamRemainingMs: () => streamRemainingMs(input, deps),
      },
      deps,
    );
    if (result.outcome !== "not_started") {
      deps.onAnswerStarted();
      deps.onGatewayAnswer(result.answer, tier, probe);
      return relay(input, deps, { ...current, forwarded: true }, result);
    }

    current = {
      ...current,
      forwarded: current.forwarded || result.forwarded,
      timedOut: current.timedOut || result.timedOut,
    };
    failed.push({ tier, kind: result.kind, probe });
    const next = chooseNext(input, deps, failed, tier);
    const repeat = next.step === "same" && (await waitToRepeat(input, deps));
    const charged = result.late && !repeat && next.step !== "move";
    logFailedAttempt(input, deps, current, result, charged);
    if (repeat) continue;

    deps.onGatewayAnswer(result.answer, tier, probe);
    if (next.step === "move") {
      firstTierReason = result.reason;
      const { probe: nextProbe } = next;
      current = { ...current, tier: next.tier, reason: "MOVED_AFTER_FAILURE", probe: nextProbe };
      continue;
    }
    const reason = firstTierReason ?? result.reason;
    return failure(input, deps, current, reason, charged ? "reserved" : "nothing");
  }
}
