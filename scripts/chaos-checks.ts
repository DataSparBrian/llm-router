// What each fault may do to the load mix, written down before the first run (M10 plan, Task 4), and
// the comparison with what the client got. scripts/chaos-report.ts collects the evidence.
import type { ClientRecord } from "./audit-checks.ts";

export type ChaosRecord = ClientRecord & { keyed: boolean; firstByteMs: number };
// ISO 8601 times. faultAt: the fault begins. repairAt, repairedAt: the repair begins, and the broken
// part itself runs again. inPlace: a probe in the middle found the fault in force.
export type Marks = { faultAt: string; repairAt: string; repairedAt: string; inPlace: boolean };
export type LogEvent = { time: string; event: string };
export type Row = {
  fault: string;
  requests: number;
  served: number;
  refused: Record<string, number>;
  cutOff: number;
  normalAfterS: number; // from the end of the repair to the end of the last affected request
};

// What one request's end is called here: a refusal's reason, or one of these.
const SERVED = "served";
const CUT_OFF = "cut off"; // no whole answer and no reason: the connection ended
const BROKE = "error after it began"; // an answer that ended with an error event

type Expectation = {
  // May this request, which was not served as usual, be one the fault explains?
  allowed: (r: ChaosRecord, end: string, marks: Times) => boolean;
  // Every such request that begins while the fault is in force must not be served.
  refusesAll?: (r: ChaosRecord) => boolean;
  // Counts as affected although it was served.
  moved?: (r: ChaosRecord) => boolean;
  // The fault is expected to affect no request, or perhaps none.
  mayAffectNone?: true;
  // Log events of region A's routers that show the fault; none may come after the recovery time.
  events?: string[];
  // How much later answers may end than before the fault, at the 95th percentile.
  laterMs?: number;
  // The longest wait for a first byte.
  firstByteMs?: number;
};
type Times = { faultAt: number; repairAt: number; repairedAt: number };

const RECOVERY_MS = 10_000;
const SPARE_MS = 1_000; // between the client's clock and the moment of a fault

const inA = (r: ChaosRecord) => r.region === "region-a";
const unmetered = (r: ChaosRecord) => inA(r) && ["flex", "batch"].includes(r.lane);
// Restricted text goes to a priced tier whatever the tenant usually uses.
const priced = (r: ChaosRecord) => inA(r) && (r.use !== "free" || r.restricted);
const openAt = (r: ChaosRecord, time: number) =>
  r.at <= time + SPARE_MS && r.at + r.ms >= time - SPARE_MS;
const none = () => false;

const quotaStore: Expectation = {
  allowed: (r, end) =>
    (unmetered(r) && end === "QUOTA_UNAVAILABLE") ||
    // A repeat may find its key as the lost store left it.
    (inA(r) && r.keyed && end.startsWith("IDEMPOTENCY_")),
  refusesAll: (r) => unmetered(r) || (inA(r) && r.keyed),
  events: ["quota_store_unavailable", "quota_breaker_open"],
};
// One restricted text moves a free tenant's session to a priced tier, and the session stays there.
const regionalLedger: Expectation = {
  allowed: (r, end) => (priced(r) || (inA(r) && r.session)) && end === "BUDGET_UNAVAILABLE",
  refusesAll: priced,
};
const globalLedger = (regions: string[]): Expectation => ({
  allowed: (r, end) =>
    r.use === "small-budget" && regions.includes(r.region) && end === "BUDGET_UNAVAILABLE",
});
// Only restricted requests have no other tier. An answer that had begun cannot move.
const smallProvider: Expectation = {
  allowed: (r, end, { faultAt }) =>
    inA(r) && (r.restricted ? end !== CUT_OFF : end === BROKE && openAt(r, faultAt)),
  moved: (r) => inA(r) && r.use.startsWith("small") && r.status === 200 && r.tier !== "small",
  firstByteMs: 10_000,
};
const noRequest: Expectation = { allowed: none, mayAffectNone: true };

export const EXPECTED: Record<string, Expectation> = {
  "quota-frozen": quotaStore,
  "ledger-db-frozen": regionalLedger,
  "ledger-stopped": regionalLedger,
  "global-stopped": globalLedger(["region-a", "region-b"]),
  "global-frozen": globalLedger(["region-a"]),
  "issuer-stopped": noRequest,
  "issuer-stopped-empty-router": noRequest,
  "provider-killed": smallProvider,
  "provider-frozen": smallProvider,
  "classifier-frozen": {
    allowed: none,
    mayAffectNone: true,
    events: ["classifier_breaker_open"], // model_unavailable is also normal: a text too large to check
    laterMs: 500,
  },
  "collector-stopped": noRequest,
  "router-killed": {
    allowed: (r, end, { faultAt }) =>
      inA(r) && openAt(r, faultAt) && [CUT_OFF, BROKE, "GATEWAY_UNAVAILABLE"].includes(end),
  },
  "gateway-killed": {
    allowed: (r, end, { faultAt }) =>
      inA(r) &&
      (["GATEWAY_UNAVAILABLE", "NO_HEALTHY_TIER"].includes(end) ||
        (openAt(r, faultAt) && [CUT_OFF, BROKE].includes(end))),
    refusesAll: inA,
  },
  "router-drained": noRequest,
  "region-b-stopped": { allowed: (r) => !inA(r) },
  "quota-frozen-provider-killed": {
    ...smallProvider,
    allowed: (r, end, times) =>
      quotaStore.allowed(r, end, times) || smallProvider.allowed(r, end, times),
    refusesAll: quotaStore.refusesAll ?? none,
    events: quotaStore.events ?? [],
  },
  "global-far": noRequest,
};

function endOf(r: ChaosRecord): string {
  if (r.status === 0 || r.ending === "cut") return CUT_OFF;
  if (r.status === 200) return r.ending === "whole" ? SERVED : BROKE;
  return r.repeat && r.reason === "IDEMPOTENCY_ANSWERED" ? SERVED : (r.reason ?? "no reason");
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
}

const seconds = (ms: number) => Math.round(ms / 100) / 10;

export function judge(
  fault: string,
  records: ChaosRecord[],
  marks: Marks,
  log: LogEvent[],
): { row: Row; findings: string[] } {
  const expected = EXPECTED[fault];
  if (expected === undefined) throw new Error(`unknown fault: ${fault}`);
  const times: Times = {
    faultAt: Date.parse(marks.faultAt),
    repairAt: Date.parse(marks.repairAt),
    repairedAt: Date.parse(marks.repairedAt),
  };
  const normalBy = times.repairedAt + RECOVERY_MS;
  const ends = records.map((r) => ({ r, end: endOf(r) }));
  const odd = ends.filter(({ end }) => end !== SERVED);
  const findings: string[] = [];

  for (const { r, end } of odd) {
    const what = `${r.id} (${r.use}, ${r.lane}, ${r.region}): ${end}`;
    if (r.at + r.ms < times.faultAt - SPARE_MS) findings.push(`before the fault: ${what}`);
    else if (r.at > normalBy) findings.push(`not normal 10 s after the repair: ${what}`);
    else if (!expected.allowed(r, end, times)) findings.push(`not expected: ${what}`);
  }
  for (const { r, end } of ends) {
    const inForce = r.at > times.faultAt + SPARE_MS && r.at + r.ms < times.repairAt;
    if (inForce && end === SERVED && expected.refusesAll?.(r) === true) {
      findings.push(`served during the fault: ${r.id} (${r.use}, ${r.lane})`);
    }
  }

  const moved = ends
    .filter(({ r }) => r.at + r.ms >= times.faultAt && expected.moved?.(r) === true)
    .map(({ r }) => r);
  // A session stays on the tier it moved to, so it says nothing about the recovery.
  const late = moved.filter((r) => !r.session && r.at > normalBy);
  for (const r of late) findings.push(`still on another tier 10 s after the repair: ${r.id}`);
  const events = log.filter(({ event }) => expected.events?.includes(event) === true);
  const lateEvents = events.filter(({ time }) => Date.parse(time) > normalBy).length;
  if (lateEvents > 0) {
    findings.push(
      `the routers' logs show the fault ${String(lateEvents)} times after the recovery`,
    );
  }
  if (expected.events !== undefined && events.length === 0) {
    findings.push("the routers' logs do not show the fault");
  }

  if (!marks.inPlace) findings.push("the fault was not in force when it was checked");
  if (odd.length + moved.length === 0 && expected.mayAffectNone !== true) {
    findings.push("the fault affected no request, so this run proves nothing");
  }

  const during = records.filter((r) => r.at >= times.faultAt && r.at < times.repairAt);
  if (expected.laterMs !== undefined) {
    const before = p95(records.filter((r) => r.at + r.ms < times.faultAt).map(({ ms }) => ms));
    const later = p95(during.map(({ ms }) => ms)) - before;
    if (later > expected.laterMs) {
      findings.push(`answers ended ${String(later)} ms later, at most ${String(expected.laterMs)}`);
    }
  }
  const slowest = Math.max(0, ...during.map(({ firstByteMs }) => firstByteMs));
  if (expected.firstByteMs !== undefined && slowest > expected.firstByteMs) {
    findings.push(`a first byte took ${String(Math.round(slowest))} ms`);
  }

  const refused: Record<string, number> = {};
  for (const { end } of odd) {
    if (end !== CUT_OFF && end !== BROKE) refused[end] = (refused[end] ?? 0) + 1;
  }
  const affected = [...odd.map(({ r }) => r), ...moved.filter((r) => !r.session)];
  const lastEnd = Math.max(times.repairedAt, ...affected.map((r) => r.at + r.ms));
  return {
    row: {
      fault,
      requests: records.length,
      served: ends.length - odd.length,
      refused,
      cutOff: odd.filter(({ end }) => end === CUT_OFF || end === BROKE).length,
      normalAfterS: seconds(lastEnd - times.repairedAt),
    },
    findings,
  };
}
