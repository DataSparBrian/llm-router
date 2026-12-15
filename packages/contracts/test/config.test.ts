import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ConfigError, parseGatewayConfig, parseRouterConfig } from "../src/config.ts";

const example = readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8");

function errorPath(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return error.path;
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("config parsing", () => {
  test("config/example.yaml parses with both parsers", () => {
    expect(parseRouterConfig(example).tiers).toHaveProperty("small");
    expect(parseGatewayConfig(example).tiers.frontier?.api_key_variable).toBe("tier_frontier_key");
  });

  test("the example falls back to the most restricted data class (ADR 0007)", () => {
    expect(parseRouterConfig(example).fallback_data_class).toBe("restricted");
  });

  test("a data class naming an undefined tier reports its path", () => {
    const bad = example.replace("internal: [small, large]", "internal: [small, medium]");
    expect(errorPath(() => parseRouterConfig(bad))).toBe("router.data_classes.internal[1]");
  });

  test("a fallback data class that does not exist is rejected", () => {
    const bad = example.replace("fallback_data_class: restricted", "fallback_data_class: secret");
    expect(errorPath(() => parseRouterConfig(bad))).toBe("router.fallback_data_class");
  });

  test("an unknown key under router is rejected", () => {
    const bad = example.replace("router:\n", "router:\n  colour: blue\n");
    expect(() => parseRouterConfig(bad)).toThrow(ConfigError);
  });

  test("a missing section is reported", () => {
    expect(errorPath(() => parseGatewayConfig("router: {}\n"))).toBe("gateway");
  });

  test("text that is not YAML is a ConfigError", () => {
    expect(() => parseRouterConfig("router: [unclosed")).toThrow(ConfigError);
  });
});
