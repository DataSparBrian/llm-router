import { expect, test } from "vitest";
import { ConfigError, parseRegionsConfig, parseRouterConfig } from "../src/config.ts";
import { HOST_LABEL, REGION_NAME } from "../src/regions.ts";
import { readFileSync } from "node:fs";

const example = readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8");

test("a region name is one lower-case DNS label", () => {
  for (const name of ["a", "region-a", "eu1", "a".repeat(63)]) {
    expect(REGION_NAME.test(name), name).toBe(true);
  }
  for (const name of ["", "Region-a", "-a", "a-", "a.b", "a_b", "a\n", "a".repeat(64)]) {
    expect(REGION_NAME.test(name), name).toBe(false);
  }
});

test("a host label has the random form and nothing else", () => {
  expect(HOST_LABEL.test("t-0123456789ab")).toBe(true);
  for (const label of ["auth", "acme", "t-acme", "t-0123456789AB", "t-0123456789ab.x", ""]) {
    expect(HOST_LABEL.test(label), label).toBe(false);
  }
});

test("a region closes connections for other regions unless it is set to forward", () => {
  expect(parseRegionsConfig("regions: { a: {}, b: { wrong_region: forward } }")).toEqual({
    a: { wrong_region: "close" },
    b: { wrong_region: "forward" },
  });
  for (const bad of ["{}", "{ A: {} }", "{ a: { wrong_region: open } }"]) {
    expect(() => parseRegionsConfig(`regions: ${bad}`), bad).toThrow(ConfigError);
  }
});

test("a tenant's label and regions are checked", () => {
  const label = example.replace("host_label: t-000000000000", "host_label: example-tenant");
  expect(() => parseRouterConfig(label)).toThrow("router.tenants.example-tenant.host_label");
  const twice = example.replace("regions: [region-a] # the", "regions: [region-a, region-a] # the");
  expect(() => parseRouterConfig(twice)).toThrow("router.tenants.example-tenant.regions");
});
