// decide's one call to the quota store (M6 plan D3, D4, D6): choose a tier with room for the
// request's lane, hold a slot on it, and keep the session's pin. Also moving that slot when a
// budget downgrade changes the tier. Like admit, nothing here throws: a store that cannot answer
// is a result.
import type { PinBreak, PinOutcome, QuotaFailure, WhenFullPolicy } from "@llm-router/contracts";
import { int, integers, text, type RedisConn, type RedisParameter } from "./admit.ts";
import type { RedisResult } from "./admit.ts";
import { classifyQuotaError } from "./errors.ts";
import {
  ADMITTED,
  LOAD_SHED,
  MOVE_SCRIPT,
  NO_TIER,
  PIN_BROKEN,
  PIN_KEPT,
  PIN_NONE,
  PIN_SET,
  PIN_USED,
  PLACE_SCRIPT,
  tierKey,
} from "./script.ts";

export { tierKey };

// How long a session stays on its tier after its last request there (ADR 0024).
export const PIN_TTL_MS = 30 * 60 * 1000;

// A tier with no stated capacity: always room, no slot held.
const NO_CAPACITY = -1;

export type PlaceCandidate = {
  tier: string;
  costMicro: number; // the request's worst case on the tier
  limit?: number; // the most requests of the lane the tier takes; absent: no stated capacity
  flexLimit?: number; // the same for Flex, which bounds requests moved here from a full tier
  upgrades: boolean; // a pin on this tier gives way to the first candidate (a complex request)
  pinOnly?: boolean; // only a session pinned to this tier may use it (ADR 0025)
};

export type PlaceInput = {
  site: string;
  slot: string; // the slot id admission gave the request
  candidates: readonly PlaceCandidate[]; // at least one; ranked, best first, then the pinOnly ones
  removed: readonly { tier: string; why: PinBreak }[]; // the other tiers, to say why a pin broke
  pinKey?: string; // only when the client named a session
  whenFull: WhenFullPolicy;
  holdMs: number;
};

// full: the candidates the script checked and found without room.
type PlaceReport = { pin: PinOutcome; pinBroken?: PinBreak; full: string[] };
export type PlaceResult =
  | ({ ok: true; tier: string; moved: boolean } & PlaceReport)
  | ({ ok: false; tier: string; cheaperHadRoom: boolean } & PlaceReport) // the full tier
  | ({ ok: false; noTier: true } & PlaceReport) // only pinOnly tiers, and no pin on one
  | { ok: false; failure: QuotaFailure };

const PINS = new Map<number, PinOutcome>([
  [PIN_NONE, "none"],
  [PIN_USED, "used"],
  [PIN_SET, "set"],
  [PIN_KEPT, "kept"],
  [PIN_BROKEN, "broken"],
]);

// The store key of a session's pin. The newline cannot occur in a tenant or a session, so two
// tenants never share a key; the hash keeps the client's value out of the store.
export async function pinKey(tenant: string, session: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${tenant}\n${session}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const base64 = btoa(String.fromCharCode(...digest));
  return `pin:${base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")}`;
}

function pinRule(candidate: PlaceCandidate): number {
  if (candidate.pinOnly === true) return 2;
  return candidate.upgrades ? 1 : 0;
}

// The EVAL arguments; exported so the Redis tests run exactly what place sends.
export function placeArgs(input: PlaceInput): RedisParameter[] {
  const { candidates, removed } = input;
  const keys = candidates.map(({ tier }) => tierKey(input.site, tier));
  if (input.pinKey !== undefined) keys.push(input.pinKey);
  return [
    text(PLACE_SCRIPT),
    int(keys.length),
    ...keys.map(text),
    int(candidates.length),
    int(candidates.length + removed.length),
    text(input.slot),
    int(input.holdMs),
    int(input.whenFull === "cheaper" ? 1 : 0),
    int(PIN_TTL_MS),
    ...candidates.flatMap((candidate) => [
      int(candidate.limit ?? NO_CAPACITY),
      int(candidate.flexLimit ?? NO_CAPACITY),
      int(Math.min(candidate.costMicro, Number.MAX_SAFE_INTEGER)),
      int(pinRule(candidate)),
    ]),
    ...[...candidates, ...removed].map(({ tier }) => text(tier)),
  ];
}

// Why a pin broke, from the script's index of the tier it held.
function pinBreak(input: PlaceInput, pinned: number): PinBreak {
  if (pinned >= 1 && pinned <= input.candidates.length) return "upgraded";
  // A tier the router no longer has (0) is one no class allows.
  return input.removed[pinned - input.candidates.length - 1]?.why ?? "class";
}

export function parsePlacement(input: PlaceInput, results: RedisResult[]): PlaceResult {
  const [code, index, pinCode, pinned, moved, room, fullBits] = integers(results, 7) ?? [];
  const tier = index === undefined ? undefined : input.candidates[index - 1]?.tier;
  const pin = pinCode === undefined ? undefined : PINS.get(pinCode);
  if (pin === undefined || pinned === undefined || fullBits === undefined) {
    return { ok: false, failure: "script" };
  }
  // Division, not a bit shift: 32 tiers need more bits than a signed 32-bit integer holds.
  const full = input.candidates
    .filter((_, i) => Math.floor(fullBits / 2 ** i) % 2 === 1)
    .map((candidate) => candidate.tier);
  const report: PlaceReport = {
    pin,
    ...(pin === "broken" ? { pinBroken: pinBreak(input, pinned) } : {}),
    full,
  };
  if (code === NO_TIER) return { ok: false, noTier: true, ...report };
  if (tier === undefined) return { ok: false, failure: "script" };
  if (code === ADMITTED) return { ok: true, tier, moved: moved === 1, ...report };
  if (code === LOAD_SHED) return { ok: false, tier, cheaperHadRoom: room === 1, ...report };
  return { ok: false, failure: "script" };
}

type Reply = { results: RedisResult[] } | { failure: QuotaFailure };

function evaluate(open: () => RedisConn, args: RedisParameter[]): Reply {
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

export function place(open: () => RedisConn, input: PlaceInput): PlaceResult {
  const reply = evaluate(open, placeArgs(input));
  if ("failure" in reply) return { ok: false, failure: reply.failure };
  return parsePlacement(input, reply.results);
}

export type MoveInput = {
  site: string;
  slot: string;
  from?: string; // the tier the slot is held on, if any
  to: string;
  limit?: number; // the lane's limit on the new tier; absent: no stated capacity
  holdMs: number;
};
export type MoveResult = { ok: true; moved: boolean } | { ok: false; failure: QuotaFailure };

export function moveArgs(input: MoveInput): RedisParameter[] {
  const keys = [tierKey(input.site, input.to)];
  if (input.from !== undefined) keys.push(tierKey(input.site, input.from));
  return [
    text(MOVE_SCRIPT),
    int(keys.length),
    ...keys.map(text),
    text(input.slot),
    int(input.limit ?? NO_CAPACITY),
    int(input.holdMs),
  ];
}

export function moveSlot(open: () => RedisConn, input: MoveInput): MoveResult {
  const reply = evaluate(open, moveArgs(input));
  if ("failure" in reply) return { ok: false, failure: reply.failure };
  const [code] = integers(reply.results, 1) ?? [];
  if (code === ADMITTED) return { ok: true, moved: true };
  if (code === LOAD_SHED) return { ok: true, moved: false };
  return { ok: false, failure: "script" };
}
