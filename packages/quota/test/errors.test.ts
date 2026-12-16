import { describe, expect, test } from "vitest";
import { classifyQuotaError, countsTowardBreaker } from "../src/errors.ts";

// How Spin reports a Redis error: an Error with { tag, val } in payload.
const spin = (val: string, tag = "other") =>
  Object.assign(new Error("Error"), { payload: { tag, val } });

describe("classifyQuotaError", () => {
  test.each([
    // Strings seen from Envoy v1.40.2 and Redis 8.12.2 in the local stack, as redis-cli shows
    // them and as Spin 4.3.1 passes them to the guest.
    ["upstream failure", "slow"],
    ["upstream: failure", "slow"],
    ["no upstream host", "connect"],
    ["no: upstream host", "connect"],
    ["AUTH failed: ERR invalid password", "auth"],
    ["NOAUTH Authentication required.", "auth"],
    ["WRONGPASS invalid username-password pair or user is disabled.", "auth"],
    [
      "ERR ACL failure in script: User router has no permissions to run the 'get' command script: d3c2, on @user_script:1.",
      "auth",
    ],
    ["READONLY You can't write against a read only replica.", "readonly"],
    ["ERR Unknown Redis command called from script script: 1996, on @user_script:1.", "script"],
    ["ERR Wrong number of args calling Redis command from script script: 4034", "script"],
    ["wrong number of arguments for 'EVAL' command", "script"],
    ["Connection refused (os error 111)", "connect"],
    ["something nobody has seen", "other"],
  ] as const)("%j is %s", (text, failure) => {
    expect(classifyQuotaError(spin(text), "call")).toBe(failure);
  });

  test("payload tags: an invalid address is a defect; too many connections is an outage", () => {
    expect(classifyQuotaError(spin("", "invalid-address"), "open")).toBe("other");
    expect(classifyQuotaError(spin("", "too-many-connections"), "open")).toBe("connect");
  });

  test("an unexplained failure to open is connect; during a call it is other", () => {
    expect(classifyQuotaError(new Error("boom"), "open")).toBe("connect");
    expect(classifyQuotaError(new Error("boom"), "call")).toBe("other");
    expect(classifyQuotaError("not even an error", "call")).toBe("other");
    expect(classifyQuotaError(null, "open")).toBe("connect");
  });

  test("only outages count toward the breaker; defects never do", () => {
    expect(countsTowardBreaker("connect")).toBe(true);
    expect(countsTowardBreaker("slow")).toBe(true);
    for (const defect of ["auth", "readonly", "script", "other"] as const) {
      expect(countsTowardBreaker(defect), defect).toBe(false);
    }
  });
});
