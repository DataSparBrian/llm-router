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

describe("config validation edge cases", () => {
  test("built-in object names are not treated as tiers or data classes", () => {
    const tierName = example.replace("public: [small, large, frontier]", "public: [constructor]");
    expect(errorPath(() => parseRouterConfig(tierName))).toBe("router.data_classes.public[0]");
    const className = example.replace(
      "fallback_data_class: restricted",
      "fallback_data_class: constructor",
    );
    expect(errorPath(() => parseRouterConfig(className))).toBe("router.fallback_data_class");
  });

  test("the fallback class must be the most restrictive (ADR 0013)", () => {
    const permissive = example.replace(
      "fallback_data_class: restricted",
      "fallback_data_class: public",
    );
    expect(errorPath(() => parseRouterConfig(permissive))).toBe("router.fallback_data_class");
  });

  test("a tier listed twice in one data class is rejected", () => {
    const duplicate = example.replace("internal: [small, large]", "internal: [small, small]");
    expect(errorPath(() => parseRouterConfig(duplicate))).toBe("router.data_classes.internal[1]");
  });

  test("an empty tier list is rejected", () => {
    const empty = example.replace("tiers: { small: {}, large: {}, frontier: {} }", "tiers: {}");
    expect(() => parseRouterConfig(empty)).toThrow(ConfigError);
  });

  test("an empty document is a ConfigError, not a crash", () => {
    expect(errorPath(() => parseRouterConfig(""))).toBe("router");
  });

  test("gateway: unknown keys and bad base paths are rejected", () => {
    const unknown = example.replace("gateway:\n", "gateway:\n  colour: blue\n");
    expect(() => parseGatewayConfig(unknown)).toThrow(ConfigError);
    const badPath = example.replace(
      "base_path: /v1, model: small-model",
      "base_path: v1, model: small-model",
    );
    expect(errorPath(() => parseGatewayConfig(badPath))).toBe("gateway.tiers.small.base_path");
  });

  test("a broken sibling section does not affect the other parser", () => {
    expect(() =>
      parseRouterConfig(example.replace(/gateway:[\s\S]*tenants/, "gateway: 42\ntenants")),
    ).not.toThrow();
    expect(() =>
      parseGatewayConfig(example.replace(/router:[\s\S]*gateway:/, "router: 42\ngateway:")),
    ).not.toThrow();
  });
});
