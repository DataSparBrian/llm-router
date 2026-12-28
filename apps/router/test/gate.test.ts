import { createLogger } from "@llm-router/contracts";
import { describe, expect, it } from "vitest";
import type { PipelineDeps, RequestContext } from "../src/pipeline.ts";
import { gate } from "../src/stages/gate.ts";
import {
  CONTEXT,
  FakeRedis,
  MemoryStore,
  QUOTA_PASSWORD,
  ledgerDeps,
  screenDeps,
  quotaDeps,
  routerConfig,
} from "./helpers.ts";
import { DEPS } from "./helpers.ts";

const spinError = (val: string) =>
  Object.assign(new Error("Error"), { payload: { tag: "other", val } });

function setup(redis = new FakeRedis()) {
  const lines: string[] = [];
  const store = new MemoryStore();
  const deps: PipelineDeps = {
    config: routerConfig(),
    health: DEPS.health,
    quota: { ...quotaDeps(redis, store), log: createLogger((line) => lines.push(line)) },
    ledger: ledgerDeps(),
    screen: screenDeps(),
  };
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { deps, redis, lines, events };
}

const ctx = (overrides: Partial<RequestContext> = {}): RequestContext => ({
  ...CONTEXT,
  tenantId: "tenant-a",
  scopes: ["chat"],
  laneHeader: null,
  ...overrides,
});

describe("gate", () => {
  it("admits in Standard, keeps the slot, and sets the output cap it charged for", async () => {
    const { deps, redis } = setup();
    const result = await gate(ctx(), deps);
    expect(result).toMatchObject({
      ok: true,
      ctx: { lane: "standard", slot: expect.any(String) as unknown, inFlight: 1 },
    });
    expect(result.ok && result.ctx.body.max_completion_tokens).toBe(1024);
    expect(result.ok && result.ctx).not.toHaveProperty("laneRequested");
    // tenant, site keys; then rpm, tpm, tenant cap (25% of 100), site cap, lane rank, tokens, hold
    expect(redis.admits[0]?.slice(1, 12)).toEqual(
      [
        "q:tenant-a:rpm",
        "q:tenant-a:tpm",
        "q:tenant-a:inflight",
        "site:site-test:inflight",
        "600",
        "1000000",
        "25",
        "100",
        "2",
        String(2 + 1024), // "hello" is 5 bytes -> 2 tokens
        "1000",
      ].slice(0, 12),
    );
  });

  it("uses a tenant's own limits when the config has them", async () => {
    const { deps, redis } = setup();
    await gate(ctx({ tenantId: "example-tenant" }), deps);
    expect(redis.admits[0]?.[5]).toBe("1200");
  });

  it("runs an entitled lane, and downgrades an unentitled or invalid one to Standard", async () => {
    const { deps, redis } = setup();
    const entitled = await gate(
      ctx({ laneHeader: "priority", scopes: ["chat", "lane:priority"] }),
      deps,
    );
    expect(entitled).toMatchObject({ ctx: { lane: "priority", laneRequested: "priority" } });
    expect(redis.admits[0]?.[9]).toBe("1");
    const unentitled = await gate(ctx({ laneHeader: "priority" }), deps);
    expect(unentitled).toMatchObject({ ctx: { lane: "standard", laneRequested: "priority" } });
    const invalid = await gate(ctx({ laneHeader: "Priority" }), deps);
    expect(invalid).toMatchObject({ ctx: { lane: "standard", laneRequested: "invalid" } });
  });

  it("refuses with the store's reason and wait, keeping the lane for the response", async () => {
    const { deps, redis } = setup();
    redis.admitReply = [2, 7, 40];
    expect(await gate(ctx(), deps)).toMatchObject({
      ok: false,
      reason: "RATE_LIMITED",
      retryAfterS: 7,
      ctx: { lane: "standard", inFlight: 40 },
    });
    redis.admitReply = [3, 5, 95];
    expect(
      await gate(ctx({ laneHeader: "flex", scopes: ["chat", "lane:flex"] }), deps),
    ).toMatchObject({
      ok: false,
      reason: "LOAD_SHED",
      retryAfterS: 5,
      ctx: { lane: "flex" },
    });
  });

  it("fails open when the store is unavailable, and logs the class", async () => {
    const { deps, redis, events } = setup();
    redis.admitReply = spinError("upstream failure");
    const result = await gate(ctx(), deps);
    expect(result).toMatchObject({ ok: true, ctx: { lane: "standard" } });
    expect(result.ok && result.ctx).not.toHaveProperty("slot");
    expect(events()).toEqual([
      expect.objectContaining({
        event: "quota_store_unavailable",
        quotaFailure: "slow",
        level: "error",
      }),
    ]);
  });

  it("opens the breaker after three outages, then admits without calling the store", async () => {
    const { deps, redis, events } = setup();
    redis.openError = new Error("connection refused");
    for (let i = 0; i < 3; i += 1) await gate(ctx(), deps);
    expect(events().map((e) => e.event)).toEqual([
      "quota_store_unavailable",
      "quota_store_unavailable",
      "quota_store_unavailable",
      "quota_breaker_open",
    ]);
    const opens = redis.urls.length;
    expect(await gate(ctx(), deps)).toMatchObject({ ok: true });
    expect(redis.urls).toHaveLength(opens);
    expect(events().at(-1)).toMatchObject({ event: "quota_breaker_open" });
  });

  it("refuses Flex and Batch 503 QUOTA_UNAVAILABLE when the store fails, and admits the rest", async () => {
    const { deps, redis, events } = setup();
    redis.admitReply = spinError("upstream failure");
    const flex = ctx({ laneHeader: "flex", scopes: ["chat", "lane:flex"] });
    const batch = ctx({ laneHeader: "batch", scopes: ["chat", "lane:batch"] });
    for (const request of [flex, batch]) {
      expect(await gate(request, deps)).toMatchObject({
        ok: false,
        reason: "QUOTA_UNAVAILABLE",
        retryAfterS: 2,
        ctx: { lane: request.laneHeader },
      });
    }
    expect(await gate(ctx(), deps)).toMatchObject({ ok: true, ctx: { lane: "standard" } });
    expect(events().filter((e) => e.event === "quota_store_unavailable")).toHaveLength(3);
  });

  it("refuses Flex while the breaker is open, without calling the store", async () => {
    const { deps, redis } = setup();
    redis.openError = new Error("connection refused");
    for (let i = 0; i < 3; i += 1) await gate(ctx(), deps);
    const opens = redis.urls.length;
    const flex = ctx({ laneHeader: "flex", scopes: ["chat", "lane:flex"] });
    expect(await gate(flex, deps)).toMatchObject({ ok: false, reason: "QUOTA_UNAVAILABLE" });
    expect(await gate(ctx(), deps)).toMatchObject({ ok: true });
    expect(redis.urls).toHaveLength(opens);
  });

  it("follows the configured lanes: none refused, or every lane (fail closed)", async () => {
    const { deps, redis } = setup();
    redis.admitReply = spinError("upstream failure");
    const flex = ctx({ laneHeader: "flex", scopes: ["chat", "lane:flex"] });
    const quotas = (refuse: ("reserved" | "priority" | "standard" | "flex" | "batch")[]) => ({
      ...deps,
      config: {
        ...deps.config,
        quotas: { ...deps.config.quotas, refuse_on_store_failure: refuse },
      },
    });
    expect(await gate(flex, quotas([]))).toMatchObject({ ok: true, ctx: { lane: "flex" } });
    const all = quotas(["reserved", "priority", "standard", "flex", "batch"]);
    expect(await gate(ctx(), all)).toMatchObject({ ok: false, reason: "QUOTA_UNAVAILABLE" });
  });

  it("never opens the breaker for defects", async () => {
    const { deps, redis, events } = setup();
    redis.admitReply = spinError("WRONGPASS invalid username-password pair");
    for (let i = 0; i < 5; i += 1) await gate(ctx(), deps);
    expect(redis.admits).toHaveLength(5);
    expect(
      events().every((e) => e.event === "quota_store_unavailable" && e.quotaFailure === "auth"),
    ).toBe(true);
  });

  it("logs a charge clamped to the token bucket", async () => {
    const { deps, events } = setup();
    const huge = "x".repeat(800_000); // 200,000 tokens, above the 166,666 bucket
    await gate(ctx({ body: { messages: [{ role: "user", content: huge }] } }), deps);
    expect(events().map((e) => e.event)).toEqual(["quota_cost_clamped"]);
  });

  it("never logs the store's error text or the password", async () => {
    const { deps, redis, lines } = setup();
    redis.openError = new Error(`cannot connect to redis://:${QUOTA_PASSWORD}@127.0.0.1:6380`);
    await gate(ctx(), deps);
    expect(lines.join("\n")).not.toContain("SECRET");
    expect(lines.join("\n")).not.toContain("cannot connect");
  });
});

describe("gate timing", () => {
  it("records how long the store call took, and none when the breaker skips it", async () => {
    const { deps, redis } = setup();
    let clock = 10;
    const timed = { ...deps, quota: { ...deps.quota, monotonicMs: () => (clock += 2.5) } };
    expect(await gate(ctx(), timed)).toMatchObject({ ok: true, ctx: { quotaMs: 2.5 } });
    redis.openError = new Error("refused");
    for (let i = 0; i < 3; i += 1) await gate(ctx(), timed);
    const skipped = await gate(ctx(), timed);
    expect(skipped.ok && skipped.ctx).not.toHaveProperty("quotaMs");
  });
});
