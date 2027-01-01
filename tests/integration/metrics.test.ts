// Metrics through the OpenTelemetry Collector (plan D6, M3 Task 5): the router's log lines become
// counts by event, reason and lane, and its quota call time becomes a histogram.
import { randomUUID } from "node:crypto";
import { DECISION_YES_MARKER } from "@llm-router/mock-provider";
import { describe, expect, it } from "vitest";
import {
  PROMPT_MARKER,
  ROUTER,
  ROUTER_DECIDE,
  eventually,
  metricValue,
  requestToken,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

const RATE_LIMITED = { event: "request_failed", reason: "RATE_LIMITED", job: "llm-router-edge" };

async function burstRequest(token: string): Promise<number> {
  const response = await routerFetch(`${ROUTER}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
  });
  await response.text();
  return response.status;
}

describe("metrics", () => {
  it("counts one more RATE_LIMITED after one 429, and records the quota call time", async () => {
    // dev-client-burst's tenant allows 5 requests per minute; its bucket holds one.
    const token = await requestToken("dev-client-burst");
    const before = await metricValue("llm_router_log_events_total", RATE_LIMITED);
    let status = 0;
    for (let i = 0; i < 3 && status !== 429; i += 1) status = await burstRequest(token);
    expect(status).toBe(429);
    const counted = await eventually(
      async () => (await metricValue("llm_router_log_events_total", RATE_LIMITED)) === before + 1,
      20_000,
    );
    expect(counted).toBe(true);
    expect(
      await metricValue("llm_router_quota_call_duration_milliseconds_count", {
        job: "llm-router-edge",
      }),
    ).toBeGreaterThan(0);
  });

  it("labels router lines with their lane, and lines without one as none", async () => {
    expect(await metricValue("llm_router_log_events_total", { lane: "standard" })).toBeGreaterThan(
      0,
    );
    expect(
      await metricValue("llm_router_log_events_total", { event: "request_received", lane: "none" }),
    ).toBeGreaterThan(0);
  });
});

describe("M5 metrics", () => {
  it("counts screening and model-check events and records both histograms", async () => {
    const token = await requestToken("dev-client-a");
    const flaggedBefore = await metricValue("llm_router_log_events_total", {
      event: "model_flagged",
    });
    // The mock's decision endpoint answers yes to every check for text with this marker.
    const response = await routerFetch(`${ROUTER}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        messages: [{ role: "user", content: `${PROMPT_MARKER} ${DECISION_YES_MARKER}` }],
      }),
    });
    await response.text();
    expect(response.status).toBe(200);
    const counted = await eventually(
      async () =>
        (await metricValue("llm_router_log_events_total", { event: "model_flagged" })) >
        flaggedBefore,
      20_000,
    );
    expect(counted).toBe(true);
    expect(
      await metricValue("llm_router_log_events_total", { event: "classified", safety: "clear" }),
    ).toBeGreaterThan(0);
    expect(
      await metricValue("llm_router_scan_duration_milliseconds_count", { job: "llm-router-edge" }),
    ).toBeGreaterThan(0);
    expect(
      await metricValue("llm_router_model_call_duration_milliseconds_count", {
        job: "llm-router-edge",
      }),
    ).toBeGreaterThan(0);
  });
});

describe("M6 metrics", () => {
  it("counts a decision by tier, pin and complexity score, and every tier's outcome", async () => {
    const decision = {
      tier: "economy",
      reason: "POLICY_CHEAPEST",
      pin: "set",
      complexityScore: "0",
    };
    const outcomes = { tier_economy: "chosen", tier_small: "ranked_lower", tier_frontier: "class" };
    const counts = async () => [
      await metricValue("llm_router_decisions_total", decision),
      await metricValue("llm_router_tier_outcomes_total", outcomes),
    ];
    const before = await counts();
    const response = await routerFetch(`${ROUTER_DECIDE}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await requestToken("dev-client-decide")}`,
        "x-llm-router-session": randomUUID(),
      },
      body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
    });
    await response.text();
    expect(response.status).toBe(200);
    const counted = await eventually(
      async () => (await counts()).every((count, i) => count === (before[i] ?? 0) + 1),
      20_000,
    );
    expect(counted).toBe(true);
  }, 30_000);
});
