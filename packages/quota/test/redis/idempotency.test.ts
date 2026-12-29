// The idempotency scripts (ADR 0028) against a real Redis, through the proxy as the router's user,
// so the commands they use are checked against its ACL. Claims run at supplied times. Needs the
// compose redis and proxy: npm run test:redis.
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { asAdmin, viaProxy, viaProxyAtOnce } from "../../../../tests/redis/redis.ts";
import type { RedisParameter } from "../../src/admit.ts";
import {
  CLAIM_SCRIPT_AT,
  KEEP_MS,
  answeredArgs,
  claimArgs,
  freeArgs,
  parseClaim,
  type Claim,
} from "../../src/idempotency.ts";

const T = 1_800_000_000_000;
const HOLD_MS = 90_000;

const decode = (p: RedisParameter): string =>
  p.tag === "binary" ? new TextDecoder().decode(p.val) : String(p.val);

const newClaim = (overrides: Partial<Claim> = {}): Claim => ({
  key: `idem:${randomUUID()}`,
  bodyHash: "body-a",
  owner: randomUUID(),
  ...overrides,
});
const repeatOf = (claim: Claim): Claim => ({ ...claim, owner: randomUUID() });

function claimAt(claim: Claim, now = T) {
  const args = claimArgs(claim, HOLD_MS).map(decode);
  args[0] = CLAIM_SCRIPT_AT;
  const { output } = viaProxy(["EVAL", ...args, String(now)]);
  return parseClaim([{ tag: "int64", val: BigInt(output) }]);
}
const answered = (claim: Claim) => viaProxy(["EVAL", ...answeredArgs(claim).map(decode)]).output;
const free = (claim: Claim) => viaProxy(["EVAL", ...freeArgs(claim).map(decode)]).output;
const ttl = (claim: Claim) => Number(asAdmin(["PTTL", claim.key]).output);

const CLAIMED = { ok: true };
const refused = (reason: string) => ({ ok: false, reason });

describe("claiming a key", () => {
  test("of 50 claims at once, exactly one wins", () => {
    const claim = newClaim();
    // The owner is the last argument of the script sent in production.
    const args = ["EVAL", ...claimArgs(claim, HOLD_MS).map(decode).slice(0, -1)];
    const owners = Array.from({ length: 50 }, () => randomUUID());
    const replies = viaProxyAtOnce(args, owners);
    expect(replies).toHaveLength(50);
    expect(replies.filter((reply) => reply === "1")).toHaveLength(1);
    expect(replies.filter((reply) => reply === "2")).toHaveLength(49);
    expect(owners).toContain(asAdmin(["HGET", claim.key, "owner"]).output);
  });

  test("a repeat while the first request runs is in progress", () => {
    const claim = newClaim();
    expect(claimAt(claim)).toEqual(CLAIMED);
    expect(claimAt(repeatOf(claim), T + HOLD_MS - 1)).toEqual(refused("IDEMPOTENCY_IN_PROGRESS"));
  });

  test("a repeat after the answer started is answered, also long after the claim's time", () => {
    const claim = newClaim();
    claimAt(claim);
    expect(answered(claim)).toBe("1");
    expect(claimAt(repeatOf(claim))).toEqual(refused("IDEMPOTENCY_ANSWERED"));
    expect(claimAt(repeatOf(claim), T + HOLD_MS * 10)).toEqual(refused("IDEMPOTENCY_ANSWERED"));
  });

  test("an abandoned claim is unknown once its time runs out, and stays so", () => {
    const claim = newClaim();
    claimAt(claim);
    expect(claimAt(repeatOf(claim), T + HOLD_MS)).toEqual(refused("IDEMPOTENCY_UNKNOWN"));
    expect(claimAt(repeatOf(claim), T + KEEP_MS)).toEqual(refused("IDEMPOTENCY_UNKNOWN"));
  });

  test("another body is refused in every state", () => {
    const claim = newClaim();
    const other = { ...repeatOf(claim), bodyHash: "body-b" };
    claimAt(claim);
    expect(claimAt(other)).toEqual(refused("IDEMPOTENCY_KEY_REUSED"));
    expect(claimAt(other, T + HOLD_MS)).toEqual(refused("IDEMPOTENCY_KEY_REUSED"));
    answered(claim);
    expect(claimAt(other)).toEqual(refused("IDEMPOTENCY_KEY_REUSED"));
  });

  test("a freed key can be claimed again, also with another body", () => {
    const claim = newClaim();
    claimAt(claim);
    expect(free(claim)).toBe("1");
    expect(asAdmin(["EXISTS", claim.key]).output).toBe("0");
    expect(claimAt({ ...repeatOf(claim), bodyHash: "body-b" })).toEqual(CLAIMED);
  });
});

describe("ending a claim", () => {
  test("only the owner can mark it answered or free it", () => {
    const claim = newClaim();
    claimAt(claim);
    const stranger = repeatOf(claim);
    expect(answered(stranger)).toBe("0");
    expect(free(stranger)).toBe("0");
    expect(claimAt(stranger)).toEqual(refused("IDEMPOTENCY_IN_PROGRESS"));
  });

  test("an answered key cannot be freed", () => {
    const claim = newClaim();
    claimAt(claim);
    answered(claim);
    expect(free(claim)).toBe("0");
    expect(claimAt(repeatOf(claim))).toEqual(refused("IDEMPOTENCY_ANSWERED"));
  });

  test("a key that is gone is not brought back", () => {
    const claim = newClaim();
    expect(answered(claim)).toBe("0");
    expect(free(claim)).toBe("0");
    expect(asAdmin(["EXISTS", claim.key]).output).toBe("0");
  });
});

test("a claim is kept for its own time and 24 h more, an answer for 24 h", () => {
  const claim = newClaim();
  claimAt(claim);
  expect(ttl(claim)).toBeGreaterThan(KEEP_MS);
  expect(ttl(claim)).toBeLessThanOrEqual(KEEP_MS + HOLD_MS);
  answered(claim);
  expect(ttl(claim)).toBeGreaterThan(KEEP_MS - 60_000);
  expect(ttl(claim)).toBeLessThanOrEqual(KEEP_MS);
});
