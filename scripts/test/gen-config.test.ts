import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import {
  parseClassifierConfig,
  parseGatewayConfig,
  parseIssuerConfig,
  parseRouterConfig,
} from "../../packages/contracts/src/config.ts";
import { checkPatternTimes, splitConfig } from "../gen-config.ts";
import { signingKey } from "../gen-keys.ts";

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
  const missing = example.replace(/ {4}large:\n(?: {6}.*\n)+/, "");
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

// A source with two regions: tenant-a only in region-a, tenant-b only in region-b, tenant-ab in both.
type Source = {
  regions: Record<string, unknown>;
  router: { tenants: Record<string, Record<string, unknown>> };
  gateway: { tiers: Record<string, Record<string, unknown>> };
  classifier: { model: Record<string, unknown> };
  issuer: { clients: Record<string, Record<string, unknown>>; previous_public_keys?: unknown[] };
};
const LABEL_A = "t-00000000000a";
const LABEL_B = "t-00000000000b";
const LABEL_AB = "t-0000000000ab";

function twoRegions(change: (source: Source) => void = () => undefined): string {
  const source = parse(example) as Source;
  const bothRegions = ["region-a", "region-b"];
  const client = (tenant: string, region: string) => ({
    ...source.issuer.clients["example-client"],
    tenant,
    region,
  });
  source.regions = { "region-a": {}, "region-b": { wrong_region: "forward" } };
  source.router.tenants = {
    "tenant-a": { host_label: LABEL_A, regions: ["region-a"] },
    "tenant-b": {
      host_label: LABEL_B,
      regions: ["region-b"],
      detectors: [{ name: "secret_b", keywords: ["project borealis"], data_class: "restricted" }],
    },
    "tenant-ab": { host_label: LABEL_AB, regions: bothRegions },
  };
  for (const tier of Object.values(source.gateway.tiers)) tier.regions = bothRegions;
  source.classifier.model.regions = bothRegions;
  source.issuer.clients = {
    "client-a": client("tenant-a", "region-a"),
    "client-b": client("tenant-b", "region-b"),
    "client-ab-a": client("tenant-ab", "region-a"),
    "client-ab-b": client("tenant-ab", "region-b"),
  };
  change(source);
  return stringify(source);
}

// One row of a record in the source, which the test knows is there.
function row(record: Record<string, Record<string, unknown>>, key: string) {
  const found = record[key];
  if (found === undefined) throw new Error(`no ${key} in the test source`);
  return found;
}
const tenantB = (source: Source) => row(source.router.tenants, "tenant-b");
const largeTier = (source: Source) => row(source.gateway.tiers, "large");

const split = (source: string, region?: string) => splitConfig(source, undefined, region);

test("a build for one region holds no tenant, client or detector of another", () => {
  const { router, issuer } = split(twoRegions(), "region-a");
  expect(Object.keys(parseRouterConfig(router).tenants)).toEqual(["tenant-a", "tenant-ab"]);
  expect(Object.keys(parseIssuerConfig(issuer).clients)).toEqual(["client-a", "client-ab-a"]);
  for (const text of [router, issuer]) {
    expect(text).not.toMatch(/tenant-b|client-b|client-ab-b|borealis|region-b/);
    expect(text).not.toContain(LABEL_B);
  }
});

// The public half of an Ed25519 key, as a retired signing key is listed.
const retiredKey = (region: string) => ({
  region,
  ...signingKey(`retired-${region}`).publicJwk,
});

test("a region's issuer publishes no key that signed for another region (M9 plan D5)", () => {
  const source = twoRegions((s) => {
    s.issuer.previous_public_keys = [retiredKey("region-a"), retiredKey("region-b")];
  });
  const kids = (region?: string) =>
    parseIssuerConfig(split(source, region).issuer).previous_public_keys.map((key) => key.kid);
  expect(kids("region-b")).toEqual(["retired-region-b"]);
  expect(kids()).toEqual(["retired-region-a", "retired-region-b"]);
});

test("a retired signing key of an unknown region is refused", () => {
  const source = twoRegions((s) => {
    s.issuer.previous_public_keys = [retiredKey("region-x")];
  });
  expect(() => split(source)).toThrow("issuer.previous_public_keys[0].region");
});

test("without a region the build holds every tenant and client", () => {
  const { router, issuer } = split(twoRegions());
  expect(Object.keys(parseRouterConfig(router).tenants)).toHaveLength(3);
  expect(Object.keys(parseIssuerConfig(issuer).clients)).toHaveLength(4);
});

test.each<[string, (source: Source) => void, string]>([
  [
    "a label used twice",
    (s) => {
      tenantB(s).host_label = LABEL_A;
    },
    "router.tenants.tenant-b.host_label",
  ],
  [
    "a tenant without a label",
    (s) => {
      delete tenantB(s).host_label;
    },
    "router.tenants.tenant-b.host_label",
  ],
  [
    "a tenant without regions",
    (s) => {
      delete tenantB(s).regions;
    },
    "router.tenants.tenant-b.regions",
  ],
  [
    "a tenant in an unknown region",
    (s) => {
      tenantB(s).regions = ["region-b", "region-x"];
    },
    "router.tenants.tenant-b.regions",
  ],
  [
    "a client in a region its tenant does not have",
    (s) => {
      row(s.issuer.clients, "client-b").region = "region-a";
    },
    "issuer.clients.client-b.region",
  ],
  [
    "a client whose tenant has no settings, so no label",
    (s) => {
      delete s.router.tenants["tenant-b"];
    },
    "issuer.clients.client-b.tenant",
  ],
  [
    "a tier that declares no region",
    (s) => {
      delete largeTier(s).regions;
    },
    "gateway.tiers.large.regions",
  ],
  [
    "a tier without a provider in one region",
    (s) => {
      largeTier(s).regions = ["region-a"];
    },
    "gateway.tiers.large.regions",
  ],
  [
    "a model server that is not in one region",
    (s) => {
      s.classifier.model.regions = ["region-a"];
    },
    "classifier.model.regions",
  ],
])("%s is refused", (_name, change, path) => {
  expect(() => split(twoRegions(change))).toThrow(path);
});

test("a tier with a provider only in region-a builds for region-a and not for region-b", () => {
  const source = twoRegions((s) => {
    largeTier(s).regions = ["region-a"];
  });
  expect(() => split(source, "region-a")).not.toThrow();
  expect(() => split(source, "region-b")).toThrow("gateway.tiers.large.regions");
});

test("a build for a region the source does not name is refused", () => {
  expect(() => split(twoRegions(), "region-x")).toThrow("regions.region-x");
});

test("the source must have a regions section", () => {
  expect(() => split(example.replace(/^regions:\n( .*\n)+/m, ""))).toThrow("regions");
});
