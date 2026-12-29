// The router's two calls to the quota store (ADR 0018): admit before forwarding, release when the
// request ends. Both call `open` for their connection, lazily, so a failing open is a connect
// failure rather than an exception; the router passes an `open` that returns the same connection
// both times (M4 plan D11). Neither throws.
import { LANES, type Lane, type QuotaFailure } from "@llm-router/contracts";
import { classifyQuotaError } from "./errors.ts";
import {
  ADMIT_SCRIPT,
  ADMITTED,
  LOAD_SHED,
  RATE_LIMITED,
  RELEASE_SCRIPT,
  admitKeys,
  bucketCapacity,
  releaseKeys,
  tierKey,
} from "./script.ts";

// The subset of @spinframework/spin-redis this package uses, so it does not depend on Spin.
export type RedisParameter = { tag: "int64"; val: bigint } | { tag: "binary"; val: Uint8Array };
export type RedisResult =
  | { tag: "nil" }
  | { tag: "status"; val: string }
  | { tag: "int64"; val: bigint }
  | { tag: "binary"; val: Uint8Array };
export type RedisConn = { execute(command: string, args: RedisParameter[]): RedisResult[] };

export type AdmitInput = {
  tenant: string;
  site: string;
  lane: Lane;
  tokens: number;
  limits: { rpm: number; tpm: number; tenantMaxInFlight: number };
  siteMaxInFlight: number;
  holdMs: number;
};

export type AdmitResult =
  | { ok: true; slot: string; inFlight: number; clamped: boolean; charged: number }
  | { ok: false; reason: "RATE_LIMITED" | "LOAD_SHED"; retryAfterS: number; inFlight: number }
  | { ok: false; reason: "STORE_UNAVAILABLE"; failure: QuotaFailure };

const encoder = new TextEncoder();
export const text = (value: string): RedisParameter => ({
  tag: "binary",
  val: encoder.encode(value),
});
export const int = (value: number): RedisParameter => ({
  tag: "int64",
  val: BigInt(Math.floor(value)),
});

// The EVAL arguments for an admission; exported so the Redis tests run exactly what admit sends.
export function admitArgs(input: AdmitInput, slot: string, cost: number): RedisParameter[] {
  return [
    text(ADMIT_SCRIPT),
    int(4),
    ...admitKeys(input.tenant, input.site).map(text),
    int(input.limits.rpm),
    int(input.limits.tpm),
    int(input.limits.tenantMaxInFlight),
    int(input.siteMaxInFlight),
    int(LANES.indexOf(input.lane)),
    int(cost),
    int(input.holdMs),
    text(slot),
  ];
}

// A script's reply: exactly `count` integers, or undefined.
export function integers(results: RedisResult[], count: number): number[] | undefined {
  const values = results.map((r) => (r.tag === "int64" ? Number(r.val) : Number.NaN));
  return values.length === count && values.every(Number.isSafeInteger) ? values : undefined;
}

export type Reply = { results: RedisResult[] } | { failure: QuotaFailure };

// Runs one script. A store that cannot answer is a result, never an exception.
export function evaluate(open: () => RedisConn, args: RedisParameter[]): Reply {
  let conn: RedisConn;
  try {
    conn = open();
  } catch (error) {
    return { failure: classifyQuotaError(error, "open") };
  }
  try {
    return { results: conn.execute("EVAL", args) };
  } catch (error) {
    return { failure: classifyQuotaError(error, "call") };
  }
}

export function admit(
  open: () => RedisConn,
  input: AdmitInput,
  newSlot: () => string = () => crypto.randomUUID(),
): AdmitResult {
  const cost = Math.min(input.tokens, Math.floor(bucketCapacity(input.limits.tpm)));
  const slot = newSlot();
  let conn: RedisConn;
  try {
    conn = open();
  } catch (error) {
    return { ok: false, reason: "STORE_UNAVAILABLE", failure: classifyQuotaError(error, "open") };
  }
  let results: RedisResult[];
  try {
    results = conn.execute("EVAL", admitArgs(input, slot, cost));
  } catch (error) {
    return { ok: false, reason: "STORE_UNAVAILABLE", failure: classifyQuotaError(error, "call") };
  }
  const [code, retryAfterS, inFlight] = integers(results, 3) ?? [];
  if (code === undefined || retryAfterS === undefined || inFlight === undefined) {
    return { ok: false, reason: "STORE_UNAVAILABLE", failure: "script" };
  }
  if (code === ADMITTED) {
    return { ok: true, slot, inFlight, clamped: cost < input.tokens, charged: cost };
  }
  if (code === RATE_LIMITED || code === LOAD_SHED) {
    const reason = code === RATE_LIMITED ? "RATE_LIMITED" : "LOAD_SHED";
    return { ok: false, reason, retryAfterS: Math.max(1, retryAfterS), inFlight };
  }
  return { ok: false, reason: "STORE_UNAVAILABLE", failure: "script" };
}

// What the router knows at the end of a request: the tokens admission charged and the tokens the
// request used (input + output). The refund is the difference, never more than the charge.
export function refundTokens(charged: number, used: number | undefined): number {
  if (used === undefined) return 0;
  return charged - Math.min(charged, Math.max(0, used));
}

// Best effort: an unreleased slot expires at its hold time anyway.
export function release(
  open: () => RedisConn,
  keys: { tenant: string; site: string; tier?: string }, // tier: where a tier slot is held, if any
  slot: string,
  refund: { tokens: number; tpm: number } = { tokens: 0, tpm: 0 },
): void {
  const names: string[] = releaseKeys(keys.tenant, keys.site);
  if (keys.tier !== undefined) names.push(tierKey(keys.site, keys.tier));
  try {
    open().execute("EVAL", [
      text(RELEASE_SCRIPT),
      int(names.length),
      ...names.map(text),
      text(slot),
      int(refund.tokens),
      int(refund.tpm),
    ]);
  } catch {
    // Nothing to do: the slot's expiry frees it.
  }
}
