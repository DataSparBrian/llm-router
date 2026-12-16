import { describe, expect, test } from "vitest";
import { resolveLane } from "../src/lane.ts";

const PRIORITY = ["chat", "lane:priority"];

describe("resolveLane", () => {
  test.each([
    // header, scopes, lane, requested
    [null, PRIORITY, "standard", null],
    ["priority", PRIORITY, "priority", "priority"],
    ["priority", ["chat"], "standard", "priority"],
    ["flex", PRIORITY, "standard", "flex"],
    ["flex", ["chat", "lane:flex"], "flex", "flex"],
    ["standard", ["chat"], "standard", "standard"],
    ["reserved", ["chat", "lane:reserved"], "reserved", "reserved"],
    ["batch", ["chat", "lane:batch"], "batch", "batch"],
    ["Priority", PRIORITY, "standard", "invalid"],
    [" priority", PRIORITY, "standard", "invalid"],
    ["priority, priority", PRIORITY, "standard", "invalid"],
    ["turbo", PRIORITY, "standard", "invalid"],
    ["", PRIORITY, "standard", "invalid"],
    ["lane:priority", PRIORITY, "standard", "invalid"],
  ] as const)("header %j with scopes %j runs in %s", (header, scopes, lane, requested) => {
    expect(resolveLane(header, scopes)).toEqual({ lane, requested });
  });
});
