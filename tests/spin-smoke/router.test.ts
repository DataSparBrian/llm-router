import { readFileSync } from "node:fs";
import { CHUNKS, startMockProvider, type MockProvider } from "@llm-router/mock-provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectorTable } from "../../packages/detect/test/fixtures.ts";
import {
  DEAD_QUOTA_VARIABLES,
  QUOTA_PASSWORD_MARKER,
  CLASSIFIER_TIMEOUT_MS,
  assertionVariables,
  classifierVariables,
  devToken,
  ledgerVariables,
  startFakeClassifier,
  startFakeLedger,
  startIssuer,
  startSpinApp,
  type SpinApp,
} from "./spin.ts";

const PROMPT_MARKER = "SECRET-PROMPT-7f3a";
const REQUEST_ID = "router-smoke-0001";
let mock: MockProvider;
let gateway: SpinApp;
let router: SpinApp;
let issuer: SpinApp;
let noLedger: SpinApp;
let ledger: Awaited<ReturnType<typeof startFakeLedger>>;
let classifier: Awaited<ReturnType<typeof startFakeClassifier>>;
let token: string;

beforeAll(async () => {
  mock = await startMockProvider({ port: 0, host: "127.0.0.1" });
  gateway = await startSpinApp("gateway", {
    tier_small_origin: mock.url,
    tier_large_origin: mock.url,
    tier_frontier_origin: mock.url,
    tier_economy_origin: mock.url,
    ...assertionVariables("gateway"),
  });
  issuer = await startIssuer();
  ledger = await startFakeLedger();
  classifier = await startFakeClassifier();
  const routerVariables = {
    ...classifierVariables(classifier.url),
    gateway_origin: gateway.url,
    issuer_origin: issuer.url,
    ...assertionVariables("router"),
    ...DEAD_QUOTA_VARIABLES,
  };
  router = await startSpinApp("router", {
    ...routerVariables,
    ...ledgerVariables(ledger.url),
  });
  // Nothing listens on port 1: every reserve fails to connect.
  noLedger = await startSpinApp(
    "router",
    { ...routerVariables, ...ledgerVariables("http://127.0.0.1:1") },
    "router-no-ledger",
  );
  token = await devToken(issuer.url);
}, 120_000);

afterAll(async () => {
  await router.stop();
  await noLedger.stop();
  await ledger.close();
  await classifier.close();
  await issuer.stop();
  await gateway.stop();
  await mock.close();
});

const chat = (body: Record<string, unknown>, url = router.url) =>
  fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": REQUEST_ID,
      authorization: `Bearer ${token}`,
    },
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

  it("refuses a missing or forged token before calling the gateway", async () => {
    const stats = async () =>
      ((await (await fetch(`${mock.url}/__control/stats`)).json()) as { chat_requests: number })
        .chat_requests;
    const before = await stats();
    const none = await fetch(`${router.url}/v1/chat/completions`, { method: "POST", body: "{}" });
    expect(none.status).toBe(401);
    expect(none.headers.get("x-llm-router-reason")).toBe("AUTH_REQUIRED");
    const [h, p] = token.split(".");
    const forged = await fetch(`${router.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${h ?? ""}.${p ?? ""}.${"A".repeat(86)}` },
      body: "{}",
    });
    expect(forged.status).toBe(401);
    expect(forged.headers.get("x-llm-router-reason")).toBe("TOKEN_INVALID");
    expect(await stats()).toBe(before);
  });

  it("fails open with no quota store: answers in Standard, logs the outage, then opens the breaker", async () => {
    const response = await chat({ stream: false });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-lane")).toBe("standard");
    await response.text();
    const lines = readFileSync(router.logFile, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual(
      expect.objectContaining({ event: "quota_store_unavailable", quotaFailure: "connect" }),
    );
    expect(lines).toContainEqual(expect.objectContaining({ event: "quota_breaker_open" }));
  });

  it("reserves before the call and settles before the stream's last byte", async () => {
    const before = ledger.calls.length;
    const response = await chat({ stream: true });
    expect(response.status).toBe(200);
    const text = await response.text();
    const closedAt = Date.now();
    const calls = ledger.calls.slice(before);
    expect(calls.map((c) => c.path.endsWith("/settle"))).toEqual([false, true]);
    // The mock reports usage (prompt: ceil(18 bytes / 4) = 5, completion 5 chunks); small costs
    // ceil((5 x 150,000 + 5 x 600,000) / 10^6) = 4.
    expect(calls[1]?.body).toMatchObject({ actualMicro: 4 });
    expect(calls[1]?.answeredAt).toBeLessThanOrEqual(closedAt);
    // The usage chunk the router asked for does not reach a client that did not ask for it.
    expect(text).not.toContain('"usage":{');
    expect(calls[0]?.body.reservationKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses a paid request 503 BUDGET_UNAVAILABLE when the ledger is unreachable", async () => {
    const started = Date.now();
    const response = await chat({ stream: false }, noLedger.url);
    expect(response.status).toBe(503);
    expect(response.headers.get("x-llm-router-reason")).toBe("BUDGET_UNAVAILABLE");
    expect(response.headers.get("retry-after")).toBe("2");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // Task 3's detector table, run by the built router (M5). The table tenant blocks on every
  // table detector, so a row that matches is refused 403 and a row that does not is served.
  it("runs the detector table inside the Spin runtime", async () => {
    const tableToken = await devToken(issuer.url, "dev-client-table");
    for (const row of detectorTable()) {
      const [first = "", user, ...stop] = row.texts;
      const body: Record<string, unknown> = {
        messages: [{ role: "user", content: `${PROMPT_MARKER} ${first}` }],
        stream: false,
      };
      if (user !== undefined) body.user = user;
      if (stop.length > 0) body.stop = stop;
      const response = await fetch(`${router.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": REQUEST_ID,
          authorization: `Bearer ${tableToken}`,
        },
        body: JSON.stringify(body),
      });
      const matched = row.classes.length + (row.categories?.length ?? 0) > 0;
      expect(response.status, row.name).toBe(matched ? 403 : 200);
      if (matched) expect(response.headers.get("x-llm-router-reason")).toBe("SAFETY_BLOCKED");
      await response.body?.cancel();
    }
  });

  // M5 Task 5, Step 1: the classifier call starts with the provider call and is still in flight
  // while the router relays the answer. The first byte is not delayed; the end waits for the
  // check, at most classifier_timeout_ms from its start (plan D10).
  for (const stream of [true, false]) {
    it(`keeps the model check in flight while relaying (stream: ${String(stream)})`, async () => {
      classifier.set({ delayMs: 300, dataClasses: ["internal"] });
      const before = classifier.calls.length;
      const started = Date.now();
      const response = await chat({ stream });
      const headersAt = Date.now();
      const text = await response.text();
      const endedAt = Date.now();
      expect(response.status).toBe(200);
      if (stream) {
        for (const chunk of CHUNKS) expect(text).toContain(`"content":"${chunk}"`);
        expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
      } else {
        expect(text).toContain(CHUNKS.join(""));
      }
      const call = classifier.calls[before];
      expect(call?.receivedAt).toBeDefined();
      expect(call?.body.texts).toEqual([PROMPT_MARKER]);
      // The check was in flight while the answer was relayed: its reply came after the headers
      // (stream) and the end of the answer came after its reply.
      if (stream) expect(headersAt).toBeLessThan(call?.answeredAt ?? 0);
      expect(endedAt).toBeGreaterThanOrEqual(call?.answeredAt ?? Infinity);
      expect(endedAt - started).toBeLessThan(CLASSIFIER_TIMEOUT_MS + 1_000);
    });
  }

  it("ends the answer at classifier_timeout_ms when the check is slower", async () => {
    classifier.set({ delayMs: 3_000, dataClasses: [] });
    const started = Date.now();
    const response = await chat({ stream: true });
    const text = await response.text();
    const elapsed = Date.now() - started;
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(CLASSIFIER_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(CLASSIFIER_TIMEOUT_MS + 1_000);
    classifier.set({ delayMs: 0 });
  });

  it("writes prompt-free, password-free logs in both apps", async () => {
    await router.stop();
    await gateway.stop();
    for (const app of [router, gateway]) {
      const log = readFileSync(app.logFile, "utf8");
      expect(log).toContain(`"requestId":"${REQUEST_ID}"`);
      expect(log).not.toContain(PROMPT_MARKER);
      expect(log).not.toContain(QUOTA_PASSWORD_MARKER);
      if (app === router) {
        expect(log).toContain('"event":"model_flagged"');
        expect(log).toContain('"modelFailure":"timeout"');
      }
    }
  });
});
