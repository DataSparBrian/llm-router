import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  ConfigError,
  largestInputTokens,
  parseGatewayConfig,
  parseIssuerConfig,
  parseRouterConfig,
} from "../src/config.ts";
import { worstCaseMicro } from "../src/ledger.ts";

const example = readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8");
// The router's tiers block: the line "  tiers:" and the tier lines under it.
const TIERS_BLOCK = /^ {2}tiers:\n(?: {4}.*\n)+/m;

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
    const bad = example.replace(
      "internal: [small, large, economy]",
      "internal: [small, medium, economy]",
    );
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
    const tierName = example.replace(
      "public: [small, large, frontier, economy]",
      "public: [constructor]",
    );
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
    const duplicate = example.replace(
      "internal: [small, large, economy]",
      "internal: [small, small, economy]",
    );
    expect(errorPath(() => parseRouterConfig(duplicate))).toBe("router.data_classes.internal[1]");
  });

  test("an empty tier list is rejected", () => {
    const empty = example.replace(TIERS_BLOCK, "  tiers: {}\n");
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
      parseRouterConfig(example.replace(/gateway:[\s\S]*issuer:/, "gateway: 42\nissuer:")),
    ).not.toThrow();
    expect(() =>
      parseGatewayConfig(example.replace(/router:[\s\S]*gateway:/, "router: 42\ngateway:")),
    ).not.toThrow();
  });
});

describe("router quotas", () => {
  test("the example sets the D3 defaults and one tenant override", () => {
    const { quotas, tenants } = parseRouterConfig(example);
    expect(quotas).toEqual({
      default: {
        requests_per_minute: 600,
        tokens_per_minute: 1_000_000,
        max_in_flight_share: 0.25,
      },
      default_output_tokens: 1024,
      refuse_on_store_failure: ["flex", "batch"],
    });
    expect(tenants).toEqual({ "example-tenant": { requests_per_minute: 1200 } });
  });

  test("lanes refused on store failure default to Flex and Batch, and must be real lanes", () => {
    const omitted = example.replace(/ *refuse_on_store_failure:.*\n/, "");
    expect(omitted).not.toBe(example);
    expect(parseRouterConfig(omitted).quotas.refuse_on_store_failure).toEqual(["flex", "batch"]);
    const none = example.replace(/refuse_on_store_failure: \[.*\]/, "refuse_on_store_failure: []");
    expect(parseRouterConfig(none).quotas.refuse_on_store_failure).toEqual([]);
    const bad = example.replace(
      /refuse_on_store_failure: \[.*\]/,
      "refuse_on_store_failure: [gold]",
    );
    expect(() => parseRouterConfig(bad)).toThrow(ConfigError);
  });

  test("zero, negative and fractional limits are rejected", () => {
    for (const value of ["0", "-5", "1.5"]) {
      const bad = example.replace("requests_per_minute: 600", `requests_per_minute: ${value}`);
      expect(bad).not.toBe(example);
      expect(
        errorPath(() => parseRouterConfig(bad)),
        value,
      ).toBe("router.quotas.default.requests_per_minute");
    }
    const tenant = example.replace("{ requests_per_minute: 1200 }", "{ tokens_per_minute: 0 }");
    expect(errorPath(() => parseRouterConfig(tenant))).toBe(
      "router.tenants.example-tenant.tokens_per_minute",
    );
    const output = example.replace("default_output_tokens: 1024", "default_output_tokens: 0");
    expect(errorPath(() => parseRouterConfig(output))).toBe("router.quotas.default_output_tokens");
  });

  test("a concurrency share outside (0, 1] is rejected", () => {
    for (const value of ["0", "1.5", "-0.25"]) {
      const bad = example.replace("max_in_flight_share: 0.25", `max_in_flight_share: ${value}`);
      expect(
        errorPath(() => parseRouterConfig(bad)),
        value,
      ).toBe("router.quotas.default.max_in_flight_share");
    }
    const whole = example.replace("max_in_flight_share: 0.25", "max_in_flight_share: 1");
    expect(parseRouterConfig(whole).quotas.default.max_in_flight_share).toBe(1);
  });

  test("unknown tenant fields and bad tenant ids are rejected", () => {
    const unknown = example.replace("{ requests_per_minute: 1200 }", "{ burst_seconds: 30 }");
    expect(errorPath(() => parseRouterConfig(unknown))).toBe("router.tenants.example-tenant");
    const badId = example.replace(
      "example-tenant: { requests_per_minute",
      "bad tenant!: { requests_per_minute",
    );
    expect(badId).not.toBe(example);
    expect(() => parseRouterConfig(badId)).toThrow(ConfigError);
  });

  test("quotas are required; tenants may be omitted", () => {
    const noQuotas = example.replace(/ {2}quotas:[\s\S]*?refuse_on_store_failure:.*\n/, "");
    expect(noQuotas).not.toBe(example);
    expect(errorPath(() => parseRouterConfig(noQuotas))).toBe("router.quotas");
    const noTenants = example.replace(/ {2}tenants:.*\n.*\n/, "");
    expect(noTenants).not.toBe(example);
    expect(parseRouterConfig(noTenants).tenants).toEqual({});
  });
});

describe("issuer config", () => {
  test("the example defines the four lane scopes, and clients may hold them", () => {
    expect(parseIssuerConfig(example).scopes).toEqual([
      "chat",
      "lane:reserved",
      "lane:priority",
      "lane:flex",
      "lane:batch",
    ]);
    const priority = example.replace(
      "scopes: [chat],\n        region",
      "scopes: [chat, lane:priority],\n        region",
    );
    expect(parseIssuerConfig(priority).clients["example-client"]?.scopes).toEqual([
      "chat",
      "lane:priority",
    ]);
    const unknownLane = example.replace(
      "scopes: [chat],\n        region",
      "scopes: [chat, lane:turbo],\n        region",
    );
    expect(errorPath(() => parseIssuerConfig(unknownLane))).toBe(
      "issuer.clients.example-client.scopes[1]",
    );
  });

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

describe("tier prices (M4 plan D5)", () => {
  test("the example parses with prices, a free tier and the default overhead", () => {
    const tiers = parseRouterConfig(example).tiers;
    expect(tiers.economy).toEqual({ price_in: 0, price_out: 0, reserve_overhead_tokens: 256 });
    expect(tiers.small?.price_in).toBeGreaterThan(0);
  });

  test("a tier with no prices is free", () => {
    const bare = example.replace(
      TIERS_BLOCK,
      "  tiers: { small: {}, large: {}, frontier: {}, economy: {} }\n",
    );
    expect(parseRouterConfig(bare).tiers.large).toEqual({
      price_in: 0,
      price_out: 0,
      reserve_overhead_tokens: 256,
    });
  });

  test("negative, fractional and above-10^9 prices are refused, with their path", () => {
    for (const value of ["-1", "1.5", "1000000001"]) {
      const bad = example.replace(/(small: \{ price_in: )[0-9]+/, `$1${value}`);
      expect(
        errorPath(() => parseRouterConfig(bad)),
        value,
      ).toBe("router.tiers.small.price_in");
    }
  });

  test("the worst case at the largest request is checked to be a safe integer", () => {
    expect(largestInputTokens(256)).toBe(1_048_576 + 256 * 8 + 256);
    expect(
      worstCaseMicro(
        { price_in: 1_000_000_000, price_out: 1_000_000_000 },
        largestInputTokens(1_000_000),
        1_000_000,
      ),
    ).toBeDefined();
  });
});
