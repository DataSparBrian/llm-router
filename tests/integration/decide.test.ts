// M6 exit proof (docs/plans/2026-12-25-m6-decide-and-health.md, Task 6), against router-decide of
// scripts/stack-up.sh: its own site, with room for 20 requests on economy and 10 on large.
// Its breakers and counts are its own, so no other test's traffic changes what these see.
//
// dev-tenant-decide has no preference: a simple request ranks economy, small, large (cheapest
// first) and a complex one large, small, economy (most capable first).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { asAdmin } from "../redis/redis.ts";
import {
  PROMPT_MARKER,
  ROOT,
  ROUTER_DECIDE,
  ROUTER_NO_GATEWAY,
  armFault,
  eventually,
  failModel,
  logLines,
  metricValue,
  requestsByModel,
  token,
  warmKeys,
  withoutBreakerStore,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

const SITE = process.env.DECIDE_SITE_ID ?? "local-decide";
const ECONOMY_ROOM = 20; // DECIDE_TIER_MAX_IN_FLIGHT in scripts/stack-env.sh
const LARGE_ROOM = 10;
const OPEN_MS = 5_000; // TIER_HEALTH in apps/router/src/handler.ts
const TIERS = ["economy", "frontier", "large", "small"]; // every tier config/example.yaml names
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Line = Record<string, unknown>;
type Request = {
  client?: string;
  lane?: string;
  session?: string;
  complex?: boolean;
  text?: string;
  stream?: boolean;
  router?: string;
};
type Sent = {
  status: number;
  tier: string | null;
  reason: string | null;
  retryAfter: number;
  requestId: string;
};

// Six messages and a code block score 2, which is complex; one short message scores 0.
function messages(request: Request) {
  const content = `${PROMPT_MARKER} ${request.text ?? ""}`;
  if (request.complex !== true) return [{ role: "user", content }];
  return Array.from({ length: 6 }, () => ({ role: "user", content: `${content}\n\`\`\`x\`\`\`` }));
}

async function send(request: Request = {}): Promise<Sent> {
  const requestId = `decide-${randomUUID()}`;
  const response = await routerFetch(`${request.router ?? ROUTER_DECIDE}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await token(request.client ?? "dev-client-decide")}`,
      "x-request-id": requestId,
      ...(request.lane === undefined ? {} : { "x-llm-router-lane": request.lane }),
      ...(request.session === undefined ? {} : { "x-llm-router-session": request.session }),
    },
    body: JSON.stringify({
      messages: messages(request),
      max_tokens: 16,
      stream: request.stream === true,
    }),
  });
  await response.text();
  return {
    status: response.status,
    tier: response.headers.get("x-llm-router-tier"),
    reason: response.headers.get("x-llm-router-reason"),
    retryAfter: Number(response.headers.get("retry-after")),
    requestId,
  };
}

const events = (event: string, app = "router-decide") =>
  logLines(app).filter((line) => line.event === event);

// The router's lines for one request, once its last line is written.
async function linesOf(sent: Sent, app = "router-decide"): Promise<Line[]> {
  let lines: Line[] = [];
  await eventually(() => {
    lines = logLines(app).filter((line) => line.requestId === sent.requestId);
    return Promise.resolve(
      lines.some((line) => line.event === "request_completed" || line.event === "request_failed"),
    );
  }, 5_000);
  return lines;
}

// An error answer has no tier header, so the tier of a failed request is read here.
async function decisionOf(sent: Sent, app = "router-decide"): Promise<Line | undefined> {
  return (await linesOf(sent, app)).find((line) => line.event === "route_decided");
}

const largeCalls = async () => (await requestsByModel())["large-model"] ?? 0;

const slotsKey = (tier: string) => `site:${SITE}:tier:${tier}:inflight`;
const slotsHeld = (tier: string) => Number(asAdmin(["ZCARD", slotsKey(tier)]).output);

// Runs work while the tier already holds this many requests.
async function withSlotsTaken(tier: string, taken: number, work: () => Promise<void>) {
  const expiresMs = String(Date.now() + 60_000);
  const members = Array.from({ length: taken }, (_, i) => `seed-${String(i)}`);
  asAdmin(["ZADD", slotsKey(tier), ...members.flatMap((member) => [expiresMs, member])]);
  try {
    await work();
  } finally {
    asAdmin(["ZREM", slotsKey(tier), ...members]);
  }
}

const redis = (action: string) =>
  execFileSync(join(ROOT, "scripts", "redis.sh"), [action], { stdio: "pipe" });

// A test that fails must not leave a fault for the next one.
afterEach(async () => {
  for (const model of ["large-model", "economy-model"]) await failModel(model, 0);
});
afterAll(() => {
  redis("repair");
});

describe("tier health", () => {
  // A failing request moves to the next tier no costlier (ADR 0026), so its client gets an answer.
  const MOVED = { status: 200, tier: "small", reason: "MOVED_AFTER_FAILURE" };

  it("skips a failing tier after three failures, probes it once, and restores it", async () => {
    const session = randomUUID();
    expect(await send({ complex: true, session })).toMatchObject({ status: 200, tier: "large" });

    await failModel("large-model", 500);
    for (let i = 0; i < 3; i += 1) expect(await send({ complex: true })).toMatchObject(MOVED);
    let openedMs = Date.now();
    expect(events("tier_breaker_open").at(-1)).toMatchObject({
      tier: "large",
      upstreamClass: "server",
    });

    // While open: the next ranked tier serves, and the failing one receives nothing.
    let calls = await largeCalls();
    for (let i = 0; i < 3; i += 1) {
      const sent = await send({ complex: true });
      expect(sent).toMatchObject({ status: 200, tier: "small" });
      expect(await decisionOf(sent)).toMatchObject({
        tiers: { large: "unhealthy", small: "chosen", economy: "ranked_lower", frontier: "class" },
      });
    }
    const pinned = await send({ session });
    expect(pinned).toMatchObject({ status: 200, tier: "economy" });
    expect(await decisionOf(pinned)).toMatchObject({ pin: "broken", pinBroken: "unhealthy" });
    expect(await largeCalls()).toBe(calls);

    // After the open time one request probes it, once; the probe fails, so the tier is out again.
    await sleep(openedMs + OPEN_MS + 200 - Date.now());
    expect(await send({ complex: true })).toMatchObject(MOVED);
    openedMs = Date.now();
    calls += 1;
    const skipped = await send({ complex: true });
    expect(skipped).toMatchObject({ status: 200, tier: "small" });
    expect(skipped.reason).not.toBe(MOVED.reason);
    expect(await largeCalls()).toBe(calls);

    await failModel("large-model", 0);
    const restored = await eventually(
      async () => (await send({ complex: true })).tier === "large",
      OPEN_MS + 4_000,
    );
    expect(restored).toBe(true);
    expect(Date.now() - openedMs).toBeLessThan(7_500);
    expect(events("tier_breaker_closed").at(-1)).toMatchObject({ tier: "large" });

    const counted = await eventually(
      async () =>
        (await metricValue("llm_router_tier_breaker_events_total", {
          event: "tier_breaker_open",
          tier: "large",
          upstreamClass: "server",
        })) >= 2,
      20_000,
    );
    expect(counted).toBe(true);
  }, 60_000);

  it("cheapest tier down: refuses rather than bill more, but keeps a session on its own tier", async () => {
    const session = randomUUID();
    expect(await send({ session, complex: true })).toMatchObject({ status: 200, tier: "large" });
    await failModel("economy-model", 500);
    try {
      for (let i = 0; i < 3; i += 1) expect((await send()).status).toBe(502);
      expect(await send()).toMatchObject({
        status: 503,
        reason: "NO_HEALTHY_TIER",
        retryAfter: 5,
      });
      expect(await send({ complex: true })).toMatchObject({ status: 200, tier: "large" });
      expect(await send({ session })).toMatchObject({
        status: 200,
        tier: "large",
        reason: "SESSION_PIN",
      });
      expect(await send({ session: randomUUID() })).toMatchObject({ reason: "NO_HEALTHY_TIER" });
    } finally {
      await failModel("economy-model", 0);
    }
    expect(await eventually(async () => (await send()).status === 200, 10_000)).toBe(true);
  }, 30_000);

  it("a storm of provider 4xx answers opens nothing", async () => {
    const opened = events("tier_breaker_open").length;
    const calls = await largeCalls();
    await failModel("large-model", 400);
    try {
      for (let i = 0; i < 6; i += 1) expect((await send({ complex: true })).status).toBe(502);
    } finally {
      await failModel("large-model", 0);
    }
    expect(await largeCalls()).toBe(calls + 6);
    expect(events("tier_breaker_open")).toHaveLength(opened);
  });
});

describe("session pins", () => {
  it("holds, upgrades, survives a full tier, and breaks when a class removes its tier", async () => {
    const session = randomUUID();
    const step = async (request: Request, tier: string, decision: Line) => {
      const sent = await send({ ...request, session });
      expect(sent).toMatchObject({ status: 200, tier });
      expect(await decisionOf(sent)).toMatchObject(decision);
    };
    await step({}, "economy", { pin: "set", reason: "POLICY_CHEAPEST" });
    await step({}, "economy", { pin: "used", reason: "SESSION_PIN" });
    await step({ complex: true }, "large", { pin: "broken", pinBroken: "upgraded" });
    await step({}, "large", { pin: "used", reason: "SESSION_PIN" });
    await withSlotsTaken("large", LARGE_ROOM, async () => {
      await step({}, "economy", { pin: "kept", tiers: { large: "full", economy: "chosen" } });
    });
    await step({}, "large", { pin: "used" });
    await step({ text: "RSTR-123456" }, "small", { pin: "broken", pinBroken: "class" });
    await step({}, "small", { pin: "used" });
  });
});

describe("tier capacity by lane", () => {
  for (const [lane, limit] of [
    ["flex", 14],
    ["standard", 16],
    ["priority", 18],
    ["reserved", ECONOMY_ROOM],
  ] as const) {
    it(`${lane} is served up to ${String(limit)} of ${String(ECONOMY_ROOM)}, then refused`, async () => {
      await withSlotsTaken("economy", limit - 1, async () => {
        expect(await send({ lane })).toMatchObject({ status: 200, tier: "economy" });
        expect(slotsHeld("economy")).toBe(limit - 1); // its slot is released
      });
      await withSlotsTaken("economy", limit, async () => {
        const refused = await send({ lane });
        expect(refused).toMatchObject({ status: 503, reason: "LOAD_SHED" });
        expect(refused.retryAfter).toBeGreaterThanOrEqual(3);
        expect(refused.retryAfter).toBeLessThanOrEqual(8);
        // No other tier costs as little as the free one, so there was nowhere cheaper to go.
        expect(await decisionOf(refused)).toMatchObject({
          whenFull: "refused",
          cheaperHadRoom: false,
          tiers: { economy: "full" },
        });
        // The lanes above still have their share.
        if (lane !== "reserved") expect((await send({ lane: "reserved" })).status).toBe(200);
      });
    });
  }

  it("a full tier moves only a tenant that opted in, and says when a cheaper tier had room", async () => {
    const before = await metricValue("llm_router_decisions_total", { cheaperHadRoom: "true" });
    await withSlotsTaken("large", LARGE_ROOM, async () => {
      const refused = await send({ complex: true });
      expect(refused).toMatchObject({ status: 503, reason: "LOAD_SHED" });
      expect(await decisionOf(refused)).toMatchObject({
        whenFull: "refused",
        cheaperHadRoom: true,
      });
      const moved = await send({ client: "dev-client-cheaper" });
      expect(moved).toMatchObject({ status: 200, tier: "economy" });
      expect(await decisionOf(moved)).toMatchObject({
        whenFull: "moved",
        tiers: { large: "full", economy: "chosen" },
      });
    });
    const counted = await eventually(
      async () =>
        (await metricValue("llm_router_decisions_total", { cheaperHadRoom: "true" })) > before,
      20_000,
    );
    expect(counted).toBe(true);
  }, 30_000);

  it("gives every slot back after a burst, a broken stream included", async () => {
    await warmKeys();
    await armFault("mid-stream");
    const sent = await Promise.all(
      Array.from({ length: 20 }, (_, i) => send({ stream: true, complex: i % 4 === 0 })),
    );
    for (const { status } of sent) expect([200, 503]).toContain(status);
    expect(sent.filter(({ status }) => status === 200).length).toBeGreaterThan(0);
    await Promise.all(sent.map((one) => linesOf(one)));
    const empty = await eventually(
      () => Promise.resolve(slotsHeld("economy") === 0 && slotsHeld("large") === 0),
      5_000,
    );
    expect(empty).toBe(true);
  }, 30_000);
});

describe("failure modes", () => {
  it("quota store down: served uncounted and unpinned, Flex refused, then counted again", async () => {
    redis("stop");
    try {
      const sent = await send({ session: randomUUID() });
      expect(sent).toMatchObject({ status: 200, tier: "economy" });
      const lines = await linesOf(sent);
      expect(lines.map((line) => line.event)).toContain("capacity_skipped");
      expect(lines.find((line) => line.event === "route_decided")).toMatchObject({ pin: "error" });
      // The gate refuses Flex before decide sees it.
      expect(await send({ lane: "flex" })).toMatchObject({
        status: 503,
        reason: "QUOTA_UNAVAILABLE",
      });
    } finally {
      redis("repair");
    }
    const counted = await eventually(async () => {
      const lines = await linesOf(await send());
      return !lines.some((line) => line.event === "capacity_skipped");
    }, 15_000);
    expect(counted).toBe(true);
  }, 60_000);

  it("breaker store unavailable: every tier counts as healthy, and it is logged", async () => {
    const opened = events("tier_breaker_open").length;
    await failModel("large-model", 500);
    try {
      await withoutBreakerStore("router-decide", async () => {
        for (let i = 0; i < 5; i += 1) {
          const sent = await send({ complex: true });
          expect(sent).toMatchObject({ status: 200, reason: "MOVED_AFTER_FAILURE" });
          expect(await decisionOf(sent)).toMatchObject({ tier: "large" });
          const names = (await linesOf(sent)).map((line) => line.event);
          expect(names).toContain("health_store_error");
        }
      });
    } finally {
      await failModel("large-model", 0);
    }
    expect(events("tier_breaker_open")).toHaveLength(opened);
    const after = await send({ complex: true });
    expect(after).toMatchObject({ status: 200, tier: "large" });
    const names = (await linesOf(after)).map((line) => line.event);
    expect(names).not.toContain("health_store_error");
  }, 30_000);

  it("gateway unreachable: its own breaker opens and no tier's does", async () => {
    for (let i = 0; i < 4; i += 1) {
      const sent = await send({ router: ROUTER_NO_GATEWAY });
      expect(sent).toMatchObject({ status: 502, reason: "GATEWAY_UNAVAILABLE" });
      expect(await decisionOf(sent, "router-no-gateway")).toMatchObject({ tier: "economy" });
    }
    expect(events("gateway_breaker_open", "router-no-gateway").length).toBeGreaterThan(0);
    expect(events("tier_breaker_open", "router-no-gateway")).toHaveLength(0);
  });
});

it("every decision line names every configured tier", () => {
  const lines = events("route_decided");
  expect(lines.length).toBeGreaterThan(30);
  for (const line of lines) {
    expect(Object.keys(line.tiers as object).sort(), String(line.requestId)).toEqual(TIERS);
  }
});
