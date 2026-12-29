// What decide did during a load run, from a router's log: the tiers and refusals of the
// route_decided lines, and the median / p95 of the calls on them (quota admission, decide's own
// store call, the ledger reserve).
//   node scripts/decide-times.ts <router log file> <since ISO time>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CALLS = ["quotaMs", "capacityMs", "ledgerMs"] as const;

export function summariseDecisions(lines: readonly string[], since: string): string {
  const results = new Map<string, number>(); // a tier, or the reason of a refusal
  const times: Record<(typeof CALLS)[number], number[]> = {
    quotaMs: [],
    capacityMs: [],
    ledgerMs: [],
  };
  for (const line of lines) {
    if (!line.startsWith("{") || !line.includes('"route_decided"')) continue;
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (Date.parse(String(entry.time)) < Date.parse(since)) continue;
    const result = String(entry.tier ?? entry.reason);
    results.set(result, (results.get(result) ?? 0) + 1);
    for (const call of CALLS) {
      const value = entry[call];
      if (typeof value === "number") times[call].push(value);
    }
  }
  if (results.size === 0) return "no decisions";

  const counts = [...results].map(([result, count]) => `${result} ${String(count)}`).join(", ");
  const calls = CALLS.filter((call) => times[call].length > 0).map((call) => {
    const sorted = times[call].sort((a, b) => a - b);
    const at = (share: number) =>
      (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0).toFixed(2);
    return `${call} ${at(0.5)} / ${at(0.95)}`;
  });
  return [counts, calls.join(", ")].filter((part) => part !== "").join("; ");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, since] = process.argv.slice(2);
  if (file === undefined || since === undefined) {
    throw new Error("usage: decide-times.ts <router log file> <since ISO time>");
  }
  console.log(summariseDecisions(readFileSync(file, "utf8").split("\n"), since));
}
