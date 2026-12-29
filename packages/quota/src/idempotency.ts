// Idempotency keys (ADR 0028): at most one started answer per tenant, key and region. A request
// claims its key before admission, marks it answered just before the client's first byte, or frees
// it when it ends without an answer. A claim nobody ends becomes unknown when its time runs out,
// because an answer may have been paid for. Nothing here throws.
import type { QuotaFailure } from "@llm-router/contracts";
import {
  evaluate,
  int,
  integers,
  text,
  type RedisConn,
  type RedisParameter,
  type RedisResult,
} from "./admit.ts";
import { hashText } from "./hash.ts";
import { REDIS_NOW } from "./script.ts";

// How long an answered or unknown key stays closed.
export const KEEP_MS = 24 * 60 * 60 * 1000;

export type Claim = {
  key: string; // the store's key: a hash of tenant and client key
  bodyHash: string;
  owner: string; // random, one per request: only its request can end the claim
};

const CLAIMED = 1;
const REFUSALS = new Map([
  [2, "IDEMPOTENCY_IN_PROGRESS"],
  [3, "IDEMPOTENCY_ANSWERED"],
  [4, "IDEMPOTENCY_UNKNOWN"],
  [5, "IDEMPOTENCY_KEY_REUSED"],
] as const);
export type ClaimRefusal = typeof REFUSALS extends Map<number, infer Reason> ? Reason : never;

export type ClaimResult =
  | { ok: true }
  | { ok: false; reason: ClaimRefusal }
  | { ok: false; reason: "STORE_UNAVAILABLE"; failure: QuotaFailure };

// Each script's one key is a hash with the fields body, owner, state (running or answered) and
// runs_out_at (ms). "Unknown" is not written: it is a running claim whose time has run out.
//
// ARGV: 1 body hash  2 the claim's time in ms  3 how long a closed key is kept, in ms  4 owner.
const CLAIM_LOGIC = `
local function claim(now)
  local held = redis.call('HMGET', KEYS[1], 'body', 'state', 'runs_out_at')
  if not held[1] then
    local hold_ms = tonumber(ARGV[2])
    redis.call('HSET', KEYS[1], 'body', ARGV[1], 'state', 'running', 'owner', ARGV[4],
      'runs_out_at', string.format('%.0f', now + hold_ms))
    redis.call('PEXPIRE', KEYS[1], hold_ms + tonumber(ARGV[3]))
    return ${String(CLAIMED)}
  end
  if held[1] ~= ARGV[1] then return 5 end
  if held[2] == 'answered' then return 3 end
  if now < tonumber(held[3]) then return 2 end
  return 4
end
`;

export const CLAIM_SCRIPT = `${CLAIM_LOGIC}${REDIS_NOW}
return claim(now)
`;

// Tests only: the same logic at a supplied time, ARGV[5] in ms.
export const CLAIM_SCRIPT_AT = `${CLAIM_LOGIC}
return claim(tonumber(ARGV[5]))
`;

// ARGV: 1 how long the key is kept, in ms  2 owner. Returns 1 marked, 0 not this owner's claim.
export const ANSWERED_SCRIPT = `
if redis.call('HMGET', KEYS[1], 'owner')[1] ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], 'state', 'answered')
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return 1
`;

// ARGV: 1 owner. Returns 1 freed, 0 not this owner's claim, or already answered. An expiry of 0
// deletes the key, so the store's user needs no DEL.
export const FREE_SCRIPT = `
local held = redis.call('HMGET', KEYS[1], 'owner', 'state')
if held[1] ~= ARGV[1] or held[2] ~= 'running' then return 0 end
redis.call('PEXPIRE', KEYS[1], 0)
return 1
`;

// The newline cannot occur in a tenant or a key, so two tenants never share a store key.
export async function newClaim(
  tenant: string,
  clientKey: string,
  body: string,
  owner: string,
): Promise<Claim> {
  return {
    key: `idem:${await hashText(`${tenant}\n${clientKey}`)}`,
    bodyHash: await hashText(body),
    owner,
  };
}

// The EVAL arguments; exported so the Redis tests run exactly what the router sends.
export function claimArgs(claimed: Claim, holdMs: number): RedisParameter[] {
  return [
    ...[text(CLAIM_SCRIPT), int(1), text(claimed.key)],
    ...[text(claimed.bodyHash), int(holdMs), int(KEEP_MS), text(claimed.owner)],
  ];
}
export function answeredArgs(claimed: Claim): RedisParameter[] {
  return [text(ANSWERED_SCRIPT), int(1), text(claimed.key), int(KEEP_MS), text(claimed.owner)];
}
export function freeArgs(claimed: Claim): RedisParameter[] {
  return [text(FREE_SCRIPT), int(1), text(claimed.key), text(claimed.owner)];
}

export function parseClaim(results: RedisResult[]): ClaimResult {
  const [code] = integers(results, 1) ?? [];
  if (code === CLAIMED) return { ok: true };
  const reason = [...REFUSALS].find(([known]) => known === code)?.[1];
  if (reason !== undefined) return { ok: false, reason };
  return { ok: false, reason: "STORE_UNAVAILABLE", failure: "script" };
}

export function claim(open: () => RedisConn, wanted: Claim, holdMs: number): ClaimResult {
  const reply = evaluate(open, claimArgs(wanted, holdMs));
  if ("results" in reply) return parseClaim(reply.results);
  // A call that timed out may still have made the claim. Its request is refused, so nobody would
  // end it, and the client's repeats would be refused for 24 h although nothing was sent.
  if (reply.failure === "slow") free(open, wanted);
  return { ok: false, reason: "STORE_UNAVAILABLE", failure: reply.failure };
}

// Both return the failure when the store could not answer. The claim then runs out as unknown.
export function markAnswered(open: () => RedisConn, held: Claim): QuotaFailure | undefined {
  const reply = evaluate(open, answeredArgs(held));
  return "failure" in reply ? reply.failure : undefined;
}
export function free(open: () => RedisConn, held: Claim): QuotaFailure | undefined {
  const reply = evaluate(open, freeArgs(held));
  return "failure" in reply ? reply.failure : undefined;
}
