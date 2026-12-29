// How long clients waited while a provider was failing, from a router's log: requests that ended
// after a given time, grouped by outcome and number of provider calls. Times run from the request's
// arrival to the end of its answer.
//   node scripts/attempt-times.ts <router log file> <since ISO time>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { logEntries } from "./log-entries.ts";

type Entry = Record<string, unknown>;

function groupName(entry: Entry): string {
  const outcome =
    entry.event === "request_completed"
      ? `answered by ${String(entry.tier)}`
      : `failed (${String(entry.reason ?? entry.code)})`;
  const calls = Number(entry.attempts ?? 0);
  return `${outcome} after ${String(calls)} ${calls === 1 ? "call" : "calls"}`;
}

export function summariseAttempts(lines: readonly string[], since: string): string[] {
  const groups = new Map<string, number[]>();
  for (const entry of logEntries(lines)) {
    if (entry.event !== "request_completed" && entry.event !== "request_failed") continue;
    if (Date.parse(String(entry.time)) < Date.parse(since)) continue;
    const name = groupName(entry);
    const durations = groups.get(name) ?? [];
    durations.push(Number(entry.durationMs));
    groups.set(name, durations);
  }
  const names = [...groups.keys()].sort();
  return names.map((name) => {
    const durations = (groups.get(name) ?? []).sort((a, b) => a - b);
    const median = durations[Math.floor(durations.length / 2)] ?? 0;
    const longest = durations.at(-1) ?? 0;
    return `${name}: ${String(durations.length)}, median ${median.toFixed(0)} ms, longest ${longest.toFixed(0)} ms`;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, since] = process.argv.slice(2);
  if (file === undefined || since === undefined) {
    throw new Error("usage: attempt-times.ts <router log file> <since ISO time>");
  }
  const lines = readFileSync(file, "utf8").split("\n");
  for (const line of summariseAttempts(lines, since)) console.log(line);
}
