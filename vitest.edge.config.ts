import { defineConfig } from "vitest/config";

// Tests of the edge (ADR 0031) against two real Envoys. Not part of `npm test`: they need Docker and
// openssl, and nothing else of the stack.
export default defineConfig({
  test: {
    include: ["tests/edge/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
