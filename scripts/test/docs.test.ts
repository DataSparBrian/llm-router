// The documents may only name what exists: log events, metrics, reasons, settings, scripts and links
// (M10 plan, Task 6). An operator who copies a name from a runbook must find it.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { expect, test } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const SKIPPED = new Set(["node_modules", "dist", "build", "target", ".git", ".stack", "results"]);

function filesUnder(folder: string, wanted: RegExp): string[] {
  return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : filesUnder(path, wanted);
    return wanted.test(entry.name) ? [path] : [];
  });
}
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const RUNBOOKS = filesUnder("docs/runbooks", /\.md$/u);
const DOCUMENTS = [...filesUnder(".", /\.md$/u)];
const SOURCE = ["apps", "packages", "scripts", "deploy", "config", "tests", ".github"]
  .flatMap((folder) => filesUnder(folder, /\.(ts|js|json|sh|sql|toml|yaml|yml)$/u))
  .filter((path) => !path.endsWith("docs.test.ts"))
  .map(read)
  .join("\n");
// Shell variables that one example sets and others use.
const SHELL = new Set(
  RUNBOOKS.flatMap((path) => [...read(path).matchAll(/^([A-Z_]+)=/gmu)].map((m) => m[1])),
);
const WORDS = new Set(SOURCE.match(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*/gu));

// The Collector turns the dots of its names into underscores.
const METRICS = read("deploy/local/otel-collector.yaml").replaceAll(".", "_");

// Names of other programs, which our source never mentions.
const FOREIGN = new Set([
  ...["no_filter_chain_match", "health_flags", "rq_active", "failed_active_hc"], // Envoy's
  ...["http_code"], // curl's
]);

// Code spans and blocks: prose around them may use any word.
function codeOf(text: string): string {
  const blocks = [...text.matchAll(/^```.*?\n([\s\S]*?)^```/gmu)].map((m) => m[1]);
  const spans = [...text.replace(/^```[\s\S]*?^```/gmu, "").matchAll(/`([^`\n]+)`/gu)].map(
    (m) => m[1],
  );
  return [...blocks, ...spans].join("\n");
}

// traces_span_* come from the Collector and llm_router_edge_* from Envoy. The Collector adds the prefix, a unit and a suffix to the names in its configuration.
const plainMetric = (name: string) =>
  name
    .replace(/^llm_router_/u, "")
    .replace(/_(total|bucket|count|sum)$/u, "")
    .replace(/_milliseconds$/u, "");

test.each(RUNBOOKS)("%s names only events, metrics, reasons and settings that exist", (path) => {
  const code = codeOf(read(path));
  const names = code.match(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/gu) ?? [];
  const unknown = [...new Set(names)].filter((name) => {
    if (
      WORDS.has(name) ||
      SHELL.has(name) ||
      FOREIGN.has(name) ||
      /^(traces_span_|llm_router_edge_)/u.test(name)
    )
      return false;
    return !METRICS.includes(plainMetric(name));
  });
  expect(unknown).toEqual([]);
});

test.each(DOCUMENTS)("%s: every script and link it names exists", (path) => {
  const text = read(path);
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/gu)]
    .map((m) => m[1] ?? "")
    .filter((link) => !/^[a-z]+:/u.test(link));
  const broken = links.filter((link) => {
    const [file = "", anchor] = link.split("#");
    const target = file === "" ? path : relative(ROOT, join(ROOT, dirname(path), file));
    if (!existsSync(join(ROOT, target))) return true;
    return anchor !== undefined && !anchorsOf(read(target)).has(anchor);
  });
  expect(broken).toEqual([]);
  if (!RUNBOOKS.includes(path) && path !== "README.md") return; // plans tell what was true then
  const scripts = text.match(/\bscripts\/[a-z0-9./-]+\.(?:sh|ts)\b/gu) ?? [];
  expect([...new Set(scripts)].filter((script) => !existsSync(join(ROOT, script)))).toEqual([]);
});

// As GitHub makes them from headings.
function anchorsOf(text: string): Set<string> {
  const headings = [...text.replace(/^```[\s\S]*?^```/gmu, "").matchAll(/^#+ (.+)$/gmu)];
  return new Set(
    headings.map(([, heading = ""]) =>
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .trim()
        .replaceAll(" ", "-"),
    ),
  );
}
