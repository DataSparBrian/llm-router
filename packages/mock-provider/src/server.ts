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
};

export const CHUNKS = ["mock-0 ", "mock-1 ", "mock-2 ", "mock-3 ", "mock-4 "];
export const MODEL = "mock-model";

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

function completionBody(): string {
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
    usage: { prompt_tokens: 1, completion_tokens: CHUNKS.length, total_tokens: CHUNKS.length + 1 },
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
        faults_fired: faultsFired,
        armed: armed ?? null,
      });
      return;
    }
    if (request.method === "POST" && path === "/__control/reset") {
      armed = undefined;
      chatRequests = 0;
      faultsFired = 0;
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
    response.writeHead(404).end();
  }

  async function handleChat(request: IncomingMessage, response: ServerResponse) {
    let stream: boolean;
    try {
      stream = (JSON.parse(await readBody(request)) as { stream?: unknown }).stream === true;
    } catch {
      response.writeHead(400).end();
      return;
    }
    chatRequests += 1;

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
      const body = completionBody();
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
      });
      if (fault === "truncated-json") {
        writeThenDrop(response, body.slice(0, Math.floor(body.length / 2)));
        return;
      }
      response.end(body);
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
    response.end("data: [DONE]\n\n");
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://mock").pathname;
    let route: Promise<void>;
    if (path.startsWith("/__control/")) {
      route = handleControl(request, response, path);
    } else if (request.method === "POST" && path === "/v1/chat/completions") {
      route = handleChat(request, response);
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
