import { describe, expect, it } from "vitest";
import { runPipeline } from "../src/pipeline.ts";
import { STAGES } from "../src/stages/index.ts";
import { decide } from "../src/stages/decide.ts";
import type { Health, TierStatus } from "../src/health.ts";
import { CONTEXT, DEPS, routerConfig, unvalidatedRouterConfig } from "./helpers.ts";

describe("STAGES with config/example.yaml", () => {
  it("classifies as restricted and picks small, the first in the tenant's order", async () => {
    const result = await runPipeline(STAGES, CONTEXT, DEPS);
    expect(result).toMatchObject({
      ok: true,
      ctx: {
        ...CONTEXT,
        lane: "standard",
        dataClasses: ["restricted"],
        dataClassSource: "baseline",
        allowedTiers: ["small", "economy"],
        decision: { tier: "small", reason: "POLICY_TENANT_ORDER" },
      },
    });
  });

  it("fails NO_ALLOWED_TIER when the fallback class allows no tier", async () => {
    const config = unvalidatedRouterConfig({
      data_classes: { public: ["small", "large"], internal: [], restricted: [] },
      fallback_data_class: "restricted",
    });
    // The context comes back with the gate's slot, so the caller can release it.
    expect(await runPipeline(STAGES, CONTEXT, { ...DEPS, config })).toMatchObject({
      ok: false,
      reason: "NO_ALLOWED_TIER",
      ctx: { slot: expect.any(String) as unknown },
    });
  });
});

describe("decide", () => {
  it("fails closed for missing, empty, unknown or inherited data classes", async () => {
    for (const dataClasses of [
      undefined,
      [],
      ["secret"],
      ["public", "constructor"],
      ["__proto__"],
    ]) {
      const ctx = dataClasses === undefined ? CONTEXT : { ...CONTEXT, dataClasses };
      expect(await decide(ctx, DEPS)).toMatchObject({ ok: false, reason: "NO_ALLOWED_TIER" });
    }
  });

  it("picks the first tier in the tenant's order", async () => {
    const result = await decide({ ...CONTEXT, dataClasses: ["public"] }, DEPS);
    expect(result.ok && result.ctx.decision).toEqual({
      tier: "small",
      reason: "POLICY_TENANT_ORDER",
    });
  });
});

// A Health whose tiers are as given (default closed); claims succeed unless listed in taken.
function healthOf(statuses: Record<string, TierStatus>, taken: string[] = []) {
  const claims: string[] = [];
  const health: Health = {
    status: (tier) => statuses[tier] ?? "closed",
    claimProbe: (tier) => {
      if (taken.includes(tier)) return false;
      claims.push(tier);
      return true;
    },
    success: () => undefined,
    failure: () => undefined,
    gatewaySuccess: () => undefined,
    gatewayFailure: () => undefined,
    storeFailed: () => false,
  };
  return { health, claims };
}

describe("decide: tier health (M6 plan D2; ADR 0023)", () => {
  const run = (dataClasses: string[], statuses: Record<string, TierStatus>, taken?: string[]) => {
    const { health, claims } = healthOf(statuses, taken);
    return { result: decide({ ...CONTEXT, dataClasses }, { ...DEPS, health }), claims };
  };

  it("an open tier is removed, and is never left in the list a downgrade may use", async () => {
    const { result } = run(["public"], { large: "open" });
    expect(await result).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "small" }, allowedTiers: ["small", "economy", "frontier"] },
    });
  });

  it("a down first choice is replaced only by a healthy tier no costlier for the request", async () => {
    // public: small, large, frontier, economy. small is down; large and frontier cost more.
    expect(await run(["public"], { small: "open" }).result).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "economy" }, allowedTiers: ["economy"] },
    });
  });

  it("nothing healthy, or only costlier tiers healthy: 503 NO_HEALTHY_TIER, Retry-After 5", async () => {
    for (const [classes, statuses] of [
      [["restricted"], { small: "open", economy: "open" }],
      [["internal"], { small: "open", economy: "open" }], // large is up but costlier
    ] as const) {
      expect(await run([...classes], statuses).result).toMatchObject({
        ok: false,
        reason: "NO_HEALTHY_TIER",
        retryAfterS: 5,
      });
    }
  });

  it("a half-open tier that is chosen is the probe; one whose claim was just taken is skipped", async () => {
    const probe = run(["public"], { small: "half_open" });
    expect(await probe.result).toMatchObject({
      ok: true,
      ctx: { decision: { tier: "small" }, probe: true },
    });
    expect(probe.claims).toEqual(["small"]);

    const taken = run(["public"], { small: "half_open" }, ["small"]);
    expect(await taken.result).toMatchObject({ ok: true, ctx: { decision: { tier: "economy" } } });
  });

  it("a half-open tier ranked below the chosen one stays half open: no claim", async () => {
    const { result, claims } = run(["public"], { economy: "half_open" });
    expect(await result).toMatchObject({ ok: true, ctx: { decision: { tier: "small" } } });
    expect(claims).toEqual([]);
    const ctx = (await result).ok ? (await result).ctx : undefined;
    expect(ctx?.probe).toBeUndefined();
  });
});

// D5, D8: the funnel's floor and ranking, before health. CONTEXT's tenant is "anonymous".
describe("decide: policy and floor (M6 plan D5, D8; ADR 0024)", () => {
  type Tenant = { prefer?: "cheapest" | "capable" | string[]; min_tier?: string };
  type Band = "low" | "high";
  const run = (
    tenant: Tenant,
    band: Band,
    statuses: Record<string, TierStatus> = {},
    dataClasses = ["public"],
  ) => {
    // prefer: undefined removes the test tenant's default order.
    const config = routerConfig({ tenants: { anonymous: { prefer: undefined, ...tenant } } });
    const ctx = { ...CONTEXT, dataClasses, complexity: { band, near: false } };
    return decide(ctx, { ...DEPS, config, health: healthOf(statuses).health });
  };
  const routed = (tier: string, reason: string, allowedTiers: string[]) => ({
    ok: true,
    ctx: { decision: { tier, reason }, allowedTiers },
  });

  it("low complexity ranks cheapest first, high most capable first", async () => {
    const cheapest = ["economy", "small", "large", "frontier"];
    expect(await run({}, "low")).toMatchObject(routed("economy", "POLICY_CHEAPEST", cheapest));
    expect(await run({}, "high")).toMatchObject(
      routed("frontier", "POLICY_CAPABLE", [...cheapest].reverse()),
    );
  });

  it("prefer replaces the complexity rule", async () => {
    expect(await run({ prefer: "cheapest" }, "high")).toMatchObject({
      ctx: { decision: { tier: "economy", reason: "POLICY_CHEAPEST" } },
    });
    expect(await run({ prefer: "capable" }, "low")).toMatchObject({
      ctx: { decision: { tier: "frontier", reason: "POLICY_CAPABLE" } },
    });
    expect(await run({ prefer: ["large"] }, "low")).toMatchObject(
      routed("large", "POLICY_TENANT_ORDER", ["large", "economy", "small", "frontier"]),
    );
  });

  it("the floor removes less capable tiers, free ones included, from every later step", async () => {
    expect(await run({ min_tier: "small" }, "low")).toMatchObject(
      routed("small", "POLICY_CHEAPEST", ["small", "large", "frontier"]),
    );
    // The floor wins over the tenant's own order.
    expect(await run({ min_tier: "small", prefer: ["economy", "small"] }, "low")).toMatchObject({
      ctx: { decision: { tier: "small", reason: "POLICY_TENANT_ORDER" } },
    });
  });

  it("the floor comes before health: only tiers below it healthy is NO_HEALTHY_TIER", async () => {
    const down = { small: "open", large: "open", frontier: "open" } as const;
    expect(await run({ min_tier: "small" }, "low", down)).toMatchObject({
      ok: false,
      reason: "NO_HEALTHY_TIER",
    });
  });

  it("503 NO_TIER_AT_MIN when the classes allow tiers but none at the floor", async () => {
    // Config validation makes this unreachable for one class; two classes can still leave it.
    const config = {
      ...routerConfig({ tenants: { anonymous: { min_tier: "small" } } }),
      data_classes: { restricted: ["economy"] },
    };
    expect(
      await decide({ ...CONTEXT, dataClasses: ["restricted"] }, { ...DEPS, config }),
    ).toMatchObject({
      ok: false,
      reason: "NO_TIER_AT_MIN",
    });
  });

  it("high complexity with the most capable tier down moves to the next, which costs less", async () => {
    expect(await run({}, "high", { frontier: "open" })).toMatchObject(
      routed("large", "POLICY_CAPABLE", ["large", "small", "economy"]),
    );
  });

  it("a tenant's list is consent to its own order, costlier tiers included; others are not", async () => {
    const prefer = ["small", "large"];
    expect(await run({ prefer }, "low", { small: "open" })).toMatchObject(
      routed("large", "POLICY_TENANT_ORDER", ["large", "economy"]),
    );
    // Both listed tiers down: economy costs no more than small; frontier does, and is not listed.
    expect(await run({ prefer }, "low", { small: "open", large: "open" })).toMatchObject(
      routed("economy", "POLICY_CHEAPEST", ["economy"]),
    );
  });
});
