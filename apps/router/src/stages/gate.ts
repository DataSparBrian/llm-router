// Phase 1, admission (M3, ADR 0018): the lane, then the tenant's rate and concurrency limits and
// the site's load band, in one call to the regional quota store. Authentication has already
// happened in the handler, so an unauthenticated request never costs a Redis call.
// If the store cannot be reached, or the breaker says not to try, the outage is logged and the
// request is admitted without limits, unless its lane is in quotas.refuse_on_store_failure (by
// default Flex and Batch): then it is refused 503 QUOTA_UNAVAILABLE. Admitting everything under an
// outage caused by overload would add load (ADR 0018, amendment 1).
import type { LogFields } from "@llm-router/contracts";
import { admit } from "@llm-router/quota/admit";
import { countsTowardBreaker } from "@llm-router/quota/errors";
import { estimateTokens } from "@llm-router/quota/estimate";
import { resolveLane } from "@llm-router/quota/lane";
import type { RequestContext, Stage, StageResult } from "../pipeline.ts";

// Matches the breaker's probe interval (BREAKER.probeMs in handler.ts).
const STORE_FAILURE_RETRY_AFTER_S = 2;

function logBase(ctx: RequestContext): Partial<LogFields> & Pick<LogFields, "requestId"> {
  return {
    requestId: ctx.requestId,
    ...(ctx.traceId === undefined ? {} : { traceId: ctx.traceId }),
    tenant: ctx.tenantId,
    ...(ctx.lane === undefined ? {} : { lane: ctx.lane }),
  };
}

export const gate: Stage = (ctx, deps) => {
  const { quota, config } = deps;
  const { lane, requested } = resolveLane(ctx.laneHeader ?? null, ctx.scopes ?? []);
  const estimate = estimateTokens(ctx.body, config.quotas.default_output_tokens);
  const body =
    estimate.setOutputCap === undefined
      ? ctx.body
      : { ...ctx.body, max_completion_tokens: estimate.setOutputCap };
  const laned: RequestContext = {
    ...ctx,
    body,
    lane,
    ...(requested === null ? {} : { laneRequested: requested }),
  };
  const base = logBase(laned);

  // Without the store: admit without limits, or refuse if the lane must not run unmetered.
  const withoutStore = (admitted: RequestContext): Promise<StageResult> =>
    Promise.resolve(
      config.quotas.refuse_on_store_failure.includes(lane)
        ? {
            ok: false,
            reason: "QUOTA_UNAVAILABLE",
            retryAfterS: STORE_FAILURE_RETRY_AFTER_S,
            ctx: admitted,
          }
        : { ok: true, ctx: admitted },
    );

  const breaker = quota.breaker();
  if (breaker.allow() === "open") {
    quota.log.error({ ...base, event: "quota_breaker_open" });
    return withoutStore(laned);
  }

  const tenant = Object.hasOwn(config.tenants, ctx.tenantId)
    ? config.tenants[ctx.tenantId]
    : undefined;
  const defaults = config.quotas.default;
  const started = quota.monotonicMs();
  const result = admit(quota.open, {
    tenant: ctx.tenantId,
    site: quota.site,
    lane,
    tokens: estimate.tokens,
    limits: {
      rpm: tenant?.requests_per_minute ?? defaults.requests_per_minute,
      tpm: tenant?.tokens_per_minute ?? defaults.tokens_per_minute,
      tenantMaxInFlight: Math.max(
        1,
        Math.floor(quota.siteMaxInFlight * defaults.max_in_flight_share),
      ),
    },
    siteMaxInFlight: quota.siteMaxInFlight,
    holdMs: quota.holdMs,
  });
  const quotaMs = Math.max(0, quota.monotonicMs() - started);
  const timed: RequestContext = { ...laned, quotaMs };

  if (!result.ok && result.reason === "STORE_UNAVAILABLE") {
    quota.log.error({
      ...base,
      event: "quota_store_unavailable",
      quotaFailure: result.failure,
      quotaMs,
    });
    if (countsTowardBreaker(result.failure) && breaker.failure()) {
      quota.log.error({ ...base, event: "quota_breaker_open" });
    }
    return withoutStore(timed);
  }
  if (breaker.success()) quota.log.info({ ...base, event: "quota_breaker_closed" });

  if (!result.ok) {
    return Promise.resolve({
      ok: false,
      reason: result.reason,
      retryAfterS: result.retryAfterS,
      ctx: { ...timed, inFlight: result.inFlight },
    });
  }
  if (result.clamped) quota.log.info({ ...base, event: "quota_cost_clamped" });
  return Promise.resolve({
    ok: true,
    ctx: { ...timed, slot: result.slot, inFlight: result.inFlight, charged: result.charged },
  });
};
