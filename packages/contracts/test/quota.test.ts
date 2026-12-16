import { describe, expect, test } from "vitest";
import { ScopeStringSchema } from "../src/auth.ts";
import { LANES, QUOTA_FAILURES, isLane, laneScope } from "../src/quota.ts";

describe("lanes", () => {
  test("exactly the five lanes, in order of precedence", () => {
    expect(LANES).toEqual(["reserved", "priority", "standard", "flex", "batch"]);
  });

  test("each lane's scope is lane:<name>, and standard needs none", () => {
    expect(laneScope("priority")).toBe("lane:priority");
    expect(laneScope("batch")).toBe("lane:batch");
    expect(laneScope("standard")).toBeUndefined();
  });

  test("lane scopes are valid scope names in a token", () => {
    const scopes = LANES.flatMap((lane) => laneScope(lane) ?? []);
    expect(ScopeStringSchema.parse(["chat", ...scopes].join(" "))).toHaveLength(5);
  });

  test("isLane matches the exact lowercase name only", () => {
    expect(isLane("flex")).toBe(true);
    expect(isLane("Flex")).toBe(false);
    expect(isLane(" flex")).toBe(false);
    expect(isLane("constructor")).toBe(false);
    expect(isLane(undefined)).toBe(false);
  });

  test("quota failure classes are fixed", () => {
    expect(QUOTA_FAILURES).toEqual(["connect", "slow", "auth", "readonly", "script", "other"]);
  });
});
