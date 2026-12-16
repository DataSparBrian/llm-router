// Lanes (ADR 0011) and the quota store's failure classes (ADR 0018).

// Highest precedence first. A lane is entitled by the token scope lane:<name>; standard needs none.
export const LANES = ["reserved", "priority", "standard", "flex", "batch"] as const;
export type Lane = (typeof LANES)[number];
export const DEFAULT_LANE: Lane = "standard";

export function isLane(value: unknown): value is Lane {
  return typeof value === "string" && (LANES as readonly string[]).includes(value);
}

export function laneScope(lane: Lane): string | undefined {
  return lane === DEFAULT_LANE ? undefined : `lane:${lane}`;
}

// Why a quota store call failed. connect and slow are outages and count toward the circuit
// breaker; auth, script and other are defects. readonly follows a failover. Logged as
// quotaFailure; the raw error text never is.
export const QUOTA_FAILURES = ["connect", "slow", "auth", "readonly", "script", "other"] as const;
export type QuotaFailure = (typeof QUOTA_FAILURES)[number];
