// After decide (M4, ADR 0019): reserve the chosen tier's worst-case cost against the tenant's
// budget in this region's ledger. A free tier (both prices 0) makes no ledger call. A ledger that
// cannot be reached refuses the paid request 503 BUDGET_UNAVAILABLE (fail closed, ADR 0006); a
// tenant with nothing left is refused 402 BUDGET_EXHAUSTED, or, on the downgrade policy, moved to
// the most capable tier decide kept that still fits (ADR 0024).
import {
  TOKENS_PER_MESSAGE,
  isFreeTier,
  worstCaseMicro,
  type ChatRequest,
  type LogFields,
  type ReserveResponse,
  type RouterConfig,
} from "@llm-router/contracts";
import { moveToTier } from "../capacity.ts";
import { pickDowngrade, type TierCost } from "../downgrade.ts";
import { explainDowngrade } from "../explain.ts";
import { countsTowardLedgerBreaker } from "../ledger.ts";
import type { RequestContext, Stage, StageResult } from "../pipeline.ts";

const BUDGET_RETRY_AFTER_S = 2;
const encoder = new TextEncoder();

type TierRow = RouterConfig["tiers"][string];

function tierRow(config: RouterConfig, tier: string): TierRow | undefined {
  return Object.hasOwn(config.tiers, tier) ? config.tiers[tier] : undefined;
}

// The request's output cap: gate has already set max_completion_tokens when neither cap was sent.
export function outputCap(body: ChatRequest, fallback: number): number {
  const caps = [body.max_completion_tokens, body.max_tokens].filter((v) => v !== undefined);
  return caps.length === 0 ? fallback : Math.max(...caps);
}

// How capable a tier is (ADR 0024); 0, below every configured rank, for one that is not configured.
export function capabilityOf(config: RouterConfig, tier: string): number {
  return tierRow(config, tier)?.capability ?? 0;
}

// UTF-8 bytes of all message content. A caller that prices several tiers counts them once.
export function messageBytes(body: ChatRequest): number {
  let bytes = 0;
  for (const message of body.messages) bytes += encoder.encode(message.content).length;
  return bytes;
}

// Worst-case cost of the request on a tier (plan D5): input = UTF-8 bytes of all message content
// + 8 per message + the tier's reserve_overhead_tokens; output = the request's cap. 0 for a free
// tier; undefined for a tier that is not configured or a cost that is not a safe integer.
export function worstCaseFor(
  config: RouterConfig,
  tier: string,
  body: ChatRequest,
  bytes?: number, // messageBytes(body), if already counted
): number | undefined {
  const row = tierRow(config, tier);
  if (row === undefined) return undefined;
  if (isFreeTier(row)) return 0;
  const content = bytes ?? messageBytes(body);
  const input = content + TOKENS_PER_MESSAGE * body.messages.length + row.reserve_overhead_tokens;
  return worstCaseMicro(row, input, outputCap(body, config.quotas.default_output_tokens));
}

// The actual cost from the provider's usage, by the same formula.
export function actualCostFor(
  config: RouterConfig,
  tier: string,
  usage: { input: number; output: number },
): number | undefined {
  const row = tierRow(config, tier);
  if (row === undefined) return undefined;
  return worstCaseMicro(row, usage.input, usage.output);
}

function logBase(ctx: RequestContext): Partial<LogFields> & Pick<LogFields, "requestId"> {
  return {
    requestId: ctx.requestId,
    ...(ctx.traceId === undefined ? {} : { traceId: ctx.traceId }),
    tenant: ctx.tenantId,
    ...(ctx.lane === undefined ? {} : { lane: ctx.lane }),
  };
}

type Attempt =
  { ok: true; reply: ReserveResponse; key: string; amountMicro: number } | { ok: false };

export const budget: Stage = async (ctx, deps) => {
  const { config, health, ledger, quota } = deps;
  const decision = ctx.decision;
  if (decision === undefined) return { ok: false, reason: "INTERNAL_ERROR" };
  const first = worstCaseFor(config, decision.tier, ctx.body);
  if (first === undefined) return { ok: false, reason: "INTERNAL_ERROR" };
  if (first === 0) return { ok: true, ctx: { ...ctx, budgetOutcome: "free" } };

  const base = logBase(ctx);
  const breaker = ledger.breaker();
  if (breaker.allow() === "open") {
    ledger.log.error({ ...base, event: "ledger_breaker_open", tier: decision.tier });
    return unavailable(ctx);
  }

  let ledgerMs = 0;
  const attempt = async (tier: string, amountMicro: number): Promise<Attempt> => {
    const key = ledger.newKey();
    const started = ledger.monotonicMs();
    const result = await ledger.reserve(
      { reservationKey: key, tenant: ctx.tenantId, amountMicro, holdMs: ledger.holdMs },
      ledger.timeoutMs,
    );
    ledgerMs += Math.max(0, ledger.monotonicMs() - started);
    // A failed grant is still an answer: the regional ledger is healthy (ADR 0033).
    if ((result.ok || result.failure === "grant") && breaker.success()) {
      ledger.log.info({ ...base, event: "ledger_breaker_closed" });
    }
    if (result.ok) {
      return { ok: true, reply: result.reply, key, amountMicro };
    }
    ledger.log.error({
      ...base,
      event: "ledger_unavailable",
      tier,
      ledgerFailure: result.failure,
      ledgerMs,
    });
    if (countsTowardLedgerBreaker(result.failure) && breaker.failure()) {
      ledger.log.error({ ...base, event: "ledger_breaker_open" });
    }
    // A reserve whose answer was lost may still land: cancel it by key, bounded. A connection
    // that was never made, or a ledger that answered with an error, holds nothing.
    if (result.failure === "timeout" || result.failure === "contract") {
      await ledger.settle(key, ctx.tenantId, 0, ledger.settleTimeoutMs);
      ledger.log.info({ ...base, event: "reservation_cancelled", tier });
    }
    return { ok: false };
  };

  const reserved = (
    from: RequestContext,
    tier: string,
    reason: RequestContext["decision"],
    a: Extract<Attempt, { ok: true }>,
    outcome: "reserved" | "overage" | "downgraded",
  ): StageResult => {
    ledger.log.info({
      ...base,
      event: "reservation_created",
      tier,
      reservedMicro: a.amountMicro,
      budgetOutcome: outcome,
      ledgerMs,
    });
    return {
      ok: true,
      ctx: {
        ...from,
        ...(reason === undefined ? {} : { decision: reason }),
        reservation: { key: a.key, reservedMicro: a.amountMicro },
        budgetOutcome: outcome,
        ledgerMs,
      },
    };
  };

  const refused = (
    event: "budget_exhausted" | "budget_missing",
    tier: string,
    from = ctx,
  ): StageResult => {
    const failed = { ...from, budgetOutcome: "exhausted" as const, ledgerMs };
    ledger.log.info({ ...base, event, tier, budgetOutcome: "exhausted", ledgerMs });
    return { ok: false, reason: "BUDGET_EXHAUSTED", ctx: failed };
  };

  const one = await attempt(decision.tier, first);
  if (!one.ok) return unavailable({ ...ctx, ledgerMs });
  const reply = one.reply;
  if (reply.outcome === "missing") return refused("budget_missing", decision.tier);
  if (reply.outcome !== "exhausted") {
    return reserved(ctx, decision.tier, undefined, one, reply.outcome);
  }
  if (reply.policy === "stop") return refused("budget_exhausted", decision.tier);

  // Downgrade: the most capable tier decide kept that fits what the region can still reserve.
  const candidates: TierCost[] = [];
  const bytes = messageBytes(ctx.body);
  for (const tier of ctx.allowedTiers ?? []) {
    const costMicro = worstCaseFor(config, tier, ctx.body, bytes);
    if (costMicro === undefined) continue;
    candidates.push({ tier, costMicro, capability: capabilityOf(config, tier) });
  }
  // A half-open tier takes this request only as its probe; one just claimed is passed over.
  let pick = pickDowngrade(candidates, reply.availableMicro, decision.tier);
  let probe = false;
  while (pick !== undefined && health.status(pick.tier) !== "closed") {
    probe = health.claimProbe(pick.tier);
    if (probe) break;
    candidates.splice(candidates.indexOf(pick), 1);
    pick = pickDowngrade(candidates, reply.availableMicro, decision.tier);
  }
  if (pick === undefined) return refused("budget_exhausted", decision.tier);
  // The capacity slot follows the request to the new tier, before anything is reserved there.
  const moved = moveToTier(quota, { ...ctx, ledgerMs }, pick.tier);
  const explain = (outcome: "downgraded_to" | "full") =>
    explainDowngrade(ctx.tierOutcomes, decision.tier, pick.tier, outcome);
  if (!moved.ok) {
    return { ...moved, ctx: { ...(moved.ctx ?? ctx), tierOutcomes: explain("full") } };
  }
  // A probe claimed for the first tier is not this tier's.
  const onNewTier: RequestContext = { ...moved.ctx, tierOutcomes: explain("downgraded_to") };
  delete onNewTier.probe;
  if (probe) onNewTier.probe = true;
  const downgraded = { tier: pick.tier, reason: "BUDGET_DOWNGRADED" as const };
  if (pick.costMicro === 0) {
    return {
      ok: true,
      ctx: { ...onNewTier, decision: downgraded, budgetOutcome: "downgraded", ledgerMs },
    };
  }
  const two = await attempt(pick.tier, pick.costMicro);
  if (!two.ok) return unavailable({ ...onNewTier, ledgerMs });
  if (two.reply.outcome === "reserved" || two.reply.outcome === "overage") {
    return reserved(onNewTier, pick.tier, downgraded, two, "downgraded");
  }
  return refused(
    two.reply.outcome === "missing" ? "budget_missing" : "budget_exhausted",
    pick.tier,
    onNewTier,
  );
};

function unavailable(ctx: RequestContext): StageResult {
  return { ok: false, reason: "BUDGET_UNAVAILABLE", retryAfterS: BUDGET_RETRY_AFTER_S, ctx };
}
