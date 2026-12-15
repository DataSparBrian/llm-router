import type { Stage } from "../pipeline.ts";

// Phase 3, data classification (M4). Stub: every request gets the fallback class, which
// config validation guarantees is the most restrictive one (ADRs 0007 and 0013).
export const judge: Stage = (ctx, deps) =>
  Promise.resolve({ ok: true, ctx: { ...ctx, dataClass: deps.config.fallback_data_class } });
