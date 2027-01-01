// M4 exit proof (docs/plans/2026-12-16-m4-budget-ledger.md, Task 6), against the stack from
// scripts/stack-up.sh and the containers in deploy/local/compose.yaml. Every test gives a tenant of
// its own a budget (its tokens are signed with the dev key), so runs never share spend. The drills
// break the ledgers with scripts/ledger.sh; afterAll repairs whatever is left broken.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LEDGER_TEST_TENANTS } from "../../scripts/gen-keys.ts";
import { importHmacKey, parseAssertionKey } from "../../packages/auth/src/assertion.ts";
import { signedJson } from "../../packages/auth/src/signed-request.ts";
import {
  ROOT,
  ROUTER,
  ROUTER_B,
  devKeys,
  eventually,
  ledgerAdmin,
  ledgerDrill,
  logLines,
  metricValue,
  signedToken,
  signingKeyFile,
  warmKeys,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

afterAll(() => {
  ledgerDrill("repair");
}, 120_000);

const LEDGER_A = `http://127.0.0.1:${process.env.LEDGER_A_PORT ?? "3006"}`;
const BREAKER_OPEN_MS = 5_000; // LEDGER_BREAKER in apps/router/src/handler.ts
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// A 4,000-byte prompt and an output cap of 1 make the reserved and the actual cost close, so a
// small budget runs out in a few requests. On `small` (150,000 in / 600,000 out per million):
// reserved = ceil(((4,000 + 8 + 256) x 150,000 + 1 x 600,000) / 10^6) = 641;
// actual (the mock reports 1,000 prompt and 5 completion tokens) = ceil(150 + 3) = 153.
const PROMPT = "x".repeat(4000);
const RESERVED = 641;
const ACTUAL = 153;

type Spend = {
  month: string;
  grantedMicro: number;
  allowanceMicro?: number;
  spentMicro?: number;
  heldMicro?: number;
};
const spend = (tenant: string, ledger: "global" | "region-a" | "region-b") =>
  ledgerAdmin("spend", tenant, ledger) as unknown as Spend;

// A configured tenant that no test has used: every test that takes one makes its ledger grant money.
function unusedTenant(): string {
  const unused = LEDGER_TEST_TENANTS.find(
    (tenant) => !taken.has(tenant) && spend(tenant, "global").grantedMicro === 0,
  );
  if (unused === undefined) {
    throw new Error(
      "every ledger test tenant is used: remove the containers (docker compose down) and start again",
    );
  }
  taken.add(unused);
  return unused;
}
const taken = new Set<string>();

// An unused tenant with a budget, and a token for it in each region.
async function tenantWith(budget: string[]) {
  const tenant = unusedTenant();
  ledgerAdmin("budget", tenant, ...budget);
  const tokenFor = (region: string) =>
    signedToken(signingKeyFile("signing.json", region), { tenant, region });
  return {
    tenant,
    a: await tokenFor("region-a"),
    b: await tokenFor("region-b"),
  };
}

type Sent = { status: number; reason: string | null; tier: string | null; ms: number };

async function send(base: string, token: string, stream = true): Promise<Sent> {
  const started = Date.now();
  const response = await routerFetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      messages: [{ role: "user", content: PROMPT }],
      max_completion_tokens: 1,
      stream,
    }),
  });
  await response.text();
  return {
    status: response.status,
    reason: response.headers.get("x-llm-router-reason"),
    tier: response.headers.get("x-llm-router-tier"),
    ms: Date.now() - started,
  };
}

// Sends until the first refusal (or `limit` requests); returns every answer.
async function untilRefused(base: string, token: string, limit: number): Promise<Sent[]> {
  const sent: Sent[] = [];
  for (let i = 0; i < limit; i += 1) {
    const one = await send(base, token, i % 2 === 0);
    sent.push(one);
    if (one.status !== 200) break;
  }
  return sent;
}

// Waits out the router's ledger breaker and checks a paid request is served again.
async function servedAgain(base: string, token: string): Promise<boolean> {
  return eventually(async () => (await send(base, token)).status === 200, 15_000);
}

describe("budgets end to end (M4 exit proof)", () => {
  it("a paid request is served and the tenant's spend rises by its settled cost", async () => {
    const { tenant, a } = await tenantWith(["10000000", "stop"]);
    const sent = await send(ROUTER, a);
    expect(sent).toMatchObject({ status: 200, tier: "small" });
    expect(spend(tenant, "region-a")).toMatchObject({ spentMicro: ACTUAL, heldMicro: 0 });
  });

  it("stop: served until the allowance is spent, then 402 BUDGET_EXHAUSTED", async () => {
    const { tenant, a } = await tenantWith(["1000", "stop"]);
    const sent = await untilRefused(ROUTER, a, 10);
    const served = sent.filter((s) => s.status === 200).length;
    expect(served).toBeGreaterThan(0);
    expect(sent.at(-1)).toMatchObject({ status: 402, reason: "BUDGET_EXHAUSTED" });
    const region = spend(tenant, "region-a");
    expect(region.spentMicro).toBe(served * ACTUAL);
    expect((region.spentMicro ?? 0) + RESERVED).toBeGreaterThan(region.grantedMicro);
    expect(spend(tenant, "global").grantedMicro).toBeLessThanOrEqual(1000);
  });

  it("downgrade: moved to the free tier with BUDGET_DOWNGRADED", async () => {
    // The stack's fallback class allows only small (M5), so this uses the configured tenant whose
    // baseline (internal) keeps the free tier. Its budget is reset to 0 here.
    const tenant = "dev-tenant-internal";
    ledgerAdmin("budget", tenant, "0", "downgrade");
    const a = await signedToken(signingKeyFile("signing.json"), { tenant, region: "region-a" });
    expect(await send(ROUTER, a)).toMatchObject({
      status: 200,
      tier: "economy",
      reason: "BUDGET_DOWNGRADED",
    });
  });

  it("overage: served past the allowance until the cap, then 402", async () => {
    const { tenant, a } = await tenantWith(["0", "overage", "1000"]);
    const sent = await untilRefused(ROUTER, a, 10);
    expect(sent.filter((s) => s.status === 200).length).toBeGreaterThan(0);
    expect(sent.at(-1)).toMatchObject({ status: 402, reason: "BUDGET_EXHAUSTED" });
    expect(spend(tenant, "global").grantedMicro).toBeLessThanOrEqual(1000);
  });

  it("two regions spending one budget at once never reserve more than the allowance", async () => {
    const ALLOWANCE = 5000;
    const { tenant, a, b } = await tenantWith([String(ALLOWANCE), "stop"]);
    await warmKeys();
    // Waves of 10 at once (5 per region), under the tenant's in-flight cap, until both refuse.
    const refused = { a: false, b: false };
    const all: Sent[] = [];
    for (let wave = 0; wave < 10 && !(refused.a && refused.b); wave += 1) {
      const results = await Promise.all([
        ...Array.from({ length: 5 }, () => send(ROUTER, a)),
        ...Array.from({ length: 5 }, () => send(ROUTER_B, b)),
      ]);
      all.push(...results);
      results.slice(0, 5).forEach((r) => (refused.a ||= r.status === 402));
      results.slice(5).forEach((r) => (refused.b ||= r.status === 402));
    }
    // A new tenant's first wave sends every reserve to the global ledger at once; on a slow runner
    // some pass ledger_timeout_ms and fail closed (503, the reservation cancelled). Nothing else.
    const failedClosed = (r: Sent) => r.status === 503 && r.reason === "BUDGET_UNAVAILABLE";
    expect(all.filter((r) => r.status !== 200 && r.status !== 402).every(failedClosed)).toBe(true);
    expect(refused).toEqual({ a: true, b: true });
    // Those refusals counted reservations still held; once settled, they free some budget. One at
    // a time, with nothing held, each region is served until it refuses again.
    for (const [base, token] of [
      [ROUTER, a],
      [ROUTER_B, b],
      [ROUTER, a],
    ] as const) {
      const sent = await untilRefused(base, token, 30);
      all.push(...sent);
      expect(sent.at(-1)?.status).toBe(402);
    }

    const [ra, rb, g] = [
      spend(tenant, "region-a"),
      spend(tenant, "region-b"),
      spend(tenant, "global"),
    ];
    const spent = (ra.spentMicro ?? 0) + (rb.spentMicro ?? 0);
    expect(spent).toBe(all.filter((r) => r.status === 200).length * ACTUAL);
    expect(spent + (ra.heldMicro ?? 0) + (rb.heldMicro ?? 0)).toBeLessThanOrEqual(ALLOWANCE);
    expect(g.grantedMicro).toBeLessThanOrEqual(ALLOWANCE);
    expect(ra.grantedMicro + rb.grantedMicro).toBe(g.grantedMicro);
    // Refused with nothing held: what is left unspent is less than one reservation plus the other
    // region's unused lease.
    const unused = Math.max(
      ra.grantedMicro - (ra.spentMicro ?? 0),
      rb.grantedMicro - (rb.spentMicro ?? 0),
    );
    expect(ALLOWANCE - spent).toBeLessThan(RESERVED + unused);
  }, 60_000);
});

describe("ledger failure drills", () => {
  const failures = (since: number) =>
    logLines("router")
      .slice(since)
      .filter((line) => line.event === "ledger_unavailable")
      .map((line) => line.ledgerFailure);

  async function drill(
    breakWith: string[],
    repairWith: string[],
    expectFailure: readonly string[],
  ): Promise<void> {
    const { a } = await tenantWith(["100000000", "stop"]);
    expect((await send(ROUTER, a)).status).toBe(200);
    const since = logLines("router").length;
    ledgerDrill(...breakWith);
    try {
      // Three failures open the breaker: each is 503 within the reserve and cancel deadlines.
      for (let i = 0; i < 3; i += 1) {
        const sent = await send(ROUTER, a);
        expect(sent).toMatchObject({ status: 503, reason: "BUDGET_UNAVAILABLE" });
        expect(sent.ms).toBeLessThan(2_000);
      }
      for (const failure of failures(since)) expect(expectFailure).toContain(failure);
      const open = await send(ROUTER, a);
      expect(open).toMatchObject({ status: 503, reason: "BUDGET_UNAVAILABLE" });
      expect(logLines("router").slice(since)).toContainEqual(
        expect.objectContaining({ event: "ledger_breaker_open" }),
      );
    } finally {
      ledgerDrill(...repairWith);
    }
    await sleep(BREAKER_OPEN_MS);
    expect(await servedAgain(ROUTER, a)).toBe(true);
    expect(logLines("router").slice(since)).toContainEqual(
      expect.objectContaining({ event: "ledger_breaker_closed" }),
    );
  }

  it("PostgreSQL stopped: 503 BUDGET_UNAVAILABLE, the breaker opens, then closes after repair", async () => {
    await drill(["pg-stop"], ["pg-start"], ["unavailable", "timeout"]);
  }, 90_000);

  it("PostgreSQL paused: the same, bounded by ledger_timeout_ms", async () => {
    await drill(["pg-pause"], ["pg-resume"], ["timeout", "unavailable"]);
  }, 90_000);

  it("the regional ledger stopped: refused at once", async () => {
    await drill(["stop", "ledger-a"], ["start", "ledger-a"], ["connect"]);
  }, 90_000);

  it("a wrong ledger key fails closed, logged as auth, without opening the breaker", async () => {
    const { a } = await tenantWith(["100000000", "stop"]);
    const since = logLines("router").length;
    ledgerDrill("wrong-key");
    try {
      for (let i = 0; i < 4; i += 1) {
        expect(await send(ROUTER, a)).toMatchObject({ status: 503, reason: "BUDGET_UNAVAILABLE" });
      }
      expect(failures(since)).toEqual(["auth", "auth", "auth", "auth"]);
    } finally {
      ledgerDrill("right-key");
    }
    expect((await send(ROUTER, a)).status).toBe(200);
  }, 90_000);

  it("the global ledger stopped: both regions serve from their leases until they need more", async () => {
    // 100,000 a month: the first grant is 5% of it, 5,000, enough for about 28 requests.
    const { a, b } = await tenantWith(["100000", "stop"]);
    const regions = [
      [ROUTER, a],
      [ROUTER_B, b],
    ] as const;
    for (const [base, token] of regions) expect((await send(base, token)).status).toBe(200);
    ledgerDrill("stop", "ledger-global");
    try {
      for (const [base, token] of regions) {
        const sent = await untilRefused(base, token, 60);
        expect(sent.filter((s) => s.status === 200).length).toBeGreaterThan(3);
        expect(sent.at(-1)).toMatchObject({ status: 503, reason: "BUDGET_UNAVAILABLE" });
      }
    } finally {
      ledgerDrill("start", "ledger-global");
    }
    await sleep(BREAKER_OPEN_MS);
    for (const [base, token] of regions) expect(await servedAgain(base, token)).toBe(true);
  }, 90_000);

  // ADR 0033. frozen: the connection is accepted and nothing answers, so every grant waits for
  // global_timeout_ms.
  it.each([
    { state: "stopped", breakIt: ["stop", "ledger-global"], repair: ["start", "ledger-global"] },
    { state: "frozen", breakIt: ["frozen"], repair: ["near"] },
  ])(
    "the global ledger $state: tenants that need a grant do not stop the others",
    async ({ breakIt, repair }) => {
      const needsGrant = await tenantWith(["100000000", "stop"]);
      const funded = await tenantWith(["100000000", "stop"]);
      expect((await send(ROUTER, funded.a)).status).toBe(200); // its region now holds a grant
      const since = logLines("router").length;
      ledgerDrill(...breakIt);
      try {
        for (let i = 0; i < 5; i += 1) {
          const refused = await send(ROUTER, needsGrant.a);
          expect(refused).toMatchObject({ status: 503, reason: "BUDGET_UNAVAILABLE" });
          expect(refused.ms).toBeLessThan(1_000);
          expect((await send(ROUTER, funded.a)).status).toBe(200);
        }
        const burst = await Promise.all(
          Array.from({ length: 20 }, () => send(ROUTER, needsGrant.a)),
        );
        expect(burst.every((sent) => sent.reason === "BUDGET_UNAVAILABLE")).toBe(true);
        expect((await send(ROUTER, funded.a)).status).toBe(200);
      } finally {
        ledgerDrill(...repair);
      }
      expect(new Set(failures(since))).toEqual(new Set(["grant"]));
      // No breaker to wait for: the next request gets its grant.
      expect((await send(ROUTER, needsGrant.a)).status).toBe(200);
    },
    90_000,
  );

  it("the regional ledger back before the global one: its breaker closes", async () => {
    const needsGrant = await tenantWith(["100000000", "stop"]);
    ledgerDrill("stop", "ledger-global");
    ledgerDrill("stop", "ledger-a");
    try {
      for (let i = 0; i < 3; i += 1) await send(ROUTER, needsGrant.a);
      ledgerDrill("start", "ledger-a");
      const since = logLines("router").length;
      await sleep(BREAKER_OPEN_MS);
      expect((await send(ROUTER, needsGrant.a)).reason).toBe("BUDGET_UNAVAILABLE");
      expect(logLines("router").slice(since)).toContainEqual(
        expect.objectContaining({ event: "ledger_breaker_closed" }),
      );
    } finally {
      ledgerDrill("repair");
    }
  }, 90_000);

  it("a global ledger 100 ms away: a tenant's first paid request is served", async () => {
    const { tenant, a } = await tenantWith(["100000000", "stop"]);
    ledgerDrill("far", "100");
    try {
      const first = await send(ROUTER, a);
      expect(first.status).toBe(200);
      expect(first.ms).toBeGreaterThan(300); // a new connection: TCP, TLS and the grant
      expect(spend(tenant, "region-a").grantedMicro).toBeGreaterThan(0);
    } finally {
      ledgerDrill("near");
    }
  }, 90_000);

  it("the turn of the month: many first grants at once are served, some after one retry, within the allowance", async () => {
    const ALLOWANCE = 100_000_000;
    const tenants = [];
    for (let i = 0; i < 10; i += 1) tenants.push(await tenantWith([String(ALLOWANCE), "stop"]));
    const one = await tenantWith([String(ALLOWANCE), "stop"]);
    await warmKeys();
    const since = logLines("router").length;
    const first = await Promise.all(
      [...tenants.map(({ a }) => a), ...Array.from({ length: 10 }, () => one.a)].map(
        async (token) => ({ token, sent: await send(ROUTER, token) }),
      ),
    );
    // A machine with few processors cannot do all 20 within global_timeout_ms. What it cannot do in
    // time it refuses for that request only, and a retry after Retry-After is served (ADR 0033).
    const refused = first.filter(({ sent }) => sent.status !== 200);
    expect(refused.length).toBeLessThan(first.length);
    expect(refused.every(({ sent }) => sent.reason === "BUDGET_UNAVAILABLE")).toBe(true);
    expect(failures(since)).toEqual(refused.map(() => "grant"));
    await sleep(2_000);
    const again = await Promise.all(refused.map(({ token }) => send(ROUTER, token)));
    expect(again.map(({ status }) => status)).toEqual(again.map(() => 200));
    expect(spend(one.tenant, "global").grantedMicro).toBeLessThanOrEqual(ALLOWANCE);
    expect(spend(one.tenant, "region-a")).toMatchObject({ spentMicro: 10 * ACTUAL, heldMicro: 0 });
  }, 90_000);

  it("region B stopped entirely: region A serves on, also a request that needs a new grant", async () => {
    const regionB = (action: "stop" | "start") =>
      execFileSync(join(ROOT, "scripts/region-b.sh"), [action], { cwd: ROOT, stdio: "pipe" });
    const { tenant, a, b } = await tenantWith(["100000", "stop"]);
    regionB("stop");
    try {
      await expect(fetch(`${ROUTER_B}/healthz`)).rejects.toThrow();
      expect((await send(ROUTER, a)).status).toBe(200);
      expect(spend(tenant, "global").grantedMicro).toBeGreaterThan(0);
    } finally {
      regionB("start");
    }
    expect(await servedAgain(ROUTER_B, b)).toBe(true);
  }, 180_000);

  it("a settle that never arrives is charged in full by the sweep; a late settle corrects it", async () => {
    const { tenant } = await tenantWith(["100000000", "stop"]);
    const keys = devKeys("region-a/ledger.json") as Record<string, Record<string, string>>;
    const [kid, raw] = Object.entries(keys.ledger ?? {})[0] ?? ["", ""];
    const parsed = parseAssertionKey(kid, raw);
    if (parsed === undefined) throw new Error("no ledger key in .stack/keys/region-a/ledger.json");
    const signer = {
      kid,
      key: await importHmacKey(parsed.raw, "sign"),
      audience: "ledger",
      region: "region-a",
    };
    const call = async (path: string, body: unknown) => {
      const init = await signedJson("POST", path, body, signer, randomUUID(), Date.now());
      return fetch(`${LEDGER_A}${path}`, init);
    };
    const key = randomUUID();
    const reserved = await call("/v1/reservations", {
      reservationKey: key,
      tenant,
      amountMicro: 1000,
      holdMs: 1000,
    });
    expect(reserved.status).toBe(201);
    expect(spend(tenant, "region-a")).toMatchObject({ heldMicro: 1000, spentMicro: 0 });
    // Past the hold time and the 60 s grace, the sweep (here run by hand) charges it in full.
    await sleep(62_000);
    ledgerAdmin("expire", "region-a");
    expect(spend(tenant, "region-a")).toMatchObject({ heldMicro: 0, spentMicro: 1000 });
    const late = await call(`/v1/reservations/${key}/settle`, { tenant, actualMicro: 200 });
    expect(late.status).toBe(200);
    expect(spend(tenant, "region-a")).toMatchObject({ heldMicro: 0, spentMicro: 200 });
  }, 90_000);
});

describe("budget metrics", () => {
  it("counts log events by budget outcome and ledger failure, with reserve and settle times", async () => {
    expect(
      await eventually(
        async () =>
          (await metricValue("llm_router_log_events_total", {
            event: "reservation_created",
            budgetOutcome: "reserved",
          })) > 0 &&
          (await metricValue("llm_router_log_events_total", { ledgerFailure: "auth" })) > 0 &&
          (await metricValue("llm_router_ledger_call_duration_milliseconds_count")) > 0 &&
          (await metricValue("llm_router_settle_call_duration_milliseconds_count")) > 0,
        20_000,
      ),
    ).toBe(true);
  }, 30_000);
});
