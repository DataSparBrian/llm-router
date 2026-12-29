import { errorBody, sseErrorEvent, type ChatRequest } from "@llm-router/contracts";
import { describe, expect, it, vi } from "vitest";
import { openai } from "../src/adapters/openai.ts";
import { forward, type ForwardDeps } from "../src/forward.ts";
import {
  BREAK,
  CONFIG,
  HANG,
  PROMPT_MARKER,
  SSE_OK,
  captureLog,
  readText,
  sseResponse,
} from "./helpers.ts";

const VARIABLES: Record<string, string> = {
  tier_small_origin: "http://mock.test:8090",
  tier_frontier_origin: "https://provider.test",
  tier_frontier_key: "test-key-1",
};

type FetchCall = { url: string; init: RequestInit };

function setup(options: {
  respond?: () => Promise<Response>;
  variables?: Record<string, string>;
  timeouts?: Partial<ForwardDeps["timeouts"]>;
}) {
  const calls: FetchCall[] = [];
  const capture = captureLog();
  const variables = options.variables ?? VARIABLES;
  const fetchStub = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    return options.respond ? options.respond() : Promise.resolve(sseResponse(SSE_OK).response);
  });
  const deps: ForwardDeps = {
    config: CONFIG,
    getVariable: (name) => (Object.hasOwn(variables, name) ? (variables[name] ?? null) : null),
    fetch: fetchStub,
    timeouts: { headersMs: 1000, idleMs: 1000, totalMs: 1000, ...options.timeouts },
    log: capture.log,
    now: () => 1000,
  };
  return { deps, calls, capture };
}

function body(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: "caller-choice",
    messages: [{ role: "user", content: PROMPT_MARKER }],
    stream: true,
    ...overrides,
  };
}

const input = (tier: string, overrides: Partial<ChatRequest> = {}) => ({
  tier,
  body: body(overrides),
  requestId: "req-12345678",
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  startedAt: 1000,
});

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("x-llm-router-reason")).toBe(code);
  expect(response.headers.get("x-request-id")).toBe("req-12345678");
  expect(await response.json()).toEqual(errorBody(code as never, "req-12345678"));
}

describe("the openai adapter", () => {
  it("joins the base path and /chat/completions with exactly one slash", () => {
    const pathFor = (basePath: string) => {
      const tier = { origin_variable: "o", base_path: basePath, model: "m", adapter: "openai" };
      const request = openai.request(body(), tier as never);
      return request === "UNSUPPORTED_REQUEST" ? request : request.path;
    };
    expect(pathFor("/v1")).toBe("/v1/chat/completions");
    expect(pathFor("/v1/")).toBe("/v1/chat/completions");
    expect(pathFor("/")).toBe("/chat/completions");
    expect(pathFor("/a/b")).toBe("/a/b/chat/completions");
  });
});

describe("forward", () => {
  it("returns 404 UNKNOWN_TIER for a tier that is not configured, without calling out", async () => {
    for (const tier of ["missing", "constructor", "__proto__"]) {
      const { deps, calls } = setup({});
      await expectError(await forward(input(tier), deps), 404, "UNKNOWN_TIER");
      expect(calls).toHaveLength(0);
    }
  });

  it("returns 500 CONFIG_INVALID when the origin variable is unset or not an origin", async () => {
    const bad = ["", "mock.test:8090", "http://mock.test/v1", "ftp://mock.test", "http://h?x=1"];
    for (const origin of [undefined, ...bad]) {
      const variables = { ...VARIABLES };
      if (origin === undefined) delete variables.tier_small_origin;
      else variables.tier_small_origin = origin;
      const { deps, calls } = setup({ variables });
      await expectError(await forward(input("small"), deps), 500, "CONFIG_INVALID");
      expect(calls).toHaveLength(0);
    }
  });

  it("posts to the joined URL with the configured model and the request id", async () => {
    const { deps, calls } = setup({});
    await readText((await forward(input("small"), deps)).body);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe("http://mock.test:8090/v1/chat/completions");
    expect(call?.init.method).toBe("POST");
    const headers = new Headers(call?.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-request-id")).toBe("req-12345678");
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("traceparent")).toBe(false);
    const sent = JSON.parse(
      typeof call?.init.body === "string" ? call.init.body : "null",
    ) as ChatRequest;
    expect(sent.model).toBe("small-model");
    expect(sent.messages).toEqual(body().messages);
  });

  it("adds a bearer token only for a tier with an api_key_variable", async () => {
    const { deps, calls } = setup({});
    await readText((await forward(input("frontier"), deps)).body);
    expect(calls[0]?.url).toBe("https://provider.test/v1/chat/completions");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer test-key-1");
  });

  it("refuses to send a key over plain http except to this machine", async () => {
    const remote = setup({
      variables: { ...VARIABLES, tier_frontier_origin: "http://provider.test" },
    });
    await expectError(await forward(input("frontier"), remote.deps), 500, "CONFIG_INVALID");
    expect(remote.calls).toHaveLength(0);
    const local = setup({
      variables: { ...VARIABLES, tier_frontier_origin: "http://127.0.0.1:8090" },
    });
    await readText((await forward(input("frontier"), local.deps)).body);
    expect(local.calls).toHaveLength(1);
  });

  it("fails closed with 500 CONFIG_INVALID when the key variable is empty or unset", async () => {
    for (const key of ["", undefined]) {
      const variables = { ...VARIABLES };
      if (key === undefined) delete variables.tier_frontier_key;
      else variables.tier_frontier_key = key;
      const { deps, calls } = setup({ variables });
      await expectError(await forward(input("frontier"), deps), 500, "CONFIG_INVALID");
      expect(calls).toHaveLength(0);
    }
  });

  it("streams a successful answer with the success headers", async () => {
    const { deps } = setup({});
    const response = await forward(input("small"), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("x-request-id")).toBe("req-12345678");
    expect(response.headers.get("x-llm-router-reason")).toBe("FORWARDED");
    expect(await readText(response.body)).toBe(SSE_OK.join(""));
  });

  it("maps any upstream non-2xx to 502 UPSTREAM_ERROR without relaying the body", async () => {
    for (const status of [400, 401, 404, 429, 500, 503]) {
      const { deps } = setup({
        respond: () => Promise.resolve(new Response("provider detail text", { status })),
      });
      const response = await forward(input("small"), deps);
      const text = await response.clone().text();
      expect(text).not.toContain("provider detail text");
      await expectError(response, 502, "UPSTREAM_ERROR");
    }
  });

  it("maps a failed fetch to 502 UPSTREAM_ERROR", async () => {
    const { deps } = setup({ respond: () => Promise.reject(new TypeError("connection refused")) });
    await expectError(await forward(input("small"), deps), 502, "UPSTREAM_ERROR");
  });

  it("returns 502 UPSTREAM_ERROR when no headers arrive within headersMs", async () => {
    const { deps } = setup({
      respond: () => new Promise<Response>(() => undefined),
      timeouts: { headersMs: 30 },
    });
    const started = Date.now();
    await expectError(await forward(input("small"), deps), 502, "UPSTREAM_ERROR");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("returns 502 UPSTREAM_ERROR when a streamed request gets a non-SSE answer", async () => {
    const { deps } = setup({ respond: () => Promise.resolve(Response.json({ choices: [] })) });
    await expectError(await forward(input("small"), deps), 502, "UPSTREAM_ERROR");
  });

  it("replaces a provider's own error event with the fixed one and logs the failure", async () => {
    const providerEvent = `data: {"error":{"message":"${PROMPT_MARKER} provider detail"}}\n\n`;
    const { deps, capture } = setup({
      respond: () =>
        Promise.resolve(sseResponse([SSE_OK[0] ?? "", providerEvent, "data: [DONE]\n\n"]).response),
    });
    const text = await readText((await forward(input("small"), deps)).body);
    expect(text).toBe(`${SSE_OK[0] ?? ""}${sseErrorEvent("UPSTREAM_ERROR", "req-12345678")}`);
    expect(capture.events().at(-1)).toMatchObject({
      event: "request_failed",
      reason: "UPSTREAM_ERROR",
    });
  });

  it("ends a broken stream with the SSE error event", async () => {
    const { deps } = setup({
      respond: () => Promise.resolve(sseResponse([SSE_OK[0] ?? "", BREAK]).response),
    });
    const text = await readText((await forward(input("small"), deps)).body);
    expect(text).toContain('"code":"UPSTREAM_ERROR"');
    expect(text).not.toContain("[DONE]");
  });

  describe("the failure class for the router's tier health (M6 plan D2, ADR 0023)", () => {
    const upstream = (response: Response) => response.headers.get("x-llm-router-upstream");
    for (const stream of [true, false]) {
      it(`${stream ? "stream" : "stream:false"}: 5xx is server, 429 rate, our account or model account, other non-2xx client`, async () => {
        for (const [status, expected] of [
          [500, "server"],
          [503, "server"],
          [529, "server"],
          [429, "rate"],
          [401, "account"],
          [402, "account"],
          [403, "account"],
          [404, "account"],
          [400, "client"],
          [413, "client"],
          [422, "client"],
        ] as const) {
          const { deps } = setup({ respond: () => Promise.resolve(new Response("x", { status })) });
          const response = await forward(input("small", { stream }), deps);
          expect(response.status, String(status)).toBe(502);
          expect(upstream(response), String(status)).toBe(expected);
        }
      });

      it(`${stream ? "stream" : "stream:false"}: no connection is connect, no headers in time is timeout`, async () => {
        const refused = setup({
          respond: () => Promise.reject(new TypeError("connection refused")),
        });
        expect(upstream(await forward(input("small", { stream }), refused.deps))).toBe("connect");
        const silent = setup({
          respond: () => new Promise<Response>(() => undefined),
          timeouts: stream ? { headersMs: 30 } : { totalMs: 30 },
        });
        const started = Date.now();
        expect(upstream(await forward(input("small", { stream }), silent.deps))).toBe("timeout");
        expect(Date.now() - started).toBeLessThan(1000);
      });
    }

    it("a stream answered 200 with something other than an event stream is server", async () => {
      const { deps } = setup({ respond: () => Promise.resolve(Response.json({ choices: [] })) });
      expect(upstream(await forward(input("small"), deps))).toBe("server");
    });

    it("a failure after the provider's headers carries no class: it does not count", async () => {
      const { deps } = setup({ respond: () => Promise.resolve(new Response('{"id":')) });
      const response = await forward(input("small", { stream: false }), deps);
      expect(response.status).toBe(502);
      expect(upstream(response)).toBeNull();
    });

    it("a success carries no class", async () => {
      const { deps } = setup({});
      expect(upstream(await forward(input("small"), deps))).toBeNull();
    });
  });

  describe("stream:false", () => {
    const complete = { id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] };

    it("reads the whole body, checks it is JSON and returns it", async () => {
      const raw = JSON.stringify(complete);
      const { deps } = setup({ respond: () => Promise.resolve(new Response(raw)) });
      const response = await forward(input("small", { stream: false }), deps);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.get("x-llm-router-reason")).toBe("FORWARDED");
      expect(await response.text()).toBe(raw);
    });

    it("treats an absent stream field as stream:false", async () => {
      const { deps } = setup({ respond: () => Promise.resolve(Response.json(complete)) });
      const request = input("small");
      delete request.body.stream;
      expect((await forward(request, deps)).status).toBe(200);
    });

    it("waits past headersMs for the headers: a provider sends them with the finished answer", async () => {
      const { deps } = setup({
        respond: () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(Response.json(complete));
            }, 300);
          }),
        timeouts: { headersMs: 100, totalMs: 1200 },
      });
      const response = await forward(input("small", { stream: false }), deps);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(complete);
    });

    it("returns 502 with class timeout when no headers arrive within totalMs", async () => {
      const { deps } = setup({
        respond: () => new Promise<Response>(() => undefined),
        timeouts: { headersMs: 30, totalMs: 200 },
      });
      const started = Date.now();
      const response = await forward(input("small", { stream: false }), deps);
      expect(Date.now() - started).toBeGreaterThanOrEqual(190);
      expect(response.headers.get("x-llm-router-upstream")).toBe("timeout");
      await expectError(response, 502, "UPSTREAM_ERROR");
    });

    it("returns 502 UPSTREAM_ERROR for truncated or non-object JSON", async () => {
      for (const raw of ['{"id":"x","choices":[', "42", "null", ""]) {
        const { deps } = setup({ respond: () => Promise.resolve(new Response(raw)) });
        await expectError(
          await forward(input("small", { stream: false }), deps),
          502,
          "UPSTREAM_ERROR",
        );
      }
    });

    it("returns 502 UPSTREAM_ERROR when the body does not finish within totalMs", async () => {
      const { deps } = setup({
        respond: () => Promise.resolve(sseResponse(['{"id":', HANG]).response),
        timeouts: { totalMs: 30 },
      });
      const started = Date.now();
      await expectError(
        await forward(input("small", { stream: false }), deps),
        502,
        "UPSTREAM_ERROR",
      );
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  describe("logging", () => {
    it("logs upstream_started and request_completed for a buffered answer", async () => {
      const { deps, capture } = setup({ respond: () => Promise.resolve(Response.json({})) });
      await forward(input("small", { stream: false }), deps);
      expect(capture.events().map((line) => line.event)).toEqual([
        "upstream_started",
        "request_completed",
      ]);
      expect(capture.events()[1]).toMatchObject({
        requestId: "req-12345678",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        tier: "small",
        status: 200,
        reason: "FORWARDED",
      });
    });

    it("logs request_completed for a stream only once the stream has ended", async () => {
      const { deps, capture } = setup({});
      const response = await forward(input("small"), deps);
      expect(capture.events().map((line) => line.event)).toEqual(["upstream_started"]);
      await readText(response.body);
      expect(capture.events()[1]).toMatchObject({ event: "request_completed", status: 200 });
    });

    it("logs request_failed with UPSTREAM_ERROR when a stream breaks", async () => {
      const { deps, capture } = setup({
        respond: () => Promise.resolve(sseResponse([BREAK]).response),
      });
      await readText((await forward(input("small"), deps)).body);
      expect(capture.events()[1]).toMatchObject({
        event: "request_failed",
        reason: "UPSTREAM_ERROR",
      });
    });

    it("logs request_failed with the reason and status for early failures", async () => {
      const { deps, capture } = setup({});
      await forward(input("missing"), deps);
      expect(capture.events()).toEqual([
        expect.objectContaining({ event: "request_failed", reason: "UNKNOWN_TIER", status: 404 }),
      ]);
    });

    it("never logs the prompt text or the key", async () => {
      const cases = [
        setup({}),
        setup({ respond: () => Promise.reject(new Error(PROMPT_MARKER)) }),
        setup({ respond: () => Promise.resolve(new Response(PROMPT_MARKER, { status: 500 })) }),
      ];
      for (const { deps, capture } of cases) {
        await readText((await forward(input("frontier"), deps)).body);
        const all = capture.lines.join("\n");
        expect(all).not.toContain(PROMPT_MARKER);
        expect(all).not.toContain("test-key-1");
      }
    });
  });
});
