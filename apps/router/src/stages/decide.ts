import type { RouterConfig } from "@llm-router/contracts";
import type { Stage, StageResult } from "../pipeline.ts";
import { rankTiers, type RankedTier } from "../policy.ts";
import { capabilityOf, messageBytes, worstCaseFor } from "./budget.ts";

// A down tier's traffic waits this long before retrying (ADR 0023): its breaker's open time.
export const NO_HEALTHY_TIER_RETRY_S = 5;

// The tiers a request may use (ADR 0020, plan D1): the first class's tiers, in its order, keeping
// only those every other class also allows. A missing or unknown class allows nothing (fail
// closed, ADR 0007); config validation makes that unreachable, so this is a defence.
export function allowedTiers(config: RouterConfig, dataClasses: readonly string[]): string[] {
  const lists: (readonly string[])[] = [];
  for (const dataClass of dataClasses) {
    if (!Object.hasOwn(config.data_classes, dataClass)) return [];
    lists.push(config.data_classes[dataClass] ?? []);
  }
  const [first, ...others] = lists;
  if (first === undefined) return [];
  return first.filter((tier) => others.every((list) => list.includes(tier)));
}

// The tiers at or above the tenant's floor (ADR 0024, decision 4).
function atFloor(config: RouterConfig, tiers: readonly string[], minTier?: string): string[] {
  if (minTier === undefined) return [...tiers];
  const floor = capabilityOf(config, minTier);
  return tiers.filter((tier) => capabilityOf(config, tier) >= floor);
}

// Phase 4, tier choice (M6 plan D1, D2, D5, D8; ADRs 0023 and 0024). In order: the tiers the data
// classes allow, the tenant's floor, ranking, health. When the tier that ranks first is down, or
// its one probe was just claimed by another request, only tiers no costlier for this request
// remain, plus those the tenant's own list names, so a provider outage never bills a tenant more
// than it agreed to. A half-open tier is a candidate; the request it is chosen for claims its probe.
export const decide: Stage = (ctx, deps): Promise<StageResult> => {
  const { config, health } = deps;
  const byClass = allowedTiers(config, ctx.dataClasses ?? []);
  if (byClass.length === 0) return Promise.resolve({ ok: false, reason: "NO_ALLOWED_TIER" });
  const tenant = Object.hasOwn(config.tenants, ctx.tenantId)
    ? config.tenants[ctx.tenantId]
    : undefined;
  const kept = atFloor(config, byClass, tenant?.min_tier);
  if (kept.length === 0) return Promise.resolve({ ok: false, reason: "NO_TIER_AT_MIN" });

  const bytes = messageBytes(ctx.body);
  const priced = kept.map((tier) => ({
    tier,
    costMicro: worstCaseFor(config, tier, ctx.body, bytes) ?? Number.POSITIVE_INFINITY,
    capability: capabilityOf(config, tier),
  }));
  const ranking = rankTiers(priced, ctx.complexity?.band ?? "low", tenant?.prefer);
  const first = ranking.tiers[0];
  const withoutFirst = (tiers: RankedTier[]) =>
    tiers.filter(
      ({ tier, costMicro }) =>
        tier !== first?.tier &&
        (ranking.isListed(tier) || costMicro <= (first?.costMicro ?? Number.POSITIVE_INFINITY)),
    );

  let candidates = ranking.tiers.filter(({ tier }) => health.status(tier) !== "open");
  if (candidates[0] !== first) candidates = withoutFirst(candidates);
  while (candidates.length > 0) {
    const [chosen, ...rest] = candidates;
    if (chosen === undefined) break;
    const { tier } = chosen;
    const probe = health.status(tier) === "half_open";
    if (probe && !health.claimProbe(tier)) {
      candidates = chosen === first ? withoutFirst(rest) : rest;
      continue;
    }
    return Promise.resolve({
      ok: true,
      ctx: {
        ...ctx,
        allowedTiers: candidates.map((candidate) => candidate.tier),
        decision: { tier, reason: ranking.reasonFor(tier) },
        ...(probe ? { probe: true } : {}),
      },
    });
  }
  return Promise.resolve({
    ok: false,
    reason: "NO_HEALTHY_TIER",
    retryAfterS: NO_HEALTHY_TIER_RETRY_S,
  });
};
