import { expect, test } from "vitest";
import { auditFindings, type Account, type ClientRecord, type Evidence } from "../audit-checks.ts";

// A run in which everything holds: 70 requests, every class at least five times.
const LANES = ["reserved", "priority", "standard", "flex", "batch"];
const USES = ["small-budget", "small", "large", "frontier", "free"];
const COST = 42; // ceil(256 x 0.15 + 5 x 0.6)

function good(): Evidence {
  const client: ClientRecord[] = [];
  for (let n = 0; n < 70; n += 1) {
    const region = n % 5 === 4 ? "region-b" : "region-a";
    client.push({
      id: `MIX-t-${String(n)}`,
      requestId: `first-mix-t-${String(n)}`,
      at: 1_000 * n,
      ms: 200,
      tenant: `tenant-${String(n % 4)}`,
      region,
      use: USES[Math.floor(n / 5) % 5] ?? "",
      lane: LANES[n % 5] ?? "",
      bytes: [1024, 16_384, 65_536][n % 3] ?? 0,
      stream: n % 2 === 0,
      repeat: false,
      session: n % 3 === 0,
      restricted: n % 7 === 0,
      credentialGot: false,
      status: 200,
      tier: "small",
      ending: "whole",
    });
  }
  const repeats = client.slice(0, 5).map((first) => ({
    ...first,
    requestId: `again-mix-t-${first.id}`,
    repeat: true,
    status: 409,
    reason: "IDEMPOTENCY_ANSWERED",
    ending: "error" as const,
  }));
  const account = (tenant: string): Account => {
    const spent = COST * client.filter((c) => c.tenant === tenant).length;
    return { tenant, lease: 5_000, held: 0, spent, charged: spent, settledInRun: spent };
  };
  const tenants = ["tenant-0", "tenant-1", "tenant-2", "tenant-3"];
  return {
    client: [...client, ...repeats],
    finals: [...client, ...repeats].map(({ requestId, reason }) => ({
      requestId,
      ...(reason === undefined ? {} : { reason }),
    })),
    unsettled: [],
    failedAttempts: [],
    settled: client.map(({ requestId, tenant }) => ({
      requestId,
      tenant,
      tier: "small",
      costMicro: COST,
    })),
    provider: client.map(({ id }, n) => ({
      id,
      model: "small-model",
      inputTokens: 256,
      outputTokens: 5,
      credential: n < 5,
      whole: true,
    })),
    modelTier: { "small-model": "small", "large-model": "large" },
    prices: {
      small: { price_in: 150_000, price_out: 600_000 },
      large: { price_in: 3_000_000, price_out: 15_000_000 },
    },
    accounts: tenants.map(account),
    allowances: tenants.map((tenant) => ({ tenant, allowance: 10_000, granted: 5_000 })),
    grantedInRun: ["tenant-0", "tenant-1"],
    openSlots: [],
    leaks: [],
  };
}

// The n-th item, changed.
function change<T>(items: T[], n: number, fields: Partial<T>): void {
  items[n] = { ...(items[n] as T), ...fields };
}

test("a run in which everything holds has no findings", () => {
  expect(auditFindings(good())).toEqual([]);
});

test.each<[string, (e: Evidence) => void, string]>([
  [
    "money still reserved",
    (e) => {
      change(e.accounts, 0, { held: 7 });
    },
    "money: tenant-0 still has 7",
  ],
  [
    "a balance its reservations do not explain",
    (e) => {
      change(e.accounts, 0, { spent: 1 });
    },
    "money: tenant-0 is charged 1",
  ],
  [
    "a settle no router logged",
    (e) => {
      e.settled.splice(9, 1);
    },
    "money: tenant-1 settled",
  ],
  [
    "a cost that is not the provider's usage",
    (e) => {
      change(e.provider, 9, { inputTokens: 9_999 });
    },
    "money: MIX-t-9 used 1503",
  ],
  [
    "more granted than allowed",
    (e) => {
      change(e.allowances, 1, { allowance: 1 });
    },
    "money: tenant-1 was granted 5000 of 1",
  ],
  [
    "a grant no region holds",
    (e) => {
      change(e.accounts, 2, { lease: 1 });
    },
    "money: tenant-2 was granted 5000, its regions hold 1",
  ],
  [
    "a request still counted as open",
    (e) => {
      e.openSlots.push({ key: "site:x:inflight", count: 2 });
    },
    "slots: site:x:inflight still counts 2",
  ],
  [
    "restricted text on another tier",
    (e) => {
      change(e.provider, 7, { model: "large-model" });
    },
    "data class: MIX-t-7",
  ],
  [
    "a credential that arrived",
    (e) => {
      change(e.client, 3, { credentialGot: true });
    },
    "answers: MIX-t-3 got a credential",
  ],
  [
    "an answer cut off",
    (e) => {
      change(e.client, 3, { ending: "cut" });
    },
    "answers: MIX-t-3 was cut off",
  ],
  [
    "an answer nobody gave",
    (e) => {
      e.provider.splice(3, 1);
    },
    "answers: MIX-t-3 got a whole answer",
  ],
  [
    "an answer bought twice",
    (e) => {
      e.provider.push({ ...(e.provider[3] as Evidence["provider"][0]) });
    },
    "answers: MIX-t-3 was bought 2 times",
  ],
  [
    "a repeat that was answered",
    (e) => {
      change(e.client, 70, { status: 200, ending: "whole" });
    },
    "answers: MIX-t-0 was answered twice",
  ],
  [
    "prompt text in a log",
    (e) => {
      e.leaks.push("logs: router holds prompt text");
    },
    "logs: router holds prompt text",
  ],
  [
    "no final line",
    (e) => {
      e.finals.splice(3, 1);
    },
    "logs: first-mix-t-3 has 0 final lines",
  ],
  [
    "two final lines",
    (e) => {
      e.finals.push({ requestId: "first-mix-t-3" });
    },
    "logs: first-mix-t-3 has 2 final lines",
  ],
  [
    "a refusal logged with another reason",
    (e) => {
      change(e.finals, 70, { reason: "RATE_LIMITED" });
    },
    "the log says RATE_LIMITED",
  ],
  [
    "too few of a kind",
    (e) => {
      e.client = e.client.filter((c) => c.lane !== "batch");
    },
    'samples: only 0 requests of "lane batch"',
  ],
  [
    "nobody needed a grant",
    (e) => {
      e.grantedInRun = [];
    },
    "samples: fewer than two tenants needed a grant",
  ],
])("finds %s", (_, breakIt, expected) => {
  const evidence = good();
  breakIt(evidence);
  expect(auditFindings(evidence).join("\n")).toContain(expected);
});

test("after a crash: what it cut off is allowed, the same in another request is not", () => {
  const evidence = good();
  evidence.crashedAt = 10_100; // request 10 is open
  const cutOff = (n: number) => {
    change(evidence.client, n, { ending: "cut" });
    evidence.finals = evidence.finals.filter((l) => l.requestId !== `first-mix-t-${String(n)}`);
    evidence.settled = evidence.settled.filter((l) => l.requestId !== `first-mix-t-${String(n)}`);
  };
  cutOff(10);
  expect(auditFindings(evidence)).toEqual([]);
  evidence.finals.push({
    requestId: "first-mix-t-10",
    reason: "GATEWAY_UNAVAILABLE",
    byEdge: true,
  });
  expect(auditFindings(evidence)).toEqual([]);
  cutOff(20);
  const found = auditFindings(evidence).join("\n");
  expect(found).toContain("answers: MIX-t-20 was cut off");
  expect(found).toContain("logs: first-mix-t-20 has 0 final lines");
  expect(found).toContain("money: tenant-0 settled");
  expect(found).not.toContain("t-10");
});

test("a settle that failed may be missing or unlogged; in another request it is a finding", () => {
  const evidence = good();
  const lose = (n: number) => {
    evidence.settled = evidence.settled.filter((l) => l.requestId !== `first-mix-t-${String(n)}`);
  };
  evidence.unsettled = ["first-mix-t-10"];
  lose(10);
  expect(auditFindings(evidence)).toEqual([]);
  lose(20);
  expect(auditFindings(evidence).join("\n")).toContain("money: MIX-t-20 used");
});

test("a stopped region: only what was sent there meanwhile may have no answer and no line", () => {
  const evidence = good();
  evidence.unreachable = { region: "region-b", from: 9_000, to: 20_000 };
  const loseAnswer = (n: number) => {
    change(evidence.client, n, { ending: "cut", status: 0 });
    evidence.finals = evidence.finals.filter((l) => l.requestId !== `first-mix-t-${String(n)}`);
  };
  loseAnswer(14); // region B, at second 14
  expect(auditFindings(evidence)).toEqual([]);
  loseAnswer(15); // region A
  loseAnswer(39); // region B, long after
  const found = auditFindings(evidence).join("\n");
  expect(found).toContain("logs: first-mix-t-15 has 0 final lines");
  expect(found).toContain("logs: first-mix-t-39 has 0 final lines");
  expect(found).not.toContain("t-14");
});

test("an edge stopped with its region may cut off an answer that its router finished", () => {
  const evidence = good();
  evidence.unreachable = { region: "region-b", from: 9_000, to: 20_000 };
  change(evidence.client, 14, { ending: "cut", status: 0 }); // region B, logged and charged
  expect(auditFindings(evidence)).toEqual([]);
  change(evidence.client, 15, { ending: "cut", status: 0 }); // region A
  expect(auditFindings(evidence)).toEqual(["answers: MIX-t-15 was cut off without an error event"]);
});

test("a budget may be called used up only when it is", () => {
  const evidence = good();
  const refusal = { ending: "error" as const, status: 402, reason: "BUDGET_EXHAUSTED" };
  const refuse = (n: number) => {
    change(evidence.client, n, refusal);
    const id = `first-mix-t-${String(n)}`;
    evidence.provider = evidence.provider.filter((p) => p.id !== `MIX-t-${String(n)}`);
    evidence.finals = evidence.finals.map((l) =>
      l.requestId === id ? { ...l, reason: "BUDGET_EXHAUSTED" } : l,
    );
  };
  refuse(10);
  const tenant = evidence.client[10]?.tenant ?? "";
  const message = `money: MIX-t-10 was told its budget is used up, but ${tenant} has 5000 left`;
  expect(auditFindings(evidence)).toContain(message);
  for (const a of evidence.allowances) if (a.tenant === tenant) a.allowance = a.granted;
  expect(auditFindings(evidence).join("\n")).not.toContain("told its budget");
});

test("a failed call that the provider finished all the same is no second purchase", () => {
  const evidence = good();
  const answer = evidence.provider[10];
  if (answer === undefined) throw new Error("no record");
  evidence.provider.push({ ...answer, model: "other-model", outputTokens: 500 });
  evidence.failedAttempts = ["first-mix-t-10"];
  expect(auditFindings(evidence)).toEqual([]);
  evidence.failedAttempts = [];
  expect(auditFindings(evidence)).toEqual(["answers: MIX-t-10 was bought 2 times"]);
});
