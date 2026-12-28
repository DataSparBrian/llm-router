// The CI load check's verdict (M6 plan Task 0f): three runs, judged on their median p95s.
import { describe, expect, test } from "vitest";
import { median, verdict } from "../ci-load-median.ts";

const run = (mock: number, router: number, burst429: number) => ({ mock, router, burst429 });

describe("median", () => {
  test("the middle of an odd count, the mean of the middle two of an even one", () => {
    expect(median([37, 113, 40.9])).toBe(40.9);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  test("refuses an empty list", () => {
    expect(() => median([])).toThrow();
  });
});

describe("verdict", () => {
  test("one slow run out of three does not fail the check", () => {
    const result = verdict([run(0.4, 38, 12), run(0.4, 113, 14), run(0.4, 41, 13)], 50);
    expect(result.pass).toBe(true);
    expect(result.addedMs).toBeCloseTo(40.6);
    expect(result.burstMs).toBe(13);
  });

  test("two slow runs fail it; so does a slow median 429", () => {
    expect(verdict([run(0.4, 60, 12), run(0.4, 59, 14), run(0.4, 41, 13)], 50).pass).toBe(false);
    expect(verdict([run(0.4, 30, 55), run(0.4, 30, 60), run(0.4, 30, 13)], 50).pass).toBe(false);
  });

  test("added time is measured per run against that run's own baseline", () => {
    const result = verdict([run(10, 55, 1), run(10, 55, 1), run(10, 55, 1)], 50);
    expect(result.addedMs).toBe(45);
    expect(result.pass).toBe(true);
  });
});
