import type {
  BudgetOutcome,
  ChatRequest,
  DataClassSource,
  ErrorReason,
  Lane,
  LaneShares,
  Logger,
  PinBreak,
  PinOutcome,
  ReasonCode,
  ReserveRequest,
  ReserveResponse,
  RouterConfig,
  SafetyVerdict,
  ScreenFailure,
  SettleResponse,
  WhenFullOutcome,
} from "@llm-router/contracts";
import type { Complexity } from "@llm-router/detect/complexity";
import type { CompiledDetectors } from "@llm-router/detect/detectors";
import type { RedisConn } from "@llm-router/quota/admit";
import type { Breaker } from "@llm-router/spin-support/breaker";
import type { LedgerResult } from "./ledger.ts";
import type { TierOutcomes } from "./explain.ts";
import type { Health } from "./health.ts";

// What the pipeline knows about one request. Each stage returns a new context; none mutates.
export type RequestContext = {
  requestId: string;
  traceId?: string;
  tenantId: string;
  body: ChatRequest;
  scopes?: readonly string[]; // the token's scopes
  laneHeader?: string | null; // the x-llm-router-lane request header, as sent
  sessionHeader?: string | null; // the x-llm-router-session request header, as sent; never logged
  lane?: Lane; // the lane the request runs in, set by the gate
  laneRequested?: Lane | "invalid"; // the header's lane, if one was sent
  slot?: string; // the admitted request's in-flight slot, released when the request ends
  charged?: number; // the tokens admission charged, for the refund at release (M4 plan D11)
  inFlight?: number; // the site's in-flight count the quota store reported
  quotaMs?: number; // how long the quota store call took
  // Set by judge (M5, ADR 0020). The first class is the tenant's baseline, or the fallback class
  // when screening failed; the others are the classes detectors matched.
  dataClasses?: readonly string[];
  dataClassSource?: DataClassSource;
  safety?: SafetyVerdict; // absent when the tenant's safety action is off
  safetyCategories?: readonly string[];
  complexity?: Complexity;
  screenFailure?: ScreenFailure;
  scanMs?: number; // how long screening took
  // The tiers decide kept, in rank order: the chosen one first. A budget downgrade may use only
  // these, so it never reaches a tier that class or health removed (M6 plan D1).
  allowedTiers?: readonly string[];
  decision?: { tier: string; reason: ReasonCode };
  tierOutcomes?: TierOutcomes; // what happened to every configured tier, set by decide (plan D7)
  // The tier whose in-flight count holds this request's slot (M6 plan D4): only one with a stated
  // capacity. Always the tier that is called; released with the slot, exactly once.
  tierSlot?: string;
  pin?: PinOutcome; // the session pin's part in the decision (plan D6)
  pinBroken?: PinBreak;
  whenFull?: WhenFullOutcome; // what a full tier did to the request; absent when it had room
  cheaperHadRoom?: boolean; // on a refusal: a tier no costlier had room
  capacityMs?: number; // how long decide's call to the quota store took
  probe?: boolean; // the chosen tier was half open and this request is its probe (ADR 0023)
  // Set by the budget stage (M4): the reservation to settle when the request ends. The key is
  // router-generated and never logged; reservedMicro is the worst case reserved.
  reservation?: { key: string; reservedMicro: number };
  budgetOutcome?: BudgetOutcome;
  ledgerMs?: number; // how long the reserve call(s) took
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
  tierCapacity: Readonly<Record<string, number>>; // tier_max_in_flight; a tier not listed is unbounded
  laneShares: LaneShares; // how each tier's capacity is divided by lane (ADR 0023)
  random: () => number; // a uniform draw in [0, 1), to spread the retries of refused requests
  holdMs: number; // how long an admitted request holds its slot if it is never released
  log: Logger;
  monotonicMs: () => number; // a clock for measuring the call (performance.now in Spin)
};

// The region's ledger and its breaker (ADR 0019, plan D9). reserve and settle never throw; each is
// bounded by the timeout it is given. Settle ignores the breaker: it always tries.
export type LedgerDeps = {
  reserve: (request: ReserveRequest, timeoutMs: number) => Promise<LedgerResult<ReserveResponse>>;
  settle: (
    key: string,
    tenant: string,
    actualMicro: number,
    timeoutMs: number,
  ) => Promise<LedgerResult<SettleResponse>>;
  breaker: () => Breaker;
  timeoutMs: number; // ledger_timeout_ms, for a reserve
  settleTimeoutMs: number; // ledger_settle_timeout_ms, for a settle or cancel
  holdMs: number; // how long a reservation is held if never settled (plan D7)
  newKey: () => string; // a fresh reservation key per reserve attempt (crypto.randomUUID)
  log: Logger;
  monotonicMs: () => number;
};

// Tenant detectors, compiled when the router is built (ADR 0021), and what judge logs with.
export type ScreenDeps = {
  detectors: CompiledDetectors;
  log: Logger;
  monotonicMs: () => number; // the scan's clock and deadline (performance.now in Spin)
};

export type PipelineDeps = {
  config: RouterConfig;
  quota: QuotaDeps;
  ledger: LedgerDeps;
  screen: ScreenDeps;
  health: Health; // tier breakers in this node's breaker store (ADR 0023)
};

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
