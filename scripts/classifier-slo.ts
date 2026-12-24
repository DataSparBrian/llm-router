// The classifier's own added time (M5 plan, Task 5 SLO: p95 at most 15 ms, excluding the model
// call), from its log: request_completed lines that carry both durationMs and modelMs.
//   node scripts/classifier-slo.ts <log file> [since ISO time]
// Prints the count, median and p95 of durationMs - modelMs. durationMs is whole milliseconds, so
// each value can be off by up to 1 ms.
import { readFileSync } from "node:fs";

const [file, since] = process.argv.slice(2);
if (file === undefined) throw new Error("usage: classifier-slo.ts <log file> [since ISO time]");
const from = since === undefined ? 0 : Date.parse(since);
const overheads: number[] = [];
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.startsWith("{")) continue;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    continue;
  }
  if (entry.event !== "request_completed") continue;
  if (typeof entry.durationMs !== "number" || typeof entry.modelMs !== "number") continue;
  if (Date.parse(String(entry.time)) < from) continue;
  overheads.push(Math.max(0, entry.durationMs - entry.modelMs));
}
overheads.sort((a, b) => a - b);
const at = (share: number) =>
  overheads[Math.min(overheads.length - 1, Math.floor(overheads.length * share))];
if (overheads.length === 0) {
  console.log("no classifier requests with a model call in that window");
} else {
  console.log(
    `classifier overhead ms (excluding the model call): n ${String(overheads.length)}, median ${String(at(0.5))}, p95 ${String(at(0.95))}, target 15`,
  );
}
