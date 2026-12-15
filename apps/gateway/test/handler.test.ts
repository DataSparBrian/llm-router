import { MAX_REQUEST_BODY_BYTES, errorBody } from "@llm-router/contracts";
import { stringify } from "yaml";
import { describe, expect, it, vi } from "vitest";
import { handleRequest, readTimeouts, type HandlerDeps } from "../src/handler.ts";
import { CONFIG, PROMPT_MARKER, SSE_OK, captureLog, readText, sseResponse } from "./helpers.ts";

const CHAT = "http://gateway.test/v1/tiers/small/chat/completions";
const CONFIG_YAML = stringify({ gateway: CONFIG });

function setup(overrides: Partial<HandlerDeps> = {}) {
  const capture = captureLog();
  const fetchStub = vi.fn(() => Promise.resolve(sseResponse(SSE_OK).response));
  const readConfig = vi.fn(() => CONFIG_YAML);
  const variables: Record<string, string> = { tier_small_origin: "http://mock.test:8090" };
  const deps: HandlerDeps = {
    readConfig,
    getVariable: (name) => variables[name] ?? null,
    fetch: fetchStub,
    log: capture.log,
    newId: () => "generated-id-0001",
    now: () => 0,
    ...overrides,
  };
  return { deps, capture, fetchStub, readConfig };
}

const chat = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(CHAT, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const VALID = { messages: [{ role: "user", content: PROMPT_MARKER }], stream: true };

async function expectError(response: Response, status: number, code: string, id: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("x-llm-router-reason")).toBe(code);
  expect(response.headers.get("x-request-id")).toBe(id);
  expect(await response.json()).toEqual(errorBody(code as never, id));
}

describe("readTimeouts", () => {
  it("uses the defaults when the variables are unset", () => {
    expect(readTimeouts(() => null)).toEqual({ headersMs: 10000, idleMs: 30000, totalMs: 120000 });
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
  it("answers GET /healthz without reading the config", async () => {
    const { deps, readConfig } = setup();
    const response = await handleRequest(new Request("http://gateway.test/healthz"), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(readConfig).not.toHaveBeenCalled();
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
        new Request(`http://gateway.test/v1/tiers/${tier}/chat/completions`, {
          method: "POST",
          body: JSON.stringify(VALID),
        }),
        deps,
      );
      await expectError(response, 404, "UNKNOWN_TIER", "generated-id-0001");
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("returns 500 CONFIG_INVALID when the config cannot be read or is invalid", async () => {
    const cases: HandlerDeps["readConfig"][] = [
      () => {
        throw new Error("file is not mounted");
      },
      () => "gateway: [",
      () => "gateway: { tiers: { small: { model: x } } }",
    ];
    for (const readConfig of cases) {
      const { deps } = setup({ readConfig });
      await expectError(
        await handleRequest(chat(VALID), deps),
        500,
        "CONFIG_INVALID",
        "generated-id-0001",
      );
    }
  });

  it("returns 500 CONFIG_INVALID when a timeout variable is invalid", async () => {
    const { deps } = setup({
      getVariable: (name) => (name === "upstream_idle_timeout_ms" ? "soon" : "http://mock.test:1"),
    });
    await expectError(
      await handleRequest(chat(VALID), deps),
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
        await handleRequest(chat(body), deps),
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
    const accepted = await handleRequest(chat(atLimit), deps);
    expect(accepted.status).toBe(200);
    await readText(accepted.body);
    const tooLarge = await handleRequest(chat(`${atLimit} `), deps);
    await expectError(tooLarge, 413, "BODY_TOO_LARGE", "generated-id-0001");
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("returns 400 INVALID_REQUEST for a body that is not valid UTF-8", async () => {
    const { deps } = setup();
    const request = new Request(CHAT, { method: "POST", body: new Uint8Array([0x7b, 0xff]) });
    await expectError(
      await handleRequest(request, deps),
      400,
      "INVALID_REQUEST",
      "generated-id-0001",
    );
  });

  it("reuses a valid inbound request id and replaces an invalid one", async () => {
    const { deps } = setup();
    const reused = await handleRequest(chat(VALID, { "x-request-id": "client-id-0001" }), deps);
    expect(reused.headers.get("x-request-id")).toBe("client-id-0001");
    await readText(reused.body);
    const replaced = await handleRequest(chat(VALID, { "x-request-id": "bad id\n" }), deps);
    expect(replaced.headers.get("x-request-id")).toBe("generated-id-0001");
    await readText(replaced.body);
  });

  it("forwards a valid request and streams the answer", async () => {
    const { deps } = setup();
    const response = await handleRequest(chat(VALID), deps);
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
      await handleRequest(chat(VALID), deps),
      500,
      "INTERNAL_ERROR",
      "generated-id-0001",
    );
  });

  it("logs request_received with the trace id from traceparent", async () => {
    const { deps, capture } = setup();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const response = await handleRequest(
      chat(VALID, { traceparent: `00-${traceId}-00f067aa0ba902b7-01` }),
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
    await handleRequest(chat({ ...VALID, extra: PROMPT_MARKER }), deps);
    await handleRequest(chat(`{"messages":"${PROMPT_MARKER}"`), deps);
    const events = capture.events();
    expect(events.filter((line) => line.event === "request_failed")).toHaveLength(2);
    expect(capture.lines.join("\n")).not.toContain(PROMPT_MARKER);
  });
});
