import type { ReasonCode } from "./codes.ts";

// Named events only. There is deliberately no free-text field, so prompt or response
// text cannot be passed to the logger.
export type LogEvent =
  | "request_received"
  | "route_decided"
  | "upstream_started"
  | "request_completed"
  | "request_failed";

export type LogFields = {
  requestId: string;
  traceId?: string;
  event: LogEvent;
  tier?: string;
  reason?: ReasonCode;
  status?: number;
  durationMs?: number;
};

export type Logger = {
  info(fields: LogFields): void;
  error(fields: LogFields): void;
};

export function createLogger(write: (line: string) => void): Logger {
  const emit = (level: "info" | "error", fields: LogFields) => {
    write(JSON.stringify({ time: new Date().toISOString(), level, ...fields }));
  };
  return {
    info: (fields) => {
      emit("info", fields);
    },
    error: (fields) => {
      emit("error", fields);
    },
  };
}
