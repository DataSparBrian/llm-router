# ADR 0028: An idempotency key allows one started answer; no answer is stored

Status: Accepted
Date: 2026-12-29
Details: ADR 0008. Settles: D5 of the M7 plan, `docs/plans/2026-12-29-m7-provider-gateway.md`.

## Context

A client that loses its connection cannot tell whether its request was answered, and repeating it may pay for a second answer. Providers document no idempotency keys for inference, so the router has to provide them. The [`Idempotency-Key` draft](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html) (not an RFC) expects a repeat to get the first result. That would mean keeping model output at rest, which needs encryption, residency rules and output checks this system does not have yet (M8, M9).

## Decision

1. **Promise.** At most one started answer per tenant, key and region, best effort. It prevents duplicates and retry storms; it is not a billing guarantee.
2. **Header.** `Idempotency-Key`, 1 to 64 characters of `[A-Za-z0-9._-]`; anything else is 400. A request without it makes no extra store call.
3. **Store.** The regional quota Redis (ADR 0018) holds `idem:` and a hash of tenant and key, with the body's hash, a state and the owner's slot id. Never the key or any text. Only the owner can change its claim.
4. **States.** A new key is claimed as in progress, before admission, for 90 s (`stream: true`) or 150 s (`stream: false`). It becomes answered just before the client's first byte and is kept for 24 h. A refusal, or a failure before the answer started, frees it. A claim that runs out without a result becomes unknown for 24 h, because an answer may have been paid for.
5. **Repeats.** In progress: 409 `IDEMPOTENCY_IN_PROGRESS` with `Retry-After: 5`. Answered: 409 `IDEMPOTENCY_ANSWERED`. Unknown: 409 `IDEMPOTENCY_UNKNOWN`. Another body: 422 `IDEMPOTENCY_KEY_REUSED`.
6. **Store unavailable:** 503 `IDEMPOTENCY_UNAVAILABLE`, because the client asked for a guarantee the router cannot give. Requests without a key follow ADR 0018 as before.

## Consequences

- A client that lost its answer cannot get it back. It learns that the answer was paid for, and a new key buys another.
- A Redis failover can lose claims, and another region does not see them.
- Storing answers for replay stays possible later without changing the header or the reason codes.
