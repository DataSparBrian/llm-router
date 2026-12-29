import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import {
  parseClassifierConfig,
  parseGatewayConfig,
  parseRouterConfig,
} from "../../packages/contracts/src/config.ts";
import { checkPatternTimes, splitConfig } from "../gen-config.ts";

const example = readFileSync(new URL("../../config/example.yaml", import.meta.url), "utf8");

test("each generated file contains only its own section and parses", () => {
  const { router, gateway } = splitConfig(example);
  expect(Object.keys(parse(router) as object)).toEqual(["router"]);
  expect(Object.keys(parse(gateway) as object)).toEqual(["gateway"]);
  expect(parseRouterConfig(router).fallback_data_class).toBe("restricted");
  expect(Object.keys(parseGatewayConfig(gateway).tiers)).toEqual([
    "small",
    "large",
    "frontier",
    "economy",
  ]);
});

test("an invalid source is refused instead of written", () => {
  expect(() =>
    splitConfig(example.replace("restricted: [small, economy]", "restricted: [tiny]")),
  ).toThrow("router.data_classes.restricted[0]");
});

test("every router tier must exist in the gateway section", () => {
  const missing = example.replace(/ {4}large: \{ origin_variable: tier_large_origin.*\n/, "");
  expect(missing).not.toBe(example);
  expect(() => splitConfig(missing)).toThrow("gateway.tiers.large");
});

test("an empty source is a ConfigError, not a crash", () => {
  expect(() => splitConfig("")).toThrow("router");
});

test("the issuer section is written to its own file", () => {
  const { issuer } = splitConfig(example);
  expect(Object.keys(parse(issuer) as object)).toEqual(["issuer"]);
});

test("the router must expect the issuer id and audience the issuer uses", () => {
  const wrongIssuer = example.replace(
    "auth: { issuer_id: example-issuer",
    "auth: { issuer_id: other",
  );
  expect(wrongIssuer).not.toBe(example);
  expect(() => splitConfig(wrongIssuer)).toThrow("router.auth.issuer_id");
  const wrongAudience = example.replace("audience: llm-router }", "audience: other }");
  expect(wrongAudience).not.toBe(example);
  expect(() => splitConfig(wrongAudience)).toThrow("router.auth.audience");
});

test("a router tenant limit must name a tenant some issuer client belongs to", () => {
  const typo = example.replace("    example-tenant:\n", "    exmaple-tenant:\n");
  expect(typo).not.toBe(example);
  expect(() => splitConfig(typo)).toThrow("router.tenants.exmaple-tenant");
});

// The example with its router and classifier sections changed.
function edit(
  change: (document: { router: Record<string, unknown>; classifier?: unknown }) => void,
) {
  const document = parse(example) as { router: Record<string, unknown>; classifier?: unknown };
  change(document);
  return stringify(document);
}

const tenantWithPattern = (pattern: string) => ({
  "example-tenant": {
    detectors: [{ name: "p", pattern, data_class: "restricted" }],
  },
});

test("the classifier section is written to its own file and parses", () => {
  const { classifier } = splitConfig(example);
  expect(Object.keys(parse(classifier ?? "") as object)).toEqual(["classifier"]);
  expect(parseClassifierConfig(classifier ?? "").model.checks).toHaveLength(2);
});

test("without a classifier section nothing is written for it, unless the model check is on", () => {
  const without = edit((d) => {
    delete d.classifier;
  });
  expect(splitConfig(without).classifier).toBeUndefined();
  const enabled = edit((d) => {
    delete d.classifier;
    d.router.classifier = { enabled: true, sample_rate: 0.1 };
  });
  expect(() => splitConfig(enabled)).toThrow("classifier: section is missing");
});

test("a model check must raise a class or category the router knows", () => {
  const unknownClass = example.replace("flags_class: restricted", "flags_class: secret");
  expect(() => splitConfig(unknownClass)).toThrow("classifier.model.checks[0].flags_class");
  const unknownCategory = example.replace(
    "flags_category: prompt_injection",
    "flags_category: spam",
  );
  expect(() => splitConfig(unknownCategory)).toThrow("classifier.model.checks[1].flags_category");
});

test("the model check on needs at least one check", () => {
  const none = edit((d) => {
    d.router.classifier = { enabled: true, sample_rate: 1 };
    d.classifier = { model: { checks: [] } };
  });
  expect(() => splitConfig(none)).toThrow("classifier.model.checks");
});

test("a pattern that is slow on the adversarial texts is refused (D8)", () => {
  // Allowed by the static rule, but it reads 64 characters at every position: about 12 ms on a
  // 64 KiB text on the development machine, six times the limit.
  const slow = edit((d) => {
    d.router.tenants = tenantWithPattern("[a-z0-9 ]{64}!");
  });
  expect(() => splitConfig(slow)).toThrow("router.tenants.example-tenant.detectors[0].pattern");
});

test("the example's patterns are well inside the time limit", () => {
  expect(() => {
    checkPatternTimes(parseRouterConfig(example), 0.5);
  }).not.toThrow();
});

test("detector settings must name a tenant that has an issuer client", () => {
  const typo = edit((d) => {
    d.router.tenants = { "other-tenant": { detectors: [] } };
  });
  expect(() => splitConfig(typo)).toThrow("router.tenants.other-tenant");
});

test("patterns with two quantifiers over the same character are refused (M5 review)", () => {
  for (const pattern of [
    "z{0,64}z{0,64}!",
    "\\s{0,64}\\s{0,64}!",
    "#{0,64}#{0,64}!",
    `${"z?".repeat(13)}!`,
  ]) {
    const slow = edit((d) => {
      d.router.tenants = tenantWithPattern(pattern);
    });
    expect(() => splitConfig(slow), pattern).toThrow(
      "router.tenants.example-tenant.detectors[0].pattern",
    );
  }
}, 30_000);

test("a tier's origin and key variables must be declared in the gateway's manifest (M7 plan D10)", () => {
  const origin = example.replace("tier_large_origin", "tier_huge_origin");
  expect(() => splitConfig(origin)).toThrow(
    /gateway\.tiers\.large\.origin_variable: .*tier_huge_origin/,
  );
  const key = example.replace("tier_frontier_key", "tier_other_key");
  expect(() => splitConfig(key)).toThrow(
    /gateway\.tiers\.frontier\.api_key_variable: .*tier_other_key/,
  );
});

test("an origin the manifest declares but does not allow calls to is refused", () => {
  const manifest = readFileSync(new URL("../../apps/gateway/spin.toml", import.meta.url), "utf8");
  const blocked = manifest.replace('  "{{ tier_large_origin }}",\n', "");
  expect(blocked).not.toBe(manifest);
  expect(() => splitConfig(example, blocked)).toThrow(
    /gateway\.tiers\.large\.origin_variable: .*allowed_outbound_hosts/,
  );
});
