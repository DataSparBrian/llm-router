// The ledger databases are set up as ADR 0019 requires: one database per ledger, each reached
// only by its own login role, which can run that ledger's functions and nothing else.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { DATABASES, ROOT, asLedger, asRole, asSuperuser, ledgerPasswords } from "./postgres.ts";

test("the three ledger databases exist and carry schema version 1", () => {
  for (const ledger of ["global", "regionA", "regionB"] as const) {
    expect(asLedger(ledger, "SELECT ledger.ledger_version()").output, ledger).toBe("1");
  }
});

test("regional databases have the regional tables, the global one the global tables", () => {
  const tables = (database: string) =>
    asSuperuser(
      database,
      "SELECT string_agg(tablename, ',' ORDER BY tablename) FROM pg_tables WHERE schemaname = 'ledger'",
    ).output;
  expect(tables("ledger_region_a")).toBe("balances,reservations");
  expect(tables("ledger_region_b")).toBe("balances,reservations");
  expect(tables("ledger_global")).toBe("budgets,grants,months");
});

test("a role cannot connect to another ledger's database", () => {
  const { role } = DATABASES.regionA;
  const result = asRole(role, DATABASES.global.database, "SELECT 1");
  expect(result.status).not.toBe(0);
  expect(result.output).toMatch(/permission denied for database/u);
  const other = asRole(DATABASES.regionB.role, DATABASES.regionA.database, "SELECT 1");
  expect(other.output).toMatch(/permission denied for database/u);
});

test("a wrong password is refused", () => {
  const { role, database } = DATABASES.regionA;
  expect(asRole(role, database, "SELECT 1", "not-the-password").output).toMatch(
    /password authentication failed/u,
  );
});

test("a login role can read no table directly and create nothing", () => {
  expect(asLedger("regionA", "SELECT count(*) FROM ledger.balances").output).toMatch(
    /permission denied for table balances/u,
  );
  expect(asLedger("global", "SELECT count(*) FROM ledger.budgets").output).toMatch(
    /permission denied for table budgets/u,
  );
  expect(asLedger("regionA", "CREATE TABLE ledger.x (a int)").output).toMatch(/permission denied/u);
  expect(asLedger("regionA", "CREATE TABLE public.x (a int)").output).toMatch(/permission denied/u);
});

test("no function in a ledger schema is executable by PUBLIC, and every one is SECURITY DEFINER with a pinned search_path", () => {
  for (const { database } of Object.values(DATABASES)) {
    const rows = asSuperuser(
      database,
      `SELECT p.proname, p.prosecdef, coalesce(array_to_string(p.proconfig, ' '), ''),
              has_function_privilege('public', p.oid, 'EXECUTE')
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'ledger'`,
    ).output.split("\n");
    expect(rows.length, database).toBeGreaterThan(0);
    for (const row of rows) {
      const [name, definer, config, publicExecute] = row.split("|");
      expect(definer, `${database} ${name ?? ""}`).toBe("t");
      expect(config, `${database} ${name ?? ""}`).toBe("search_path=pg_catalog, ledger");
      expect(publicExecute, `${database} ${name ?? ""}`).toBe("f");
    }
  }
});

test("login roles run with the statement and lock timeouts (plan D9)", () => {
  expect(asLedger("regionA", "SHOW statement_timeout").output).toBe("200ms");
  expect(asLedger("regionA", "SHOW lock_timeout").output).toBe("100ms");
  expect(asLedger("global", "SHOW statement_timeout").output).toBe("200ms");
});

test("no password reaches the container log", () => {
  const logs = spawnSync(
    "docker",
    ["compose", "-f", join(ROOT, "deploy", "local", "compose.yaml"), "logs", "postgres"],
    { encoding: "utf8" },
  );
  const text = `${logs.stdout}${logs.stderr}`;
  expect(text.length).toBeGreaterThan(0);
  for (const password of Object.values(ledgerPasswords())) expect(text).not.toContain(password);
});
