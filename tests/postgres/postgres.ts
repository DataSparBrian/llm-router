// Helpers for tests against the local ledger databases (deploy/local/compose.yaml: postgres).
// SQL runs with psql inside the postgres container, so the tests need no PostgreSQL client package.
// A login role's password travels in the PGPASSWORD environment variable, never in arguments.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");
const COMPOSE = join(ROOT, "deploy", "local", "compose.yaml");

export const DATABASES = {
  global: { database: "ledger_global", role: "ledger_global_app" },
  regionA: { database: "ledger_region_a", role: "ledger_region_a_app" },
  regionB: { database: "ledger_region_b", role: "ledger_region_b_app" },
} as const;
export type Ledger = keyof typeof DATABASES;

export function ledgerPasswords(): Record<string, string> {
  const file = join(ROOT, process.env.STACK_DIR ?? ".stack", "keys", "ledger.json");
  return (JSON.parse(readFileSync(file, "utf8")) as { db: Record<string, string> }).db;
}

export type PsqlResult = { output: string; status: number | null };

function compose(args: readonly string[], input: string, env: Record<string, string> = {}) {
  const result = spawnSync("docker", ["compose", "-f", COMPOSE, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, ...env },
    timeout: 30_000,
  });
  return { output: `${result.stdout}${result.stderr}`.trim(), status: result.status };
}

export function acceptsTcp(): boolean {
  return compose(["exec", "-T", "postgres", "pg_isready", "-h", "127.0.0.1"], "").status === 0;
}

// Superuser over the container's socket: setup and inspection only.
export function asSuperuser(database: string, sql: string): PsqlResult {
  return compose(
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-X",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      database,
    ],
    sql,
  );
}

// A ledger's view: its own login role over TCP with its password, as the service connects.
export function asRole(role: string, database: string, sql: string, password?: string): PsqlResult {
  return compose(
    [
      "exec",
      "-T",
      "-e",
      "PGPASSWORD",
      "postgres",
      "psql",
      "-X",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-h",
      "127.0.0.1",
      "-U",
      role,
      "-d",
      database,
    ],
    sql,
    { PGPASSWORD: password ?? ledgerPasswords()[role] ?? "" },
  );
}

export function asLedger(ledger: Ledger, sql: string): PsqlResult {
  const { database, role } = DATABASES[ledger];
  return asRole(role, database, sql);
}

// Recreates the three databases from the SQL in the working tree (deploy/local/postgres-reset.sh).
export function resetDatabases(): PsqlResult {
  return compose(
    ["exec", "-T", "postgres", "bash", "/docker-entrypoint-initdb.d/10-ledger.sh"],
    "",
  );
}

// Rows of a superuser query, each split on psql's unaligned separator. Throws on an error, so a
// test never compares against an error message by accident.
export function rows(database: string, sql: string): string[][] {
  const result = asSuperuser(database, sql);
  if (result.status !== 0) throw new Error(`psql failed: ${result.output}`);
  return result.output === "" ? [] : result.output.split("\n").map((line) => line.split("|"));
}

export function value(database: string, sql: string): string {
  return rows(database, sql)[0]?.[0] ?? "";
}

// Runs a pgbench script (shipped in the postgres image) as the superuser: `clients` sessions at
// once, each running it `transactions` times. For the concurrency tests.
export function pgbench(
  database: string,
  script: string,
  options: { clients: number; transactions: number },
): PsqlResult {
  const clients = String(options.clients);
  return compose(
    [
      "exec",
      "-T",
      "postgres",
      "sh",
      "-c",
      `f=$(mktemp) && cat > "$f" && pgbench -n -U postgres -d "$1" -c "$2" -j "$2" -t "$3" -f "$f"; s=$?; rm -f "$f"; exit $s`,
      "pgbench",
      database,
      clients,
      String(options.transactions),
    ],
    script,
  );
}
