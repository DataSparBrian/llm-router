// RegionalDb and GlobalDb over Spin's PostgreSQL host interface. Spin pools connections in the
// host (docs/results/m4-spike.md), so each call opens a connection by address; the database is
// reached through a local TCP proxy that ends any call idle for 0.5 s (ADR 0019).
import * as Pg from "@spinframework/spin-postgres";
import { EXHAUSTION_POLICIES, type ExhaustionPolicy } from "@llm-router/contracts";
import { DbError, type GlobalDb, type GrantRow, type RegionalDb, type ReserveRow } from "./db.ts";

type Row = Record<string, unknown>;
type Param = Pg.PostgresV3ParameterValue;

const text = (value: string): Param => ({ tag: "str", val: value });
const int64 = (value: number): Param => ({ tag: "int64", val: BigInt(value) });
const int32 = (value: number): Param => ({ tag: "int32", val: value });
const bool = (value: boolean): Param => ({ tag: "boolean", val: value });
const nullable = (value: number | null): Param =>
  value === null ? { tag: "db-null" } : int64(value);

// SQLSTATEs that mean the database was there but could not answer in time or at all: statement
// timeout, lock timeout, shutdown, too many connections, serialization failures.
const UNAVAILABLE_STATES = /57014|55P03|57P0[1-5]|53300|40001|40P01/u;

function classify(error: unknown): DbError {
  const payload = (error as { payload?: { tag?: unknown; val?: unknown } } | null)?.payload;
  const tag = typeof payload?.tag === "string" ? payload.tag : "other";
  const detail = typeof payload?.val === "string" ? payload.val : "";
  if (tag === "bad-parameter" || tag === "value-conversion-failed") {
    return new DbError("defect", tag);
  }
  if (tag === "query-failed" && !UNAVAILABLE_STATES.test(detail)) {
    return new DbError("defect", tag);
  }
  // The detail can carry connection parameters, so it never leaves this function.
  return new DbError("unavailable", tag);
}

function safeNumber(value: unknown): number {
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number)) {
    throw new DbError("defect", "unexpected number");
  }
  return number;
}

function str(value: unknown): string {
  if (typeof value !== "string") throw new DbError("defect", "unexpected text");
  return value;
}

function policy(value: unknown): ExhaustionPolicy {
  const name = str(value);
  if (!(EXHAUSTION_POLICIES as readonly string[]).includes(name)) {
    throw new DbError("defect", "unexpected policy");
  }
  return name as ExhaustionPolicy;
}

function query(address: string, statement: string, params: Param[]): Row[] {
  let connection: Pg.PostgresConnection;
  try {
    connection = Pg.open(address);
  } catch (error) {
    throw classify(error);
  }
  try {
    return connection.query(statement, params).rows;
  } catch (error) {
    throw classify(error);
  }
}

function first(rows: Row[]): Row {
  const row = rows[0];
  if (row === undefined) throw new DbError("defect", "no row");
  return row;
}

export function regionalDb(address: string): RegionalDb {
  return {
    reserve: (tenant, key, amount, holdMs) => {
      const row = first(
        query(address, "SELECT * FROM ledger.ledger_reserve($1, $2, $3, $4)", [
          text(tenant),
          text(key),
          int64(amount),
          int32(holdMs),
        ]),
      );
      const outcome = str(row.outcome);
      const month = str(row.month);
      let result: ReserveRow;
      if (outcome === "reserved" || outcome === "overage") result = { outcome, month };
      else if (outcome === "conflict") result = { outcome };
      else if (outcome === "short") {
        result = {
          outcome,
          month,
          shortfall: safeNumber(row.shortfall),
          available: safeNumber(row.available),
        };
      } else throw new DbError("defect", "unexpected outcome");
      return Promise.resolve(result);
    },
    setLease: (tenant, month, regionTotal, leasePolicy, overage, globalLeft) => {
      query(address, "SELECT ledger.ledger_set_lease($1, $2, $3, $4, $5, $6)", [
        text(tenant),
        text(month),
        int64(regionTotal),
        text(leasePolicy),
        bool(overage),
        int64(globalLeft),
      ]);
      return Promise.resolve();
    },
    knownEmpty: (tenant, month) => {
      const row = first(
        query(address, "SELECT ledger.ledger_known_empty($1, $2) AS policy", [
          text(tenant),
          text(month),
        ]),
      );
      return Promise.resolve(row.policy === null ? null : policy(row.policy));
    },
    settle: (tenant, key, actual) => {
      const row = first(
        query(address, "SELECT ledger.ledger_settle($1, $2, $3) AS charged", [
          text(tenant),
          text(key),
          int64(actual),
        ]),
      );
      const charged = safeNumber(row.charged);
      return Promise.resolve(charged < 0 ? "conflict" : charged);
    },
    expire: (maxRows) => {
      const row = first(
        query(address, "SELECT ledger.ledger_expire($1) AS expired", [int32(maxRows)]),
      );
      return Promise.resolve(safeNumber(row.expired));
    },
    spend: (tenant, month) => {
      const row = first(
        query(address, "SELECT * FROM ledger.ledger_spend($1, $2)", [
          text(tenant),
          month === null ? { tag: "db-null" } : text(month),
        ]),
      );
      return Promise.resolve({
        month: str(row.month),
        granted: safeNumber(row.granted),
        held: safeNumber(row.held),
        spent: safeNumber(row.spent),
      });
    },
  };
}

export function globalDb(address: string): GlobalDb {
  return {
    grant: (region, tenant, month, shortfall, sharePpm) => {
      const row = first(
        query(address, "SELECT * FROM ledger.ledger_grant($1, $2, $3, $4, $5)", [
          text(region),
          text(tenant),
          text(month),
          int64(shortfall),
          int32(sharePpm),
        ]),
      );
      const outcome = str(row.outcome);
      let result: GrantRow;
      if (outcome === "granted") {
        result = {
          outcome,
          regionTotal: safeNumber(row.region_total),
          policy: policy(row.policy),
          overage: row.overage === true,
          globalLeft: safeNumber(row.global_left),
        };
      } else if (outcome === "missing" || outcome === "closed") result = { outcome };
      else throw new DbError("defect", "unexpected outcome");
      return Promise.resolve(result);
    },
    setBudget: (tenant, allowance, budgetPolicy, overageCap) => {
      query(address, "SELECT ledger.ledger_set_budget($1, $2, $3, $4)", [
        text(tenant),
        int64(allowance),
        text(budgetPolicy),
        nullable(overageCap),
      ]);
      return Promise.resolve();
    },
    spend: (tenant, month) => {
      const row = first(
        query(address, "SELECT * FROM ledger.ledger_spend($1, $2)", [
          text(tenant),
          month === null ? { tag: "db-null" } : text(month),
        ]),
      );
      return Promise.resolve({
        month: str(row.month),
        allowance: row.allowance === null ? null : safeNumber(row.allowance),
        granted: safeNumber(row.granted),
      });
    },
  };
}
