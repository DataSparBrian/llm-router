// Global setup: wait for PostgreSQL, then recreate the ledger databases from the SQL in the working
// tree, so a test never runs against SQL from an earlier checkout.
import { DATABASES, acceptsTcp, resetDatabase } from "./postgres.ts";

const DEADLINE_MS = 60_000;

export default async function setup(): Promise<void> {
  for (const { server } of Object.values(DATABASES)) await resetWhenReady(server);
}

async function resetWhenReady(server: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < DEADLINE_MS) {
    // On its first start the image creates the database with a temporary server, then stops that
    // server. It listens on the socket only, so an answer over TCP comes from the real one.
    if (acceptsTcp(server)) {
      const reset = resetDatabase(server);
      if (reset.status !== 0) throw new Error(`ledger reset failed: ${reset.output}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `${server} not ready: run \`npm run gen:dev\`, then \`docker compose -f deploy/local/compose.yaml up -d postgres postgres-b postgres-global\``,
  );
}
