import { describe, expect, test } from "vitest";
import { formatReport, summarise } from "../complexity-report.ts";

const decided = (requestId: string, complexityScore: number, tier?: string) =>
  JSON.stringify({ requestId, event: "route_decided", complexityScore, ...(tier && { tier }) });
const completed = (requestId: string, outputTokens?: number) =>
  JSON.stringify({ requestId, event: "request_completed", outputTokens });

describe("complexity report", () => {
  test("groups requests by score: share, tiers and output tokens", () => {
    const rows = summarise([
      decided("a", 0, "economy"),
      completed("a", 10),
      decided("b", 0, "economy"),
      completed("b", 30),
      decided("c", 0, "small"),
      completed("c", 20),
      decided("d", 2, "large"),
      completed("d", 400),
    ]);
    expect(rows).toEqual([
      {
        score: 0,
        requests: 3,
        share: 0.75,
        tiers: { economy: 2, small: 1 },
        refused: 0,
        withTokens: 3,
        medianTokens: 20,
        p95Tokens: 30,
      },
      {
        score: 2,
        requests: 1,
        share: 0.25,
        tiers: { large: 1 },
        refused: 0,
        withTokens: 1,
        medianTokens: 400,
        p95Tokens: 400,
      },
    ]);
  });

  test("counts refusals, and leaves out tokens nobody reported", () => {
    const refusal = decided("a", 1);
    const failed = JSON.stringify({ requestId: "b", event: "request_failed" });
    const lines = [
      refusal,
      decided("b", 1, "small"),
      failed,
      decided("c", 1, "small"),
      completed("c"),
    ];
    expect(summarise(lines)).toEqual([
      {
        score: 1,
        requests: 3,
        share: 1,
        tiers: { small: 2 },
        refused: 1,
        withTokens: 0,
        medianTokens: undefined,
        p95Tokens: undefined,
      },
    ]);
  });

  test("skips lines that are not the router's JSON, and an end without its decision", () => {
    const lines = ["", "Serving http://127.0.0.1", "{broken", "null", completed("x", 5)];
    expect(summarise(lines)).toEqual([]);
    expect(formatReport([])).toBe("no routed requests with a complexity score in that log");
  });

  test("prints one row per score", () => {
    const text = formatReport(summarise([decided("a", 1, "small"), completed("a", 7)]));
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toMatch(/^score +requests +share/);
    expect(text).toMatch(/\n1 +1 +100\.0% +0 +1 +7 +7 +small 1$/);
  });
});
