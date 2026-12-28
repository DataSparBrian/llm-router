import { describe, expect, it } from "vitest";
import { rankTiers, type RankedTier } from "../src/policy.ts";

const tier = (name: string, costMicro: number, capability: number): RankedTier => ({
  tier: name,
  costMicro,
  capability,
});
const TIERS = [tier("a", 0, 1), tier("b", 500, 2), tier("c", 500, 4), tier("d", 9_000, 3)];
const names = (tiers: readonly RankedTier[]) => tiers.map((t) => t.tier);

describe("rankTiers (ADR 0024, decision 2)", () => {
  it("cheapest first, a price tie to the more capable", () => {
    const ranked = rankTiers(TIERS, "low", undefined);
    expect(names(ranked.tiers)).toEqual(["a", "c", "b", "d"]);
    expect(ranked.reasonFor("a")).toBe("POLICY_CHEAPEST");
  });

  it("most capable first, whatever the price", () => {
    const ranked = rankTiers(TIERS, "high", undefined);
    expect(names(ranked.tiers)).toEqual(["c", "d", "b", "a"]);
    expect(ranked.reasonFor("c")).toBe("POLICY_CAPABLE");
  });

  it("a tenant's list first, in its order; the rest follow by the complexity rule", () => {
    const low = rankTiers(TIERS, "low", ["d", "absent", "b"]);
    expect(names(low.tiers)).toEqual(["d", "b", "a", "c"]);
    expect(names(rankTiers(TIERS, "high", ["d", "b"]).tiers)).toEqual(["d", "b", "c", "a"]);
    expect(low.reasonFor("b")).toBe("POLICY_TENANT_ORDER");
    expect(low.reasonFor("a")).toBe("POLICY_CHEAPEST"); // not in the list
  });

  it("does not change its input", () => {
    const before = names(TIERS);
    rankTiers(TIERS, "high", ["d"]);
    expect(names(TIERS)).toEqual(before);
  });
});
