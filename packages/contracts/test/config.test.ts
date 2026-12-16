import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  ConfigError,
  parseGatewayConfig,
  parseIssuerConfig,
  parseRouterConfig,
} from "../src/config.ts";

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

describe("issuer config", () => {
  test("the example parses", () => {
    const issuer = parseIssuerConfig(example);
    expect(issuer.default_lifetime_s).toBe(900);
    expect(issuer.previous_public_keys).toEqual([]);
  });

  test("a client with a scope the issuer does not define is rejected", () => {
    const bad = example.replace(
      "scopes: [chat],\n        region",
      "scopes: [chat, admin],\n        region",
    );
    expect(bad).not.toBe(example);
    expect(errorPath(() => parseIssuerConfig(bad))).toBe("issuer.clients.example-client.scopes[1]");
  });

  test("a secret hash that is not 64 hex characters is rejected", () => {
    const bad = example.replace(/"0{64}"/, '"plaintext-secret"');
    expect(bad).not.toBe(example);
    expect(errorPath(() => parseIssuerConfig(bad))).toBe(
      "issuer.clients.example-client.secret_sha256",
    );
  });

  test("lifetimes over 3600 s, or a default above the maximum, are rejected", () => {
    const tooLong = example.replace("max_lifetime_s: 3600", "max_lifetime_s: 7200");
    expect(errorPath(() => parseIssuerConfig(tooLong))).toBe("issuer.max_lifetime_s");
    const inverted = example.replace("max_lifetime_s: 3600", "max_lifetime_s: 600");
    expect(errorPath(() => parseIssuerConfig(inverted))).toBe("issuer.default_lifetime_s");
  });

  test("a duplicate client id is rejected", () => {
    const dup = example.replace(
      "    example-client:\n",
      '    example-client: { secret_sha256: "1111111111111111111111111111111111111111111111111111111111111111", tenant: t, scopes: [chat], region: r }\n    example-client:\n',
    );
    expect(dup).not.toBe(example);
    expect(() => parseIssuerConfig(dup)).toThrow(ConfigError);
  });

  test("a previous public key with private members is rejected", () => {
    const bad = example.replace(
      "previous_public_keys: []",
      'previous_public_keys: [{ kty: OKP, crv: Ed25519, x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", kid: old, use: sig, alg: EdDSA, d: "AAAA" }]',
    );
    expect(errorPath(() => parseIssuerConfig(bad))).toBe("issuer.previous_public_keys[0]");
  });
});
