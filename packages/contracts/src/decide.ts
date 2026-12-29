// decide's contracts (M6, ADRs 0023 and 0024): how a tier is chosen and why each tier was kept or
// removed, session pins, per-tier capacity by lane, and the gateway's report of a provider failure.
import type { Lane } from "./quota.ts";

// Config allows at most this many tiers, so a decision log line that names every tier is bounded.
export const MAX_TIERS = 32;

// What happened to each configured tier in one decision (plan D7). Exactly one per tier.
export const TIER_OUTCOMES = [
  "chosen",
  "class", // removed: a data class of the request does not allow it
  "below_min", // removed: below the tenant's min_tier
  "unhealthy", // removed: its breaker is open, or it is costlier than a down first choice and not the session's
  "ranked_lower", // kept, but a tier ranked above it was chosen
  "full", // no room for the request's lane
  "downgraded_from", // chosen, then left by a budget downgrade
  "downgraded_to", // reached by a budget downgrade
] as const;
export type TierOutcome = (typeof TIER_OUTCOMES)[number];

// The session pin's part in a decision (plan D6).
export const PIN_OUTCOMES = ["used", "set", "kept", "broken", "none", "error", "ignored"] as const;
export type PinOutcome = (typeof PIN_OUTCOMES)[number];
export const PIN_BREAKS = ["class", "below_min", "unhealthy", "upgraded"] as const;
export type PinBreak = (typeof PIN_BREAKS)[number];

// A tenant's rule when its chosen tier is full (plan D3), and what it did.
export const WHEN_FULL_POLICIES = ["refuse", "cheaper"] as const;
export type WhenFullPolicy = (typeof WHEN_FULL_POLICIES)[number];
export const WHEN_FULL_OUTCOMES = ["refused", "moved"] as const;
export type WhenFullOutcome = (typeof WHEN_FULL_OUTCOMES)[number];

// A tenant's ranking rule other than its list (plan D5).
export const PREFER_RULES = ["cheapest", "capable"] as const;
export type PreferRule = (typeof PREFER_RULES)[number];

// How the gateway classes a failed provider call, in its x-llm-router-upstream header (plan D2).
// account: the provider refused our key, account or model name (ADR 0026), so every request on the
// tier fails until an operator acts. Only client never counts against the tier's health.
export const UPSTREAM_CLASSES = [
  "server",
  "rate",
  "connect",
  "timeout",
  "account",
  "client",
] as const;
export type UpstreamClass = (typeof UPSTREAM_CLASSES)[number];

// The x-llm-router-session value (plan D6): opaque to the router, which stores only a hash.
const SESSION = /^[A-Za-z0-9._-]{1,64}$/;

export function isSessionValue(value: unknown): value is string {
  return typeof value === "string" && SESSION.test(value);
}

// Per-tier capacity, the Spin variable tier_max_in_flight (plan D4): "small:40,large:20". A tier
// not listed is unbounded.
export const MAX_TIER_CAPACITY = 100_000;
const CAPACITY_ENTRY = /^\s*([a-z][a-z0-9_]*)\s*:\s*([0-9]{1,6})\s*$/;

export type TierCapacity =
  { ok: true; capacity: Record<string, number> } | { ok: false; problem: string };

export function parseTierCapacity(text: string, tiers: readonly string[]): TierCapacity {
  const capacity: Record<string, number> = {};
  if (text.trim() === "") return { ok: true, capacity };
  for (const entry of text.split(",")) {
    const match = CAPACITY_ENTRY.exec(entry);
    const tier = match?.[1];
    const count = Number(match?.[2]);
    if (tier === undefined || !tiers.includes(tier)) {
      return { ok: false, problem: `not a configured tier: "${entry.trim()}"` };
    }
    if (Object.hasOwn(capacity, tier)) return { ok: false, problem: `"${tier}" is listed twice` };
    if (!Number.isInteger(count) || count < 1 || count > MAX_TIER_CAPACITY) {
      return {
        ok: false,
        problem: `"${tier}" needs a count from 1 to ${String(MAX_TIER_CAPACITY)}`,
      };
    }
    capacity[tier] = count;
  }
  return { ok: true, capacity };
}

// How a tier's capacity is divided by lane (plan D3). reserved: the share only Reserved may use;
// held: the share Standard, Flex and Batch may not use (Reserved's share included); flex: the share
// Flex and Batch may use.
export type LaneShares = { reserved: number; held: number; flex: number };
export const DEFAULT_LANE_SHARES: LaneShares = { reserved: 0.1, held: 0.2, flex: 0.7 };

export function laneSharesProblem(shares: LaneShares): string | undefined {
  const { reserved, held, flex } = shares;
  if (![reserved, held, flex].every((share) => Number.isFinite(share) && share >= 0)) {
    return "shares must be numbers of 0 or more";
  }
  if (held > 0.5) return "tier_held_share must be at most 0.5";
  if (reserved > held) return "tier_reserved_share must be at most tier_held_share";
  if (flex > 1 - held) return "tier_flex_share must be at most 1 - tier_held_share";
  return undefined;
}

// How many requests of a lane a tier of this capacity admits: the lane's share, rounded down, but
// at least 1 when the capacity is at least 1.
export function laneLimit(capacity: number, lane: Lane, shares: LaneShares): number {
  const share =
    lane === "reserved"
      ? 1
      : lane === "priority"
        ? 1 - shares.reserved
        : lane === "standard"
          ? 1 - shares.held
          : shares.flex;
  // The small allowance keeps a product such as 20 x 0.7 = 13.999... from rounding down to 13.
  const limit = Math.floor(capacity * share + 1e-9);
  return capacity >= 1 ? Math.max(limit, 1) : 0;
}
