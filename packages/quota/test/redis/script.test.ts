// The admission script against a real Redis, through the proxy as the router's user, at supplied
// times (ADMIT_SCRIPT_AT). Needs the compose redis and proxy: npm run test:redis.
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { asAdmin, viaProxy } from "../../../../tests/redis/redis.ts";
import { admitArgs, type AdmitInput, type RedisParameter } from "../../src/admit.ts";
import {
  ADMIT_SCRIPT,
  ADMIT_SCRIPT_AT,
  RELEASE_SCRIPT,
  admitKeys,
  releaseKeys,
} from "../../src/script.ts";

const T = 1_800_000_000_000;

const decode = (p: RedisParameter): string =>
  p.tag === "binary" ? new TextDecoder().decode(p.val) : String(p.val);

function input(overrides: Partial<AdmitInput> = {}): AdmitInput {
  return {
    tenant: `t-${randomUUID()}`,
    site: `s-${randomUUID()}`,
    lane: "standard",
    tokens: 1,
    limits: { rpm: 600, tpm: 1_000_000, tenantMaxInFlight: 10_000 },
    siteMaxInFlight: 100_000,
    holdMs: 1_000,
    ...overrides,
  };
}

// One admission at time `now`; returns [code, retryAfterS, siteInFlight].
function admitAt(base: AdmitInput, now: number, slot: string = randomUUID()): number[] {
  const args = admitArgs(base, slot, base.tokens).map(decode);
  args[0] = ADMIT_SCRIPT_AT;
  const { output } = viaProxy(["EVAL", ...args, String(now)]);
  const values = output.split("\n").map(Number);
  if (values.length !== 3 || values.some(Number.isNaN)) throw new Error(`unexpected: ${output}`);
  return values;
}

const bucket = (key: string) => asAdmin(["HMGET", key, "tokens", "updated_at"]).output;

function seed(key: string, count: number, expiresAt: number) {
  for (let i = 0; i < count; i += 100) {
    const members = Array.from({ length: Math.min(100, count - i) }, (_, j) => [
      String(expiresAt),
      `seed-${String(i + j)}`,
    ]).flat();
    asAdmin(["ZADD", key, ...members]);
  }
}

describe("token buckets", () => {
  test("600/min holds 100: 100 admitted at one instant, the 101st waits 1 s", () => {
    const base = input();
    for (let i = 0; i < 100; i += 1) expect(admitAt(base, T)[0], `request ${String(i)}`).toBe(1);
    expect(admitAt(base, T).slice(0, 2)).toEqual([2, 1]);
  });

  test("10 s refills the whole bucket; 1 s refills a tenth", () => {
    const base = input();
    for (let i = 0; i < 100; i += 1) admitAt(base, T);
    let admitted = 0;
    for (let i = 0; i < 101; i += 1) if (admitAt(base, T + 10_000)[0] === 1) admitted += 1;
    expect(admitted).toBe(100);
    admitted = 0;
    for (let i = 0; i < 20; i += 1) if (admitAt(base, T + 11_000)[0] === 1) admitted += 1;
    expect(admitted).toBe(10);
  });

  test("both limits exceeded: one refusal with the longer wait, and neither bucket charged", () => {
    // 6/min holds 1 request (refills in 10 s); 60/min holds 10 tokens (5 tokens refill in 5 s).
    const base = input({ tokens: 10, limits: { rpm: 6, tpm: 60, tenantMaxInFlight: 100 } });
    expect(admitAt(base, T)[0]).toBe(1);
    const [rpm, tpm] = admitKeys(base.tenant, base.site);
    const before = [bucket(rpm), bucket(tpm)];
    expect(admitAt({ ...base, tokens: 5 }, T + 1)).toEqual([2, 10, 1]);
    expect([bucket(rpm), bucket(tpm)]).toEqual(before);
    // And when the token bucket's wait is the longer: 3/min holds 1 token and refills in 20 s.
    const slow = input({ limits: { rpm: 6, tpm: 3, tenantMaxInFlight: 100 } });
    expect(admitAt(slow, T)[0]).toBe(1);
    expect(admitAt(slow, T + 1).slice(0, 2)).toEqual([2, 20]);
  });

  test("the token bucket alone can refuse, with its own wait", () => {
    // 60 tokens/min holds 10; a second 10-token request waits 10 s though requests remain.
    const base = input({ tokens: 10, limits: { rpm: 600, tpm: 60, tenantMaxInFlight: 100 } });
    expect(admitAt(base, T)[0]).toBe(1);
    expect(admitAt(base, T + 1).slice(0, 2)).toEqual([2, 10]);
  });

  test("a time earlier than the bucket's adds no tokens, and becomes its new time", () => {
    const base = input({ limits: { rpm: 6, tpm: 1_000_000, tenantMaxInFlight: 100 } });
    expect(admitAt(base, T)[0]).toBe(1);
    expect(admitAt(base, T - 60_000)[0]).toBe(2); // no refill from going back
    const later = input({
      tenant: base.tenant,
      limits: { rpm: 600, tpm: 1_000_000, tenantMaxInFlight: 100 },
    });
    const [rpm] = admitKeys(base.tenant, base.site);
    asAdmin(["HSET", rpm, "tokens", "5", "updated_at", String(T)]);
    expect(admitAt(later, T - 5_000)[0]).toBe(1);
    expect(bucket(rpm)).toBe(`4\n${String(T - 5_000)}`);
  });
});

describe("concurrency and bands", () => {
  test("a tenant at its in-flight cap is refused 429 while another tenant is admitted", () => {
    const base = input({
      holdMs: 60_000,
      limits: { rpm: 600, tpm: 1_000_000, tenantMaxInFlight: 2 },
    });
    expect(admitAt(base, T)[0]).toBe(1);
    expect(admitAt(base, T)[0]).toBe(1);
    expect(admitAt(base, T)).toEqual([2, 1, 2]);
    const other = { ...base, tenant: `t-${randomUUID()}` };
    expect(admitAt(other, T)).toEqual([1, 0, 3]);
  });

  test.each([
    // site in flight of 100, lane, expected code
    [69, "batch", 1],
    [70, "flex", 3],
    [70, "standard", 1],
    [90, "standard", 1],
    [91, "standard", 3],
    [91, "priority", 1],
    [91, "reserved", 1],
    [100, "priority", 1],
  ] as const)("at %d of 100 in flight, %s gets code %d", (seeded, lane, code) => {
    const base = input({ lane, siteMaxInFlight: 100 });
    seed(admitKeys(base.tenant, base.site)[3], seeded, T + 60_000);
    const result = admitAt(base, T);
    expect(result[0]).toBe(code);
    expect(result).toEqual(code === 1 ? [1, 0, seeded + 1] : [3, 5, seeded]);
  });

  test("expired in-flight entries are removed before counting", () => {
    const base = input({ lane: "batch", siteMaxInFlight: 10 });
    const site = admitKeys(base.tenant, base.site)[3];
    seed(site, 9, T - 1);
    expect(admitAt(base, T)).toEqual([1, 0, 1]);
    expect(asAdmin(["ZCARD", site]).output).toBe("1");
  });

  test("release removes the slot from both sets", () => {
    const base = input({ holdMs: 60_000 });
    admitAt(base, T, "slot-x");
    const keys = releaseKeys(base.tenant, base.site);
    viaProxy(["EVAL", RELEASE_SCRIPT, "3", ...keys, "slot-x", "0", "0"]);
    expect([asAdmin(["ZCARD", keys[0]]).output, asAdmin(["ZCARD", keys[1]]).output]).toEqual([
      "0",
      "0",
    ]);
  });

  test("release refunds unused tokens to the bucket, never above its capacity", () => {
    // 6,000 tokens/min: the bucket holds 1,000.
    const base = input({ tokens: 800, limits: { rpm: 600, tpm: 6_000, tenantMaxInFlight: 100 } });
    admitAt(base, T, "slot-r");
    const keys = releaseKeys(base.tenant, base.site);
    expect(bucket(keys[2]).split("\n")[0]).toBe("200");
    viaProxy(["EVAL", RELEASE_SCRIPT, "3", ...keys, "slot-r", "500", "6000"]);
    expect(bucket(keys[2]).split("\n")[0]).toBe("700");
    viaProxy(["EVAL", RELEASE_SCRIPT, "3", ...keys, "slot-r", "5000", "6000"]);
    expect(bucket(keys[2]).split("\n")[0]).toBe("1000");
    // The refund is usable at once: 1,000 more tokens are admitted at the same instant.
    expect(admitAt({ ...base, tokens: 1_000 }, T)[0]).toBe(1);
  });

  test("a refund to a bucket that has expired changes nothing (it is already full)", () => {
    const base = input();
    const keys = releaseKeys(base.tenant, base.site);
    viaProxy(["EVAL", RELEASE_SCRIPT, "3", ...keys, "none", "500", "6000"]);
    expect(asAdmin(["EXISTS", keys[2]]).output).toBe("0");
  });
});

describe("keys and time", () => {
  test("every key has a TTL, and a short hold never shortens a long one", () => {
    const base = input({ holdMs: 600_000 });
    admitAt(base, T);
    admitAt({ ...base, holdMs: 1_000 }, T);
    const ttls = admitKeys(base.tenant, base.site).map((key) =>
      Number(asAdmin(["PTTL", key]).output),
    );
    for (const ttl of ttls) expect(ttl).toBeGreaterThan(0);
    expect(ttls[2]).toBeGreaterThan(590_000);
    expect(ttls[3]).toBeGreaterThan(590_000);
  });

  test("the production script takes Redis's time, not an argument", () => {
    expect(ADMIT_SCRIPT).not.toContain("ARGV[9]");
    const base = input();
    const args = admitArgs(base, randomUUID(), 1).map(decode);
    expect(args[0]).toBe(ADMIT_SCRIPT);
    expect(viaProxy(["EVAL", ...args, String(T)]).output.split("\n")[0]).toBe("1");
    const [rpm] = admitKeys(base.tenant, base.site);
    const updated = Number(bucket(rpm).split("\n")[1]);
    const redisNow = Number(asAdmin(["TIME"]).output.split("\n")[0]) * 1000;
    expect(Math.abs(updated - redisNow)).toBeLessThan(5_000);
  });
});
