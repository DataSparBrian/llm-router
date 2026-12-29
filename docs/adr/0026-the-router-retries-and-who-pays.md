# ADR 0026: The router retries before the answer starts, and quick failures are free to the tenant

Status: Accepted
Date: 2026-12-29
Details: ADR 0008. Amends: ADR 0023, decision 2 (when success is counted; which provider errors count). Supersedes: the M4 plan's D6, for requests that got no answer.
Settles: D1, D3, D4, D8 and D9 of the M7 plan, `docs/plans/2026-12-29-m7-provider-gateway.md`, which holds the full retry and charging tables.

## Context

ADR 0008 allows one retry and then another tier, before the first token. It does not say which component retries, which failures qualify, when an answer has started, or who pays for an attempt that produced nothing. Providers document neither idempotent inference calls nor whether a failed call is billed, and Spin cannot cancel a provider call except by ending the app instance that made it. Under M4 D6 a provider's 500 charges the tenant the request's worst-case cost.

## Decision

1. **Only the router retries.** The gateway makes one provider call per request and reports how it failed. The router alone knows the allowed tiers, their health, the slot and the reservation; if both retried, attempts would multiply.
2. **At most three calls:** the chosen tier, the same tier once more after 100 to 400 ms, then one other tier. A new attempt starts only within 15 s of the request's arrival (`retry_window_ms`).
3. **Which failures.** A refused or dropped connection and a 5xx are retried on the same tier, then elsewhere. A 429, a headers timeout, and 401, 402, 403 or 404 (class `account`: our key, account or model name) go straight to another tier. Any other 4xx is the request's own fault and is never retried. A request that is a tier's probe is not repeated on that tier.
4. **Another tier** is the best-ranked one `decide` kept that is healthy, has room under the request's own lane limit, and costs no more for this request than the failed tier. The reservation already covers it, so there is no second ledger call and no tenant is moved to a costlier tier.
5. **The answer has started** at the first chunk with content or a finish reason, at `[DONE]`, or at the comment `: started`, which an adapter sends when the provider begins work it does not show, such as thinking. Until then the router holds at most 64 KiB and sends the client nothing, headers included. For `stream: false` it has started when the provider's 200 headers arrive. After that nothing is retried.
6. **Limits.** First content within 60 s of the gateway's headers; a stream ends 600 s after the request arrived, retries included.
7. **Health.** A tier's breaker counts at most one outcome per request, its last. `account` failures count. Success is counted when the answer starts, not when headers arrive.
8. **Who pays.** With usage, the actual cost. An answer that started without usage costs the serving tier's worst case, at most the reservation. With no answer, the tenant pays nothing if the last attempt failed quickly (error status, refused or dropped connection, no stream headers in 10 s), and the reserved amount once if it ended at the 120 s limit of `stream: false` or the 60 s first-content limit. A router that dies is still charged by the expiry sweep (ADR 0019).

## Consequences

- A provider that fails early costs the client a short delay instead of an error. The client's headers now arrive with the first content.
- The operator absorbs what a provider bills for free failed attempts; the log field `unbilledMicro` states their worst case.
- A late timeout is charged because otherwise a tenant could keep requesting answers too long to finish and leave the operator with the bill.
- A `stream: false` timeout is never retried in practice: it comes after the retry window.
- Two providers can both bill for one request after a timeout. The tenant is charged once.
