import {
  ASSERTION_FAILURES,
  AUTH_FAILURES,
  type AssertionFailure,
  type AuthFailure,
} from "./auth.ts";
import { isReasonCode, isValidRequestId, type ReasonCode } from "./codes.ts";
import {
  BUDGET_OUTCOMES,
  LEDGER_FAILURES,
  type BudgetOutcome,
  type LedgerFailure,
} from "./ledger.ts";
import { QUOTA_FAILURES, isLane, type Lane, type QuotaFailure } from "./quota.ts";

// Named events only. There is deliberately no free-text field. At run time the logger writes
// an allow-list of fields and replaces any value that does not have the expected shape, so
// prompt or response text cannot reach the log even through a mistyped object.
export const LOG_EVENTS = [
  "request_received",
  "route_decided",
  "upstream_started",
  "request_completed",
  "request_failed",
  "key_cache_refreshed",
  "key_cache_stale",
  "key_cache_refresh_failed",
  "key_cache_store_error",
  // Quotas (M3, ADR 0018).
  "quota_store_unavailable",
  "quota_breaker_open",
  "quota_breaker_closed",
  "quota_cost_clamped",
  // Budgets (M4, ADR 0019).
  "reservation_created",
  "reservation_settled",
  "reservation_cancelled",
  "reservation_expired",
  "settle_above_reservation",
  "usage_missing",
  "lease_granted",
  "budget_exhausted",
  "budget_missing",
  "ledger_unavailable",
  "ledger_breaker_open",
  "ledger_breaker_closed",
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];

export type LogFields = {
  requestId: string;
  traceId?: string;
  event: LogEvent;
  tier?: string;
  reason?: ReasonCode;
  status?: number;
  durationMs?: number;
  // Authentication (M2). Identifiers only: never a token, signature, secret or key.
  tenant?: string;
  sub?: string;
  kid?: string;
  jti?: string;
  authFailure?: AuthFailure;
  assertionFailure?: AssertionFailure;
  // Quotas and lanes (M3). laneRequested is the header value only if it names a lane.
  lane?: Lane;
  laneRequested?: Lane | "invalid";
  quotaFailure?: QuotaFailure;
  inFlight?: number;
  quotaMs?: number; // time spent on the quota store call; the Collector makes it a histogram
  // Budgets (M4). Amounts in micro-units; never a balance, key or reservation key.
  reservedMicro?: number;
  costMicro?: number;
  budgetOutcome?: BudgetOutcome;
  ledgerFailure?: LedgerFailure;
  ledgerMs?: number; // the reserve call
  settleMs?: number; // the settle call
};

export type Logger = {
  info(fields: LogFields): void;
  error(fields: LogFields): void;
};

const TRACE_ID = /^[0-9a-f]{32}$/;
const TIER = /^[a-z][a-z0-9_]*$/;
const IDENTIFIER = /^[A-Za-z0-9._-]{1,64}$/;
const IDENTIFIER_FIELDS = ["tenant", "sub", "kid", "jti"] as const;

const isEvent = (value: unknown): value is LogEvent =>
  typeof value === "string" && (LOG_EVENTS as readonly string[]).includes(value);

function safeLine(level: "info" | "error", fields: LogFields): Record<string, unknown> {
  const line: Record<string, unknown> = {
    time: new Date().toISOString(),
    level,
    requestId:
      typeof fields.requestId === "string" && isValidRequestId(fields.requestId)
        ? fields.requestId
        : "invalid",
    event: isEvent(fields.event) ? fields.event : "invalid",
  };
  if (typeof fields.traceId === "string" && TRACE_ID.test(fields.traceId)) {
    line.traceId = fields.traceId;
  }
  if (fields.tier !== undefined) {
    line.tier = typeof fields.tier === "string" && TIER.test(fields.tier) ? fields.tier : "invalid";
  }
  if (isReasonCode(fields.reason)) line.reason = fields.reason;
  if (Number.isInteger(fields.status)) line.status = fields.status;
  if (
    typeof fields.durationMs === "number" &&
    Number.isFinite(fields.durationMs) &&
    fields.durationMs >= 0
  ) {
    line.durationMs = fields.durationMs;
  }
  for (const field of IDENTIFIER_FIELDS) {
    const value = fields[field];
    if (value !== undefined) {
      line[field] = typeof value === "string" && IDENTIFIER.test(value) ? value : "invalid";
    }
  }
  if ((AUTH_FAILURES as readonly unknown[]).includes(fields.authFailure)) {
    line.authFailure = fields.authFailure;
  }
  if ((ASSERTION_FAILURES as readonly unknown[]).includes(fields.assertionFailure)) {
    line.assertionFailure = fields.assertionFailure;
  }
  if (fields.lane !== undefined) line.lane = isLane(fields.lane) ? fields.lane : "invalid";
  if (fields.laneRequested !== undefined) {
    line.laneRequested = isLane(fields.laneRequested) ? fields.laneRequested : "invalid";
  }
  if ((QUOTA_FAILURES as readonly unknown[]).includes(fields.quotaFailure)) {
    line.quotaFailure = fields.quotaFailure;
  }
  if (Number.isSafeInteger(fields.inFlight) && (fields.inFlight ?? -1) >= 0) {
    line.inFlight = fields.inFlight;
  }
  for (const field of ["reservedMicro", "costMicro"] as const) {
    const value = fields[field];
    if (Number.isSafeInteger(value) && (value ?? -1) >= 0) line[field] = value;
  }
  if ((BUDGET_OUTCOMES as readonly unknown[]).includes(fields.budgetOutcome)) {
    line.budgetOutcome = fields.budgetOutcome;
  }
  if ((LEDGER_FAILURES as readonly unknown[]).includes(fields.ledgerFailure)) {
    line.ledgerFailure = fields.ledgerFailure;
  }
  for (const field of ["quotaMs", "ledgerMs", "settleMs"] as const) {
    const value = fields[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      line[field] = Math.round(value * 100) / 100;
    }
  }
  return line;
}

export function createLogger(write: (line: string) => void): Logger {
  return {
    info: (fields) => {
      write(JSON.stringify(safeLine("info", fields)));
    },
    error: (fields) => {
      write(JSON.stringify(safeLine("error", fields)));
    },
  };
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

// Returns the trace id from a W3C traceparent header, or undefined if the header is absent or
// malformed. Version 00 allows no trailing fields; version ff is invalid; all-zero ids are invalid.
export function traceIdFromTraceparent(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = TRACEPARENT.exec(value.trim());
  if (match === null) return undefined;
  const [, version, traceId, parentId, , rest] = match;
  if (version === "ff" || (version === "00" && rest !== undefined)) return undefined;
  if (traceId === undefined || /^0+$/.test(traceId) || /^0+$/.test(parentId ?? "")) {
    return undefined;
  }
  return traceId;
}
