import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Every Spin process of the stack must keep instance memory between requests (runbook, "Memory
// kept between requests"): Spin ignores an unknown variable, so a missing one only shows as latency.
const PIDS = resolve(import.meta.dirname, "../..", process.env.STACK_DIR ?? ".stack", "pids");
const SETTING = "SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT=10485760";
const NOT_SPIN = ["mock", "ledger-upkeep"];

// A process's environment can only be read this way on Linux, which CI runs on.
it.runIf(process.platform === "linux")("each Spin app keeps 10 MB per instance slot", () => {
  const names = readdirSync(PIDS)
    .map((file) => file.replace(/\.pid$/u, ""))
    .filter((name) => !NOT_SPIN.includes(name));
  const missing = names.filter((name) => {
    const pid = readFileSync(join(PIDS, `${name}.pid`), "utf8").trim();
    return !readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(SETTING);
  });
  expect(names).toEqual(
    expect.arrayContaining(["router", "gateway", "issuer", "ledger-a", "classifier-a"]),
  );
  expect(missing).toEqual([]);
});
