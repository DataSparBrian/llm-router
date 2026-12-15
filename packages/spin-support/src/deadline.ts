export const TIMED_OUT = Symbol("timed out");

// Spin does not interrupt a pending fetch() or reader.read() when an AbortSignal fires, so every
// deadline is a race against a timer. The timer is always cleared, and a late rejection of the
// losing promise is swallowed so it cannot become an unhandled rejection.
export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT);
    }, ms);
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
