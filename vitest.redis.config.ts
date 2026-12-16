import { defineConfig } from "vitest/config";

// Tests against the local quota store. Not part of `npm test`: they need Docker and
// `docker compose -f deploy/local/compose.yaml up -d redis proxy` (after `npm run gen:dev`).
export default defineConfig({
  test: {
    include: ["tests/redis/**/*.test.ts", "packages/*/test/redis/**/*.test.ts"],
    globalSetup: ["tests/redis/setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000, // each command is a docker exec, about 80 ms
  },
});
