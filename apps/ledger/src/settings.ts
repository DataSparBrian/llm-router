// The ledger's deploy variables (apps/ledger/spin.toml), read and checked once per request.
import { parseAssertionKey, parseAssertionKeys } from "@llm-router/auth/assertion";
import { InvalidSetting, readMilliseconds } from "@llm-router/spin-support/settings";
import { dbAddress } from "./db.ts";

export type Keys = Map<string, Uint8Array<ArrayBuffer>>;

type Common = {
  region: string; // signed into every assertion; "global" for the global ledger
  callerKeys: Keys; // audience ledger (regional) or ledger-global (global)
  adminKeys: Keys; // audience ledger-admin
  dbAddress: string;
};

export type RegionalSettings = Common & {
  role: "regional";
  global: { origin: string; kid: string; key: Uint8Array<ArrayBuffer>; timeoutMs: number };
};

export type GlobalSettings = Common & {
  role: "global";
  leaseChunkSharePpm: number;
  callerRegions: Map<string, string>; // the region each caller key belongs to, by key id
};

export type Settings = RegionalSettings | GlobalSettings;

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const HOST = /^[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$/;
const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;
const SHARE = /^(0(\.[0-9]{1,6})?|1(\.0{1,6})?)$/;

// A share such as "0.05" as parts per million (50000), exactly.
export function sharePpm(value: string): number | undefined {
  if (!SHARE.test(value)) return undefined;
  const [whole = "0", fraction = ""] = value.split(".");
  return Number(whole) * 1_000_000 + Number(fraction.padEnd(6, "0"));
}

// The global ledger's caller_keys: `region/kid:key,region/kid:key`. Each region signs with a key of
// its own, so the key says which region is calling (M9 plan D13).
function parseRegionalCallers(
  value: string,
): { callerKeys: Keys; callerRegions: Map<string, string> } | undefined {
  const callerRegions = new Map<string, string>();
  const keyEntries: string[] = [];
  for (const entry of value.split(",")) {
    const slash = entry.indexOf("/");
    const region = entry.slice(0, Math.max(slash, 0));
    if (!NAME.test(region)) return undefined;
    const keyEntry = entry.slice(slash + 1);
    keyEntries.push(keyEntry);
    callerRegions.set(keyEntry.split(":")[0] ?? "", region);
  }
  const callerKeys = parseAssertionKeys(keyEntries.join(",")); // refuses a key id used twice
  return callerKeys === undefined ? undefined : { callerKeys, callerRegions };
}

// Returns undefined when a variable is missing or invalid (CONFIG_INVALID). The values are never
// logged: some are secrets.
export function loadSettings(getVariable: (name: string) => string | null): Settings | undefined {
  try {
    const get = (name: string) => getVariable(name) ?? "";
    const role = get("ledger_role");
    const region = get("region");
    const adminKeys = parseAssertionKeys(getVariable("admin_keys"));
    const db = {
      host: get("db_host"),
      name: get("db_name"),
      user: get("db_user"),
      password: get("db_password"),
    };
    if (
      !NAME.test(region) ||
      adminKeys === undefined ||
      !HOST.test(db.host) ||
      !NAME.test(db.name) ||
      !NAME.test(db.user) ||
      db.password === ""
    ) {
      return undefined;
    }
    const common = { region, adminKeys, dbAddress: dbAddress(db) };
    if (role === "global") {
      const share = sharePpm(get("lease_chunk_share"));
      const callers = parseRegionalCallers(get("caller_keys"));
      if (share === undefined || callers === undefined) return undefined;
      return { ...common, ...callers, role, leaseChunkSharePpm: share };
    }
    if (role !== "regional") return undefined;
    const callerKeys = parseAssertionKeys(getVariable("caller_keys"));
    if (callerKeys === undefined) return undefined;
    const origin = get("global_origin");
    const key = parseAssertionKey(getVariable("global_kid"), getVariable("global_key"));
    if (!ORIGIN.test(origin) || key === undefined) return undefined;
    const timeoutMs = readMilliseconds(getVariable, "global_timeout_ms", 150);
    return {
      ...common,
      callerKeys,
      role,
      global: { origin, kid: key.kid, key: key.raw, timeoutMs },
    };
  } catch (error) {
    if (error instanceof InvalidSetting) return undefined;
    throw error;
  }
}
