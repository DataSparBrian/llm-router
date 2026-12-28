// Tier health (M6 plan D2, ADR 0023): a breaker per tier per node, in the node-local breaker
// store, with the review's concurrency cases.
import { describe, expect, test } from "vitest";
import { createHealth, upstreamCount, type Health } from "../src/health.ts";
import { MemoryStore } from "./helpers.ts";

const SETTINGS = { failureThreshold: 3, openMs: 5000, probeClaimMs: 12_000 };

function setup() {
  let time = 1_000_000;
  const store = new MemoryStore();
  const health = (): Health => createHealth(store, SETTINGS, () => time);
  return {
    store,
    health,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe("what counts against a tier (the outcome-to-count table)", () => {
  test("provider 5xx, 429, no connection and no headers in time count; a client error does not", () => {
    expect(["server", "rate", "connect", "timeout"].map(upstreamCount)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(upstreamCount("client")).toBe(false);
    expect(upstreamCount(null)).toBe(false); // a failure after the provider's headers
    expect(upstreamCount("forged")).toBe(false);
  });
});

describe("a tier's breaker", () => {
  test("three counted failures open it; an open tier is removed", () => {
    const s = setup();
    expect(s.health().status("small")).toBe("closed");
    expect(s.health().failure("small", false)).toBeUndefined();
    expect(s.health().failure("small", false)).toBeUndefined();
    expect(s.health().failure("small", false)).toBe("opened");
    expect(s.health().status("small")).toBe("open");
    expect(s.health().status("large")).toBe("closed");
  });

  test("a success before the threshold resets the count", () => {
    const s = setup();
    s.health().failure("small", false);
    s.health().failure("small", false);
    s.health().success("small", false);
    s.health().failure("small", false);
    expect(s.health().status("small")).toBe("closed");
  });

  test("after 5 s it is half open; one request claims the probe, the next is kept out", () => {
    const s = setup();
    for (let i = 0; i < 3; i += 1) s.health().failure("small", false);
    s.advance(4999);
    expect(s.health().status("small")).toBe("open");
    s.advance(1);
    expect(s.health().status("small")).toBe("half_open");
    expect(s.health().claimProbe("small")).toBe(true);
    expect(s.health().status("small")).toBe("open");
    expect(s.health().claimProbe("small")).toBe(false);
  });

  test("the probe's success closes it; its failure opens it for another 5 s", () => {
    const s = setup();
    for (let i = 0; i < 3; i += 1) s.health().failure("small", false);
    s.advance(5000);
    expect(s.health().claimProbe("small")).toBe(true);
    expect(s.health().success("small", true)).toBe("closed");
    expect(s.health().status("small")).toBe("closed");

    for (let i = 0; i < 3; i += 1) s.health().failure("small", false);
    s.advance(5000);
    expect(s.health().claimProbe("small")).toBe(true);
    expect(s.health().failure("small", true)).toBe("opened");
    s.advance(4999);
    expect(s.health().status("small")).toBe("open");
    s.advance(1);
    expect(s.health().status("small")).toBe("half_open");
  });

  test("a probe whose claim lapsed lets another request probe", () => {
    const s = setup();
    for (let i = 0; i < 3; i += 1) s.health().failure("small", false);
    s.advance(5000);
    expect(s.health().claimProbe("small")).toBe(true);
    s.advance(12_000);
    expect(s.health().status("small")).toBe("half_open");
  });
});

describe("concurrency on one node (the review's cases)", () => {
  test("ten requests that all started while closed and then fail open it", () => {
    const s = setup();
    const instances = Array.from({ length: 10 }, () => s.health());
    for (const instance of instances) expect(instance.status("small")).toBe("closed");
    for (const instance of instances) instance.failure("small", false);
    expect(s.health().status("small")).toBe("open");
  });

  test("a straggler's failure after it opened keeps it open, and does not restart the 5 s", () => {
    const s = setup();
    for (let i = 0; i < 3; i += 1) s.health().failure("small", false);
    s.advance(3000);
    expect(s.health().failure("small", false)).toBeUndefined();
    s.advance(2000);
    expect(s.health().status("small")).toBe("half_open");
  });

  test("a long request that started before it opened and succeeds does not close it", () => {
    const s = setup();
    const long = s.health();
    expect(long.status("small")).toBe("closed");
    for (let i = 0; i < 3; i += 1) s.health().failure("small", false);
    expect(long.success("small", false)).toBeUndefined();
    expect(s.health().status("small")).toBe("open");
  });

  test("a store that cannot be read or written leaves every tier closed", () => {
    const broken = {
      get: () => {
        throw new Error("store down");
      },
      set: () => {
        throw new Error("store down");
      },
    };
    const health = createHealth(broken, SETTINGS, () => 0);
    expect(health.status("small")).toBe("closed");
    expect(health.failure("small", false)).toBeUndefined();
    expect(health.storeFailed()).toBe(true);
  });
});

describe("the gateway's breaker (the router cannot reach the gateway)", () => {
  test("opens after three, and any success closes it: it removes no tier", () => {
    const s = setup();
    for (let i = 0; i < 2; i += 1) expect(s.health().gatewayFailure()).toBeUndefined();
    expect(s.health().gatewayFailure()).toBe("opened");
    expect(s.health().status("small")).toBe("closed");
    expect(s.health().gatewaySuccess()).toBe("closed");
    expect(s.health().gatewaySuccess()).toBeUndefined();
  });
});
