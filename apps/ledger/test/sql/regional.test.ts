// The regional ledger's SQL functions (apps/ledger/sql/002_regional.sql), run in the local
// region-a database. Times are fixed with the *_at variants.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import { asLedger, pgbench, rows, value } from "../../../../tests/postgres/postgres.ts";

const DB = "ledger_region_a";
const MID_MONTH = "'2026-12-15 12:00:00+00'";
const KEY = randomUUID(); // generated, so no secret-shaped literal is committed
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// globalLeft: what the global ledger had left after the grant; 0 marks it empty for 5 s.
const lease = (tenant: string, total: number, month = "2026-12", globalLeft = 1, at = MID_MONTH) =>
  value(
    DB,
    `SELECT ledger.ledger_set_lease_at('${tenant}', '${month}', ${String(total)}, 'stop', false, ${String(globalLeft)}, ${at})`,
  );
const knownEmpty = (tenant: string, month: string, at: string) =>
  value(DB, `SELECT ledger.ledger_known_empty_at('${tenant}', '${month}', ${at})`);
const reserve = (tenant: string, k: string, amount: number, at = MID_MONTH, holdMs = 60_000) =>
  rows(
    DB,
    `SELECT * FROM ledger.ledger_reserve_at('${tenant}', '${k}', ${String(amount)}, ${String(holdMs)}, ${at})`,
  )[0];
const settle = (tenant: string, k: string, actual: number, at = MID_MONTH) =>
  value(DB, `SELECT ledger.ledger_settle_at('${tenant}', '${k}', ${String(actual)}, ${at})`);
const balance = (tenant: string, month = "2026-12") =>
  rows(
    DB,
    `SELECT lease, held, spent FROM ledger.balances WHERE tenant = '${tenant}' AND month = '${month}'`,
  )[0]?.map(Number);

beforeEach(() => {
  rows(DB, "TRUNCATE ledger.balances, ledger.reservations");
});

describe("reserve", () => {
  test("holds the amount against the lease, and reports what is short when it does not fit", () => {
    lease("t", 100);
    expect(reserve("t", key(1), 60)).toEqual(["reserved", "2026-12", "0", "0"]);
    expect(reserve("t", key(2), 50)).toEqual(["short", "2026-12", "10", "40"]);
    expect(balance("t")).toEqual([100, 60, 0]);
    expect(value(DB, `SELECT count(*) FROM ledger.reservations WHERE key = '${key(2)}'`)).toBe("0");
  });

  test("a tenant with no lease is short by the whole amount", () => {
    expect(reserve("new", key(1), 25)).toEqual(["short", "2026-12", "25", "0"]);
  });

  test("after a settle above its reservation, the shortfall covers the deficit too", () => {
    lease("deficit", 100);
    reserve("deficit", key(1), 100);
    settle("deficit", key(1), 130); // recorded in full: 30 over the lease
    expect(reserve("deficit", key(2), 50)).toEqual(["short", "2026-12", "80", "0"]);
    lease("deficit", 180); // a grant of the shortfall
    expect(reserve("deficit", key(2), 50)?.[0]).toBe("reserved");
  });

  test("200 concurrent reserves against one lease never exceed it", () => {
    lease("conc", 1000);
    const script = `SELECT ledger.ledger_reserve_at('conc', gen_random_uuid()::text, 7, 60000, ${MID_MONTH});\n`;
    const run = pgbench(DB, script, { clients: 20, transactions: 10 });
    expect(run.status, run.output).toBe(0);
    expect(balance("conc")).toEqual([1000, 994, 0]); // 142 reservations of 7
    expect(value(DB, "SELECT count(*) FROM ledger.reservations WHERE tenant = 'conc'")).toBe("142");
  });

  test("50 concurrent reserves with the same key create one reservation", () => {
    lease("same", 1000);
    const script = `SELECT ledger.ledger_reserve_at('same', '${KEY}', 10, 60000, ${MID_MONTH});\n`;
    const run = pgbench(DB, script, { clients: 50, transactions: 1 });
    expect(run.status, run.output).toBe(0);
    expect(balance("same")).toEqual([1000, 10, 0]);
  });

  test("a repeat with the same key and amount returns the reservation; anything else is a conflict", () => {
    lease("t", 100);
    lease("u", 100);
    expect(reserve("t", KEY, 10)?.[0]).toBe("reserved");
    expect(reserve("t", KEY, 10)?.[0]).toBe("reserved");
    expect(reserve("t", KEY, 11)?.[0]).toBe("conflict");
    expect(reserve("u", KEY, 10)?.[0]).toBe("conflict");
    expect(balance("t")).toEqual([100, 10, 0]);
    expect(balance("u")).toEqual([100, 0, 0]);
  });

  test("a reservation against an overage lease reports overage", () => {
    value(DB, "SELECT ledger.ledger_set_lease('o', '2026-12', 100, 'overage', true, 1)");
    expect(reserve("o", key(1), 5)?.[0]).toBe("overage");
    expect(reserve("o", key(1), 5)?.[0]).toBe("overage");
  });
});

describe("leases", () => {
  test("a lease is never lowered, and a repeated reply leaves it unchanged", () => {
    lease("t", 500);
    lease("t", 500);
    lease("t", 300);
    expect(balance("t")).toEqual([500, 0, 0]);
    value(DB, "SELECT ledger.ledger_set_lease('t', '2026-12', 300, 'downgrade', true, 1)");
    expect(
      value(DB, "SELECT policy || overage::text FROM ledger.balances WHERE tenant = 't'"),
    ).toBe("stopfalse");
    value(DB, "SELECT ledger.ledger_set_lease('t', '2026-12', 600, 'downgrade', false, 1)");
    expect(value(DB, "SELECT lease || policy FROM ledger.balances WHERE tenant = 't'")).toBe(
      "600downgrade",
    );
  });
});

describe("settle", () => {
  test("below the reservation frees the rest; above it records the actual in full", () => {
    lease("t", 100);
    reserve("t", key(1), 40);
    reserve("t", key(2), 40);
    expect(settle("t", key(1), 15)).toBe("15");
    expect(balance("t")).toEqual([100, 40, 15]);
    expect(settle("t", key(2), 70)).toBe("70");
    expect(balance("t")).toEqual([100, 0, 85]);
  });

  test("a second settle changes nothing", () => {
    lease("t", 100);
    reserve("t", key(1), 40);
    settle("t", key(1), 15);
    expect(settle("t", key(1), 99)).toBe("15");
    expect(balance("t")).toEqual([100, 0, 15]);
  });

  test("cancel (settle 0) frees everything, and the key cannot be reserved again", () => {
    lease("t", 100);
    reserve("t", key(1), 40);
    expect(settle("t", key(1), 0)).toBe("0");
    expect(balance("t")).toEqual([100, 0, 0]);
    expect(reserve("t", key(1), 40)?.[0]).toBe("conflict");
  });

  test("a cancel that arrives before its reserve leaves a tombstone, so the late reserve is refused", () => {
    lease("t", 100);
    expect(settle("t", KEY, 0)).toBe("0");
    expect(reserve("t", KEY, 40)?.[0]).toBe("conflict");
    expect(balance("t")).toEqual([100, 0, 0]);
  });

  test("a settle with a cost for an unseen key records the spend", () => {
    lease("t", 100);
    expect(settle("t", KEY, 30)).toBe("30");
    expect(balance("t")).toEqual([100, 0, 30]);
  });

  test("a settle for another tenant's key returns -1 and changes nothing", () => {
    lease("t", 100);
    reserve("t", KEY, 10);
    expect(settle("u", KEY, 5)).toBe("-1");
    expect(balance("t")).toEqual([100, 10, 0]);
    expect(value(DB, `SELECT state FROM ledger.reservations WHERE key = '${KEY}'`)).toBe("held");
  });

  test("a reservation made just before midnight on the 31st settles into that month", () => {
    lease("t", 100, "2026-12");
    expect(reserve("t", key(1), 40, "'2026-12-31 23:59:59+00'")).toEqual([
      "reserved",
      "2026-12",
      "0",
      "0",
    ]);
    settle("t", key(1), 25, "'2027-01-01 00:00:30+00'");
    expect(balance("t", "2026-12")).toEqual([100, 0, 25]);
    expect(balance("t", "2027-01")).toBeUndefined();
  });
});

describe("expiry sweep", () => {
  test("charges in full only reservations past hold plus 60 s, at most max_rows per call", () => {
    lease("t", 1000);
    for (const n of [1, 2, 3]) reserve("t", key(n), 10, "'2026-12-15 12:00:00+00'", 1000);
    reserve("t", key(4), 10, "'2026-12-15 12:00:30+00'", 1000);
    // Hold ends 12:00:01; grace until 12:01:01.
    expect(value(DB, "SELECT ledger.ledger_expire_at(10, '2026-12-15 12:01:00+00')")).toBe("0");
    expect(value(DB, "SELECT ledger.ledger_expire_at(2, '2026-12-15 12:01:02+00')")).toBe("2");
    expect(value(DB, "SELECT ledger.ledger_expire_at(10, '2026-12-15 12:01:02+00')")).toBe("1");
    expect(balance("t")).toEqual([1000, 10, 30]);
    expect(value(DB, "SELECT ledger.ledger_expire_at(10, '2026-12-15 12:02:00+00')")).toBe("1");
    expect(balance("t")).toEqual([1000, 0, 40]);
  });

  test("a settle after expiry replaces the full charge with the actual", () => {
    lease("t", 1000);
    reserve("t", key(1), 100, MID_MONTH, 1000);
    value(DB, "SELECT ledger.ledger_expire_at(10, '2026-12-15 12:05:00+00')");
    expect(balance("t")).toEqual([1000, 0, 100]);
    expect(settle("t", key(1), 35, "'2026-12-15 12:06:00+00'")).toBe("35");
    expect(balance("t")).toEqual([1000, 0, 35]);
  });

  test("a batch is capped at 500 whatever is asked", () => {
    expect(value(DB, "SELECT ledger.ledger_expire_at(100000, now())")).toBe("0");
  });
});

describe("privileges", () => {
  test("the regional role runs the service functions but not the test variants", () => {
    const month = "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')";
    expect(
      asLedger("regionA", `SELECT ledger.ledger_set_lease('p', ${month}, 10, 'stop', false, 1)`)
        .status,
    ).toBe(0);
    expect(
      asLedger("regionA", `SELECT outcome FROM ledger.ledger_reserve('p', '${KEY}', 5, 1000)`)
        .output,
    ).toBe("reserved");
    expect(asLedger("regionA", `SELECT ledger.ledger_settle('p', '${KEY}', 3)`).output).toBe("3");
    expect(
      asLedger("regionA", "SELECT granted, held, spent FROM ledger.ledger_spend('p', NULL)").output,
    ).toBe("10|0|3");
    expect(asLedger("regionA", "SELECT ledger.ledger_expire(10)").status).toBe(0);
    expect(asLedger("regionA", `SELECT ledger.ledger_known_empty('p', ${month})`).status).toBe(0);
    for (const call of [
      `SELECT ledger.ledger_reserve_at('p', '${KEY}', 5, 1000, now())`,
      "SELECT ledger.ledger_set_lease_at('p', '2026-12', 10, 'stop', false, 1, now())",
      "SELECT ledger.ledger_known_empty_at('p', '2026-12', now())",
      "SELECT ledger.ledger_expire_at(10, now())",
      "SELECT ledger.month_of(now())",
    ]) {
      expect(asLedger("regionA", call).output, call).toMatch(/permission denied for function/u);
    }
  });

  test("a regional role cannot set a budget: the function is not in its database", () => {
    expect(
      asLedger("regionA", "SELECT ledger.ledger_set_budget('p', 10, 'stop', NULL)").output,
    ).toMatch(/function ledger.ledger_set_budget.* does not exist/u);
  });
});

describe("a global ledger known to have nothing left (M6 plan Task 0b)", () => {
  test("a grant that leaves nothing is remembered for 5 s, with the lease's policy", () => {
    lease("t", 100, "2026-12", 0);
    expect(knownEmpty("t", "2026-12", "'2026-12-15 12:00:04+00'")).toBe("stop");
    expect(knownEmpty("t", "2026-12", "'2026-12-15 12:00:06+00'")).toBe("");
  });

  test("not remembered when something was left, for another month, or for another tenant", () => {
    lease("t", 100, "2026-12", 1);
    expect(knownEmpty("t", "2026-12", MID_MONTH)).toBe("");
    lease("u", 100, "2026-12", 0);
    expect(knownEmpty("u", "2027-01", MID_MONTH)).toBe("");
    expect(knownEmpty("v", "2026-12", MID_MONTH)).toBe("");
  });

  test("a later grant with something left clears it", () => {
    lease("t", 100, "2026-12", 0);
    lease("t", 150, "2026-12", 50, "'2026-12-15 12:00:01+00'");
    expect(knownEmpty("t", "2026-12", "'2026-12-15 12:00:02+00'")).toBe("");
  });

  test("a stale reply (a lower total) changes nothing", () => {
    lease("t", 150, "2026-12", 0);
    lease("t", 100, "2026-12", 50, "'2026-12-15 12:00:01+00'");
    expect(knownEmpty("t", "2026-12", "'2026-12-15 12:00:02+00'")).toBe("stop");
  });
});
