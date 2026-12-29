// The tier scripts (M6 plan D3, D4, D6) against a real Redis, through the proxy as the router's
// user, at supplied times. Needs the compose redis and proxy: npm run test:redis.
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { DEFAULT_LANE_SHARES, LANES, laneLimit, type Lane } from "@llm-router/contracts";
import { asAdmin, viaProxy } from "../../../../tests/redis/redis.ts";
import type { RedisParameter, RedisResult } from "../../src/admit.ts";
import { MOVE_SCRIPT, PLACE_SCRIPT, PLACE_SCRIPT_AT, RELEASE_SCRIPT } from "../../src/script.ts";
import {
  PIN_TTL_MS,
  moveArgs,
  parsePlacement,
  placeArgs,
  tierKey,
  type PlaceCandidate,
  type PlaceInput,
  type PlaceResult,
} from "../../src/tier.ts";

const T = 1_800_000_000_000;

const decode = (p: RedisParameter): string =>
  p.tag === "binary" ? new TextDecoder().decode(p.val) : String(p.val);

function tier(name: string, costMicro: number, capacity?: number, lane: Lane = "standard") {
  const candidate: PlaceCandidate = { tier: name, costMicro, upgrades: false };
  if (capacity === undefined) return candidate;
  return {
    ...candidate,
    limit: laneLimit(capacity, lane, DEFAULT_LANE_SHARES),
    flexLimit: laneLimit(capacity, "flex", DEFAULT_LANE_SHARES),
  };
}

// cheap (free), small and large, 10 slots each: Standard may use 8 of them, Flex 7.
const RANKED = [tier("cheap", 0, 10), tier("small", 100, 10), tier("large", 900, 10)];

function input(overrides: Partial<PlaceInput> = {}): PlaceInput {
  return {
    site: `s-${randomUUID()}`,
    slot: randomUUID(),
    candidates: RANKED,
    removed: [],
    whenFull: "refuse",
    holdMs: 60_000,
    ...overrides,
  };
}

const session = () => ({ pinKey: `pin:${randomUUID()}` });

function placeAt(request: PlaceInput, now = T): PlaceResult {
  const args = placeArgs(request).map(decode);
  args[0] = PLACE_SCRIPT_AT;
  const { output } = viaProxy(["EVAL", ...args, String(now)]);
  const reply = output.split("\n").map((v): RedisResult => ({ tag: "int64", val: BigInt(v) }));
  return parsePlacement(request, reply);
}

function fill(site: string, name: string, count: number, expiresAt = T + 60_000) {
  const members = Array.from({ length: count }, (_, i) => [String(expiresAt), `seed-${String(i)}`]);
  if (count > 0) asAdmin(["ZADD", tierKey(site, name), ...members.flat()]);
}
const held = (site: string, name: string) => Number(asAdmin(["ZCARD", tierKey(site, name)]).output);
const pinOf = (key: string) => asAdmin(["HGET", key, "tier"]).output;

describe("placing a request without a session", () => {
  test("takes the first ranked tier and holds one slot there, and nowhere else", () => {
    const request = input();
    expect(placeAt(request)).toEqual({
      ok: true,
      tier: "cheap",
      moved: false,
      pin: "none",
      full: [],
    });
    expect(RANKED.map((t) => held(request.site, t.tier))).toEqual([1, 0, 0]);
  });

  test.each([
    // lane, the most of a 10-slot tier it may use (default shares)
    ["reserved", 10],
    ["priority", 9],
    ["standard", 8],
    ["flex", 7],
    ["batch", 7],
  ] as const)("%s is admitted up to slot %d of 10, then refused", (lane, limit) => {
    const candidates = [tier("small", 100, 10, lane)];
    const request = input({ candidates });
    fill(request.site, "small", limit - 1);
    expect(placeAt(request)).toMatchObject({ ok: true, tier: "small" });
    expect(placeAt({ ...request, slot: randomUUID() })).toMatchObject({ ok: false, tier: "small" });
    expect(held(request.site, "small")).toBe(limit);
  });

  test("Priority cannot use Reserved's share, and Reserved can", () => {
    const { site } = input();
    fill(site, "small", 9);
    const as = (lane: Lane) => input({ site, candidates: [tier("small", 100, 10, lane)] });
    expect(placeAt(as("priority")).ok).toBe(false);
    expect(placeAt(as("reserved")).ok).toBe(true);
  });

  test("a full first tier refuses every lane although lower tiers have room, and says so", () => {
    for (const lane of LANES) {
      const request = input({
        candidates: [tier("small", 100, 10, lane), tier("cheap", 0, 10, lane)],
      });
      fill(request.site, "small", 10);
      expect(placeAt(request), lane).toEqual({
        ok: false,
        tier: "small",
        cheaperHadRoom: true,
        pin: "none",
        full: ["small"],
      });
      expect(held(request.site, "cheap")).toBe(0);
    }
  });

  test("a costlier tier with room is not reported as cheaper room", () => {
    const request = input();
    fill(request.site, "cheap", 8);
    expect(placeAt(request)).toMatchObject({ ok: false, tier: "cheap", cheaperHadRoom: false });
  });

  test("no room anywhere is refused", () => {
    const request = input({ whenFull: "cheaper" });
    for (const { tier: name } of RANKED) fill(request.site, name, 10);
    expect(placeAt(request)).toMatchObject({ ok: false, cheaperHadRoom: false });
  });

  test("expired slots are removed before counting, and the key expires after the hold", () => {
    const request = input();
    fill(request.site, "cheap", 10, T - 1);
    expect(placeAt(request).ok).toBe(true);
    expect(held(request.site, "cheap")).toBe(1);
    const ttl = Number(asAdmin(["PTTL", tierKey(request.site, "cheap")]).output);
    expect(ttl).toBeGreaterThan(50_000);
    expect(ttl).toBeLessThanOrEqual(61_000);
  });

  test("a tier with no stated capacity always has room and holds no slot", () => {
    const request = input({ candidates: [tier("open", 100)] });
    expect(placeAt(request)).toMatchObject({ ok: true, tier: "open" });
    expect(held(request.site, "open")).toBe(0);
  });
});

describe("when_full: cheaper", () => {
  const capableFirst = [...RANKED].reverse(); // large, small, cheap

  test("moves to the first ranked tier that costs no more, and holds the slot there", () => {
    const request = input({ candidates: capableFirst, whenFull: "cheaper" });
    fill(request.site, "large", 8);
    expect(placeAt(request)).toEqual({
      ok: true,
      tier: "small",
      moved: true,
      pin: "none",
      full: ["large"],
    });
    expect([held(request.site, "large"), held(request.site, "small")]).toEqual([8, 1]);
  });

  test("a moved request is admitted only under the other tier's Flex limit", () => {
    const request = input({ candidates: capableFirst, whenFull: "cheaper" });
    fill(request.site, "large", 8);
    fill(request.site, "small", 7); // Standard could still use slot 8
    expect(placeAt(request)).toMatchObject({
      ok: true,
      tier: "cheap",
      moved: true,
      full: ["large", "small"],
    });
  });

  test("never moves to a costlier tier", () => {
    const request = input({ whenFull: "cheaper" });
    fill(request.site, "cheap", 8);
    expect(placeAt(request)).toMatchObject({ ok: false, tier: "cheap", cheaperHadRoom: false });
  });

  test("a moved request sets no pin", () => {
    const request = input({ candidates: capableFirst, whenFull: "cheaper", ...session() });
    fill(request.site, "large", 8);
    expect(placeAt(request)).toMatchObject({ ok: true, moved: true, pin: "none" });
    expect(pinOf(request.pinKey ?? "")).toBe("");
  });
});

describe("session pins (plan D6)", () => {
  const pinned = (name: string, overrides: Partial<PlaceInput> = {}) => {
    const request = input({ ...session(), ...overrides });
    asAdmin(["HSET", request.pinKey ?? "", "tier", name]);
    asAdmin(["PEXPIRE", request.pinKey ?? "", "5000"]);
    return request as PlaceInput & { pinKey: string };
  };
  const ttl = (key: string) => Number(asAdmin(["PTTL", key]).output);

  test("the first request sets the pin for 30 minutes; the next one uses and renews it", () => {
    const request = input(session()) as PlaceInput & { pinKey: string };
    expect(placeAt(request)).toMatchObject({ ok: true, tier: "cheap", pin: "set" });
    expect(pinOf(request.pinKey)).toBe("cheap");
    expect(ttl(request.pinKey)).toBeGreaterThan(PIN_TTL_MS - 10_000);
    asAdmin(["PEXPIRE", request.pinKey, "5000"]);
    // Another ranking on the next request: the pinned tier is still tried first.
    const next = { ...request, slot: randomUUID(), candidates: [...RANKED].reverse() };
    expect(placeAt(next)).toMatchObject({ ok: true, tier: "cheap", pin: "used" });
    expect(ttl(request.pinKey)).toBeGreaterThan(PIN_TTL_MS - 10_000);
  });

  test("a complex request whose first tier is more capable moves the pin up", () => {
    const candidates = [...RANKED].reverse().map((t, i) => ({ ...t, upgrades: i > 0 }));
    const request = pinned("small", { candidates });
    expect(placeAt(request)).toMatchObject({
      ok: true,
      tier: "large",
      pin: "broken",
      pinBroken: "upgraded",
    });
    expect(pinOf(request.pinKey)).toBe("large");
  });

  test.each(["class", "below_min", "unhealthy"] as const)(
    "a pin on a tier removed by %s is broken and set again",
    (why) => {
      const request = pinned("gone", { removed: [{ tier: "gone", why }] });
      expect(placeAt(request)).toMatchObject({ tier: "cheap", pin: "broken", pinBroken: why });
      expect(pinOf(request.pinKey)).toBe("cheap");
    },
  );

  test("a pin on a tier that is no longer configured is broken as class", () => {
    expect(placeAt(pinned("retired"))).toMatchObject({ pin: "broken", pinBroken: "class" });
  });

  test("pinned tier full, first tier no costlier: placed there, and the pin stays as it was", () => {
    const request = pinned("small");
    fill(request.site, "small", 8);
    expect(placeAt(request)).toEqual({
      ok: true,
      tier: "cheap",
      moved: false,
      pin: "kept",
      full: ["small"],
    });
    expect(pinOf(request.pinKey)).toBe("small");
    expect(ttl(request.pinKey)).toBeLessThanOrEqual(5_000);
  });

  test("pinned tier full, first tier costlier: refused, and the pin stays", () => {
    const request = pinned("small", { candidates: [...RANKED].reverse() });
    fill(request.site, "small", 8);
    expect(placeAt(request)).toMatchObject({ ok: false, tier: "small", pin: "kept" });
    expect(pinOf(request.pinKey)).toBe("small");
  });

  test("pinned tier and first tier both full: refused on the first tier", () => {
    const request = pinned("small");
    fill(request.site, "small", 8);
    fill(request.site, "cheap", 8);
    expect(placeAt(request)).toMatchObject({
      ok: false,
      tier: "cheap",
      pin: "kept",
      full: ["cheap", "small"],
    });
  });

  test("a broken pin whose new tier is full is refused and not written", () => {
    const request = pinned("gone", { removed: [{ tier: "gone", why: "class" }] });
    fill(request.site, "cheap", 8);
    expect(placeAt(request)).toMatchObject({ ok: false, pin: "broken", pinBroken: "class" });
    expect(pinOf(request.pinKey)).toBe("gone");
  });
});

describe("tiers only a session's pin may use (ADR 0025)", () => {
  const onlyPin = (t: PlaceCandidate): PlaceCandidate => ({ ...t, pinOnly: true });
  const CHEAP = tier("cheap", 0, 10);
  const SMALL = onlyPin(tier("small", 100, 10));
  const LARGE = onlyPin(tier("large", 900, 10));
  const pinnedTo = (name: string, overrides: Partial<PlaceInput>) => {
    const request = input({ ...session(), ...overrides });
    asAdmin(["HSET", request.pinKey ?? "", "tier", name]);
    return request as PlaceInput & { pinKey: string };
  };

  test("a session pinned to one stays there, with or without another tier to use", () => {
    for (const candidates of [
      [SMALL, LARGE],
      [CHEAP, SMALL, LARGE],
    ]) {
      const request = pinnedTo("large", { candidates });
      expect(placeAt(request)).toMatchObject({ ok: true, tier: "large", pin: "used" });
      expect(held(request.site, "large")).toBe(1);
    }
  });

  test("without a pin on one, there is no tier: nothing is held and no pin is set", () => {
    const fresh = input({ ...session(), candidates: [SMALL, LARGE] });
    expect(placeAt(fresh)).toMatchObject({ ok: false, noTier: true, pin: "none" });
    expect(pinOf(fresh.pinKey ?? "")).toBe("");
    const removed = [{ tier: "cheap", why: "unhealthy" as const }];
    const down = pinnedTo("cheap", { candidates: [SMALL, LARGE], removed });
    expect(placeAt(down)).toMatchObject({ ok: false, noTier: true, pinBroken: "unhealthy" });
    expect(pinOf(down.pinKey)).toBe("cheap");
    expect(held(down.site, "small") + held(down.site, "large")).toBe(0);
  });

  test("a full pinned one is refused, never moved to another, even with when_full: cheaper", () => {
    const request = pinnedTo("large", { candidates: [SMALL, LARGE], whenFull: "cheaper" });
    fill(request.site, "large", 8);
    expect(placeAt(request)).toMatchObject({
      ok: false,
      tier: "large",
      pin: "kept",
      cheaperHadRoom: false,
    });
    expect(held(request.site, "small")).toBe(0);
  });

  test("a full pinned one gives the request to a cheaper first tier, as any pin does", () => {
    const request = pinnedTo("large", { candidates: [CHEAP, LARGE] });
    fill(request.site, "large", 8);
    expect(placeAt(request)).toMatchObject({ ok: true, tier: "cheap", pin: "kept" });
    expect(pinOf(request.pinKey)).toBe("large");
  });
});

describe("moving and releasing a slot", () => {
  const move = (site: string, slot: string, from?: string, limit = 8) => {
    const args = moveArgs({
      site,
      slot,
      ...(from === undefined ? {} : { from }),
      to: "cheap",
      limit,
      holdMs: 60_000,
    });
    return viaProxy(["EVAL", ...args.map(decode)]).output;
  };

  test("a budget downgrade moves the slot in one call", () => {
    const request = input({ candidates: [...RANKED].reverse() });
    placeAt(request);
    expect(move(request.site, request.slot, "large")).toBe("1");
    expect([held(request.site, "large"), held(request.site, "cheap")]).toEqual([0, 1]);
  });

  test("no room on the new tier: nothing changes", () => {
    const { site } = input();
    asAdmin(["ZADD", tierKey(site, "large"), "9999999999999", "slot-m"]);
    fill(site, "cheap", 8, 9_999_999_999_999);
    expect(move(site, "slot-m", "large")).toBe("3");
    expect([held(site, "large"), held(site, "cheap")]).toEqual([1, 8]);
  });

  test("to a tier with no stated capacity: the old slot is freed and none is taken", () => {
    const { site } = input();
    asAdmin(["ZADD", tierKey(site, "large"), "9999999999999", "slot-m"]);
    expect(move(site, "slot-m", "large", -1)).toBe("1");
    expect([held(site, "large"), held(site, "cheap")]).toEqual([0, 0]);
  });

  test("release removes the tier's slot with the other two", () => {
    const request = input();
    placeAt(request);
    const keys = ["q:t:inflight", `site:${request.site}:inflight`, "q:t:tpm"];
    const all = [...keys, tierKey(request.site, "cheap")];
    viaProxy(["EVAL", RELEASE_SCRIPT, "4", ...all, request.slot, "0", "0"]);
    expect(held(request.site, "cheap")).toBe(0);
  });

  test("the production scripts take Redis's time, not an argument", () => {
    for (const script of [PLACE_SCRIPT, MOVE_SCRIPT]) {
      expect(script).toContain("redis.call('TIME')");
      expect(script).not.toContain("ARGV[#ARGV]");
    }
  });
});
