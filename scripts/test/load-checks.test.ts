import { expect, test } from "vitest";
import {
  firstAt,
  growth,
  notHeld,
  overloadFindings,
  percentile,
  recoverySeconds,
  summarize,
  type Sent,
} from "../load-checks.ts";

const served: Sent = {
  at: 0,
  ms: 100,
  firstByteMs: 20,
  use: "small",
  bytes: 1024,
  stream: true,
  keyed: false,
  session: false,
  repeat: false,
  status: 200,
  ending: "whole",
};
const refused: Sent = { ...served, status: 503, reason: "SITE_FULL", ending: "error", ms: 9 };
const unexplained: Sent = { ...served, status: 503, ending: "error", ms: 9 };
const many = (n: number, one: Sent) => Array.from({ length: n }, () => one);

test("percentile takes the value that the share of all values stays at or under", () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  expect(percentile(values, 0.95)).toBe(95);
  expect(percentile([7], 0.95)).toBe(7);
  expect(percentile([], 0.95)).toBeUndefined();
});

test("a summary counts served, refused by reason and broken-off answers; repeats do not count", () => {
  const run = summarize(
    [
      ...many(8, served),
      { ...served, use: "free", firstByteMs: 11 },
      { ...served, bytes: 65_536, firstByteMs: 900 }, // too large for the 1 KiB figures
      ...many(3, refused),
      { ...served, ending: "cut" },
      { ...served, status: 0, ending: "cut" },
      { ...refused, repeat: true, reason: "IDEMPOTENCY_ANSWERED", ms: 5_000 },
    ],
    5,
  );
  expect(run).toEqual({
    sent: 15,
    seconds: 5,
    served: 10,
    servedPerSecond: 2,
    refused: { SITE_FULL: 3 },
    slowestRefusalMs: 9,
    brokenOff: 2,
    pricedP95Ms: 20,
    freeP95Ms: 11,
  });
});

test("the latency figures count only requests like those the targets are set for", () => {
  const slow = { ...served, firstByteMs: 900 };
  const free = { ...served, use: "free", firstByteMs: 11 };
  const run = summarize(
    [
      served,
      free,
      { ...slow, stream: false }, // its first byte comes with the whole answer
      { ...slow, session: true },
      { ...slow, use: "small-budget" }, // asks for a new slice nearly every time, on purpose
      { ...free, firstByteMs: 900, keyed: true },
    ],
    1,
  );
  expect(run).toMatchObject({ served: 6, pricedP95Ms: 20, freeP95Ms: 11 });
  // The priced target holds with a key too (ADR 0029).
  expect(summarize([served, { ...slow, keyed: true }], 1).pricedP95Ms).toBe(900);
});

test("a rate is held with at most 1% not served and both targets met", () => {
  const good = summarize([...many(99, served), refused], 10);
  expect(notHeld(good, 100)).toEqual([]);
  expect(notHeld(good, 102)).toEqual(["2.9% not served"]); // the client could not send them all
  expect(notHeld({ ...good, pricedP95Ms: 40.1 }, 100)).toEqual(["priced tiers too slow"]);
  expect(notHeld({ ...good, freeP95Ms: 25.1 }, 100)).toEqual(["free tiers too slow"]);
});

test("under overload 80% of the held rate is served and the rest refused quickly, with a reason", () => {
  const run = summarize([...many(80, served), ...many(120, refused)], 1);
  expect(overloadFindings(run, 100)).toEqual([]);
  expect(overloadFindings(run, 101)).toEqual(["served only 79% of the held rate"]);
  const bad = summarize(
    [...many(100, served), { ...refused, ms: 1_001 }, unexplained, { ...served, ending: "cut" }],
    1,
  );
  expect(overloadFindings(bad, 100)).toEqual([
    "1 answers broken off",
    "1 refused without a reason",
    "a refusal took 1001 ms",
  ]);
});

test("recovery ends with the last refusal after the overload, but for one in a hundred", () => {
  const after = Array.from({ length: 100 }, (_, i) => ({ ...served, at: 10_000 + i * 100 }));
  expect(recoverySeconds([{ ...refused, at: 9_999 }, ...after], 10_000)).toBe(0);
  const fail = (...numbers: number[]) =>
    after.map((one, i) => (numbers.includes(i) ? { ...refused, at: one.at } : one));
  expect(recoverySeconds(fail(3, 90), 10_000)).toBeCloseTo(0.3);
  expect(recoverySeconds(fail(3, 90, 95), 10_000)).toBeCloseTo(9);
  expect(recoverySeconds([], 10_000)).toBe(Infinity);
});

test("growth is a share of the early value", () => {
  expect(growth(200, 220)).toBeCloseTo(0.1);
  expect(growth(0, 5)).toBe(0);
});

test("an hour's record is not too long", () => {
  const hour = many(450_000, { ...refused, at: 5 });
  expect(firstAt(hour)).toBe(5);
  expect(summarize(hour, 3600).slowestRefusalMs).toBe(9);
});
