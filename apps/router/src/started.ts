// Holds a gateway stream until its answer has started (ADR 0026, decision 5). Until then the client
// has been sent nothing, so a failure can still be retried.
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import {
  eventData,
  isDoneEvent,
  isErrorEvent,
  takeEvent,
  type StartedStream,
} from "@llm-router/spin-support/sse";

// A stream that sends this much without content counts as started, so memory stays bounded.
export const MAX_HELD_BYTES = 64 * 1024;

// error_event: the gateway reported a provider failure. gateway_error: it reported a fault of its
// own (ADR 0030, decision 6). ended: the stream closed or broke.
export type HeldStream =
  | { started: true; source: StartedStream }
  | { started: false; why: "timeout" | "error_event" | "gateway_error" | "ended" };

// The comment an adapter sends when the provider has begun work it does not show, such as thinking.
const STARTED_COMMENT = /^: ?started$/mu;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// A choice with any text other than its role, or with a finish reason.
function hasContent(choice: unknown): boolean {
  if (!isObject(choice)) return false;
  if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") return true;
  if (!isObject(choice.delta)) return false;
  return Object.entries(choice.delta).some(
    ([name, value]) => name !== "role" && typeof value === "string" && value !== "",
  );
}

function startsAnswer(event: string): boolean {
  if (isDoneEvent(event) || STARTED_COMMENT.test(event)) return true;
  let value: unknown;
  try {
    value = JSON.parse(eventData(event));
  } catch {
    return false; // a comment, or data that is not JSON
  }
  return isObject(value) && Array.isArray(value.choices) && value.choices.some(hasContent);
}

// The gateway names a provider's failure UPSTREAM_ERROR and its own fault INTERNAL_ERROR.
function isGatewayFault(event: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(eventData(event));
  } catch {
    return false;
  }
  return isObject(value) && isObject(value.error) && value.error.code === "INTERNAL_ERROR";
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

async function readUntilStarted(reader: Reader): Promise<HeldStream> {
  const decoder = new TextDecoder();
  const held: Uint8Array[] = [];
  let heldBytes = 0;
  let buffer = "";
  const started = (): HeldStream => ({ started: true, source: { reader, held } });

  for (;;) {
    let result: ReadableStreamReadResult<Uint8Array>;
    try {
      result = await reader.read();
    } catch {
      return { started: false, why: "ended" };
    }
    if (result.done) {
      // A final [DONE] without its blank line still counts, as in watchSse.
      return isDoneEvent(buffer.trim()) ? started() : { started: false, why: "ended" };
    }
    held.push(result.value);
    heldBytes += result.value.byteLength;
    buffer += decoder.decode(result.value, { stream: true });
    for (let next = takeEvent(buffer); next !== undefined; next = takeEvent(buffer)) {
      buffer = next.rest;
      if (isErrorEvent(next.event)) {
        const own = isGatewayFault(next.event);
        return { started: false, why: own ? "gateway_error" : "error_event" };
      }
      if (startsAnswer(next.event)) return started();
    }
    if (heldBytes > MAX_HELD_BYTES) return started();
  }
}

// Reads until the answer starts, for at most limitMs. A stream that did not start is cancelled.
export async function holdUntilStarted(
  body: ReadableStream<Uint8Array>,
  limitMs: number,
): Promise<HeldStream> {
  const reader = body.getReader();
  const outcome = await withDeadline(readUntilStarted(reader), limitMs);
  const result: HeldStream = outcome === TIMED_OUT ? { started: false, why: "timeout" } : outcome;
  if (!result.started) reader.cancel().catch(() => undefined);
  return result;
}
