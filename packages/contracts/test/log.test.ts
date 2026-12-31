import { randomUUID } from "node:crypto";
import { describe, expect, it, test } from "vitest";
import { createLogger, traceIdFromTraceparent } from "../src/log.ts";

function capture() {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const parsed = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { lines, log, parsed };
}

test("each call writes one JSON line with the given fields", () => {
  const { lines, log, parsed } = capture();
  log.info({ requestId: "req-12345678", event: "route_decided", tier: "small" });
  log.error({ requestId: "req-12345678", event: "request_failed", reason: "UPSTREAM_ERROR" });
  log.warn({ requestId: "req-12345678", event: "classified" });

  expect(lines).toHaveLength(3);
  expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  expect(parsed()[0]).toMatchObject({ level: "info", requestId: "req-12345678", tier: "small" });
  expect(parsed()[1]).toMatchObject({ level: "error", reason: "UPSTREAM_ERROR" });
  expect(parsed()[2]).toMatchObject({ level: "warn", event: "classified" });
});

test("only allow-listed fields are written; extra runtime fields are dropped", () => {
  const { log, parsed } = capture();
  const sneaky = {
    requestId: "req-12345678",
    event: "request_received",
    prompt: "SECRET-PROMPT-7f3a",
    level: "debug",
    time: "forged",
  } as unknown as Parameters<typeof log.info>[0];
  log.info(sneaky);

  const line = parsed()[0] ?? {};
  expect(JSON.stringify(line)).not.toContain("SECRET-PROMPT-7f3a");
  expect(line.level).toBe("info");
  expect(line.time).not.toBe("forged");
  expect(Object.keys(line).sort()).toEqual(["event", "level", "requestId", "time"]);
});

test("free-form strings in typed fields are replaced, not written", () => {
  const { log, parsed } = capture();
  const bad = {
    requestId: "SECRET-PROMPT-7f3a and more words",
    traceId: "not-a-trace-id",
    event: "the prompt was hello",
    tier: "Small Tier!",
    reason: "MADE_UP",
    status: 2.5,
    durationMs: -1,
  } as unknown as Parameters<typeof log.info>[0];
  log.info(bad);

  const line = parsed()[0] ?? {};
  expect(JSON.stringify(line)).not.toContain("SECRET-PROMPT");
  expect(line).toMatchObject({ requestId: "invalid", event: "invalid", tier: "invalid" });
  expect(line).not.toHaveProperty("traceId");
  expect(line).not.toHaveProperty("reason");
  expect(line).not.toHaveProperty("status");
  expect(line).not.toHaveProperty("durationMs");
});

test("only named events compile, so free text is a type error", () => {
  const { log, lines } = capture();
  // @ts-expect-error: "prompt was hello" is not a LogEvent
  log.info({ requestId: "req-12345678", event: "prompt was hello" });
  // @ts-expect-error: unknown fields such as message are not allowed
  log.info({ requestId: "req-12345678", event: "request_received", message: "hello" });
  expect(lines).toHaveLength(2);
});

test("quota fields are written only in their allowed shapes", () => {
  const { log, parsed } = capture();
  log.info({
    requestId: "req-12345678",
    event: "quota_store_unavailable",
    lane: "flex",
    laneRequested: "priority",
    quotaFailure: "slow",
    inFlight: 12,
    quotaMs: 1.23456,
  });
  log.info({ requestId: "req-12345678", event: "quota_breaker_open" });
  log.info({ requestId: "req-12345678", event: "quota_breaker_closed" });
  log.info({ requestId: "req-12345678", event: "quota_cost_clamped" });
  const bad = {
    requestId: "req-12345678",
    event: "route_decided",
    lane: "turbo",
    laneRequested: "SECRET-PROMPT-7f3a",
    quotaFailure: "ERR invalid password SECRET",
    inFlight: -1,
    quotaMs: Number.NaN,
  } as unknown as Parameters<typeof log.info>[0];
  log.info(bad);
  log.info({ requestId: "req-12345678", event: "route_decided", laneRequested: "invalid" });

  const [first, open, closed, clamped, second, third] = parsed();
  expect(first).toMatchObject({
    event: "quota_store_unavailable",
    lane: "flex",
    laneRequested: "priority",
    quotaFailure: "slow",
    inFlight: 12,
    quotaMs: 1.23,
  });
  expect([open?.event, closed?.event, clamped?.event]).toEqual([
    "quota_breaker_open",
    "quota_breaker_closed",
    "quota_cost_clamped",
  ]);
  expect(JSON.stringify(second)).not.toContain("SECRET");
  expect(second).toMatchObject({ lane: "invalid", laneRequested: "invalid" });
  expect(second).not.toHaveProperty("quotaFailure");
  expect(second).not.toHaveProperty("inFlight");
  expect(second).not.toHaveProperty("quotaMs");
  expect(third).toMatchObject({ laneRequested: "invalid" });
});

test("budget fields are written only in their allowed shapes", () => {
  const { log, parsed } = capture();
  log.info({
    requestId: "req-12345678",
    event: "reservation_settled",
    tenant: "tenant-a",
    reservedMicro: 1200,
    costMicro: 800,
    budgetOutcome: "reserved",
    ledgerMs: 9.876,
    settleMs: 4.321,
  });
  log.error({ requestId: "req-12345678", event: "ledger_unavailable", ledgerFailure: "timeout" });
  const bad = {
    requestId: "req-12345678",
    event: "budget_exhausted",
    reservedMicro: 1.5,
    costMicro: -1,
    budgetOutcome: "SECRET-PROMPT-7f3a",
    ledgerFailure: "password authentication failed SECRET",
    ledgerMs: Number.POSITIVE_INFINITY,
    reservationKey: randomUUID(),
    balanceMicro: 5,
  } as unknown as Parameters<typeof log.info>[0];
  log.info(bad);
  const [settled, unavailable, refused] = parsed();
  expect(settled).toMatchObject({
    reservedMicro: 1200,
    costMicro: 800,
    budgetOutcome: "reserved",
    ledgerMs: 9.88,
    settleMs: 4.32,
  });
  expect(unavailable).toMatchObject({ level: "error", ledgerFailure: "timeout" });
  expect(Object.keys(refused ?? {}).sort()).toEqual(["event", "level", "requestId", "time"]);
  expect(JSON.stringify(refused)).not.toContain("SECRET");
});

test("outputTokens is written only as a safe, non-negative whole number", () => {
  const { log, parsed } = capture();
  for (const outputTokens of [0, 5, -1, 1.5, Number.NaN, "SECRET" as unknown as number]) {
    log.info({ requestId: "req-12345678", event: "request_completed", outputTokens });
  }
  expect(parsed().map((line) => line.outputTokens)).toEqual([
    0,
    5,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test("every budget event is allowed", () => {
  const { log, parsed } = capture();
  const events = [
    "reservation_created",
    "reservation_settled",
    "reservation_cancelled",
    "reservation_expired",
    "settle_above_reservation",
    "usage_missing",
    "lease_granted",
    "budget_exhausted",
    "budget_missing",
    "ledger_unavailable",
    "ledger_breaker_open",
    "ledger_breaker_closed",
  ] as const;
  for (const event of events) log.info({ requestId: "req-12345678", event });
  expect(parsed().map((line) => line.event)).toEqual(events);
});

describe("traceIdFromTraceparent", () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";

  it("returns the trace id of a valid version 00 header", () => {
    expect(traceIdFromTraceparent(`00-${traceId}-00f067aa0ba902b7-01`)).toBe(traceId);
  });

  it("accepts trailing fields only for versions after 00", () => {
    expect(traceIdFromTraceparent(`01-${traceId}-00f067aa0ba902b7-01-extra`)).toBe(traceId);
    expect(traceIdFromTraceparent(`00-${traceId}-00f067aa0ba902b7-01-extra`)).toBeUndefined();
  });

  it("rejects absent, malformed, version ff and all-zero headers", () => {
    expect(traceIdFromTraceparent(null)).toBeUndefined();
    expect(traceIdFromTraceparent(undefined)).toBeUndefined();
    expect(traceIdFromTraceparent("")).toBeUndefined();
    expect(
      traceIdFromTraceparent(`00-${traceId.toUpperCase()}-00f067aa0ba902b7-01`),
    ).toBeUndefined();
    expect(traceIdFromTraceparent(`ff-${traceId}-00f067aa0ba902b7-01`)).toBeUndefined();
    expect(traceIdFromTraceparent(`00-${"0".repeat(32)}-00f067aa0ba902b7-01`)).toBeUndefined();
    expect(traceIdFromTraceparent(`00-${traceId}-${"0".repeat(16)}-01`)).toBeUndefined();
  });
});

test("auth fields keep identifiers and known failures only", () => {
  const { log, parsed } = capture();
  log.error({
    requestId: "req-12345678",
    event: "request_failed",
    reason: "TOKEN_INVALID",
    tenant: "tenant-a",
    sub: "client-a",
    kid: "key-1",
    jti: "token-0001",
    authFailure: "expired",
  });
  const token =
    "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWduYXR1cmUtc2lnbmF0dXJl";
  log.error({
    requestId: "req-12345678",
    event: "request_failed",
    sub: token,
    authFailure: "the token was bad",
    assertionFailure: "clock_skew",
  } as unknown as Parameters<typeof log.error>[0]);
  const [first, second] = parsed();
  expect(first).toMatchObject({
    tenant: "tenant-a",
    sub: "client-a",
    kid: "key-1",
    jti: "token-0001",
    authFailure: "expired",
  });
  expect(second).toMatchObject({ sub: "invalid", assertionFailure: "clock_skew" });
  expect(second).not.toHaveProperty("authFailure");
  expect(JSON.stringify(second)).not.toContain("eyJ");
});

test("key-cache events are allowed", () => {
  const { log, parsed } = capture();
  log.info({ requestId: "req-12345678", event: "key_cache_stale", kid: "key-1" });
  expect(parsed()[0]).toMatchObject({ event: "key_cache_stale", kid: "key-1" });
});

test("screening fields are written only in their allowed shapes", () => {
  const { log, parsed } = capture();
  log.info({
    requestId: "req-12345678",
    event: "classified",
    dataClasses: ["internal", "restricted"],
    dataClassSource: "detector",
    safety: "flagged",
    safetyCategories: ["prompt_injection"],
    complexity: "high",
    complexityNear: true,
    screenFailure: "oversize",
    scanMs: 1.234,
    flagSource: "model",
    modelMs: 42.567,
    modelFailure: "timeout",
  });
  expect(parsed()[0]).toMatchObject({
    dataClasses: ["internal", "restricted"],
    dataClassSource: "detector",
    safety: "flagged",
    safetyCategories: ["prompt_injection"],
    complexity: "high",
    complexityNear: true,
    screenFailure: "oversize",
    scanMs: 1.23,
    flagSource: "model",
    modelMs: 42.57,
    modelFailure: "timeout",
  });

  const marker = `SECRET-PROMPT-${randomUUID()}`;
  const bad = {
    requestId: "req-12345678",
    event: "model_flagged",
    dataClasses: [marker],
    safetyCategories: Array.from({ length: 17 }, (_, i) => `c${String(i)}`),
    dataClassSource: marker,
    safety: "maybe",
    complexity: "medium",
    complexityNear: "yes",
    screenFailure: marker,
    scanMs: -1,
    flagSource: "user",
    modelMs: Number.NaN,
    modelFailure: marker,
  } as unknown as Parameters<typeof log.info>[0];
  log.info(bad);
  const line = parsed()[1] ?? {};
  expect(JSON.stringify(line)).not.toContain(marker);
  expect(line).toMatchObject({ dataClasses: "invalid", safetyCategories: "invalid" });
  for (const field of [
    "dataClassSource",
    "safety",
    "complexity",
    "complexityNear",
    "screenFailure",
    "scanMs",
    "flagSource",
    "modelMs",
    "modelFailure",
  ]) {
    expect(line, field).not.toHaveProperty(field);
  }
});

test("a name list with a duplicate or a non-name is invalid as a whole", () => {
  const { log, parsed } = capture();
  for (const list of [["a", "a"], ["a", "B c"], ["a", 1], "a"]) {
    log.info({
      requestId: "req-12345678",
      event: "classified",
      dataClasses: list,
    } as unknown as Parameters<typeof log.info>[0]);
  }
  expect(parsed().map((line) => line.dataClasses)).toEqual([
    "invalid",
    "invalid",
    "invalid",
    "invalid",
  ]);
});

test("every screening event is allowed", () => {
  const { log, parsed } = capture();
  const events = [
    "classified",
    "safety_flagged",
    "safety_blocked",
    "model_checked",
    "model_flagged",
    "model_unavailable",
    "classifier_breaker_open",
    "classifier_breaker_closed",
  ] as const;
  for (const event of events) log.info({ requestId: "req-12345678", event });
  expect(parsed().map((line) => line.event)).toEqual([...events]);
});

describe("decide fields (M6 plan D2, D6, D7)", () => {
  test("a decision names every tier with its outcome, and the pin and full-tier outcomes", () => {
    const { log, parsed } = capture();
    log.info({
      requestId: "req-12345678",
      event: "route_decided",
      tier: "small",
      reason: "POLICY_CHEAPEST",
      tiers: { small: "chosen", large: "ranked_lower", frontier: "class", economy: "full" },
      complexityScore: 1,
      pin: "set",
      pinBroken: "upgraded",
      whenFull: "moved",
      cheaperHadRoom: true,
      capacityMs: 1.234,
      upstreamClass: "rate",
    });
    expect(parsed()[0]).toMatchObject({
      tiers: { small: "chosen", large: "ranked_lower", frontier: "class", economy: "full" },
      complexityScore: 1,
      pin: "set",
      pinBroken: "upgraded",
      whenFull: "moved",
      cheaperHadRoom: true,
      capacityMs: 1.23,
      upstreamClass: "rate",
    });
  });

  test("a tier map of the wrong shape is written as invalid; bad values are dropped", () => {
    const { log, parsed } = capture();
    const many = Object.fromEntries(
      Array.from({ length: 33 }, (_, i) => [`tier_${String(i)}`, "chosen"]),
    );
    for (const tiers of [
      { small: "SECRET-PROMPT-7f3a" },
      { "Bad Tier": "chosen" },
      many,
      ["small"],
      "small",
    ]) {
      log.info({
        requestId: "req-12345678",
        event: "route_decided",
        tiers,
        complexityScore: 9,
        pin: "sticky",
        upstreamClass: "SECRET",
      } as unknown as Parameters<typeof log.info>[0]);
    }
    for (const line of parsed()) {
      expect(line.tiers).toBe("invalid");
      expect(JSON.stringify(line)).not.toContain("SECRET");
      expect(line).not.toHaveProperty("complexityScore");
      expect(line).not.toHaveProperty("pin");
      expect(line).not.toHaveProperty("upstreamClass");
    }
  });

  test("the M6 events are named events", () => {
    const { log, parsed } = capture();
    for (const event of [
      "tier_breaker_open",
      "tier_breaker_closed",
      "gateway_breaker_open",
      "gateway_breaker_closed",
      "pin_broken",
      "session_ignored",
      "capacity_skipped",
    ] as const) {
      log.info({ requestId: "req-12345678", event });
    }
    expect(parsed().map((line) => line.event)).not.toContain("invalid");
  });
});

describe("provider attempts (M7, ADR 0026)", () => {
  test("a failed attempt logs its number, class and possible cost; dropped fields by name", () => {
    const { log, parsed } = capture();
    log.warn({
      requestId: "req-12345678",
      event: "attempt_failed",
      tier: "small",
      attempt: 2,
      upstreamClass: "account",
      unbilledMicro: 1200,
    });
    log.info({
      requestId: "req-12345678",
      event: "request_completed",
      attempts: 3,
      droppedFields: ["temperature", "top_p"],
    });
    expect(parsed()[0]).toMatchObject({
      event: "attempt_failed",
      attempt: 2,
      upstreamClass: "account",
      unbilledMicro: 1200,
    });
    expect(parsed()[1]).toMatchObject({ attempts: 3, droppedFields: ["temperature", "top_p"] });
  });

  test("anything but a known field name is written as invalid, and bad numbers are dropped", () => {
    const { log, parsed } = capture();
    log.info({
      requestId: "req-12345678",
      event: "request_completed",
      attempt: 0,
      attempts: 1.5,
      unbilledMicro: -1,
      droppedFields: ["SECRET-PROMPT-7f3a"],
    } as unknown as Parameters<typeof log.info>[0]);
    const line = parsed()[0] ?? {};
    expect(line.droppedFields).toBe("invalid");
    for (const field of ["attempt", "attempts", "unbilledMicro"]) {
      expect(line).not.toHaveProperty(field);
    }
  });
});

describe("output check fields (M8)", () => {
  test("a removed credential is logged as its format and a count", () => {
    const { log, parsed } = capture();
    log.warn({
      requestId: "req-12345678",
      event: "output_redacted",
      tier: "small",
      credentialFormat: "github_token",
      credentials: 2,
    });
    expect(parsed()[0]).toMatchObject({
      event: "output_redacted",
      credentialFormat: "github_token",
      credentials: 2,
    });
  });

  test("anything but a known format name is left out", () => {
    const { log, parsed } = capture();
    log.warn({
      requestId: "req-12345678",
      event: "output_redacted",
      credentialFormat: "SECRET-ANSWER-7f3a",
      credentials: 0,
    } as unknown as Parameters<typeof log.warn>[0]);
    expect(JSON.stringify(parsed()[0])).not.toContain("SECRET-ANSWER");
    expect(parsed()[0]).not.toHaveProperty("credentials");
  });
});
