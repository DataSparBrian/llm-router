import { describe, expect, test } from "vitest";
import { release, type RedisConn, type RedisParameter, type RedisResult } from "../src/admit.ts";
import { MOVE_SCRIPT, PLACE_SCRIPT, RELEASE_SCRIPT } from "../src/script.ts";
import { moveSlot, pinKey, place, type PlaceInput } from "../src/tier.ts";

const int = (n: number): RedisResult => ({ tag: "int64", val: BigInt(n) });
const decode = (p: RedisParameter | undefined) =>
  p?.tag === "binary" ? new TextDecoder().decode(p.val) : Number(p?.val);

function fake(reply: RedisResult[] | Error) {
  const calls: { command: string; args: unknown[] }[] = [];
  const conn: RedisConn = {
    execute(command, args) {
      calls.push({ command, args: args.map(decode) });
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { calls, open: () => conn };
}

const INPUT: PlaceInput = {
  site: "site-1",
  slot: "slot-1",
  candidates: [
    { tier: "small", costMicro: 700, limit: 8, flexLimit: 7, upgrades: false },
    { tier: "economy", costMicro: 0, upgrades: true },
  ],
  removed: [{ tier: "large", why: "unhealthy" }],
  pinKey: "pin:abc",
  whenFull: "cheaper",
  holdMs: 6_000,
};

describe("place", () => {
  test("sends one EVAL: a key per candidate and the pin, then the tiers in order", () => {
    const { calls, open } = fake([int(1), int(1), int(2), int(0), int(0), int(0), int(0)]);
    expect(place(open, INPUT)).toEqual({
      ok: true,
      tier: "small",
      moved: false,
      pin: "set",
      full: [],
    });
    expect(calls).toEqual([
      {
        command: "EVAL",
        args: [
          PLACE_SCRIPT,
          3,
          "site:site-1:tier:small:inflight",
          "site:site-1:tier:economy:inflight",
          "pin:abc",
          2, // candidates
          3, // tiers named
          "slot-1",
          6_000,
          1, // when_full: cheaper
          1_800_000,
          ...[8, 7, 700, 0],
          ...[-1, -1, 0, 1], // no stated capacity
          ...["small", "economy", "large"],
        ],
      },
    ]);
  });

  test("names the tiers found without room, from the script's bits", () => {
    const { open } = fake([int(3), int(1), int(0), int(0), int(0), int(0), int(3)]);
    expect(place(open, INPUT)).toMatchObject({ ok: false, full: ["small", "economy"] });
  });

  test("a cost beyond a safe integer is sent as the largest one, not as a wrong number", () => {
    const { calls, open } = fake([int(1), int(1), int(0), int(0), int(0), int(0), int(0)]);
    const candidates = [{ tier: "small", costMicro: Number.POSITIVE_INFINITY, upgrades: false }];
    place(open, { ...INPUT, candidates });
    expect(calls[0]?.args).toContain(Number.MAX_SAFE_INTEGER);
  });

  test("a failing store is unavailable with its class; a malformed reply is a script defect", () => {
    const slow = Object.assign(new Error("Error"), {
      payload: { tag: "other", val: "upstream failure" },
    });
    expect(place(fake(slow).open, INPUT)).toEqual({ ok: false, failure: "slow" });
    const down = () => {
      throw new Error("refused");
    };
    expect(place(down, INPUT)).toEqual({ ok: false, failure: "connect" });
    for (const reply of [
      [],
      [int(1)],
      [int(1), int(3), int(0), int(0), int(0), int(0), int(0)], // no third candidate
      [int(7), int(1), int(0), int(0), int(0), int(0), int(0)],
      [int(1), int(1), int(9), int(0), int(0), int(0), int(0)],
    ]) {
      expect(place(fake(reply).open, INPUT)).toEqual({ ok: false, failure: "script" });
    }
  });
});

describe("pinKey", () => {
  test("is a hash that names neither tenant nor session, and differs between tenants", async () => {
    const key = await pinKey("tenant-a", "session-1");
    expect(key).toMatch(/^pin:[A-Za-z0-9_-]{43}$/);
    expect(await pinKey("tenant-a", "session-1")).toBe(key);
    expect(await pinKey("tenant-b", "session-1")).not.toBe(key);
    // The separator: tenant "a" with session "b.c" is not tenant "a.b" with session "c".
    expect(await pinKey("a", "b.c")).not.toBe(await pinKey("a.b", "c"));
  });
});

describe("moveSlot", () => {
  const MOVE = { site: "site-1", slot: "slot-1", from: "large", to: "small", holdMs: 6_000 };

  test("sends one EVAL with the new tier, then the old", () => {
    const { calls, open } = fake([int(1)]);
    expect(moveSlot(open, { ...MOVE, limit: 8 })).toEqual({ ok: true, moved: true });
    expect(calls[0]?.args).toEqual([
      MOVE_SCRIPT,
      2,
      "site:site-1:tier:small:inflight",
      "site:site-1:tier:large:inflight",
      "slot-1",
      8,
      6_000,
    ]);
  });

  test("reports no room, and a failing store", () => {
    expect(moveSlot(fake([int(3)]).open, { ...MOVE, limit: 8 })).toEqual({
      ok: true,
      moved: false,
    });
    expect(moveSlot(fake([{ tag: "nil" }]).open, MOVE)).toEqual({ ok: false, failure: "script" });
  });
});

describe("release with a tier slot", () => {
  test("removes it in the same call", () => {
    const { calls, open } = fake([int(1)]);
    release(open, { tenant: "t", site: "site-1", tier: "small" }, "slot-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.slice(0, 6)).toEqual([
      RELEASE_SCRIPT,
      4,
      "q:t:inflight",
      "site:site-1:inflight",
      "q:t:tpm",
      "site:site-1:tier:small:inflight",
    ]);
  });
});
