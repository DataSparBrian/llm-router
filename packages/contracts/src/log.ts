import {
  ASSERTION_FAILURES,
  AUTH_FAILURES,
  type AssertionFailure,
  type AuthFailure,
} from "./auth.ts";
import {
  COMPLEXITY_BANDS,
  DATA_CLASS_SOURCES,
  FLAG_NAME,
  FLAG_SOURCES,
  MAX_FLAGS,
  MODEL_FAILURES,
  SAFETY_VERDICTS,
  SCREEN_FAILURES,
  type ComplexityBand,
  type DataClassSource,
  type FlagSource,
  type ModelFailure,
  type SafetyVerdict,
  type ScreenFailure,
} from "./classifier.ts";
import { isReasonCode, isValidRequestId, type ReasonCode } from "./codes.ts";
import {
  MAX_TIERS,
  PIN_BREAKS,
  PIN_OUTCOMES,
  TIER_OUTCOMES,
  UPSTREAM_CLASSES,
  WHEN_FULL_OUTCOMES,
  type PinBreak,
  type PinOutcome,
  type TierOutcome,
  type UpstreamClass,
  type WhenFullOutcome,
} from "./decide.ts";
import {
  BUDGET_OUTCOMES,
  LEDGER_FAILURES,
  type BudgetOutcome,
  type LedgerFailure,
} from "./ledger.ts";
import { CREDENTIAL_FORMATS, type CredentialFormat } from "./output.ts";
import { DROPPABLE_FIELDS, type DroppedField } from "./provider.ts";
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
  // Screening (M5, ADRs 0020 and 0021).
  "classified",
  "safety_flagged",
  "safety_blocked",
  "model_checked", // a model check that raised no flag
  "model_flagged",
  "model_unavailable",
  "classifier_breaker_open",
  "classifier_breaker_closed",
  // decide and health (M6, ADRs 0023 and 0024).
  "tier_breaker_open",
  "tier_breaker_closed",
  "gateway_breaker_open",
  "gateway_breaker_closed",
  "health_store_error", // the breaker store could not be read or written; tiers count as healthy
  "pin_broken",
  "session_ignored",
  "capacity_skipped",
  // Provider attempts (M7, ADR 0026).
  "attempt_failed", // a provider call failed before the answer started
  "stop_reason_unknown", // a provider ended its answer for a reason its adapter does not know
  // Output check (M8, ADR 0030).
  "output_redacted", // credentials were removed from an answer; one line per format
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
  outputTokens?: number; // on request_completed, when the provider reported its usage (M6 Task 7)
  // Screening (M5). Labels only: never text, a matched fragment, an offset or a hash. The router
  // passes only configured class and category names; the logger also checks their shape.
  dataClasses?: string[];
  dataClassSource?: DataClassSource;
  safety?: SafetyVerdict;
  safetyCategories?: string[];
  complexity?: ComplexityBand;
  complexityNear?: boolean;
  screenFailure?: ScreenFailure;
  scanMs?: number; // time spent by the detectors
  flagSource?: FlagSource;
  modelMs?: number; // the classifier call
  modelFailure?: ModelFailure;
  // decide and health (M6). Tier names, outcomes and counts only: never a session value or text.
  tiers?: Record<string, TierOutcome>; // every configured tier, one outcome each
  complexityScore?: number;
  pin?: PinOutcome;
  pinBroken?: PinBreak;
  whenFull?: WhenFullOutcome;
  cheaperHadRoom?: boolean; // a refusal made while a tier no costlier had room
  capacityMs?: number; // decide's call to the quota store
  upstreamClass?: UpstreamClass;
  // Provider attempts (M7, ADRs 0026 and 0027).
  attempt?: number; // on the router's upstream_started and attempt_failed: which call, from 1
  attempts?: number; // on the request's last line: how many provider calls it made
  unbilledMicro?: number; // worst case the provider may bill for a failed attempt, not charged on
  droppedFields?: DroppedField[]; // request fields the serving provider refuses
  // Output check (M8, ADR 0030): the format's name and how many, never the text or its place.
  credentialFormat?: CredentialFormat;
  credentials?: number;
};

export type Logger = {
  info(fields: LogFields): void;
  // Expected limits that are not faults, such as text over max_scan_bytes (M6 plan Task 0d).
  warn(fields: LogFields): void;
  error(fields: LogFields): void;
};

const TRACE_ID = /^[0-9a-f]{32}$/;
const TIER = /^[a-z][a-z0-9_]*$/;
const IDENTIFIER = /^[A-Za-z0-9._-]{1,64}$/;
const IDENTIFIER_FIELDS = ["tenant", "sub", "kid", "jti"] as const;

const isOneOf = (list: readonly string[], value: unknown): boolean =>
  typeof value === "string" && list.includes(value);

// A list of names: written only if every entry has the shape of a name, without duplicates, at
// most MAX_FLAGS. Otherwise the field is written as "invalid", so a bad value is visible.
function nameList(value: unknown): string[] | "invalid" {
  if (!Array.isArray(value) || value.length > MAX_FLAGS) return "invalid";
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !FLAG_NAME.test(entry) || entry.length > 64) return "invalid";
    if (names.includes(entry)) return "invalid";
    names.push(entry);
  }
  return names;
}

// A decision's tier map: written only if every key is a tier name and every value an outcome, at
// most MAX_TIERS entries. Otherwise "invalid".
function tierMap(value: unknown): Record<string, TierOutcome> | "invalid" {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
  const entries = Object.entries(value);
  if (entries.length > MAX_TIERS) return "invalid";
  const map: Record<string, TierOutcome> = {};
  for (const [tier, outcome] of entries) {
    if (!TIER.test(tier) || tier.length > 64 || !isOneOf(TIER_OUTCOMES, outcome)) return "invalid";
    map[tier] = outcome as TierOutcome;
  }
  return map;
}

// Request fields left out for a provider: written only if every entry is a known field name.
function droppedFieldList(value: unknown): string[] | "invalid" {
  if (!Array.isArray(value) || value.length > DROPPABLE_FIELDS.length) return "invalid";
  if (!value.every((entry) => isOneOf(DROPPABLE_FIELDS, entry))) return "invalid";
  return value as string[];
}

const isEvent = (value: unknown): value is LogEvent =>
  typeof value === "string" && (LOG_EVENTS as readonly string[]).includes(value);

function safeLine(level: "info" | "warn" | "error", fields: LogFields): Record<string, unknown> {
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
  for (const field of ["reservedMicro", "costMicro", "outputTokens", "unbilledMicro"] as const) {
    const value = fields[field];
    if (Number.isSafeInteger(value) && (value ?? -1) >= 0) line[field] = value;
  }
  for (const field of ["attempt", "attempts", "credentials"] as const) {
    const value = fields[field];
    if (Number.isSafeInteger(value) && (value ?? 0) >= 1) line[field] = value;
  }
  if (fields.droppedFields !== undefined) {
    line.droppedFields = droppedFieldList(fields.droppedFields);
  }
  if ((BUDGET_OUTCOMES as readonly unknown[]).includes(fields.budgetOutcome)) {
    line.budgetOutcome = fields.budgetOutcome;
  }
  if ((LEDGER_FAILURES as readonly unknown[]).includes(fields.ledgerFailure)) {
    line.ledgerFailure = fields.ledgerFailure;
  }
  for (const field of ["dataClasses", "safetyCategories"] as const) {
    if (fields[field] !== undefined) line[field] = nameList(fields[field]);
  }
  const choices = [
    ["dataClassSource", DATA_CLASS_SOURCES],
    ["safety", SAFETY_VERDICTS],
    ["complexity", COMPLEXITY_BANDS],
    ["screenFailure", SCREEN_FAILURES],
    ["flagSource", FLAG_SOURCES],
    ["modelFailure", MODEL_FAILURES],
    ["pin", PIN_OUTCOMES],
    ["pinBroken", PIN_BREAKS],
    ["whenFull", WHEN_FULL_OUTCOMES],
    ["upstreamClass", UPSTREAM_CLASSES],
    ["credentialFormat", CREDENTIAL_FORMATS],
  ] as const;
  for (const [field, list] of choices) {
    if (isOneOf(list, fields[field])) line[field] = fields[field];
  }
  if (typeof fields.complexityNear === "boolean") line.complexityNear = fields.complexityNear;
  if (typeof fields.cheaperHadRoom === "boolean") line.cheaperHadRoom = fields.cheaperHadRoom;
  if (fields.tiers !== undefined) line.tiers = tierMap(fields.tiers);
  const score = fields.complexityScore;
  if (Number.isInteger(score) && (score ?? -1) >= 0 && (score ?? 99) <= 4) {
    line.complexityScore = score;
  }
  for (const field of [
    "quotaMs",
    "capacityMs",
    "ledgerMs",
    "settleMs",
    "scanMs",
    "modelMs",
  ] as const) {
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
    warn: (fields) => {
      write(JSON.stringify(safeLine("warn", fields)));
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
