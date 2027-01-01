import { generateKeyPairSync } from "node:crypto";
import type { Jwk } from "@llm-router/contracts";
import { describe, expect, test } from "vitest";
import {
  COLD_RETRY_GAP_MS,
  ENTRY_KEY,
  REFRESH_GAP_MS,
  createKeyCache,
  parseIssuerOrigin,
  type KeyCacheDeps,
} from "../src/keys.ts";
import type { KeyStore } from "@llm-router/spin-support/key-store";

const T0 = 1_800_000_000_000;
const SETTINGS = { issuerOrigin: "http://127.0.0.1:3003", freshMs: 300_000, staleMs: 86_400_000 };

const jwk = (kid: string): Jwk => {
  const { publicKey } = generateKeyPairSync("ed25519");
  return {
    ...(publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string }),
    kid,
    use: "sig",
    alg: "EdDSA",
  };
};
const K1 = jwk("key-1");
const K2 = jwk("key-2");

class MemoryStore implements KeyStore {
  data = new Map<string, string>();
  failGet = false;
  failSet = false;
  get(key: string) {
    if (this.failGet) throw new Error("store down");
    const value = this.data.get(key);
    return value === undefined ? null : new TextEncoder().encode(value);
  }
  set(key: string, value: string) {
    if (this.failSet) throw new Error("store down");
    this.data.set(key, value);
  }
  seed(keys: Jwk[], fetchedAtMs: number, lastAttemptMs = fetchedAtMs) {
    this.data.set(ENTRY_KEY, JSON.stringify({ jwks: { keys }, fetchedAtMs, lastAttemptMs }));
  }
}

type Issuer = {
  keys: Jwk[];
  up: boolean;
  status?: number;
  body?: string;
  calls: number;
  hang?: boolean;
};

function world(store = new MemoryStore(), issuer: Issuer = { keys: [K1], up: true, calls: 0 }) {
  let now = T0;
  const events: string[] = [];
  const deps: KeyCacheDeps = {
    openStore: () => store,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      issuer.calls++;
      expect(input instanceof Request ? input.url : input.toString()).toBe(
        "http://127.0.0.1:3003/.well-known/jwks.json",
      );
      expect(init?.redirect).toBe("manual");
      if (issuer.hang === true) return new Promise<Response>(() => undefined);
      if (!issuer.up) throw new TypeError("connection refused");
      return new Response(issuer.body ?? JSON.stringify({ keys: issuer.keys }), {
        status: issuer.status ?? 200,
      });
    },
    nowMs: () => now,
    log: (fields) => events.push(fields.event),
  };
  return {
    store,
    issuer,
    events,
    at: (ms: number) => {
      now = ms;
    },
    cache: () => createKeyCache(SETTINGS, deps).getKey,
    ready: () => createKeyCache(SETTINGS, deps).ready(),
  };
}

describe("key cache", () => {
  test("cold start fetches, stores and serves the key", async () => {
    const w = world();
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.issuer.calls).toBe(1);
    expect(w.events).toContain("key_cache_refreshed");
    expect(JSON.parse(w.store.data.get(ENTRY_KEY) ?? "{}")).toMatchObject({ fetchedAtMs: T0 });
  });

  test("a fresh cache needs no fetch", async () => {
    const w = world();
    w.store.seed([K1], T0 - 1000);
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.issuer.calls).toBe(0);
  });

  test("stale cache and issuer down: stale keys are used and key_cache_stale is logged", async () => {
    const w = world(undefined, { keys: [K1], up: false, calls: 0 });
    w.store.seed([K1], T0 - SETTINGS.freshMs - 1);
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.events).toEqual(["key_cache_refresh_failed", "key_cache_stale"]);
  });

  test("ready: fetches on a cold start, and then asks the issuer no more", async () => {
    const w = world();
    expect(await w.ready()).toBe(true);
    expect(await w.ready()).toBe(true);
    expect(w.issuer.calls).toBe(1);
  });

  test("ready: stale keys that may still be used count; none at all do not", async () => {
    const down: Issuer = { keys: [K1], up: false, calls: 0 };
    const stale = world(undefined, down);
    stale.store.seed([K1], T0 - SETTINGS.freshMs - 1);
    expect(await stale.ready()).toBe(true);
    expect(down.calls).toBe(0);
    const cold = world(undefined, down);
    expect(await cold.ready()).toBe(false);
    expect(await cold.ready()).toBe(false);
    expect(down.calls).toBe(1); // the next attempt waits 2 s (ADR 0017 rule 5)
  });

  test("cache older than the stale limit and issuer down: unavailable", async () => {
    const w = world(undefined, { keys: [K1], up: false, calls: 0 });
    w.store.seed([K1], T0 - SETTINGS.staleMs - 1);
    expect(await w.cache()("key-1")).toBe("unavailable");
  });

  test("an unknown kid triggers one refresh, then is unknown", async () => {
    const w = world();
    w.store.seed([K1], T0 - 1000, T0 - REFRESH_GAP_MS);
    expect(await w.cache()("key-9")).toBeUndefined();
    expect(w.issuer.calls).toBe(1);
  });

  test("a rotated-in key is found after a refresh", async () => {
    const w = world(undefined, { keys: [K1, K2], up: true, calls: 0 });
    w.store.seed([K1], T0 - 1000, T0 - REFRESH_GAP_MS);
    expect(await w.cache()("key-2")).toBeInstanceOf(CryptoKey);
  });

  test("refreshes are throttled across requests: one per 30 s with a usable cache", async () => {
    const w = world(undefined, { keys: [K1], up: false, calls: 0 });
    w.store.seed([K1], T0 - SETTINGS.freshMs - 1, T0 - REFRESH_GAP_MS);
    for (let i = 0; i < 5; i++) await w.cache()("key-1");
    expect(w.issuer.calls).toBe(1);
    w.at(T0 + REFRESH_GAP_MS);
    await w.cache()("key-1");
    expect(w.issuer.calls).toBe(2);
  });

  test("interleaved instances: each one that read before the claim may fetch once (best effort)", async () => {
    const w = world(undefined, { keys: [K1], up: true, calls: 0, hang: false });
    w.store.seed([K1], T0 - SETTINGS.freshMs - 1, T0 - REFRESH_GAP_MS);
    const a = w.cache();
    const b = w.cache();
    await Promise.all([a("key-1"), b("key-1")]);
    expect(w.issuer.calls).toBeLessThanOrEqual(2);
    await w.cache()("key-1");
    expect(w.issuer.calls).toBeLessThanOrEqual(2);
  });

  test("cold start with the issuer down: unavailable, retried at most every 2 s", async () => {
    const w = world(undefined, { keys: [K1], up: false, calls: 0 });
    expect(await w.cache()("key-1")).toBe("unavailable");
    expect(await w.cache()("key-1")).toBe("unavailable");
    expect(w.issuer.calls).toBe(1);
    w.at(T0 + COLD_RETRY_GAP_MS);
    w.issuer.up = true;
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.issuer.calls).toBe(2);
  });

  test.each([
    ["an empty JWKS", { body: '{"keys":[]}' }],
    ["duplicate kids", { body: JSON.stringify({ keys: [K1, K1] }) }],
    ["a key with private members", { body: JSON.stringify({ keys: [{ ...K1, d: "AAAA" }] }) }],
    ["an unknown key type", { body: JSON.stringify({ keys: [{ ...K1, kty: "RSA" }] }) }],
    ["a 65 KB body", { body: JSON.stringify({ keys: [K1], pad: "x".repeat(65_536) }) }],
    ["a redirect", { status: 302 }],
    ["a 500", { status: 500 }],
    ["not JSON", { body: "<html>" }],
  ])("refuses %s and keeps the previous cache", async (_label, change) => {
    const w = world(undefined, { keys: [K2], up: true, calls: 0, ...change });
    w.store.seed([K1], T0 - SETTINGS.freshMs - 1, T0 - REFRESH_GAP_MS);
    const before = w.store.data.get(ENTRY_KEY);
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.events).toContain("key_cache_refresh_failed");
    const jwksOf = (text: string | undefined) =>
      (JSON.parse(text ?? "{}") as { jwks?: unknown }).jwks;
    expect(jwksOf(w.store.data.get(ENTRY_KEY))).toEqual(jwksOf(before));
  });

  test("an issuer that never answers is abandoned after the 2 s deadline", async () => {
    const w = world(undefined, { keys: [K1], up: true, calls: 0, hang: true });
    w.store.seed([K1], T0 - SETTINGS.freshMs - 1, T0 - REFRESH_GAP_MS);
    const started = Date.now();
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(w.events).toContain("key_cache_refresh_failed");
  }, 5_000);

  test("a corrupt stored value is treated as missing", async () => {
    const w = world();
    w.store.data.set(ENTRY_KEY, "{not json");
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.issuer.calls).toBe(1);
  });

  test("a failing store get means one direct fetch, else unavailable", async () => {
    const up = world();
    up.store.failGet = true;
    expect(await up.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(up.events).toContain("key_cache_store_error");
    const down = world(undefined, { keys: [K1], up: false, calls: 0 });
    down.store.failGet = true;
    expect(await down.cache()("key-1")).toBe("unavailable");
  });

  test("a failing store set still serves the request", async () => {
    const w = world();
    w.store.failSet = true;
    expect(await w.cache()("key-1")).toBeInstanceOf(CryptoKey);
    expect(w.events).toContain("key_cache_store_error");
  });
});

describe("issuer origin", () => {
  test.each([
    ["https://issuer.example.com", "https://issuer.example.com"],
    ["http://127.0.0.1:3003", "http://127.0.0.1:3003"],
    ["http://localhost:3003", "http://localhost:3003"],
    ["http://issuer.example.com", undefined],
    ["https://issuer.example.com/path", undefined],
    ["", undefined],
  ])("%j -> %j", (value, expected) => {
    expect(parseIssuerOrigin(value)).toBe(expected);
  });
});
