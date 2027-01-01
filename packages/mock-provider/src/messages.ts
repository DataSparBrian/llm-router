// A fake Claude Messages API (POST /v1/messages) for the gateway's anthropic adapter. It refuses
// what API version 2026-10-21 refuses, so a wrong translation fails here and not at the provider.
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CHUNKS,
  STALL_MS,
  contentBytes,
  json,
  sendComplete,
  writeThenDrop,
  type CustomAnswer,
  type FaultMode,
  type Wait,
} from "./shared.ts";

// A long think: this long before any text, with a ping every so often.
const THINKING_MS = 3000;
const PING_GAP_MS = 500;

export type MessagesBody = {
  model?: unknown;
  max_tokens?: unknown;
  stream?: unknown;
  system?: unknown;
  messages?: unknown;
};

type Message = { role?: unknown; content?: unknown };

function messageList(body: MessagesBody): Message[] {
  return Array.isArray(body.messages) ? (body.messages as Message[]) : [];
}

export function claudeError(response: ServerResponse, status: number, type: string): void {
  json(response, status, { type: "error", error: { type, message: "mock failure" } });
}

// Answers a request the real API would refuse. True when it did.
export function refuseMessages(
  request: IncomingMessage,
  response: ServerResponse,
  body: MessagesBody,
): boolean {
  if (request.headers["x-api-key"] === undefined) {
    claudeError(response, 401, "authentication_error");
    return true;
  }
  const messages = messageList(body);
  const wrong =
    request.headers["anthropic-version"] === undefined ||
    typeof body.max_tokens !== "number" ||
    "temperature" in body ||
    "top_p" in body ||
    messages.length === 0 ||
    messages.some((message) => message.role !== "user" && message.role !== "assistant");
  if (wrong) claudeError(response, 400, "invalid_request_error");
  return wrong;
}

function inputTokens(body: MessagesBody): number {
  return Math.ceil(contentBytes([...messageList(body), { content: body.system }]) / 4);
}

export const claudeTokens = (body: MessagesBody) => ({
  inputTokens: inputTokens(body),
  outputTokens: CHUNKS.length,
});

function event(type: string, fields: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

function message(body: MessagesBody, content: unknown[], stop: string | null, output: number) {
  return {
    id: "msg_mock",
    type: "message",
    role: "assistant",
    model: body.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: inputTokens(body), output_tokens: output },
  };
}

// A thinking block whose text is hidden, as current models send it by default.
async function sendThinking(response: ServerResponse, wait: Wait): Promise<void> {
  const block = { type: "thinking", thinking: "", signature: "" };
  response.write(event("content_block_start", { index: 0, content_block: block }));
  for (let waited = 0; waited < THINKING_MS; waited += PING_GAP_MS) {
    await wait(PING_GAP_MS);
    response.write(event("ping"));
  }
  const delta = { type: "signature_delta", signature: "mock" };
  response.write(event("content_block_delta", { index: 0, delta }));
  response.write(event("content_block_stop", { index: 0 }));
}

async function sendStream(
  response: ServerResponse,
  body: MessagesBody,
  fault: FaultMode | undefined,
  wait: Wait,
  gapMs: number,
  custom: CustomAnswer | undefined,
): Promise<void> {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const start = event("message_start", { message: message(body, [], null, 1) });
  if (fault === "drop-before-content") {
    writeThenDrop(response, start);
    return;
  }
  response.write(start);
  if (fault === "overloaded-event") {
    response.end(event("error", { error: { type: "overloaded_error", message: "Overloaded" } }));
    return;
  }
  if (fault === "long-thinking") await sendThinking(response, wait);

  const index = fault === "long-thinking" ? 1 : 0;
  response.write(
    event("content_block_start", { index, content_block: { type: "text", text: "" } }),
  );
  response.write(event("ping"));
  for (const [position, text] of (custom?.chunks ?? CHUNKS).entries()) {
    if (response.destroyed) return;
    const delta = event("content_block_delta", { index, delta: { type: "text_delta", text } });
    if (fault === "mid-stream" && position === 2) {
      writeThenDrop(response, delta);
      return;
    }
    response.write(delta);
    if (fault === "stall" && position === 0) {
      await wait(STALL_MS);
      response.destroy();
      return;
    }
    if (custom === undefined) await wait(gapMs);
  }
  response.write(event("content_block_stop", { index }));
  response.write(
    event("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: CHUNKS.length },
    }),
  );
  response.end(event("message_stop"));
}

export async function answerMessages(
  response: ServerResponse,
  body: MessagesBody,
  fault: FaultMode | undefined,
  wait: Wait,
  gapMs: number,
  custom?: CustomAnswer,
): Promise<void> {
  if (body.stream === true) {
    await sendStream(response, body, fault, wait, gapMs, custom);
    return;
  }
  const content = [{ type: "text", text: (custom?.chunks ?? CHUNKS).join("") }];
  const text = JSON.stringify(message(body, content, "end_turn", CHUNKS.length));
  sendComplete(response, text, fault === "truncated-json");
}
