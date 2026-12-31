// What both fake endpoints share: the answer text, the timings and the faults.
import type { IncomingMessage, ServerResponse } from "node:http";

export const FAULT_MODES = [
  "before-first-token",
  "drop-before-headers",
  "drop-before-content",
  "mid-stream",
  "slow-headers",
  "stall",
  "truncated-json",
  "no-usage",
  "overloaded-event",
  "long-thinking",
] as const;
export type FaultMode = (typeof FAULT_MODES)[number];

export type Endpoint = "chat" | "messages";

// Which requests each fault can apply to. A fault that cannot apply is never consumed: the
// request gets 409, so a test that arms the wrong fault fails loudly instead of passing.
const APPLIES_TO: Record<FaultMode, { kind: "any" | "stream" | "complete"; only?: Endpoint }> = {
  "before-first-token": { kind: "any" },
  "drop-before-headers": { kind: "any" },
  "drop-before-content": { kind: "stream" },
  "slow-headers": { kind: "any" },
  "mid-stream": { kind: "stream" },
  stall: { kind: "stream" },
  "truncated-json": { kind: "complete" },
  "no-usage": { kind: "any", only: "chat" },
  "overloaded-event": { kind: "stream", only: "messages" },
  "long-thinking": { kind: "stream", only: "messages" },
};

export const CHUNKS = ["mock-0 ", "mock-1 ", "mock-2 ", "mock-3 ", "mock-4 "];
// One answer in place of CHUNKS, sent without pauses. broken: a stream starts with an event that is
// not JSON (chat only).
export type CustomAnswer = { chunks: string[]; broken: boolean };

export const MODEL = "mock-model";

export const CHUNK_GAP_MS = 20;
export const SLOW_HEADERS_MS = 15_000;
export const STALL_MS = 40_000;

export type Wait = (ms: number) => Promise<void>;

export function isFaultMode(value: unknown): value is FaultMode {
  return typeof value === "string" && (FAULT_MODES as readonly string[]).includes(value);
}

export function faultApplies(fault: FaultMode, endpoint: Endpoint, stream: boolean): boolean {
  const { kind, only } = APPLIES_TO[fault];
  if (only !== undefined && only !== endpoint) return false;
  return kind === "any" || kind === (stream ? "stream" : "complete");
}

export async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

// The UTF-8 size of the text in a list of messages; every token count here comes from it.
export function contentBytes(messages: readonly { content?: unknown }[]): number {
  let bytes = 0;
  for (const message of messages) {
    if (typeof message.content === "string") bytes += Buffer.byteLength(message.content);
  }
  return bytes;
}

export function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

// Writes the last bytes, then drops the connection once they have been handed to the socket,
// so the client sees exactly those bytes followed by an abrupt close.
export function writeThenDrop(response: ServerResponse, text: string): void {
  response.write(text, () => {
    response.destroy();
  });
}

// A complete JSON answer, or half of one followed by an abrupt close.
export function sendComplete(response: ServerResponse, text: string, truncated: boolean): void {
  response.writeHead(200, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(text)),
  });
  if (truncated) writeThenDrop(response, text.slice(0, Math.floor(text.length / 2)));
  else response.end(text);
}
