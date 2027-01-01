# ADR 0033: A failed grant is not the regional ledger's failure

Status: Accepted
Date: 2027-01-01
Amends: ADR 0019 (the meaning of its 503, and the time limits in decision 7)

## Context

A regional ledger reserves money from its lease, and asks the global ledger for a grant only when the lease is short (ADR 0019). When the grant failed, it answered 503 `LEDGER_UNAVAILABLE`, the same as when its own database was down. The router counted that toward its ledger breaker, so three requests of one tenant that needed a grant stopped every paying tenant in the region, also those whose lease had money. No money was at risk, because the refusals fail closed, but ADR 0019 meant the opposite: a region keeps serving from its leases.

The time limit for a grant, 150 ms, was also too short for two regions far apart. In a trial with added distance, the first grant failed at a round trip of 70 ms and every grant at 100 ms. A new connection needs one round trip for TCP, one for TLS 1.3 (two for TLS 1.2) and one for the request.

## Decision

1. **A reason of its own.** When the grant fails, for whatever cause, the regional ledger answers 503 `GRANT_UNAVAILABLE` with `Retry-After: 2`. `LEDGER_UNAVAILABLE` now only means its own database.
2. **The router treats it as an answer.** It refuses that request 503 `BUDGET_UNAVAILABLE` as before and logs `ledgerFailure` `grant`. For the breaker it is a success, because the regional ledger answered. Otherwise a breaker that is testing whether the ledger is back would stay open for as long as the global ledger is down.
3. **The grant's limit** (`global_timeout_ms`) is 400 ms, counted from the arrival of the reserve, so a slow database leaves less time for the grant and the router still gets its answer in time. Rule: at least four round trips to the global ledger plus 50 ms, which is three for a grant on a new connection and one to spare.
4. **The router's limit** (`ledger_timeout_ms`) is 800 ms. Rule: the grant's limit plus 400 ms: up to 200 ms for a database statement after a late grant, and as much for the way there and back on a busy machine. With 20 refusals at once on a full 4-core machine, the router waited up to 593 ms. If the router gives up first, the failure looks like the regional ledger's, and the fault above is back.

## Rejected

- **A second breaker in the regional ledger for the global one.** It would refuse tenants that need a grant faster, at the price of state in another store. Their requests now fail within 1 s and disturb nobody.
- **A router limit of 600 ms**, as the M10 plan had it. On that machine it was sometimes passed, by refusals and by the first grants of 20 requests at once.
- **Larger grants, so that they are needed less often.** That moves money to a region that may not use it (ADR 0019, decision 5) and does not help a tenant's first request of the month.

## Consequences

- By rule 3 the defaults suit round trips up to about 85 ms. At 100 ms a first grant takes about 300 ms and still fits, with less to spare. An operator with more distance raises both limits.
- When many tenants need their first grant in the same second, as at the turn of the month, those that a busy machine cannot grant within 400 ms are refused with `Retry-After` and served on the retry. On one 4-core machine that runs the whole stack this begins at fewer than 20 at once.
- A frozen regional ledger holds a request for up to 1.1 s (800 ms, then up to 300 ms to cancel) instead of 0.6 s, until the breaker opens.
- While the global ledger is down, a tenant without money left in the region waits up to 0.4 s for each refusal.
- The router understands an older ledger's `LEDGER_UNAVAILABLE`, and an older router counts `GRANT_UNAVAILABLE` as an outage, as before. Either may be upgraded first, but upgrade the router first to keep its limit above the ledger's.
