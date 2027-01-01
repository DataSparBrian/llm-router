import { defineConfig } from "vitest/config";

// Unit tests only. Spin smoke, end-to-end, quota store (Redis) and ledger database (PostgreSQL)
// tests have their own configs.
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
      "tests/edge/**",
      "packages/*/test/redis/**",
      "tests/postgres/**",
      "apps/ledger/test/sql/**",
    ],
  },
});
