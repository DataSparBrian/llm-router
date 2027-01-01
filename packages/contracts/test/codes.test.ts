import { describe, expect, it, test } from "vitest";
import {
  HEADER,
  REASONS,
  REQUEST_ID_PATTERN,
  errorBody,
  errorResponse,
  sseErrorEvent,
  type ReasonCode,
} from "../src/codes.ts";

describe("reason codes", () => {
  test("auth errors can carry WWW-Authenticate and Retry-After", () => {
    const requestId = "req-12345678";
    const denied = errorResponse("TOKEN_INVALID", requestId, {
      wwwAuthenticate: 'Bearer error="invalid_token"',
    });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    const unavailable = errorResponse("AUTH_UNAVAILABLE", requestId, { retryAfterS: 2 });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("retry-after")).toBe("2");
  });

  test("quota refusals carry Retry-After and disclose no limits", async () => {
    const limited = errorResponse("RATE_LIMITED", "req-abcdefgh", { retryAfterS: 7 });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    const shed = errorResponse("LOAD_SHED", "req-12345678", { retryAfterS: 5 });
    expect(shed.status).toBe(503);
    expect(shed.headers.get("retry-after")).toBe("5");
    const body = JSON.stringify(await limited.json());
    expect(body).not.toMatch(/[0-9]{2,}/u);
  });

  test("errorResponse builds the fixed status, headers and body", async () => {
    const response = errorResponse("UPSTREAM_ERROR", "req-12345678");
    expect(response.status).toBe(502);
    expect(response.headers.get(HEADER.requestId)).toBe("req-12345678");
    expect(response.headers.get(HEADER.reason)).toBe("UPSTREAM_ERROR");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({
      error: {
        code: "UPSTREAM_ERROR",
        message: REASONS.UPSTREAM_ERROR.message,
        request_id: "req-12345678",
      },
    });
  });

  test("405 responses can carry the Allow header (RFC 9110)", () => {
    const response = errorResponse("METHOD_NOT_ALLOWED", "req-12345678", { allow: "POST" });
    expect(response.headers.get("allow")).toBe("POST");
  });

  test("an invalid request id is replaced instead of crashing or being echoed", async () => {
    const response = errorResponse("INTERNAL_ERROR", "bad\nid");
    expect(response.headers.get(HEADER.requestId)).toBe("invalid");
    const body = (await response.json()) as { error: { request_id: string } };
    expect(body.error.request_id).toBe("invalid");
    expect(REQUEST_ID_PATTERN.test("req-12345678")).toBe(true);
  });

  test("success reasons cannot be turned into error responses", () => {
    // @ts-expect-error: POLICY_CHEAPEST is a 200 reason, not an error
    expect(() => errorResponse("POLICY_CHEAPEST", "req-12345678")).toThrow();
  });

  test("every reason has a status, a fixed message and at least one app", () => {
    for (const [code, row] of Object.entries(REASONS)) {
      expect(row.status, code).toBeGreaterThanOrEqual(200);
      expect(row.message.length, code).toBeGreaterThan(0);
      expect(row.emittedBy.length, code).toBeGreaterThan(0);
    }
  });

  test("the table matches the plan: status, emitter and pass-through", () => {
    const table = Object.fromEntries(
      Object.entries(REASONS).map(([code, row]) => [
        code,
        [row.status, [...row.emittedBy].join("+"), [...row.passedThroughBy].join("+")],
      ]),
    );
    expect(table).toEqual({
      FORWARDED: [200, "gateway", ""],
      INVALID_REQUEST: [400, "router+edge+gateway+ledger+classifier", ""],
      NOT_FOUND: [404, "router+edge+gateway+ledger+classifier", ""],
      UNKNOWN_TIER: [404, "gateway", ""],
      METHOD_NOT_ALLOWED: [405, "router+gateway+ledger+classifier", ""],
      MISDIRECTED_REQUEST: [421, "router", ""],
      EARLY_DATA_REFUSED: [425, "router", ""],
      BODY_TOO_LARGE: [413, "router+gateway+ledger+classifier", ""],
      CONFIG_INVALID: [500, "router+gateway+ledger+classifier", ""],
      INTERNAL_ERROR: [500, "router+gateway+ledger+classifier", ""],
      UPSTREAM_ERROR: [502, "gateway", "router"],
      GATEWAY_UNAVAILABLE: [502, "router+edge", ""],
      GATEWAY_ERROR: [502, "router", ""],
      AUTH_REQUIRED: [401, "router", ""],
      TOKEN_INVALID: [401, "router", ""],
      ASSERTION_INVALID: [401, "gateway+ledger+classifier", ""],
      INSUFFICIENT_SCOPE: [403, "router", ""],
      AUTH_UNAVAILABLE: [503, "router", ""],
      NO_ALLOWED_TIER: [503, "router", ""],
      NO_TIER_AT_MIN: [503, "router", ""],
      NO_HEALTHY_TIER: [503, "router", ""],
      POLICY_CHEAPEST: [200, "router", ""],
      POLICY_CAPABLE: [200, "router", ""],
      POLICY_TENANT_ORDER: [200, "router", ""],
      SESSION_PIN: [200, "router", ""],
      MOVED_AFTER_FAILURE: [200, "router", ""],
      UNSUPPORTED_REQUEST: [400, "gateway", "router"],
      IDEMPOTENCY_IN_PROGRESS: [409, "router", ""],
      IDEMPOTENCY_ANSWERED: [409, "router", ""],
      IDEMPOTENCY_UNKNOWN: [409, "router", ""],
      IDEMPOTENCY_KEY_REUSED: [422, "router", ""],
      IDEMPOTENCY_UNAVAILABLE: [503, "router", ""],
      RATE_LIMITED: [429, "router", ""],
      LOAD_SHED: [503, "router+edge", ""],
      SITE_UNAVAILABLE: [503, "edge", ""],
      QUOTA_UNAVAILABLE: [503, "router", ""],
      BUDGET_DOWNGRADED: [200, "router", ""],
      BUDGET_EXHAUSTED: [402, "router", ""],
      BUDGET_UNAVAILABLE: [503, "router", ""],
      RESERVATION_CONFLICT: [409, "ledger", ""],
      MONTH_CLOSED: [409, "ledger", ""],
      LEDGER_UNAVAILABLE: [503, "ledger", ""],
      GRANT_UNAVAILABLE: [503, "ledger", ""],
      SAFETY_BLOCKED: [403, "router", ""],
      TEXT_TOO_LARGE_TO_SCREEN: [413, "router", ""],
      SCREENING_UNAVAILABLE: [503, "router", ""],
      MODEL_UNAVAILABLE: [503, "classifier", ""],
    } satisfies Record<ReasonCode, unknown>);
  });
});

describe("sseErrorEvent", () => {
  it("is one SSE data event carrying the error body", () => {
    expect(sseErrorEvent("UPSTREAM_ERROR", "req-12345678")).toBe(
      `data: ${JSON.stringify(errorBody("UPSTREAM_ERROR", "req-12345678"))}\n\n`,
    );
  });

  it("replaces an invalid request id like the error body does", () => {
    expect(sseErrorEvent("GATEWAY_UNAVAILABLE", "bad id")).toContain('"request_id":"invalid"');
  });
});
