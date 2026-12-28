// Tier ranking (M6 plan D5, ADR 0024 decision 2). Pure functions of their inputs: decide passes
// only the tiers the data classes and the tenant's floor left.
import type { ComplexityBand, ReasonCode } from "@llm-router/contracts";

// costMicro: the request's worst case on the tier; 0 for a free tier.
export type RankedTier = { tier: string; costMicro: number; capability: number };

// A tenant's prefer setting: a rule, its own order of tiers, or nothing.
export type Prefer = "cheapest" | "capable" | readonly string[] | undefined;

export type PolicyReason = Extract<
  ReasonCode,
  "POLICY_CHEAPEST" | "POLICY_CAPABLE" | "POLICY_TENANT_ORDER"
>;

export type Ranking = {
  tiers: RankedTier[]; // best first
  // Why a tier of the ranking would be chosen: the tenant's list if it names it, else the rule.
  reasonFor(tier: string): PolicyReason;
  // Whether the tenant's own list names the tier, which is consent to its price (ADR 0023).
  isListed(tier: string): boolean;
};

// Capability is unique in config, so neither order needs a further tie-break.
function cheapestFirst(a: RankedTier, b: RankedTier): number {
  if (a.costMicro !== b.costMicro) return a.costMicro < b.costMicro ? -1 : 1;
  return b.capability - a.capability;
}

function mostCapableFirst(a: RankedTier, b: RankedTier): number {
  return b.capability - a.capability;
}

export function rankTiers(
  tiers: readonly RankedTier[],
  complexity: ComplexityBand,
  prefer: Prefer,
): Ranking {
  const list = typeof prefer === "object" ? prefer : [];
  const rule = typeof prefer === "string" ? prefer : complexity === "high" ? "capable" : "cheapest";
  const byRule = [...tiers].sort(rule === "capable" ? mostCapableFirst : cheapestFirst);

  const listed: RankedTier[] = [];
  for (const name of list) {
    const found = byRule.find((candidate) => candidate.tier === name);
    if (found !== undefined) listed.push(found);
  }
  const rest = byRule.filter((candidate) => !list.includes(candidate.tier));

  const ruleReason = rule === "capable" ? "POLICY_CAPABLE" : "POLICY_CHEAPEST";
  return {
    tiers: [...listed, ...rest],
    reasonFor: (tier) => (list.includes(tier) ? "POLICY_TENANT_ORDER" : ruleReason),
    isListed: (tier) => list.includes(tier),
  };
}
