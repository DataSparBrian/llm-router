import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { REFRESH_GAP_MS } from "../../apps/router/src/keys.js";

const ROOT = resolve(import.meta.dirname, "../..");
const MIN_LEFT_MS = 15_000;

// Routers refresh usable keys at most once per REFRESH_GAP_MS. If the keys expire at that same age,
// a request can find them usable and the burst right after it finds them expired: one request
// fetches them, the others get 503 AUTH_UNAVAILABLE.
it("the test stack's signing keys stay usable well after a refresh is allowed", () => {
  const script = '. scripts/stack-env.sh && echo "$KEY_CACHE_STALE_S"';
  const env = { PATH: process.env.PATH };
  const staleS = execFileSync("bash", ["-c", script], { cwd: ROOT, env, encoding: "utf8" });
  expect(Number(staleS) * 1000).toBeGreaterThanOrEqual(REFRESH_GAP_MS + MIN_LEFT_MS);
});
