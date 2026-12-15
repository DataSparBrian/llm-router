import { expect, test } from "vitest";
import { CONTRACTS_VERSION } from "../src/index.ts";

test("contracts package exposes its version", () => {
  expect(CONTRACTS_VERSION).toBe("0.1.0");
});
