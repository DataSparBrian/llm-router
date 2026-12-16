// Global setup: wait until the proxy reports ready and Redis answers through it, so a test never
// races the containers' start (docs/results/m3-spike.md: Docker publishes ports before Envoy
// listens).
import { PROXY_ADMIN, viaProxy } from "./redis.ts";

const DEADLINE_MS = 30_000;

async function proxyReady(): Promise<boolean> {
  try {
    return (await fetch(`${PROXY_ADMIN}/ready`)).status === 200;
  } catch {
    return false;
  }
}

export default async function setup(): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < DEADLINE_MS) {
    // PING would be answered by the proxy itself; a script has to reach Redis.
    if ((await proxyReady()) && viaProxy(["EVAL", "return 1", "1", "q:ready"]).output === "1")
      return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    "quota store not ready: run `npm run gen:dev`, then `docker compose -f deploy/local/compose.yaml up -d redis proxy`",
  );
}
