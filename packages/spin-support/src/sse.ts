import { TIMED_OUT, withDeadline } from "./deadline.ts";

// completed: [DONE] arrived. ended_with_error_event: an upstream error event ended the stream
// (only with endOnErrorEvent). upstream_error: this watcher appended options.errorEvent.
export type StreamOutcome =
  "completed" | "ended_with_error_event" | "upstream_error" | "client_cancelled";

export type WatchOptions = {
  idleMs: number;
  // Appended when the stream fails; built by the caller with contracts' sseErrorEvent.
  errorEvent: string;
  // Also treat an upstream error event (a line starting `data: {"error":`) as a proper end.
  // The router sets this: the gateway's own error event already tells the client what happened.
  endOnErrorEvent?: boolean;
  onEnd?: (outcome: StreamOutcome) => void;
};

// "data: [DONE]" (the space is optional) on a line of its own ends an OpenAI-style stream.
const DONE_LINE = /(?:^|[\r\n])data: ?\[DONE\](?:\r\n|\r|\n)/;
const ERROR_LINE = /(?:^|[\r\n])data: ?\{"error":/;
const EVENT_BOUNDARY = /(?:\n\n|\r\n\r\n|\r\r)$/;
// Enough trailing text to recognise the marker and its line break across a chunk boundary.
const TAIL_LENGTH = 32;
const encoder = new TextEncoder();

export function isEventStream(contentType: string | null): boolean {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "text/event-stream";
}

// Passes an upstream SSE body through unchanged. If the upstream breaks, ends without [DONE],
// or sends nothing for idleMs, the stream ends with options.errorEvent instead, so a client can
// always tell a complete answer from a cut-off one.
export function watchSse(
  body: ReadableStream<Uint8Array>,
  options: WatchOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let tail = "\n";
  let sawDone = false;
  let sawErrorEvent = false;
  let atBoundary = true;
  let ended = false;

  const end = (outcome: StreamOutcome) => {
    if (ended) return;
    ended = true;
    options.onEnd?.(outcome);
  };
  const cancelUpstream = () => {
    reader.cancel().catch(() => undefined);
  };
  const sawEnd = () => sawDone || sawErrorEvent;
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.close();
    end(sawErrorEvent ? "ended_with_error_event" : "completed");
  };
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const separator = atBoundary ? "" : "\n\n";
    controller.enqueue(encoder.encode(separator + options.errorEvent));
    controller.close();
    cancelUpstream();
    end("upstream_error");
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array> | typeof TIMED_OUT;
      try {
        result = await withDeadline(reader.read(), options.idleMs);
      } catch {
        fail(controller);
        return;
      }
      if (result === TIMED_OUT) {
        if (sawEnd()) {
          cancelUpstream();
          finish(controller);
        } else {
          fail(controller);
        }
        return;
      }
      if (result.done) {
        if (sawEnd()) finish(controller);
        else fail(controller);
        return;
      }

      controller.enqueue(result.value);
      const decoded = decoder.decode(result.value, { stream: true });
      const text = tail + decoded;
      if (DONE_LINE.test(text)) sawDone = true;
      if (options.endOnErrorEvent === true && ERROR_LINE.test(text)) sawErrorEvent = true;
      // A chunk that ends inside a multibyte character decodes to less than it holds.
      atBoundary = decoded.length > 0 && EVENT_BOUNDARY.test(text);
      tail = text.slice(-TAIL_LENGTH);
    },
    cancel() {
      cancelUpstream();
      end("client_cancelled");
    },
  });
}
