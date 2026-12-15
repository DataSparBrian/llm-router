// Stream helpers for unit tests in any workspace package. Not used at run time.
const encoder = new TextEncoder();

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
