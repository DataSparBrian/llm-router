import { expect, test } from "vitest";
import { warmValidators } from "../src/index.ts";

// The apps call warmValidators at build time; if a schema changes and its sample no longer
// parses, this fails before the build does.
test("every warm-up sample parses with its schema", () => {
  expect(() => {
    warmValidators();
  }).not.toThrow();
});
