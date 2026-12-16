import { defineConfig } from "vitest/config";

// Unit tests only. Spin smoke, end-to-end and quota store (Redis) tests have their own configs.
export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "scripts/test/**/*.test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "tests/spin-smoke/**",
      "tests/integration/**",
      "tests/redis/**",
      "packages/*/test/redis/**",
    ],
  },
});
