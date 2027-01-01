// Helpers for tests against the local ledger databases (deploy/local/compose.yaml: postgres).
// SQL runs with psql inside the postgres container, so the tests need no PostgreSQL client package.
// A login role's password travels in the PGPASSWORD environment variable, never in arguments.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");
const COMPOSE = join(ROOT, "deploy", "local", "compose.yaml");

export const DATABASES = {
  global: {
    server: "postgres-global",
    database: "ledger_global",
    role: "ledger_global_app",
  },
  regionA: { server: "postgres", database: "ledger_region_a", role: "ledger_region_a_app" },
  regionB: { server: "postgres-b", database: "ledger_region_b", role: "ledger_region_b_app" },
} as const;
export type Ledger = keyof typeof DATABASES;

export function ledgerPasswords(): Record<string, string> {
  const file = join(ROOT, process.env.STACK_DIR ?? ".stack", "keys", "ledger-db.json");
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
}

// The container of a database: each ledger has a PostgreSQL server of its own.
function serverOf(database: string): string {
  const ledger = Object.values(DATABASES).find((one) => one.database === database);
  if (ledger === undefined) throw new Error(`no ledger database ${database}`);
  return ledger.server;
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

export function acceptsTcp(server: string): boolean {
  return compose(["exec", "-T", server, "pg_isready", "-h", "127.0.0.1"], "").status === 0;
}

// Superuser over the container's socket: setup and inspection only.
export function asSuperuser(database: string, sql: string): PsqlResult {
  return compose(
    [
      "exec",
      "-T",
      serverOf(database),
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
      serverOf(database),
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

// Recreates a server's ledger database from the SQL in the working tree (deploy/local/postgres-reset.sh).
export function resetDatabase(server: string): PsqlResult {
  return compose(["exec", "-T", server, "bash", "/docker-entrypoint-initdb.d/10-ledger.sh"], "");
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
      serverOf(database),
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
