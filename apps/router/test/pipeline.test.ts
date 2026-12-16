import { describe, expect, it, vi } from "vitest";
import { runPipeline, type RequestContext, type Stage } from "../src/pipeline.ts";
import { CONTEXT, DEPS } from "./helpers.ts";

const tag =
  (label: string): Stage =>
  (ctx) =>
    Promise.resolve({ ok: true, ctx: { ...ctx, tenantId: `${ctx.tenantId}>${label}` } });

describe("runPipeline", () => {
  it("runs every stage in order, passing each one the previous context", async () => {
    const result = await runPipeline([tag("a"), tag("b"), tag("c")], CONTEXT, DEPS);
    expect(result).toEqual({ ok: true, ctx: { ...CONTEXT, tenantId: "anonymous>a>b>c" } });
  });

  it("stops at the first failure and does not call later stages", async () => {
    const later = vi.fn(tag("later"));
    const fail: Stage = () => Promise.resolve({ ok: false, reason: "NO_ALLOWED_TIER" });
    const result = await runPipeline([tag("a"), fail, later], CONTEXT, DEPS);
    // A failure carries the context the stages before it produced.
    expect(result).toEqual({
      ok: false,
      reason: "NO_ALLOWED_TIER",
      ctx: { ...CONTEXT, tenantId: "anonymous>a" },
    });
    expect(later).not.toHaveBeenCalled();
  });

  it("returns the input unchanged when there are no stages, and never mutates it", async () => {
    const input: RequestContext = structuredClone(CONTEXT);
    expect(await runPipeline([], input, DEPS)).toEqual({ ok: true, ctx: CONTEXT });
    await runPipeline([tag("a")], input, DEPS);
    expect(input).toEqual(CONTEXT);
  });

  it("passes a stage's exception to the caller", async () => {
    const boom: Stage = () => Promise.reject(new Error("boom"));
    await expect(runPipeline([boom], CONTEXT, DEPS)).rejects.toThrow("boom");
  });
});
