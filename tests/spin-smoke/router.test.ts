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
import { HOST_DOMAIN, routerFetch, tenantHost } from "../support/router-fetch.ts";

const PROMPT_MARKER = "SECRET-PROMPT-7f3a";
const REQUEST_ID = "router-smoke-0001";
let mock: MockProvider;
let gateway: SpinApp;
let router: SpinApp;
let issuer: SpinApp;
let noLedger: SpinApp;
let noGateway: SpinApp;
let noClassifier: SpinApp;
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
    host_domain: HOST_DOMAIN,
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
  // Nothing listens on port 1: the gateway call fails to connect while the model check is in
  // flight (found in M5 Task 5: the runtime then ended the request without an answer).
  noGateway = await startSpinApp(
    "router",
    { ...routerVariables, gateway_origin: "http://127.0.0.1:1", ...ledgerVariables(ledger.url) },
    "router-no-gateway",
  );
  // Nothing listens on port 1: every model check fails to connect.
  noClassifier = await startSpinApp(
    "router",
    { ...routerVariables, classifier_origin: "http://127.0.0.1:1", ...ledgerVariables(ledger.url) },
    "router-no-classifier",
  );
  token = await devToken(issuer.url);
}, 120_000);

afterAll(async () => {
  await router.stop();
  await noLedger.stop();
  await noGateway.stop();
  await noClassifier.stop();
  await ledger.close();
  await classifier.close();
  await issuer.stop();
  await gateway.stop();
  await mock.close();
});

const chat = (
  body: Record<string, unknown>,
  url = router.url,
  headers: Record<string, string> = {},
) =>
  routerFetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": REQUEST_ID,
      authorization: `Bearer ${token}`,
      ...headers,
    },
    body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }], ...body }),
  });

// Every chat request the mock provider received.
async function chatRequests(): Promise<number> {
  const stats = await fetch(`${mock.url}/__control/stats`);
  return ((await stats.json()) as { chat_requests: number }).chat_requests;
}

// Makes the model behind the small tier answer with this status until cleared with 0.
const modelFault = (status: number) =>
  fetch(`${mock.url}/__control/model-fault`, {
    method: "POST",
    body: JSON.stringify({ model: "small-model", status }),
  });

describe("router in front of the gateway under Spin", () => {
  it("streams the answer with the three router headers", async () => {
    const response = await chat({ stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(REQUEST_ID);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(response.headers.get("x-llm-router-reason")).toBe("POLICY_CHEAPEST");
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

  // M7 Task 4 (ADR 0026), in the real runtime: the second call starts after the first has failed.
  it("calls the provider again when it fails before the answer starts", async () => {
    const cases = [
      { mode: "before-first-token", stream: true },
      { mode: "before-first-token", stream: false },
      { mode: "drop-before-headers", stream: true },
      { mode: "drop-before-headers", stream: false },
      { mode: "drop-before-content", stream: true },
    ];
    for (const { mode, stream } of cases) {
      const name = `${mode}, stream ${String(stream)}`;
      const before = await chatRequests();
      await fetch(`${mock.url}/__control/next-fault`, {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      const response = await chat({ stream });
      expect(response.status, name).toBe(200);
      const text = await response.text();
      expect(text, name).not.toContain("UPSTREAM_ERROR");
      expect(text.split("mock-0").length - 1, name).toBe(1); // one answer, not two
      expect(await chatRequests(), name).toBe(before + 2);
    }
  });

  it("passes a lasting provider failure through as 502 UPSTREAM_ERROR", async () => {
    await modelFault(503);
    try {
      const response = await chat({ stream: true });
      expect(response.status).toBe(502);
      expect(response.headers.get("x-llm-router-reason")).toBe("UPSTREAM_ERROR");
    } finally {
      await modelFault(0);
    }
  });

  // The decoder is the engine's own under Spin and ours in Node.js, so its strictness is checked
  // here too. The last character of a signature carries four unused bits, which must be zero.
  it("refuses a second spelling of a valid signature", async () => {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const respelled = token.slice(0, -1) + String(letters[letters.indexOf(token.slice(-1)) + 1]);
    const last = (text: string) => Buffer.from(text.split(".")[2] ?? "", "base64url");
    expect(last(respelled)).toEqual(last(token)); // the same 64 bytes to a lenient decoder
    const response = await chat({ stream: true }, router.url, {
      authorization: `Bearer ${respelled}`,
    });
    expect(response.status).toBe(401);
  });

  it("refuses a missing or forged token before calling the gateway", async () => {
    const before = await chatRequests();
    const none = await routerFetch(`${router.url}/v1/chat/completions`, {
      method: "POST",
      body: "{}",
    });
    expect(none.status).toBe(401);
    expect(none.headers.get("x-llm-router-reason")).toBe("AUTH_REQUIRED");
    const [h, p] = token.split(".");
    const forged = await routerFetch(`${router.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${h ?? ""}.${p ?? ""}.${"A".repeat(86)}` },
      body: "{}",
    });
    expect(forged.status).toBe(401);
    expect(forged.headers.get("x-llm-router-reason")).toBe("TOKEN_INVALID");
    expect(await chatRequests()).toBe(before);
  });

  // ADR 0031, in the real runtime: the name comes from the Host header and nothing else can change it.
  it("answers only on its own region's hostname and the token's tenant's label", async () => {
    const before = await chatRequests();
    const send = async (host: string, headers: Record<string, string> = {}) => {
      const response = await routerFetch(`${router.url}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
        host,
      });
      await response.text();
      return `${String(response.status)} ${response.headers.get("x-llm-router-reason") ?? ""}`;
    };
    const own = tenantHost("dev-tenant-a");
    const otherRegion = tenantHost("dev-tenant-a", "region-b");
    for (const host of [otherRegion, tenantHost("dev-tenant-std"), `${own}.`, "localhost"]) {
      expect(await send(host), host).toBe("421 MISDIRECTED_REQUEST");
    }
    const claims = { "x-forwarded-host": own, forwarded: `host=${own}`, "spin-full-url": own };
    expect(await send(otherRegion, claims)).toBe("421 MISDIRECTED_REQUEST");
    expect(await send(own, { "early-data": "1" })).toBe("425 EARLY_DATA_REFUSED");
    expect(await chatRequests()).toBe(before);
    expect(await send(`${own.toUpperCase()}:8443`)).toMatch(/^200 /);
    expect(readFileSync(router.logFile, "utf8")).not.toContain(own.split(".")[0]);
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

  it("refuses a request with an idempotency key when there is no quota store", async () => {
    const before = await chatRequests();
    const response = await chat({}, router.url, { "idempotency-key": "key-1" });
    expect(response.status).toBe(503);
    expect(response.headers.get("x-llm-router-reason")).toBe("IDEMPOTENCY_UNAVAILABLE");
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await chatRequests()).toBe(before);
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

  // On a reused connection a Spin server's second small write waits for an acknowledgement, which
  // held back the first event of an answer by about 40 ms (M7 Task 7; runtime-config.toml).
  it("opens a new connection for each outbound call", async () => {
    const connections = ledger.connections();
    const calls = ledger.calls.length;
    for (let i = 0; i < 2; i += 1) await (await chat({ stream: true })).text();
    expect(ledger.calls.length - calls).toBe(4); // a reserve and a settle each
    expect(ledger.connections() - connections).toBe(4);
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
      const response = await routerFetch(`${router.url}/v1/chat/completions`, {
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

  // M5 Task 5 (ADR 0022): the check runs after the answer and the settle, before the stream
  // closes. The first byte is not delayed; the end waits for the check, at most
  // classifier_timeout_ms from its start. Step 1 found that two calls in flight at once fail
  // whenever one cannot connect; the next two tests keep that from coming back.
  for (const stream of [true, false]) {
    it(`runs the model check before the answer ends (stream: ${String(stream)})`, async () => {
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
      // The headers came before the check's reply (stream), and the end of the answer after it.
      if (stream) expect(headersAt).toBeLessThan(call?.answeredAt ?? 0);
      expect(endedAt).toBeGreaterThanOrEqual(call?.answeredAt ?? Infinity);
      expect(endedAt - started).toBeLessThan(CLASSIFIER_TIMEOUT_MS + 1_000);
    });
  }

  it("answers 502 GATEWAY_UNAVAILABLE when the gateway is unreachable with the check on", async () => {
    for (const delayMs of [0, 300]) {
      classifier.set({ delayMs });
      for (const stream of [true, false]) {
        const response = await chat({ stream }, noGateway.url);
        expect(response.status, `delay ${String(delayMs)}, stream ${String(stream)}`).toBe(502);
        expect(response.headers.get("x-llm-router-reason")).toBe("GATEWAY_UNAVAILABLE");
      }
    }
    classifier.set({ delayMs: 0 });
  });

  it("ends a stream the provider breaks mid-way with the SSE error while the check is in flight", async () => {
    for (const mode of ["mid-stream", "before-first-token"]) {
      classifier.set({ delayMs: 300 });
      await fetch(`${mock.url}/__control/next-fault`, {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      const response = await chat({ stream: true });
      const text = await response.text();
      if (mode === "mid-stream") {
        expect(response.status).toBe(200);
        expect(text).toContain('"code":"UPSTREAM_ERROR"');
      } else {
        expect(response.status).toBe(200); // retried: the client never sees this one
        expect(text).toContain("mock-4");
      }
    }
    classifier.set({ delayMs: 0 });
  });

  it("serves the answer when the classifier cannot be reached", async () => {
    for (const stream of [true, false]) {
      const response = await chat({ stream }, noClassifier.url);
      expect(response.status, `stream ${String(stream)}`).toBe(200);
      expect(await response.text()).toContain("mock-4");
    }
  });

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

  // M6 Task 2: a tier down under Spin. The router's breaker store is its own (ownStores).
  it("takes a failing tier out after three failures, refuses while nothing is left, and puts it back after one probe", async () => {
    await modelFault(503);
    try {
      for (let i = 0; i < 3; i += 1) {
        const failed = await chat({ stream: true });
        expect(failed.status).toBe(502);
        expect(failed.headers.get("x-llm-router-reason")).toBe("UPSTREAM_ERROR");
      }
      // The stack's restricted class allows only small, so with small out nothing is left: the
      // router refuses without calling the gateway. (A move to a tier no costlier is in the
      // handler tests and the M6 integration test.)
      const before = await chatRequests();
      const refused = await chat({ stream: true });
      expect(refused.status).toBe(503);
      expect(refused.headers.get("x-llm-router-reason")).toBe("NO_HEALTHY_TIER");
      expect(refused.headers.get("retry-after")).toBe("5");
      expect(await chatRequests()).toBe(before);
    } finally {
      await modelFault(0);
    }
    await new Promise((resolve) => setTimeout(resolve, 5_200));
    const probe = await chat({ stream: true });
    expect(probe.headers.get("x-llm-router-tier")).toBe("small");
    await probe.text();
    const lines = readFileSync(router.logFile, "utf8");
    expect(lines).toContain('"event":"tier_breaker_open"');
    expect(lines).toContain('"event":"tier_breaker_closed"');
  }, 20_000);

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
