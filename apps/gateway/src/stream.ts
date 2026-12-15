import { errorBody } from "@llm-router/contracts";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";

export type StreamOutcome = "completed" | "upstream_error" | "client_cancelled";

export type WatchOptions = {
  idleMs: number;
  requestId: string;
  onEnd?: (outcome: StreamOutcome) => void;
};

// "data: [DONE]" (the space is optional) on a line of its own ends an OpenAI-style stream.
const DONE_LINE = /(?:^|[\r\n])data: ?\[DONE\](?:\r\n|\r|\n)/;
const EVENT_BOUNDARY = /(?:\n\n|\r\n\r\n|\r\r)$/;
// Enough trailing text to recognise the marker and its line break across a chunk boundary.
const TAIL_LENGTH = 32;
const encoder = new TextEncoder();

export function sseErrorEvent(requestId: string): string {
  return `data: ${JSON.stringify(errorBody("UPSTREAM_ERROR", requestId))}\n\n`;
}

export function isEventStream(contentType: string | null): boolean {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "text/event-stream";
}

// Passes an upstream SSE body through unchanged. If the upstream breaks, ends without [DONE],
// or sends nothing for idleMs, the stream ends with an SSE error event instead, so a client can
// always tell a complete answer from a cut-off one.
export function watchSse(
  body: ReadableStream<Uint8Array>,
  options: WatchOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let tail = "\n";
  let sawDone = false;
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
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.close();
    end("completed");
  };
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const separator = atBoundary ? "" : "\n\n";
    controller.enqueue(encoder.encode(separator + sseErrorEvent(options.requestId)));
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
        if (sawDone) {
          cancelUpstream();
          finish(controller);
        } else {
          fail(controller);
        }
        return;
      }
      if (result.done) {
        if (sawDone) finish(controller);
        else fail(controller);
        return;
      }

      controller.enqueue(result.value);
      const decoded = decoder.decode(result.value, { stream: true });
      const text = tail + decoded;
      if (DONE_LINE.test(text)) sawDone = true;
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
