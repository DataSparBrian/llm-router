import { sseErrorEvent, type ChatRequest, type GatewayConfig } from "@llm-router/contracts";
import { describe, expect, it } from "vitest";
import { anthropic } from "../src/adapters/anthropic.ts";
import type { AdapterContext, GatewayTier } from "../src/adapters/types.ts";
import { forward, type ForwardDeps } from "../src/forward.ts";
import { PROMPT_MARKER, captureLog, readText, sseResponse } from "./helpers.ts";

const ID = "req-12345678";
const TIER: GatewayTier = {
  origin_variable: "tier_claude_origin",
  base_path: "/v1/",
  model: "example-claude-model",
  adapter: "anthropic",
  api_key_variable: "tier_claude_key",
};
const USER = { role: "user", content: PROMPT_MARKER } as const;

function chat(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return { messages: [USER], max_tokens: 64, ...overrides };
}

// The translated request: its parsed body and what surrounds it.
function translated(body: ChatRequest, tier: GatewayTier = TIER) {
  const request = anthropic.request(body, tier, "test-key-1");
  if (request === "UNSUPPORTED_REQUEST") throw new Error("refused");
  return { ...request, body: JSON.parse(request.body) as Record<string, unknown> };
}

function context() {
  let unknownStops = 0;
  const value: AdapterContext = { nowS: 1234, onUnknownStop: () => (unknownStops += 1) };
  return { value, unknownStops: () => unknownStops };
}

const claudeEvent = (type: string, fields: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const textDelta = (text: string, index = 0) =>
  claudeEvent("content_block_delta", { index, delta: { type: "text_delta", text } });
const START = claudeEvent("message_start", {
  message: {
    id: "msg_1",
    model: "example-claude-model",
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 4,
      output_tokens: 1,
    },
  },
});
const TEXT_BLOCK = claudeEvent("content_block_start", {
  index: 0,
  content_block: { type: "text", text: "" },
});
const stopWith = (reason: string | null, output = 7) =>
  claudeEvent("message_delta", {
    delta: { stop_reason: reason, stop_sequence: null },
    usage: { output_tokens: output },
  });
const STOP = claudeEvent("message_stop");
const OK = [
  START,
  TEXT_BLOCK,
  claudeEvent("ping"),
  textDelta("Hé "),
  textDelta("there"),
  claudeEvent("content_block_stop", { index: 0 }),
  stopWith("end_turn"),
  STOP,
];

const chunk = (delta: object, finish: string | null = null) => ({
  id: "msg_1",
  object: "chat.completion.chunk",
  created: 1234,
  model: "example-claude-model",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const sse = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
const OK_TRANSLATED = [
  sse(chunk({ role: "assistant", content: "" })),
  ": started\n\n",
  ": ping\n\n",
  sse(chunk({ content: "Hé " })),
  sse(chunk({ content: "there" })),
  sse(chunk({}, "stop")),
  sse({
    ...chunk({}),
    choices: [],
    usage: { prompt_tokens: 17, completion_tokens: 7, total_tokens: 24 },
  }),
  "data: [DONE]\n\n",
].join("");

function setup(respond: () => Response, options: { origin?: string } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const capture = captureLog();
  const variables: Record<string, string> = {
    tier_claude_origin: options.origin ?? "https://provider.test",
    tier_claude_key: "test-key-1",
  };
  const config: GatewayConfig = { tiers: { claude: TIER } };
  const deps: ForwardDeps = {
    config,
    getVariable: (name) => variables[name] ?? null,
    fetch: (url, init) => {
      calls.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
      return Promise.resolve(respond());
    },
    timeouts: { headersMs: 1000, idleMs: 1000, totalMs: 1000 },
    log: capture.log,
    now: () => 1_234_000,
  };
  const send = (body: ChatRequest, unsupportedFields: "drop" | "refuse" = "drop") =>
    forward({ tier: "claude", body, requestId: ID, startedAt: 1_234_000, unsupportedFields }, deps);
  return { send, calls, capture };
}

const streamed = async (steps: string[]) => {
  const s = setup(() => sseResponse(steps).response);
  const response = await s.send(chat({ stream: true }));
  return { text: await readText(response.body), response, capture: s.capture };
};

describe("the request to the Claude Messages API", () => {
  it("goes to base_path + /messages with the key and the API version", () => {
    const request = translated(chat());
    expect(request.path).toBe("/v1/messages");
    expect(request.headers).toEqual({
      "x-api-key": "test-key-1",
      "anthropic-version": "2026-10-21",
    });
    expect(request.body).toEqual({
      model: "example-claude-model",
      max_tokens: 64,
      messages: [USER],
    });
    expect(request.dropped).toEqual([]);
  });

  it("moves system messages, wherever they are, into system, joined with a newline", () => {
    const { body } = translated(
      chat({
        messages: [
          { role: "system", content: "one" },
          USER,
          { role: "assistant", content: "a" },
          { role: "system", content: "two" },
          { role: "user", content: "b" },
        ],
      }),
    );
    expect(body.system).toBe("one\ntwo");
    expect(body.messages).toEqual([
      USER,
      { role: "assistant", content: "a" },
      { role: "user", content: "b" },
    ]);
  });

  it("prefers max_completion_tokens to max_tokens", () => {
    expect(translated(chat({ max_completion_tokens: 9 })).body.max_tokens).toBe(9);
  });

  it("turns stop into a list of stop_sequences", () => {
    expect(translated(chat({ stop: "END" })).body.stop_sequences).toEqual(["END"]);
    expect(translated(chat({ stop: ["A", "B"] })).body.stop_sequences).toEqual(["A", "B"]);
  });

  it("asks for a stream only when the client did, without stream_options", () => {
    const { body } = translated(chat({ stream: true, stream_options: { include_usage: true } }));
    expect(body.stream).toBe(true);
    expect(body).not.toHaveProperty("stream_options");
    expect(translated(chat({ stream: false })).body).not.toHaveProperty("stream");
  });

  it("drops temperature, top_p and user, and says so", () => {
    const { body, dropped } = translated(chat({ user: "u", top_p: 1, temperature: 0, n: 1 }));
    expect(dropped).toEqual(["temperature", "top_p", "user"]);
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model"]);
  });

  it("sends the tier's effort", () => {
    const { body } = translated(chat(), { ...TIER, effort: "low" });
    expect(body.output_config).toEqual({ effort: "low" });
  });

  it("refuses what the API cannot take: no user message, an assistant message last, no limit", () => {
    const noLimit = chat();
    delete noLimit.max_tokens;
    for (const body of [
      chat({ messages: [{ role: "system", content: "s" }] }),
      chat({ messages: [{ role: "assistant", content: "a" }] }),
      chat({ messages: [USER, { role: "assistant", content: "a" }] }),
      chat({
        messages: [USER, { role: "assistant", content: "a" }, { role: "system", content: "s" }],
      }),
      noLimit,
    ]) {
      expect(anthropic.request(body, TIER, "k")).toBe("UNSUPPORTED_REQUEST");
    }
  });
});

describe("a complete Claude answer", () => {
  const message = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "example-claude-model",
      content: [
        { type: "thinking", thinking: "HIDDEN", signature: "x" },
        { type: "text", text: "Hello " },
        { type: "text", text: "there" },
      ],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 },
      ...overrides,
    });
  const read = (text: string, c = context()) => {
    const answer = anthropic.complete(text, c.value);
    return answer === undefined ? undefined : (JSON.parse(answer) as Record<string, unknown>);
  };

  it("becomes one chat completion with the text only", () => {
    expect(read(message())).toEqual({
      id: "msg_1",
      object: "chat.completion",
      created: 1234,
      model: "example-claude-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello there" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 },
    });
  });

  it("maps every stop reason; an unknown one is stop, and reported", () => {
    for (const [reason, expected, unknown] of [
      ["end_turn", "stop", 0],
      ["stop_sequence", "stop", 0],
      ["max_tokens", "length", 0],
      ["model_context_window_exceeded", "length", 0],
      ["refusal", "content_filter", 0],
      ["something_new", "stop", 1],
      ["constructor", "stop", 1],
      [null, "stop", 1],
    ] as const) {
      const c = context();
      const answer = read(message({ stop_reason: reason }), c);
      expect(answer?.choices, String(reason)).toMatchObject([{ finish_reason: expected }]);
      expect(c.unknownStops(), String(reason)).toBe(unknown);
    }
  });

  it("leaves usage out when a count is missing or wrong, so it is never guessed", () => {
    for (const usage of [
      undefined,
      {},
      { input_tokens: 1 },
      { input_tokens: -1, output_tokens: 1 },
    ]) {
      expect(read(message({ usage }))).not.toHaveProperty("usage");
    }
  });

  it("refuses anything that is not a message", () => {
    for (const text of ["", "null", "42", "{}", '{"type":"error"}', message({ content: "x" })]) {
      expect(read(text)).toBeUndefined();
    }
  });
});

describe("a Claude stream", () => {
  it("becomes chat chunks, comments for hidden work, usage and [DONE]", async () => {
    const { text, capture } = await streamed(OK);
    expect(text).toBe(OK_TRANSLATED);
    expect(capture.events().at(-1)).toMatchObject({ event: "request_completed" });
  });

  it("gives the same chunks when it arrives one byte at a time", async () => {
    const bytes = new TextEncoder().encode(OK.join(""));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const headers = { "content-type": "text/event-stream" };
    const s = setup(() => new Response(body, { headers }));
    const response = await s.send(chat({ stream: true }));
    expect(await readText(response.body)).toBe(OK_TRANSLATED);
  });

  it("says started once, at the first block of any type, and never shows thinking", async () => {
    const thinking = [
      claudeEvent("content_block_start", {
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "thinking_delta", thinking: "HIDDEN" },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "signature_delta", signature: "HIDDEN" },
      }),
      claudeEvent("brand_new_event", { note: "HIDDEN" }),
    ];
    const { text } = await streamed([START, ...thinking, ...OK.slice(1)]);
    expect(text).toBe(OK_TRANSLATED);
  });

  // The event shapes of the real run (docs/results/m7-claude-check.md), with invented text.
  it("reads the real API's events, with the fields the adapter does not use", async () => {
    const usage = {
      input_tokens: 25,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      output_tokens: 8,
      service_tier: "standard",
    };
    const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [] };
    const { text } = await streamed([
      claudeEvent("message_start", {
        message: { ...message, container: null, stop_reason: null, stop_details: null, usage },
      }),
      claudeEvent("content_block_start", {
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      }),
      claudeEvent("ping"),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "thinking_delta", thinking: "HIDDEN" },
      }),
      claudeEvent("content_block_delta", {
        index: 0,
        delta: { type: "signature_delta", signature: "HIDDEN" },
      }),
      claudeEvent("content_block_stop", { index: 0 }),
      claudeEvent("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
      textDelta("Bonjour", 1),
      claudeEvent("content_block_stop", { index: 1 }),
      claudeEvent("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null, stop_details: null },
        usage: { ...usage, output_tokens: 94, output_tokens_details: { thinking_tokens: 87 } },
      }),
      STOP,
    ]);
    expect(text).not.toContain("HIDDEN");
    expect(text).toContain('"content":"Bonjour"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain('"prompt_tokens":25,"completion_tokens":94');
  });

  it("counts output from the last message_delta, which is cumulative", async () => {
    const { text } = await streamed([
      START,
      TEXT_BLOCK,
      stopWith(null, 2),
      stopWith("max_tokens", 9),
      STOP,
    ]);
    expect(text).toContain('"completion_tokens":9');
    expect(text).toContain('"finish_reason":"length"');
    expect(text.match(/"finish_reason":"/gu)).toHaveLength(1);
  });

  it("sends no usage chunk when the provider gave no counts", async () => {
    const { text } = await streamed([
      claudeEvent("message_start", { message: { id: "msg_1", model: "m" } }),
      stopWith("end_turn"),
      STOP,
    ]);
    expect(text).not.toContain('"usage"');
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("logs an unknown stop reason without its text", async () => {
    const { capture } = await streamed([START, TEXT_BLOCK, stopWith("SOMETHING_NEW"), STOP]);
    expect(capture.events()).toContainEqual(
      expect.objectContaining({ event: "stop_reason_unknown", tier: "claude", requestId: ID }),
    );
    expect(capture.lines.join("\n")).not.toContain("SOMETHING_NEW");
  });

  it("ends with our error event, without the provider's text, on every kind of failure", async () => {
    const error = claudeEvent("error", {
      error: { type: "overloaded_error", message: `${PROMPT_MARKER} detail` },
    });
    for (const ending of [
      [error],
      [], // ended without message_stop
      ["data: [DONE]\n\n"], // another protocol's end is not this one's
      ["event: content_block_delta\ndata: {broken\n\n", ...OK.slice(-2)],
    ]) {
      const { text, capture } = await streamed([START, TEXT_BLOCK, textDelta("a"), ...ending]);
      expect(text.endsWith(sseErrorEvent("UPSTREAM_ERROR", ID))).toBe(true);
      expect(text).not.toContain(PROMPT_MARKER);
      expect(text).not.toContain("[DONE]");
      expect(capture.events().at(-1)).toMatchObject({
        event: "request_failed",
        reason: "UPSTREAM_ERROR",
      });
    }
  });

  it("accepts a final message_stop without its blank line", async () => {
    const { text } = await streamed([...OK.slice(0, -1), STOP.trimEnd()]);
    expect(text).toBe(OK_TRANSLATED);
  });
});

describe("a Claude tier behind forward", () => {
  const complete = () =>
    Response.json({
      id: "msg_1",
      type: "message",
      model: "m",
      content: [{ type: "text", text: "hi" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });

  it("sends the key as x-api-key only, over https", async () => {
    const { send, calls } = setup(complete);
    expect((await send(chat())).status).toBe(200);
    expect(calls[0]?.url).toBe("https://provider.test/v1/messages");
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("x-api-key")).toBe("test-key-1");
    expect(headers.has("authorization")).toBe(false);
  });

  it("refuses to send the key over plain http to another host", async () => {
    const { send, calls } = setup(complete, { origin: "http://provider.test" });
    const response = await send(chat());
    expect(response.headers.get("x-llm-router-reason")).toBe("CONFIG_INVALID");
    expect(calls).toHaveLength(0);
  });

  it("names dropped fields in a header, complete and streamed", async () => {
    const plain = await setup(complete).send(chat({ temperature: 0, user: "u" }));
    expect(plain.headers.get("x-llm-router-dropped")).toBe("temperature,user");
    const stream = await setup(() => sseResponse(OK).response).send(
      chat({ stream: true, top_p: 1 }),
    );
    expect(stream.headers.get("x-llm-router-dropped")).toBe("top_p");
    await readText(stream.body);
    const none = await setup(complete).send(chat());
    expect(none.headers.has("x-llm-router-dropped")).toBe(false);
  });

  it("refuses dropped fields before the call for a tenant that wants that", async () => {
    const { send, calls } = setup(complete);
    const refused = await send(chat({ temperature: 0 }), "refuse");
    expect(refused.status).toBe(400);
    expect(refused.headers.get("x-llm-router-reason")).toBe("UNSUPPORTED_REQUEST");
    expect(calls).toHaveLength(0);
    expect((await send(chat(), "refuse")).status).toBe(200);
  });

  it("refuses a request the API cannot take before the call", async () => {
    const { send, calls } = setup(complete);
    const response = await send(chat({ messages: [{ role: "system", content: "s" }] }));
    expect(response.status).toBe(400);
    expect(response.headers.get("x-llm-router-reason")).toBe("UNSUPPORTED_REQUEST");
    expect(calls).toHaveLength(0);
  });
});
