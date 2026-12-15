import type { Stage } from "../pipeline.ts";

// Phase 4, tier choice. Allowed tiers come from the request's data class; a missing or
// unknown class allows nothing (fail closed, ADR 0007). Stub choice: the first allowed tier.
export const decide: Stage = (ctx, deps) => {
  const classes = deps.config.data_classes;
  const dataClass = ctx.dataClass;
  const allowed =
    dataClass !== undefined && Object.hasOwn(classes, dataClass) ? (classes[dataClass] ?? []) : [];
  const tier = allowed[0];
  if (tier === undefined) return Promise.resolve({ ok: false, reason: "NO_ALLOWED_TIER" });
  return Promise.resolve({
    ok: true,
    ctx: { ...ctx, allowedTiers: allowed, decision: { tier, reason: "STUB_DEFAULT_TIER" } },
  });
};
