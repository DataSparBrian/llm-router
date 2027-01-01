import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parse, stringify } from "yaml";
import {
  ConfigError,
  parseClassifierConfig,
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
      "base_path: /v1\n      model: small-model",
      "base_path: v1\n      model: small-model",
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
    expect(Object.keys(tenants)).toEqual(["example-tenant"]);
    expect(tenants["example-tenant"]?.requests_per_minute).toBe(1200);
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
    const tenant = example.replace("requests_per_minute: 1200 #", "tokens_per_minute: 0 #");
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
    const unknown = example.replace("requests_per_minute: 1200 #", "burst_seconds: 30 #");
    expect(errorPath(() => parseRouterConfig(unknown))).toBe("router.tenants.example-tenant");
    const badId = example.replace("    example-tenant:\n", "    bad tenant!:\n");
    expect(badId).not.toBe(example);
    expect(() => parseRouterConfig(badId)).toThrow(ConfigError);
  });

  test("quotas are required; tenants may be omitted", () => {
    const noQuotas = example.replace(/ {2}quotas:[\s\S]*?refuse_on_store_failure:.*\n/, "");
    expect(noQuotas).not.toBe(example);
    expect(errorPath(() => parseRouterConfig(noQuotas))).toBe("router.quotas");
    const noTenants = example.replace(/ {2}tenants:[\s\S]*?(?=^gateway:)/m, "");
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
      'previous_public_keys: [{ region: region-a, kty: OKP, crv: Ed25519, x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", kid: old, use: sig, alg: EdDSA, d: "AAAA" }]',
    );
    expect(errorPath(() => parseIssuerConfig(bad))).toBe("issuer.previous_public_keys[0]");
  });

  test("a previous public key without the region that signed with it is rejected", () => {
    const bad = example.replace(
      "previous_public_keys: []",
      'previous_public_keys: [{ kty: OKP, crv: Ed25519, x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", kid: old, use: sig, alg: EdDSA }]',
    );
    expect(errorPath(() => parseIssuerConfig(bad))).toBe("issuer.previous_public_keys[0].region");
  });
});

describe("tier prices (M4 plan D5)", () => {
  test("the example parses with prices, a free tier and the default overhead", () => {
    const tiers = parseRouterConfig(example).tiers;
    expect(tiers.economy).toEqual({
      price_in: 0,
      price_out: 0,
      reserve_overhead_tokens: 256,
      capability: 1,
    });
    expect(tiers.small?.price_in).toBeGreaterThan(0);
  });

  test("a tier with no prices is free", () => {
    const bare = example.replace(
      TIERS_BLOCK,
      "  tiers:\n    small: { capability: 2 }\n    large: { capability: 3 }\n" +
        "    frontier: { capability: 4 }\n    economy: { capability: 1 }\n",
    );
    expect(parseRouterConfig(bare).tiers.large).toEqual({
      price_in: 0,
      price_out: 0,
      reserve_overhead_tokens: 256,
      capability: 3,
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

describe("screening settings (M5, ADRs 0020 and 0021)", () => {
  const routerWith = (tenant: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const document = parse(example) as { router: Record<string, unknown> };
    document.router = {
      ...document.router,
      tenants: { "example-tenant": tenant },
      ...extra,
    };
    return stringify(document);
  };
  const detector = (fields: Record<string, unknown>) => ({ name: "d", ...fields });

  test("the example parses with defaults, detectors and the classifier off", () => {
    const config = parseRouterConfig(example);
    expect(config.max_scan_bytes).toBe(65_536);
    expect(config.scan_deadline_ms).toBe(50);
    expect(config.safety_categories).toEqual(["prompt_injection"]);
    expect(config.classifier).toEqual({ enabled: false, sample_rate: 0 });
    const tenant = config.tenants["example-tenant"];
    expect(tenant?.baseline_data_class).toBe("internal");
    expect(tenant?.safety_action).toBe("flag");
    expect(tenant?.detectors.map((d) => d.name)).toEqual([
      "codename",
      "employee_id",
      "card_number",
      "override_attempt",
    ]);
  });

  test("defaults apply when the settings are left out", () => {
    const document = parse(example) as { router: Record<string, unknown> };
    for (const key of ["max_scan_bytes", "scan_deadline_ms", "safety_categories", "classifier"]) {
      Reflect.deleteProperty(document.router, key);
    }
    document.router.tenants = { "example-tenant": {} };
    const config = parseRouterConfig(stringify(document));
    expect(config.max_scan_bytes).toBe(65_536);
    expect(config.max_wasm_mb).toBe(150);
    expect(config.safety_categories).toEqual([]);
    expect(config.classifier).toEqual({ enabled: false, sample_rate: 0 });
    expect(config.tenants["example-tenant"]).toEqual({
      safety_action: "flag",
      detectors: [],
      when_full: "refuse",
      unsupported_fields: "drop",
    });
  });

  test("an unknown class or category in a detector is refused with its path", () => {
    const badClass = routerWith({
      detectors: [detector({ keywords: ["x"], data_class: "secret" })],
    });
    expect(errorPath(() => parseRouterConfig(badClass))).toBe(
      "router.tenants.example-tenant.detectors[0].data_class",
    );
    const badCategory = routerWith({ detectors: [detector({ keywords: ["x"], safety: "spam" })] });
    expect(errorPath(() => parseRouterConfig(badCategory))).toBe(
      "router.tenants.example-tenant.detectors[0].safety",
    );
  });

  test("a duplicate detector name is refused", () => {
    const twice = routerWith({
      detectors: [
        detector({ keywords: ["x"], data_class: "restricted" }),
        detector({ keywords: ["y"], data_class: "restricted" }),
      ],
    });
    expect(errorPath(() => parseRouterConfig(twice))).toBe(
      "router.tenants.example-tenant.detectors[1].name",
    );
  });

  test("a detector with no effect or two is refused", () => {
    for (const fields of [
      { keywords: ["x"] },
      { keywords: ["x"], data_class: "restricted", safety: "prompt_injection" },
    ]) {
      const bad = routerWith({ detectors: [detector(fields)] });
      expect(errorPath(() => parseRouterConfig(bad))).toBe(
        "router.tenants.example-tenant.detectors[0]",
      );
    }
  });

  test("every forbidden pattern form is refused", () => {
    for (const pattern of ["(a+)+", ".*", "a{2,}", "(?=x)y", "(x)\\1", "^x", "\\p{L}"]) {
      const bad = routerWith({ detectors: [detector({ pattern, data_class: "restricted" })] });
      expect(
        errorPath(() => parseRouterConfig(bad)),
        pattern,
      ).toBe("router.tenants.example-tenant.detectors[0].pattern");
    }
  });

  test("more than 32 phrases under one first word, across detectors, is refused", () => {
    const phrases = (from: number) =>
      Array.from({ length: 16 }, (_, i) => `alpha ${String(from + i)}`);
    const ok = routerWith({
      detectors: [
        { name: "a", keywords: phrases(0), data_class: "restricted" },
        { name: "b", keywords: phrases(16), data_class: "restricted" },
      ],
    });
    expect(() => parseRouterConfig(ok)).not.toThrow();
    const over = routerWith({
      detectors: [
        { name: "a", keywords: phrases(0), data_class: "restricted" },
        { name: "b", keywords: [...phrases(16), "Alpha-99"], data_class: "restricted" },
      ],
    });
    expect(errorPath(() => parseRouterConfig(over))).toBe(
      "router.tenants.example-tenant.detectors[1].keywords",
    );
  });

  test("more than 64 detectors or 8 patterns is refused", () => {
    const many = Array.from({ length: 65 }, (_, i) => ({
      name: `d${String(i)}`,
      keywords: [`w${String(i)}`],
      data_class: "restricted",
    }));
    expect(() => parseRouterConfig(routerWith({ detectors: many }))).toThrow(ConfigError);
    const patterns = Array.from({ length: 9 }, (_, i) => ({
      name: `p${String(i)}`,
      pattern: `x${String(i)}`,
      data_class: "restricted",
    }));
    expect(errorPath(() => parseRouterConfig(routerWith({ detectors: patterns })))).toBe(
      "router.tenants.example-tenant.detectors",
    );
  });

  test("a fallback class that allows no tier is refused (ADR 0020)", () => {
    const empty = example.replace("restricted: [small, economy]", "restricted: []");
    expect(errorPath(() => parseRouterConfig(empty))).toBe("router.data_classes.restricted");
  });

  test("a baseline needs a known class, and a data-class detector unless it is the fallback (D2)", () => {
    const unknown = routerWith({ baseline_data_class: "secret" });
    expect(errorPath(() => parseRouterConfig(unknown))).toBe(
      "router.tenants.example-tenant.baseline_data_class",
    );
    const noDetectors = routerWith({ baseline_data_class: "public" });
    expect(errorPath(() => parseRouterConfig(noDetectors))).toBe(
      "router.tenants.example-tenant.baseline_data_class",
    );
    const safetyOnly = routerWith({
      baseline_data_class: "public",
      detectors: [detector({ keywords: ["x"], safety: "prompt_injection" })],
    });
    expect(() => parseRouterConfig(safetyOnly)).toThrow(ConfigError);
    const fallback = routerWith({ baseline_data_class: "restricted" });
    expect(() => parseRouterConfig(fallback)).not.toThrow();
    const withDetector = routerWith({
      baseline_data_class: "public",
      detectors: [detector({ keywords: ["x"], data_class: "restricted" })],
    });
    expect(() => parseRouterConfig(withDetector)).not.toThrow();
  });

  test("block needs a safety detector (D4); off and flag do not", () => {
    const block = routerWith({ safety_action: "block" });
    expect(errorPath(() => parseRouterConfig(block))).toBe(
      "router.tenants.example-tenant.safety_action",
    );
    const blockWithDetector = routerWith({
      safety_action: "block",
      detectors: [detector({ keywords: ["x"], safety: "prompt_injection" })],
    });
    expect(() => parseRouterConfig(blockWithDetector)).not.toThrow();
    for (const action of ["off", "flag"]) {
      expect(() => parseRouterConfig(routerWith({ safety_action: action }))).not.toThrow();
    }
    expect(() => parseRouterConfig(routerWith({ safety_action: "warn" }))).toThrow(ConfigError);
  });

  test("sample_rate must be 0 to 1; limits must be in range; categories unique", () => {
    for (const rate of [-0.1, 1.5]) {
      const bad = routerWith({}, { classifier: { enabled: true, sample_rate: rate } });
      expect(
        errorPath(() => parseRouterConfig(bad)),
        String(rate),
      ).toBe("router.classifier.sample_rate");
    }
    for (const rate of [0, 0.25, 1]) {
      const ok = routerWith({}, { classifier: { enabled: true, sample_rate: rate } });
      expect(parseRouterConfig(ok).classifier.sample_rate).toBe(rate);
    }
    expect(() => parseRouterConfig(routerWith({}, { classifier: { model: "x" } }))).toThrow(
      ConfigError,
    );
    expect(() => parseRouterConfig(routerWith({}, { max_scan_bytes: 0 }))).toThrow(ConfigError);
    expect(() => parseRouterConfig(routerWith({}, { scan_deadline_ms: 0 }))).toThrow(ConfigError);
    expect(parseRouterConfig(routerWith({}, { max_wasm_mb: 40 })).max_wasm_mb).toBe(40);
    for (const bad of [0, 1001, 1.5]) {
      expect(() => parseRouterConfig(routerWith({}, { max_wasm_mb: bad }))).toThrow(ConfigError);
    }
    const twice = routerWith({}, { safety_categories: ["a", "a"] });
    expect(errorPath(() => parseRouterConfig(twice))).toBe("router.safety_categories[1]");
  });
});

describe("classifier config", () => {
  test("the example parses with its two checks and the defaults", () => {
    const config = parseClassifierConfig(example);
    expect(config.model.timeout_ms).toBe(400);
    expect(config.model.max_text_bytes).toBe(8192);
    expect(config.model.checks.map((c) => c.name)).toEqual(["restricted_data", "injection"]);
  });

  test("a check needs exactly one flag, a threshold in (0, 1] and a unique name", () => {
    const check = { name: "c", question: "q?", threshold: 0.5 };
    const withChecks = (checks: unknown[]) => stringify({ classifier: { model: { checks } } });
    expect(() => parseClassifierConfig(withChecks([{ ...check, flags_class: "r" }]))).not.toThrow();
    for (const bad of [
      [check],
      [{ ...check, flags_class: "r", flags_category: "s" }],
      [{ ...check, flags_class: "r", threshold: 0 }],
      [{ ...check, flags_class: "r", threshold: 1.1 }],
      [{ ...check, flags_class: "r", model: "m" }],
      [
        { ...check, flags_class: "r" },
        { ...check, flags_category: "s" },
      ],
    ]) {
      expect(() => parseClassifierConfig(withChecks(bad)), JSON.stringify(bad)).toThrow(
        ConfigError,
      );
    }
  });
});

describe("record keys", () => {
  test("refuses a tenant named __proto__ rather than dropping its settings", () => {
    const text = example.replace("    example-tenant:\n", "    __proto__:\n");
    expect(text).toContain("__proto__:");
    expect(() => parseRouterConfig(text)).toThrow(ConfigError);
  });
});

describe("decide settings (M6 plan D3, D5, D8; ADRs 0023 and 0024)", () => {
  type Document = { router: Record<string, unknown> & { tiers: Record<string, object> } };
  const document = () => parse(example) as Document;
  const withTenant = (tenant: Record<string, unknown>) => {
    const doc = document();
    doc.router.tenants = { "example-tenant": tenant };
    return stringify(doc);
  };

  test("every tier has a capability rank: a positive integer, unique", () => {
    const tiers = parseRouterConfig(example).tiers;
    expect(Object.values(tiers).map((tier) => tier.capability)).toEqual([2, 3, 4, 1]);
    const missing = document();
    missing.router.tiers.large = { price_in: 1 };
    expect(errorPath(() => parseRouterConfig(stringify(missing)))).toBe(
      "router.tiers.large.capability",
    );
    for (const bad of [0, -1, 1.5]) {
      const doc = document();
      doc.router.tiers.large = { capability: bad };
      expect(
        errorPath(() => parseRouterConfig(stringify(doc))),
        String(bad),
      ).toBe("router.tiers.large.capability");
    }
    const twice = document();
    twice.router.tiers.large = { capability: 2 };
    expect(errorPath(() => parseRouterConfig(stringify(twice)))).toBe(
      "router.tiers.large.capability",
    );
  });

  test("at most 32 tiers", () => {
    const doc = document();
    for (let i = 0; i < 29; i += 1) doc.router.tiers[`extra_${String(i)}`] = { capability: 10 + i };
    expect(Object.keys(doc.router.tiers)).toHaveLength(33);
    expect(errorPath(() => parseRouterConfig(stringify(doc)))).toBe("router.tiers");
  });

  test("a tenant's prefer is cheapest, capable, or a list of configured tiers without repeats", () => {
    for (const prefer of ["cheapest", "capable", ["large", "small"]]) {
      const config = parseRouterConfig(withTenant({ prefer }));
      expect(config.tenants["example-tenant"]?.prefer).toEqual(prefer);
    }
    expect(errorPath(() => parseRouterConfig(withTenant({ prefer: "fastest" })))).toBe(
      "router.tenants.example-tenant.prefer",
    );
    expect(errorPath(() => parseRouterConfig(withTenant({ prefer: ["large", "medium"] })))).toBe(
      "router.tenants.example-tenant.prefer[1]",
    );
    expect(errorPath(() => parseRouterConfig(withTenant({ prefer: ["large", "large"] })))).toBe(
      "router.tenants.example-tenant.prefer[1]",
    );
    expect(() => parseRouterConfig(withTenant({ prefer: [] }))).toThrow(ConfigError);
  });

  test("min_tier names a tier the fallback class can still meet", () => {
    expect(
      parseRouterConfig(withTenant({ min_tier: "small" })).tenants["example-tenant"],
    ).toMatchObject({ min_tier: "small" });
    expect(errorPath(() => parseRouterConfig(withTenant({ min_tier: "medium" })))).toBe(
      "router.tenants.example-tenant.min_tier",
    );
    // The fallback class (restricted: small, economy) has nothing at or above large.
    expect(errorPath(() => parseRouterConfig(withTenant({ min_tier: "large" })))).toBe(
      "router.tenants.example-tenant.min_tier",
    );
  });

  test("when_full is refuse or cheaper, default refuse", () => {
    expect(parseRouterConfig(withTenant({})).tenants["example-tenant"]?.when_full).toBe("refuse");
    expect(
      parseRouterConfig(withTenant({ when_full: "cheaper" })).tenants["example-tenant"]?.when_full,
    ).toBe("cheaper");
    expect(errorPath(() => parseRouterConfig(withTenant({ when_full: "anywhere" })))).toBe(
      "router.tenants.example-tenant.when_full",
    );
  });
});

describe("provider adapters (M7, ADR 0027)", () => {
  const small = "model: small-model\n";
  const withSmall = (extra: string) => example.replace(small, `${small}${extra}\n`);

  test("adapter defaults to openai; anthropic is accepted, others are refused", () => {
    expect(parseGatewayConfig(example).tiers.small?.adapter).toBe("openai");
    const claude = withSmall("      adapter: anthropic\n      effort: low");
    expect(parseGatewayConfig(claude).tiers.small).toMatchObject({
      adapter: "anthropic",
      effort: "low",
    });
    const other = withSmall("      adapter: gemini");
    expect(errorPath(() => parseGatewayConfig(other))).toBe("gateway.tiers.small.adapter");
  });

  test("effort is only for the anthropic adapter", () => {
    const wrong = withSmall("      effort: low");
    expect(errorPath(() => parseGatewayConfig(wrong))).toBe("gateway.tiers.small.effort");
  });

  test("a tenant may refuse unsupported fields; by default they are dropped", () => {
    const setting = "unsupported_fields: drop";
    const rule = (yaml: string) =>
      parseRouterConfig(yaml).tenants["example-tenant"]?.unsupported_fields;
    expect(rule(example.replace(setting, ""))).toBe("drop");
    expect(rule(example.replace(setting, "unsupported_fields: refuse"))).toBe("refuse");
    const wrong = example.replace(setting, "unsupported_fields: ignore");
    expect(errorPath(() => parseRouterConfig(wrong))).toBe(
      "router.tenants.example-tenant.unsupported_fields",
    );
  });
});
