// The router's calls to its region's ledger (ADR 0019): reserve before the gateway call, settle
// (or cancel, a settle of 0) when the request ends. Every call is signed with an ADR 0016
// assertion (audience `ledger`, the router's region) and bounded by a deadline. Neither throws:
// a failure comes back as one of the ledger failure classes (plan, global constraints).
import {
  ReserveResponseSchema,
  SettleResponseSchema,
  type LedgerFailure,
  type ReserveRequest,
  type ReserveResponse,
  type SettleResponse,
} from "@llm-router/contracts";
import { signedJson, type Signer } from "@llm-router/auth/signed-request";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import type { ZodType } from "zod";

export type LedgerResult<T> = { ok: true; reply: T } | { ok: false; failure: LedgerFailure };

export type LedgerClient = {
  reserve: (request: ReserveRequest, timeoutMs: number) => Promise<LedgerResult<ReserveResponse>>;
  settle: (
    key: string,
    tenant: string,
    actualMicro: number,
    timeoutMs: number,
  ) => Promise<LedgerResult<SettleResponse>>;
};

export type LedgerClientOptions = {
  origin: string;
  signer: Signer;
  fetch: typeof fetch;
  requestId: string;
  nowMs: () => number;
};

// connect, timeout and unavailable count toward the breaker. grant is an answer of a healthy regional
// ledger (ADR 0033); the rest are defects.
export function countsTowardLedgerBreaker(failure: LedgerFailure): boolean {
  return failure === "connect" || failure === "timeout" || failure === "unavailable";
}

async function call<T>(
  options: LedgerClientOptions,
  path: string,
  body: unknown,
  accept: readonly number[],
  schema: ZodType<T>,
  timeoutMs: number,
): Promise<LedgerResult<T>> {
  const attempt = async () => {
    const init = await signedJson(
      "POST",
      path,
      body,
      options.signer,
      options.requestId,
      options.nowMs(),
    );
    const response = await options.fetch(`${options.origin}${path}`, init);
    const reason = response.headers.get("x-llm-router-reason");
    return { status: response.status, reason, text: await response.text() };
  };
  let answer: Awaited<ReturnType<typeof attempt>> | typeof TIMED_OUT;
  try {
    answer = await withDeadline(attempt(), timeoutMs);
  } catch {
    return { ok: false, failure: "connect" };
  }
  if (answer === TIMED_OUT) return { ok: false, failure: "timeout" };
  if (answer.status === 503 && answer.reason === "GRANT_UNAVAILABLE") {
    return { ok: false, failure: "grant" };
  }
  if (answer.status >= 500) return { ok: false, failure: "unavailable" };
  if (answer.status === 401) return { ok: false, failure: "auth" };
  if (answer.status === 409) return { ok: false, failure: "conflict" };
  if (!accept.includes(answer.status)) return { ok: false, failure: "contract" };
  try {
    return { ok: true, reply: schema.parse(JSON.parse(answer.text)) };
  } catch {
    return { ok: false, failure: "contract" };
  }
}

export function ledgerClient(options: LedgerClientOptions): LedgerClient {
  return {
    reserve: (request, timeoutMs) =>
      call(options, "/v1/reservations", request, [200, 201], ReserveResponseSchema, timeoutMs),
    settle: (key, tenant, actualMicro, timeoutMs) =>
      call(
        options,
        `/v1/reservations/${encodeURIComponent(key)}/settle`,
        { tenant, actualMicro },
        [200],
        SettleResponseSchema,
        timeoutMs,
      ),
  };
}
