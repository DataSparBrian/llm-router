import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { parseGatewayConfig, parseRouterConfig } from "../../packages/contracts/src/config.ts";
import { splitConfig } from "../gen-config.ts";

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
  const typo = example.replace(
    "example-tenant: { requests_per_minute",
    "exmaple-tenant: { requests_per_minute",
  );
  expect(typo).not.toBe(example);
  expect(() => splitConfig(typo)).toThrow("router.tenants.exmaple-tenant");
});
