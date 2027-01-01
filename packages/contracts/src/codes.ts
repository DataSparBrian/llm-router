export const HEADER = {
  requestId: "x-request-id",
  tier: "x-llm-router-tier",
  reason: "x-llm-router-reason",
  lane: "x-llm-router-lane",
  // A client's session (M6 plan D6): opaque, never echoed; the router stores only a hash.
  session: "x-llm-router-session",
  // The gateway's class of a failed provider call (M6 plan D2): server, rate, connect, timeout or
  // client. Router-internal: the router reads it and does not pass it on.
  upstream: "x-llm-router-upstream",
  // Request fields the serving tier's provider refuses and the gateway left out (ADR 0027).
  dropped: "x-llm-router-dropped",
  // Router to gateway: "refuse" when the tenant wants a refusal instead of dropped fields.
  unsupported: "x-llm-router-unsupported",
  // The client's key for one answer (ADR 0028). Never echoed or logged.
  idempotencyKey: "idempotency-key",
} as const;

// Request ids are echoed in headers and logs, so only this shape is ever accepted.
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

export function isValidRequestId(value: string): boolean {
  return REQUEST_ID_PATTERN.test(value);
}

// edge: the proxy in front of a region's routers (ADR 0031). A client cannot tell its answers from the
// router's, so the router's OpenAPI file lists both.
export type App = "router" | "edge" | "gateway" | "ledger" | "classifier";

type ReasonRow = {
  status: number;
  message: string;
  emittedBy: readonly App[];
  passedThroughBy: readonly App[];
};

// The single source for status codes and reasons. Both OpenAPI files are checked against it.
export const REASONS = {
  // How decide chose the tier (M6, ADR 0024).
  POLICY_CHEAPEST: {
    status: 200,
    message: "Routed to the cheapest allowed tier.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  POLICY_CAPABLE: {
    status: 200,
    message: "Routed to the most capable allowed tier.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  POLICY_TENANT_ORDER: {
    status: 200,
    message: "Routed by the tenant's tier order.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  SESSION_PIN: {
    status: 200,
    message: "Routed to the session's pinned tier.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  // The first tier failed before its answer started, and another one served (M7, ADR 0026).
  MOVED_AFTER_FAILURE: {
    status: 200,
    message: "Served by another tier after the first one failed.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  FORWARDED: {
    status: 200,
    message: "Forwarded to the provider.",
    emittedBy: ["gateway"],
    passedThroughBy: [],
  },
  INVALID_REQUEST: {
    status: 400,
    message:
      "The request is malformed, or its body is not valid JSON or does not match the schema.",
    emittedBy: ["router", "edge", "gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  // The tier's provider cannot take this request; it was not called (M7, ADR 0027).
  UNSUPPORTED_REQUEST: {
    status: 400,
    message: "The chosen tier's provider does not support this request.",
    emittedBy: ["gateway"],
    passedThroughBy: ["router"],
  },
  NOT_FOUND: {
    status: 404,
    message: "No route matches this path.",
    emittedBy: ["router", "edge", "gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  UNKNOWN_TIER: {
    status: 404,
    message: "The requested tier is not configured.",
    emittedBy: ["gateway"],
    passedThroughBy: [],
  },
  METHOD_NOT_ALLOWED: {
    status: 405,
    message: "This method is not allowed on this path.",
    emittedBy: ["router", "gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  // The request's hostname is not one of this region, or not the token's tenant's (ADR 0031).
  MISDIRECTED_REQUEST: {
    status: 421,
    message: "This hostname does not belong to this region or to the token's tenant.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  // A proxy in front sent the request as TLS early data, which can be replayed (ADR 0009).
  EARLY_DATA_REFUSED: {
    status: 425,
    message: "Requests are not accepted as TLS early data. Send it again on the open connection.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  BODY_TOO_LARGE: {
    status: 413,
    message: "The request body exceeds the size limit.",
    emittedBy: ["router", "gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  CONFIG_INVALID: {
    status: 500,
    message: "The service configuration is missing or invalid.",
    emittedBy: ["router", "gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  INTERNAL_ERROR: {
    status: 500,
    message: "An unexpected error occurred.",
    emittedBy: ["router", "gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  UPSTREAM_ERROR: {
    status: 502,
    message: "The model provider failed to answer correctly.",
    emittedBy: ["gateway"],
    passedThroughBy: ["router"],
  },
  GATEWAY_UNAVAILABLE: {
    status: 502,
    message: "The provider gateway could not be reached in time.",
    emittedBy: ["router", "edge"],
    passedThroughBy: [],
  },
  GATEWAY_ERROR: {
    status: 502,
    message: "The provider gateway returned an unexpected error.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  AUTH_REQUIRED: {
    status: 401,
    message: "A bearer token is required.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  TOKEN_INVALID: {
    status: 401,
    message: "The bearer token is not valid.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  ASSERTION_INVALID: {
    status: 401,
    message: "The request is not signed with an accepted key.",
    emittedBy: ["gateway", "ledger", "classifier"],
    passedThroughBy: [],
  },
  INSUFFICIENT_SCOPE: {
    status: 403,
    message: "The token does not grant access to this operation.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  AUTH_UNAVAILABLE: {
    status: 503,
    message: "Token verification is temporarily unavailable.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  NO_ALLOWED_TIER: {
    status: 503,
    message: "No tier is allowed for this request.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  NO_TIER_AT_MIN: {
    status: 503,
    message: "No tier allowed for this request is at or above the tenant's minimum tier.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  NO_HEALTHY_TIER: {
    status: 503,
    message: "No suitable tier is healthy right now. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  RATE_LIMITED: {
    status: 429,
    message: "The tenant's rate or concurrency limit was reached. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  LOAD_SHED: {
    status: 503,
    message: "The site or the chosen tier is full for this lane. Retry after the given delay.",
    emittedBy: ["router", "edge"],
    passedThroughBy: [],
  },
  // No router of the region can be reached (ADR 0034).
  SITE_UNAVAILABLE: {
    status: 503,
    message: "The region cannot serve requests right now. Retry after the given delay.",
    emittedBy: ["edge"],
    passedThroughBy: [],
  },
  QUOTA_UNAVAILABLE: {
    status: 503,
    message: "Admission for this lane is temporarily unavailable. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  // Budgets (M4, ADR 0019). No balance or limit is ever disclosed to clients.
  BUDGET_DOWNGRADED: {
    status: 200,
    message: "Routed to a cheaper tier because the tenant's budget is exhausted.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  BUDGET_EXHAUSTED: {
    status: 402,
    message: "The tenant's budget for this month is exhausted.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  BUDGET_UNAVAILABLE: {
    status: 503,
    message: "The budget ledger is temporarily unavailable. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  RESERVATION_CONFLICT: {
    status: 409,
    message: "This reservation key is already used with another tenant or amount.",
    emittedBy: ["ledger"],
    passedThroughBy: [],
  },
  MONTH_CLOSED: {
    status: 409,
    message: "Grants are not accepted for this month.",
    emittedBy: ["ledger"],
    passedThroughBy: [],
  },
  LEDGER_UNAVAILABLE: {
    status: 503,
    message: "The ledger's database is unavailable.",
    emittedBy: ["ledger"],
    passedThroughBy: [],
  },
  // Only from a regional ledger, which is healthy itself (ADR 0033).
  GRANT_UNAVAILABLE: {
    status: 503,
    message: "The region needs a new grant, and the global ledger did not give one in time.",
    emittedBy: ["ledger"],
    passedThroughBy: [],
  },
  // Idempotency keys (M7, ADR 0028). No answer is stored, so a repeat never gets the first one.
  IDEMPOTENCY_IN_PROGRESS: {
    status: 409,
    message: "A request with this idempotency key is still running. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  IDEMPOTENCY_ANSWERED: {
    status: 409,
    message: "This idempotency key already got an answer. Use a new key for a new answer.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  IDEMPOTENCY_UNKNOWN: {
    status: 409,
    message:
      "The outcome of the first request with this idempotency key is unknown. Use a new key to ask again.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 422,
    message: "This idempotency key was used with a different request.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  IDEMPOTENCY_UNAVAILABLE: {
    status: 503,
    message: "Idempotency keys cannot be checked right now. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  // Screening (M5, ADR 0020). Only for tenants whose safety action is block; no reply says which
  // detector matched or what text it matched.
  SAFETY_BLOCKED: {
    status: 403,
    message: "The request was refused by the tenant's safety policy.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  TEXT_TOO_LARGE_TO_SCREEN: {
    status: 413,
    message: "The request's text is too large to screen.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  SCREENING_UNAVAILABLE: {
    status: 503,
    message: "The request could not be screened. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  // The classifier service's model server could not answer (ADR 0021). The router logs it as a
  // modelFailure and never passes it to a client.
  MODEL_UNAVAILABLE: {
    status: 503,
    message: "The model server could not be reached or did not answer correctly.",
    emittedBy: ["classifier"],
    passedThroughBy: [],
  },
} as const satisfies Record<string, ReasonRow>;

export type ReasonCode = keyof typeof REASONS;

// Reasons whose status is an error (400 or above). Success reasons cannot build an error body.
export type ErrorReason = {
  [K in ReasonCode]: (typeof REASONS)[K]["status"] extends 200 ? never : K;
}[ReasonCode];

export function isReasonCode(value: unknown): value is ReasonCode {
  return typeof value === "string" && Object.hasOwn(REASONS, value);
}

export function safeRequestId(requestId: string): string {
  return isValidRequestId(requestId) ? requestId : "invalid";
}

export function errorBody(reason: ErrorReason, requestId: string) {
  return {
    error: { code: reason, message: REASONS[reason].message, request_id: safeRequestId(requestId) },
  };
}

// The SSE event that ends a stream which failed after it started: the same error object as an
// error response body, so clients parse one shape.
export function sseErrorEvent(reason: ErrorReason, requestId: string): string {
  return `data: ${JSON.stringify(errorBody(reason, requestId))}\n\n`;
}

export function errorResponse(
  reason: ErrorReason,
  requestId: string,
  options: { allow?: string; wwwAuthenticate?: string; retryAfterS?: number } = {},
): Response {
  const row = REASONS[reason];
  if (row.status < 400) throw new Error(`${reason} is not an error reason`);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [HEADER.requestId]: safeRequestId(requestId),
    [HEADER.reason]: reason,
  };
  if (options.allow !== undefined) headers.allow = options.allow;
  if (options.wwwAuthenticate !== undefined) headers["www-authenticate"] = options.wwwAuthenticate;
  if (options.retryAfterS !== undefined) headers["retry-after"] = String(options.retryAfterS);
  return new Response(JSON.stringify(errorBody(reason, requestId)), {
    status: row.status,
    headers,
  });
}
