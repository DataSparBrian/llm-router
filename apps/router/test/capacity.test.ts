// Tier capacity by lane and session pins in decide and budget (M6 plan D3, D4, D6; ADRs 0023 and
// 0024). What the store's scripts decide is tested against Redis (packages/quota/test/redis).
import { createLogger, type Lane } from "@llm-router/contracts";
import { describe, expect, it } from "vitest";
import type { Health, TierStatus } from "../src/health.ts";
import type { PipelineDeps, RequestContext } from "../src/pipeline.ts";
import { budget } from "../src/stages/budget.ts";
import { decide } from "../src/stages/decide.ts";
import {
  CONTEXT,
  DEPS,
  FakeLedger,
  FakeRedis,
  ledgerDeps,
  quotaDeps,
  routerConfig,
} from "./helpers.ts";

const SLOT = "slot-1";
const DOWN = Object.assign(new Error("Error"), {
  payload: { tag: "other", val: "upstream failure" },
});

type Options = {
  capacity?: Record<string, number>;
  tenant?: Record<string, unknown>;
  statuses?: Record<string, TierStatus>;
  taken?: string[]; // tiers whose probe another request claims first
  random?: number;
};

function setup(options: Options = {}) {
  const redis = new FakeRedis();
  const ledger = new FakeLedger();
  const lines: string[] = [];
  const claims: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const health: Health = {
    ...DEPS.health,
    status: (tier) => options.statuses?.[tier] ?? "closed",
    claimProbe: (tier) => {
      if (options.taken?.includes(tier) === true) return false;
      claims.push(tier);
      return true;
    },
  };
  const deps: PipelineDeps = {
    ...DEPS,
    // prefer: undefined removes the test tenant's default order: low complexity is cheapest first.
    config: routerConfig({ tenants: { anonymous: { prefer: undefined, ...options.tenant } } }),
    health,
    ledger: { ...ledgerDeps(ledger), log },
    quota: {
      ...quotaDeps(redis),
      log,
      tierCapacity: options.capacity ?? { economy: 10, small: 10 },
      random: () => options.random ?? 0,
    },
  };
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { deps, redis, ledger, lines, events, claims };
}

// economy, small, large, frontier, cheapest first.
const request = (overrides: Partial<RequestContext> = {}): RequestContext => ({
  ...CONTEXT,
  dataClasses: ["public"],
  lane: "standard",
  slot: SLOT,
  ...overrides,
});

describe("decide: tier capacity", () => {
  it("makes no store call when the first tier has no stated capacity and no session is named", async () => {
    const { deps, redis } = setup({ capacity: { large: 5 } });
    const result = await decide(request(), deps);
    expect(result).toMatchObject({ ok: true, ctx: { decision: { tier: "economy" } } });
    expect(redis.places).toHaveLength(0);
    expect(result.ok && result.ctx.tierSlot).toBeUndefined();
  });

  it("places the request once, with its lane's limits, and records the tier it holds", async () => {
    const { deps, redis } = setup();
    expect(await decide(request(), deps)).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "economy", reason: "POLICY_CHEAPEST" }, tierSlot: "economy" },
    });
    expect(redis.places).toHaveLength(1);
    const call = redis.places[0] ?? [];
    expect(call.slice(0, 5)).toEqual([
      "4",
      ...["economy", "small", "large", "frontier"].map((t) => `site:site-test:tier:${t}:inflight`),
    ]);
    expect(call).toContain(SLOT);
    // Four values per tier from the 11th argument: Standard's 8 of 10, Flex's 7; large is unbounded.
    expect(call.slice(11, 13)).toEqual(["8", "7"]);
    expect(call.slice(19, 21)).toEqual(["-1", "-1"]);
  });

  it("a full tier is refused LOAD_SHED, with Retry-After from 3 to 8 s", async () => {
    for (const [random, retryAfterS] of [
      [0, 3],
      [0.999, 8],
    ] as const) {
      const { deps, redis } = setup({ random });
      redis.placeReply = [3, 1, 0, 0, 0, 1, 0];
      expect(await decide(request({ lane: "reserved" }), deps)).toMatchObject({
        ok: false,
        reason: "LOAD_SHED",
        retryAfterS,
        ctx: { whenFull: "refused", cheaperHadRoom: true },
      });
    }
  });

  it("a request moved by when_full holds the tier it moved to, which leads the surviving list", async () => {
    const tenant = { when_full: "cheaper", prefer: "capable" };
    const { deps, redis } = setup({ tenant, capacity: { frontier: 5, small: 10 } });
    redis.placeReply = [1, 3, 0, 0, 1, 0, 0]; // frontier, large, small, economy: the third
    expect(await decide(request(), deps)).toMatchObject({
      ok: true,
      ctx: {
        decision: { tier: "small", reason: "POLICY_CAPABLE" },
        allowedTiers: ["small", "frontier", "large", "economy"],
        whenFull: "moved",
        tierSlot: "small",
      },
    });
  });

  it("only surviving tiers are offered to the store", async () => {
    const { deps, redis } = setup({
      tenant: { min_tier: "small" },
      statuses: { large: "open" },
    });
    await decide(request(), deps);
    expect(redis.places[0]?.slice(0, 3)).toEqual([
      "2",
      "site:site-test:tier:small:inflight",
      "site:site-test:tier:frontier:inflight",
    ]);
  });
});

describe("decide: the store is unavailable (plan D4)", () => {
  const run = async (lane: Lane, how: "gate" | "script", capacity?: Record<string, number>) => {
    const s = setup(capacity === undefined ? {} : { capacity });
    s.redis.placeReply = DOWN;
    const ctx = request({ lane, sessionHeader: "session-1" });
    if (how === "gate") delete ctx.slot; // the gate could not reach the store either
    return { ...s, result: await decide(ctx, s.deps) };
  };

  it.each(["gate", "script"] as const)(
    "serves Reserved, Priority and Standard without a slot or a pin (%s)",
    async (how) => {
      for (const lane of ["reserved", "priority", "standard"] as const) {
        const { result, events, redis } = await run(lane, how);
        expect(result).toMatchObject({
          ok: true,
          ctx: { decision: { tier: "economy" }, pin: "error" },
        });
        expect(result.ok && result.ctx.tierSlot).toBeUndefined();
        expect(events()).toMatchObject([{ event: "capacity_skipped", tier: "economy", lane }]);
        expect(redis.places).toHaveLength(how === "gate" ? 0 : 1);
      }
    },
  );

  it("refuses Flex and Batch on a tier with a stated capacity, and serves them on one without", async () => {
    for (const lane of ["flex", "batch"] as const) {
      expect((await run(lane, "script")).result).toMatchObject({ ok: false, reason: "LOAD_SHED" });
      expect((await run(lane, "script", { small: 5 })).result).toMatchObject({ ok: true });
    }
  });
});

describe("decide: session pins (plan D6)", () => {
  it("a used pin routes to its tier for SESSION_PIN; the store gets a hash, never the value", async () => {
    const { deps, redis, lines } = setup({ capacity: {} });
    redis.placeReply = [1, 2, 1, 2, 0, 0, 0];
    const result = await decide(request({ sessionHeader: "SECRET-session" }), deps);
    expect(result).toMatchObject({
      ok: true,
      ctx: {
        decision: { tier: "small", reason: "SESSION_PIN" },
        allowedTiers: ["small", "economy", "large", "frontier"],
        pin: "used",
      },
    });
    expect(result.ok && result.ctx.tierSlot).toBeUndefined(); // small states no capacity here
    expect(redis.places[0]?.[5]).toMatch(/^pin:[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify([redis.places, lines])).not.toContain("SECRET");
  });

  it("names the removed tiers with why, and logs a broken pin", async () => {
    const { deps, redis, events } = setup({
      tenant: { min_tier: "small" },
      statuses: { large: "open" },
    });
    // Candidates small and frontier; then the removed: economy (below_min) and large (unhealthy).
    redis.placeReply = [1, 1, 4, 3, 0, 0, 0];
    const result = await decide(request({ sessionHeader: "session-1" }), deps);
    const named = redis.places[0]?.slice(-4) ?? [];
    expect(named.slice(0, 2)).toEqual(["small", "frontier"]);
    expect([...named.slice(2)].sort()).toEqual(["economy", "large"]);
    const why = named[2] === "economy" ? "below_min" : "unhealthy";
    expect(result).toMatchObject({ ok: true, ctx: { pin: "broken", pinBroken: why } });
    expect(events()).toMatchObject([{ event: "pin_broken", pinBroken: why, tier: "small" }]);
  });

  it("a complex request marks the less capable tiers as giving way to the first", async () => {
    const flags = async (band: "low" | "high") => {
      const { deps, redis } = setup();
      const complexity = { band, near: false };
      await decide(request({ sessionHeader: "session-1", complexity }), deps);
      return [0, 1, 2, 3].map((i) => redis.places[0]?.[12 + 4 * i + 3]);
    };
    expect(await flags("low")).toEqual(["0", "0", "0", "0"]);
    expect(await flags("high")).toEqual(["0", "1", "1", "1"]);
  });

  it("an unusable session value is ignored and logged without the value", async () => {
    for (const sessionHeader of ["SECRET value", "", "x".repeat(65), "a, b"]) {
      const { deps, redis, events, lines } = setup({ capacity: {} });
      const result = await decide(request({ sessionHeader }), deps);
      expect(result).toMatchObject({ ok: true, ctx: { pin: "ignored" } });
      expect(redis.places).toHaveLength(0);
      expect(events()).toMatchObject([{ event: "session_ignored" }]);
      expect(lines.join()).not.toContain("SECRET");
    }
  });
});

// economy ranks first and is down, so every other tier costs more than it.
describe("decide: a pinned tier while the first-ranked one is down (ADR 0025)", () => {
  const DOWN_FIRST = { economy: "open" } as const;
  const named = { sessionHeader: "session-1" };

  it("offers the healthy costlier tiers for the session's pin only, and keeps the pin", async () => {
    const { deps, redis } = setup({ statuses: { ...DOWN_FIRST, frontier: "open" } });
    redis.placeReply = [1, 2, 1, 2, 0, 0, 0]; // small, large: placed on the second, by its pin
    const result = await decide(request(named), deps);
    expect(result).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "large", reason: "SESSION_PIN" }, pin: "used" },
    });
    // A budget downgrade may not use the others.
    expect(result.ok && result.ctx.allowedTiers).toEqual(["large"]);
    expect(result.ok && result.ctx.tierOutcomes).toEqual({
      economy: "unhealthy",
      small: "unhealthy",
      large: "chosen",
      frontier: "unhealthy",
    });
    expect(redis.places[0]?.[0]).toBe("3"); // two tiers and the pin
    expect([0, 1].map((i) => redis.places[0]?.[10 + 4 * i + 3])).toEqual(["2", "2"]);
  });

  it("refuses NO_HEALTHY_TIER without a pin on one of them", async () => {
    const { deps, redis, events } = setup({ statuses: DOWN_FIRST });
    redis.placeReply = [4, 0, 4, 4, 0, 0, 0]; // no tier: the pin held economy, the fourth name
    expect(await decide(request(named), deps)).toMatchObject({
      ok: false,
      reason: "NO_HEALTHY_TIER",
      retryAfterS: 5,
      ctx: { pin: "broken", pinBroken: "unhealthy" },
    });
    expect(events()).toEqual([]); // the pin was not moved, so no pin_broken line
  });

  it("refuses NO_HEALTHY_TIER when the store cannot read the pin", async () => {
    const { deps, redis } = setup({ statuses: DOWN_FIRST });
    redis.placeReply = DOWN;
    expect(await decide(request(named), deps)).toMatchObject({
      ok: false,
      reason: "NO_HEALTHY_TIER",
      ctx: { pin: "error" },
    });
  });

  it("asks the store nothing when no session is named", async () => {
    const { deps, redis } = setup({ statuses: DOWN_FIRST });
    expect(await decide(request(), deps)).toMatchObject({ ok: false, reason: "NO_HEALTHY_TIER" });
    expect(redis.places).toHaveLength(0);
  });

  it("a complex request still moves its pin to a more capable tier that is not costlier", async () => {
    const { deps, redis } = setup({ statuses: { frontier: "open" } });
    const complexity = { band: "high", near: false } as const;
    await decide(request({ ...named, complexity }), deps);
    expect(redis.places[0]?.slice(1, 4)).toEqual(
      ["large", "small", "economy"].map((t) => `site:site-test:tier:${t}:inflight`),
    );
    expect([0, 1, 2].map((i) => redis.places[0]?.[11 + 4 * i + 3])).toEqual(["0", "1", "1"]);
  });
});

describe("decide: half-open tiers with a store call", () => {
  it("claims the probe only for the tier the store chose", async () => {
    const { deps, redis, claims } = setup({
      statuses: { economy: "half_open", small: "half_open" },
    });
    redis.placeReply = [1, 2, 1, 2, 0, 0, 0];
    expect(await decide(request({ sessionHeader: "session-1" }), deps)).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "small" }, probe: true },
    });
    expect(claims).toEqual(["small"]);
  });

  it("a claim lost after the call is refused, not placed twice, and the slot is still released", async () => {
    const { deps, redis } = setup({ statuses: { economy: "half_open" }, taken: ["economy"] });
    expect(await decide(request(), deps)).toMatchObject({
      ok: false,
      reason: "NO_HEALTHY_TIER",
      ctx: { tierSlot: "economy" },
    });
    expect(redis.places).toHaveLength(1);
  });
});

describe("budget: a downgrade moves the slot", () => {
  const decided = (overrides: Partial<RequestContext> = {}): RequestContext =>
    request({
      body: { ...CONTEXT.body, max_completion_tokens: 1024 },
      allowedTiers: ["large", "small"],
      decision: { tier: "large", reason: "POLICY_CAPABLE" },
      tierSlot: "large",
      ...overrides,
    });
  const exhausted = {
    outcome: "exhausted" as const,
    month: "2026-12",
    policy: "downgrade" as const,
    availableMicro: 1_000,
  };
  const run = async (options: Options, ctx = decided(), prepare?: (r: FakeRedis) => void) => {
    const s = setup(options);
    s.ledger.reserveReplies = [exhausted];
    prepare?.(s.redis);
    return { ...s, result: await budget(ctx, s.deps) };
  };
  const both = { capacity: { large: 5, small: 10 } };

  it("in one call, under the lane's limit there", async () => {
    const { result, redis } = await run(both);
    expect(result).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "small", reason: "BUDGET_DOWNGRADED" }, tierSlot: "small" },
    });
    expect(redis.moves).toEqual([
      [
        "2",
        "site:site-test:tier:small:inflight",
        "site:site-test:tier:large:inflight",
        SLOT,
        "8",
        "1000",
      ],
    ]);
  });

  it("no room there: LOAD_SHED before a second reservation, and the old slot is kept to release", async () => {
    const { result, ledger } = await run(both, decided(), (redis) => {
      redis.moveReply = [3];
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "LOAD_SHED",
      retryAfterS: 3,
      ctx: { tierSlot: "large" },
    });
    expect(ledger.reserves).toHaveLength(1);
  });

  it("to a tier with no stated capacity, no slot is held afterwards", async () => {
    const { result } = await run({ capacity: { large: 5 } });
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.ctx.tierSlot).toBeUndefined();
  });

  it("makes no call when neither tier states a capacity", async () => {
    const ctx = decided();
    delete ctx.tierSlot;
    expect((await run({ capacity: {} }, ctx)).redis.moves).toHaveLength(0);
  });

  it("with the store down: serves Standard, refuses Flex on a tier with a stated capacity", async () => {
    const down = (redis: FakeRedis) => {
      redis.moveReply = DOWN;
    };
    const standard = await run(both, decided(), down);
    expect(standard.result).toMatchObject({ ok: true, ctx: { tierSlot: "large" } });
    expect(standard.events()).toContainEqual(
      expect.objectContaining({ event: "capacity_skipped", tier: "small" }),
    );
    expect((await run(both, decided({ lane: "flex" }), down)).result).toMatchObject({
      ok: false,
      reason: "LOAD_SHED",
    });
  });

  it("a probe belongs to the tier it was claimed for: the new tier gets its own, or is skipped", async () => {
    const closed = await run(both, decided({ probe: true }));
    expect(closed.result.ok && closed.result.ctx.probe).toBeUndefined();

    const statuses = { small: "half_open" } as const;
    const claimed = await run({ ...both, statuses });
    expect(claimed.result).toMatchObject({ ok: true, ctx: { probe: true } });
    expect(claimed.claims).toEqual(["small"]);

    const lost = await run(
      { ...both, statuses, taken: ["small"] },
      decided({ allowedTiers: ["large", "small", "economy"] }),
    );
    expect(lost.result).toMatchObject({ ok: true, ctx: { decision: { tier: "economy" } } });
  });
});
