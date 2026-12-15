import { expect, test } from "vitest";
import { createLogger } from "../src/log.ts";

test("each call writes one JSON line with the given fields", () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  log.info({ requestId: "req-12345678", event: "route_decided", tier: "small" });
  log.error({ requestId: "req-12345678", event: "request_failed", reason: "UPSTREAM_ERROR" });

  expect(lines).toHaveLength(2);
  expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  const first = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
  expect(first).toMatchObject({ level: "info", requestId: "req-12345678", event: "route_decided" });
  const second = JSON.parse(lines[1] ?? "") as Record<string, unknown>;
  expect(second).toMatchObject({ level: "error", reason: "UPSTREAM_ERROR" });
});

test("only named events are accepted, so free text cannot be logged", () => {
  const log = createLogger(() => undefined);
  // @ts-expect-error: "prompt was hello" is not a LogEvent
  log.info({ requestId: "req-12345678", event: "prompt was hello" });
  // @ts-expect-error: unknown fields such as message are not allowed
  log.info({ requestId: "req-12345678", event: "request_received", message: "hello" });
});
