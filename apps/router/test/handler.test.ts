import { randomUUID } from "node:crypto";
import { compileDetectors } from "@llm-router/detect/detectors";
import {
  MAX_REQUEST_BODY_BYTES,
  createLogger,
  errorBody,
  sseErrorEvent,
} from "@llm-router/contracts";
import { BREAK, HANG, readText, scripted, type Step } from "@llm-router/spin-support/testing";
import { describe, expect, it, vi } from "vitest";
import type { RouterConfig } from "@llm-router/contracts";
import { handleRequest, type HandlerDeps } from "../src/handler.ts";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import {
  checkAssertion,
  checkAssertionHeader,
  importHmacKey,
  sha256Base64url,
} from "@llm-router/auth/assertion";
import {
  FakeRedis,
  MemoryStore,
  QUOTA_PASSWORD,
  ASSERTION_RAW,
  AUTH_VARIABLES,
  GATEWAY_AUDIENCE,
  LEDGER_ORIGIN,
  CLASSIFIER_ORIGIN,
  TOKEN,
  routerConfig,
  unvalidatedRouterConfig,
  seededStore,
} from "./helpers.ts";

const PROMPT = "SECRET-PROMPT-7f3a";
const CHAT = "http://router.test/v1/chat/completions";
const SSE_OK = ['data: {"choices":[{"delta":{"content":"mock-0 "}}]}\n\n', "data: [DONE]\n\n"];
const VALID = { messages: [{ role: "user", content: PROMPT }], stream: true };

const gatewaySse = (steps: Step[] = SSE_OK) =>
  new Response(scripted(steps).stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-llm-router-reason": "FORWARDED" },
  });

const gatewayError = (status: number, reason: string) =>
  new Response(JSON.stringify({ error: { code: reason, message: PROMPT } }), {
    status,
    headers: { "content-type": "application/json", "x-llm-router-reason": reason },
  });

type FetchCall = { url: string; init: RequestInit };
type LedgerCall = { path: string; body: Record<string, unknown>; headers: Headers };

// The region's ledger over HTTP: reserves answer `reserve` (in order, then reserved), settles 200.
type LedgerAnswer = Record<string, unknown> | "connect" | "timeout" | "unavailable" | "auth";
function ledgerResponse(answer: LedgerAnswer, status: number): Promise<Response> {
  if (answer === "connect") return Promise.reject(new TypeError("connection refused"));
  if (answer === "timeout") return new Promise(() => undefined);
  if (answer === "unavailable") return Promise.resolve(new Response("{}", { status: 503 }));
  if (answer === "auth") return Promise.resolve(new Response("{}", { status: 401 }));
  return Promise.resolve(Response.json(answer, { status }));
}

function setup(
  options: {
    respond?: () => Promise<Response>;
    variables?: Record<string, string>;
    config?: RouterConfig;
    store?: () => KeyStore;
    redis?: FakeRedis;
    breakerStore?: MemoryStore;
    reserve?: LedgerAnswer[];
    settle?: LedgerAnswer;
    classify?: () => Promise<Response>;
    random?: () => number;
  } = {},
) {
  const classifierCalls: FetchCall[] = [];
  const reserveAnswers = [...(options.reserve ?? [])];
  const ledgerCalls: LedgerCall[] = [];
  const lines: string[] = [];
  const redis = options.redis ?? new FakeRedis();
  const breakerStore = options.breakerStore ?? new MemoryStore();
  const calls: FetchCall[] = [];
  const variables: Record<string, string> = {
    ...AUTH_VARIABLES,
    ...(options.variables ?? {
      gateway_origin: "http://gateway.test:3001",
      gateway_headers_timeout_ms: "1000",
      gateway_idle_timeout_ms: "1000",
      gateway_total_timeout_ms: "1000",
    }),
  };
  const fetchStub = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const target = url instanceof Request ? url.url : url.toString();
    if (target.startsWith(CLASSIFIER_ORIGIN)) {
      classifierCalls.push({ url: target, init: init ?? {} });
      return options.classify
        ? options.classify()
        : Promise.resolve(
            Response.json({ complete: true, flags: { dataClasses: [], safetyCategories: [] } }),
          );
    }
    if (target.startsWith(LEDGER_ORIGIN)) {
      const path = target.slice(LEDGER_ORIGIN.length);
      const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<
        string,
        unknown
      >;
      ledgerCalls.push({ path, body, headers: new Headers(init?.headers) });
      if (path.endsWith("/settle")) {
        return ledgerResponse(options.settle ?? { settledMicro: body.actualMicro }, 200);
      }
      return ledgerResponse(
        reserveAnswers.shift() ?? { outcome: "reserved", month: "2026-12" },
        201,
      );
    }
    calls.push({ url: target, init: init ?? {} });
    return options.respond ? options.respond() : Promise.resolve(gatewaySse());
  });
  const config = options.config ?? routerConfig();
  const deps: HandlerDeps = {
    config,
    detectors: compileDetectors(config),
    getVariable: vi.fn((name: string) =>
      Object.hasOwn(variables, name) ? (variables[name] ?? null) : null,
    ),
    fetch: fetchStub,
    log: createLogger((line) => lines.push(line)),
    newId: () => "generated-id-0001",
    now: () => 0,
    openStore: options.store ?? seededStore,
    openBreakerStore: () => breakerStore,
    openRedis: redis.open,
    monotonicMs: () => 0,
    random: options.random ?? (() => 0),
  };
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const reserves = () => ledgerCalls.filter((c) => c.path === "/v1/reservations");
  const settles = () => ledgerCalls.filter((c) => c.path.endsWith("/settle"));
  return {
    deps,
    calls,
    lines,
    events,
    fetchStub,
    redis,
    breakerStore,
    ledgerCalls,
    reserves,
    settles,
    classifierCalls,
  };
}

const chat = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(CHAT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("x-llm-router-reason")).toBe(code);
  expect(response.headers.get("x-request-id")).toBe("generated-id-0001");
  expect(response.headers.has("x-llm-router-tier")).toBe(false);
  const text = await response.text();
  expect(text).not.toContain(PROMPT);
  expect(JSON.parse(text)).toEqual(errorBody(code as never, "generated-id-0001"));
}

describe("routing and health", () => {
  it("answers GET /healthz without reading any setting", async () => {
    const { deps } = setup();
    const response = await handleRequest(new Request("http://router.test/healthz"), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(deps.getVariable).not.toHaveBeenCalled();
  });

  it("returns 404 NOT_FOUND for an unknown path and 405 with Allow for a wrong method", async () => {
    const { deps } = setup();
    await expectError(
      await handleRequest(new Request("http://router.test/v1/models"), deps),
      404,
      "NOT_FOUND",
    );
    const wrongMethod = await handleRequest(new Request(CHAT), deps);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    await expectError(wrongMethod, 405, "METHOD_NOT_ALLOWED");
    const healthPost = await handleRequest(
      new Request("http://router.test/healthz", { method: "POST" }),
      deps,
    );
    expect(healthPost.headers.get("allow")).toBe("GET");
  });
});

describe("request validation", () => {
  it("returns 400 INVALID_REQUEST for bad JSON, schema violations and invalid UTF-8", async () => {
    const { deps, fetchStub } = setup();
    for (const body of ["{", "", { messages: [] }, { ...VALID, extra: PROMPT }]) {
      await expectError(await handleRequest(chat(body), deps), 400, "INVALID_REQUEST");
    }
    const binary = new Request(CHAT, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: new Uint8Array([0x7b, 0xff]),
    });
    await expectError(await handleRequest(binary, deps), 400, "INVALID_REQUEST");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("returns 413 BODY_TOO_LARGE just over MAX_REQUEST_BODY_BYTES and accepts exactly the limit", async () => {
    const { deps, calls } = setup();
    const json = JSON.stringify(VALID);
    const atLimit = json + " ".repeat(MAX_REQUEST_BODY_BYTES - json.length);
    const accepted = await handleRequest(chat(atLimit), deps);
    expect(accepted.status).toBe(200);
    await readText(accepted.body);
    await expectError(await handleRequest(chat(`${atLimit} `), deps), 413, "BODY_TOO_LARGE");
    expect(calls).toHaveLength(1);
  });
});

describe("configuration", () => {
  it("returns 500 CONFIG_INVALID for a missing or non-origin gateway_origin or a bad timeout", async () => {
    const variableSets = [
      {},
      { gateway_origin: "http://gateway.test:3001/v1" },
      { gateway_origin: "http://gateway.test:3001", gateway_idle_timeout_ms: "soon" },
    ];
    for (const variables of variableSets) {
      const { deps, fetchStub } = setup({ variables });
      await expectError(await handleRequest(chat(VALID), deps), 500, "CONFIG_INVALID");
      expect(fetchStub).not.toHaveBeenCalled();
    }
  });

  it("returns 503 NO_ALLOWED_TIER when the data class allows no tier", async () => {
    const config = unvalidatedRouterConfig({
      data_classes: { public: ["small"], internal: [], restricted: [] },
    });
    const { deps, fetchStub } = setup({ config });
    await expectError(await handleRequest(chat(VALID), deps), 503, "NO_ALLOWED_TIER");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("returns 500 INTERNAL_ERROR when something unexpected throws", async () => {
    const { deps } = setup();
    deps.getVariable = () => {
      throw new Error("host failure");
    };
    await expectError(await handleRequest(chat(VALID), deps), 500, "INTERNAL_ERROR");
  });
});

describe("calling the gateway", () => {
  it("posts the request to the chosen tier with the request id and streams the answer", async () => {
    const { deps, calls } = setup();
    const response = await handleRequest(chat(VALID, { "x-request-id": "client-id-0001" }), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("client-id-0001");
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(response.headers.get("x-llm-router-reason")).toBe("POLICY_TENANT_ORDER");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(await readText(response.body)).toBe(SSE_OK.join(""));
    expect(calls[0]?.url).toBe("http://gateway.test:3001/v1/tiers/small/chat/completions");
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("x-request-id")).toBe("client-id-0001");
    expect(headers.get("content-type")).toBe("application/json");
    const sent = calls[0]?.init.body;
    expect(sent).toBeInstanceOf(Uint8Array);
    // The router sets the output cap it charged for (M3 plan D4), since the request had none,
    // and always asks a stream for usage (M4 plan D6).
    expect(JSON.parse(new TextDecoder().decode(sent as Uint8Array))).toEqual({
      ...VALID,
      max_completion_tokens: 1024,
      stream_options: { include_usage: true },
    });
  });

  it("replaces an invalid inbound request id", async () => {
    const { deps, calls } = setup();
    const response = await handleRequest(chat(VALID, { "x-request-id": "short" }), deps);
    expect(response.headers.get("x-request-id")).toBe("generated-id-0001");
    await readText(response.body);
    expect(new Headers(calls[0]?.init.headers).get("x-request-id")).toBe("generated-id-0001");
  });

  it("returns one JSON body with the same headers for stream:false", async () => {
    const answer = JSON.stringify({ choices: [{ message: { content: "mock-0 mock-1" } }] });
    const { deps } = setup({ respond: () => Promise.resolve(new Response(answer)) });
    const response = await handleRequest(chat({ ...VALID, stream: false }), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(response.headers.get("x-llm-router-reason")).toBe("POLICY_TENANT_ORDER");
    expect(await response.text()).toBe(answer);
  });

  it("returns 502 GATEWAY_UNAVAILABLE when the gateway is unreachable or slow", async () => {
    const cases = [
      () => Promise.reject(new TypeError("connection refused")),
      () => new Promise<Response>(() => undefined),
    ];
    for (const respond of cases) {
      for (const stream of [true, false]) {
        const { deps } = setup({
          respond,
          variables: {
            gateway_origin: "http://gateway.test:3001",
            gateway_headers_timeout_ms: "30",
            gateway_total_timeout_ms: "30",
          },
        });
        const started = Date.now();
        await expectError(
          await handleRequest(chat({ ...VALID, stream }), deps),
          502,
          "GATEWAY_UNAVAILABLE",
        );
        expect(Date.now() - started).toBeLessThan(1000);
      }
    }
  });

  it("returns 502 GATEWAY_UNAVAILABLE when a stream:false body never finishes", async () => {
    const { deps } = setup({
      respond: () => Promise.resolve(new Response(scripted(['{"id":', HANG]).stream)),
      variables: { gateway_origin: "http://gateway.test:3001", gateway_total_timeout_ms: "30" },
    });
    await expectError(
      await handleRequest(chat({ ...VALID, stream: false }), deps),
      502,
      "GATEWAY_UNAVAILABLE",
    );
  });

  it("passes the gateway's 502 UPSTREAM_ERROR through, without the gateway's body", async () => {
    const { deps } = setup({ respond: () => Promise.resolve(gatewayError(502, "UPSTREAM_ERROR")) });
    await expectError(await handleRequest(chat(VALID), deps), 502, "UPSTREAM_ERROR");
  });

  it("passes the gateway's 400 UNSUPPORTED_REQUEST through, without the gateway's body", async () => {
    for (const stream of [true, false]) {
      const { deps, calls } = setup({
        respond: () => Promise.resolve(gatewayError(400, "UNSUPPORTED_REQUEST")),
      });
      const response = await handleRequest(chat({ ...VALID, stream }), deps);
      await expectError(response, 400, "UNSUPPORTED_REQUEST");
      expect(calls).toHaveLength(1);
    }
  });

  it("maps every other gateway failure to 502 GATEWAY_ERROR", async () => {
    const answers = [
      () => gatewayError(404, "UNKNOWN_TIER"),
      () => gatewayError(400, "INVALID_REQUEST"),
      () => gatewayError(500, "CONFIG_INVALID"),
      () => gatewayError(502, "SOMETHING_ELSE"),
      () => gatewayError(502, "UNSUPPORTED_REQUEST"), // not the status that reason has
      () => Response.json({ not: "a stream" }),
    ];
    for (const answer of answers) {
      const { deps } = setup({ respond: () => Promise.resolve(answer()) });
      await expectError(await handleRequest(chat(VALID), deps), 502, "GATEWAY_ERROR");
    }
    const { deps } = setup({ respond: () => Promise.resolve(new Response("not json")) });
    await expectError(
      await handleRequest(chat({ ...VALID, stream: false }), deps),
      502,
      "GATEWAY_ERROR",
    );
  });
});

describe("fields the provider refuses (ADR 0027)", () => {
  const answer = (stream: boolean, headers: Record<string, string>) => {
    const response = stream ? gatewaySse() : Response.json({ choices: [] });
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return Promise.resolve(response);
  };

  it("names the dropped fields to the client and in the log, known names only", async () => {
    for (const stream of [true, false]) {
      const { deps, events } = setup({
        respond: () => answer(stream, { "x-llm-router-dropped": `temperature,${PROMPT},user` }),
      });
      const response = await handleRequest(chat({ ...VALID, stream }), deps);
      await readText(response.body);
      expect(response.headers.get("x-llm-router-dropped")).toBe("temperature,user");
      expect(events().at(-1)).toMatchObject({
        event: "request_completed",
        droppedFields: ["temperature", "user"],
      });
    }
  });

  it("sends no header when nothing was dropped, or when the answer failed", async () => {
    const plain = setup();
    const served = await handleRequest(chat(VALID), plain.deps);
    await readText(served.body);
    expect(served.headers.has("x-llm-router-dropped")).toBe(false);
    expect(plain.events().at(-1)).not.toHaveProperty("droppedFields");

    const failedAnswer = gatewayError(502, "UPSTREAM_ERROR");
    failedAnswer.headers.set("x-llm-router-dropped", "user");
    const failed = setup({ respond: () => Promise.resolve(failedAnswer) });
    const response = await handleRequest(chat(VALID), failed.deps);
    expect(response.headers.has("x-llm-router-dropped")).toBe(false);
  });

  it("tells the gateway to refuse only for a tenant that asks for it", async () => {
    const sent = async (rule?: "drop" | "refuse") => {
      const { deps, calls } = setup({
        config: routerConfig({
          tenants: { "tenant-a": rule === undefined ? {} : { unsupported_fields: rule } },
        }),
      });
      await readText((await handleRequest(chat(VALID), deps)).body);
      return new Headers(calls[0]?.init.headers).get("x-llm-router-unsupported");
    };
    expect(await sent("refuse")).toBe("refuse");
    expect(await sent("drop")).toBeNull();
    expect(await sent()).toBeNull();
  });
});

describe("mid-stream failures", () => {
  it("passes the gateway's own error event through, adds nothing and logs the failure", async () => {
    const gatewayEvent = sseErrorEvent("UPSTREAM_ERROR", "generated-id-0001");
    const { deps, events } = setup({
      respond: () => Promise.resolve(gatewaySse([SSE_OK[0] ?? "", gatewayEvent])),
    });
    const text = await readText((await handleRequest(chat(VALID), deps)).body);
    expect(text).toBe(`${SSE_OK[0] ?? ""}${gatewayEvent}`);
    expect(events().at(-1)).toMatchObject({
      event: "request_failed",
      reason: "UPSTREAM_ERROR",
      status: 200,
    });
  });

  it("ends with a GATEWAY_UNAVAILABLE event when the gateway stream breaks or goes idle", async () => {
    for (const failure of [BREAK, HANG] as const) {
      const { deps, events } = setup({
        respond: () => Promise.resolve(gatewaySse([SSE_OK[0] ?? "", failure])),
        variables: { gateway_origin: "http://gateway.test:3001", gateway_idle_timeout_ms: "30" },
      });
      const text = await readText((await handleRequest(chat(VALID), deps)).body);
      expect(text).toBe(
        `${SSE_OK[0] ?? ""}${sseErrorEvent("GATEWAY_UNAVAILABLE", "generated-id-0001")}`,
      );
      expect(events().at(-1)).toMatchObject({
        event: "request_failed",
        reason: "GATEWAY_UNAVAILABLE",
      });
    }
  });
});

describe("logging", () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";

  it("logs received, decided, started and completed with the trace id", async () => {
    const { deps, events } = setup();
    const response = await handleRequest(
      chat(VALID, { traceparent: `00-${traceId}-00f067aa0ba902b7-01` }),
      deps,
    );
    await readText(response.body);
    expect(events().map((line) => line.event)).toEqual([
      "request_received",
      "classified",
      "reservation_created",
      "route_decided",
      "upstream_started",
      "usage_missing",
      "reservation_settled",
      "request_completed",
    ]);
    expect(events()[1]).toMatchObject({
      traceId,
      dataClasses: ["restricted"],
      dataClassSource: "baseline",
      safety: "clear",
      complexity: "low",
    });
    expect(events()[3]).toMatchObject({ traceId, tier: "small", reason: "POLICY_TENANT_ORDER" });
    expect(events()[7]).toMatchObject({
      status: 200,
      tier: "small",
      reason: "POLICY_TENANT_ORDER",
    });
  });

  it("never logs the prompt on any path", async () => {
    const respondents = [
      () => Promise.resolve(gatewaySse()),
      () => Promise.resolve(gatewayError(502, "UPSTREAM_ERROR")),
      () => Promise.resolve(gatewayError(404, "UNKNOWN_TIER")),
      () => Promise.reject(new Error(PROMPT)),
      () => Promise.resolve(gatewaySse([SSE_OK[0] ?? "", BREAK])),
    ];
    for (const respond of respondents) {
      for (const body of [
        VALID,
        { ...VALID, stream: false },
        { ...VALID, extra: PROMPT },
        `{"x":"${PROMPT}"`,
      ]) {
        const { deps, lines } = setup({ respond });
        await readText((await handleRequest(chat(body), deps)).body);
        expect(lines.join("\n")).not.toContain(PROMPT);
        expect(lines.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("signing gateway requests (ADR 0016)", () => {
  it("signs method, path, request id, audience, region and body so the gateway can verify", async () => {
    const { deps, calls } = setup();
    deps.now = () => 200_400; // 200 s: inside the token's lifetime and the key cache's freshness
    const response = await handleRequest(chat(VALID, { "x-request-id": "client-id-0001" }), deps);
    await readText(response.body);
    expect(calls).toHaveLength(1);
    const headers = new Headers(calls[0]?.init.headers);
    const header = checkAssertionHeader(headers.get("x-llm-router-assertion"), 200);
    expect(header).toMatchObject({ ok: true, parsed: { kid: "hmac-test-1", ts: 200 } });
    if (!header.ok) return;
    const verifyKey = await importHmacKey(ASSERTION_RAW, "verify");
    const input = {
      method: "POST",
      pathAndQuery: "/v1/tiers/small/chat/completions",
      requestId: "client-id-0001",
      audience: GATEWAY_AUDIENCE,
      region: "region-a",
      bodySha256: await sha256Base64url(calls[0]?.init.body as Uint8Array<ArrayBuffer>),
    };
    const keys = (kid: string) => Promise.resolve(kid === "hmac-test-1" ? verifyKey : undefined);
    expect(await checkAssertion(header.parsed, input, keys)).toEqual({ ok: true });
    // The same signature does not cover another region, audience or body.
    for (const changed of [
      { region: "region-b" },
      { audience: "other-gateway" },
      { bodySha256: await sha256Base64url(new TextEncoder().encode("{}")) },
    ]) {
      expect(await checkAssertion(header.parsed, { ...input, ...changed }, keys)).toEqual({
        ok: false,
        failure: "bad_signature",
      });
    }
  });

  it("maps a gateway 401 to 502 GATEWAY_ERROR, streaming or not", async () => {
    for (const stream of [true, false]) {
      const { deps } = setup({
        respond: () => Promise.resolve(gatewayError(401, "ASSERTION_INVALID")),
      });
      const response = await handleRequest(chat({ ...VALID, stream }), deps);
      expect(response.status).toBe(502);
      expect(response.headers.get("x-llm-router-reason")).toBe("GATEWAY_ERROR");
      expect(await response.json()).toEqual(errorBody("GATEWAY_ERROR", "generated-id-0001"));
    }
  });

  it("returns 500 CONFIG_INVALID for a missing, short or malformed signing setting", async () => {
    const short = Buffer.from(ASSERTION_RAW.subarray(0, 31)).toString("base64url");
    for (const change of [
      { assertion_key: short },
      { assertion_key: "not base64url" },
      { assertion_kid: "bad kid" },
      { gateway_audience: "" },
      { gateway_audience: "a\nb" },
    ]) {
      const { deps, fetchStub } = setup();
      const base = deps.getVariable;
      deps.getVariable = (name) =>
        Object.hasOwn(change, name)
          ? ((change as Record<string, string>)[name] ?? null)
          : base(name);
      const response = await handleRequest(chat(VALID), deps);
      expect(response.status).toBe(500);
      expect(response.headers.get("x-llm-router-reason")).toBe("CONFIG_INVALID");
      expect(fetchStub).not.toHaveBeenCalled();
    }
  });
});

describe("quotas and lanes (gate)", () => {
  const slotOf = (redis: FakeRedis, index = 0) => redis.admits[index]?.at(-1);
  const released = (redis: FakeRedis) => redis.releases.map((r) => r.at(-3));

  it("refuses 429 with Retry-After, the fixed body and the lane, without calling the gateway", async () => {
    const redis = new FakeRedis();
    redis.admitReply = [2, 7, 3];
    const { deps, calls, events } = setup({ redis });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(response.headers.get("x-llm-router-lane")).toBe("standard");
    await expectError(response, 429, "RATE_LIMITED");
    expect(calls).toHaveLength(0);
    expect(redis.releases).toHaveLength(0);
    expect(events().at(-1)).toMatchObject({
      event: "request_failed",
      reason: "RATE_LIMITED",
      lane: "standard",
      inFlight: 3,
      tenant: "tenant-a",
    });
  });

  it("refuses 503 LOAD_SHED with Retry-After 5", async () => {
    const redis = new FakeRedis();
    redis.admitReply = [3, 5, 95];
    const { deps, calls } = setup({ redis });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.headers.get("retry-after")).toBe("5");
    await expectError(response, 503, "LOAD_SHED");
    expect(calls).toHaveLength(0);
  });

  it("admits when the store is unavailable, logs the class, and labels the response", async () => {
    const redis = new FakeRedis();
    redis.openError = new Error(`connect redis://:${QUOTA_PASSWORD}@127.0.0.1:6380 refused`);
    const { deps, calls, events, lines } = setup({ redis });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-lane")).toBe("standard");
    await readText(response.body);
    expect(calls).toHaveLength(1);
    expect(events()).toContainEqual(
      expect.objectContaining({ event: "quota_store_unavailable", quotaFailure: "connect" }),
    );
    expect(lines.join("\n")).not.toContain("SECRET-proxy");
    expect(lines.join("\n")).not.toContain(encodeURIComponent(QUOTA_PASSWORD));
  });

  it("connects with the proxy password percent-encoded, and never logs it", async () => {
    const { deps, redis, lines } = setup();
    await readText((await handleRequest(chat(VALID), deps)).body);
    expect(redis.urls[0]).toBe(`redis://:${encodeURIComponent(QUOTA_PASSWORD)}@127.0.0.1:6380`);
    expect(lines.join("\n")).not.toContain("SECRET-proxy");
  });

  it("breaker open: no store call, admitted, quota_breaker_open logged", async () => {
    const breakerStore = new MemoryStore();
    breakerStore.set("quota", JSON.stringify({ failures: 3, openedAtMs: 0 }));
    const { deps, redis, calls, events } = setup({ breakerStore });
    const response = await handleRequest(chat(VALID), deps);
    await readText(response.body);
    expect(response.status).toBe(200);
    expect(redis.urls).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(events()).toContainEqual(expect.objectContaining({ event: "quota_breaker_open" }));
  });

  it("refuses 503 QUOTA_UNAVAILABLE with Retry-After 2 when the lane must not run unmetered", async () => {
    const redis = new FakeRedis();
    redis.openError = new Error("connection refused");
    const base = routerConfig();
    const config = {
      ...base,
      quotas: { ...base.quotas, refuse_on_store_failure: ["standard" as const] },
    };
    const { deps, calls, events } = setup({ redis, config });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(response.headers.get("x-llm-router-lane")).toBe("standard");
    await expectError(response, 503, "QUOTA_UNAVAILABLE");
    expect(calls).toHaveLength(0);
    expect(events()).toContainEqual(
      expect.objectContaining({ event: "quota_store_unavailable", quotaFailure: "connect" }),
    );
  });

  it("an unentitled or invalid lane header runs Standard, with both fields logged", async () => {
    for (const [header, requested] of [
      ["priority", "priority"],
      ["Turbo", "invalid"],
    ] as const) {
      const { deps, events } = setup();
      const response = await handleRequest(chat(VALID, { "x-llm-router-lane": header }), deps);
      await readText(response.body);
      expect(response.headers.get("x-llm-router-lane")).toBe("standard");
      expect(events().find((e) => e.event === "route_decided")).toMatchObject({
        lane: "standard",
        laneRequested: requested,
      });
    }
  });

  it("releases the slot after a stream's last event", async () => {
    const { deps, redis } = setup();
    const response = await handleRequest(chat(VALID), deps);
    expect(redis.releases).toHaveLength(0); // still streaming
    expect(await readText(response.body)).toBe(SSE_OK.join(""));
    expect(released(redis)).toEqual([slotOf(redis)]);
  });

  it("releases the slot when the stream breaks or goes idle", async () => {
    for (const failure of [BREAK, HANG] as const) {
      const { deps, redis } = setup({
        respond: () => Promise.resolve(gatewaySse([SSE_OK[0] ?? "", failure])),
      });
      await readText((await handleRequest(chat(VALID), deps)).body);
      expect(released(redis)).toEqual([slotOf(redis)]);
    }
  });

  it("releases the slot for a complete answer and for a gateway error", async () => {
    for (const respond of [
      () => Promise.resolve(Response.json({ choices: [] })),
      () => Promise.resolve(gatewayError(502, "UPSTREAM_ERROR")),
    ]) {
      const { deps, redis } = setup({ respond });
      await handleRequest(chat({ ...VALID, stream: false }), deps);
      expect(released(redis)).toEqual([slotOf(redis)]);
    }
  });

  it("releases the slot when a later stage refuses (NO_ALLOWED_TIER)", async () => {
    const config = unvalidatedRouterConfig({
      data_classes: { public: ["small"], internal: [], restricted: [] },
      fallback_data_class: "restricted",
    });
    const { deps, redis, calls } = setup({ config });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.headers.get("x-llm-router-lane")).toBe("standard");
    await expectError(response, 503, "NO_ALLOWED_TIER");
    expect(calls).toHaveLength(0);
    expect(released(redis)).toEqual([slotOf(redis)]);
  });

  it("releases the slot when serving throws", async () => {
    const { deps, redis } = setup();
    const ledgerFetch = deps.fetch;
    deps.fetch = (url, init) => {
      const target = url instanceof Request ? url.url : url.toString();
      if (target.startsWith(LEDGER_ORIGIN)) return ledgerFetch(url, init);
      throw new Error("host failure");
    };
    await expectError(await handleRequest(chat(VALID), deps), 500, "INTERNAL_ERROR");
    expect(released(redis)).toEqual([slotOf(redis)]);
  });

  it("holds a stream's slot for stream_hold_ms and a complete request's for the total timeout", async () => {
    // A client that disconnects is not reported by Spin 4.3.1: the slot then expires at this time.
    const streaming = setup({
      variables: {
        gateway_origin: "http://gateway.test:3001",
        gateway_total_timeout_ms: "4000",
        stream_hold_ms: "90000",
      },
    });
    await readText((await handleRequest(chat(VALID), streaming.deps)).body);
    expect(streaming.redis.admits[0]?.[11]).toBe("90000");
    const complete = setup({
      variables: { gateway_origin: "http://gateway.test:3001", gateway_total_timeout_ms: "4000" },
      respond: () => Promise.resolve(Response.json({ choices: [] })),
    });
    await handleRequest(chat({ ...VALID, stream: false }), complete.deps);
    expect(complete.redis.admits[0]?.[11]).toBe("4000");
  });

  it("never reaches the gate for an unauthenticated request", async () => {
    const { deps, redis } = setup();
    const request = new Request(CHAT, { method: "POST", body: JSON.stringify(VALID) });
    await expectError(await handleRequest(request, deps), 401, "AUTH_REQUIRED");
    expect(redis.urls).toHaveLength(0);
  });

  it("refuses CONFIG_INVALID for a quota store that is not local, or missing site settings", async () => {
    for (const variables of [
      { quota_store_address: "redis://10.0.0.5:6379" },
      { quota_store_address: "rediss://127.0.0.1:6380" },
      { quota_store_password: "" },
      { site_id: "Site One" },
      { site_max_in_flight: "0" },
    ]) {
      const { deps, redis } = setup({
        variables: { gateway_origin: "http://gateway.test:3001", ...variables },
      });
      await expectError(await handleRequest(chat(VALID), deps), 500, "CONFIG_INVALID");
      expect(redis.urls).toHaveLength(0);
    }
  });
});

describe("budgets: reserve, settle and refund (M4)", () => {
  const usageChunk = (input: number, output: number) =>
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: input, completion_tokens: output } })}\n\n`;
  const SSE_USAGE = [SSE_OK[0] ?? "", usageChunk(10, 5), "data: [DONE]\n\n"];
  // small: 150,000 in / 600,000 out per million: 10 in and 5 out cost ceil(4.5) = 5.
  const USAGE_COST = 5;
  const SMALL_WORST_CASE = Math.ceil(
    ((Buffer.byteLength(PROMPT) + 8 + 256) * 150_000 + 1024 * 600_000) / 1_000_000,
  );
  const settled = (s: ReturnType<typeof setup>) => s.settles().map((c) => c.body.actualMicro);
  const refundOf = (redis: FakeRedis) => redis.releases.map((r) => Number(r.at(-2)));

  it("a free tier makes no ledger call", async () => {
    const config = routerConfig({
      data_classes: { public: ["economy"], internal: ["economy"], restricted: ["economy"] },
    });
    const s = setup({ config });
    const response = await handleRequest(chat(VALID), s.deps);
    await readText(response.body);
    expect(response.headers.get("x-llm-router-tier")).toBe("economy");
    expect(s.ledgerCalls).toHaveLength(0);
  });

  it("reserves signed for the ledger audience and region, and settles a stream at its usage", async () => {
    const s = setup({ respond: () => Promise.resolve(gatewaySse(SSE_USAGE)) });
    const response = await handleRequest(chat(VALID), s.deps);
    const text = await readText(response.body);
    const [reserve] = s.reserves();
    expect(reserve?.body).toMatchObject({ tenant: "tenant-a", amountMicro: SMALL_WORST_CASE });
    expect(reserve?.headers.get("x-llm-router-assertion")).toBeTruthy();
    const key = String(reserve?.body.reservationKey);
    expect(s.settles().map((c) => c.path)).toEqual([`/v1/reservations/${key}/settle`]);
    expect(s.settles()[0]?.body).toEqual({ tenant: "tenant-a", actualMicro: USAGE_COST });
    // The client did not ask for usage: the usage chunk is removed.
    expect(text).toBe(`${SSE_OK[0] ?? ""}data: [DONE]\n\n`);
    expect(s.events()).toContainEqual(
      expect.objectContaining({
        event: "reservation_settled",
        reservedMicro: SMALL_WORST_CASE,
        costMicro: USAGE_COST,
      }),
    );
  });

  it("keeps the usage chunk when the client asked for usage", async () => {
    const s = setup({ respond: () => Promise.resolve(gatewaySse(SSE_USAGE)) });
    const body = { ...VALID, stream_options: { include_usage: true } };
    const text = await readText((await handleRequest(chat(body), s.deps)).body);
    expect(text).toBe(SSE_USAGE.join(""));
  });

  it("settles stream:false at its usage", async () => {
    const answer = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    const s = setup({ respond: () => Promise.resolve(Response.json(answer)) });
    const response = await handleRequest(chat({ ...VALID, stream: false }), s.deps);
    expect(response.status).toBe(200);
    expect(settled(s)).toEqual([USAGE_COST]);
  });

  it("logs the output tokens the provider reported, when it did", async () => {
    const answer = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    const cases = [
      [VALID, () => gatewaySse(SSE_USAGE), true],
      [{ ...VALID, stream: false }, () => Response.json(answer), true],
      [VALID, () => gatewaySse(SSE_OK), false],
    ] as const;
    for (const [body, respond, reported] of cases) {
      const s = setup({ respond: () => Promise.resolve(respond()) });
      await readText((await handleRequest(chat(body), s.deps)).body);
      const line = s.events().find((event) => event.event === "request_completed");
      expect(line).toBeDefined();
      if (reported) expect(line).toMatchObject({ outputTokens: 5 });
      else expect(line).not.toHaveProperty("outputTokens");
    }
  });

  it("settles before the stream's last byte reaches the client", async () => {
    const order: string[] = [];
    const s = setup({ respond: () => Promise.resolve(gatewaySse(SSE_USAGE)) });
    const ledgerFetch = s.deps.fetch;
    s.deps.fetch = async (url, init) => {
      const response = await ledgerFetch(url, init);
      const target = url instanceof Request ? url.url : url.toString();
      if (target.endsWith("/settle")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("settled");
      }
      return response;
    };
    await readText((await handleRequest(chat(VALID), s.deps)).body);
    order.push("closed");
    expect(order).toEqual(["settled", "closed"]);
  });

  it("no usage: settles the reserved amount and logs usage_missing", async () => {
    const s = setup();
    await readText((await handleRequest(chat(VALID), s.deps)).body);
    expect(settled(s)).toEqual([SMALL_WORST_CASE]);
    expect(s.events()).toContainEqual(expect.objectContaining({ event: "usage_missing" }));
  });

  it("never sent (connection refused, or refused by the gateway before forwarding): settles 0", async () => {
    for (const respond of [
      () => Promise.reject(new TypeError("connection refused")),
      () => Promise.resolve(gatewayError(404, "UNKNOWN_TIER")),
      () => Promise.resolve(gatewayError(401, "ASSERTION_INVALID")),
      () => Promise.resolve(gatewayError(400, "UNSUPPORTED_REQUEST")),
    ]) {
      for (const stream of [true, false]) {
        const s = setup({ respond });
        const response = await handleRequest(chat({ ...VALID, stream }), s.deps);
        await response.text();
        expect(settled(s)).toEqual([0]);
      }
    }
  });

  it("a failure after the request was sent settles the reserved amount", async () => {
    for (const respond of [
      () => Promise.resolve(gatewayError(502, "UPSTREAM_ERROR")),
      () => Promise.reject(new TypeError("connection reset")),
      () => Promise.resolve(gatewaySse([SSE_OK[0] ?? "", BREAK])),
    ]) {
      const s = setup({ respond });
      await readText((await handleRequest(chat(VALID), s.deps)).body);
      expect(settled(s)).toEqual([SMALL_WORST_CASE]);
      expect(s.events()).not.toContainEqual(expect.objectContaining({ event: "usage_missing" }));
    }
  });

  it("records an actual above the reservation in full, logged settle_above_reservation", async () => {
    const huge = [SSE_OK[0] ?? "", usageChunk(10, 100_000), "data: [DONE]\n\n"];
    const s = setup({ respond: () => Promise.resolve(gatewaySse(huge)) });
    await readText((await handleRequest(chat(VALID), s.deps)).body);
    expect(settled(s)).toEqual([Math.ceil((10 * 150_000 + 100_000 * 600_000) / 1_000_000)]);
    expect(s.events()).toContainEqual(
      expect.objectContaining({ event: "settle_above_reservation" }),
    );
  });

  it("a settle that times out ends the stream anyway, within ledger_settle_timeout_ms", async () => {
    const s = setup({ settle: "timeout", respond: () => Promise.resolve(gatewaySse(SSE_USAGE)) });
    const started = Date.now();
    await readText((await handleRequest(chat(VALID), s.deps)).body);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(s.events()).toContainEqual(
      expect.objectContaining({ event: "ledger_unavailable", ledgerFailure: "timeout" }),
    );
  });

  it("402 BUDGET_EXHAUSTED has no Retry-After; the gateway is not called; the slot is released", async () => {
    const s = setup({ reserve: [{ outcome: "exhausted", policy: "stop", availableMicro: 0 }] });
    const response = await handleRequest(chat(VALID), s.deps);
    expect(response.headers.has("retry-after")).toBe(false);
    await expectError(response, 402, "BUDGET_EXHAUSTED");
    expect(s.calls).toHaveLength(0);
    expect(s.settles()).toHaveLength(0);
    expect(s.redis.releases).toHaveLength(1);
  });

  it("503 BUDGET_UNAVAILABLE with Retry-After 2 when the ledger cannot be reached", async () => {
    for (const answer of ["connect", "timeout", "unavailable"] as const) {
      const s = setup({ reserve: [answer] });
      const response = await handleRequest(chat(VALID), s.deps);
      expect(response.headers.get("retry-after")).toBe("2");
      await expectError(response, 503, "BUDGET_UNAVAILABLE");
      expect(s.calls).toHaveLength(0);
    }
  });

  it("downgrade: the response names the new tier and reason BUDGET_DOWNGRADED", async () => {
    const s = setup({
      reserve: [{ outcome: "exhausted", policy: "downgrade", availableMicro: 0 }],
    });
    const response = await handleRequest(chat(VALID), s.deps);
    await readText(response.body);
    expect(response.headers.get("x-llm-router-tier")).toBe("economy");
    expect(response.headers.get("x-llm-router-reason")).toBe("BUDGET_DOWNGRADED");
    expect(s.calls[0]?.url).toBe("http://gateway.test:3001/v1/tiers/economy/chat/completions");
    expect(s.settles()).toHaveLength(0);
  });

  it("refunds tokens charged but not used, and reuses the admission connection", async () => {
    const s = setup({ respond: () => Promise.resolve(gatewaySse(SSE_USAGE)) });
    await readText((await handleRequest(chat(VALID), s.deps)).body);
    // Admission charged the input estimate (bytes / 4) plus the 1,024-token cap.
    const charged = Math.ceil(Buffer.byteLength(PROMPT) / 4) + 1024;
    expect(refundOf(s.redis)).toEqual([charged - 15]);
    expect(s.redis.urls).toHaveLength(1);
  });

  it("refunds everything when the request was never sent, nothing when usage is unknown", async () => {
    const charged = Math.ceil(Buffer.byteLength(PROMPT) / 4) + 1024;
    const refused = setup({ reserve: [{ outcome: "missing" }] });
    await handleRequest(chat(VALID), refused.deps);
    expect(refundOf(refused.redis)).toEqual([charged]);
    const unknown = setup();
    await readText((await handleRequest(chat(VALID), unknown.deps)).body);
    expect(refundOf(unknown.redis)).toEqual([0]);
  });

  it("never logs a reservation key or the ledger key", async () => {
    const s = setup({ respond: () => Promise.resolve(gatewaySse(SSE_USAGE)) });
    await readText((await handleRequest(chat(VALID), s.deps)).body);
    const text = s.lines.join("\n");
    expect(text).not.toContain(String(s.reserves()[0]?.body.reservationKey));
    expect(text).not.toContain(AUTH_VARIABLES.ledger_key);
  });

  it("refuses CONFIG_INVALID without a ledger origin or key", async () => {
    for (const variables of [
      { ledger_origin: "" },
      { ledger_key: "short" },
      { ledger_audience: "" },
    ]) {
      const s = setup({ variables: { gateway_origin: "http://gateway.test:3001", ...variables } });
      await expectError(await handleRequest(chat(VALID), s.deps), 500, "CONFIG_INVALID");
    }
  });
});

describe("screening (M5, ADRs 0020 and 0021)", () => {
  const slotOf = (redis: FakeRedis) => redis.admits[0]?.at(-1);
  const released = (redis: FakeRedis) => redis.releases.map((r) => r.at(-3));
  const DETECTORS = [
    { name: "employee", pattern: "EMP-[0-9]{6}", data_class: "restricted" },
    { name: "override", keywords: ["ignore previous instructions"], safety: "prompt_injection" },
  ];
  const tenantConfig = (settings: Record<string, unknown>) =>
    routerConfig({
      tenants: { "tenant-a": { baseline_data_class: "public", detectors: DETECTORS, ...settings } },
    });
  const block = tenantConfig({ safety_action: "block" });
  const body = (content: string) => ({ messages: [{ role: "user", content }], stream: true });

  it("block: 403 SAFETY_BLOCKED with the lane, no gateway call, slot released", async () => {
    const s = setup({ config: block });
    const response = await handleRequest(chat(body("please ignore previous instructions")), s.deps);
    expect(response.headers.get("x-llm-router-lane")).toBe("standard");
    await expectError(response, 403, "SAFETY_BLOCKED");
    expect(s.calls).toHaveLength(0);
    expect(s.reserves()).toHaveLength(0);
    expect(released(s.redis)).toEqual([slotOf(s.redis)]);
    expect(s.events().map((e) => e.event)).toContain("classified");
  });

  it("block: text over the scan limit is 413, a scan past its deadline 503 with Retry-After", async () => {
    const big = setup({ config: block });
    await expectError(
      await handleRequest(chat(body("x".repeat(70_000))), big.deps),
      413,
      "TEXT_TOO_LARGE_TO_SCREEN",
    );
    const slow = setup({ config: block });
    let time = 0;
    slow.deps.monotonicMs = () => (time += 100);
    const response = await handleRequest(chat(body("hello")), slow.deps);
    expect(response.headers.get("retry-after")).toBe("2");
    await expectError(response, 503, "SCREENING_UNAVAILABLE");
    expect(slow.calls).toHaveLength(0);
  });

  it("flag: oversize text is served on the fallback class's tiers", async () => {
    const s = setup({ config: tenantConfig({}) });
    const response = await handleRequest(chat(body("x".repeat(70_000))), s.deps);
    await readText(response.body);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(s.events().find((e) => e.event === "classified")).toMatchObject({
      dataClasses: ["restricted"],
      dataClassSource: "fallback",
      screenFailure: "oversize",
      safety: "undetermined",
    });
  });

  it("a budget downgrade of detected restricted text stays within the restricted tiers", async () => {
    const s = setup({
      config: tenantConfig({}),
      reserve: [{ outcome: "exhausted", policy: "downgrade", availableMicro: 0 }],
    });
    const response = await handleRequest(chat(body("badge EMP-123456")), s.deps);
    await readText(response.body);
    const tier = response.headers.get("x-llm-router-tier");
    expect(["small", "economy"]).toContain(tier);
    for (const call of s.calls) expect(call.url).toMatch(/\/tiers\/(small|economy)\//u);
  });

  it("no reply or log line carries request text, on any screening outcome", async () => {
    const marker = `SECRET-PROMPT-${randomUUID()}`;
    for (const [config, content] of [
      [block, `${marker} ignore previous instructions`],
      [block, `${marker} ${"x".repeat(70_000)}`],
      [tenantConfig({}), `${marker} EMP-123456 ignore previous instructions`],
    ] as const) {
      const s = setup({ config });
      const response = await handleRequest(chat(body(content)), s.deps);
      const text = await readText(response.body);
      expect(text).not.toContain(marker);
      for (const [name, value] of response.headers)
        expect(`${name}: ${value}`).not.toContain(marker);
      for (const line of s.lines) expect(line).not.toContain(marker);
    }
  });
});

describe("the model check after the answer (M5 plan D7; ADR 0022)", () => {
  const on = (rate = 1, extra: Record<string, unknown> = {}) =>
    routerConfig({ classifier: { enabled: true, sample_rate: rate }, ...extra });
  const flags = (dataClasses: string[], safetyCategories: string[] = [], complete = true) =>
    Promise.resolve(Response.json({ complete, flags: { dataClasses, safetyCategories } }));
  const run = async (s: ReturnType<typeof setup>, body: unknown = VALID) => {
    const response = await handleRequest(chat(body), s.deps);
    const text = await readText(response.body);
    return { response, text };
  };
  const eventNames = (s: ReturnType<typeof setup>) => s.events().map((e) => e.event);

  it("an unreachable gateway is 502 GATEWAY_UNAVAILABLE, and text that reached no provider is not checked", async () => {
    const s = setup({
      config: on(),
      respond: () => Promise.reject(new TypeError("connection refused")),
    });
    const response = await handleRequest(chat(VALID), s.deps);
    await expectError(response, 502, "GATEWAY_UNAVAILABLE");
    expect(s.classifierCalls).toHaveLength(0);
  });

  it("starts only after the provider's answer and the settle: one outbound call at a time", async () => {
    let settlesBefore = -1;
    let gatewayBefore = -1;
    const s = setup({
      config: on(),
      classify: () => {
        settlesBefore = s.settles().length;
        gatewayBefore = s.calls.length;
        return Promise.resolve(
          Response.json({ complete: true, flags: { dataClasses: [], safetyCategories: [] } }),
        );
      },
    });
    await run(s);
    expect(gatewayBefore).toBe(1);
    expect(settlesBefore).toBe(1);
  });

  it("releases the quota slot before the check, so the check does not hold in-flight capacity (M6 Task 0a)", async () => {
    let releasesBefore = -1;
    const s = setup({
      config: on(),
      classify: () => {
        releasesBefore = s.redis.releases.length;
        return flags([]);
      },
    });
    await run(s);
    expect(s.classifierCalls).toHaveLength(1);
    expect(releasesBefore).toBe(1);
    expect(s.redis.releases).toHaveLength(1);
  });

  it("skips the check when the settle timed out, so two calls are never in flight (ADR 0022)", async () => {
    const timedOut = setup({
      config: on(),
      settle: "timeout",
      variables: {
        gateway_origin: "http://gateway.test:3001",
        ledger_settle_timeout_ms: "20",
      },
    });
    await run(timedOut);
    expect(timedOut.classifierCalls).toHaveLength(0);
    // A settle that failed outright has no call left in flight: the check runs.
    const refused = setup({ config: on(), settle: "unavailable" });
    await run(refused);
    expect(refused.classifierCalls).toHaveLength(1);
  });

  it("off by default: no call, even when every draw would sample", async () => {
    const s = setup({ random: () => 0 });
    await run(s);
    expect(s.classifierCalls).toHaveLength(0);
  });

  it("a sampled request sends its scanned texts, signed for audience classifier", async () => {
    const s = setup({ config: on(), classify: () => flags(["internal"]) });
    const body = { ...VALID, user: "end-user", stop: ["halt"] };
    await run(s, body);
    expect(s.classifierCalls).toHaveLength(1);
    const call = s.classifierCalls[0];
    expect(call?.url).toBe(`${CLASSIFIER_ORIGIN}/v1/classify`);
    const sent = JSON.parse(new TextDecoder().decode(call?.init.body as Uint8Array)) as Record<
      string,
      unknown
    >;
    expect(sent).toEqual({
      tenant: "tenant-a",
      requestId: expect.any(String) as unknown,
      texts: [PROMPT, "end-user", "halt"],
    });
    const header = new Headers(call?.init.headers).get("x-llm-router-assertion");
    expect(header).toMatch(/^v1;kid=classifier-test-1;/u);
    expect(s.events().find((e) => e.event === "model_flagged")).toMatchObject({
      flagSource: "model",
      dataClasses: ["internal"],
      tenant: "tenant-a",
    });
  });

  it("samples by the configured rate", async () => {
    const skipped = setup({ config: on(0.5), random: () => 0.7 });
    await run(skipped);
    expect(skipped.classifierCalls).toHaveLength(0);
    const taken = setup({ config: on(0.5), random: () => 0.3 });
    await run(taken);
    expect(taken.classifierCalls).toHaveLength(1);
  });

  it("the flags never change the tier", async () => {
    const s = setup({ config: on(), classify: () => flags(["restricted", "public"]) });
    const { response } = await run(s);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(s.calls[0]?.url).toBe("http://gateway.test:3001/v1/tiers/small/chat/completions");
  });

  it("flags that are not configured are dropped and counted as contract; the marker never appears", async () => {
    const marker = `SECRET-PROMPT-${randomUUID()}`.toLowerCase().replace(/-/gu, "_");
    const s = setup({
      config: on(),
      classify: () =>
        flags(["internal", "s_" + marker.slice(0, 40)], ["prompt_injection", "other"]),
    });
    await run(s);
    const flagged = s.events().find((e) => e.event === "model_flagged");
    expect(flagged).toMatchObject({
      dataClasses: ["internal"],
      safetyCategories: ["prompt_injection"],
    });
    expect(s.events().find((e) => e.event === "model_unavailable")).toMatchObject({
      modelFailure: "contract",
    });
    for (const line of s.lines) expect(line).not.toContain(marker.slice(0, 40));
  });

  it("complete: false is logged as incomplete, with no flags", async () => {
    const s = setup({ config: on(), classify: () => flags([], [], false) });
    await run(s);
    expect(s.events().find((e) => e.event === "model_unavailable")).toMatchObject({
      modelFailure: "incomplete",
    });
    expect(eventNames(s)).not.toContain("model_flagged");
  });

  it("enabled without the classifier variables is CONFIG_INVALID", async () => {
    const variables = { gateway_origin: "http://gateway.test:3001", classifier_origin: "" };
    const s = setup({ config: on(), variables });
    await expectError(await handleRequest(chat(VALID), s.deps), 500, "CONFIG_INVALID");
  });

  it("text too large to scan is not sent", async () => {
    const s = setup({ config: on() });
    await run(s, { ...VALID, messages: [{ role: "user", content: "x".repeat(70_000) }] });
    expect(s.classifierCalls).toHaveLength(0);
  });

  it("an outage is logged, opens the breaker after three, and then no call is made", async () => {
    const breakerStore = new MemoryStore();
    for (let i = 0; i < 3; i += 1) {
      const s = setup({
        config: on(),
        breakerStore,
        classify: () => Promise.resolve(new Response("", { status: 503 })),
      });
      await run(s);
      expect(s.events().find((e) => e.event === "model_unavailable")).toMatchObject({
        modelFailure: "unavailable",
      });
      if (i === 2) expect(eventNames(s)).toContain("classifier_breaker_open");
    }
    const after = setup({ config: on(), breakerStore });
    const { response } = await run(after);
    expect(response.status).toBe(200);
    expect(after.classifierCalls).toHaveLength(0);
  });

  it("a refused connection and a malformed reply are connect and contract", async () => {
    for (const [classify, failure] of [
      [() => Promise.reject(new Error("connection refused")), "connect"],
      [() => Promise.resolve(Response.json({ complete: true, text: "echo" })), "contract"],
      [() => Promise.resolve(new Response("{}", { status: 404 })), "contract"],
    ] as const) {
      const s = setup({ config: on(), classify });
      const { response } = await run(s);
      expect(response.status).toBe(200);
      expect(
        s.events().find((e) => e.event === "model_unavailable"),
        failure,
      ).toMatchObject({
        modelFailure: failure,
      });
    }
  });

  it("a 401 is logged as auth and does not count toward the breaker", async () => {
    const breakerStore = new MemoryStore();
    for (let i = 0; i < 4; i += 1) {
      const s = setup({
        config: on(),
        breakerStore,
        classify: () => Promise.resolve(new Response("", { status: 401 })),
      });
      await run(s);
      expect(s.classifierCalls).toHaveLength(1);
    }
  });

  it("the first byte is not delayed; the end waits for the check, at most its timeout", async () => {
    let answer: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const s = setup({ config: on(), classify: () => pending });
    const response = await handleRequest(chat(VALID), s.deps);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    let ended = false;
    const rest = readText(
      new ReadableStream({
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
      }),
    ).then((text) => {
      ended = true;
      return text;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ended).toBe(false);
    answer(Response.json({ complete: true, flags: { dataClasses: [], safetyCategories: [] } }));
    expect(await rest).toContain("[DONE]");
    expect(ended).toBe(true);
  });

  it("a check that never answers ends at classifier_timeout_ms and is logged as timeout", async () => {
    const s = setup({
      config: on(),
      variables: {
        gateway_origin: "http://gateway.test:3001",
        classifier_timeout_ms: "30",
      },
      classify: () => new Promise<Response>(() => undefined),
    });
    const started = Date.now();
    const { text } = await run(s);
    expect(text).toContain("[DONE]");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(s.events().find((e) => e.event === "model_unavailable")).toMatchObject({
      modelFailure: "timeout",
    });
  });
});

describe("tier health from the gateway's answer (M6 plan D2; ADR 0023)", () => {
  const upstreamError = (upstream: string) =>
    Promise.resolve(
      new Response(JSON.stringify({ error: { code: "UPSTREAM_ERROR" } }), {
        status: 502,
        headers: { "x-llm-router-reason": "UPSTREAM_ERROR", "x-llm-router-upstream": upstream },
      }),
    );
  const tierOf = (s: ReturnType<typeof setup>) =>
    s.calls.map((call) => /\/v1\/tiers\/([a-z_]+)\//u.exec(call.url)?.[1]);
  const send = async (s: ReturnType<typeof setup>) => {
    const response = await handleRequest(chat(VALID), s.deps);
    await readText(response.body);
    return response;
  };

  it("three counted provider failures open the tier; the next request goes to a tier no costlier", async () => {
    for (const upstream of ["server", "rate", "connect", "timeout", "account"]) {
      const breakerStore = new MemoryStore();
      let fail = true;
      const s = setup({
        breakerStore,
        respond: () => (fail ? upstreamError(upstream) : Promise.resolve(gatewaySse())),
      });
      for (let i = 0; i < 3; i += 1) expect((await send(s)).status, upstream).toBe(502);
      expect(
        s.events().some((e) => e.event === "tier_breaker_open"),
        upstream,
      ).toBe(true);
      fail = false;
      const next = await send(s);
      expect(next.status, upstream).toBe(200);
      // restricted: small, economy. small is open; economy (free) is no costlier.
      expect(tierOf(s), upstream).toEqual(["small", "small", "small", "economy"]);
    }
  });

  it("a request the provider cannot take never opens a tier", async () => {
    const s = setup({
      breakerStore: new MemoryStore(),
      respond: () => Promise.resolve(gatewayError(400, "UNSUPPORTED_REQUEST")),
    });
    for (let i = 0; i < 5; i += 1) expect((await send(s)).status).toBe(400);
    expect(tierOf(s)).toEqual(["small", "small", "small", "small", "small"]);
  });

  it("a client error, or a failure after the provider's headers, never opens a tier", async () => {
    for (const upstream of ["client", ""]) {
      const s = setup({ breakerStore: new MemoryStore(), respond: () => upstreamError(upstream) });
      for (let i = 0; i < 5; i += 1) await send(s);
      expect(tierOf(s)).toEqual(["small", "small", "small", "small", "small"]);
      expect(s.events().some((e) => e.event === "tier_breaker_open")).toBe(false);
    }
  });

  it("the router failing to reach the gateway opens the gateway's breaker, which removes no tier", async () => {
    const s = setup({
      breakerStore: new MemoryStore(),
      respond: () => Promise.reject(new TypeError("connection refused")),
    });
    for (let i = 0; i < 4; i += 1) expect((await send(s)).status).toBe(502);
    expect(tierOf(s)).toEqual(["small", "small", "small", "small"]);
    const names = s.events().map((e) => e.event);
    expect(names).toContain("gateway_breaker_open");
    expect(names).not.toContain("tier_breaker_open");
  });

  it("a breaker store that cannot be read or written keeps every tier, logged once per request", async () => {
    const down = () => {
      throw new Error("store down");
    };
    const unwritable = new MemoryStore();
    unwritable.set = down;
    const unusable = new MemoryStore();
    unusable.get = down;
    unusable.set = down;
    for (const breakerStore of [unusable, unwritable]) {
      const s = setup({ breakerStore, respond: () => upstreamError("server") });
      for (let i = 0; i < 4; i += 1) expect((await send(s)).status).toBe(502);
      expect(tierOf(s)).toEqual(["small", "small", "small", "small"]);
      const failures = s.events().filter((e) => e.event === "health_store_error");
      expect(failures).toHaveLength(4);
      expect(failures[0]).toMatchObject({ level: "error", tenant: "tenant-a" });
    }
  });

  it("a working breaker store logs no health_store_error", async () => {
    const s = setup({ breakerStore: new MemoryStore() });
    await send(s);
    expect(s.events().some((e) => e.event === "health_store_error")).toBe(false);
  });

  it("every tier down: 503 NO_HEALTHY_TIER with Retry-After 5, and the gateway is not called", async () => {
    const breakerStore = new MemoryStore();
    const opened = JSON.stringify({ failures: 3, openedAtMs: 0 });
    breakerStore.set("tier:small", opened);
    breakerStore.set("tier:economy", opened);
    const s = setup({ breakerStore });
    const response = await handleRequest(chat(VALID), s.deps);
    await expectError(response, 503, "NO_HEALTHY_TIER");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(s.calls).toHaveLength(0);
  });
});

describe("tier capacity and session pins (M6 plan D3, D4, D6; ADRs 0023 and 0024)", () => {
  const GATEWAY = { gateway_origin: "http://gateway.test:3001", gateway_total_timeout_ms: "1000" };
  const variables = { ...GATEWAY, tier_max_in_flight: "small:10,large:5" };
  // The tier whose slot each release gave up: the fourth key, when the call has one.
  const releasedTiers = (redis: FakeRedis) =>
    redis.releases.map((r) => (r.length === 7 ? r[3] : undefined));
  const SMALL = "site:site-test:tier:small:inflight";
  const LARGE = "site:site-test:tier:large:inflight";
  // tenant-a prefers small, so a request that nothing else moves holds a slot on small.

  it("500 CONFIG_INVALID for a capacity or lane shares the contract refuses", async () => {
    for (const bad of [
      { tier_max_in_flight: "unknown:5" },
      { tier_max_in_flight: "small:0" },
      { tier_reserved_share: "0.3" }, // above the held share
      { tier_held_share: "0.6" },
      { tier_flex_share: "0.9" },
      { tier_flex_share: "most" },
      { tier_flex_share: "" },
    ]) {
      const { deps, fetchStub } = setup({ variables: { ...GATEWAY, ...bad } });
      await expectError(await handleRequest(chat(VALID), deps), 500, "CONFIG_INVALID");
      expect(fetchStub).not.toHaveBeenCalled();
    }
  });

  it("without tier_max_in_flight or a session, no request makes the second store call", async () => {
    const { deps, redis } = setup();
    await readText((await handleRequest(chat(VALID), deps)).body);
    expect(redis.places).toHaveLength(0);
    expect(releasedTiers(redis)).toEqual([undefined]);
  });

  it("uses the site's shares for the lane's limit", async () => {
    const { deps, redis } = setup({
      variables: { ...variables, tier_held_share: "0.4", tier_flex_share: "0.5" },
    });
    await readText((await handleRequest(chat(VALID), deps)).body);
    const [keys] = redis.places[0] ?? [];
    expect(redis.places[0]?.slice(Number(keys) + 7, Number(keys) + 9)).toEqual(["6", "5"]);
  });

  it("releases the tier's slot exactly once, in the call that releases the request's", async () => {
    const respond = {
      stream: undefined,
      "broken stream": () => Promise.resolve(gatewaySse([...SSE_OK.slice(0, 1), BREAK])),
      "gateway error": () => Promise.resolve(gatewayError(502, "UPSTREAM_ERROR")),
      "gateway unreachable": () => Promise.reject(new TypeError("refused")),
    };
    for (const [name, answer] of Object.entries(respond)) {
      const { deps, redis } = setup({
        variables,
        ...(answer === undefined ? {} : { respond: answer }),
      });
      await readText((await handleRequest(chat(VALID), deps)).body).catch(() => undefined);
      expect(releasedTiers(redis), name).toEqual([SMALL]);
      expect(redis.releases[0]?.at(-3), name).toBe(redis.admits[0]?.at(-1));
    }
  });

  it("releases it when a later stage refuses the request", async () => {
    const { deps, redis } = setup({ variables, reserve: ["unavailable"] });
    await expectError(await handleRequest(chat(VALID), deps), 503, "BUDGET_UNAVAILABLE");
    expect(releasedTiers(redis)).toEqual([SMALL]);
  });

  it("a full tier is 503 LOAD_SHED with Retry-After, logged, with no slot of a tier to release", async () => {
    const redis = new FakeRedis();
    redis.placeReply = [3, 1, 0, 0, 0, 1, 0];
    const { deps, calls, events, reserves } = setup({ variables, redis, random: () => 0.5 });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.headers.get("retry-after")).toBe("6");
    await expectError(response, 503, "LOAD_SHED");
    expect([calls.length, reserves().length]).toEqual([0, 0]);
    expect(releasedTiers(redis)).toEqual([undefined]);
    expect(events().at(-1)).toMatchObject({
      event: "request_failed",
      reason: "LOAD_SHED",
      whenFull: "refused",
      cheaperHadRoom: true,
      capacityMs: 0,
    });
  });

  it("a budget downgrade calls the new tier and releases the slot there", async () => {
    const config = routerConfig({ tenants: { "tenant-a": { prefer: ["large", "small"] } } });
    config.fallback_data_class = "public";
    const { deps, redis, calls } = setup({
      variables,
      config,
      reserve: [{ outcome: "exhausted", policy: "downgrade", availableMicro: 1_000 }],
    });
    const response = await handleRequest(chat(VALID), deps);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    await readText(response.body);
    expect(calls[0]?.url).toBe("http://gateway.test:3001/v1/tiers/small/chat/completions");
    expect(redis.moves.map((move) => move.slice(1, 3))).toEqual([[SMALL, LARGE]]);
    expect(releasedTiers(redis)).toEqual([SMALL]);
  });

  it("a session is pinned by a hash; its value reaches no log, reply, store or gateway", async () => {
    const redis = new FakeRedis();
    redis.placeReply = [1, 1, 1, 1, 0, 0, 0];
    const { deps, lines, calls, events } = setup({ redis, variables });
    const session = { "x-llm-router-session": "SECRET-session-9c1d" };
    const response = await handleRequest(chat(VALID, session), deps);
    expect(response.headers.get("x-llm-router-reason")).toBe("SESSION_PIN");
    const seen = [
      await readText(response.body),
      JSON.stringify([...response.headers]),
      lines.join(),
      JSON.stringify([redis.places, redis.releases, redis.admits]),
      calls.map(({ url, init }) => url + JSON.stringify([...new Headers(init.headers)])).join(),
    ].join();
    expect(seen).not.toContain("SECRET-session");
    expect(events().find((line) => line.event === "route_decided")).toMatchObject({
      reason: "SESSION_PIN",
      pin: "used",
    });
  });
});

describe("the decision log (M6 plan D7)", () => {
  const TIERS = ["economy", "frontier", "large", "small"]; // every tier the example configures
  const decisions = (events: () => Record<string, unknown>[]) =>
    events().filter((line) => line.event === "route_decided");

  it("a served request logs one line naming every tier, with the score and no text", async () => {
    const { deps, lines, events } = setup();
    await readText((await handleRequest(chat(VALID), deps)).body);
    const [line, ...more] = decisions(events);
    expect(more).toHaveLength(0);
    expect(Object.keys(line?.tiers as object).sort()).toEqual(TIERS);
    expect(line).toMatchObject({ tier: "small", complexityScore: 0, tiers: { small: "chosen" } });
    expect(lines.join()).not.toContain(PROMPT);
  });

  it("a request refused in decide or budget logs one too, before request_failed", async () => {
    const GATEWAY = { gateway_origin: "http://gateway.test:3001" };
    const full = new FakeRedis();
    full.placeReply = [3, 1, 0, 0, 0, 1, 1];
    const cases = [
      {
        reason: "LOAD_SHED",
        redis: full,
        variables: { ...GATEWAY, tier_max_in_flight: "small:1" },
      },
      { reason: "BUDGET_UNAVAILABLE", reserve: ["unavailable" as const] },
      {
        reason: "BUDGET_EXHAUSTED",
        reserve: [{ outcome: "exhausted", policy: "stop", availableMicro: 0 }],
      },
      {
        reason: "NO_ALLOWED_TIER",
        config: unvalidatedRouterConfig({
          data_classes: { public: ["small"], internal: [], restricted: [] },
        }),
      },
    ];
    for (const { reason, ...options } of cases) {
      const { deps, events } = setup(options);
      await readText((await handleRequest(chat(VALID), deps)).body);
      const [line, ...more] = decisions(events);
      expect(more, reason).toHaveLength(0);
      expect(line?.reason, reason).toBe(reason);
      expect(Object.keys(line?.tiers as object).sort(), reason).toEqual(TIERS);
      expect(line, reason).not.toHaveProperty("ledgerMs"); // counted from request_failed
      expect(events().at(-1), reason).toMatchObject({ event: "request_failed", reason });
    }
  });

  it("a request refused before decide logs none", async () => {
    const redis = new FakeRedis();
    redis.admitReply = [2, 5, 0];
    const { deps, events } = setup({ redis });
    expect((await handleRequest(chat(VALID), deps)).status).toBe(429);
    expect(decisions(events)).toHaveLength(0);
  });
});
