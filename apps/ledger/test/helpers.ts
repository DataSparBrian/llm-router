import { randomBytes, randomUUID } from "node:crypto";
import { importHmacKey } from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import { createLogger } from "@llm-router/contracts";
import type { ExhaustionPolicy } from "@llm-router/contracts";
import type { GlobalDb, GrantRow, RegionalDb, ReserveRow } from "../src/db.ts";
import type { HandlerDeps } from "../src/handler.ts";

// Keys and passwords are generated per run, so no key material is in the repository.
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
export const KEYS = {
  ledger: new Uint8Array(randomBytes(32)),
  global: new Uint8Array(randomBytes(32)), // region-a's key at the global ledger
  globalB: new Uint8Array(randomBytes(32)), // region-b's
  admin: new Uint8Array(randomBytes(32)),
  other: new Uint8Array(randomBytes(32)),
};
export const DB_PASSWORD = randomUUID();
export const NOW = Date.UTC(2026, 11, 15, 12);

export const REGIONAL_VARIABLES: Record<string, string> = {
  ledger_role: "regional",
  region: "region-a",
  caller_keys: `lk1:${b64(KEYS.ledger)}`,
  admin_keys: `ak1:${b64(KEYS.admin)}`,
  db_host: "127.0.0.1:5433",
  db_name: "ledger_region_a",
  db_user: "ledger_region_a_app",
  db_password: DB_PASSWORD,
  global_origin: "http://global.test",
  global_kid: "gk1",
  global_key: b64(KEYS.global),
  global_timeout_ms: "150",
};

export const GLOBAL_VARIABLES: Record<string, string> = {
  ledger_role: "global",
  region: "global",
  caller_keys: `region-a/gk1:${b64(KEYS.global)},region-b/gk2:${b64(KEYS.globalB)}`,
  admin_keys: `ak1:${b64(KEYS.admin)}`,
  db_host: "127.0.0.1:5433",
  db_name: "ledger_global",
  db_user: "ledger_global_app",
  db_password: DB_PASSWORD,
  lease_chunk_share: "0.05",
};

export type Who = "ledger" | "global" | "globalB" | "admin" | "other";
const SIGNERS: Record<Who, { kid: string; audience: string }> = {
  ledger: { kid: "lk1", audience: "ledger" },
  global: { kid: "gk1", audience: "ledger-global" },
  globalB: { kid: "gk2", audience: "ledger-global" },
  admin: { kid: "ak1", audience: "ledger-admin" },
  other: { kid: "lk1", audience: "ledger" },
};

export async function signed(
  method: "GET" | "POST" | "PUT",
  path: string,
  body: unknown,
  who: Who,
  options: { region?: string; nowMs?: number; audience?: string } = {},
): Promise<Request> {
  const signer = {
    kid: SIGNERS[who].kid,
    key: await importHmacKey(KEYS[who], "sign"),
    audience: options.audience ?? SIGNERS[who].audience,
    region: options.region ?? "region-a",
  };
  const init = await signedJson(method, path, body, signer, "req-12345678", options.nowMs ?? NOW);
  return new Request(`http://ledger.test${path}`, init);
}

export function captureLog() {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { lines, log, events };
}

// A regional database whose reserve answers come from a queue, recording every call. knownEmpty:
// the policy it answers while the global ledger is marked empty (null: not marked).
export function fakeRegional(
  reserves: ReserveRow[] = [],
  knownEmpty: ExhaustionPolicy | null = null,
) {
  const calls: string[] = [];
  const db: RegionalDb = {
    reserve: (tenant, key, amount, holdMs) => {
      calls.push(`reserve ${tenant} ${String(amount)} ${String(holdMs)}`);
      const next = reserves.shift();
      return next === undefined
        ? Promise.reject(new Error("no answer queued"))
        : Promise.resolve(next);
    },
    setLease: (tenant, month, total, policy, overage, globalLeft) => {
      calls.push(
        `lease ${tenant} ${month} ${String(total)} ${policy} ${String(overage)} ${String(globalLeft)}`,
      );
      return Promise.resolve();
    },
    knownEmpty: (tenant, month) => {
      calls.push(`known ${tenant} ${month}`);
      return Promise.resolve(knownEmpty);
    },
    settle: (tenant, key, actual) => {
      calls.push(`settle ${tenant} ${String(actual)}`);
      return Promise.resolve(tenant === "other-tenant" ? "conflict" : actual);
    },
    expire: (maxRows) => {
      calls.push(`expire ${String(maxRows)}`);
      return Promise.resolve(3);
    },
    spend: (tenant, month) => {
      calls.push(`spend ${tenant} ${String(month)}`);
      return Promise.resolve({ month: month ?? "2026-12", granted: 100, held: 10, spent: 20 });
    },
  };
  return { db, calls };
}

export function fakeGlobal(
  grant: GrantRow = {
    outcome: "granted",
    regionTotal: 500,
    policy: "stop",
    overage: false,
    globalLeft: 400,
  },
) {
  const calls: string[] = [];
  const db: GlobalDb = {
    grant: (region, tenant, month, shortfall, share) => {
      calls.push(`grant ${region} ${tenant} ${month} ${String(shortfall)} ${String(share)}`);
      return Promise.resolve(grant);
    },
    setBudget: (tenant, allowance, policy, cap) => {
      calls.push(`budget ${tenant} ${String(allowance)} ${policy} ${String(cap)}`);
      return Promise.resolve();
    },
    spend: (tenant, month) => {
      calls.push(`spend ${tenant} ${String(month)}`);
      return Promise.resolve({ month: month ?? "2026-12", allowance: 1000, granted: 400 });
    },
  };
  return { db, calls };
}

export function deps(
  variables: Record<string, string>,
  parts: {
    regional?: RegionalDb;
    global?: GlobalDb;
    fetch?: typeof fetch;
    log?: HandlerDeps["log"];
    now?: () => number;
  } = {},
): HandlerDeps {
  const unused = (): never => {
    throw new Error("unexpected database");
  };
  return {
    getVariable: (name) => variables[name] ?? null,
    fetch: parts.fetch ?? (() => Promise.reject(new Error("no network in tests"))),
    log: parts.log ?? captureLog().log,
    newId: () => "generated-id-0001",
    now: parts.now ?? (() => NOW),
    regionalDb: () => parts.regional ?? unused(),
    globalDb: () => parts.global ?? unused(),
  };
}
