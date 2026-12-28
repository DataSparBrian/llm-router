// A deterministic, OpenAI-compatible fake model server for tests.
// Faults are armed out of band through /__control so that production code never needs a test hook.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const FAULT_MODES = [
  "before-first-token",
  "mid-stream",
  "slow-headers",
  "stall",
  "truncated-json",
  "no-usage",
] as const;
export type FaultMode = (typeof FAULT_MODES)[number];

// Which kind of request each fault can apply to. A fault that cannot apply is never consumed:
// the request gets 409, so a test that arms the wrong fault fails loudly instead of passing.
const APPLIES_TO: Record<FaultMode, "any" | "stream" | "complete"> = {
  "before-first-token": "any",
  "slow-headers": "any",
  "mid-stream": "stream",
  stall: "stream",
  "truncated-json": "complete",
  "no-usage": "any",
};

export const CHUNKS = ["mock-0 ", "mock-1 ", "mock-2 ", "mock-3 ", "mock-4 "];
export const MODEL = "mock-model";
export const DECISION_PATH = "/v1/decide";
export const DECISION_YES_MARKER = "MOCK-DECISION-YES";

const CHUNK_GAP_MS = 20;
const SLOW_HEADERS_MS = 15_000;
const STALL_MS = 40_000;

export type MockOptions = { port: number; host?: string; timeScale?: number };
export type MockProvider = {
  url: string;
  close(): Promise<void>;
  // Number of delay timers still scheduled; zero after close().
  pendingTimers(): number;
};

function isFaultMode(value: unknown): value is FaultMode {
  return typeof value === "string" && (FAULT_MODES as readonly string[]).includes(value);
}

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

// Writes the last bytes, then drops the connection once they have been handed to the socket,
// so the client sees exactly those bytes followed by an abrupt close.
function writeThenDrop(response: ServerResponse, text: string): void {
  response.write(text, () => {
    response.destroy();
  });
}

export type Usage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };

// Token usage, deterministic from the request so tests can predict a settled cost: prompt tokens
// are the UTF-8 bytes of all message content divided by 4, rounded up; completion tokens are the
// number of content chunks.
export function mockUsage(messages: readonly { content?: unknown }[]): Usage {
  let bytes = 0;
  for (const message of messages) {
    if (typeof message.content === "string") bytes += Buffer.byteLength(message.content);
  }
  const prompt = Math.ceil(bytes / 4);
  return {
    prompt_tokens: prompt,
    completion_tokens: CHUNKS.length,
    total_tokens: prompt + CHUNKS.length,
  };
}

// The final chunk OpenAI sends when stream_options.include_usage is true: no choices, and usage.
function usageEvent(usage: Usage): string {
  const payload = {
    id: "mock",
    object: "chat.completion.chunk",
    created: 0,
    model: MODEL,
    choices: [],
    usage,
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function sseEvent(delta: Record<string, string>, finishReason: string | null): string {
  const payload = {
    id: "mock",
    object: "chat.completion.chunk",
    created: 0,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function completionBody(usage: Usage | undefined): string {
  return JSON.stringify({
    id: "mock",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: CHUNKS.join("") },
        finish_reason: "stop",
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function validate(options: MockOptions): void {
  const { port, timeScale = 1 } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${String(port)}`);
  }
  if (!Number.isFinite(timeScale) || timeScale <= 0) {
    throw new Error(`invalid time scale: ${String(timeScale)}`);
  }
}

export async function startMockProvider(options: MockOptions): Promise<MockProvider> {
  validate(options);
  const scale = options.timeScale ?? 1;
  const host = options.host ?? "127.0.0.1";
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let armed: FaultMode | undefined;
  let chatRequests = 0;
  let faultsFired = 0;
  // The fake decision endpoint (M5 Task 5): every question gets this score, after this delay.
  // A text containing DECISION_YES_MARKER scores 1, so a test can flag one request.
  let decision = { noul: 0, delayMs: 0, status: 200 };
  let decisionRequests = 0;
  // Chat requests by the model name the gateway set, which differs per tier (M5 exit proof).
  let byModel: Record<string, number> = {};
  // Models whose every chat request gets this error status, until cleared (M6: a tier down).
  let modelFaults = new Map<string, number>();

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms * scale);
      timers.add(timer);
    });

  async function handleControl(request: IncomingMessage, response: ServerResponse, path: string) {
    if (request.method === "GET" && path === "/__control/stats") {
      json(response, 200, {
        chat_requests: chatRequests,
        decision_requests: decisionRequests,
        by_model: byModel,
        faults_fired: faultsFired,
        armed: armed ?? null,
      });
      return;
    }
    if (request.method === "POST" && path === "/__control/reset") {
      armed = undefined;
      chatRequests = 0;
      faultsFired = 0;
      decision = { noul: 0, delayMs: 0, status: 200 };
      decisionRequests = 0;
      byModel = {};
      modelFaults = new Map();
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && path === "/__control/next-fault") {
      let mode: unknown;
      try {
        mode = (JSON.parse(await readBody(request)) as { mode?: unknown }).mode;
      } catch {
        mode = undefined;
      }
      if (!isFaultMode(mode)) {
        response.writeHead(400).end();
        return;
      }
      armed = mode;
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && path === "/__control/model-fault") {
      // { model, status }: status 400 to 599 fails every request for that model; 0 clears it.
      let value: { model?: unknown; status?: unknown } = {};
      try {
        value = JSON.parse(await readBody(request)) as typeof value;
      } catch {
        value = {};
      }
      const { model, status } = value;
      const valid =
        typeof model === "string" &&
        model.length > 0 &&
        typeof status === "number" &&
        (status === 0 || (Number.isInteger(status) && status >= 400 && status <= 599));
      if (!valid) {
        response.writeHead(400).end();
        return;
      }
      if (status === 0) modelFaults.delete(model);
      else modelFaults.set(model, status);
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && path === "/__control/decision") {
      const value = JSON.parse(await readBody(request)) as Partial<typeof decision>;
      decision = {
        noul: typeof value.noul === "number" ? value.noul : 0,
        delayMs: typeof value.delayMs === "number" ? value.delayMs : 0,
        status: typeof value.status === "number" ? value.status : 200,
      };
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  }

  // A yes/no decision server: answers each named question with the configured score.
  async function handleDecision(request: IncomingMessage, response: ServerResponse) {
    let body: { state?: unknown; questions?: unknown };
    try {
      body = JSON.parse(await readBody(request)) as typeof body;
    } catch {
      response.writeHead(400).end();
      return;
    }
    decisionRequests += 1;
    if (decision.delayMs > 0) await wait(decision.delayMs);
    if (decision.status !== 200) {
      json(response, decision.status, { error: { message: "mock decision failure" } });
      return;
    }
    const questions =
      typeof body.questions === "object" && body.questions !== null
        ? Object.keys(body.questions)
        : [];
    const yes = typeof body.state === "string" && body.state.includes(DECISION_YES_MARKER);
    const answers = Object.fromEntries(
      questions.map((name) => [name, { noul: yes ? 1 : decision.noul }]),
    );
    json(response, 200, { model: MODEL, answers });
  }

  async function handleChat(request: IncomingMessage, response: ServerResponse) {
    type Body = {
      model?: unknown;
      stream?: unknown;
      stream_options?: { include_usage?: unknown };
      messages?: unknown;
    };
    let body: Body;
    try {
      body = JSON.parse(await readBody(request)) as Body;
    } catch {
      response.writeHead(400).end();
      return;
    }
    const stream = body.stream === true;
    const usage = mockUsage(
      Array.isArray(body.messages) ? (body.messages as { content?: unknown }[]) : [],
    );
    const includeUsage = body.stream_options?.include_usage === true;
    chatRequests += 1;
    const model = typeof body.model === "string" ? body.model.slice(0, 64) : "none";
    byModel = { ...byModel, [model]: (byModel[model] ?? 0) + 1 };
    const modelFault = modelFaults.get(model);
    if (modelFault !== undefined) {
      json(response, modelFault, { error: { message: "mock model fault" } });
      return;
    }

    let fault: FaultMode | undefined;
    if (armed !== undefined) {
      const appliesTo = APPLIES_TO[armed];
      if ((appliesTo === "stream" && !stream) || (appliesTo === "complete" && stream)) {
        json(response, 409, {
          error: { message: `armed fault ${armed} does not apply to this request` },
        });
        return;
      }
      fault = armed;
      armed = undefined;
      faultsFired += 1;
    }

    if (fault === "before-first-token") {
      json(response, 500, { error: { message: "mock failure" } });
      return;
    }
    if (fault === "slow-headers") await wait(SLOW_HEADERS_MS);

    if (!stream) {
      const text = completionBody(fault === "no-usage" ? undefined : usage);
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(text)),
      });
      if (fault === "truncated-json") {
        writeThenDrop(response, text.slice(0, Math.floor(text.length / 2)));
        return;
      }
      response.end(text);
      return;
    }

    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [index, content] of CHUNKS.entries()) {
      if (response.destroyed) return;
      const event = sseEvent({ content }, null);
      if (fault === "mid-stream" && index === 2) {
        writeThenDrop(response, event);
        return;
      }
      response.write(event);
      if (fault === "stall" && index === 0) {
        await wait(STALL_MS);
        response.destroy();
        return;
      }
      await wait(CHUNK_GAP_MS);
    }
    response.write(sseEvent({}, "stop"));
    if (includeUsage && fault !== "no-usage") response.write(usageEvent(usage));
    response.end("data: [DONE]\n\n");
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://mock").pathname;
    let route: Promise<void>;
    if (path.startsWith("/__control/")) {
      route = handleControl(request, response, path);
    } else if (request.method === "POST" && path === "/v1/chat/completions") {
      route = handleChat(request, response);
    } else if (request.method === "POST" && path === DECISION_PATH) {
      route = handleDecision(request, response);
    } else {
      response.writeHead(404).end();
      route = Promise.resolve();
    }
    route.catch(() => {
      response.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://${host}:${String(port)}`,
    pendingTimers: () => timers.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
