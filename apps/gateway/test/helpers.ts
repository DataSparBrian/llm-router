import { createLogger, type GatewayConfig } from "@llm-router/contracts";

export const PROMPT_MARKER = "SECRET-PROMPT-7f3a";
const encoder = new TextEncoder();

export function captureLog() {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { lines, log, events };
}

export const BREAK = Symbol("break");
export const HANG = Symbol("hang");
export type Step = string | number | typeof BREAK | typeof HANG;

// A stream that yields each step in order: a string is sent as bytes, a number waits that many
// milliseconds, BREAK fails the stream, and HANG never sends anything again.
export function scripted(steps: Step[]) {
  const state = { cancelled: false };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const step = steps[index];
        index += 1;
        if (step === undefined) {
          controller.close();
          return;
        }
        if (step === HANG) {
          await new Promise(() => undefined);
          return;
        }
        if (step === BREAK) {
          controller.error(new Error("connection reset"));
          return;
        }
        if (typeof step === "number") {
          await new Promise((resolve) => setTimeout(resolve, step));
          continue;
        }
        controller.enqueue(encoder.encode(step));
        return;
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

export async function readText(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (stream === null) return "";
  return new Response(stream).text();
}

export const CONFIG: GatewayConfig = {
  tiers: {
    small: { origin_variable: "tier_small_origin", base_path: "/v1", model: "small-model" },
    frontier: {
      origin_variable: "tier_frontier_origin",
      base_path: "/v1/",
      model: "frontier-model",
      api_key_variable: "tier_frontier_key",
    },
  },
};

export const SSE_OK = [
  'data: {"choices":[{"delta":{"content":"mock-0 "}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"mock-1 "}}]}\n\n',
  "data: [DONE]\n\n",
];

export function sseResponse(steps: Step[], status = 200) {
  const { stream, state } = scripted(steps);
  const response = new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
  return { response, state };
}
