export const CONTRACTS_VERSION = "0.1.0";

export {
  ChatMessageSchema,
  ChatRequestSchema,
  MAX_MESSAGES,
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
  CLASSIFIER_AUDIENCE,
  COMPLEXITY_BANDS,
  ClassifyRequestSchema,
  ClassifyResponseSchema,
  DATA_CLASS_SOURCES,
  DEFAULT_MAX_SCAN_BYTES,
  DEFAULT_MODEL_MAX_TEXT_BYTES,
  DEFAULT_MODEL_TIMEOUT_MS,
  DEFAULT_SCAN_DEADLINE_MS,
  FLAG_NAME,
  FLAG_SOURCES,
  MAX_CLASSIFY_BODY_BYTES,
  MAX_FLAGS,
  MAX_SCANNED_TEXTS,
  MODEL_FAILURES,
  ModelRequestSchema,
  ModelResponseSchema,
  SAFETY_ACTIONS,
  SAFETY_VERDICTS,
  SCREEN_FAILURES,
} from "./classifier.ts";
export type {
  ClassifyRequest,
  ClassifyResponse,
  ComplexityBand,
  DataClassSource,
  FlagSource,
  ModelFailure,
  ModelRequest,
  ModelResponse,
  SafetyAction,
  SafetyVerdict,
  ScreenFailure,
} from "./classifier.ts";
export {
  BUILTIN_DETECTORS,
  DetectorSchema,
  MAX_DETECTORS_PER_TENANT,
  MAX_PATTERNS_PER_TENANT,
  MAX_PATTERN_LENGTH,
  MAX_PHRASES_PER_DETECTOR,
  MAX_PHRASES_PER_FIRST_WORD,
  MAX_REPEAT,
  MAX_WORDS_PER_PHRASE,
  adversarialTexts,
  patternProblem,
  patternTexts,
  phraseWords,
} from "./detectors.ts";
export type { BuiltinDetector, Detector } from "./detectors.ts";
export {
  ClassifierConfigSchema,
  ConfigError,
  GatewayConfigSchema,
  RouterConfigSchema,
  largestInputTokens,
  parseClassifierConfig,
  parseGatewayConfig,
  IssuerConfigSchema,
  parseIssuerConfig,
  parseRegionsConfig,
  RegionsConfigSchema,
  parseRouterConfig,
} from "./config.ts";
export type {
  ClassifierConfig,
  GatewayConfig,
  IssuerConfig,
  RegionsConfig,
  RouterConfig,
} from "./config.ts";
export {
  ASSERTION_FAILURES,
  ASSERTION_HEADER,
  ASSERTION_WINDOW_S,
  AUTH_FAILURES,
  CHAT_SCOPE,
  CLOCK_SKEW_S,
  JwkSchema,
  JwksSchema,
  MAX_AUTHORIZATION_BYTES,
  MAX_JWKS_KEYS,
  MAX_TOKEN_LIFETIME_S,
  MIN_HMAC_KEY_BYTES,
  OAUTH_ERRORS,
  ScopeStringSchema,
  TOKEN_ALG,
  TOKEN_CRV,
  TokenClaimsSchema,
  TokenHeaderSchema,
} from "./auth.ts";
export type {
  AssertionFailure,
  AuthFailure,
  Jwk,
  Jwks,
  OAuthError,
  TokenClaims,
  TokenClaimsInput,
} from "./auth.ts";
export { DEFAULT_LANE, LANES, QUOTA_FAILURES, isLane, laneScope } from "./quota.ts";
export {
  DEFAULT_LANE_SHARES,
  MAX_TIERS,
  MAX_TIER_CAPACITY,
  PIN_BREAKS,
  PIN_OUTCOMES,
  PREFER_RULES,
  TIER_OUTCOMES,
  UPSTREAM_CLASSES,
  WHEN_FULL_OUTCOMES,
  WHEN_FULL_POLICIES,
  isSessionValue,
  laneLimit,
  laneSharesProblem,
  parseTierCapacity,
} from "./decide.ts";
export type {
  LaneShares,
  PinBreak,
  PinOutcome,
  PreferRule,
  TierCapacity,
  TierOutcome,
  UpstreamClass,
  WhenFullOutcome,
  WhenFullPolicy,
} from "./decide.ts";
export type { Lane, QuotaFailure } from "./quota.ts";
export {
  ADAPTERS,
  DROPPABLE_FIELDS,
  EFFORTS,
  UNSUPPORTED_FIELD_RULES,
  droppedFieldsHeader,
  isIdempotencyKey,
  parseDroppedFields,
} from "./provider.ts";
export type { AdapterName, DroppedField, Effort, UnsupportedFieldRule } from "./provider.ts";
export { CREDENTIAL_FORMATS } from "./output.ts";
export type { CredentialFormat } from "./output.ts";
export {
  BUDGET_OUTCOMES,
  BudgetRequestSchema,
  DEFAULT_RESERVE_OVERHEAD_TOKENS,
  EXHAUSTION_POLICIES,
  EXPIRY_GRACE_MS,
  ExpireRequestSchema,
  ExpireResponseSchema,
  GrantRequestSchema,
  GrantResponseSchema,
  LEDGER_AUDIENCES,
  LEDGER_FAILURES,
  MAX_EXPIRE_ROWS,
  MAX_HOLD_MS,
  MAX_PRICE_MICRO,
  RESERVATION_KEY,
  ReserveRequestSchema,
  ReserveResponseSchema,
  SettleRequestSchema,
  SettleResponseSchema,
  SpendResponseSchema,
  TOKENS_PER_MESSAGE,
  isFreeTier,
  worstCaseMicro,
} from "./ledger.ts";
export type {
  BudgetOutcome,
  BudgetRequest,
  ExhaustionPolicy,
  ExpireRequest,
  ExpireResponse,
  GrantRequest,
  GrantResponse,
  LedgerAudience,
  LedgerFailure,
  ReserveRequest,
  ReserveResponse,
  SettleRequest,
  SettleResponse,
  SpendResponse,
  TierPrice,
} from "./ledger.ts";
export { LOG_EVENTS, createLogger, traceIdFromTraceparent } from "./log.ts";
export type { LogEvent, LogFields, Logger } from "./log.ts";
export { HOST_LABEL, REGION_NAME, WRONG_REGION_ACTIONS } from "./regions.ts";
export { warmValidators } from "./warm.ts";
