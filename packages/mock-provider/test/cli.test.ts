import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;

function run(args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args]);
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("listening on")) child.kill();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("close", (code) => {
      resolve({ code, output });
    });
  });
}

test("the CLI starts and reports its address", async () => {
  const { output } = await run(["--port", "0", "--time-scale", "0.05"]);
  expect(output).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+/);
});

test("the CLI rejects a non-numeric time scale", async () => {
  const { code, output } = await run(["--port", "0", "--time-scale", "x"]);
  expect(code).not.toBe(0);
  expect(output).toMatch(/invalid/);
});

test("the CLI leaves its record in a file when it is stopped", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "mock-")), "record.json");
  await run(["--port", "0", "--keep-record", file]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
});
