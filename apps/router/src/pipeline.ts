import type {
  ChatRequest,
  ErrorReason,
  Lane,
  Logger,
  ReasonCode,
  RouterConfig,
} from "@llm-router/contracts";
import type { RedisConn } from "@llm-router/quota/admit";
import type { Breaker } from "@llm-router/spin-support/breaker";

// What the pipeline knows about one request. Each stage returns a new context; none mutates.
export type RequestContext = {
  requestId: string;
  traceId?: string;
  tenantId: string;
  body: ChatRequest;
  scopes?: readonly string[]; // the token's scopes
  laneHeader?: string | null; // the x-llm-router-lane request header, as sent
  lane?: Lane; // the lane the request runs in, set by the gate
  laneRequested?: Lane | "invalid"; // the header's lane, if one was sent
  slot?: string; // the admitted request's in-flight slot, released when the request ends
  inFlight?: number; // the site's in-flight count the quota store reported
  quotaMs?: number; // how long the quota store call took
  dataClass?: string;
  allowedTiers?: readonly string[];
  decision?: { tier: string; reason: ReasonCode };
};

// A failure carries a reason (the HTTP status comes from the REASONS table), optionally a
// Retry-After, and optionally the context as the failing stage left it.
export type StageFailure = {
  ok: false;
  reason: ErrorReason;
  retryAfterS?: number;
  ctx?: RequestContext;
};
export type StageResult = { ok: true; ctx: RequestContext } | StageFailure;

// The quota store and its breaker (ADR 0018), and the site settings the gate needs.
export type QuotaDeps = {
  open: () => RedisConn; // a new connection to the local proxy
  breaker: () => Breaker; // a breaker over the node-local breaker store
  site: string;
  siteMaxInFlight: number;
  holdMs: number; // how long an admitted request holds its slot if it is never released
  log: Logger;
  monotonicMs: () => number; // a clock for measuring the call (performance.now in Spin)
};

export type PipelineDeps = { config: RouterConfig; quota: QuotaDeps };

export type Stage = (ctx: RequestContext, deps: PipelineDeps) => Promise<StageResult>;

// The pipeline's outcome. A failure always carries the context reached so far, so the caller can
// release what an earlier stage took (an admitted request's slot) and label the response.
export type PipelineResult =
  | { ok: true; ctx: RequestContext }
  | { ok: false; reason: ErrorReason; retryAfterS?: number; ctx: RequestContext };

// Runs the stages in order and stops at the first failure, so later stages never see a
// request an earlier stage refused.
export async function runPipeline(
  stages: readonly Stage[],
  ctx: RequestContext,
  deps: PipelineDeps,
): Promise<PipelineResult> {
  let current = ctx;
  for (const stage of stages) {
    const result = await stage(current, deps);
    if (!result.ok) {
      return {
        ok: false,
        reason: result.reason,
        ...(result.retryAfterS === undefined ? {} : { retryAfterS: result.retryAfterS }),
        ctx: result.ctx ?? current,
      };
    }
    current = result.ctx;
  }
  return { ok: true, ctx: current };
}
