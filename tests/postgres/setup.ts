// Global setup: wait for PostgreSQL, then recreate the ledger databases from the SQL in the working
// tree, so a test never runs against SQL from an earlier checkout.
import { asSuperuser, resetDatabases } from "./postgres.ts";

const DEADLINE_MS = 60_000;

export default async function setup(): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < DEADLINE_MS) {
    // The image's first-start script also creates the databases; wait until it has finished.
    if (asSuperuser("ledger_region_b", "SELECT 1").output === "1") {
      const reset = resetDatabases();
      if (reset.status !== 0) throw new Error(`ledger reset failed: ${reset.output}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    "ledger databases not ready: run `npm run gen:dev`, then `docker compose -f deploy/local/compose.yaml up -d postgres`",
  );
}
