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
  onEnd?: (outcome: StreamOutcome) => void;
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

  const end = (outcome: StreamOutcome) => {
    if (ended) return;
    ended = true;
    reader.cancel().catch(() => undefined);
    options.onEnd?.(outcome);
  };
  const close = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    outcome: StreamOutcome,
  ) => {
    controller.close();
    end(outcome);
  };
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.enqueue(encoder.encode(options.errorEvent));
    close(controller, "upstream_error");
  };

  // Relays one complete event (with its blank line). Returns true when the stream has ended.
  const relay = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    event: string,
    raw: string,
  ): boolean => {
    if (DONE_LINE.test(event)) {
      controller.enqueue(encoder.encode(raw));
      close(controller, "completed");
      return true;
    }
    if (ERROR_LINE.test(event)) {
      if (options.upstreamErrorEvent === "replace") {
        fail(controller);
      } else {
        controller.enqueue(encoder.encode(raw));
        close(controller, "ended_with_error_event");
      }
      return true;
    }
    controller.enqueue(encoder.encode(raw));
    return false;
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
          relay(controller, event, raw);
          return;
        }

        let result: ReadableStreamReadResult<Uint8Array> | typeof TIMED_OUT;
        try {
          result = await withDeadline(reader.read(), options.idleMs);
        } catch {
          fail(controller);
          return;
        }
        if (result === TIMED_OUT) {
          fail(controller);
          return;
        }
        if (result.done) {
          buffer += decoder.decode();
          // A final [DONE] without its blank line still counts as a proper end.
          if (DONE_LINE.test(buffer.trim())) {
            relay(controller, buffer.trim(), buffer);
          } else {
            fail(controller);
          }
          return;
        }
        buffer += decoder.decode(result.value, { stream: true });
      }
    },
    cancel() {
      end("client_cancelled");
    },
  });
}
