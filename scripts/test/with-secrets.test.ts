import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "../with-secrets.sh");
const SECRET = randomBytes(32).toString("base64url");

function directory(files: Record<string, { text: string; mode?: number }>): string {
  const dir = mkdtempSync(join(tmpdir(), "llm-router-secrets-"));
  for (const [name, { text, mode }] of Object.entries(files)) {
    writeFileSync(join(dir, name), text, { mode: mode ?? 0o600 });
  }
  return dir;
}

const run = (...args: string[]) => spawnSync(SCRIPT, args, { encoding: "utf8" });
const print = (variable: string) => ["--", process.execPath, "-p", `process.env.${variable}`];

test("each file becomes the Spin variable of its name, without the newline at its end", () => {
  const dir = directory({ ledger_key: { text: `${SECRET}\n` } });
  const result = run(dir, "ledger_key", ...print("SPIN_VARIABLE_LEDGER_KEY"));
  expect(result).toMatchObject({ status: 0, stdout: `${SECRET}\n`, stderr: "" });
});

test("a link to a protected file is read", () => {
  const dir = directory({ target: { text: SECRET } });
  symlinkSync(join(dir, "target"), join(dir, "ledger_key"));
  const result = run(dir, "ledger_key", ...print("SPIN_VARIABLE_LEDGER_KEY"));
  expect(result).toMatchObject({ status: 0, stdout: `${SECRET}\n` });
});

test.each([
  ["missing", {}, "is missing"],
  ["empty", { bad: { text: "\n" } }, "is empty"],
  ["readable by everyone", { bad: { text: SECRET, mode: 0o644 } }, "is readable by everyone"],
])("a %s file stops the start and is named, without any value", (_, files, message) => {
  const dir = directory({ good: { text: SECRET }, ...files });
  const result = run(dir, "good", "bad", "--", "echo", "started");
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain(`${join(dir, "bad")} ${message}`);
  expect(result.stderr).not.toContain(SECRET);
});

test.each([
  [["good"]],
  [["good", "--"]],
  [["Not-A-Name", "--", "echo"]],
  [["../good", "--", "echo"]],
])("refuses wrong usage: %j", (args) => {
  const result = run(directory({ good: { text: SECRET } }), ...args);
  expect(result).toMatchObject({ status: 2, stdout: "" });
});
