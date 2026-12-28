import type { LogFields, ScreenFailure } from "@llm-router/contracts";
import {
  UNDETERMINED_COMPLEXITY,
  complexity,
  type Complexity,
} from "@llm-router/detect/complexity";
import { judgeText, tenantDetectors, type CompiledTenant } from "@llm-router/detect/detectors";
import { scannedTexts } from "@llm-router/detect/texts";
import type { RequestContext, Stage, StageResult } from "../pipeline.ts";

// Phase 3, screening (M5, ADRs 0020 and 0021). The tenant's detectors decide the request's data
// classes and safety verdict before any tier is chosen. Text over max_scan_bytes, a scan past its
// deadline or an error gives the fallback class; only a tenant whose safety action is block is
// refused then. Nothing here logs or returns text.

const SCREENING_RETRY_AFTER_S = 2;

type Screened =
  | { ok: true; matchedClasses: string[]; safetyCategories: string[] }
  | { ok: false; failure: ScreenFailure };

function screen(
  ctx: RequestContext,
  tenant: CompiledTenant,
  maxScanBytes: number,
  deadlineMs: number,
  now: () => number,
): { screened: Screened; complexity: Complexity } {
  try {
    const band = complexity(ctx.body);
    const scanned = scannedTexts(ctx.body);
    if (scanned.bytes > maxScanBytes) {
      return { screened: { ok: false, failure: "oversize" }, complexity: band };
    }
    const result = judgeText(scanned.texts, tenant, { now, deadlineMs });
    if (!result.complete)
      return { screened: { ok: false, failure: "incomplete" }, complexity: band };
    return {
      screened: {
        ok: true,
        matchedClasses: result.matchedClasses,
        safetyCategories: result.safetyCategories,
      },
      complexity: band,
    };
  } catch {
    return { screened: { ok: false, failure: "error" }, complexity: UNDETERMINED_COMPLEXITY };
  }
}

export const judge: Stage = (ctx, deps) => {
  const { config } = deps;
  const { log, monotonicMs } = deps.screen;
  const tenant = tenantDetectors(deps.screen.detectors, ctx.tenantId);
  const started = monotonicMs();
  const { screened, complexity: band } = screen(
    ctx,
    tenant,
    config.max_scan_bytes,
    config.scan_deadline_ms,
    monotonicMs,
  );
  const scanMs = Math.max(0, monotonicMs() - started);
  const safetyOn = tenant.safetyAction !== "off";

  let next: RequestContext;
  if (screened.ok) {
    const classes = [
      tenant.baseline,
      ...screened.matchedClasses.filter((c) => c !== tenant.baseline),
    ];
    const flagged = safetyOn && screened.safetyCategories.length > 0;
    next = {
      ...ctx,
      dataClasses: classes,
      dataClassSource: screened.matchedClasses.length > 0 ? "detector" : "baseline",
      complexity: band,
      scanMs,
      ...(safetyOn
        ? {
            safety: flagged ? (tenant.safetyAction === "block" ? "blocked" : "flagged") : "clear",
            safetyCategories: screened.safetyCategories,
          }
        : {}),
    };
  } else {
    next = {
      ...ctx,
      dataClasses: [config.fallback_data_class],
      dataClassSource: "fallback",
      complexity: band,
      screenFailure: screened.failure,
      scanMs,
      ...(safetyOn ? { safety: "undetermined" as const, safetyCategories: [] } : {}),
    };
  }

  const fields: LogFields = {
    requestId: ctx.requestId,
    ...(ctx.traceId === undefined ? {} : { traceId: ctx.traceId }),
    tenant: ctx.tenantId,
    event: "classified",
    dataClasses: [...(next.dataClasses ?? [])],
    ...(next.dataClassSource === undefined ? {} : { dataClassSource: next.dataClassSource }),
    complexity: band.band,
    complexityNear: band.near,
    scanMs,
    ...(next.screenFailure === undefined ? {} : { screenFailure: next.screenFailure }),
    ...(next.safety === undefined ? {} : { safety: next.safety }),
    ...(next.safetyCategories === undefined || next.safetyCategories.length === 0
      ? {}
      : { safetyCategories: [...next.safetyCategories], flagSource: "detector" as const }),
  };
  // Text over max_scan_bytes is a product limit, not a fault: a warning (M6 plan Task 0d).
  if (next.screenFailure === undefined) log.info(fields);
  else if (next.screenFailure === "oversize") log.warn(fields);
  else log.error(fields);
  if (next.safety === "flagged") log.info({ ...fields, event: "safety_flagged" });
  if (next.safety === "blocked") log.info({ ...fields, event: "safety_blocked" });

  return Promise.resolve(refusal(next, tenant) ?? { ok: true, ctx: next });
};

// A block tenant's refusals (plan D4). Every other tenant is served.
function refusal(ctx: RequestContext, tenant: CompiledTenant): StageResult | undefined {
  if (tenant.safetyAction !== "block") return undefined;
  if (ctx.safety === "blocked") return { ok: false, reason: "SAFETY_BLOCKED", ctx };
  if (ctx.safety !== "undetermined") return undefined;
  if (ctx.screenFailure === "oversize")
    return { ok: false, reason: "TEXT_TOO_LARGE_TO_SCREEN", ctx };
  return { ok: false, reason: "SCREENING_UNAVAILABLE", retryAfterS: SCREENING_RETRY_AFTER_S, ctx };
}
