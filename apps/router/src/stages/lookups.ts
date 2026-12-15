import type { Stage } from "../pipeline.ts";

// Phase 2, tenant and budget lookups (M3). Stub: looks nothing up.
export const lookups: Stage = (ctx) => Promise.resolve({ ok: true, ctx });
