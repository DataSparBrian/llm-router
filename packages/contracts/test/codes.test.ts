import { describe, expect, test } from "vitest";
import { HEADER, REASONS, errorResponse, type ReasonCode } from "../src/codes.ts";

describe("reason codes", () => {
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

  test("every reason has a status, a fixed message and at least one app", () => {
    for (const [code, row] of Object.entries(REASONS)) {
      expect(row.status, code).toBeGreaterThanOrEqual(200);
      expect(row.message.length, code).toBeGreaterThan(0);
      expect(row.emittedBy.length, code).toBeGreaterThan(0);
    }
  });

  test("the table matches the plan", () => {
    const statuses = Object.fromEntries(
      Object.entries(REASONS).map(([code, row]) => [code, row.status]),
    );
    expect(statuses).toEqual({
      STUB_DEFAULT_TIER: 200,
      INVALID_REQUEST: 400,
      NOT_FOUND: 404,
      UNKNOWN_TIER: 404,
      METHOD_NOT_ALLOWED: 405,
      BODY_TOO_LARGE: 413,
      CONFIG_INVALID: 500,
      INTERNAL_ERROR: 500,
      UPSTREAM_ERROR: 502,
      GATEWAY_UNAVAILABLE: 502,
      GATEWAY_ERROR: 502,
      NO_ALLOWED_TIER: 503,
    } satisfies Record<ReasonCode, number>);
  });
});
