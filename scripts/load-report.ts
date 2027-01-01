// Reads a load run's record (.stack/mix/requests.jsonl) and says whether it met its target. Used by
// scripts/limits.sh and scripts/endurance.sh (M10 plan, Task 5); the rules are in load-checks.ts.
//   load-report.ts held <record> <uses> <rate> <seconds>         a rising rate: is it held?
//   load-report.ts overload <record> <uses> <rate> <seconds> <held rate>
//       the record goes on for 20 s at the held rate: is service normal again within 10 s?
//   load-report.ts endurance <record> <uses> <seconds>
// <uses>: lines of scripts/process-use.sh. Prints one line; exits 1 when the target is missed.
import { readFileSync } from "node:fs";
import {
  growth,
  notHeld,
  overloadFindings,
  recoverySeconds,
  summarize,
  type Sent,
  type Summary,
} from "./load-checks.ts";

type Use = { at: number; parts: Record<string, { cpuSeconds: number; mb: number }> };
const linesOf = (file: string): string[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("{"));
const recordOf = (file: string): Sent[] =>
  linesOf(file)
    .map((line) => JSON.parse(line) as Partial<Sent>)
    .filter((line): line is Sent => line.status !== undefined);
const usesOf = (file: string): Use[] => linesOf(file).map((line) => JSON.parse(line) as Use);
const ms = (value: number | undefined) => (value === undefined ? "none" : value.toFixed(1));

// Processor cores each part used between the first and the last sample, the busiest first.
function cores(uses: Use[]): string {
  const first = uses[0];
  const last = uses.at(-1);
  if (first === undefined || last === undefined || last.at === first.at) return "";
  const used = Object.entries(last.parts).map(([part, { cpuSeconds }]) => {
    const before = first.parts[part]?.cpuSeconds ?? 0;
    return [part, (cpuSeconds - before) / (last.at - first.at)] as const;
  });
  return used
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([part, share]) => `${part} ${share.toFixed(1)}`)
    .join(", ");
}

function line(run: Summary, rate: string, uses: Use[]): string {
  const refused = Object.entries(run.refused).map(([reason, n]) => `${String(n)} ${reason}`);
  return [
    `${rate}/s: served ${String(run.served)} of ${String(run.sent)}`,
    `(${run.servedPerSecond.toFixed(1)}/s),`,
    `p95 first byte priced ${ms(run.pricedP95Ms)} ms, free ${ms(run.freeP95Ms)} ms;`,
    `refused: ${refused.join(", ") || "none"}, slowest ${String(run.slowestRefusalMs)} ms;`,
    `broken off: ${String(run.brokenOff)}; cores: ${cores(uses)}`,
  ].join(" ");
}

function finish(text: string, findings: string[]): void {
  console.log(`${text}; ${findings.length === 0 ? "met" : `missed: ${findings.join("; ")}`}`);
  process.exitCode = findings.length === 0 ? 0 : 1;
}

const [mode, file = "", ...rest] = process.argv.slice(2);
const sent = recordOf(file);
if (mode === "held") {
  const [usesFile = "", rate = "", seconds = ""] = rest;
  const run = summarize(sent, Number(seconds));
  finish(line(run, rate, usesOf(usesFile)), notHeld(run, Number(rate) * Number(seconds)));
} else if (mode === "overload") {
  const [usesFile = "", rate = "", seconds = "", held = ""] = rest;
  const end = Math.min(...sent.map(({ at }) => at)) + Number(seconds) * 1000;
  const during = summarize(
    sent.filter(({ at }) => at < end),
    Number(seconds),
  );
  const back = recoverySeconds(sent, end);
  const findings = overloadFindings(during, Number(held));
  if (back > 10) findings.push("not normal within 10 s");
  finish(`${line(during, rate, usesOf(usesFile))}; normal after ${back.toFixed(1)} s`, findings);
} else if (mode === "endurance") {
  const [usesFile = "", seconds = ""] = rest;
  const uses = usesOf(usesFile);
  const began = Math.min(...sent.map(({ at }) => at));
  const during = (from: number, to: number) => ({
    requests: sent.filter(({ at }) => at >= began + from * 1000 && at < began + to * 1000),
    uses: uses.filter(
      ({ at }) => at * 1000 >= began + from * 1000 && at * 1000 < began + to * 1000,
    ),
  });
  const window = Number(seconds) / 6; // ten minutes of an hour
  const early = during(window, 2 * window);
  const late = during(5 * window, 6 * window);
  const a = summarize(early.requests, window);
  const b = summarize(late.requests, window);
  const findings: string[] = [];
  const compare = (name: string, before: number, after: number) => {
    const grown = growth(before, after);
    console.log(
      `${name}: ${before.toFixed(1)} then ${after.toFixed(1)} (${(grown * 100).toFixed(1)}%)`,
    );
    if (grown > 0.1) findings.push(`${name} grew by ${(grown * 100).toFixed(0)}%`);
  };
  compare("p95 priced, ms", a.pricedP95Ms ?? 0, b.pricedP95Ms ?? 0);
  compare("p95 free, ms", a.freeP95Ms ?? 0, b.freeP95Ms ?? 0);
  const memory = (samples: Use[], part: string) =>
    samples.reduce((total, { parts }) => total + (parts[part]?.mb ?? 0), 0) /
    Math.max(1, samples.length);
  for (const part of Object.keys(uses.at(-1)?.parts ?? {}).sort()) {
    if (part === "k6" || part === "providers") continue; // tools of the test, which keep records
    compare(`memory of ${part}, MB`, memory(early.uses, part), memory(late.uses, part));
  }
  finish(line(summarize(sent, Number(seconds)), "all", uses), findings);
} else {
  console.error("usage: load-report.ts held|overload|recovered|endurance <record> ...");
  process.exit(2);
}
