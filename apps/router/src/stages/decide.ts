import type { ChatRequest, RouterConfig } from "@llm-router/contracts";
import type { Stage, StageResult } from "../pipeline.ts";
import { worstCaseFor } from "./budget.ts";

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

// The tiers no costlier for this request than first (ADR 0023, decision 3).
function noCostlier(
  tiers: readonly string[],
  first: string,
  config: RouterConfig,
  body: ChatRequest,
): string[] {
  const cap = worstCaseFor(config, first, body) ?? Number.POSITIVE_INFINITY;
  return tiers.filter(
    (tier) => (worstCaseFor(config, tier, body) ?? Number.POSITIVE_INFINITY) <= cap,
  );
}

// Phase 4, tier choice (M6 plan D1, D2; ADR 0023). Ranking is the data classes' order until M6
// Task 3. Open tiers are removed. When the tier that ranks first is down, or its one probe was
// just claimed by another request, only tiers no costlier for this request remain, so a provider
// outage never bills a tenant more than its first choice would have. A half-open tier is a
// candidate; the request it is chosen for claims its probe.
export const decide: Stage = (ctx, deps): Promise<StageResult> => {
  const ranked = allowedTiers(deps.config, ctx.dataClasses ?? []);
  const first = ranked[0];
  if (first === undefined) return Promise.resolve({ ok: false, reason: "NO_ALLOWED_TIER" });
  const { config, health } = deps;
  let candidates = ranked.filter((tier) => health.status(tier) !== "open");
  if (candidates[0] !== first) candidates = noCostlier(candidates, first, config, ctx.body);
  while (candidates.length > 0) {
    const [tier, ...rest] = candidates;
    if (tier === undefined) break;
    const probe = health.status(tier) === "half_open";
    if (probe && !health.claimProbe(tier)) {
      candidates = tier === first ? noCostlier(rest, first, config, ctx.body) : rest;
      continue;
    }
    return Promise.resolve({
      ok: true,
      ctx: {
        ...ctx,
        allowedTiers: candidates,
        decision: { tier, reason: "STUB_DEFAULT_TIER" },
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
