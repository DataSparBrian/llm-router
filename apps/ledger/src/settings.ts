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

export type GlobalSettings = Common & { role: "global"; leaseChunkSharePpm: number };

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

// Returns undefined when a variable is missing or invalid (CONFIG_INVALID). The values are never
// logged: some are secrets.
export function loadSettings(getVariable: (name: string) => string | null): Settings | undefined {
  try {
    const get = (name: string) => getVariable(name) ?? "";
    const role = get("ledger_role");
    const region = get("region");
    const callerKeys = parseAssertionKeys(getVariable("caller_keys"));
    const adminKeys = parseAssertionKeys(getVariable("admin_keys"));
    const db = {
      host: get("db_host"),
      name: get("db_name"),
      user: get("db_user"),
      password: get("db_password"),
    };
    if (
      !NAME.test(region) ||
      callerKeys === undefined ||
      adminKeys === undefined ||
      !HOST.test(db.host) ||
      !NAME.test(db.name) ||
      !NAME.test(db.user) ||
      db.password === ""
    ) {
      return undefined;
    }
    const common = { region, callerKeys, adminKeys, dbAddress: dbAddress(db) };
    if (role === "global") {
      const share = sharePpm(get("lease_chunk_share"));
      return share === undefined ? undefined : { ...common, role, leaseChunkSharePpm: share };
    }
    if (role !== "regional") return undefined;
    const origin = get("global_origin");
    const key = parseAssertionKey(getVariable("global_kid"), getVariable("global_key"));
    if (!ORIGIN.test(origin) || key === undefined) return undefined;
    const timeoutMs = readMilliseconds(getVariable, "global_timeout_ms", 150);
    return { ...common, role, global: { origin, kid: key.kid, key: key.raw, timeoutMs } };
  } catch (error) {
    if (error instanceof InvalidSetting) return undefined;
    throw error;
  }
}
