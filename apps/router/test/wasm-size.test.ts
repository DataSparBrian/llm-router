// The router build's size check (M6 plan Task 0c): detector tables are compiled into the Wasm
// file, so the build refuses a file past the config's max_wasm_mb.
import { describe, expect, test } from "vitest";
import { wasmSizeProblem } from "../src/wasm-size.ts";

const MB = 1024 * 1024;

describe("wasmSizeProblem", () => {
  test("a file at or under the limit passes", () => {
    expect(wasmSizeProblem(150 * MB, 150)).toBeUndefined();
    expect(wasmSizeProblem(23 * MB, 150)).toBeUndefined();
  });

  test("a file over the limit is refused, naming both sizes and what to do", () => {
    const problem = wasmSizeProblem(150 * MB + 1, 150);
    expect(problem).toContain("150.0 MB");
    expect(problem).toContain("max_wasm_mb 150");
    expect(problem).toContain("detectors");
  });
});
