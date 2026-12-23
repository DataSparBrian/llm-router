import { describe, expect, it } from "vitest";
import { runPipeline } from "../src/pipeline.ts";
import { STAGES } from "../src/stages/index.ts";
import { decide } from "../src/stages/decide.ts";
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
