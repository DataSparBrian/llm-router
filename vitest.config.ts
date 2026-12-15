import { defineConfig } from "vitest/config";

// Unit tests only. Spin smoke tests and end-to-end tests have their own configs.
export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "scripts/test/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "tests/spin-smoke/**", "tests/integration/**"],
  },
});
