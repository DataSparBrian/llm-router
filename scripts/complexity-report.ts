// The complexity outcome check (M6 plan, Task 7 Step 2): do requests with a higher complexity
// score get longer answers? Output length is the only outcome the router can see; it says nothing
// about whether an answer was good.
//   node scripts/complexity-report.ts <router log file>...
// Joins each request's route_decided line to its request_completed line and prints, per score:
// how many requests, their share, how many decide refused, and the output tokens and tiers of the
// rest. Tokens count only requests that completed and whose provider reported usage (tokens_n).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type ScoreRow = {
  score: number;
  requests: number;
  share: number; // of all requests with a score, 0 to 1
  tiers: Record<string, number>; // requests routed to each tier
  refused: number;
  withTokens: number;
  medianTokens: number | undefined;
  p95Tokens: number | undefined;
};

type Group = { requests: number; tiers: Record<string, number>; refused: number; tokens: number[] };

function parseLine(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) return undefined; // Spin's own output
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

// The value at this share of a sorted list; undefined for an empty one.
function at(sorted: readonly number[], share: number): number | undefined {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
}

export function summarise(lines: Iterable<string>): ScoreRow[] {
  const groups = new Map<number, Group>();
  const groupOf = new Map<string, Group>(); // by request id
  const tokensOf = new Map<string, number>();

  for (const line of lines) {
    const entry = parseLine(line);
    if (entry === undefined || typeof entry.requestId !== "string") continue;
    if (entry.event === "request_completed" && typeof entry.outputTokens === "number") {
      tokensOf.set(entry.requestId, entry.outputTokens);
    }
    if (entry.event !== "route_decided" || typeof entry.complexityScore !== "number") continue;
    const score = entry.complexityScore;
    const group = groups.get(score) ?? { requests: 0, tiers: {}, refused: 0, tokens: [] };
    groups.set(score, group);
    groupOf.set(entry.requestId, group);
    group.requests += 1;
    if (typeof entry.tier === "string")
      group.tiers[entry.tier] = (group.tiers[entry.tier] ?? 0) + 1;
    else group.refused += 1;
  }
  for (const [requestId, tokens] of tokensOf) groupOf.get(requestId)?.tokens.push(tokens);

  const total = [...groups.values()].reduce((sum, group) => sum + group.requests, 0);
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([score, { requests, tiers, refused, tokens }]) => {
      const sorted = tokens.sort((a, b) => a - b);
      return {
        score,
        requests,
        share: requests / total,
        tiers,
        refused,
        withTokens: sorted.length,
        medianTokens: at(sorted, 0.5),
        p95Tokens: at(sorted, 0.95),
      };
    });
}

export function formatReport(rows: readonly ScoreRow[]): string {
  if (rows.length === 0) return "no routed requests with a complexity score in that log";
  const header = ["score", "requests", "share", "refused", "tokens_n", "median", "p95", "tiers"];
  const cells = rows.map((row) => [
    String(row.score),
    String(row.requests),
    `${(row.share * 100).toFixed(1)}%`,
    String(row.refused),
    String(row.withTokens),
    String(row.medianTokens ?? "-"),
    String(row.p95Tokens ?? "-"),
    Object.entries(row.tiers)
      .sort(([, a], [, b]) => b - a)
      .map(([tier, count]) => `${tier} ${String(count)}`)
      .join(", "),
  ]);
  return [header, ...cells]
    .map((row) =>
      row
        .map((cell) => cell.padEnd(10))
        .join("")
        .trimEnd(),
    )
    .join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (files.length === 0) throw new Error("usage: complexity-report.ts <router log file>...");
  const lines = files.flatMap((file) => readFileSync(file, "utf8").split("\n"));
  console.log(formatReport(summarise(lines)));
}
