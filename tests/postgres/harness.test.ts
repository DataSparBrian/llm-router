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

test("each ledger has a server of its own, which knows neither another's database nor its role", () => {
  for (const { database, role } of Object.values(DATABASES)) {
    const databases = asSuperuser(
      database,
      "SELECT string_agg(datname, ',') FROM pg_database WHERE datname LIKE 'ledger%'",
    );
    expect(databases.output).toBe(database);
    const roles = asSuperuser(
      database,
      "SELECT string_agg(rolname, ',') FROM pg_roles WHERE rolname LIKE 'ledger%app'",
    );
    expect(roles.output).toBe(role);
  }
});

test("another region's role and password are refused", () => {
  const { role } = DATABASES.regionB;
  expect(asRole(role, DATABASES.regionA.database, "SELECT 1").output).toMatch(
    /password authentication failed/u,
  );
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

test("no password reaches the containers' logs", () => {
  const servers = Object.values(DATABASES).map(({ server }) => server);
  const logs = spawnSync(
    "docker",
    ["compose", "-f", join(ROOT, "deploy", "local", "compose.yaml"), "logs", ...servers],
    { encoding: "utf8" },
  );
  const text = `${logs.stdout}${logs.stderr}`;
  expect(text.length).toBeGreaterThan(0);
  for (const password of Object.values(ledgerPasswords())) expect(text).not.toContain(password);
});
