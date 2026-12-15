import { defineConfig } from "vitest/config";

// Spin smoke tests: need `spin` on PATH, generated config and built apps. One file at a time,
// because each file starts its own Spin processes.
export default defineConfig({
  test: {
    include: ["tests/spin-smoke/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
