import { expect, test } from "vitest";
import { logEntries } from "../log-entries.ts";

test("reads one record per line and skips what is not a record", () => {
  const text = 'Serving http://127.0.0.1\n{"time":"t1","event":"a"}\n\n{"time":"t2","ev\n';
  expect([...logEntries(text.split("\n"))]).toEqual([{ time: "t1", event: "a" }]);
});

test("reads every record when the runtime wrote several on one line", () => {
  const text = '{"time":"t1","event":"a"}{"time":"t2","event":"b"}{"time":"t3","event":"c"}\n';
  expect([...logEntries(text.split("\n"))].map((entry) => entry.event)).toEqual(["a", "b", "c"]);
});

test("does not split at the same characters inside a value", () => {
  const record = { time: "t1", note: 'x}{"time":"y"}' };
  expect([...logEntries([JSON.stringify(record)])]).toEqual([record]);
});
