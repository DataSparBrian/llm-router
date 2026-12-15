import { defineConfig } from "vitest/config";

// End-to-end tests: need the running stack (scripts/stack-up.sh, scripts/wait-ready.sh).
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
