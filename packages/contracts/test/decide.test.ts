// decide's contracts (M6 plan D3, D4, D6): session values, per-tier capacity and lane limits.
import { describe, expect, test } from "vitest";
import {
  DEFAULT_LANE_SHARES,
  isSessionValue,
  laneLimit,
  laneSharesProblem,
  parseTierCapacity,
} from "../src/decide.ts";

describe("session values (D6)", () => {
  test("1 to 64 characters of letters, digits, dot, underscore and dash", () => {
    for (const ok of ["a", "chat-42", "A.b_c-d", "x".repeat(64)]) {
      expect(isSessionValue(ok), ok).toBe(true);
    }
    for (const bad of ["", "x".repeat(65), "has space", "new\nline", "émoji", "a/b", 42, null]) {
      expect(isSessionValue(bad), String(bad)).toBe(false);
    }
  });
});

describe("tier capacity (D4)", () => {
  const tiers = ["small", "large", "economy"];

  test("tier:count pairs; a tier not listed is unbounded; empty means none listed", () => {
    expect(parseTierCapacity("small:40,large:20", tiers)).toEqual({
      ok: true,
      capacity: { small: 40, large: 20 },
    });
    expect(parseTierCapacity("", tiers)).toEqual({ ok: true, capacity: {} });
    expect(parseTierCapacity(" small : 5 ", tiers)).toEqual({ ok: true, capacity: { small: 5 } });
  });

  test("an unknown tier, a repeat, or a count that is not a positive integer is refused", () => {
    for (const bad of [
      "medium:4",
      "small:4,small:5",
      "small:0",
      "small:-1",
      "small:1.5",
      "small:",
      "small",
      "small:4,",
      "small:100001",
      "__proto__:4",
    ]) {
      expect(parseTierCapacity(bad, tiers).ok, bad).toBe(false);
    }
  });
});

describe("lane limits on a tier (D3)", () => {
  test("defaults: Flex and Batch stop at 70%, Standard at 80%, Priority at 90%, Reserved at 100%", () => {
    expect(DEFAULT_LANE_SHARES).toEqual({ reserved: 0.1, held: 0.2, flex: 0.7 });
    const at = (lane: Parameters<typeof laneLimit>[1]) => laneLimit(20, lane, DEFAULT_LANE_SHARES);
    expect([at("flex"), at("batch"), at("standard"), at("priority"), at("reserved")]).toEqual([
      14, 14, 16, 18, 20,
    ]);
  });

  test("rounded down, but at least 1 when the capacity is at least 1", () => {
    expect(laneLimit(3, "standard", DEFAULT_LANE_SHARES)).toBe(2); // 2.4
    expect(laneLimit(1, "flex", DEFAULT_LANE_SHARES)).toBe(1); // 0.7
    expect(laneLimit(1, "reserved", DEFAULT_LANE_SHARES)).toBe(1);
  });

  test("shares are checked: reserved within held, held at most 0.5, flex at most 1 - held", () => {
    expect(laneSharesProblem(DEFAULT_LANE_SHARES)).toBeUndefined();
    expect(laneSharesProblem({ reserved: 0, held: 0, flex: 1 })).toBeUndefined();
    expect(laneSharesProblem({ reserved: 0.3, held: 0.2, flex: 0.7 })).toBeDefined();
    expect(laneSharesProblem({ reserved: 0.1, held: 0.6, flex: 0.4 })).toBeDefined();
    expect(laneSharesProblem({ reserved: 0.1, held: 0.2, flex: 0.9 })).toBeDefined();
    expect(laneSharesProblem({ reserved: -0.1, held: 0.2, flex: 0.7 })).toBeDefined();
    expect(laneSharesProblem({ reserved: Number.NaN, held: 0.2, flex: 0.7 })).toBeDefined();
  });
});
