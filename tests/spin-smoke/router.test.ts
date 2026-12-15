import { readFileSync } from "node:fs";
import { CHUNKS, startMockProvider, type MockProvider } from "@llm-router/mock-provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSpinApp, type SpinApp } from "./spin.ts";

const PROMPT_MARKER = "SECRET-PROMPT-7f3a";
const REQUEST_ID = "router-smoke-0001";
let mock: MockProvider;
let gateway: SpinApp;
let router: SpinApp;

beforeAll(async () => {
  mock = await startMockProvider({ port: 0, host: "127.0.0.1" });
  gateway = await startSpinApp("gateway", {
    tier_small_origin: mock.url,
    tier_large_origin: mock.url,
    tier_frontier_origin: mock.url,
  });
  router = await startSpinApp("router", { gateway_origin: gateway.url });
}, 120_000);

afterAll(async () => {
  await router.stop();
  await gateway.stop();
  await mock.close();
});

const chat = (body: Record<string, unknown>) =>
  fetch(`${router.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": REQUEST_ID },
    body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }], ...body }),
  });

describe("router in front of the gateway under Spin", () => {
  it("streams the answer with the three router headers", async () => {
    const response = await chat({ stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(REQUEST_ID);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(response.headers.get("x-llm-router-reason")).toBe("STUB_DEFAULT_TIER");
    const text = await response.text();
    for (const chunk of CHUNKS) expect(text).toContain(`"content":"${chunk}"`);
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("returns one JSON body for stream:false", async () => {
    const response = await chat({ stream: false });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(CHUNKS.join(""));
  });

  it("passes the provider failure through as 502 UPSTREAM_ERROR", async () => {
    await fetch(`${mock.url}/__control/next-fault`, {
      method: "POST",
      body: JSON.stringify({ mode: "before-first-token" }),
    });
    const response = await chat({ stream: true });
    expect(response.status).toBe(502);
    expect(response.headers.get("x-llm-router-reason")).toBe("UPSTREAM_ERROR");
  });

  it("writes prompt-free logs in both apps", async () => {
    await router.stop();
    await gateway.stop();
    for (const app of [router, gateway]) {
      const log = readFileSync(app.logFile, "utf8");
      expect(log).toContain(`"requestId":"${REQUEST_ID}"`);
      expect(log).not.toContain(PROMPT_MARKER);
    }
  });
});
