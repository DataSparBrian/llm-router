import { RESERVATION_KEY, createLogger, type RouterConfig } from "@llm-router/contracts";
import { describe, expect, it } from "vitest";
import { pickDowngrade } from "../src/downgrade.ts";
import type { PipelineDeps, RequestContext } from "../src/pipeline.ts";
import { budget, worstCaseFor } from "../src/stages/budget.ts";
import {
  CONTEXT,
  FakeLedger,
  MemoryStore,
  ledgerDeps,
  screenDeps,
  quotaDeps,
  routerConfig,
} from "./helpers.ts";
import { DEPS } from "./helpers.ts";

function setup(config: RouterConfig = routerConfig()) {
  const lines: string[] = [];
  const ledger = new FakeLedger();
  const store = new MemoryStore();
  const deps: PipelineDeps = {
    config,
    screen: screenDeps(config),
    health: DEPS.health,
    quota: quotaDeps(),
    ledger: {
      ...ledgerDeps(ledger, store),
      newKey: () => crypto.randomUUID(),
      log: createLogger((line) => lines.push(line)),
    },
  };
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { deps, ledger, lines, events, store };
}

const BODY = {
  messages: [{ role: "user" as const, content: "hello" }],
  max_completion_tokens: 1024,
};

const decided = (tier: string, allowedTiers = ["small", "economy"]): RequestContext => ({
  ...CONTEXT,
  tenantId: "tenant-a",
  body: BODY,
  allowedTiers,
  decision: { tier, reason: "POLICY_CHEAPEST" },
});

// small: 150,000 in / 600,000 out per million tokens, 256 overhead tokens (config/example.yaml).
// input = 5 bytes + 8 per message + 256 = 269; output = 1,024.
// ceil((269 x 150,000 + 1,024 x 600,000) / 10^6) = ceil(654.75) = 655.
const SMALL_WORST_CASE = 655;

describe("worstCaseFor (plan D5)", () => {
  it("prices bytes + 8 per message + the overhead, and the output cap, rounding up", () => {
    const config = routerConfig();
    expect(worstCaseFor(config, "small", BODY)).toBe(SMALL_WORST_CASE);
    expect(worstCaseFor(config, "economy", BODY)).toBe(0);
    expect(worstCaseFor(config, "absent", BODY)).toBeUndefined();
    // UTF-8 bytes, not characters: "é" is 2 bytes.
    const accented = { ...BODY, messages: [{ role: "user" as const, content: "é" }] };
    expect(worstCaseFor(config, "small", accented)).toBe(
      Math.ceil(((2 + 8 + 256) * 150_000 + 1024 * 600_000) / 1_000_000),
    );
    // The larger of max_tokens and max_completion_tokens is the cap.
    expect(worstCaseFor(config, "small", { ...BODY, max_tokens: 2048 })).toBe(
      Math.ceil((269 * 150_000 + 2048 * 600_000) / 1_000_000),
    );
  });
});

describe("budget stage", () => {
  it("makes no ledger call for a free tier", async () => {
    const { deps, ledger } = setup();
    const result = await budget(decided("economy"), deps);
    expect(result).toMatchObject({ ok: true, ctx: { budgetOutcome: "free" } });
    expect(ledger.reserves).toHaveLength(0);
  });

  it("reserves a paid tier's worst case under a fresh key per request, with the hold time", async () => {
    const { deps, ledger } = setup();
    const first = await budget(decided("small"), deps);
    const second = await budget(decided("small"), deps);
    expect(ledger.reserves).toHaveLength(2);
    const [a, b] = ledger.reserves;
    expect(a).toMatchObject({ tenant: "tenant-a", amountMicro: SMALL_WORST_CASE, holdMs: 61_000 });
    expect(a?.reservationKey).toMatch(RESERVATION_KEY);
    // The same x-request-id (CONTEXT's) never gives the same key.
    expect(a?.reservationKey).not.toBe(b?.reservationKey);
    expect(a?.reservationKey).not.toBe(CONTEXT.requestId);
    expect(first).toMatchObject({
      ok: true,
      ctx: {
        reservation: { key: a?.reservationKey, reservedMicro: SMALL_WORST_CASE },
        budgetOutcome: "reserved",
      },
    });
    expect(second.ok).toBe(true);
  });

  it("reports overage as its own outcome", async () => {
    const { deps, ledger } = setup();
    ledger.reserveReplies = [{ outcome: "overage", month: "2026-12" }];
    expect(await budget(decided("small"), deps)).toMatchObject({
      ok: true,
      ctx: { budgetOutcome: "overage" },
    });
  });

  it("exhausted with stop: 402 BUDGET_EXHAUSTED, logged budget_exhausted", async () => {
    const { deps, ledger, events } = setup();
    ledger.reserveReplies = [{ outcome: "exhausted", policy: "stop", availableMicro: 1_000_000 }];
    expect(await budget(decided("small"), deps)).toMatchObject({
      ok: false,
      reason: "BUDGET_EXHAUSTED",
    });
    expect(events()).toContainEqual(expect.objectContaining({ event: "budget_exhausted" }));
    expect(ledger.reserves).toHaveLength(1);
  });

  it("missing: 402 BUDGET_EXHAUSTED, logged budget_missing", async () => {
    const { deps, ledger, events } = setup();
    ledger.reserveReplies = [{ outcome: "missing" }];
    expect(await budget(decided("small"), deps)).toMatchObject({
      ok: false,
      reason: "BUDGET_EXHAUSTED",
    });
    expect(events()).toContainEqual(expect.objectContaining({ event: "budget_missing" }));
  });

  it("exhausted with downgrade: a free tier needs no second reserve", async () => {
    const { deps, ledger } = setup();
    ledger.reserveReplies = [{ outcome: "exhausted", policy: "downgrade", availableMicro: 10 }];
    const result = await budget(decided("small"), deps);
    expect(result).toMatchObject({
      ok: true,
      ctx: {
        decision: { tier: "economy", reason: "BUDGET_DOWNGRADED" },
        budgetOutcome: "downgraded",
      },
    });
    expect(result.ok && result.ctx.reservation).toBeUndefined();
    expect(ledger.reserves).toHaveLength(1);
  });

  it("exhausted with downgrade: reserves the most capable tier that fits, under a new key", async () => {
    const { deps, ledger } = setup();
    const config = deps.config;
    const tiers = ["frontier", "large", "small", "economy"];
    const large = worstCaseFor(config, "large", BODY) ?? 0;
    const small = worstCaseFor(config, "small", BODY) ?? 0;
    ledger.reserveReplies = [
      { outcome: "exhausted", policy: "downgrade", availableMicro: large - 1 },
    ];
    const result = await budget(decided("frontier", tiers), deps);
    expect(ledger.reserves.map((r) => r.amountMicro)).toEqual([
      worstCaseFor(config, "frontier", BODY),
      small,
    ]);
    expect(ledger.reserves[0]?.reservationKey).not.toBe(ledger.reserves[1]?.reservationKey);
    expect(result).toMatchObject({
      ok: true,
      ctx: {
        decision: { tier: "small", reason: "BUDGET_DOWNGRADED" },
        reservation: { key: ledger.reserves[1]?.reservationKey, reservedMicro: small },
        budgetOutcome: "downgraded",
      },
    });
  });

  it("a second exhausted after a downgrade is 402, as is nothing that fits", async () => {
    const twice = setup();
    twice.ledger.reserveReplies = [
      { outcome: "exhausted", policy: "downgrade", availableMicro: 100_000 },
      { outcome: "exhausted", policy: "downgrade", availableMicro: 0 },
    ];
    expect(await budget(decided("large", ["large", "small"]), twice.deps)).toMatchObject({
      ok: false,
      reason: "BUDGET_EXHAUSTED",
    });
    expect(twice.ledger.reserves).toHaveLength(2);

    const none = setup();
    none.ledger.reserveReplies = [{ outcome: "exhausted", policy: "downgrade", availableMicro: 1 }];
    expect(await budget(decided("large", ["large", "small"]), none.deps)).toMatchObject({
      ok: false,
      reason: "BUDGET_EXHAUSTED",
    });
    expect(none.ledger.reserves).toHaveLength(1);
  });

  it("timeout, connection error and 5xx: 503 BUDGET_UNAVAILABLE with Retry-After 2", async () => {
    for (const failure of ["timeout", "connect", "unavailable"] as const) {
      const { deps, ledger, events } = setup();
      ledger.reserveReplies = [failure];
      expect(await budget(decided("small"), deps)).toMatchObject({
        ok: false,
        reason: "BUDGET_UNAVAILABLE",
        retryAfterS: 2,
      });
      expect(events()).toContainEqual(
        expect.objectContaining({ event: "ledger_unavailable", ledgerFailure: failure }),
      );
      // Only a timed-out reserve can still land: it alone is cancelled, by its key.
      const key = ledger.reserves[0]?.reservationKey;
      expect(ledger.settles).toEqual(
        failure === "timeout" ? [{ key, tenant: "tenant-a", actualMicro: 0 }] : [],
      );
      expect(events().some((e) => e.event === "reservation_cancelled")).toBe(failure === "timeout");
    }
  });

  it("defects (auth, conflict, contract) fail closed too, without counting toward the breaker", async () => {
    const { deps, ledger, store } = setup();
    ledger.reserveReplies = ["auth", "conflict", "contract", "auth"];
    for (let i = 0; i < 4; i += 1) {
      expect(await budget(decided("small"), deps)).toMatchObject({ reason: "BUDGET_UNAVAILABLE" });
    }
    expect(ledger.reserves).toHaveLength(4);
    expect(store.data.get("ledger") ?? "").not.toContain("openedAtMs");
  });

  it("three failures open the breaker: the fourth paid request makes no reserve, free is served", async () => {
    const { deps, ledger, events } = setup();
    ledger.reserveReplies = ["connect", "connect", "connect"];
    for (let i = 0; i < 3; i += 1) await budget(decided("small"), deps);
    expect(events()).toContainEqual(expect.objectContaining({ event: "ledger_breaker_open" }));
    expect(await budget(decided("small"), deps)).toMatchObject({
      ok: false,
      reason: "BUDGET_UNAVAILABLE",
    });
    expect(ledger.reserves).toHaveLength(3);
    expect(await budget(decided("economy"), deps)).toMatchObject({ ok: true });
  });

  it("a grant that could not be had refuses only that request, and opens no breaker (ADR 0033)", async () => {
    const { deps, ledger, events } = setup();
    ledger.reserveReplies = ["grant", "grant", "grant", "grant", "grant"];
    for (let i = 0; i < 5; i += 1) {
      expect(await budget(decided("small"), deps)).toMatchObject({
        ok: false,
        reason: "BUDGET_UNAVAILABLE",
        retryAfterS: 2,
      });
    }
    expect(events()).toContainEqual(
      expect.objectContaining({ event: "ledger_unavailable", ledgerFailure: "grant" }),
    );
    expect(events().some((e) => e.event === "ledger_breaker_open")).toBe(false);
    expect(ledger.settles).toEqual([]); // nothing is held, so nothing is cancelled
    // The next tenant, whose region has money for it, is served.
    expect(await budget(decided("small"), deps)).toMatchObject({ ok: true });
  });

  it("a grant failure shows that the regional ledger answers: earlier failures are forgotten", async () => {
    const { deps, ledger, events } = setup();
    ledger.reserveReplies = ["connect", "connect", "grant", "connect", "connect"];
    for (let i = 0; i < 5; i += 1) await budget(decided("small"), deps);
    expect(events().some((e) => e.event === "ledger_breaker_open")).toBe(false);
  });

  it("never logs a reservation key", async () => {
    const { deps, ledger, lines } = setup();
    ledger.reserveReplies = [
      { outcome: "reserved", month: "2026-12" },
      "timeout",
      { outcome: "exhausted", policy: "downgrade", availableMicro: 1_000 },
    ];
    for (let i = 0; i < 3; i += 1) await budget(decided("small"), deps);
    const text = lines.join("\n");
    for (const reserve of ledger.reserves) expect(text).not.toContain(reserve.reservationKey);
  });
});

describe("pickDowngrade (ADR 0024, decision 5)", () => {
  const tiers = [
    { tier: "frontier", costMicro: 9_000, capability: 5 },
    { tier: "large", costMicro: 2_000, capability: 3 },
    { tier: "medium", costMicro: 1_500, capability: 4 },
    { tier: "small", costMicro: 500, capability: 2 },
    { tier: "economy", costMicro: 0, capability: 1 },
  ];

  it("picks the most capable tier that fits, not the costliest", () => {
    expect(pickDowngrade(tiers, 2_500, "frontier")?.tier).toBe("medium");
    expect(pickDowngrade(tiers, 1_499, "frontier")?.tier).toBe("small");
  });

  it("a free tier always fits; nothing fits without one", () => {
    expect(pickDowngrade(tiers, 0, "frontier")?.tier).toBe("economy");
    expect(pickDowngrade(tiers.slice(0, 4), 0, "frontier")).toBeUndefined();
  });

  it("never picks the tier that did not fit", () => {
    const small = { tier: "small", costMicro: 1, capability: 2 };
    expect(pickDowngrade([small], 10, "small")).toBeUndefined();
  });
});
