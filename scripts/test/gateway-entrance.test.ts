import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// ADR 0030: no answer leaves the gateway app unchecked, because the check is its only entrance.
const manifest = readFileSync(new URL("../../apps/gateway/spin.toml", import.meta.url), "utf8");
const lines = manifest.split("\n").filter((line) => !line.startsWith("#"));
const sections = `\n${lines.join("\n")}`.split(/\n(?=\[)/u);

describe("apps/gateway/spin.toml", () => {
  it("has one public route, the output check's", () => {
    const triggers = sections.filter((section) => section.startsWith("[[trigger"));
    expect(triggers.map((section) => section.trim().split("\n"))).toEqual([
      ["[[trigger.http]]", 'route = "/..."', 'component = "output-check"'],
      ["[[trigger.http]]", "route = { private = true }", 'component = "gateway"'],
    ]);
  });

  it("gives the output check no variables, keys or stores, and one host to call", () => {
    const own = sections.filter((section) => section.startsWith("[component.output-check"));
    expect(own.map((section) => section.trim().split("\n"))).toEqual([
      [
        "[component.output-check]",
        'source = "dist/output-check.wasm"',
        'allowed_outbound_hosts = ["http://gateway.spin.internal"]',
      ],
    ]);
  });
});
