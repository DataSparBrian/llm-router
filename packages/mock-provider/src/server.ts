// A deterministic fake model server for tests: OpenAI-compatible chat, the Claude Messages API
// (messages.ts) and a yes/no decision endpoint.
// Faults are armed out of band through /__control so that production code never needs a test hook.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  answerMessages,
  claudeError,
  claudeTokens,
  refuseMessages,
  type MessagesBody,
} from "./messages.ts";
import {
  CREDENTIAL_WORD,
  createRecord,
  madeUpCredential,
  textOf,
  type MockRecord,
} from "./record.ts";
import {
  CHUNKS,
  CHUNK_GAP_MS,
  MODEL,
  SLOW_HEADERS_MS,
  STALL_MS,
  contentBytes,
  faultApplies,
  isFaultMode,
  json,
  readBody,
  sendComplete,
  writeThenDrop,
  type Endpoint,
  type FaultMode,
  type CustomAnswer,
} from "./shared.ts";

export { CHUNKS, FAULT_MODES, MODEL, type FaultMode } from "./shared.ts";
export const DECISION_PATH = "/v1/decide";
export const DECISION_YES_MARKER = "MOCK-DECISION-YES";

export type MockOptions = { port: number; host?: string; timeScale?: number };
export type MockProvider = {
  url: string;
  close(): Promise<void>;
  // Number of delay timers still scheduled; zero after close().
  pendingTimers(): number;
  record(): MockRecord[]; // what GET /__control/record gives
};

export type Usage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };

// Token usage, deterministic from the request so tests can predict a settled cost: prompt tokens
// are the UTF-8 bytes of all message content divided by 4, rounded up; completion tokens are the
// number of content chunks.
export function mockUsage(messages: readonly { content?: unknown }[]): Usage {
  const prompt = Math.ceil(contentBytes(messages) / 4);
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

function completionBody(chunks: readonly string[], usage: Usage | undefined): string {
  return JSON.stringify({
    id: "mock",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: chunks.join("") },
        finish_reason: "stop",
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  });
}

const modelOf = (body: { model?: unknown }): string =>
  typeof body.model === "string" ? body.model.slice(0, 64) : "none";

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
  // The next answer instead of CHUNKS (M8: a model that repeats a credential).
  let nextAnswer: CustomAnswer | undefined;
  const record = createRecord();

  // The pause between two pieces of a streamed answer (M10: answers that are still open).
  let gapMs = CHUNK_GAP_MS;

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
    if (request.method === "GET" && path === "/__control/record") {
      json(response, 200, record.all());
      return;
    }
    if (request.method === "POST" && path === "/__control/reset") {
      record.clear();
      armed = undefined;
      chatRequests = 0;
      faultsFired = 0;
      decision = { noul: 0, delayMs: 0, status: 200 };
      decisionRequests = 0;
      byModel = {};
      modelFaults = new Map();
      nextAnswer = undefined;
      gapMs = CHUNK_GAP_MS;
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && path === "/__control/pace") {
      // { gapMs }: for every streamed answer from now on; without it, the usual pause.
      const value = JSON.parse(await readBody(request)) as { gapMs?: unknown };
      gapMs = typeof value.gapMs === "number" ? value.gapMs : CHUNK_GAP_MS;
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
    if (request.method === "POST" && path === "/__control/next-answer") {
      // { chunks, broken? }: the next model request, on either endpoint, gets this answer.
      const value = JSON.parse(await readBody(request)) as { chunks: string[]; broken?: boolean };
      nextAnswer = { chunks: value.chunks, broken: value.broken === true };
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

  // Counts a model request, then applies what is armed for it. False: the request was answered.
  // Otherwise the fault, if any, that the endpoint must act out in its own format.
  async function admit(
    response: ServerResponse,
    endpoint: Endpoint,
    body: { model?: unknown; stream?: unknown },
    fail: (status: number) => void,
  ): Promise<{ fault?: FaultMode } | false> {
    chatRequests += 1;
    const model = modelOf(body);
    byModel = { ...byModel, [model]: (byModel[model] ?? 0) + 1 };
    const modelFault = modelFaults.get(model);
    if (modelFault !== undefined) {
      fail(modelFault);
      return false;
    }
    if (armed === undefined) return {};
    const fault = armed;
    if (!faultApplies(fault, endpoint, body.stream === true)) {
      json(response, 409, {
        error: { message: `armed fault ${fault} does not apply to this request` },
      });
      return false;
    }
    armed = undefined;
    faultsFired += 1;
    if (fault === "before-first-token") {
      fail(500);
      return false;
    }
    if (fault === "drop-before-headers") {
      response.destroy();
      return false;
    }
    if (fault === "slow-headers") await wait(SLOW_HEADERS_MS);
    return { fault };
  }

  function takeNextAnswer(text: string): CustomAnswer | undefined {
    if (text.includes(CREDENTIAL_WORD)) return { chunks: madeUpCredential(), broken: false };
    const answer = nextAnswer;
    nextAnswer = undefined;
    return answer;
  }

  async function handleMessages(request: IncomingMessage, response: ServerResponse) {
    let body: MessagesBody;
    try {
      body = JSON.parse(await readBody(request)) as MessagesBody;
    } catch {
      claudeError(response, 400, "invalid_request_error");
      return;
    }
    if (refuseMessages(request, response, body)) return;
    const text = textOf(body.messages);
    record.add(text, { model: modelOf(body), ...claudeTokens(body) }, response);
    const admitted = await admit(response, "messages", body, (status) => {
      claudeError(response, status, "api_error");
    });
    if (admitted === false) return;
    await answerMessages(response, body, admitted.fault, wait, gapMs, takeNextAnswer(text));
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
    const usage = mockUsage(
      Array.isArray(body.messages) ? (body.messages as { content?: unknown }[]) : [],
    );
    const text = textOf(body.messages);
    const tokens = { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens };
    record.add(text, { model: modelOf(body), ...tokens }, response);
    const includeUsage = body.stream_options?.include_usage === true;
    const admitted = await admit(response, "chat", body, (status) => {
      json(response, status, { error: { message: "mock failure" } });
    });
    if (admitted === false) return;
    const { fault } = admitted;
    const custom = takeNextAnswer(text);
    const chunks = custom?.chunks ?? CHUNKS;

    if (body.stream !== true) {
      const text = completionBody(chunks, fault === "no-usage" ? undefined : usage);
      sendComplete(response, text, fault === "truncated-json");
      return;
    }

    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (fault === "drop-before-content") {
      writeThenDrop(response, sseEvent({ role: "assistant" }, null));
      return;
    }
    if (custom?.broken === true) response.write("data: not json\n\n");
    for (const [index, content] of chunks.entries()) {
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
      if (custom === undefined) await wait(gapMs);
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
    } else if (request.method === "POST" && path === "/v1/messages") {
      route = handleMessages(request, response);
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
    record: () => record.all(),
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
