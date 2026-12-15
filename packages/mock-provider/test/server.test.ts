import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockProvider } from "../src/server.ts";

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

const chatBody = (stream: boolean) =>
  JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream });

function chat(stream: boolean, signal?: AbortSignal): Promise<Response> {
  return fetch(`${mock.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: chatBody(stream),
    ...(signal ? { signal } : {}),
  });
}

function arm(mode: string): Promise<Response> {
  return fetch(`${mock.url}/__control/next-fault`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
}

// Extracts the content deltas and the [DONE] marker from an SSE body.
function sseEvents(text: string): string[] {
  return text
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map((block) => block.slice("data: ".length))
    .map((data) => {
      if (data === "[DONE]") return data;
      const parsed = JSON.parse(data) as { choices: { delta: { content?: string } }[] };
      return parsed.choices[0]?.delta.content ?? "";
    });
}

const CHUNKS = ["mock-0 ", "mock-1 ", "mock-2 ", "mock-3 ", "mock-4 "];

describe("normal answers", () => {
  test("streaming sends five chunks in order, then [DONE]", async () => {
    const response = await chat(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(sseEvents(await response.text())).toEqual([...CHUNKS, "[DONE]"]);
  });

  test("non-streaming returns the joined content as one JSON body", async () => {
    const response = await chat(false);
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(CHUNKS.join(""));
  });
});

describe("faults armed out of band", () => {
  test("before-first-token answers 500, and only once", async () => {
    expect((await arm("before-first-token")).status).toBe(204);
    expect((await chat(true)).status).toBe(500);
    expect((await chat(true)).status).toBe(200);
  });

  test("mid-stream closes the connection after chunk 2", async () => {
    await arm("mid-stream");
    const response = await chat(true);
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let received = "";
    let failed = false;
    try {
      for (;;) {
        const part = await reader?.read();
        if (!part || part.done) break;
        received += decoder.decode(part.value);
      }
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(sseEvents(received)).toEqual(CHUNKS.slice(0, 3));
  });

  test("slow-headers delays the response headers", async () => {
    await arm("slow-headers");
    const started = Date.now();
    const response = await chat(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(700); // 15 s x 0.05
    expect(response.status).toBe(200);
    await response.text();
  });

  test("stall sends chunk 0, then nothing", async () => {
    await arm("stall");
    const controller = new AbortController();
    const response = await chat(true, controller.signal);
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(sseEvents(new TextDecoder().decode(first?.value))).toEqual([CHUNKS[0]]);
    const next = await Promise.race([
      reader?.read().then(() => "data"),
      new Promise((resolve) =>
        setTimeout(() => {
          resolve("silence");
        }, 300),
      ),
    ]);
    expect(next).toBe("silence");
    controller.abort();
  });

  test("truncated-json cuts a non-streaming body short", async () => {
    await arm("truncated-json");
    const response = await chat(false);
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
  });

  test("an unknown fault mode is rejected", async () => {
    expect((await arm("explode")).status).toBe(400);
  });

  test("control calls do not consume an armed fault", async () => {
    await arm("before-first-token");
    await arm("explode");
    expect((await chat(true)).status).toBe(500);
  });
});

test("unknown paths answer 404", async () => {
  expect((await fetch(`${mock.url}/nope`)).status).toBe(404);
});
