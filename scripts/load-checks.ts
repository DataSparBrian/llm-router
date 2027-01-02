// What a run of the load mix says about the router's limits (M10 plan, Task 5). Used by
// scripts/load-report.ts; the numbers come from the client's own record, one line per request.
export type Sent = {
  at: number; // ms
  ms: number;
  firstByteMs: number;
  use: string;
  bytes: number;
  stream: boolean;
  keyed: boolean;
  session: boolean;
  repeat: boolean;
  status: number;
  reason?: string;
  ending: string;
};

export type Summary = {
  sent: number;
  seconds: number;
  served: number;
  servedPerSecond: number;
  refused: Record<string, number>; // by reason
  slowestRefusalMs: number;
  brokenOff: number; // no answer, or one that did not come to its end
  pricedP95Ms: number | undefined; // time to first byte of the requests the targets are set for
  freeP95Ms: number | undefined;
};

const PRICED_TARGET_MS = 40; // ADR 0029
const FREE_TARGET_MS = 25;
const MOST_NOT_SERVED = 0.01;

export function percentile(values: number[], share: number): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];
}

// When the first request was sent. An hour's record is too long for Math.min(...times).
export function firstAt(all: Sent[]): number {
  return all.reduce((first, { at }) => Math.min(first, at), Infinity);
}

// The targets are for streaming requests of 1 KiB, a priced one with or without a key (ADR 0029).
// The small budgets are left out because they ask the global ledger nearly every time, on purpose.
function likeTheTarget({ use, bytes, stream, keyed, session }: Sent): boolean {
  if (bytes !== 1024 || !stream || session || use === "small-budget") return false;
  return use !== "free" || !keyed;
}

// A repeated idempotency key is refused by design, so those requests say nothing about load.
export function summarize(all: Sent[], seconds: number): Summary {
  const first = all.filter(({ repeat }) => !repeat);
  const whole = first.filter(({ status, ending }) => status === 200 && ending === "whole");
  const refusals = first.filter(({ status }) => status >= 400);
  const refused: Record<string, number> = {};
  for (const { reason = "no reason" } of refusals) refused[reason] = (refused[reason] ?? 0) + 1;
  const firstByte = (free: boolean) =>
    percentile(
      whole
        .filter((one) => likeTheTarget(one) && (one.use === "free") === free)
        .map(({ firstByteMs }) => firstByteMs),
      0.95,
    );
  return {
    sent: first.length,
    seconds,
    served: whole.length,
    servedPerSecond: whole.length / seconds,
    refused,
    slowestRefusalMs: refusals.reduce((slowest, { ms }) => Math.max(slowest, ms), 0),
    brokenOff: first.length - whole.length - refusals.length,
    pricedP95Ms: firstByte(false),
    freeP95Ms: firstByte(true),
  };
}

// Why a rate is not held; empty when it is. `expected` is what the client meant to send: fewer were
// sent when it ran out of free connections because answers took too long.
export function notHeld(run: Summary, expected: number): string[] {
  const why: string[] = [];
  if (run.served < expected * (1 - MOST_NOT_SERVED)) {
    why.push(`${((1 - run.served / expected) * 100).toFixed(1)}% not served`);
  }
  if ((run.pricedP95Ms ?? 0) > PRICED_TARGET_MS) why.push("priced tiers too slow");
  if ((run.freeP95Ms ?? 0) > FREE_TARGET_MS) why.push("free tiers too slow");
  return why;
}

const MOST_REFUSAL_MS = 1_000;
const LEAST_SERVED_SHARE = 0.8;

// What is wrong with a run at more than the held rate; empty when it met the target.
export function overloadFindings(run: Summary, heldPerSecond: number): string[] {
  const found: string[] = [];
  const share = run.servedPerSecond / heldPerSecond;
  if (share < LEAST_SERVED_SHARE) {
    found.push(`served only ${(share * 100).toFixed(0)}% of the held rate`);
  }
  if (run.brokenOff > 0) found.push(`${String(run.brokenOff)} answers broken off`);
  const unexplained = run.refused["no reason"] ?? 0;
  if (unexplained > 0) found.push(`${String(unexplained)} refused without a reason`);
  if (run.slowestRefusalMs > MOST_REFUSAL_MS) {
    found.push(`a refusal took ${String(run.slowestRefusalMs)} ms`);
  }
  return found;
}

// Seconds from the end of an overload to the last request after it that was not served. One in a
// hundred may fail later, as at any held rate.
export function recoverySeconds(all: Sent[], end: number): number {
  const after = all.filter(({ at, repeat }) => at >= end && !repeat);
  const failed = after
    .filter(({ status, ending }) => status !== 200 || ending !== "whole")
    .map(({ at }) => at)
    .sort((a, b) => b - a);
  const last = failed[Math.floor(after.length * MOST_NOT_SERVED)];
  if (after.length === 0) return Infinity;
  return last === undefined ? 0 : (last - end) / 1000;
}

// Endurance: the last ten minutes against the second ten. Returns the growth as a share.
export function growth(early: number, late: number): number {
  return early === 0 ? 0 : late / early - 1;
}
