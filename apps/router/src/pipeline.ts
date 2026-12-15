import type { ChatRequest, ErrorReason, ReasonCode, RouterConfig } from "@llm-router/contracts";

// What the pipeline knows about one request. Each stage returns a new context; none mutates.
export type RequestContext = {
  requestId: string;
  traceId?: string;
  tenantId: string; // "anonymous" until M2 adds authentication
  body: ChatRequest;
  dataClass?: string;
  allowedTiers?: readonly string[];
  decision?: { tier: string; reason: ReasonCode };
};

// A failure carries only a reason; the HTTP status comes from the REASONS table.
export type StageResult = { ok: true; ctx: RequestContext } | { ok: false; reason: ErrorReason };

export type PipelineDeps = { config: RouterConfig };

export type Stage = (ctx: RequestContext, deps: PipelineDeps) => Promise<StageResult>;

// Runs the stages in order and stops at the first failure, so later stages never see a
// request an earlier stage refused.
export async function runPipeline(
  stages: readonly Stage[],
  ctx: RequestContext,
  deps: PipelineDeps,
): Promise<StageResult> {
  let current = ctx;
  for (const stage of stages) {
    const result = await stage(current, deps);
    if (!result.ok) return result;
    current = result.ctx;
  }
  return { ok: true, ctx: current };
}
