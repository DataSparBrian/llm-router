import { MAX_REQUEST_BODY_BYTES, errorBody } from "@llm-router/contracts";
import { describe, expect, it, vi } from "vitest";
import { handleRequest, readTimeouts, type HandlerDeps } from "../src/handler.ts";
import {
  ASSERTION_VARIABLES,
  CONFIG,
  KEY_2,
  PROMPT_MARKER,
  SSE_OK,
  UNLISTED_KEY,
  captureLog,
  readText,
  signedRequest,
  sseResponse,
  type SignOptions,
} from "./helpers.ts";

const CHAT = "http://gateway.test/v1/tiers/small/chat/completions";

function setup(overrides: Partial<HandlerDeps> = {}) {
  const capture = captureLog();
  const fetchStub = vi.fn(() => Promise.resolve(sseResponse(SSE_OK).response));
  const variables: Record<string, string> = {
    tier_small_origin: "http://mock.test:8090",
    ...ASSERTION_VARIABLES,
  };
  const getVariable = vi.fn((name: string) => variables[name] ?? null);
  const deps: HandlerDeps = {
    config: CONFIG,
    getVariable,
    fetch: fetchStub,
    log: capture.log,
    newId: () => "generated-id-0001",
    now: () => 0,
    ...overrides,
  };
  return { deps, capture, fetchStub, getVariable };
}

const chat = (body: unknown, headers: Record<string, string> = {}, options: SignOptions = {}) =>
  signedRequest(CHAT, {
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
    ...options,
  });

const VALID = { messages: [{ role: "user", content: PROMPT_MARKER }], stream: true };

async function expectError(response: Response, status: number, code: string, id: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("x-llm-router-reason")).toBe(code);
  expect(response.headers.get("x-request-id")).toBe(id);
  expect(await response.json()).toEqual(errorBody(code as never, id));
}

describe("a tenant that refuses unsupported fields (ADR 0027)", () => {
  it("is refused before the provider is called; only the exact header value counts", async () => {
    const claude = {
      origin_variable: "tier_small_origin",
      base_path: "/v1",
      model: "m",
      adapter: "anthropic",
    } as const;
    const body = { ...VALID, max_tokens: 8, temperature: 0 };
    for (const [value, calls] of [
      ["refuse", 0],
      ["other", 1],
    ] as const) {
      const { deps, fetchStub } = setup({ config: { tiers: { small: claude } } });
      const response = await handleRequest(
        await chat(body, { "x-llm-router-unsupported": value }),
        deps,
      );
      await response.text();
      expect(response.status).toBe(calls === 0 ? 400 : 200);
      expect(fetchStub).toHaveBeenCalledTimes(calls);
    }
  });
});

describe("readTimeouts", () => {
  it("uses the defaults when the variables are unset", () => {
    expect(readTimeouts(() => null)).toEqual({ headersMs: 10000, idleMs: 45000, totalMs: 120000 });
  });

  it("reads positive whole numbers of milliseconds", () => {
    const values: Record<string, string> = {
      upstream_headers_timeout_ms: "1000",
      upstream_idle_timeout_ms: "2000",
      upstream_total_timeout_ms: "5000",
    };
    expect(readTimeouts((name) => values[name] ?? null)).toEqual({
      headersMs: 1000,
      idleMs: 2000,
      totalMs: 5000,
    });
  });

  it("rejects anything else", () => {
    for (const value of ["", "0", "-1", "1.5", "abc", "1e3", "99999999"]) {
      expect(() => readTimeouts(() => value)).toThrow();
    }
  });
});

describe("handleRequest", () => {
  it("answers GET /healthz without reading any setting", async () => {
    const { deps, getVariable } = setup();
    const response = await handleRequest(new Request("http://gateway.test/healthz"), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(getVariable).not.toHaveBeenCalled();
  });

  it("returns 405 with Allow for a wrong method on a known path", async () => {
    const { deps } = setup();
    const health = await handleRequest(
      new Request("http://gateway.test/healthz", { method: "POST" }),
      deps,
    );
    expect(health.headers.get("allow")).toBe("GET");
    await expectError(health, 405, "METHOD_NOT_ALLOWED", "generated-id-0001");
    const chatGet = await handleRequest(new Request(CHAT), deps);
    expect(chatGet.headers.get("allow")).toBe("POST");
    await expectError(chatGet, 405, "METHOD_NOT_ALLOWED", "generated-id-0001");
  });

  it("returns 404 NOT_FOUND for an unknown path", async () => {
    const { deps } = setup();
    for (const path of ["/", "/v1/chat/completions", "/v1/tiers/small/chat/completions/x"]) {
      const response = await handleRequest(new Request(`http://gateway.test${path}`), deps);
      await expectError(response, 404, "NOT_FOUND", "generated-id-0001");
    }
  });

  it("returns 404 UNKNOWN_TIER for a tier name that is not a configured name", async () => {
    const { deps, fetchStub } = setup();
    for (const tier of ["large", "Small", "sm%2Fall"]) {
      const response = await handleRequest(
        await signedRequest(`http://gateway.test/v1/tiers/${tier}/chat/completions`, {
          body: JSON.stringify(VALID),
        }),
        deps,
      );
      await expectError(response, 404, "UNKNOWN_TIER", "generated-id-0001");
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("returns 500 CONFIG_INVALID when a timeout variable is invalid", async () => {
    const { deps } = setup({
      getVariable: (name) =>
        name === "upstream_idle_timeout_ms"
          ? "soon"
          : ((ASSERTION_VARIABLES as Record<string, string>)[name] ?? "http://mock.test:1"),
    });
    await expectError(
      await handleRequest(await chat(VALID), deps),
      500,
      "CONFIG_INVALID",
      "generated-id-0001",
    );
  });

  it("returns 400 INVALID_REQUEST for a body that is not JSON or fails the schema", async () => {
    const { deps, fetchStub } = setup();
    const bodies = ["{", "", "[]", { messages: [] }, { ...VALID, extra: true }];
    for (const body of bodies) {
      await expectError(
        await handleRequest(await chat(body), deps),
        400,
        "INVALID_REQUEST",
        "generated-id-0001",
      );
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("returns 413 BODY_TOO_LARGE for a body over MAX_REQUEST_BODY_BYTES", async () => {
    const { deps, fetchStub } = setup();
    const json = JSON.stringify(VALID);
    const atLimit = json + " ".repeat(MAX_REQUEST_BODY_BYTES - json.length);
    const accepted = await handleRequest(await chat(atLimit), deps);
    expect(accepted.status).toBe(200);
    await readText(accepted.body);
    const tooLarge = await handleRequest(await chat(`${atLimit} `), deps);
    await expectError(tooLarge, 413, "BODY_TOO_LARGE", "generated-id-0001");
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("returns 400 INVALID_REQUEST for a body that is not valid UTF-8", async () => {
    const { deps } = setup();
    const request = await signedRequest(CHAT, { body: new Uint8Array([0x7b, 0xff]) });
    await expectError(
      await handleRequest(request, deps),
      400,
      "INVALID_REQUEST",
      "generated-id-0001",
    );
  });

  it("reuses a valid inbound request id and replaces an invalid one", async () => {
    const { deps } = setup();
    const reused = await handleRequest(
      await chat(VALID, { "x-request-id": "client-id-0001" }),
      deps,
    );
    expect(reused.headers.get("x-request-id")).toBe("client-id-0001");
    await readText(reused.body);
    const replaced = await handleRequest(await chat(VALID, { "x-request-id": "bad id\n" }), deps);
    expect(replaced.headers.get("x-request-id")).toBe("generated-id-0001");
    await readText(replaced.body);
  });

  it("forwards a valid request and streams the answer", async () => {
    const { deps } = setup();
    const response = await handleRequest(await chat(VALID), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-reason")).toBe("FORWARDED");
    expect(await readText(response.body)).toBe(SSE_OK.join(""));
  });

  it("returns 500 INTERNAL_ERROR when something unexpected throws", async () => {
    const { deps } = setup({
      getVariable: () => {
        throw new Error("host failure");
      },
    });
    await expectError(
      await handleRequest(await chat(VALID), deps),
      500,
      "INTERNAL_ERROR",
      "generated-id-0001",
    );
  });

  it("logs request_received with the trace id from traceparent", async () => {
    const { deps, capture } = setup();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const response = await handleRequest(
      await chat(VALID, { traceparent: `00-${traceId}-00f067aa0ba902b7-01` }),
      deps,
    );
    await readText(response.body);
    const events = capture.events();
    expect(events[0]).toMatchObject({ event: "request_received", traceId });
    expect(events.map((line) => line.event)).toEqual([
      "request_received",
      "upstream_started",
      "request_completed",
    ]);
  });

  it("logs request_failed for every early failure and never logs the prompt", async () => {
    const { deps, capture } = setup();
    await handleRequest(await chat({ ...VALID, extra: PROMPT_MARKER }), deps);
    await handleRequest(await chat(`{"messages":"${PROMPT_MARKER}"`), deps);
    const events = capture.events();
    expect(events.filter((line) => line.event === "request_failed")).toHaveLength(2);
    expect(capture.lines.join("\n")).not.toContain(PROMPT_MARKER);
  });
});

describe("router assertion (ADR 0016)", () => {
  const LARGE = "http://gateway.test/v1/tiers/large/chat/completions";
  const BAD_NAME = "http://gateway.test/v1/tiers/Bad-Name/chat/completions";

  async function expectRefused(
    request: Request,
    failure: string,
    overrides: Partial<HandlerDeps> = {},
  ) {
    const { deps, capture, fetchStub } = setup(overrides);
    const response = await handleRequest(request, deps);
    const id = request.headers.get("x-request-id") ?? "generated-id-0001";
    await expectError(response, 401, "ASSERTION_INVALID", id);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(capture.events().at(-1)).toMatchObject({
      event: "request_failed",
      reason: "ASSERTION_INVALID",
      assertionFailure: failure,
    });
  }

  it("refuses a request without the header, before looking up the tier", async () => {
    for (const url of [CHAT, LARGE, BAD_NAME]) {
      await expectRefused(
        new Request(url, { method: "POST", body: JSON.stringify(VALID) }),
        "missing",
      );
    }
  });

  it("never reads the body when the header is missing or out of date", async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.close();
      },
    });
    const request = new Request(CHAT, { method: "POST", body, duplex: "half" } as RequestInit);
    await expectRefused(request, "missing");
    expect(pulled).toBe(false);
  });

  it("refuses a malformed header", async () => {
    const request = new Request(CHAT, {
      method: "POST",
      headers: { "x-llm-router-assertion": "v1;kid=k1;ts=0;sig=short" },
      body: JSON.stringify(VALID),
    });
    await expectRefused(request, "malformed");
  });

  it("refuses an unknown kid or a key that is not configured", async () => {
    await expectRefused(await chat(VALID, {}, { kid: "k9" }), "unknown_kid");
    await expectRefused(await chat(VALID, {}, { key: UNLISTED_KEY }), "bad_signature");
  });

  it("refuses an assertion more than 60 s old or ahead, and accepts one exactly 60 s off", async () => {
    const now = () => 100_000; // 100 s
    await expectRefused(await chat(VALID, {}, { nowS: 39 }), "clock_skew", { now });
    await expectRefused(await chat(VALID, {}, { nowS: 161 }), "clock_skew", { now });
    for (const nowS of [40, 160]) {
      const { deps } = setup({ now });
      const accepted = await handleRequest(await chat(VALID, {}, { nowS }), deps);
      expect(accepted.status).toBe(200);
      await readText(accepted.body);
    }
  });

  it("refuses a request whose body, path, query or request id changed after signing", async () => {
    const id = { "x-request-id": "client-id-0001" };
    for (const tamper of [
      { body: JSON.stringify({ ...VALID, stream: false }) },
      { url: "http://gateway.test/v1/tiers/frontier/chat/completions" },
      { url: `${CHAT}?debug=1` },
      { requestId: "client-id-0002" },
    ]) {
      await expectRefused(await chat(VALID, id, { tamper }), "bad_signature");
    }
  });

  it("refuses a key signed for another region or audience", async () => {
    await expectRefused(await chat(VALID, {}, { region: "region-b" }), "bad_signature");
    await expectRefused(await chat(VALID, {}, { audience: "other" }), "bad_signature");
  });

  it("accepts either configured key, so keys can be rotated", async () => {
    for (const options of [{}, { kid: "k2", key: KEY_2 }]) {
      const { deps } = setup();
      const response = await handleRequest(await chat(VALID, {}, options), deps);
      expect(response.status).toBe(200);
      await readText(response.body);
    }
  });

  it("returns 500 CONFIG_INVALID for missing, short or malformed assertion settings", async () => {
    const short = Buffer.from(KEY_2.subarray(0, 31)).toString("base64url");
    for (const change of [
      { assertion_keys: "" },
      { assertion_keys: `k1:${short}` },
      { assertion_keys: `${ASSERTION_VARIABLES.assertion_keys},k3:${short}` },
      { gateway_audience: "" },
      { region: "region a" },
    ]) {
      const { deps, fetchStub } = setup();
      const base = deps.getVariable;
      deps.getVariable = (name) =>
        Object.hasOwn(change, name)
          ? ((change as Record<string, string>)[name] ?? null)
          : base(name);
      await expectError(
        await handleRequest(await chat(VALID), deps),
        500,
        "CONFIG_INVALID",
        "generated-id-0001",
      );
      expect(fetchStub).not.toHaveBeenCalled();
    }
  });
});
