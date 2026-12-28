// The regional ledger's routes (ADR 0019): reserve against the region's lease, asking the global
// ledger for more when short; settle; the expiry sweep; spend.
import {
  type ExhaustionPolicy,
  type ExpireRequest,
  type GrantRequest,
  type GrantResponse,
  type LedgerFailure,
  type ReserveRequest,
  type SettleRequest,
} from "@llm-router/contracts";
import type { RegionalDb } from "./db.ts";
import type { Notes, Outcome } from "./outcome.ts";

export type GrantResult =
  { ok: true; reply: GrantResponse } | { ok: false; failure: LedgerFailure };

export type RegionalDeps = {
  db: RegionalDb;
  region: string;
  grant: (request: GrantRequest) => Promise<GrantResult>;
  note: Notes;
};

// One reserve, then, if the lease is short, one grant and one more reserve. exhausted and missing
// are answers, not errors, so the router applies the tenant's policy (plan D2, D8). While the
// global ledger is known to have nothing left, a short reserve is exhausted without asking it
// (M6 plan Task 0b).
export async function reserve(request: ReserveRequest, deps: RegionalDeps): Promise<Outcome> {
  const { reservationKey: key, tenant, amountMicro: amount, holdMs } = request;
  let row = await deps.db.reserve(tenant, key, amount, holdMs);
  if (row.outcome === "conflict") return { error: "RESERVATION_CONFLICT" };
  if (row.outcome !== "short") {
    deps.note({ event: "reservation_created", tenant, reservedMicro: amount });
    return { status: 201, body: { outcome: row.outcome, month: row.month } };
  }

  const month = row.month;
  const knownEmpty = await deps.db.knownEmpty(tenant, month);
  if (knownEmpty !== null) return exhausted(tenant, amount, knownEmpty, row.available, deps);

  const granted = await deps.grant({
    region: deps.region,
    tenant,
    month,
    shortfallMicro: row.shortfall,
  });
  if (!granted.ok) {
    deps.note({ event: "ledger_unavailable", tenant, ledgerFailure: granted.failure });
    return { error: "LEDGER_UNAVAILABLE", ledgerFailure: granted.failure };
  }
  const reply = granted.reply;
  if (reply.outcome === "missing") {
    deps.note({ event: "budget_missing", tenant });
    return { status: 200, body: { outcome: "missing" } };
  }
  await deps.db.setLease(
    tenant,
    month,
    reply.regionTotalMicro,
    reply.policy,
    reply.overage,
    reply.globalLeftMicro,
  );
  deps.note({ event: "lease_granted", tenant });

  row = await deps.db.reserve(tenant, key, amount, holdMs);
  if (row.outcome === "conflict") return { error: "RESERVATION_CONFLICT" };
  if (row.outcome !== "short") {
    deps.note({ event: "reservation_created", tenant, reservedMicro: amount });
    return { status: 201, body: { outcome: row.outcome, month: row.month } };
  }
  return exhausted(tenant, amount, reply.policy, row.available, deps);
}

// An overage tenant past its cap is stopped (plan D2).
function exhausted(
  tenant: string,
  amount: number,
  leasePolicy: ExhaustionPolicy,
  available: number,
  deps: Pick<RegionalDeps, "note">,
): Outcome {
  const policy = leasePolicy === "downgrade" ? "downgrade" : "stop";
  deps.note({ event: "budget_exhausted", tenant, reservedMicro: amount });
  return { status: 200, body: { outcome: "exhausted", policy, availableMicro: available } };
}

export async function settle(
  key: string,
  request: SettleRequest,
  deps: Pick<RegionalDeps, "db" | "note">,
): Promise<Outcome> {
  const charged = await deps.db.settle(request.tenant, key, request.actualMicro);
  if (charged === "conflict") return { error: "RESERVATION_CONFLICT" };
  deps.note({
    event: request.actualMicro === 0 ? "reservation_cancelled" : "reservation_settled",
    tenant: request.tenant,
    costMicro: charged,
  });
  return { status: 200, body: { settledMicro: charged } };
}

export async function expire(
  request: ExpireRequest,
  deps: Pick<RegionalDeps, "db" | "note">,
): Promise<Outcome> {
  const expired = await deps.db.expire(request.maxRows);
  if (expired > 0) deps.note({ event: "reservation_expired" });
  return { status: 200, body: { expired } };
}

export async function spend(
  tenant: string,
  month: string | null,
  deps: Pick<RegionalDeps, "db">,
): Promise<Outcome> {
  const row = await deps.db.spend(tenant, month);
  return {
    status: 200,
    body: {
      month: row.month,
      grantedMicro: row.granted,
      heldMicro: row.held,
      spentMicro: row.spent,
    },
  };
}
