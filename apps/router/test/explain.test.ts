// Every configured tier's outcome in one decision (M6 plan D7).
import { describe, expect, it } from "vitest";
import type { RouterConfig, TierOutcome } from "@llm-router/contracts";
import type { Health, TierStatus } from "../src/health.ts";
import type { RequestContext } from "../src/pipeline.ts";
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

type Tenant = RouterConfig["tenants"][string];
const TENANT: Tenant = {
  safety_action: "off",
  detectors: [],
  when_full: "refuse",
  unsupported_fields: "drop",
};

type Options = {
  tenant?: Partial<Tenant>;
  statuses?: Record<string, TierStatus>;
  taken?: boolean; // another request claims every probe first
  capacity?: Record<string, number>;
  place?: number[] | Error;
  move?: number[];
  ctx?: Partial<RequestContext>;
};

function deps(options: Options) {
  const redis = new FakeRedis();
  if (options.place !== undefined) redis.placeReply = options.place;
  if (options.move !== undefined) redis.moveReply = options.move;
  const ledger = new FakeLedger();
  const health: Health = {
    ...DEPS.health,
    status: (tier) => options.statuses?.[tier] ?? "closed",
    claimProbe: () => options.taken !== true,
  };
  return {
    ledger,
    deps: {
      ...DEPS,
      // The tenant is set after validation, which refuses a floor the fallback class cannot meet.
      config: { ...routerConfig(), tenants: { anonymous: { ...TENANT, ...options.tenant } } },
      health,
      ledger: ledgerDeps(ledger),
      quota: { ...quotaDeps(redis), tierCapacity: options.capacity ?? {} },
    },
  };
}

// Ranked cheapest first: economy (free), small, large, frontier.
async function outcomes(options: Options): Promise<Record<string, TierOutcome> | undefined> {
  const ctx = { ...CONTEXT, dataClasses: ["public"], slot: "slot-1", ...options.ctx };
  const result = await decide(ctx, deps(options).deps);
  return result.ctx?.tierOutcomes;
}

describe("decide's outcomes", () => {
  it("one chosen, the rest of the ranking ranked_lower", async () => {
    expect(await outcomes({})).toEqual({
      economy: "chosen",
      small: "ranked_lower",
      large: "ranked_lower",
      frontier: "ranked_lower",
    });
  });

  it("names the step that removed a tier: class, floor, health", async () => {
    expect(await outcomes({ ctx: { dataClasses: ["restricted"] } })).toMatchObject({
      large: "class",
      frontier: "class",
    });
    expect(await outcomes({ tenant: { min_tier: "large" } })).toEqual({
      economy: "below_min",
      small: "below_min",
      large: "chosen",
      frontier: "ranked_lower",
    });
    const tenant = { prefer: ["large", "small"] };
    expect(await outcomes({ tenant, statuses: { large: "open" } })).toEqual({
      large: "unhealthy",
      small: "chosen",
      economy: "ranked_lower",
      frontier: "unhealthy", // costlier than the down first choice
    });
  });

  it("explains refusals: no healthy tier, and no tier at the floor", async () => {
    const down = { economy: "open", small: "open", large: "open", frontier: "open" } as const;
    expect(new Set(Object.values((await outcomes({ statuses: down })) ?? {}))).toEqual(
      new Set(["unhealthy"]),
    );
    const floor = { tenant: { min_tier: "frontier" }, ctx: { dataClasses: ["restricted"] } };
    expect(await outcomes(floor)).toMatchObject({ frontier: "class", small: "below_min" });
  });

  it("a tier placed on whose probe another request took is unhealthy", async () => {
    const lost = { statuses: { economy: "half_open" }, taken: true, capacity: { economy: 5 } };
    expect(await outcomes(lost as Options)).toMatchObject({
      economy: "unhealthy",
      small: "ranked_lower",
    });
  });

  it("a full tier is full, whether the request is refused or moved", async () => {
    const capacity = { economy: 5 };
    expect(await outcomes({ capacity, place: [3, 1, 0, 0, 0, 0, 1] })).toMatchObject({
      economy: "full",
      small: "ranked_lower",
    });
    const tenant = { prefer: "capable", when_full: "cheaper" } as const;
    const moved: Options = { tenant, capacity: { frontier: 5 }, place: [1, 3, 0, 0, 1, 0, 3] };
    expect(await outcomes(moved)).toEqual({
      frontier: "full",
      large: "full",
      small: "chosen",
      economy: "ranked_lower",
    });
  });

  it("with the store down, a lane refused uncounted marks the tier full", async () => {
    const options = { capacity: { economy: 5 }, place: new Error("down") };
    expect(await outcomes({ ...options, ctx: { lane: "flex" } })).toMatchObject({
      economy: "full",
    });
    expect(await outcomes(options)).toMatchObject({ economy: "chosen" });
  });
});

describe("budget's outcomes", () => {
  const decided: RequestContext = {
    ...CONTEXT,
    dataClasses: ["public"],
    slot: "slot-1",
    allowedTiers: ["frontier", "large", "small", "economy"],
    decision: { tier: "frontier", reason: "POLICY_CAPABLE" },
    tierOutcomes: {
      frontier: "chosen",
      large: "ranked_lower",
      small: "ranked_lower",
      economy: "ranked_lower",
    },
  };
  const exhausted = (policy: "downgrade" | "stop", availableMicro: number) =>
    ({ outcome: "exhausted", policy, availableMicro }) as const;

  it("a downgrade shows both ends, served or refused on the new tier", async () => {
    for (const second of [
      { outcome: "reserved", month: "2026-12" } as const,
      exhausted("downgrade", 0),
    ]) {
      const s = deps({});
      s.ledger.reserveReplies = [exhausted("downgrade", 1_000), second];
      expect((await budget(decided, s.deps)).ctx?.tierOutcomes).toEqual({
        frontier: "downgraded_from",
        large: "ranked_lower",
        small: "downgraded_to",
        economy: "ranked_lower",
      });
    }
  });

  it("a downgrade refused because the new tier is full shows that", async () => {
    const s = deps({ capacity: { small: 5 }, move: [3] });
    s.ledger.reserveReplies = [exhausted("downgrade", 1_000)];
    const result = await budget(decided, s.deps);
    expect(result).toMatchObject({ ok: false, reason: "LOAD_SHED" });
    expect(result.ctx?.tierOutcomes).toMatchObject({ frontier: "downgraded_from", small: "full" });
  });

  it("a refusal without a downgrade leaves the chosen tier chosen", async () => {
    const s = deps({});
    s.ledger.reserveReplies = [exhausted("stop", 0)];
    const result = await budget(decided, s.deps);
    expect(result.ctx?.tierOutcomes).toMatchObject({ frontier: "chosen" });
  });
});
