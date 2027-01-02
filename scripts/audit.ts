// Checks the promises of scripts/audit-checks.ts after a run of the load mix on the local stack, and
// prints one line per broken one. Exits 1 if there is any.
//   node scripts/audit.ts --record <file> --since <time> [--after-fault]
//     [--crashed <app> --at <time>] [--unreachable <region> --from <time> --to <time>]
// --record: the client's record, from tests/load/mix.k6.js. Times are ISO 8601.
// --after-fault: a part was broken during the run, so the audit first waits until what stayed open has
// run out. Without it, only for a moment, or it would not see that something stays open.
// --crashed: an app that was killed on purpose at that time: what it had open may be cut off and
// unlogged. --unreachable: the same for what was sent to a region while it was stopped.
// Run it through scripts/mix.sh, which sets the stack's ports and sizes.
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseGatewayConfig, parseRouterConfig } from "../packages/contracts/src/config.ts";
import type { MockRecord } from "../packages/mock-provider/src/record.ts";
import {
  auditFindings,
  type Account,
  type Allowance,
  type ClientRecord,
  type Evidence,
  type FinalLine,
  type SettledLine,
} from "./audit-checks.ts";
import { MIX_TENANTS } from "./gen-keys.ts";
import { logEntries } from "./log-entries.ts";

const ROOT = join(import.meta.dirname, "..");
const STACK_DIR = join(ROOT, process.env.STACK_DIR ?? ".stack");
const COMPOSE = join(ROOT, "deploy/local/compose.yaml");
const port = (name: string) => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set: run scripts/mix.sh`);
  return value;
};

const REGIONS = {
  "region-a": {
    routers: ["router", "router-2"],
    services: ["gateway", "issuer", "ledger-a", "classifier-a"],
    containers: ["edge-a", "collector", "redis", "proxy", "postgres", "ledger-db-proxy"],
    redis: "redis",
    database: ["postgres", "ledger_region_a"],
    ledger: "ledger-a",
  },
  "region-b": {
    routers: ["router-b"],
    services: ["gateway-b", "issuer-b", "ledger-b", "classifier-b"],
    containers: ["edge-b", "collector-b", "redis-b", "proxy-b", "postgres-b", "ledger-db-proxy-b"],
    redis: "redis-b",
    database: ["postgres-b", "ledger_region_b"],
    ledger: "ledger-b",
  },
} as const;
type Region = keyof typeof REGIONS;
const regions = Object.keys(REGIONS) as Region[];

// Prompts carry their id in capitals, request ids in small letters, so a log with the first has
// prompt text in it. The providers' answers are "mock-0 mock-1 ...".
const PROMPT_TEXT = /MIX-[a-z0-9]+-[0-9]+|RSTR-[0-9]{6}/u;
const ANSWER_TEXT = /mock-[0-4] /u;
// Tenants are named after their region.
const TENANT_OF: Record<Region, RegExp> = {
  "region-a": /mix-a-[0-9]/u,
  "region-b": /mix-b-[0-9]/u,
};
const otherRegion = (region: Region): Region => (region === "region-a" ? "region-b" : "region-a");

const compose = (...args: string[]) =>
  execFileSync("docker", ["compose", "-f", COMPOSE, "--profile", "edge", ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "ignore"],
    env: process.env,
  });

function query(service: string, database: string, sql: string): unknown {
  const text = compose(
    ...["exec", "-T", service, "psql", "-X", "-U", "postgres", "-d", database, "-At", "-c"],
    `SELECT coalesce(json_agg(row), '[]') FROM (${sql}) AS row`,
  );
  return JSON.parse(text);
}

// The mix's tenants only. Amounts stay below 2^53, so JSON numbers hold them.
function accounts(region: Region, since: string): Account[] {
  const sql = `
    SELECT b.tenant, b.lease, b.held, b.spent,
      (SELECT coalesce(sum(CASE r.state WHEN 'settled' THEN r.actual WHEN 'expired' THEN r.amount
         ELSE 0 END), 0) FROM ledger.reservations r
         WHERE r.tenant = b.tenant AND r.month = b.month)::bigint AS charged,
      (SELECT coalesce(sum(r.actual), 0) FROM ledger.reservations r
         WHERE r.tenant = b.tenant AND r.month = b.month AND r.state = 'settled'
           AND r.created_at >= '${since}')::bigint AS "settledInRun"
    FROM ledger.balances b
    WHERE b.tenant LIKE 'mix-%' AND b.month = (SELECT max(month) FROM ledger.balances)`;
  const [service, name] = REGIONS[region].database;
  return query(service, name, sql) as Account[];
}

function allowances(): Allowance[] {
  const sql = `
    SELECT m.tenant, m.granted, b.allowance FROM ledger.months m JOIN ledger.budgets b USING (tenant)
    WHERE m.tenant LIKE 'mix-%' AND m.month = (SELECT max(month) FROM ledger.months)`;
  return query("postgres-global", "ledger_global", sql) as Allowance[];
}

function redis(region: Region, ...args: string[]): string[] {
  const { redisAdmin } = JSON.parse(
    readFileSync(join(STACK_DIR, "keys", region, "quota.json"), "utf8"),
  ) as { redisAdmin: string };
  process.env.REDISCLI_AUTH = redisAdmin; // never in the arguments
  const command = ["redis-cli", "--no-auth-warning", "--user", "admin", ...args];
  return compose("exec", "-T", "-e", "REDISCLI_AUTH", REGIONS[region].redis, ...command)
    .split("\n")
    .filter((line) => line !== "");
}

function openSlots(): Evidence["openSlots"] {
  return regions.flatMap((region) => {
    const nowMs = Number(redis(region, "TIME")[0]) * 1000;
    return redis(region, "--scan", "--pattern", "*:inflight")
      .map((key) => ({
        key,
        count: Number(redis(region, "ZCOUNT", key, String(nowMs), "+inf")[0]),
      }))
      .filter(({ count }) => count > 0);
  });
}

// What the scan of every log and store finds, each finding once with the number of lines.
function createLeaks() {
  const counts = new Map<string, number>();
  const add = (finding: string) => counts.set(finding, (counts.get(finding) ?? 0) + 1);
  return {
    check: (region: Region, place: string, text: string) => {
      if (PROMPT_TEXT.test(text)) add(`logs: ${place} holds prompt text`);
      if (ANSWER_TEXT.test(text)) add(`logs: ${place} holds answer text`);
      if (TENANT_OF[otherRegion(region)].test(text)) {
        add(`regions: ${place} holds a tenant of ${otherRegion(region)}`);
      }
    },
    all: () => [...counts].map(([finding, lines]) => `${finding} (${String(lines)} lines)`),
  };
}

type LogLine = Record<string, unknown> & { time?: string; event?: string; requestId?: string };

// An app's log lines since the run began, read line by line because an hour of them is large.
async function* logLines(app: string, since: string, seen: (line: string) => void) {
  const file = join(STACK_DIR, "logs", `${app}.log`);
  if (!existsSync(file)) throw new Error(`no log: ${file}`);
  for await (const line of createInterface({ input: createReadStream(file) })) {
    seen(line);
    for (const entry of logEntries([line])) {
      if (typeof entry.time === "string" && entry.time >= since) yield entry as LogLine;
    }
  }
}

async function fromLogs(since: string) {
  const leaks = createLeaks();
  const finals: FinalLine[] = [];
  const settled: SettledLine[] = [];
  const unsettled = new Set<string>();
  const failedAttempts: string[] = [];
  const granted = new Set<string>();
  for (const region of regions) {
    const { routers, services, containers, ledger, database } = REGIONS[region];
    for (const app of [...routers, ...services]) {
      for await (const line of logLines(app, since, (text) => {
        leaks.check(region, app, text);
      })) {
        if (app === ledger && line.event === "lease_granted") granted.add(String(line.tenant));
        if (!(routers as readonly string[]).includes(app)) continue;
        const requestId = String(line.requestId);
        if (line.event === "reservation_settled") {
          const { tenant, tier, costMicro } = line as unknown as SettledLine;
          settled.push({ requestId, tenant, tier, costMicro });
        }
        if (line.event === "attempt_failed") failedAttempts.push(requestId);
        if (line.event === "ledger_unavailable") unsettled.add(requestId);
        if (line.event === "request_completed" || line.event === "request_failed") {
          finals.push({ requestId, reason: String(line.reason) });
        }
      }
    }
    for (const container of containers) {
      for (const line of compose("logs", "--no-log-prefix", "--since", since, container).split(
        "\n",
      )) {
        leaks.check(region, container, line);
        if (!container.startsWith("edge-")) continue;
        for (const entry of logEntries([line])) {
          if (entry.event !== "edge_failure") continue;
          finals.push({
            requestId: String(entry.request_id),
            reason: String(entry.reason),
            byEdge: true,
          });
        }
      }
    }
    const [service, name] = database;
    for (const line of compose(
      ...["exec", "-T", service, "pg_dump", "-U", "postgres", "--data-only", name],
    ).split("\n")) {
      leaks.check(region, `${service}'s tables`, line);
    }
    for (const key of redis(region, "--scan")) leaks.check(region, `${region}'s quota store`, key);
  }
  return {
    finals,
    settled,
    unsettled: [...unsettled],
    failedAttempts,
    grantedInRun: [...granted],
    leaks: leaks.all(),
  };
}

async function providerRecords(): Promise<MockRecord[]> {
  const perTier = ["SMALL", "LARGE", "FRONTIER", "ECONOMY"].map((t) => port(`PROVIDER_${t}_PORT`));
  const ports = process.env.STACK_MIX ? perTier : [port("MOCK_PORT")];
  // What a provider kept before a drill stopped it (--keep-record).
  const records = ["small", "large", "frontier", "economy", "b"].flatMap((name) => {
    const file = join(STACK_DIR, "mix", `mock-${name}.json`);
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as MockRecord[]) : [];
  });
  for (const one of [...ports, port("MOCK_B_PORT")]) {
    const response = await fetch(`http://127.0.0.1:${one}/__control/record`);
    // One by one: an hour's record is too long to pass as the arguments of one call.
    for (const record of (await response.json()) as MockRecord[]) records.push(record);
  }
  return records;
}

// Settles and releases happen just after an answer; after a crash they wait for the hold time, the
// sweep's minute of grace and the sweep itself.
async function untilSettled(since: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const held = regions.some((region) => accounts(region, since).some((a) => a.held !== 0));
    if (!held && openSlots().length === 0) return;
    await new Promise((done) => setTimeout(done, 2_000));
  }
}

const { values } = parseArgs({
  options: {
    record: { type: "string" },
    since: { type: "string" },
    crashed: { type: "string" },
    at: { type: "string" },
    unreachable: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    "after-fault": { type: "boolean", default: false },
  },
});
if (values.record === undefined || values.since === undefined) {
  console.error("usage: audit.ts --record <file> --since <time> [...], see the top of this file");
  process.exit(2);
}
if ((values.crashed === undefined) !== (values.at === undefined)) {
  console.error("--crashed and --at go together");
  process.exit(2);
}
const since = new Date(values.since).toISOString();
const crashedAt = values.at === undefined ? undefined : Date.parse(values.at);
const { unreachable: region, from, to } = values;
const all = [region, from, to];
if (all.some((value) => value === undefined) && all.some((value) => value !== undefined)) {
  console.error("--unreachable, --from and --to go together");
  process.exit(2);
}
const disturbed = values["after-fault"] || crashedAt !== undefined || region !== undefined;

const holdMs = Number(port("STREAM_HOLD_MS"));
await untilSettled(since, disturbed ? holdMs + 60_000 + 45_000 : 15_000);
// Envoy writes its log about every 10 s.
await new Promise((done) => setTimeout(done, 11_000));

const client = readFileSync(values.record, "utf8")
  .split("\n")
  .filter((line) => line.startsWith("{"))
  .map((line) => JSON.parse(line) as ClientRecord & { noToken?: boolean; since?: string })
  .filter(({ since: began }) => began === undefined);
const config = readFileSync(join(STACK_DIR, "config.yaml"), "utf8");
const gatewayTiers = Object.entries(parseGatewayConfig(config).tiers);
const ids = new Set(client.map(({ id }) => id));
const requestIds = new Set(client.map(({ requestId }) => requestId));
const logs = await fromLogs(since);
const evidence: Evidence = {
  client: client.filter(({ noToken }) => noToken !== true),
  ...logs,
  finals: logs.finals.filter(({ requestId }) => requestIds.has(requestId)),
  provider: (await providerRecords()).filter(({ id }) => ids.has(id)),
  modelTier: Object.fromEntries(gatewayTiers.map(([tier, { model }]) => [model, tier])),
  prices: parseRouterConfig(config).tiers,
  accounts: regions.flatMap((region) => accounts(region, since)),
  allowances: allowances(),
  openSlots: openSlots(),
  ...(crashedAt === undefined ? {} : { crashedAt }),
  ...(region === undefined
    ? {}
    : { unreachable: { region, from: Date.parse(from ?? ""), to: Date.parse(to ?? "") } }),
};
const noToken = client.filter((c) => c.noToken === true).length;
const findings = auditFindings(evidence);
if (noToken > 0) console.log(`note: ${String(noToken)} requests were not sent for want of a token`);
if (findings.length > 0) {
  const shown = findings.slice(0, 50);
  console.log(shown.join("\n"));
  if (findings.length > shown.length) console.log(`and ${String(findings.length - 50)} more`);
  console.log(`audit: ${String(findings.length)} broken promises`);
  process.exit(1);
}
const served = evidence.client.filter(({ ending }) => ending === "whole").length;
console.log(
  `audit: every promise holds for ${String(evidence.client.length)} requests of ` +
    `${String(MIX_TENANTS.length)} tenants, ${String(served)} served whole`,
);
