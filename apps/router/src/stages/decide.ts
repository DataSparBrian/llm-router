import type { RouterConfig } from "@llm-router/contracts";
import type { Stage } from "../pipeline.ts";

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

// Phase 4, tier choice. Stub choice until M6: the first allowed tier.
export const decide: Stage = (ctx, deps) => {
  const allowed = allowedTiers(deps.config, ctx.dataClasses ?? []);
  const tier = allowed[0];
  if (tier === undefined) return Promise.resolve({ ok: false, reason: "NO_ALLOWED_TIER" });
  return Promise.resolve({
    ok: true,
    ctx: { ...ctx, allowedTiers: allowed, decision: { tier, reason: "STUB_DEFAULT_TIER" } },
  });
};
