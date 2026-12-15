export const CONTRACTS_VERSION = "0.1.0";

export {
  ChatMessageSchema,
  ChatRequestSchema,
  MAX_REQUEST_BODY_BYTES,
  MAX_TOKENS_CAP,
} from "./chat.ts";
export type { ChatMessage, ChatRequest } from "./chat.ts";
export {
  HEADER,
  REASONS,
  REQUEST_ID_PATTERN,
  errorBody,
  errorResponse,
  sseErrorEvent,
  isReasonCode,
  isValidRequestId,
  safeRequestId,
} from "./codes.ts";
export type { ErrorReason, ReasonCode } from "./codes.ts";
export {
  ConfigError,
  GatewayConfigSchema,
  RouterConfigSchema,
  parseGatewayConfig,
  parseRouterConfig,
} from "./config.ts";
export type { GatewayConfig, RouterConfig } from "./config.ts";
export { LOG_EVENTS, createLogger, traceIdFromTraceparent } from "./log.ts";
export type { LogEvent, LogFields, Logger } from "./log.ts";
