import { defineConfig } from "vitest/config";

// Tests against the local ledger databases. Not part of `npm test`: they need Docker and
// `docker compose -f deploy/local/compose.yaml up -d postgres` (after `npm run gen:dev`).
export default defineConfig({
  test: {
    include: ["tests/postgres/**/*.test.ts", "apps/ledger/test/sql/**/*.test.ts"],
    globalSetup: ["tests/postgres/setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000, // each statement batch is a docker exec, about 100 ms
  },
});
