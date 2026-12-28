// The global ledger's SQL functions (apps/ledger/sql/003_global.sql). Times are fixed with the
// *_at variants.
import { beforeEach, describe, expect, test } from "vitest";
import { asLedger, pgbench, rows, value } from "../../../../tests/postgres/postgres.ts";

const DB = "ledger_global";
const NOW = "'2026-12-15 12:00:00+00'";

const budget = (tenant: string, allowance: number, policy = "stop", cap = "NULL") =>
  value(
    DB,
    `SELECT ledger.ledger_set_budget_at('${tenant}', ${String(allowance)}, '${policy}', ${cap}, ${NOW})`,
  );
const grant = (region: string, tenant: string, shortfall: number, month = "2026-12", at = NOW) =>
  rows(
    DB,
    `SELECT * FROM ledger.ledger_grant_at('${region}', '${tenant}', '${month}', ${String(shortfall)}, 50000, ${at})`,
  )[0];
const granted = (tenant: string) =>
  Number(
    value(DB, `SELECT coalesce(sum(granted), 0) FROM ledger.months WHERE tenant = '${tenant}'`),
  );

beforeEach(() => {
  rows(DB, "TRUNCATE ledger.grants, ledger.months, ledger.budgets");
});

describe("grant sizing (plan D8)", () => {
  test("the larger of the shortfall and 5 % of the allowance", () => {
    budget("t", 1_000_000);
    expect(grant("region-a", "t", 1)).toEqual(["granted", "50000", "stop", "f", "950000"]);
    expect(grant("region-a", "t", 120_000)).toEqual(["granted", "170000", "stop", "f", "830000"]);
    expect(grant("region-b", "t", 10)).toEqual(["granted", "50000", "stop", "f", "780000"]);
    expect(granted("t")).toBe(220_000);
  });

  test("the 5 % chunk never takes more than half of what remains, and nothing beyond it", () => {
    budget("t", 100); // chunk 5
    expect(grant("region-a", "t", 94)?.[1]).toBe("94"); // remaining 6
    expect(grant("region-b", "t", 1)?.[1]).toBe("3"); // min(5, ceil(6 / 2))
    expect(grant("region-b", "t", 1)?.[1]).toBe("5"); // remaining 3: min(5, 2) = 2
    expect(grant("region-b", "t", 50)?.[1]).toBe("6"); // remaining 1: all of it
    expect(grant("region-b", "t", 50)?.[1]).toBe("6"); // nothing left: unchanged
    expect(grant("region-b", "t", 50)?.[4]).toBe("0"); // and says so (M6 plan Task 0b)
    expect(granted("t")).toBe(100);
  });

  test("stop and downgrade never grant past the allowance; overage stops at allowance plus cap", () => {
    budget("s", 100, "downgrade");
    grant("region-a", "s", 1000);
    expect(granted("s")).toBe(100);
    budget("o", 100, "overage", "20");
    expect(grant("region-a", "o", 90)).toEqual(["granted", "90", "overage", "f", "30"]);
    expect(grant("region-a", "o", 25)).toEqual(["granted", "115", "overage", "t", "5"]);
    expect(grant("region-a", "o", 25)).toEqual(["granted", "120", "overage", "t", "0"]);
    expect(granted("o")).toBe(120);
  });

  test("two regions granting at once never exceed the allowance", () => {
    budget("conc", 10_000);
    const script = [
      "\\set r random(0, 1)",
      `SELECT ledger.ledger_grant_at(CASE :r WHEN 0 THEN 'region-a' ELSE 'region-b' END, 'conc', '2026-12', 37, 50000, ${NOW});`,
      "",
    ].join("\n");
    const run = pgbench(DB, script, { clients: 20, transactions: 20 });
    expect(run.status, run.output).toBe(0);
    expect(granted("conc")).toBe(10_000);
    expect(value(DB, "SELECT sum(region_total) FROM ledger.grants WHERE tenant = 'conc'")).toBe(
      "10000",
    );
  });

  test("lowering an allowance below what is granted stops new grants and keeps old ones", () => {
    budget("t", 100);
    grant("region-a", "t", 80);
    budget("t", 50);
    expect(grant("region-a", "t", 10)?.[1]).toBe("80");
    expect(granted("t")).toBe(80);
  });
});

describe("months", () => {
  test("the previous month is accepted only in the first 10 minutes after midnight UTC", () => {
    budget("t", 1000);
    expect(grant("region-a", "t", 10, "2026-12", "'2027-01-01 00:09:59+00'")?.[0]).toBe("granted");
    expect(grant("region-a", "t", 10, "2026-12", "'2027-01-01 00:10:01+00'")?.[0]).toBe("closed");
    expect(grant("region-a", "t", 10, "2027-01", "'2027-01-01 00:10:01+00'")?.[0]).toBe("granted");
    expect(grant("region-a", "t", 10, "2027-02", "'2027-01-01 00:10:01+00'")?.[0]).toBe("closed");
  });

  test("a tenant without a budget is missing", () => {
    expect(grant("region-a", "nobody", 10)).toEqual(["missing", "0", "", "f", "0"]);
  });
});

describe("privileges", () => {
  test("the global role runs the service functions but not the test variants or regional ones", () => {
    expect(
      asLedger("global", "SELECT ledger.ledger_set_budget('p', 100, 'stop', NULL)").status,
    ).toBe(0);
    expect(
      asLedger(
        "global",
        "SELECT outcome FROM ledger.ledger_grant('region-a', 'p', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), 10, 50000)",
      ).output,
    ).toBe("granted");
    expect(
      asLedger("global", "SELECT allowance, granted FROM ledger.ledger_spend('p', NULL)").output,
    ).toBe("100|10");
    expect(
      asLedger("global", `SELECT ledger.ledger_set_budget_at('p', 1, 'stop', NULL, now())`).output,
    ).toMatch(/permission denied for function/u);
    expect(asLedger("global", "SELECT ledger.ledger_expire(1)").output).toMatch(/does not exist/u);
  });
});
