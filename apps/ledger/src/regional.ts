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

// A reserve that is short asks the global ledger for a grant and tries again. Other requests of the
// tenant can take that grant first; then it asks again, for as long as the global ledger has money
// and its time limit allows. exhausted and missing are answers, not errors, so the router applies
// the tenant's policy (plan D2, D8). While the global ledger is known to have nothing left, a short
// reserve is exhausted without asking it (M6 plan Task 0b).
export async function reserve(request: ReserveRequest, deps: RegionalDeps): Promise<Outcome> {
  const { reservationKey, tenant, amountMicro: amount, holdMs } = request;
  const tryReserve = () => deps.db.reserve(tenant, reservationKey, amount, holdMs);
  let row = await tryReserve();
  if (row.outcome === "short") {
    const knownEmpty = await deps.db.knownEmpty(tenant, row.month);
    if (knownEmpty !== null) return exhausted(tenant, amount, knownEmpty, row.available, deps);
  }
  while (row.outcome === "short") {
    const granted = await askForGrant(tenant, row.month, row.shortfall, deps);
    if (!granted.ok) return granted.answer;
    row = await tryReserve();
    if (row.outcome === "short" && granted.reply.globalLeftMicro <= 0) {
      return exhausted(tenant, amount, granted.reply.policy, row.available, deps);
    }
  }
  if (row.outcome === "conflict") return { error: "RESERVATION_CONFLICT" };
  deps.note({ event: "reservation_created", tenant, reservedMicro: amount });
  return { status: 201, body: { outcome: row.outcome, month: row.month } };
}

type Granted = Extract<GrantResponse, { outcome: "granted" }>;

// Gets one grant and adds it to the region's lease, or says what to answer instead.
async function askForGrant(
  tenant: string,
  month: string,
  shortfallMicro: number,
  deps: RegionalDeps,
): Promise<{ ok: true; reply: Granted } | { ok: false; answer: Outcome }> {
  const granted = await deps.grant({ region: deps.region, tenant, month, shortfallMicro });
  if (!granted.ok) {
    const ledgerFailure = granted.failure;
    deps.note({ event: "ledger_unavailable", tenant, ledgerFailure });
    return { ok: false, answer: { error: "GRANT_UNAVAILABLE", ledgerFailure } };
  }
  const reply = granted.reply;
  if (reply.outcome === "missing") {
    deps.note({ event: "budget_missing", tenant });
    return { ok: false, answer: { status: 200, body: { outcome: "missing" } } };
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
  return { ok: true, reply };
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
