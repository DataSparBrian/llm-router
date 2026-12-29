import { expect, test } from "vitest";
import { summariseDecisions } from "../decide-times.ts";

const line = (time: string, fields: Record<string, unknown>) =>
  JSON.stringify({ time, event: "route_decided", ...fields });

test("counts tiers and takes the median and p95 of each call, from the given time on", () => {
  const lines = [
    line("2026-01-01T00:00:00.000Z", { tier: "large", capacityMs: 99 }),
    "Serving http://127.0.0.1",
    line("2026-01-01T00:00:01.000Z", { tier: "small", quotaMs: 1, capacityMs: 2, ledgerMs: 9 }),
    line("2026-01-01T00:00:02.000Z", { tier: "small", quotaMs: 1, capacityMs: 4, ledgerMs: 11 }),
    line("2026-01-01T00:00:03.000Z", { reason: "LOAD_SHED", capacityMs: 3 }),
    JSON.stringify({ time: "2026-01-01T00:00:03.000Z", event: "request_completed", tier: "small" }),
  ];
  expect(summariseDecisions(lines, "2026-01-01T00:00:01.000Z")).toBe(
    "small 2, LOAD_SHED 1; quotaMs 1.00 / 1.00, capacityMs 3.00 / 4.00, ledgerMs 11.00 / 11.00",
  );
});

test("says so when nothing was decided in that window", () => {
  expect(summariseDecisions([], "2026-01-01T00:00:00.000Z")).toBe("no decisions");
});
