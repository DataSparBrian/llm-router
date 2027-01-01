// What a route handler returns; handler.ts turns it into a response and a log line.
import type { AssertionFailure, ErrorReason, LedgerFailure, LogEvent } from "@llm-router/contracts";

export type Outcome =
  | { status: 200 | 201; body: unknown }
  | { status: 204 }
  | { error: ErrorReason; ledgerFailure?: LedgerFailure; assertionFailure?: AssertionFailure };

// Fields a route adds to the request's log lines. Amounts only; never a key or a balance.
export type Note = {
  event: LogEvent;
  tenant?: string;
  reservedMicro?: number;
  costMicro?: number;
  ledgerFailure?: LedgerFailure;
  durationMs?: number;
};

export type Notes = (note: Note) => void;
