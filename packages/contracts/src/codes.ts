export const HEADER = {
  requestId: "x-request-id",
  tier: "x-llm-router-tier",
  reason: "x-llm-router-reason",
} as const;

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
    emittedBy: ["router"],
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
  NO_ALLOWED_TIER: {
    status: 503,
    message: "No tier is allowed for this request.",
    emittedBy: ["router"],
    passedThroughBy: [],
  },
} as const satisfies Record<string, ReasonRow>;

export type ReasonCode = keyof typeof REASONS;

export function errorBody(reason: ReasonCode, requestId: string) {
  return { error: { code: reason, message: REASONS[reason].message, request_id: requestId } };
}

export function errorResponse(reason: ReasonCode, requestId: string): Response {
  return new Response(JSON.stringify(errorBody(reason, requestId)), {
    status: REASONS[reason].status,
    headers: {
      "content-type": "application/json",
      [HEADER.requestId]: requestId,
      [HEADER.reason]: reason,
    },
  });
}
