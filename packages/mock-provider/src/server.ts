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

export const CHUNKS = ["mock-0 ", "mock-1 ", "mock-2 ", "mock-3 ", "mock-4 "];

const CHUNK_GAP_MS = 20;
const SLOW_HEADERS_MS = 15_000;
const STALL_MS = 40_000;

export type MockOptions = { port: number; host?: string; timeScale?: number };
export type MockProvider = { url: string; close(): Promise<void> };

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

function chunkEvent(content: string): string {
  const payload = {
    id: "mock",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function completionBody(): string {
  return JSON.stringify({
    id: "mock",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: CHUNKS.join("") },
        finish_reason: "stop",
      },
    ],
  });
}

export async function startMockProvider(options: MockOptions): Promise<MockProvider> {
  const scale = options.timeScale ?? 1;
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms * scale);
    });
  let armed: FaultMode | undefined;

  async function handleControl(request: IncomingMessage, response: ServerResponse, path: string) {
    if (path === "/__control/reset") {
      armed = undefined;
      response.writeHead(204).end();
      return;
    }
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
  }

  async function handleChat(request: IncomingMessage, response: ServerResponse) {
    let stream: boolean;
    try {
      stream = (JSON.parse(await readBody(request)) as { stream?: unknown }).stream === true;
    } catch {
      response.writeHead(400).end();
      return;
    }
    const fault = armed;
    armed = undefined;

    if (fault === "before-first-token") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "mock failure" } }));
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
      if (fault === "mid-stream" && index === 2) {
        writeThenDrop(response, chunkEvent(content));
        return;
      }
      response.write(chunkEvent(content));
      if (fault === "stall" && index === 0) {
        await wait(STALL_MS);
        response.destroy();
        return;
      }
      await wait(CHUNK_GAP_MS);
    }
    response.end("data: [DONE]\n\n");
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://mock").pathname;
    const route =
      request.method === "POST" && path.startsWith("/__control/")
        ? handleControl(request, response, path)
        : request.method === "POST" && path === "/v1/chat/completions"
          ? handleChat(request, response)
          : Promise.resolve(response.writeHead(404).end());
    route.catch(() => {
      response.destroy();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port, options.host ?? "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://${options.host ?? "127.0.0.1"}:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
