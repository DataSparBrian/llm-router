export const HEADER = {
  requestId: "x-request-id",
  tier: "x-llm-router-tier",
  reason: "x-llm-router-reason",
  lane: "x-llm-router-lane",
} as const;

// Request ids are echoed in headers and logs, so only this shape is ever accepted.
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

export function isValidRequestId(value: string): boolean {
  return REQUEST_ID_PATTERN.test(value);
}

type App = "router" | "gateway";

type ReasonRow = {
  status: number;
  message: string;
  emittedBy: readonly App[];
  passedThroughBy: readonly App[];
};

// The single source for status codes and reasons. Both OpenAPI files are checked against it.
export const REASONS = {
  STUB_DEFAULT_TIER: {
    status: 200,
    message: "Routed to the default tier.",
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
    message: "The request body is not valid JSON or does not match the schema.",
    emittedBy: ["router", "gateway"],
    passedThroughBy: [],
  },
  NOT_FOUND: {
    status: 404,
    message: "No route matches this path.",
    emittedBy: ["router", "gateway"],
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
    emittedBy: ["router", "gateway"],
    passedThroughBy: [],
  },
  BODY_TOO_LARGE: {
    status: 413,
    message: "The request body exceeds the size limit.",
    emittedBy: ["router", "gateway"],
    passedThroughBy: [],
  },
  CONFIG_INVALID: {
    status: 500,
    message: "The service configuration is missing or invalid.",
    emittedBy: ["router", "gateway"],
    passedThroughBy: [],
  },
  INTERNAL_ERROR: {
    status: 500,
    message: "An unexpected error occurred.",
    emittedBy: ["router", "gateway"],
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
    emittedBy: ["router"],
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
    message: "The request was not signed by the router.",
    emittedBy: ["gateway"],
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
  RATE_LIMITED: {
    status: 429,
    message: "The tenant's rate or concurrency limit was reached. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  LOAD_SHED: {
    status: 503,
    message: "The site is shedding load for this lane. Retry after the given delay.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
  QUOTA_UNAVAILABLE: {
    status: 503,
    message: "Admission for this lane is temporarily unavailable. Retry after the given delay.",
    emittedBy: ["router"],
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
