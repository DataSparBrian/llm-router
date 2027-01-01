// Compares one fault's run with what was expected of it (scripts/chaos-checks.ts). Exits 1 if
// anything differs. Run it through scripts/chaos.sh.
//   node scripts/chaos-report.ts <fault> <marks file> <record file>
// Prints a Markdown table row, then one line per difference.
import { createReadStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { judge, type ChaosRecord, type LogEvent, type Marks } from "./chaos-checks.ts";
import { logEntries } from "./log-entries.ts";

const [fault, marksFile, recordFile] = process.argv.slice(2);
if (fault === undefined || marksFile === undefined || recordFile === undefined) {
  console.error("usage: chaos-report.ts <fault> <marks file> <record file>");
  process.exit(2);
}
const marks = JSON.parse(readFileSync(marksFile, "utf8")) as Marks;
const records = readFileSync(recordFile, "utf8")
  .split("\n")
  .filter((line) => line.startsWith("{"))
  .map((line) => JSON.parse(line) as ChaosRecord)
  .filter(({ status }) => typeof status === "number");

const log: LogEvent[] = [];
for (const router of ["router", "router-2"]) {
  const file = join(process.env.STACK_DIR ?? ".stack", "logs", `${router}.log`);
  for await (const line of createInterface({ input: createReadStream(file) })) {
    for (const { time, event } of logEntries([line])) {
      if (typeof time !== "string" || typeof event !== "string" || time < marks.faultAt) continue;
      log.push({ time, event });
    }
  }
}

const { row, findings } = judge(fault, records, marks, log);
const refused = Object.entries(row.refused).map(([reason, n]) => `${String(n)} ${reason}`);
const cells = [
  ...[row.fault, row.requests, row.served, refused.join(", ") || "none", row.cutOff],
  `${String(row.normalAfterS)} s`,
];
console.log(`| ${cells.join(" | ")} |`);
for (const finding of findings) console.log(`  ${finding}`);
process.exit(findings.length === 0 ? 0 : 1);
