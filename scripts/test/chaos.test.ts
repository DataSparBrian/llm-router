import { expect, test } from "vitest";
import { EXPECTED, judge, type ChaosRecord, type Marks } from "../chaos-checks.ts";

// The fault lasts from second 30 to 60, and the repair takes one second.
const at = (second: number) => 1_000 * second;
const time = (second: number) => new Date(at(second)).toISOString();
const MARKS: Marks = { faultAt: time(30), repairAt: time(60), repairedAt: time(61), inPlace: true };

let number = 0;
function request(second: number, change: Partial<ChaosRecord> = {}): ChaosRecord {
  number += 1;
  return {
    ...{ id: `MIX-t-${String(number)}`, requestId: `first-mix-t-${String(number)}` },
    ...{ at: at(second), ms: 100, firstByteMs: 30, tenant: "t", region: "region-a" },
    ...{ use: "small", lane: "standard", bytes: 1024, stream: true, keyed: false, repeat: false },
    ...{ session: false, restricted: false, credentialGot: false },
    ...{ status: 200, tier: "small", reason: "POLICY_TENANT_ORDER", ending: "whole" as const },
    ...change,
  };
}
const refusal = (reason: string, change: Partial<ChaosRecord> = {}) => ({
  ...{ status: 503, reason, ending: "error" as const },
  ...change,
});
const calm = [5, 15, 25, 75, 85].map((second) => request(second));
const QUOTA_LOG = [{ time: time(31), event: "quota_store_unavailable" }];

test("a fault that did what was expected has no findings, and its row says what happened", () => {
  const records = [
    ...calm,
    request(40, refusal("QUOTA_UNAVAILABLE", { lane: "flex" })),
    request(63, refusal("IDEMPOTENCY_UNAVAILABLE", { keyed: true })),
    request(45),
  ];
  expect(judge("quota-frozen", records, MARKS, QUOTA_LOG)).toEqual({
    row: {
      fault: "quota-frozen",
      requests: 8,
      served: 6,
      refused: { QUOTA_UNAVAILABLE: 1, IDEMPOTENCY_UNAVAILABLE: 1 },
      cutOff: 0,
      normalAfterS: 2.1,
    },
    findings: [],
  });
});

test.each([
  ["another reason", request(40, refusal("LOAD_SHED", { lane: "flex" })), /not expected: .*LOAD/],
  ["a lane that must be served", request(40, refusal("QUOTA_UNAVAILABLE")), /not expected/],
  [
    "region B",
    request(40, refusal("QUOTA_UNAVAILABLE", { lane: "flex", region: "region-b" })),
    /not exp/,
  ],
  ["a request served that must be refused", request(40, { lane: "batch" }), /served during/],
  [
    "a refusal before the fault",
    request(10, refusal("QUOTA_UNAVAILABLE", { lane: "flex" })),
    /before/,
  ],
  [
    "a refusal long after it",
    request(80, refusal("QUOTA_UNAVAILABLE", { lane: "flex" })),
    /not normal/,
  ],
])("quota store: %s is a finding", (_, record, finding) => {
  const expected = request(41, refusal("QUOTA_UNAVAILABLE", { lane: "flex" }));
  const { findings } = judge("quota-frozen", [...calm, expected, record], MARKS, QUOTA_LOG);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatch(finding);
});

test("a fault that affected nobody proves nothing, unless that is the promise", () => {
  expect(judge("ledger-stopped", calm, MARKS, []).findings).toEqual([
    "the fault affected no request, so this run proves nothing",
  ]);
  expect(judge("collector-stopped", calm, MARKS, []).findings).toEqual([]);
  expect(judge("collector-stopped", calm, { ...MARKS, inPlace: false }, []).findings).toEqual([
    "the fault was not in force when it was checked",
  ]);
});

test("the routers' logs must show the fault, and not after the recovery", () => {
  const records = [...calm, request(40, refusal("QUOTA_UNAVAILABLE", { lane: "flex" }))];
  expect(judge("quota-frozen", records, MARKS, []).findings).toEqual([
    "the routers' logs do not show the fault",
  ]);
  const late = [...QUOTA_LOG, { time: time(72), event: "quota_breaker_open" }];
  expect(judge("quota-frozen", records, MARKS, late).findings).toEqual([
    "the routers' logs show the fault 1 times after the recovery",
  ]);
});

test("global ledger: only tenants that live on small grants may be refused", () => {
  const needs = request(40, refusal("BUDGET_UNAVAILABLE", { use: "small-budget" }));
  const other = request(40, refusal("BUDGET_UNAVAILABLE", { use: "large" }));
  expect(judge("global-stopped", [...calm, needs], MARKS, []).findings).toEqual([]);
  expect(judge("global-stopped", [...calm, needs, other], MARKS, []).findings).toHaveLength(1);
});

test("a provider: requests move to another tier and back; only restricted ones may fail", () => {
  const moved = request(40, { tier: "large", reason: "MOVED_AFTER_FAILURE" });
  const restricted = request(41, refusal("NO_HEALTHY_TIER", { restricted: true }));
  const begun = request(30, { ending: "error" });
  const pinned = request(80, { tier: "large", session: true });
  const fine = judge("provider-killed", [...calm, moved, restricted, begun, pinned], MARKS, []);
  expect(fine.findings).toEqual([]);
  expect(fine.row.cutOff).toBe(1);

  const failed = request(42, refusal("UPSTREAM_ERROR"));
  const stillAway = request(80, { tier: "large" });
  const slow = request(43, { firstByteMs: 10_500, tier: "large" });
  const { findings } = judge("provider-killed", [...calm, failed, stillAway, slow], MARKS, []);
  expect(findings).toHaveLength(3);
});

test("a killed router: only what was open then may be cut off", () => {
  const open = request(29.5, { ms: 900, ending: "cut" });
  const later = request(40, { status: 0, ending: "cut" });
  expect(judge("router-killed", [...calm, open], MARKS, []).findings).toEqual([]);
  expect(judge("router-killed", [...calm, open, later], MARKS, []).findings).toHaveLength(1);
});

test("a frozen classifier: answers end at most half a second later", () => {
  const log = [{ time: time(31), event: "classifier_breaker_open" }];
  const late = (ms: number) => [...calm, ...[35, 40, 45].map((second) => request(second, { ms }))];
  expect(judge("classifier-frozen", late(590), MARKS, log).findings).toEqual([]);
  expect(judge("classifier-frozen", late(700), MARKS, log).findings).toHaveLength(1);
});

test("the other region is down: nothing happens in this one", () => {
  const there = request(40, { region: "region-b", status: 0, ending: "cut" });
  const here = request(40, { status: 0, ending: "cut" });
  expect(judge("region-b-stopped", [...calm, there], MARKS, []).findings).toEqual([]);
  expect(judge("region-b-stopped", [...calm, there, here], MARKS, []).findings).toHaveLength(1);
});

test("every row of the plan's table has its expectation", () => {
  expect(Object.keys(EXPECTED)).toHaveLength(17);
});

test("regional ledger: a free request may be refused only in a session, which a restricted text may have moved to a priced tier", () => {
  const free = { use: "free" } as const;
  const refusedWith = (change: Partial<ChaosRecord>) =>
    judge(
      "ledger-stopped",
      [...calm, request(40, refusal("BUDGET_UNAVAILABLE", { ...free, ...change }))],
      MARKS,
      [],
    ).findings;
  expect(refusedWith({ session: true })).toEqual([]);
  expect(refusedWith({ restricted: true })).toEqual([]);
  expect(refusedWith({})[0]).toMatch(/not expected/);
});
