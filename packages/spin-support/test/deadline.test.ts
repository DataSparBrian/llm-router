import { describe, expect, it, vi } from "vitest";
import { TIMED_OUT, withDeadline } from "../src/deadline.ts";

describe("withDeadline", () => {
  it("returns the value when the work finishes first", async () => {
    await expect(withDeadline(Promise.resolve("ok"), 1000)).resolves.toBe("ok");
  });

  it("returns TIMED_OUT when the timer fires first", async () => {
    vi.useFakeTimers();
    try {
      const result = withDeadline(new Promise<string>(() => undefined), 50);
      await vi.advanceTimersByTimeAsync(50);
      await expect(result).resolves.toBe(TIMED_OUT);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes on a rejection that happens before the deadline", async () => {
    await expect(withDeadline(Promise.reject(new Error("boom")), 1000)).rejects.toThrow("boom");
  });

  it("clears its timer and swallows a late rejection", async () => {
    vi.useFakeTimers();
    try {
      let reject: (error: Error) => void = () => undefined;
      const work = new Promise<string>((_, fail) => {
        reject = fail;
      });
      const result = withDeadline(work, 10);
      await vi.advanceTimersByTimeAsync(10);
      await expect(result).resolves.toBe(TIMED_OUT);
      reject(new Error("late"));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
