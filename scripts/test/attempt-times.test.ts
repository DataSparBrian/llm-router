import { describe, expect, it } from "vitest";
import { summariseAttempts } from "../attempt-times.ts";

const line = (fields: Record<string, unknown>) =>
  JSON.stringify({ time: "2026-01-01T00:00:10.000Z", ...fields });

describe("summariseAttempts", () => {
  it("groups answered requests by tier and provider calls, and failed ones by reason", () => {
    const lines = [
      line({ event: "request_completed", tier: "small", attempts: 1, durationMs: 100 }),
      line({ event: "request_completed", tier: "large", attempts: 3, durationMs: 400 }),
      line({ event: "request_completed", tier: "large", attempts: 3, durationMs: 600 }),
      line({ event: "request_completed", tier: "large", attempts: 3, durationMs: 500 }),
      line({ event: "request_failed", reason: "idle", attempts: 1, durationMs: 50 }),
      line({ event: "route_decided", tier: "small" }),
    ];
    expect(summariseAttempts(lines, "2026-01-01T00:00:00.000Z")).toEqual([
      "answered by large after 3 calls: 3, median 500 ms, longest 600 ms",
      "answered by small after 1 call: 1, median 100 ms, longest 100 ms",
      "failed (idle) after 1 call: 1, median 50 ms, longest 50 ms",
    ]);
  });

  it("leaves out requests that ended before the given time", () => {
    const lines = [line({ event: "request_completed", tier: "small", attempts: 1, durationMs: 9 })];
    expect(summariseAttempts(lines, "2026-01-01T00:00:11.000Z")).toEqual([]);
  });
});
