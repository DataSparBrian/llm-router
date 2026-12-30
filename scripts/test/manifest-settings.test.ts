import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The router, gateway and ledger read all their settings from one component variable
// (packages/spin-support/src/settings.ts). An application variable left out of it would silently
// keep its fallback, so the two lists must match.
const APPS = ["router", "gateway", "ledger"];

function section(manifest: string, header: string): string {
  const start = manifest.indexOf(`\n[${header}]\n`);
  if (start < 0) throw new Error(`no [${header}]`);
  const body = manifest.slice(start + header.length + 4);
  return body.slice(0, body.search(/^\[/mu));
}

describe.each(APPS)("apps/%s/spin.toml", (app) => {
  const manifest = readFileSync(new URL(`../../apps/${app}/spin.toml`, import.meta.url), "utf8");
  const declared = [...section(manifest, "variables").matchAll(/^([a-z0-9_]+) = \{/gmu)].map(
    (match) => match[1],
  );
  const component = section(manifest, `component.${app}.variables`);

  it("passes every application variable in the one settings variable", () => {
    const records = declared.map((name) => `${String(name)}={{ ${String(name)} }}`);
    expect(component.trim()).toBe(`settings = """\\\n${records.join("\\u001f\\\n")}"""`);
  });
});
