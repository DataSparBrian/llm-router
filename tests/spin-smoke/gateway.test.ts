import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { importHmacKey, sha256Base64url, signAssertion } from "@llm-router/auth/assertion";
import { MAX_REQUEST_BODY_BYTES } from "@llm-router/contracts";
import { CHUNKS, startMockProvider, type MockProvider } from "@llm-router/mock-provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GATEWAY_AUDIENCE,
  REGION,
  assertionVariables,
  startSpinApp,
  type SpinApp,
} from "./spin.ts";

const PROMPT_MARKER = "SECRET-PROMPT-7f3a";
const PROVIDER_KEY = `test-${randomUUID()}`;
const REQUEST_ID = "smoke-test-0001";
// A made-up credential, built here so that none is written in this file.
const TOKEN = `ghp_${randomUUID().replaceAll("-", "")}aB3d`;
let mock: MockProvider;
let gateway: SpinApp;

beforeAll(async () => {
  mock = await startMockProvider({ port: 0, host: "127.0.0.1" });
  gateway = await startSpinApp("gateway", {
    tier_small_origin: mock.url,
    tier_large_origin: mock.url,
    tier_frontier_origin: mock.url,
    tier_economy_origin: mock.url,
    tier_frontier_key: PROVIDER_KEY,
    upstream_headers_timeout_ms: "1000",
    upstream_idle_timeout_ms: "2000",
    upstream_total_timeout_ms: "5000",
    ...assertionVariables("gateway"),
  });
}, 90_000);

afterAll(async () => {
  await gateway.stop();
  await mock.close();
});

// Signs the way the router does (ADR 0016), with the router's key from .stack/keys.
async function signedPost(path: string, body: string): Promise<Response> {
  const { assertion_kid: kid = "", assertion_key: key = "" } = assertionVariables("router");
  const bytes = new TextEncoder().encode(body);
  const assertion = await signAssertion(
    {
      method: "POST",
      pathAndQuery: path,
      requestId: REQUEST_ID,
      audience: GATEWAY_AUDIENCE,
      region: REGION,
      bodySha256: await sha256Base64url(bytes),
    },
    kid,
    await importHmacKey(new Uint8Array(Buffer.from(key, "base64url")), "sign"),
    Math.floor(Date.now() / 1000),
  );
  return fetch(`${gateway.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": REQUEST_ID,
      "x-llm-router-assertion": assertion,
    },
    body: bytes,
  });
}

const chatBody = (body: Record<string, unknown>) =>
  JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }], ...body });

const chat = (body: Record<string, unknown>, tier = "small") =>
  signedPost(`/v1/tiers/${tier}/chat/completions`, chatBody(body));

// The provider's next answer: this text in small pieces.
const armAnswer = (text: string, broken = false) =>
  fetch(`${mock.url}/__control/next-answer`, {
    method: "POST",
    body: JSON.stringify({ chunks: text.match(/[^]{1,7}/gu), broken }),
  });

const armFault = (mode: string) =>
  fetch(`${mock.url}/__control/next-fault`, { method: "POST", body: JSON.stringify({ mode }) });

describe("gateway under Spin", () => {
  it("answers /healthz", async () => {
    const response = await fetch(`${gateway.url}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("streams five chunks and [DONE] with the success headers", async () => {
    const response = await chat({ stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(REQUEST_ID);
    expect(response.headers.get("x-llm-router-reason")).toBe("FORWARDED");
    const text = await response.text();
    for (const chunk of CHUNKS) expect(text).toContain(`"content":"${chunk}"`);
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("returns one JSON body for stream:false", async () => {
    const response = await chat({ stream: false });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(CHUNKS.join(""));
  });

  // frontier speaks the Claude Messages API (config/example.yaml).
  it("translates a Claude stream: chunks, usage, [DONE] and the dropped fields", async () => {
    const body = { stream: true, max_tokens: 64, temperature: 0 };
    const response = await chat(body, "frontier");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-dropped")).toBe("temperature");
    const text = await response.text();
    for (const chunk of CHUNKS) expect(text).toContain(`"content":"${chunk}"`);
    expect(text).toContain(": started\n\n");
    expect(text).toContain(`"completion_tokens":${String(CHUNKS.length)}`);
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("translates a complete Claude answer", async () => {
    const response = await chat({ stream: false, max_tokens: 64 }, "frontier");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      object: "chat.completion",
      choices: [{ message: { content: CHUNKS.join("") }, finish_reason: "stop" }],
      usage: { completion_tokens: CHUNKS.length },
    });
  });

  it("ends a Claude stream with our error event when the provider is overloaded", async () => {
    await armFault("overloaded-event");
    const text = await (await chat({ stream: true, max_tokens: 64 }, "frontier")).text();
    expect(text).toContain('"code":"UPSTREAM_ERROR"');
    expect(text).not.toContain("Overloaded");
    expect(text).not.toContain("[DONE]");
  });

  it("ends a stream broken by the provider with the SSE error event", async () => {
    await armFault("mid-stream");
    const text = await (await chat({ stream: true })).text();
    expect(text).toContain('"code":"UPSTREAM_ERROR"');
    expect(text).not.toContain("[DONE]");
  });

  // ADR 0030: the check in front of the gateway, for both adapters, streamed and complete.
  it("removes a credential from every kind of answer", async () => {
    for (const tier of ["small", "frontier"]) {
      for (const stream of [true, false]) {
        await armAnswer(`the key is ${TOKEN}, keep it`);
        const text = await (await chat({ stream, max_tokens: 64 }, tier)).text();
        expect(text).toContain("[credential removed]");
        expect(text).not.toContain(TOKEN.slice(0, 12));
      }
    }
  });

  it("ends a stream it cannot check with INTERNAL_ERROR", async () => {
    await armAnswer("text", true);
    const text = await (await chat({ stream: true })).text();
    expect(text).toContain('"code":"INTERNAL_ERROR"');
    expect(text).not.toContain("not json");
  });

  it("returns 404 UNKNOWN_TIER for an unconfigured tier", async () => {
    const response = await chat({ stream: true }, "missing");
    expect(response.status).toBe(404);
    expect(response.headers.get("x-llm-router-reason")).toBe("UNKNOWN_TIER");
  });

  it("refuses an unsigned request with 401 ASSERTION_INVALID, before the tier lookup", async () => {
    for (const tier of ["small", "missing"]) {
      const response = await fetch(`${gateway.url}/v1/tiers/${tier}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: chatBody({ stream: true }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("x-llm-router-reason")).toBe("ASSERTION_INVALID");
    }
  });

  it("returns 413 BODY_TOO_LARGE for a body over the limit", async () => {
    const response = await signedPost(
      "/v1/tiers/small/chat/completions",
      " ".repeat(MAX_REQUEST_BODY_BYTES + 1),
    );
    expect(response.status).toBe(413);
    expect(response.headers.get("x-llm-router-reason")).toBe("BODY_TOO_LARGE");
  });

  it("writes log lines without the prompt", async () => {
    await gateway.stop();
    const log = readFileSync(gateway.logFile, "utf8");
    expect(log).toContain(`"requestId":"${REQUEST_ID}","event":"request_completed"`);
    expect(log).not.toContain(PROMPT_MARKER);
    expect(log).not.toContain(PROVIDER_KEY);
    expect(log).toContain('"event":"output_redacted"');
    expect(log).not.toContain(TOKEN.slice(0, 12));
  });
});
