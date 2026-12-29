// A request's idempotency key (ADR 0028): claimed before admission, then either marked answered
// just before the client's first byte or freed. The rules that need the claim's state run in the
// quota store's scripts (@llm-router/quota/idempotency).
import type { ErrorReason, LogFields, QuotaFailure } from "@llm-router/contracts";
import { countsTowardBreaker } from "@llm-router/quota/errors";
import { claim, free, markAnswered, newClaim } from "@llm-router/quota/idempotency";
import type { QuotaDeps } from "./pipeline.ts";

// How long a claim waits for its answer to start: the retry window, the last attempt's limit
// (first content for a stream, the whole answer otherwise) and a little more.
const STREAM_CLAIM_MS = 90_000;
const COMPLETE_CLAIM_MS = 150_000;
const IN_PROGRESS_RETRY_AFTER_S = 5;
const UNAVAILABLE_RETRY_AFTER_S = 2;

export type KeyedRequest = {
  tenant: string;
  clientKey: string; // checked with isIdempotencyKey
  body: string; // as the client sent it
  stream: boolean;
  log: Pick<LogFields, "requestId"> & Partial<LogFields>;
};

export type HeldKey = {
  // The answer has started. If the store does not learn it, the claim runs out as unknown.
  answered: () => void;
  // The request is over. Frees the key, unless its answer had started.
  finished: () => void;
};

export type KeyClaim =
  { ok: true; held: HeldKey } | { ok: false; reason: ErrorReason; retryAfterS?: number };

export async function claimKey(quota: QuotaDeps, request: KeyedRequest): Promise<KeyClaim> {
  const { tenant, clientKey, body, log } = request;
  const logFailure = (quotaFailure: QuotaFailure | undefined): void => {
    if (quotaFailure === undefined) return;
    quota.log.error({ ...log, event: "quota_store_unavailable", quotaFailure });
  };
  const unavailable: KeyClaim = {
    ok: false,
    reason: "IDEMPOTENCY_UNAVAILABLE",
    retryAfterS: UNAVAILABLE_RETRY_AFTER_S,
  };

  const breaker = quota.breaker();
  if (breaker.allow() === "open") {
    quota.log.error({ ...log, event: "quota_breaker_open" });
    return unavailable;
  }
  const wanted = await newClaim(tenant, clientKey, body, crypto.randomUUID());
  const result = claim(quota.open, wanted, request.stream ? STREAM_CLAIM_MS : COMPLETE_CLAIM_MS);
  if (!result.ok && result.reason === "STORE_UNAVAILABLE") {
    logFailure(result.failure);
    if (countsTowardBreaker(result.failure) && breaker.failure()) {
      quota.log.error({ ...log, event: "quota_breaker_open" });
    }
    return unavailable;
  }
  if (breaker.success()) quota.log.info({ ...log, event: "quota_breaker_closed" });
  if (!result.ok) {
    if (result.reason !== "IDEMPOTENCY_IN_PROGRESS") return { ok: false, reason: result.reason };
    return { ok: false, reason: result.reason, retryAfterS: IN_PROGRESS_RETRY_AFTER_S };
  }

  let started = false;
  return {
    ok: true,
    held: {
      answered: () => {
        started = true;
        logFailure(markAnswered(quota.open, wanted));
      },
      finished: () => {
        if (!started) logFailure(free(quota.open, wanted));
      },
    },
  };
}
