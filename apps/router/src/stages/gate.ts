import type { Stage } from "../pipeline.ts";

// Phase 1, admission (M2: token check, tenant, rate limits). Stub: admits everything.
export const gate: Stage = (ctx) => Promise.resolve({ ok: true, ctx });
