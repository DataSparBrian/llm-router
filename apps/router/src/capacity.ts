// Tier capacity by lane, and the session pin, as decide and budget use them (M6 plan D3, D4, D6;
// ADRs 0023 and 0024). The rules that need counts run in the quota store's scripts
// (@llm-router/quota/tier); this file builds their input and handles a store that cannot answer.
import {
  isSessionValue,
  laneLimit,
  type Lane,
  type PinBreak,
  type QuotaFailure,
  type WhenFullPolicy,
} from "@llm-router/contracts";
import { moveSlot, pinKey, place, type PlaceCandidate } from "@llm-router/quota/tier";
import type { QuotaDeps, RequestContext, StageFailure } from "./pipeline.ts";
import type { RankedTier } from "./policy.ts";

// A request refused because its tier is full waits a random whole number of seconds in this range,
// so refused clients do not all return together (ADR 0023, decision 5).
const RETRY_MIN_S = 3;
const RETRY_MAX_S = 8;

// Without the store nothing is counted, so these lanes may not use a tier with a stated capacity.
const REFUSED_WITHOUT_STORE: readonly Lane[] = ["flex", "batch"];

const laneOf = (ctx: RequestContext): Lane => ctx.lane ?? "standard";

function capacityOf(quota: QuotaDeps, tier: string): number | undefined {
  return Object.hasOwn(quota.tierCapacity, tier) ? quota.tierCapacity[tier] : undefined;
}

// The most requests of a lane the tier takes; undefined when the site states no capacity for it.
function limitOf(quota: QuotaDeps, tier: string, lane: Lane): number | undefined {
  const capacity = capacityOf(quota, tier);
  return capacity === undefined ? undefined : laneLimit(capacity, lane, quota.laneShares);
}

export function loadShed(quota: QuotaDeps, ctx: RequestContext): StageFailure {
  const spread = RETRY_MAX_S - RETRY_MIN_S + 1;
  const retryAfterS = RETRY_MIN_S + Math.floor(quota.random() * spread);
  return { ok: false, reason: "LOAD_SHED", retryAfterS, ctx };
}

function logCall(quota: QuotaDeps, ctx: RequestContext, tier: string) {
  const base = {
    requestId: ctx.requestId,
    ...(ctx.traceId === undefined ? {} : { traceId: ctx.traceId }),
    tenant: ctx.tenantId,
    lane: laneOf(ctx),
    tier,
  };
  return {
    skipped: (failure?: QuotaFailure) => {
      const why = failure === undefined ? {} : { quotaFailure: failure };
      quota.log.error({ ...base, ...why, event: "capacity_skipped" });
    },
    pinBroken: (why: PinBreak) => {
      quota.log.info({ ...base, event: "pin_broken", pinBroken: why });
    },
  };
}

// The session the client named: its pin's key; "ignored" for a value the contract refuses, which
// is logged without the value; undefined when no session was named.
export async function sessionPin(
  quota: QuotaDeps,
  ctx: RequestContext,
): Promise<{ key: string } | "ignored" | undefined> {
  const header = ctx.sessionHeader ?? null;
  if (header === null) return undefined;
  if (isSessionValue(header)) return { key: await pinKey(ctx.tenantId, header) };
  quota.log.info({
    requestId: ctx.requestId,
    ...(ctx.traceId === undefined ? {} : { traceId: ctx.traceId }),
    tenant: ctx.tenantId,
    event: "session_ignored",
  });
  return "ignored";
}

// Whether routing to the first candidate needs the store: to count its slots or read a pin.
export function needsStore(quota: QuotaDeps, first: string, pin: string | undefined): boolean {
  return pin !== undefined || capacityOf(quota, first) !== undefined;
}

export type PlaceRequest = {
  ctx: RequestContext;
  candidates: readonly RankedTier[]; // ranked, best first; may be empty if pinOnly is not
  pinOnly: readonly RankedTier[]; // tiers only the session's pin may choose (ADR 0025)
  removed: readonly { tier: string; why: PinBreak }[]; // to say why a pin broke
  pinKey: string | undefined;
  whenFull: WhenFullPolicy;
};
// full: the tiers found without room, for the decision log.
export type Placed = { ok: true; tier: string; ctx: RequestContext; full: string[] };
export type NotPlaced = (StageFailure | { ok: false; noTier: true; ctx: RequestContext }) & {
  full: string[];
};

// decide's one call to the store. The returned context records the tier whose slot is held, if
// any, and what happened to the pin. When the store cannot answer, or could not at the gate, the
// first tier is used without a slot, except for the lanes that must not run uncounted. noTier: there
// is no first tier, and no pin that could be read holds a pinOnly one.
export function placeRequest(quota: QuotaDeps, request: PlaceRequest): Placed | NotPlaced {
  const { ctx, candidates, pinOnly } = request;
  const [first] = candidates;
  const lane = laneOf(ctx);

  const withoutStore = (current: RequestContext, failure?: QuotaFailure): Placed | NotPlaced => {
    const wanted = first ?? pinOnly[0];
    if (wanted !== undefined) logCall(quota, ctx, wanted.tier).skipped(failure);
    const next: RequestContext = {
      ...current,
      ...(request.pinKey === undefined ? {} : { pin: "error" as const }),
    };
    if (first === undefined) return { ok: false, noTier: true, ctx: next, full: [] };
    if (refusedUncounted(quota, first.tier, lane)) {
      return { ...loadShed(quota, next), full: [first.tier] };
    }
    return { ok: true, tier: first.tier, ctx: next, full: [] };
  };
  if (ctx.slot === undefined) return withoutStore(ctx);

  const complex = ctx.complexity?.band === "high";
  const started = quota.monotonicMs();
  const result = place(quota.open, {
    site: quota.site,
    slot: ctx.slot,
    candidates: [...candidates, ...pinOnly].map((candidate): PlaceCandidate => {
      const limit = limitOf(quota, candidate.tier, lane);
      const flexLimit = limitOf(quota, candidate.tier, "flex");
      return {
        tier: candidate.tier,
        costMicro: candidate.costMicro,
        ...(limit === undefined || flexLimit === undefined ? {} : { limit, flexLimit }),
        upgrades: complex && first !== undefined && first.capability > candidate.capability,
        ...(pinOnly.includes(candidate) ? { pinOnly: true } : {}),
      };
    }),
    ...(request.pinKey === undefined
      ? { removed: [] }
      : { removed: request.removed, pinKey: request.pinKey }),
    whenFull: request.whenFull,
    holdMs: quota.holdMs,
  });
  const timed = { ...ctx, capacityMs: Math.max(0, quota.monotonicMs() - started) };
  if ("failure" in result) return withoutStore(timed, result.failure);

  const next: RequestContext = {
    ...timed,
    ...(request.pinKey === undefined ? {} : { pin: result.pin }),
    ...(result.pinBroken === undefined ? {} : { pinBroken: result.pinBroken }),
  };
  if ("noTier" in result) return { ok: false, noTier: true, ctx: next, full: result.full };
  if (result.pinBroken !== undefined) logCall(quota, ctx, result.tier).pinBroken(result.pinBroken);
  if (!result.ok) {
    const { cheaperHadRoom } = result;
    const shed = loadShed(quota, { ...next, whenFull: "refused", cheaperHadRoom });
    return { ...shed, full: result.full };
  }
  const counted = capacityOf(quota, result.tier) !== undefined;
  return {
    ok: true,
    tier: result.tier,
    full: result.full,
    ctx: {
      ...next,
      ...(counted ? { tierSlot: result.tier } : {}),
      ...(result.moved ? { whenFull: "moved" as const } : {}),
    },
  };
}

function refusedUncounted(quota: QuotaDeps, tier: string, lane: Lane): boolean {
  return capacityOf(quota, tier) !== undefined && REFUSED_WITHOUT_STORE.includes(lane);
}

// A change of tier, by a budget downgrade or after a failed call (ADR 0026): the slot moves in one call, or the request is refused when
// the new tier has no room. A failure leaves tierSlot as it was, so the end of the request still
// releases the old slot.
export function moveToTier(
  quota: QuotaDeps,
  ctx: RequestContext,
  tier: string,
): { ok: true; ctx: RequestContext } | StageFailure {
  const lane = laneOf(ctx);
  const limit = limitOf(quota, tier, lane);
  if (ctx.tierSlot === undefined && limit === undefined) return { ok: true, ctx };

  const withoutStore = (failure?: QuotaFailure) => {
    logCall(quota, ctx, tier).skipped(failure);
    return refusedUncounted(quota, tier, lane) ? loadShed(quota, ctx) : { ok: true as const, ctx };
  };
  if (ctx.slot === undefined) return withoutStore();
  const result = moveSlot(quota.open, {
    site: quota.site,
    slot: ctx.slot,
    ...(ctx.tierSlot === undefined ? {} : { from: ctx.tierSlot }),
    to: tier,
    ...(limit === undefined ? {} : { limit }),
    holdMs: quota.holdMs,
  });
  if (!result.ok) return withoutStore(result.failure);
  if (!result.moved) return loadShed(quota, { ...ctx, whenFull: "refused" });
  const next = { ...ctx };
  delete next.tierSlot; // the script gave up the old tier's slot
  if (limit !== undefined) next.tierSlot = tier;
  return { ok: true, ctx: next };
}
