// What to do after a provider call failed before its answer started (ADR 0026): call the same tier
// once more, move to one other tier, or stop. Pure functions of their inputs; serve.ts makes the
// calls. At most three calls per request: the first tier, the first tier again, one other tier.
import type { UpstreamClass } from "@llm-router/contracts";

// kind: the gateway's class for a provider failure; gateway_refused: no connection to the gateway
// was made; gateway_other: any other failure of the gateway itself.
export type FailedAttempt = {
  tier: string;
  kind: UpstreamClass | "gateway_refused" | "gateway_other";
  probe: boolean; // the attempt was its tier's one probe (ADR 0023)
};

export type NextAttempt = { step: "same" } | { step: "move"; tier: string } | { step: "stop" };

const MAX_ATTEMPTS = 3;
const RETRY_WAIT_MIN_MS = 100;
const RETRY_WAIT_MAX_MS = 400;

type Rule = { repeat: boolean; move: boolean };
const RULES: Record<FailedAttempt["kind"], Rule> = {
  connect: { repeat: true, move: true },
  server: { repeat: true, move: true },
  rate: { repeat: false, move: true },
  timeout: { repeat: false, move: true },
  account: { repeat: false, move: true },
  client: { repeat: false, move: false },
  gateway_refused: { repeat: true, move: false },
  gateway_other: { repeat: false, move: false },
};

// failed: this request's failures so far, in order. others: the tiers that may still be tried,
// best first.
export function nextAttempt(
  failed: readonly FailedAttempt[],
  elapsedMs: number, // since the request arrived
  windowMs: number,
  others: readonly string[],
): NextAttempt {
  const first = failed[0];
  const last = failed.at(-1);
  if (first === undefined || last === undefined) return { step: "stop" };
  const moved = last.tier !== first.tier;
  if (moved || failed.length >= MAX_ATTEMPTS || elapsedMs >= windowMs) return { step: "stop" };

  const rule = RULES[last.kind];
  if (rule.repeat && failed.length === 1 && !last.probe) return { step: "same" };
  const other = others[0];
  if (rule.move && other !== undefined) return { step: "move", tier: other };
  return { step: "stop" };
}

// How long to wait before calling the same tier again. random: a uniform draw in [0, 1), so that
// requests which failed together do not all return together.
export function retryWaitMs(random: number): number {
  return RETRY_WAIT_MIN_MS + Math.floor(random * (RETRY_WAIT_MAX_MS - RETRY_WAIT_MIN_MS + 1));
}
