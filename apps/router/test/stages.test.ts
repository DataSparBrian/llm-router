import { describe, expect, it } from "vitest";
import { runPipeline } from "../src/pipeline.ts";
import { STAGES } from "../src/stages/index.ts";
import { decide } from "../src/stages/decide.ts";
import type { Health, TierStatus } from "../src/health.ts";
import { CONTEXT, DEPS, unvalidatedRouterConfig } from "./helpers.ts";

describe("STAGES with config/example.yaml", () => {
  it("classifies as restricted and picks small with STUB_DEFAULT_TIER", async () => {
    const result = await runPipeline(STAGES, CONTEXT, DEPS);
    expect(result).toMatchObject({
      ok: true,
      ctx: {
        ...CONTEXT,
        lane: "standard",
        dataClasses: ["restricted"],
        dataClassSource: "baseline",
        allowedTiers: ["small", "economy"],
        decision: { tier: "small", reason: "STUB_DEFAULT_TIER" },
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
      expect(await decide(ctx, DEPS)).toEqual({ ok: false, reason: "NO_ALLOWED_TIER" });
    }
  });

  it("picks the first tier the class allows", async () => {
    const result = await decide({ ...CONTEXT, dataClasses: ["public"] }, DEPS);
    expect(result.ok && result.ctx.decision).toEqual({
      tier: "small",
      reason: "STUB_DEFAULT_TIER",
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
      ctx: { decision: { tier: "small" }, allowedTiers: ["small", "frontier", "economy"] },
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
      expect(await run([...classes], statuses).result).toEqual({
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
