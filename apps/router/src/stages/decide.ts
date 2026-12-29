import type { RouterConfig } from "@llm-router/contracts";
import { needsStore, placeRequest, sessionPin } from "../capacity.ts";
import { explainTiers, type TierOutcomes } from "../explain.ts";
import type { RequestContext, Stage, StageResult } from "../pipeline.ts";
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

// Every configured tier that is not a candidate, and the step that removed it.
function removedTiers(
  config: RouterConfig,
  byClass: readonly string[],
  kept: readonly string[],
  candidates: readonly string[],
) {
  return Object.keys(config.tiers)
    .filter((tier) => !candidates.includes(tier))
    .map((tier) => {
      if (!byClass.includes(tier)) return { tier, why: "class" as const };
      if (!kept.includes(tier)) return { tier, why: "below_min" as const };
      return { tier, why: "unhealthy" as const };
    });
}

// Phase 4, tier choice (M6 plan D1 to D6, D8; ADRs 0023 and 0024). In order: the tiers the data
// classes allow, the tenant's floor, ranking, health, then capacity and the session's pin. When the
// tier that ranks first is down, or its one probe was just claimed by another request, only tiers
// no costlier for this request remain, plus those the tenant's own list names, so a provider outage
// never bills a tenant more than it agreed to. A session already pinned to a healthy, costlier tier
// may stay on it (ADR 0025). A half-open tier is a candidate; the request it is
// chosen for claims its probe.
export const decide: Stage = async (ctx, deps): Promise<StageResult> => {
  const { config, health, quota } = deps;
  const refused = (
    reason: "NO_ALLOWED_TIER" | "NO_TIER_AT_MIN",
    byClass: readonly string[],
    kept: readonly string[],
  ): StageResult => {
    const removed = removedTiers(config, byClass, kept, []);
    return {
      ok: false,
      reason,
      ctx: { ...ctx, tierOutcomes: explainTiers({ removed, candidates: [] }) },
    };
  };
  const byClass = allowedTiers(config, ctx.dataClasses ?? []);
  if (byClass.length === 0) return refused("NO_ALLOWED_TIER", byClass, []);
  const tenant = Object.hasOwn(config.tenants, ctx.tenantId)
    ? config.tenants[ctx.tenantId]
    : undefined;
  const kept = atFloor(config, byClass, tenant?.min_tier);
  if (kept.length === 0) return refused("NO_TIER_AT_MIN", byClass, kept);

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

  const session = await sessionPin(quota, ctx);
  const pinKey = typeof session === "object" ? session.key : undefined;
  let current: RequestContext = session === "ignored" ? { ...ctx, pin: "ignored" } : ctx;

  const noHealthyTier = (tierOutcomes: TierOutcomes): StageResult => ({
    ok: false,
    reason: "NO_HEALTHY_TIER",
    retryAfterS: NO_HEALTHY_TIER_RETRY_S,
    ctx: { ...current, tierOutcomes },
  });

  const healthy = ranking.tiers.filter(({ tier }) => health.status(tier) !== "open");
  let candidates = healthy[0] === first ? healthy : withoutFirst(healthy);
  // The healthy tiers that rule removed, for a session pinned to one. A complex request whose best
  // remaining tier is more capable leaves its pin as usual, so those are not offered.
  const complex = ctx.complexity?.band === "high";
  const pinOnly =
    pinKey === undefined
      ? []
      : healthy.filter(
          (tier) =>
            !candidates.includes(tier) &&
            !(complex && (candidates[0]?.capability ?? 0) > tier.capability),
        );
  for (;;) {
    const names = candidates.map((candidate) => candidate.tier);
    const removed = removedTiers(config, byClass, kept, names);
    let full: string[] = [];
    const [best, ...rest] = candidates;
    let tier = best?.tier;
    const calledStore =
      pinOnly.length > 0 || (tier !== undefined && needsStore(quota, tier, pinKey));
    if (calledStore) {
      const whenFull = tenant?.when_full ?? "refuse";
      const placed = placeRequest(quota, {
        ctx: current,
        candidates,
        pinOnly,
        removed: removed.filter((r) => !pinOnly.some((p) => p.tier === r.tier)),
        pinKey,
        whenFull,
      });
      ({ full } = placed);
      if (!placed.ok) {
        const tierOutcomes = explainTiers({ removed, candidates: names, full });
        if ("noTier" in placed) {
          current = placed.ctx;
          return noHealthyTier(tierOutcomes);
        }
        return { ...placed, ctx: { ...(placed.ctx ?? current), tierOutcomes } };
      }
      ({ tier, ctx: current } = placed);
    }
    if (tier === undefined) return noHealthyTier(explainTiers({ removed, candidates: names }));
    const probe = health.status(tier) === "half_open";
    if (probe && !health.claimProbe(tier)) {
      // Another request took the probe since the tiers were read. The store is called at most once
      // per decision, so a request already placed there is refused; its slot is released at the end.
      if (calledStore) {
        const outcomes = explainTiers({ removed, candidates: names, full });
        return noHealthyTier({ ...outcomes, [tier]: "unhealthy" });
      }
      candidates = best === first ? withoutFirst(rest) : rest;
      continue;
    }
    return {
      ok: true,
      ctx: {
        ...current,
        allowedTiers: [tier, ...names.filter((name) => name !== tier)],
        decision: {
          tier,
          reason: current.pin === "used" ? "SESSION_PIN" : ranking.reasonFor(tier),
        },
        tierOutcomes: explainTiers({ removed, candidates: names, full, chosen: tier }),
        ...(probe ? { probe: true } : {}),
      },
    };
  }
};
