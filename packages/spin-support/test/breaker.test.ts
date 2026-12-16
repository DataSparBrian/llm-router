import { describe, expect, test } from "vitest";
import { createBreaker, type BreakerSettings } from "../src/breaker.ts";
import type { KeyStore } from "../src/key-store.ts";

const SETTINGS: BreakerSettings = {
  name: "quota",
  failureThreshold: 3,
  openMs: 5_000,
  probeMs: 2_000,
};

class MemoryStore implements KeyStore {
  data = new Map<string, string>();
  reads = 0;
  writes = 0;
  get(key: string) {
    this.reads += 1;
    const value = this.data.get(key);
    return value === undefined ? null : new TextEncoder().encode(value);
  }
  set(key: string, value: string) {
    this.writes += 1;
    this.data.set(key, value);
  }
}

// Each request is a new instance, as in Spin: a fresh breaker over the same store.
function node(store: KeyStore = new MemoryStore()) {
  let now = 1_800_000_000_000;
  return {
    store,
    advance: (ms: number) => (now += ms),
    request: () => createBreaker(store, SETTINGS, () => now),
  };
}

function fail(n: ReturnType<typeof node>) {
  const breaker = n.request();
  expect(breaker.allow()).not.toBe("open");
  return breaker.failure();
}

describe("circuit breaker", () => {
  test("opens after three failures in a row, and says so once", () => {
    const n = node();
    expect([fail(n), fail(n), fail(n)]).toEqual([false, false, true]);
    expect(n.request().allow()).toBe("open");
  });

  test("two failures split by a success do not open it", () => {
    const n = node();
    fail(n);
    fail(n);
    const ok = n.request();
    expect(ok.allow()).toBe("closed");
    expect(ok.success()).toBe(false);
    fail(n);
    fail(n);
    expect(n.request().allow()).toBe("closed");
  });

  test("stays open for openMs, then lets exactly one instance probe within probeMs", () => {
    const n = node();
    for (let i = 0; i < 3; i += 1) fail(n);
    n.advance(4_999);
    expect(n.request().allow()).toBe("open");
    n.advance(1);
    const prober = n.request();
    expect(prober.allow()).toBe("probe");
    expect(n.request().allow()).toBe("open");
    n.advance(1_999);
    expect(n.request().allow()).toBe("open");
    n.advance(1);
    expect(n.request().allow()).toBe("probe"); // the first probe never reported back
  });

  test("a successful probe closes it; a failed probe reopens it for another openMs", () => {
    const n = node();
    for (let i = 0; i < 3; i += 1) fail(n);
    n.advance(5_000);
    const failed = n.request();
    expect(failed.allow()).toBe("probe");
    expect(failed.failure()).toBe(true);
    n.advance(4_999);
    expect(n.request().allow()).toBe("open");
    n.advance(1);
    const good = n.request();
    expect(good.allow()).toBe("probe");
    expect(good.success()).toBe(true);
    expect(n.request().allow()).toBe("closed");
    expect([fail(n), fail(n)]).toEqual([false, false]); // the count started again
  });

  test("reads once per request and writes only when something changes", () => {
    const store = new MemoryStore();
    const n = node(store);
    for (let i = 0; i < 10; i += 1) {
      const breaker = n.request();
      breaker.allow();
      breaker.success();
    }
    expect(store.reads).toBe(10);
    expect(store.writes).toBe(0);
    fail(n);
    expect(store.writes).toBe(1);
    const reset = n.request();
    reset.allow();
    reset.success();
    expect(store.writes).toBe(2);
  });

  test("an unreadable store behaves as closed", () => {
    const broken: KeyStore = {
      get: () => {
        throw new Error("store unavailable");
      },
      set: () => {
        throw new Error("store unavailable");
      },
    };
    const n = node(broken);
    for (let i = 0; i < 5; i += 1) {
      const breaker = n.request();
      expect(breaker.allow()).toBe("closed");
      expect(() => breaker.failure()).not.toThrow();
    }
  });

  test("an unwritable store never opens it, and a corrupt entry counts as closed", () => {
    const store = new MemoryStore();
    store.set = () => {
      throw new Error("read-only");
    };
    const n = node(store);
    for (let i = 0; i < 5; i += 1) fail(n);
    expect(n.request().allow()).toBe("closed");
    const corrupt = new MemoryStore();
    corrupt.data.set("quota", "{not json");
    expect(node(corrupt).request().allow()).toBe("closed");
  });
});
