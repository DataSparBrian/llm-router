import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { CHUNKS, startMockProvider } from "../src/server.ts";

let mock: Awaited<ReturnType<typeof startMockProvider>>;

beforeAll(async () => {
  mock = await startMockProvider({ port: 0, timeScale: 0.05 });
});

afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
});

const arm = (mode: string) =>
  fetch(`${mock.url}/__control/next-fault`, { method: "POST", body: JSON.stringify({ mode }) });

function messages(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = { "x-api-key": "k", "anthropic-version": "2026-10-21" },
): Promise<Response> {
  const body = {
    model: "claude-mock",
    max_tokens: 100,
    messages: [{ role: "user", content: "hello123" }],
    ...overrides,
  };
  return fetch(`${mock.url}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body) });
}

type Event = { type: string; [key: string]: unknown };

function events(text: string): Event[] {
  return text
    .split("\n\n")
    .filter((block) => block !== "")
    .map((block) => {
      const [name, data] = block.split("\n");
      const event = JSON.parse(data?.replace("data: ", "") ?? "") as Event;
      expect(name).toBe(`event: ${event.type}`);
      return event;
    });
}

test("a complete answer has the Claude shape and predictable usage", async () => {
  const response = await messages({ system: "four" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: CHUNKS.join("") }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: CHUNKS.length },
  });
});

test("a stream has the Claude events in order, with a ping", async () => {
  const response = await messages({ stream: true });
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const all = events(await response.text());
  expect(all.map((event) => event.type)).toEqual([
    "message_start",
    "content_block_start",
    "ping",
    ...CHUNKS.map(() => "content_block_delta"),
    "content_block_stop",
    "message_delta",
    "message_stop",
  ]);
  expect(all.at(-2)).toMatchObject({
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: CHUNKS.length },
  });
});

test("it refuses what the real API refuses, with its error shape", async () => {
  const system = [{ role: "system", content: "x" }];
  for (const wrong of [
    { temperature: 0 },
    { top_p: 0.5 },
    { max_tokens: undefined },
    { messages: system },
  ]) {
    const response = await messages(wrong);
    expect(response.status, JSON.stringify(wrong)).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  }
  expect((await messages({}, { "anthropic-version": "2026-10-21" })).status).toBe(401);
  expect((await messages({}, { "x-api-key": "k" })).status).toBe(400);
});

test("overloaded-event sends an error event inside a 200 stream", async () => {
  await arm("overloaded-event");
  const response = await messages({ stream: true });
  expect(response.status).toBe(200);
  expect(events(await response.text()).at(-1)).toMatchObject({
    type: "error",
    error: { type: "overloaded_error" },
  });
});

test("long-thinking opens with a thinking block and pings before any text", async () => {
  await arm("long-thinking");
  const all = events(await (await messages({ stream: true })).text());
  expect(all[1]).toMatchObject({
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "" },
  });
  const firstText = all.findIndex((event) => event.type === "content_block_delta");
  expect(all.slice(0, firstText).filter((event) => event.type === "ping").length).toBeGreaterThan(
    2,
  );
  expect(all.at(-1)?.type).toBe("message_stop");
});

test("the shared faults work here too, and requests count by model", async () => {
  await arm("before-first-token");
  expect((await messages()).status).toBe(500);
  await arm("mid-stream");
  const broken = await messages({ stream: true });
  await expect(broken.text()).rejects.toThrow();
  const stats = (await (await fetch(`${mock.url}/__control/stats`)).json()) as {
    by_model: Record<string, number>;
  };
  expect(stats.by_model["claude-mock"]).toBe(2);
});

test("a fault only for the Claude format is refused on the OpenAI path", async () => {
  await arm("overloaded-event");
  const response = await fetch(`${mock.url}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ messages: [], stream: true }),
  });
  expect(response.status).toBe(409);
});
