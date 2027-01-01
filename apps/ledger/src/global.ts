// The global ledger's routes (ADR 0019): grant regions slices of a tenant's month, set budgets,
// spend.
import type { BudgetRequest, GrantRequest } from "@llm-router/contracts";
import type { GlobalDb } from "./db.ts";
import type { Notes, Outcome } from "./outcome.ts";

export type GlobalDeps = { db: GlobalDb; sharePpm: number; note: Notes };

// callerRegion is the region whose key signed the call: a region cannot take a grant for another.

export async function grant(
  request: GrantRequest,
  callerRegion: string | undefined,
  deps: GlobalDeps,
): Promise<Outcome> {
  if (callerRegion === undefined || request.region !== callerRegion) {
    return { error: "ASSERTION_INVALID", assertionFailure: "wrong_region" };
  }
  const row = await deps.db.grant(
    callerRegion,
    request.tenant,
    request.month,
    request.shortfallMicro,
    deps.sharePpm,
  );
  if (row.outcome === "closed") return { error: "MONTH_CLOSED" };
  if (row.outcome === "missing") {
    deps.note({ event: "budget_missing", tenant: request.tenant });
    return { status: 200, body: { outcome: "missing" } };
  }
  deps.note({ event: "lease_granted", tenant: request.tenant });
  return {
    status: 200,
    body: {
      outcome: "granted",
      regionTotalMicro: row.regionTotal,
      policy: row.policy,
      overage: row.overage,
      globalLeftMicro: row.globalLeft,
    },
  };
}

export async function setBudget(
  tenant: string,
  request: BudgetRequest,
  deps: Pick<GlobalDeps, "db">,
): Promise<Outcome> {
  await deps.db.setBudget(
    tenant,
    request.allowanceMicro,
    request.policy,
    request.overageCapMicro ?? null,
  );
  return { status: 204 };
}

export async function spend(
  tenant: string,
  month: string | null,
  deps: Pick<GlobalDeps, "db">,
): Promise<Outcome> {
  const row = await deps.db.spend(tenant, month);
  const body: Record<string, unknown> = { month: row.month, grantedMicro: row.granted };
  if (row.allowance !== null) body.allowanceMicro = row.allowance;
  return { status: 200, body };
}
