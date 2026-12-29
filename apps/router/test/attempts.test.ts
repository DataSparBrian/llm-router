import type { UpstreamClass } from "@llm-router/contracts";
import { describe, expect, it } from "vitest";
import { nextAttempt, retryWaitMs, type FailedAttempt } from "../src/attempts.ts";

const WINDOW = 15_000;
const failed = (kind: FailedAttempt["kind"], tier = "a", probe = false): FailedAttempt => ({
  tier,
  kind,
  probe,
});
const next = (attempts: FailedAttempt[], others = ["b", "c"], elapsedMs = 0) =>
  nextAttempt(attempts, elapsedMs, WINDOW, others);

const SAME = { step: "same" };
const MOVE = { step: "move", tier: "b" };
const STOP = { step: "stop" };

describe("nextAttempt (ADR 0026)", () => {
  const rows: [FailedAttempt["kind"], object, object][] = [
    // kind, after the first failure, after the same failure again on the same tier
    ["connect", SAME, MOVE],
    ["server", SAME, MOVE],
    ["rate", MOVE, MOVE],
    ["timeout", MOVE, MOVE],
    ["account", MOVE, MOVE],
    ["client", STOP, STOP],
    ["gateway_refused", SAME, STOP],
    ["gateway_other", STOP, STOP],
  ];
  it.each(rows)("%s", (kind, once, twice) => {
    expect(next([failed(kind)])).toEqual(once);
    expect(next([failed(kind), failed(kind)])).toEqual(twice);
  });

  it("decides by the last failure: a repeat that meets another failure follows its own row", () => {
    expect(next([failed("server"), failed("rate")])).toEqual(MOVE);
    expect(next([failed("gateway_refused"), failed("server")])).toEqual(MOVE);
    expect(next([failed("server"), failed("client")])).toEqual(STOP);
  });

  it("a tier's probe is never repeated on that tier", () => {
    expect(next([failed("server", "a", true)])).toEqual(MOVE);
    expect(next([failed("gateway_refused", "a", true)])).toEqual(STOP);
  });

  it("stops when no other tier may be used", () => {
    expect(next([failed("rate")], [])).toEqual(STOP);
    expect(next([failed("server")], [])).toEqual(SAME);
    expect(next([failed("server"), failed("server")], [])).toEqual(STOP);
  });

  it("starts nothing at or after the end of the window", () => {
    const kinds: UpstreamClass[] = ["server", "rate"];
    for (const kind of kinds) {
      expect(next([failed(kind)], ["b"], WINDOW - 1)).not.toEqual(STOP);
      expect(next([failed(kind)], ["b"], WINDOW)).toEqual(STOP);
    }
  });

  it("the second tier is never repeated, and there are at most three calls", () => {
    expect(next([failed("rate"), failed("server", "b")], ["c"])).toEqual(STOP);
    expect(next([failed("server"), failed("server"), failed("server", "b")], ["c"])).toEqual(STOP);
  });
});

describe("retryWaitMs", () => {
  it("is 100 to 400 ms, in whole milliseconds", () => {
    expect(retryWaitMs(0)).toBe(100);
    expect(retryWaitMs(0.5)).toBe(250);
    expect(retryWaitMs(0.9999)).toBe(400);
  });
});
