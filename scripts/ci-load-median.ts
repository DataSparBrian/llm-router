// The CI load check's verdict (M6 plan Task 0f). A single short run on a shared CI runner is
// noisy (p95 of 200 requests is the tenth-worst one), so scripts/ci-load.sh runs the check three
// times and this judges the median of the runs' p95s against the target.
//   node scripts/ci-load-median.ts <target ms> <run dir>...
// Each run dir holds k6 summaries bench-mock.json, bench-router.json and bench-burst.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// p95s of one run, in ms: the mock provider directly, through the router (time to first byte),
// and the burst test's 429 responses.
export type Run = { mock: number; router: number; burst429: number };

export type Verdict = { pass: boolean; addedMs: number; burstMs: number };

export function median(values: number[]): number {
  if (values.length === 0) throw new Error("median of no values");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  return ((sorted[middle - 1] ?? 0) + upper) / 2;
}

// Router-added time is each run's router p95 less that run's own baseline.
export function verdict(runs: Run[], targetMs: number): Verdict {
  const addedMs = median(runs.map((run) => run.router - run.mock));
  const burstMs = median(runs.map((run) => run.burst429));
  return { pass: addedMs < targetMs && burstMs < targetMs, addedMs, burstMs };
}

function p95(file: string, metric: string): number {
  const summary = JSON.parse(readFileSync(file, "utf8")) as {
    metrics: Record<string, { values: Record<string, number> } | undefined>;
  };
  const value = summary.metrics[metric]?.values["p(95)"];
  if (value === undefined) throw new Error(`${file}: no p(95) for ${metric}`);
  return value;
}

function readRun(dir: string): Run {
  return {
    mock: p95(join(dir, "bench-mock.json"), "http_req_waiting"),
    router: p95(join(dir, "bench-router.json"), "http_req_waiting"),
    burst429: p95(join(dir, "bench-burst.json"), "http_req_duration{status:429}"),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, ...dirs] = process.argv.slice(2);
  const targetMs = Number(target);
  if (!Number.isFinite(targetMs) || dirs.length === 0) {
    throw new Error("usage: ci-load-median.ts <target ms> <run dir>...");
  }
  const runs = dirs.map(readRun);
  runs.forEach((run, index) => {
    const added = (run.router - run.mock).toFixed(2);
    console.log(
      `run ${String(index + 1)}: added ${added} ms, 429 p95 ${run.burst429.toFixed(2)} ms`,
    );
  });
  const result = verdict(runs, targetMs);
  console.log(
    `median added ${result.addedMs.toFixed(2)} ms, median 429 p95 ${result.burstMs.toFixed(2)} ms, ` +
      `target ${String(targetMs)} ms: ${result.pass ? "pass" : "FAIL"}`,
  );
  if (!result.pass) process.exitCode = 1;
}
