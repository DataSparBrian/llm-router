import { TIMED_OUT, withDeadline } from "./deadline.ts";

// completed: [DONE] arrived. ended_with_error_event: an upstream error event ended the stream
// (upstreamErrorEvent "end"). upstream_error: the stream failed and options.errorEvent was sent
// in its place. client_cancelled: the reader went away (if the runtime reports it).
export type StreamOutcome =
  "completed" | "ended_with_error_event" | "upstream_error" | "client_cancelled";

// What one upstream event becomes: complete events with their blank lines, possibly none. ended:
// the upstream's answer is complete ("done", with the last event in `events`) or failed ("error").
export type TranslatedEvent = { events: string[]; ended?: "done" | "error" };

export type WatchOptions = {
  idleMs: number;
  // Sent when the stream fails; built by the caller with contracts' sseErrorEvent.
  errorEvent: string;
  // What to do with an upstream event whose data is an error object:
  //   "replace": do not relay it; send options.errorEvent and end (the gateway, so a
  //              provider's own error text never reaches the client);
  //   "end":     relay it unchanged and end (the router, which relays the gateway's event).
  upstreamErrorEvent: "replace" | "end";
  // Called once when the stream ends, and awaited before it closes: after the last event has been
  // enqueued, so a caller can finish its own work (settling a reservation) inside the stream's
  // lifetime. On a client cancel the stream is already gone. Errors it throws are ignored.
  onEnd?: (outcome: StreamOutcome) => void | Promise<void>;
  // Called with each complete event other than [DONE] or an error event (without its blank line);
  // false drops it. Lets the router read and remove the provider's usage chunk.
  keepEvent?: (event: string) => boolean;
  // For an upstream that speaks another protocol: called with each complete event (without its
  // blank line). Only what it returns is sent, and only it can say that the answer is complete;
  // [DONE] and error events are then not looked for, and keepEvent is not called.
  translate?: (event: string) => TranslatedEvent;
  // How long the whole stream may still run. At 0 it fails like an idle one, so an upstream that
  // only sends pings cannot keep it open for ever.
  remainingMs?: () => number;
};

// A stream another reader has already taken chunks from: held is what it took, in order.
export type StartedStream = {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  held: readonly Uint8Array[];
};

// An SSE event ends at a blank line; any of the three line endings is allowed.
const EVENT_BOUNDARY = /\r\n\r\n|\n\n|\r\r/;
const DONE_LINE = /^data: ?\[DONE\]$/m;
const ERROR_LINE = /^data: ?\{"error":/m;
const encoder = new TextEncoder();

// The data of one SSE event: its data lines joined with newlines.
export function eventData(event: string): string {
  return event
    .split(/\r\n|\n|\r/u)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
    .join("\n");
}

export function isDoneEvent(event: string): boolean {
  return DONE_LINE.test(event);
}

export function isErrorEvent(event: string): boolean {
  return ERROR_LINE.test(event);
}

// The first complete event in the buffer: without its blank line (event) and with it (raw), and
// what follows it. undefined when no event is complete.
export function takeEvent(
  buffer: string,
): { event: string; raw: string; rest: string } | undefined {
  const boundary = EVENT_BOUNDARY.exec(buffer);
  if (boundary === null) return undefined;
  const rawEnd = boundary.index + boundary[0].length;
  return {
    event: buffer.slice(0, boundary.index),
    raw: buffer.slice(0, rawEnd),
    rest: buffer.slice(rawEnd),
  };
}

export function isEventStream(contentType: string | null): boolean {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "text/event-stream";
}

// Relays an upstream SSE body one complete event at a time. Ends cleanly after a [DONE]
// event (closing at once, even if the upstream keeps its connection open). If the upstream
// breaks, ends without [DONE], or sends nothing for idleMs, the stream ends with
// options.errorEvent instead, so a client can always tell a complete answer from a cut-off one.
// A partial event left when the upstream fails is dropped, never relayed.
export function watchSse(
  source: ReadableStream<Uint8Array> | StartedStream,
  options: WatchOptions,
): ReadableStream<Uint8Array> {
  const { reader, held } = "reader" in source ? source : { reader: source.getReader(), held: [] };
  const decoder = new TextDecoder();
  let buffer = "";
  for (const chunk of held) buffer += decoder.decode(chunk, { stream: true });
  let ended = false;

  const end = async (outcome: StreamOutcome): Promise<void> => {
    if (ended) return;
    ended = true;
    reader.cancel().catch(() => undefined);
    try {
      await options.onEnd?.(outcome);
    } catch {
      // The caller's own failure must not break the client's stream.
    }
  };
  const close = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    outcome: StreamOutcome,
  ): Promise<void> => {
    await end(outcome);
    controller.close();
  };
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    controller.enqueue(encoder.encode(options.errorEvent));
    return close(controller, "upstream_error");
  };

  // Sends what options.translate makes of one event. Returns false if that was nothing.
  const relayTranslated = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    translated: TranslatedEvent,
  ): Promise<boolean> => {
    for (const event of translated.events) controller.enqueue(encoder.encode(event));
    if (translated.ended === "done") await close(controller, "completed");
    if (translated.ended === "error") await fail(controller);
    return translated.events.length > 0 || translated.ended !== undefined;
  };

  // Relays one complete event (with its blank line), unless keepEvent drops it. Returns false
  // only for a dropped event, which enqueued nothing.
  const relay = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    event: string,
    raw: string,
  ): Promise<boolean> => {
    if (options.translate !== undefined) {
      return relayTranslated(controller, options.translate(event));
    }
    if (isDoneEvent(event)) {
      controller.enqueue(encoder.encode(raw));
      await close(controller, "completed");
      return true;
    }
    if (isErrorEvent(event)) {
      if (options.upstreamErrorEvent === "replace") {
        await fail(controller);
      } else {
        controller.enqueue(encoder.encode(raw));
        await close(controller, "ended_with_error_event");
      }
      return true;
    }
    if (options.keepEvent?.(event) === false) return false;
    controller.enqueue(encoder.encode(raw));
    return true;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const next = takeEvent(buffer);
        if (next !== undefined) {
          buffer = next.rest;
          // A dropped event enqueued nothing: carry on to the next one in this pull.
          if (await relay(controller, next.event, next.raw)) return;
          continue;
        }

        let result: ReadableStreamReadResult<Uint8Array> | typeof TIMED_OUT;
        try {
          const waitMs = Math.min(options.idleMs, options.remainingMs?.() ?? options.idleMs);
          result = waitMs > 0 ? await withDeadline(reader.read(), waitMs) : TIMED_OUT;
        } catch {
          await fail(controller);
          return;
        }
        if (result === TIMED_OUT) {
          await fail(controller);
          return;
        }
        if (result.done) {
          buffer += decoder.decode();
          // A final event without its blank line still counts, if it is a proper end.
          if (options.translate !== undefined || isDoneEvent(buffer.trim())) {
            await relay(controller, buffer.trim(), buffer);
          }
          if (!ended) await fail(controller);
          return;
        }
        buffer += decoder.decode(result.value, { stream: true });
      }
    },
    cancel() {
      return end("client_cancelled");
    },
  });
}
