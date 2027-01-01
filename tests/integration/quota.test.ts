// M3 exit proof (docs/plans/2026-12-16-m3-quotas-and-lanes.md, Task 6), against the stack from
// scripts/stack-up.sh and the containers in deploy/local/compose.yaml. The failure drills break
// the quota store with scripts/redis.sh; afterAll repairs whatever is left broken.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { asAdmin } from "../redis/redis.ts";
import {
  PROMPT_MARKER,
  ROOT,
  ROUTER,
  eventually,
  logLines,
  metricValue,
  requestToken,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

const SITE = process.env.SITE_ID ?? "local-a";
const SITE_CAPACITY = Number(process.env.SITE_MAX_IN_FLIGHT ?? "100");
const PROXY_TIMEOUT_MS = 250; // op_timeout in deploy/local/envoy.yaml
const BREAKER_OPEN_MS = 5_000; // BREAKER in apps/router/src/handler.ts
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function redis(action: string): void {
  execFileSync(join(ROOT, "scripts", "redis.sh"), [action], { stdio: "pipe" });
}

afterAll(() => {
  redis("repair");
});

type Sent = {
  status: number;
  lane: string | null;
  reason: string | null;
  retryAfter: string | null;
  ms: number;
  requestId: string;
};

const tokens = new Map<string, Promise<string>>();
function tokenFor(client: string): Promise<string> {
  let pending = tokens.get(client);
  if (pending === undefined) {
    pending = requestToken(client);
    tokens.set(client, pending);
  }
  return pending;
}

async function send(client: string, lane?: string, idempotencyKey?: string): Promise<Sent> {
  const requestId = `quota-${randomUUID()}`;
  const started = performance.now();
  const response = await routerFetch(`${ROUTER}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await tokenFor(client)}`,
      "x-request-id": requestId,
      ...(lane === undefined ? {} : { "x-llm-router-lane": lane }),
      ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
    },
    body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
  });
  await response.text();
  return {
    status: response.status,
    lane: response.headers.get("x-llm-router-lane"),
    reason: response.headers.get("x-llm-router-reason"),
    retryAfter: response.headers.get("retry-after"),
    ms: performance.now() - started,
    requestId,
  };
}

// The router's log lines for one request, once its final line is written.
async function linesOf(requestId: string): Promise<Record<string, unknown>[]> {
  let lines: Record<string, unknown>[] = [];
  await eventually(async () => {
    lines = logLines("router").filter((line) => line.requestId === requestId);
    return Promise.resolve(
      lines.some((line) => line.event === "request_completed" || line.event === "request_failed"),
    );
  }, 5_000);
  return lines;
}
const count = (event: string) => logLines("router").filter((line) => line.event === event).length;
const events = (lines: Record<string, unknown>[]) => lines.map((line) => line.event);
const decided = (lines: Record<string, unknown>[]) =>
  lines.find((line) => line.event === "route_decided" || line.event === "request_failed");

// Waits until the breaker has closed and a request goes through the store again.
async function storeInUse(): Promise<void> {
  const ok = await eventually(async () => {
    const sent = await send("dev-client-std");
    const lines = await linesOf(sent.requestId);
    return (
      typeof decided(lines)?.quotaMs === "number" && !events(lines).includes("quota_breaker_open")
    );
  }, BREAKER_OPEN_MS + 10_000);
  expect(ok).toBe(true);
}

describe("quotas and lanes (exit proof)", () => {
  it("refuses a burst with 429 and Retry-After, and admits again after that wait", async () => {
    // dev-tenant-burst allows 5 requests a minute; its bucket holds one.
    let refused: Sent | undefined;
    for (let i = 0; i < 3 && refused === undefined; i += 1) {
      const sent = await send("dev-client-burst");
      if (sent.status === 429) refused = sent;
    }
    expect(refused).toMatchObject({ status: 429, reason: "RATE_LIMITED", lane: "standard" });
    const wait = Number(refused?.retryAfter);
    expect(wait).toBeGreaterThanOrEqual(1);
    await sleep(wait * 1000 + 200);
    expect((await send("dev-client-burst")).status).toBe(200);
  }, 40_000);

  it("answers an idempotency key once, frees it after a refusal, and never logs it", async () => {
    const key = randomUUID();
    const first = await send("dev-client-std", undefined, key);
    const second = await send("dev-client-std", undefined, key);
    expect(first.status).toBe(200);
    expect(second).toMatchObject({ status: 409, reason: "IDEMPOTENCY_ANSWERED" });
    expect(events(await linesOf(second.requestId))).not.toContain("upstream_started");

    // dev-tenant-burst's bucket is empty after at most two requests; its refused key works later.
    let refusedKey = "";
    let refused: Sent | undefined;
    for (let i = 0; i < 3 && refused === undefined; i += 1) {
      refusedKey = randomUUID();
      const sent = await send("dev-client-burst", undefined, refusedKey);
      if (sent.status === 429) refused = sent;
    }
    expect(refused).toMatchObject({ status: 429, reason: "RATE_LIMITED" });
    await sleep(Number(refused?.retryAfter) * 1000 + 200);
    expect((await send("dev-client-burst", undefined, refusedKey)).status).toBe(200);
    expect(JSON.stringify(logLines("router"))).not.toContain(key);
  }, 40_000);

  it("runs untagged and unentitled requests in Standard, and an entitled Priority request in Priority", async () => {
    const untagged = await send("dev-client-std");
    const unentitled = await send("dev-client-std", "priority");
    const entitled = await send("dev-client-a", "priority");
    expect([untagged, unentitled, entitled].map((s) => [s.status, s.lane])).toEqual([
      [200, "standard"],
      [200, "standard"],
      [200, "priority"],
    ]);
    expect(decided(await linesOf(unentitled.requestId))).toMatchObject({
      lane: "standard",
      laneRequested: "priority",
    });
  });

  it("sheds Flex with 503 LOAD_SHED above 70% site load, and still admits Priority", async () => {
    const key = `site:${SITE}:inflight`;
    const nowMs = Number(asAdmin(["TIME"]).output.split("\n")[0]) * 1000;
    const seeded = Array.from(
      { length: Math.ceil(SITE_CAPACITY * 0.75) },
      (_, i) => `seed-${String(i)}`,
    );
    asAdmin(["ZADD", key, ...seeded.flatMap((member) => [String(nowMs + 60_000), member])]);
    try {
      const flex = await send("dev-client-flex", "flex");
      expect(flex).toMatchObject({
        status: 503,
        reason: "LOAD_SHED",
        retryAfter: "5",
        lane: "flex",
      });
      const priority = await send("dev-client-a", "priority");
      expect(priority).toMatchObject({ status: 200, lane: "priority" });
    } finally {
      asAdmin(["ZREM", key, ...seeded]);
    }
  });
});

describe("quota store failures (fail open except Flex and Batch, circuit breaker)", () => {
  for (const [breakIt, repairIt] of [
    ["stop", "start"],
    ["black-hole", "restore"],
    ["pause", "resume"],
  ] as const) {
    it(`Redis ${breakIt}: three requests wait at most the proxy timeout, then the breaker skips the store`, async () => {
      await storeInUse();
      const closedBefore = count("quota_breaker_closed");
      redis(breakIt);
      try {
        const sent: Sent[] = [];
        for (let i = 0; i < 5; i += 1) sent.push(await send("dev-client-std"));
        expect(sent.map((s) => s.status)).toEqual([200, 200, 200, 200, 200]);
        const lines = await Promise.all(sent.map((s) => linesOf(s.requestId)));
        for (const [i, requestLines] of lines.slice(0, 3).entries()) {
          const outage = requestLines.find((line) => line.event === "quota_store_unavailable");
          expect(outage?.quotaFailure, `request ${String(i + 1)}`).toMatch(/^(slow|connect)$/u);
          expect(Number(outage?.quotaMs)).toBeLessThan(PROXY_TIMEOUT_MS * 2);
        }
        expect(events(lines[2] ?? [])).toContain("quota_breaker_open");
        for (const requestLines of lines.slice(3)) {
          expect(events(requestLines)).toContain("quota_breaker_open");
          expect(events(requestLines)).not.toContain("quota_store_unavailable");
          expect(decided(requestLines)).not.toHaveProperty("quotaMs");
        }
        // Flex must not run without limits: refused while the breaker is open.
        expect(await send("dev-client-flex", "flex")).toMatchObject({
          status: 503,
          lane: "flex",
          reason: "QUOTA_UNAVAILABLE",
          retryAfter: "2",
        });
      } finally {
        redis(repairIt);
      }
      // One probe after openMs closes the breaker; limits apply again.
      await storeInUse();
      expect(count("quota_breaker_closed")).toBe(closedBefore + 1);
    }, 60_000);
  }

  it("a wrong proxy password is a defect: admitted, logged as auth, breaker stays closed", async () => {
    await storeInUse();
    const AUTH = { event: "quota_store_unavailable", quotaFailure: "auth" };
    const authBefore = await metricValue("llm_router_log_events_total", AUTH);
    redis("wrong-password");
    try {
      const sent: Sent[] = [];
      for (let i = 0; i < 5; i += 1) sent.push(await send("dev-client-std"));
      expect(sent.map((s) => s.status)).toEqual([200, 200, 200, 200, 200]);
      for (const s of sent) {
        const requestLines = await linesOf(s.requestId);
        expect(requestLines).toContainEqual(
          expect.objectContaining({ event: "quota_store_unavailable", quotaFailure: "auth" }),
        );
        expect(events(requestLines)).not.toContain("quota_breaker_open");
      }
      // The class reaches the metrics, so an operator can alert on it.
      const counted = await eventually(
        async () => (await metricValue("llm_router_log_events_total", AUTH)) >= authBefore + 5,
        20_000,
      );
      expect(counted).toBe(true);
    } finally {
      redis("right-password");
    }
  }, 60_000);
});
