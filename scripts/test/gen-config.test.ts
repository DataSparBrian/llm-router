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
  expect(Object.keys(parseGatewayConfig(gateway).tiers)).toEqual(["small", "large", "frontier"]);
});

test("an invalid source is refused instead of written", () => {
  expect(() => splitConfig(example.replace("restricted: [small]", "restricted: [tiny]"))).toThrow(
    "router.data_classes.restricted[0]",
  );
});
