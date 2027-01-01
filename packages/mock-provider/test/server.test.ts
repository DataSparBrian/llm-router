import { request as httpRequest } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, test } from "vitest";
import {
  CHUNKS,
  DECISION_PATH,
  DECISION_YES_MARKER,
  mockUsage,
  startMockProvider,
} from "../src/server.ts";

let mock: Awaited<ReturnType<typeof startMockProvider>>;

beforeAll(async () => {
  mock = await startMockProvider({ port: 0, timeScale: 0.05 });
});

afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  expect((await control("reset")).status).toBe(204);
});

const chatBody = (stream: boolean, includeUsage = false) =>
  JSON.stringify({
    messages: [{ role: "user", content: "hi" }],
    stream,
    ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
  });

function chat(
  stream: boolean,
  signal?: AbortSignal,
  base = mock.url,
  includeUsage = false,
): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: chatBody(stream, includeUsage),
    ...(signal ? { signal } : {}),
  });
}

function control(path: string, body?: unknown, method = "POST"): Promise<Response> {
  return fetch(`${mock.url}/__control/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const arm = (mode: string) => control("next-fault", { mode });

async function stats(): Promise<{
  chat_requests: number;
  faults_fired: number;
  armed: string | null;
}> {
  return (await (await control("stats", undefined, "GET")).json()) as {
    chat_requests: number;
    faults_fired: number;
    armed: string | null;
  };
}

// Content deltas and the [DONE] marker from an SSE body; events without content are skipped.
function sseContent(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split("\n\n")) {
    if (!block.startsWith("data: ")) continue;
    const data = block.slice("data: ".length);
    if (data === "[DONE]") {
      out.push(data);
      continue;
    }
    const parsed = JSON.parse(data) as { choices: { delta: { content?: string } }[] };
    const content = parsed.choices[0]?.delta.content;
    if (content !== undefined) out.push(content);
  }
  return out;
}

// Reads a streaming body until it ends or breaks, returning what arrived and whether it broke.
async function drain(response: Response): Promise<{ text: string; broke: boolean }> {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const part = await reader?.read();
      if (!part || part.done) return { text, broke: false };
      text += decoder.decode(part.value, { stream: true });
    }
  } catch {
    return { text, broke: true };
  }
}

async function expectNormalStream() {
  const response = await chat(true);
  expect(response.status).toBe(200);
  expect(sseContent(await response.text())).toEqual([...CHUNKS, "[DONE]"]);
}

describe("normal answers", () => {
  test("streaming sends five content chunks, a stop chunk, then [DONE]", async () => {
    const response = await chat(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const text = await response.text();
    expect(sseContent(text)).toEqual([...CHUNKS, "[DONE]"]);
    expect(text).toContain('"finish_reason":"stop"');
  });

  test("non-streaming returns the joined content, model and usage", async () => {
    const response = await chat(false);
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = (await response.json()) as {
      model: string;
      usage: { total_tokens: number };
      choices: { message: { content: string }; finish_reason: string }[];
    };
    expect(body.choices[0]?.message.content).toBe(CHUNKS.join(""));
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(body.model).toBe("mock-model");
    expect(body.usage).toEqual(mockUsage([{ content: "hi" }]));
  });

  test("usage is deterministic: content bytes / 4 rounded up, one completion token per chunk", () => {
    expect(mockUsage([{ content: "hi" }, { content: "hello" }])).toEqual({
      prompt_tokens: 2,
      completion_tokens: CHUNKS.length,
      total_tokens: 2 + CHUNKS.length,
    });
  });

  test("a stream sends a final usage chunk, with no choices, only when asked", async () => {
    const plain = await (await chat(true)).text();
    expect(plain).not.toContain('"usage"');
    const text = await (await chat(true, undefined, mock.url, true)).text();
    const events = text.split("\n\n").filter((e) => e !== "");
    expect(events.at(-1)).toBe("data: [DONE]");
    const usage = JSON.parse(events.at(-2)?.slice("data: ".length) ?? "") as {
      choices: unknown[];
      usage: unknown;
    };
    expect(usage.choices).toEqual([]);
    expect(usage.usage).toEqual(mockUsage([{ content: "hi" }]));
  });

  test("the no-usage fault leaves usage out of both kinds of answer", async () => {
    await arm("no-usage");
    expect(await (await chat(false)).text()).not.toContain('"usage"');
    await arm("no-usage");
    expect(await (await chat(true, undefined, mock.url, true)).text()).not.toContain('"usage"');
  });
});

describe("faults armed out of band, each firing exactly once", () => {
  test("before-first-token answers 500", async () => {
    expect((await arm("before-first-token")).status).toBe(204);
    expect((await chat(true)).status).toBe(500);
    await expectNormalStream();
  });

  test("drop-before-headers closes the connection without an answer", async () => {
    for (const stream of [true, false]) {
      await arm("drop-before-headers");
      await expect(chat(stream)).rejects.toThrow();
    }
  });

  test("drop-before-content sends a role-only chunk, then breaks the connection", async () => {
    await arm("drop-before-content");
    const response = await chat(true);
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    const first = await reader?.read();
    const text = new TextDecoder().decode(first?.value);
    expect(text).toContain('"delta":{"role":"assistant"}');
    expect(text).not.toContain("mock-0");
    await expect(reader?.read()).rejects.toThrow();
  });

  test("mid-stream breaks the connection after content chunk 2", async () => {
    await arm("mid-stream");
    const { text, broke } = await drain(await chat(true));
    expect(broke).toBe(true);
    expect(sseContent(text)).toEqual(CHUNKS.slice(0, 3));
    await expectNormalStream();
  });

  test("slow-headers delays the response headers", async () => {
    await arm("slow-headers");
    const started = Date.now();
    const response = await chat(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(700); // 15 s x 0.05
    expect(sseContent(await response.text())).toEqual([...CHUNKS, "[DONE]"]);
    await expectNormalStream();
  });

  test("stall sends chunk 0, then nothing", async () => {
    await arm("stall");
    const controller = new AbortController();
    const response = await chat(true, controller.signal);
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(sseContent(new TextDecoder().decode(first?.value))).toEqual([CHUNKS[0]]);
    const next = await Promise.race([
      reader?.read().then(() => "data"),
      new Promise((resolve) => {
        setTimeout(() => {
          resolve("silence");
        }, 300);
      }),
    ]);
    expect(next).toBe("silence");
    controller.abort();
    await expectNormalStream();
  });

  test("truncated-json declares the full length but sends exactly half, then breaks", async () => {
    await arm("truncated-json");
    const port = new URL(mock.url).port;
    const result = await new Promise<{ declared: number; received: number; broke: boolean }>(
      (resolve) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/v1/chat/completions",
            method: "POST",
            headers: { "content-type": "application/json" },
          },
          (res) => {
            let received = 0;
            const declared = Number(res.headers["content-length"]);
            res.on("data", (chunk: Buffer) => {
              received += chunk.length;
            });
            res.on("end", () => {
              resolve({ declared, received, broke: false });
            });
            res.on("error", () => {
              resolve({ declared, received, broke: true });
            });
            res.on("aborted", () => {
              resolve({ declared, received, broke: true });
            });
          },
        );
        req.end(chatBody(false));
      },
    );
    expect(result.broke).toBe(true);
    expect(result.declared).toBeGreaterThan(0);
    expect(result.received).toBe(Math.floor(result.declared / 2));
    expect((await chat(false)).status).toBe(200);
  });
});

describe("control endpoint", () => {
  test("reset clears an armed fault", async () => {
    await arm("before-first-token");
    expect((await control("reset")).status).toBe(204);
    await expectNormalStream();
  });

  test("an unknown fault mode is rejected and does not disturb the armed one", async () => {
    await arm("before-first-token");
    expect((await arm("explode")).status).toBe(400);
    expect((await chat(true)).status).toBe(500);
  });

  test("unknown control paths answer 404 and arm nothing", async () => {
    expect((await control("whatever", { mode: "before-first-token" })).status).toBe(404);
    await expectNormalStream();
  });

  test.each([
    ["mid-stream", false],
    ["stall", false],
    ["truncated-json", true],
  ])(
    "a %s fault does not apply when stream=%s: 409, and the fault stays armed",
    async (mode, stream) => {
      await arm(mode);
      const response = await chat(stream);
      expect(response.status).toBe(409);
      expect((await stats()).armed).toBe(mode);
    },
  );

  test("stats count chat requests and fired faults, and reset zeroes them", async () => {
    await arm("before-first-token");
    await chat(true);
    await (await chat(false)).text();
    expect(await stats()).toMatchObject({
      chat_requests: 2,
      decision_requests: 0,
      faults_fired: 1,
      armed: null,
    });
    await control("reset");
    expect(await stats()).toEqual({
      chat_requests: 0,
      decision_requests: 0,
      by_model: {},
      faults_fired: 0,
      armed: null,
    });
  });
});

describe("lifecycle", () => {
  test("close() during a stall returns promptly and leaves no timers running", async () => {
    const own = await startMockProvider({ port: 0, timeScale: 1 });
    await fetch(`${own.url}/__control/next-fault`, {
      method: "POST",
      body: JSON.stringify({ mode: "stall" }),
    });
    const response = await chat(true, undefined, own.url);
    await response.body?.getReader().read();
    const started = Date.now();
    await own.close();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(own.pendingTimers()).toBe(0);
  });

  test("a port that is already in use rejects instead of hanging", async () => {
    const port = Number(new URL(mock.url).port);
    await expect(startMockProvider({ port })).rejects.toThrow(/EADDRINUSE/);
  });

  test.each([
    [{ port: -1 }],
    [{ port: 70000 }],
    [{ port: 0, timeScale: Number.NaN }],
    [{ port: 0, timeScale: 0 }],
  ])("invalid options %j are rejected", async (options) => {
    await expect(startMockProvider(options)).rejects.toThrow(/invalid/);
  });
});

test("unknown paths answer 404", async () => {
  expect((await fetch(`${mock.url}/nope`)).status).toBe(404);
});

describe("fake decision endpoint (M5)", () => {
  const decide = (url: string, state: string) =>
    fetch(`${url}${DECISION_PATH}`, {
      method: "POST",
      body: JSON.stringify({
        state,
        questions: {
          a: { type: "noul", instructions: "q?" },
          b: { type: "noul", instructions: "r?" },
        },
      }),
    });

  it("answers every question with the configured score; the marker scores 1", async () => {
    const mock = await startMockProvider({ port: 0, host: "127.0.0.1" });
    try {
      expect(await (await decide(mock.url, "text")).json()).toMatchObject({
        answers: { a: { noul: 0 }, b: { noul: 0 } },
      });
      expect(await (await decide(mock.url, `x ${DECISION_YES_MARKER}`)).json()).toMatchObject({
        answers: { a: { noul: 1 } },
      });
      await fetch(`${mock.url}/__control/decision`, {
        method: "POST",
        body: JSON.stringify({ noul: 0.4, status: 503 }),
      });
      expect((await decide(mock.url, "text")).status).toBe(503);
      const stats = (await (await fetch(`${mock.url}/__control/stats`)).json()) as Record<
        string,
        number
      >;
      expect(stats.decision_requests).toBe(3);
    } finally {
      await mock.close();
    }
  });
});

test("counts chat requests by the model name in the body", async () => {
  const mock = await startMockProvider({ port: 0, host: "127.0.0.1" });
  try {
    for (const model of ["small-model", "small-model", "large-model"]) {
      const response = await fetch(`${mock.url}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model, messages: [{ role: "user", content: "x" }] }),
      });
      await response.text();
    }
    const stats = (await (await fetch(`${mock.url}/__control/stats`)).json()) as {
      by_model: Record<string, number>;
    };
    expect(stats.by_model).toEqual({ "small-model": 2, "large-model": 1 });
  } finally {
    await mock.close();
  }
});

describe("a fault armed for one model (M6 Task 2)", () => {
  const chatFor = (model: string) =>
    fetch(`${mock.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: true }),
    });

  test("every request for that model gets the status until cleared; other models are served", async () => {
    expect((await control("model-fault", { model: "small-model", status: 503 })).status).toBe(204);
    for (let i = 0; i < 3; i += 1) expect((await chatFor("small-model")).status).toBe(503);
    const other = await chatFor("economy-model");
    expect(other.status).toBe(200);
    await other.text();
    expect((await control("model-fault", { model: "small-model", status: 0 })).status).toBe(204);
    const cleared = await chatFor("small-model");
    expect(cleared.status).toBe(200);
    await cleared.text();
  });

  test("reset clears it; a bad request is 400", async () => {
    await control("model-fault", { model: "small-model", status: 500 });
    await control("reset");
    const served = await chatFor("small-model");
    expect(served.status).toBe(200);
    await served.text();
    for (const bad of [{ model: "small-model" }, { status: 500 }, { model: "x", status: 200 }]) {
      expect((await control("model-fault", bad)).status).toBe(400);
    }
  });
});

test("the pause between pieces can be made longer, until the next reset", async () => {
  const timed = async () => {
    const started = Date.now();
    await (await chat(true)).text();
    return Date.now() - started;
  };
  expect((await control("pace", { gapMs: 200 })).status).toBe(204);
  const slow = await timed();
  await control("reset");
  expect(slow).toBeGreaterThan(2 * (await timed()));
});

test("keeps a record of the load mix's requests, and makes up a credential when asked", async () => {
  await control("reset");
  const ask = (content: string, stream = false) =>
    fetch(`${mock.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "small-model", messages: [{ role: "user", content }], stream }),
    });
  await (await ask("not part of the mix")).text();
  await (await ask("MIX-run1-7 hello")).text();
  const text = await (await ask("MIX-run1-8 MIX-CREDENTIAL")).text();
  expect(text).toMatch(/AKIA[A-Z2-7]{16}/u);
  await arm("mid-stream");
  await (await ask("MIX-run1-9", true)).text().catch(() => "cut off");
  const record: unknown = await (await control("record", undefined, "GET")).json();
  const common = { model: "small-model", outputTokens: 5 };
  expect(record).toEqual([
    { id: "MIX-run1-7", ...common, inputTokens: 4, credential: false, whole: true },
    { id: "MIX-run1-8", ...common, inputTokens: 7, credential: true, whole: true },
    { id: "MIX-run1-9", ...common, inputTokens: 3, credential: false, whole: false },
  ]);
});

describe("a custom answer (M8)", () => {
  const arm = (value: object) =>
    fetch(`${mock.url}/__control/next-answer`, { method: "POST", body: JSON.stringify(value) });

  it("replaces the next answer only, streamed or complete", async () => {
    expect((await arm({ chunks: ["a", "b"] })).status).toBe(204);
    const text = await (await chat(true)).text();
    expect(text).toContain('"content":"a"');
    expect(text).not.toContain(CHUNKS[0]);
    expect(await (await chat(true)).text()).toContain(CHUNKS[0]);

    await arm({ chunks: ["a", "b"] });
    expect(await (await chat(false)).text()).toContain('"content":"ab"');
  });

  it("can start with an event that is not JSON", async () => {
    await arm({ chunks: ["a"], broken: true });
    expect(await (await chat(true)).text()).toMatch(/^data: not json\n\n/u);
  });
});
