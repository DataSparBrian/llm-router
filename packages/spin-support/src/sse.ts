import { TIMED_OUT, withDeadline } from "./deadline.ts";

// completed: [DONE] arrived. ended_with_error_event: an upstream error event ended the stream
// (upstreamErrorEvent "end"). upstream_error: the stream failed and options.errorEvent was sent
// in its place. client_cancelled: the reader went away (if the runtime reports it).
export type StreamOutcome =
  "completed" | "ended_with_error_event" | "upstream_error" | "client_cancelled";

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
};

// An SSE event ends at a blank line; any of the three line endings is allowed.
const EVENT_BOUNDARY = /\r\n\r\n|\n\n|\r\r/;
const DONE_LINE = /^data: ?\[DONE\]$/m;
const ERROR_LINE = /^data: ?\{"error":/m;
const encoder = new TextEncoder();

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
  body: ReadableStream<Uint8Array>,
  options: WatchOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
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

  // Relays one complete event (with its blank line), unless keepEvent drops it. Returns false
  // only for a dropped event, which enqueued nothing.
  const relay = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    event: string,
    raw: string,
  ): Promise<boolean> => {
    if (DONE_LINE.test(event)) {
      controller.enqueue(encoder.encode(raw));
      await close(controller, "completed");
      return true;
    }
    if (ERROR_LINE.test(event)) {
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
        const boundary = EVENT_BOUNDARY.exec(buffer);
        if (boundary !== null) {
          const rawEnd = boundary.index + boundary[0].length;
          const event = buffer.slice(0, boundary.index);
          const raw = buffer.slice(0, rawEnd);
          buffer = buffer.slice(rawEnd);
          // A dropped event enqueued nothing: carry on to the next one in this pull.
          if (await relay(controller, event, raw)) return;
          continue;
        }

        let result: ReadableStreamReadResult<Uint8Array> | typeof TIMED_OUT;
        try {
          result = await withDeadline(reader.read(), options.idleMs);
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
          // A final [DONE] without its blank line still counts as a proper end.
          if (DONE_LINE.test(buffer.trim())) {
            await relay(controller, buffer.trim(), buffer);
          } else {
            await fail(controller);
          }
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
