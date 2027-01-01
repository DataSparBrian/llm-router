import { randomUUID } from "node:crypto";
import type { GrantRow, ReserveRow } from "../src/db.ts";
import { DbError } from "../src/db.ts";
import { describe, expect, test } from "vitest";
import { handleRequest } from "../src/handler.ts";
import { sharePpm } from "../src/settings.ts";
import {
  DB_PASSWORD,
  GLOBAL_VARIABLES,
  KEYS,
  NOW,
  REGIONAL_VARIABLES,
  captureLog,
  deps,
  fakeGlobal,
  fakeRegional,
  signed,
} from "./helpers.ts";

const KEY = randomUUID();
const RESERVE = { reservationKey: KEY, tenant: "tenant-a", amountMicro: 50, holdMs: 60_000 };
const SHORT: ReserveRow = { outcome: "short", month: "2026-12", shortfall: 30, available: 20 };

// A regional ledger whose global ledger is the real handler over a fake database, reached
// through a fake fetch: the grant request is signed and verified as in production.
function regionalWithGlobal(reserves: ReserveRow[], grant?: GrantRow) {
  const regional = fakeRegional(reserves);
  const global = fakeGlobal(grant);
  const globalLog = captureLog();
  const globalDeps = deps(GLOBAL_VARIABLES, { global: global.db, log: globalLog.log });
  const requests: string[] = [];
  const fetch = (async (input: string, init?: RequestInit) => {
    requests.push(input);
    return handleRequest(new Request(input, init), globalDeps);
  }) as typeof globalThis.fetch;
  const { log, lines, events } = captureLog();
  return {
    regional,
    global,
    requests,
    lines,
    events,
    globalEvents: globalLog.events,
    deps: deps(REGIONAL_VARIABLES, { regional: regional.db, fetch, log }),
  };
}

async function json(response: Response): Promise<unknown> {
  return response.json() as Promise<unknown>;
}

describe("reserve", () => {
  test("a reserve that fits is 201 and never calls the global ledger", async () => {
    const stack = regionalWithGlobal([{ outcome: "reserved", month: "2026-12" }]);
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      stack.deps,
    );
    expect(response.status).toBe(201);
    expect(await json(response)).toEqual({ outcome: "reserved", month: "2026-12" });
    expect(stack.requests).toEqual([]);
    expect(stack.regional.calls).toEqual(["reserve tenant-a 50 60000"]);
  });

  test("a short reserve asks for the shortfall, sets the returned total and retries once", async () => {
    const stack = regionalWithGlobal([SHORT, { outcome: "reserved", month: "2026-12" }]);
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      stack.deps,
    );
    expect(response.status).toBe(201);
    expect(stack.requests).toEqual(["http://global.test/v1/leases/grant"]);
    expect(stack.global.calls).toEqual(["grant region-a tenant-a 2026-12 30 50000"]);
    expect(stack.regional.calls).toEqual([
      "reserve tenant-a 50 60000",
      "known tenant-a 2026-12",
      "lease tenant-a 2026-12 500 stop false 400",
      "reserve tenant-a 50 60000",
    ]);
    for (const events of [stack.events(), stack.globalEvents()]) {
      expect(events.find((e) => e.event === "lease_granted")?.tenant).toBe("tenant-a");
    }
  });

  test("overage is reported as such", async () => {
    const stack = regionalWithGlobal([SHORT, { outcome: "overage", month: "2026-12" }], {
      outcome: "granted",
      regionTotal: 900,
      policy: "overage",
      overage: true,
      globalLeft: 10,
    });
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      stack.deps,
    );
    expect(await json(response)).toEqual({ outcome: "overage", month: "2026-12" });
    expect(stack.regional.calls[2]).toBe("lease tenant-a 2026-12 900 overage true 10");
  });

  test("still short after a grant: exhausted with the tenant's policy, 200", async () => {
    for (const [policy, expected] of [
      ["downgrade", "downgrade"],
      ["stop", "stop"],
      ["overage", "stop"],
    ] as const) {
      const stack = regionalWithGlobal([SHORT, { ...SHORT, available: 7 }], {
        outcome: "granted",
        regionTotal: 500,
        policy,
        overage: false,
        globalLeft: 0,
      });
      const response = await handleRequest(
        await signed("POST", "/v1/reservations", RESERVE, "ledger"),
        stack.deps,
      );
      expect(response.status, policy).toBe(200);
      expect(await json(response)).toEqual({
        outcome: "exhausted",
        policy: expected,
        availableMicro: 7,
      });
      expect(stack.events().map((e) => e.event)).toContain("budget_exhausted");
    }
  });

  test("short again because others took the slice: asks again while the global ledger has money", async () => {
    const stack = regionalWithGlobal([
      SHORT,
      { ...SHORT, shortfall: 12 },
      { outcome: "reserved", month: "2026-12" },
    ]);
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      stack.deps,
    );
    expect(response.status).toBe(201);
    expect(stack.global.calls).toEqual([
      "grant region-a tenant-a 2026-12 30 50000",
      "grant region-a tenant-a 2026-12 12 50000",
    ]);
    expect(stack.events().map((e) => e.event)).not.toContain("budget_exhausted");
  });

  test("short every time until the limit: the grant failed, the budget is not used up", async () => {
    const stack = regionalWithGlobal(Array.from({ length: 50 }, () => SHORT));
    let now = NOW;
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      { ...stack.deps, now: () => (now += 5) },
    );
    expect(response.status).toBe(503);
    expect(stack.events().at(-1)?.reason).toBe("GRANT_UNAVAILABLE");
  });

  test("a grant that leaves the month used up says so, and the region marks it (M6 Task 0b)", async () => {
    const stack = regionalWithGlobal([SHORT, SHORT], {
      outcome: "granted",
      regionTotal: 500,
      policy: "downgrade",
      overage: false,
      globalLeft: 0,
    });
    await handleRequest(await signed("POST", "/v1/reservations", RESERVE, "ledger"), stack.deps);
    expect(stack.regional.calls).toContain("lease tenant-a 2026-12 500 downgrade false 0");
  });

  test("while the global ledger is known empty, a short reserve is exhausted without asking it", async () => {
    for (const [policy, expected] of [
      ["downgrade", "downgrade"],
      ["stop", "stop"],
      ["overage", "stop"],
    ] as const) {
      const regional = fakeRegional([SHORT], policy);
      const fetch = (() =>
        Promise.reject(new Error("must not be called"))) as typeof globalThis.fetch;
      const { log, events } = captureLog();
      const response = await handleRequest(
        await signed("POST", "/v1/reservations", RESERVE, "ledger"),
        deps(REGIONAL_VARIABLES, { regional: regional.db, fetch, log }),
      );
      expect(response.status, policy).toBe(200);
      expect(await json(response)).toEqual({
        outcome: "exhausted",
        policy: expected,
        availableMicro: 20,
      });
      expect(regional.calls).toEqual(["reserve tenant-a 50 60000", "known tenant-a 2026-12"]);
      expect(events().map((e) => e.event)).toContain("budget_exhausted");
    }
  });

  test("a tenant without a budget is missing, 200, logged budget_missing", async () => {
    const stack = regionalWithGlobal([SHORT], { outcome: "missing" });
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      stack.deps,
    );
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ outcome: "missing" });
    expect(stack.events().map((e) => e.event)).toContain("budget_missing");
  });

  test("a key used with another amount is 409", async () => {
    const stack = regionalWithGlobal([{ outcome: "conflict" }]);
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      stack.deps,
    );
    expect(response.status).toBe(409);
    expect(response.headers.get("x-llm-router-reason")).toBe("RESERVATION_CONFLICT");
  });

  test("a global ledger that does not answer within global_timeout_ms is 503", async () => {
    const regional = fakeRegional([SHORT]);
    const hang = (() => new Promise<Response>(() => undefined)) as typeof fetch;
    const { log, events } = captureLog();
    const started = Date.now();
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      deps(
        { ...REGIONAL_VARIABLES, global_timeout_ms: "50" },
        { regional: regional.db, fetch: hang, log },
      ),
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(response.status).toBe(503);
    expect(response.headers.get("x-llm-router-reason")).toBe("GRANT_UNAVAILABLE");
    expect(response.headers.get("retry-after")).toBe("2");
    expect(events().find((e) => e.event === "ledger_unavailable")).toMatchObject({
      ledgerFailure: "timeout",
    });
  });

  test("time the database took counts against global_timeout_ms", async () => {
    const regional = fakeRegional([SHORT]);
    let clock = NOW;
    const slow = {
      ...regional.db,
      reserve: (...args: Parameters<typeof regional.db.reserve>) => {
        clock += 50;
        return regional.db.reserve(...args);
      },
    };
    let calls = 0;
    const fetch: typeof globalThis.fetch = () => {
      calls += 1;
      return Promise.reject(new Error("too late"));
    };
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      deps(
        { ...REGIONAL_VARIABLES, global_timeout_ms: "50" },
        { regional: slow, fetch, now: () => clock },
      ),
    );
    expect(response.headers.get("x-llm-router-reason")).toBe("GRANT_UNAVAILABLE");
    expect(calls).toBe(0);
  });

  test("a global ledger that cannot be reached, errs or refuses is 503 with its class", async () => {
    const cases: [typeof fetch, string][] = [
      [() => Promise.reject(new Error("refused")), "connect"],
      [() => Promise.resolve(new Response("", { status: 503 })), "unavailable"],
      [() => Promise.resolve(new Response("", { status: 401 })), "auth"],
      [() => Promise.resolve(new Response("{}", { status: 200 })), "contract"],
    ];
    for (const [fetch, failure] of cases) {
      const { log, events } = captureLog();
      const response = await handleRequest(
        await signed("POST", "/v1/reservations", RESERVE, "ledger"),
        deps(REGIONAL_VARIABLES, { regional: fakeRegional([SHORT]).db, fetch, log }),
      );
      expect(response.status, failure).toBe(503);
      expect(response.headers.get("x-llm-router-reason"), failure).toBe("GRANT_UNAVAILABLE");
      expect(events().find((e) => e.event === "ledger_unavailable")?.ledgerFailure).toBe(failure);
    }
  });

  test("a database that is unavailable is 503 LEDGER_UNAVAILABLE; a defect is 500", async () => {
    const failing = (kind: "unavailable" | "defect") => {
      const regional = fakeRegional();
      regional.db.reserve = () => Promise.reject(new DbError(kind, "test"));
      return regional.db;
    };
    const unavailable = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      deps(REGIONAL_VARIABLES, { regional: failing("unavailable") }),
    );
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("x-llm-router-reason")).toBe("LEDGER_UNAVAILABLE");
    const defect = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "ledger"),
      deps(REGIONAL_VARIABLES, { regional: failing("defect") }),
    );
    expect(defect.status).toBe(500);
  });

  test("bodies that fail the schema are 400; amounts are never trusted", async () => {
    for (const body of [
      { ...RESERVE, amountMicro: -1 },
      { ...RESERVE, reservationKey: `req-${randomUUID()}` },
      { ...RESERVE, extra: 1 },
    ]) {
      const response = await handleRequest(
        await signed("POST", "/v1/reservations", body, "ledger"),
        deps(REGIONAL_VARIABLES, { regional: fakeRegional().db }),
      );
      expect(response.status).toBe(400);
    }
  });
});

describe("settle, expire and spend", () => {
  test("settle answers what is charged; cancel is settle 0; another tenant's key is 409", async () => {
    const regional = fakeRegional();
    const { log, events } = captureLog();
    const d = deps(REGIONAL_VARIABLES, { regional: regional.db, log });
    const path = `/v1/reservations/${KEY}/settle`;
    const settled = await handleRequest(
      await signed("POST", path, { tenant: "tenant-a", actualMicro: 12 }, "ledger"),
      d,
    );
    expect(await json(settled)).toEqual({ settledMicro: 12 });
    const cancelled = await handleRequest(
      await signed("POST", path, { tenant: "tenant-a", actualMicro: 0 }, "ledger"),
      d,
    );
    expect(await json(cancelled)).toEqual({ settledMicro: 0 });
    const conflict = await handleRequest(
      await signed("POST", path, { tenant: "other-tenant", actualMicro: 5 }, "ledger"),
      d,
    );
    expect(conflict.status).toBe(409);
    const reservations = events().filter((e) => String(e.event).startsWith("reservation_"));
    expect(reservations.map((e) => [e.event, e.tenant, e.costMicro])).toEqual([
      ["reservation_settled", "tenant-a", 12],
      ["reservation_cancelled", "tenant-a", 0],
    ]);
  });

  test("a settle path whose key is not a UUID matches no route (404)", async () => {
    const response = await handleRequest(
      await signed(
        "POST",
        "/v1/reservations/req-12345678/settle",
        { tenant: "t", actualMicro: 1 },
        "ledger",
      ),
      deps(REGIONAL_VARIABLES, { regional: fakeRegional().db }),
    );
    expect(response.status).toBe(404);
  });

  test("the sweep takes an empty body (500 rows) or a smaller batch", async () => {
    const regional = fakeRegional();
    const { log, events } = captureLog();
    const d = deps(REGIONAL_VARIABLES, { regional: regional.db, log });
    expect(
      await json(
        await handleRequest(await signed("POST", "/v1/admin/expire", undefined, "admin"), d),
      ),
    ).toEqual({ expired: 3 });
    await handleRequest(await signed("POST", "/v1/admin/expire", { maxRows: 20 }, "admin"), d);
    expect(regional.calls).toEqual(["expire 500", "expire 20"]);
    expect(events().filter((e) => e.event === "reservation_expired")).toHaveLength(2);
  });

  test("spend: regional reports lease, holds and spend; global the allowance and grants", async () => {
    const regional = await handleRequest(
      await signed("GET", "/v1/admin/spend/tenant-a?month=2026-11", undefined, "admin"),
      deps(REGIONAL_VARIABLES, { regional: fakeRegional().db }),
    );
    expect(await json(regional)).toEqual({
      month: "2026-11",
      grantedMicro: 100,
      heldMicro: 10,
      spentMicro: 20,
    });
    const global = await handleRequest(
      await signed("GET", "/v1/admin/spend/tenant-a", undefined, "admin", { region: "global" }),
      deps(GLOBAL_VARIABLES, { global: fakeGlobal().db }),
    );
    expect(await json(global)).toEqual({
      month: "2026-12",
      allowanceMicro: 1000,
      grantedMicro: 400,
    });
    const badMonth = await handleRequest(
      await signed("GET", "/v1/admin/spend/tenant-a?month=2026-13", undefined, "admin"),
      deps(REGIONAL_VARIABLES, { regional: fakeRegional().db }),
    );
    expect(badMonth.status).toBe(400);
  });
});

describe("global ledger", () => {
  const grantFor = (region: string) => ({
    region,
    tenant: "t",
    month: "2026-12",
    shortfallMicro: 5,
  });

  test("a grant is only for the region whose key signed the call (M9 plan D13)", async () => {
    const global = fakeGlobal();
    const { log, events } = captureLog();
    const d = deps(GLOBAL_VARIABLES, { global: global.db, log });
    const ask = async (region: string) =>
      handleRequest(
        await signed("POST", "/v1/leases/grant", grantFor(region), "globalB", { region: "global" }),
        d,
      );
    const refused = await ask("region-a");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("x-llm-router-reason")).toBe("ASSERTION_INVALID");
    expect(events().at(-1)).toMatchObject({ assertionFailure: "wrong_region" });
    expect(global.calls).toEqual([]);
    expect((await ask("region-b")).status).toBe(200);
    expect(global.calls).toEqual([expect.stringMatching(/^grant region-b t /)]);
  });

  test.each([
    ["a key without a region", "gk1:KEY"],
    ["an empty region", "/gk1:KEY"],
    ["one key of two without a region", "region-a/gk1:KEY,gk2:KEY"],
    ["one key id for two regions", "region-a/gk1:KEY,region-b/gk1:KEY"],
  ])("caller_keys with %s is a wrong setting", async (_, keys) => {
    const key = Buffer.from(KEYS.global).toString("base64url");
    const variables = { ...GLOBAL_VARIABLES, caller_keys: keys.replaceAll("KEY", key) };
    const response = await handleRequest(
      await signed("POST", "/v1/leases/grant", grantFor("region-a"), "global", {
        region: "global",
      }),
      deps(variables, { global: fakeGlobal().db }),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("x-llm-router-reason")).toBe("CONFIG_INVALID");
  });

  test("a grant for a closed month is 409 MONTH_CLOSED", async () => {
    const response = await handleRequest(
      await signed(
        "POST",
        "/v1/leases/grant",
        { region: "region-a", tenant: "t", month: "2026-10", shortfallMicro: 5 },
        "global",
        { region: "global" },
      ),
      deps(GLOBAL_VARIABLES, { global: fakeGlobal({ outcome: "closed" }).db }),
    );
    expect(response.status).toBe(409);
    expect(response.headers.get("x-llm-router-reason")).toBe("MONTH_CLOSED");
  });

  test("a budget is set with PUT (204); an overage budget needs a cap", async () => {
    const global = fakeGlobal();
    const d = deps(GLOBAL_VARIABLES, { global: global.db });
    const ok = await handleRequest(
      await signed(
        "PUT",
        "/v1/admin/budgets/tenant-a",
        { allowanceMicro: 1000, policy: "overage", overageCapMicro: 100 },
        "admin",
        { region: "global" },
      ),
      d,
    );
    expect(ok.status).toBe(204);
    const bad = await handleRequest(
      await signed(
        "PUT",
        "/v1/admin/budgets/tenant-a",
        { allowanceMicro: 1000, policy: "overage" },
        "admin",
        { region: "global" },
      ),
      d,
    );
    expect(bad.status).toBe(400);
    expect(global.calls).toEqual(["budget tenant-a 1000 overage 100"]);
  });

  test("routes of the other role are 404", async () => {
    const response = await handleRequest(
      await signed("POST", "/v1/reservations", RESERVE, "global", { region: "global" }),
      deps(GLOBAL_VARIABLES, { global: fakeGlobal().db }),
    );
    expect(response.status).toBe(404);
  });
});

describe("assertions (plan D10)", () => {
  test("missing, malformed, stale, wrong-region and unknown keys are 401 before the body is read", async () => {
    const regional = fakeRegional([{ outcome: "reserved", month: "2026-12" }]);
    const d = deps(REGIONAL_VARIABLES, { regional: regional.db });
    const unsigned = new Request("http://ledger.test/v1/reservations", {
      method: "POST",
      body: JSON.stringify(RESERVE),
    });
    const stale = await signed("POST", "/v1/reservations", RESERVE, "ledger", {
      nowMs: NOW - 120_000,
    });
    const wrongRegion = await signed("POST", "/v1/reservations", RESERVE, "ledger", {
      region: "region-b",
    });
    const unknown = await signed("POST", "/v1/reservations", RESERVE, "other");
    for (const request of [unsigned, stale, wrongRegion, unknown]) {
      const response = await handleRequest(request, d);
      expect(response.status).toBe(401);
      expect(response.headers.get("x-llm-router-reason")).toBe("ASSERTION_INVALID");
    }
    expect(regional.calls).toEqual([]);
  });

  test("admin routes refuse the ledger and ledger-global keys; the grant route refuses ledger keys", async () => {
    const regional = deps(REGIONAL_VARIABLES, { regional: fakeRegional().db });
    const asRouter = await handleRequest(
      await signed("POST", "/v1/admin/expire", undefined, "ledger"),
      regional,
    );
    expect(asRouter.status).toBe(401);
    const asRouterWithAdminAudience = await handleRequest(
      await signed("POST", "/v1/admin/expire", undefined, "ledger", { audience: "ledger-admin" }),
      regional,
    );
    expect(asRouterWithAdminAudience.status).toBe(401);
    const global = deps(GLOBAL_VARIABLES, { global: fakeGlobal().db });
    const budgetAsRegion = await handleRequest(
      await signed("PUT", "/v1/admin/budgets/t", { allowanceMicro: 1, policy: "stop" }, "global", {
        region: "global",
      }),
      global,
    );
    expect(budgetAsRegion.status).toBe(401);
    const grantAsRouter = await handleRequest(
      await signed(
        "POST",
        "/v1/leases/grant",
        { region: "region-a", tenant: "t", month: "2026-12", shortfallMicro: 5 },
        "ledger",
        { region: "global", audience: "ledger-global" },
      ),
      global,
    );
    expect(grantAsRouter.status).toBe(401);
  });
});

describe("settings and logs", () => {
  test("missing or invalid variables are CONFIG_INVALID, never a crash", async () => {
    for (const change of [
      { ledger_role: "edge" },
      { db_password: "" },
      { db_host: "not a host" },
      { global_key: "short" },
      { global_timeout_ms: "0" },
    ]) {
      const response = await handleRequest(
        await signed("POST", "/v1/reservations", RESERVE, "ledger"),
        deps({ ...REGIONAL_VARIABLES, ...change }, { regional: fakeRegional().db }),
      );
      expect(response.status, JSON.stringify(change)).toBe(500);
      expect(response.headers.get("x-llm-router-reason")).toBe("CONFIG_INVALID");
    }
    const share = await handleRequest(
      await signed("GET", "/v1/admin/spend/t", undefined, "admin", { region: "global" }),
      deps({ ...GLOBAL_VARIABLES, lease_chunk_share: "5%" }, { global: fakeGlobal().db }),
    );
    expect(share.status).toBe(500);
  });

  test("a share is read exactly as parts per million", () => {
    expect(sharePpm("0.05")).toBe(50_000);
    expect(sharePpm("1")).toBe(1_000_000);
    expect(sharePpm("0.000001")).toBe(1);
    expect(sharePpm("1.5")).toBeUndefined();
    expect(sharePpm("0.0000001")).toBeUndefined();
  });

  test("no log line carries a password, a key or a reservation key", async () => {
    const stack = regionalWithGlobal([SHORT, { outcome: "reserved", month: "2026-12" }]);
    await handleRequest(await signed("POST", "/v1/reservations", RESERVE, "ledger"), stack.deps);
    await handleRequest(await signed("POST", "/v1/reservations", RESERVE, "other"), stack.deps);
    const text = stack.lines.join("\n");
    expect(stack.lines.length).toBeGreaterThan(2);
    for (const secret of [
      DB_PASSWORD,
      KEY,
      ...Object.values(KEYS).map((k) => Buffer.from(k).toString("base64url")),
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test("healthz needs nothing", async () => {
    const response = await handleRequest(new Request("http://ledger.test/healthz"), deps({}));
    expect(response.status).toBe(200);
  });
});
