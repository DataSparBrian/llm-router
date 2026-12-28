// The ledger's database calls (apps/ledger/sql). One method per SQL function, each one
// transaction. The Spin implementation is in spin-db.ts; tests use a fake.
import type { ExhaustionPolicy } from "@llm-router/contracts";

export type ReserveRow =
  | { outcome: "reserved" | "overage"; month: string }
  | { outcome: "short"; month: string; shortfall: number; available: number }
  | { outcome: "conflict" };

export type GrantRow =
  | {
      outcome: "granted";
      regionTotal: number;
      policy: ExhaustionPolicy;
      overage: boolean;
      globalLeft: number;
    }
  | { outcome: "missing" }
  | { outcome: "closed" };

export type RegionalDb = {
  reserve(tenant: string, key: string, amount: number, holdMs: number): Promise<ReserveRow>;
  setLease(
    tenant: string,
    month: string,
    regionTotal: number,
    policy: ExhaustionPolicy,
    overage: boolean,
    globalLeft: number,
  ): Promise<void>;
  // The lease's policy while the global ledger is known to have nothing left for the tenant and
  // month (its last grant left 0, under 5 seconds ago); null otherwise.
  knownEmpty(tenant: string, month: string): Promise<ExhaustionPolicy | null>;
  // The amount now charged for the key, or "conflict" when it belongs to another tenant.
  settle(tenant: string, key: string, actual: number): Promise<number | "conflict">;
  expire(maxRows: number): Promise<number>;
  spend(
    tenant: string,
    month: string | null,
  ): Promise<{ month: string; granted: number; held: number; spent: number }>;
};

export type GlobalDb = {
  grant(
    region: string,
    tenant: string,
    month: string,
    shortfall: number,
    sharePpm: number,
  ): Promise<GrantRow>;
  setBudget(
    tenant: string,
    allowance: number,
    policy: ExhaustionPolicy,
    overageCap: number | null,
  ): Promise<void>;
  spend(
    tenant: string,
    month: string | null,
  ): Promise<{ month: string; allowance: number | null; granted: number }>;
};

// Why a database call failed. unavailable: the database could not be reached or did not answer in
// time (connection failed, statement or lock timeout, server shutting down): 503. defect: anything
// else (a bad parameter, an unexpected reply): 500.
export class DbError extends Error {
  readonly kind: "unavailable" | "defect";

  constructor(kind: "unavailable" | "defect", message: string) {
    super(message);
    this.name = "DbError";
    this.kind = kind;
  }
}

export type DbSettings = { host: string; name: string; user: string; password: string };

// connect_timeout bounds a new connection to an address that does not answer (spike: 1.01 s).
export function dbAddress(settings: DbSettings): string {
  const user = encodeURIComponent(settings.user);
  const password = encodeURIComponent(settings.password);
  return `postgres://${user}:${password}@${settings.host}/${settings.name}?connect_timeout=1`;
}
