// ADR 0032: a secret is in its file and in the memory of the service that reads it, never in a list
// every user of the machine can see or in the files the stack keeps to restart a service.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ROOT } from "./stack.ts";

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile());
}

it("no service's secret is in a process's arguments, a restart file or a log", () => {
  const secrets = filesIn(join(ROOT, ".stack/secrets")).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    // A list of accepted keys is kid:key,kid:key; the kids are not secret.
    return file.endsWith("_keys")
      ? text.split(",").map((entry) => entry.split(":")[1] ?? "")
      : [text];
  });
  expect(secrets.length).toBeGreaterThan(20);
  expect(Math.min(...secrets.map((secret) => secret.length))).toBeGreaterThan(30);

  const places = {
    "process arguments": execFileSync("ps", ["-eww", "-o", "args"], { encoding: "utf8" }),
  };
  for (const file of [join(ROOT, ".stack/run"), join(ROOT, ".stack/logs")].flatMap(filesIn)) {
    Object.assign(places, { [file]: readFileSync(file, "utf8") });
  }
  expect(places["process arguments"]).toContain("--from apps/router");
  for (const [place, text] of Object.entries(places)) {
    // Not toContain: its failure message would print the secret.
    expect(
      secrets.some((secret) => text.includes(secret)),
      place,
    ).toBe(false);
  }
});
