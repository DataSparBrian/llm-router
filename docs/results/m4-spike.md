# M4 spike: PostgreSQL from Spin — latency, connections and failure timing

Date: 2026-12-16. Plan: `docs/plans/2026-12-16-m4-budget-ledger.md`, Task 1. Measured on a dedicated test machine with Spin 4.3.1, `@spinframework/spin-postgres` 2.0.0 and `postgres:17.12` (pinned by digest), PostgreSQL in Docker on the same machine without TLS. The spike code was throwaway and is not merged.

Setup: a Spin component standing in for the router calls a second Spin component (the ledger stand-in) over HTTP with an ADR 0016 HMAC assertion; the ledger verifies it and calls one `SECURITY DEFINER` function, a conditional `UPDATE … RETURNING` on one row, as a role with `statement_timeout` 200 ms and `lock_timeout` 100 ms.

## Result

**The reserve path misses its 6 ms budget.** It adds 12–13 ms at p95 at 50 req/s and 9–11 ms at 200 req/s (the machine is busier, so less time is lost to idle CPU). With the router's M3 figure of 15.70 ms, a paid request with a budget would land at about 27–29 ms against the 25 ms target. No optimisation tried in the spike closes the gap; the costs are spread over five steps of 1–3 ms each. This is an owner decision (plan Task 7's stop condition, met early); see "Open decision".

Everything else the ledger design depends on holds: Spin pools PostgreSQL connections, `bigint` round-trips exactly, SQLSTATEs reach the guest, lock waits are bounded, and settle completes when it is awaited before the stream closes.

## Latency

Whole reserve path as the router stand-in sees it, and its parts as each component reports them (ms, median/p95):

| Load | Client total | Router stand-in's call | Sign assertion | Verify assertion | Open connection | Function call | Rest: HTTP hop and instance start |
|---|---|---|---|---|---|---|---|
| 200 sequential | — | 7.28 / 8.69 | — | 1.75 / 1.87 | 0.77 / 1.27 | 2.08 / 3.06 | ≈ 2.7 (median, includes signing) |
| 50 req/s, 20 s | 11.49 / 14.48 | 9.67 / 12.58 | 1.23 / 1.84 | 1.24 / 1.93 | 1.65 / 3.08 | 3.22 / 5.17 | ≈ 2.3 (median) |
| 200 req/s, 20 s | 8.77 / 10.92 | 7.44 / 9.33 | 1.13 / 1.86 | 1.22 / 1.94 | 0.94 / 1.45 | 2.36 / 3.44 | ≈ 1.8 (median) |

The same path under k6 (client-side, p95): reserve 13.63 ms against a no-op 1.70 ms at 50 req/s; 10.21 ms against 1.21 ms at 200 req/s; 11.77 ms at 800 req/s.

What was tried, and why none of it closes the gap:

- **`synchronous_commit = off` for reserves:** no change (50 req/s p95 13.65 against 13.63 ms; sequential function call 2.07 against 2.08 ms median). The commit wait is not the cost, so reserves stay synchronous.
- **The ledger as a private component in the router's Spin app** (service chaining to `ledger.spin.internal`, no network listener): no change (9.34/12.11 against 9.67/12.58 ms at 50 req/s). Spin still starts a new instance of the callee per call; the hop's cost is the instance, not the socket.
- **HMAC on both sides** costs about 2.5 ms at the median (WebCrypto key import and sign per instance, since nothing survives between requests).

## Connections

- Spin keeps a pool of PostgreSQL connections per host process: 50 req/s for 30 s opened no new connections after warm-up; 800 req/s for 10 s opened 13 (14 backends in all). **No pooler is needed for connection churn.**
- `connect_timeout` in the address is honoured for new connections (1 s against a black-holed address: 1.01 s).

## Types and errors

- `bigint` round-trips exactly, including 2⁵³ + 1.
- A `uuid` column comes back as an unsupported type (null). Reservation keys are passed and stored as `text` with a format check in SQL.
- The SQLSTATE and message reach the guest inside the `query-failed` error's text; the ledger maps them by code.

## Failure timing

| Case | Ledger direct to PostgreSQL | Ledger through an Envoy TCP proxy (`idle_timeout` 0.5 s, `connect_timeout` 0.25 s) |
|---|---|---|
| Function waiting on a row lock | 503 at ~103 ms (`lock_timeout`) | — |
| PostgreSQL stopped | `connection-failed` in ~5 ms | — |
| PostgreSQL paused (`SIGSTOP`), pooled connections open | **No bound: 40 s and more**, even with `connect_timeout=1`, because a pooled connection has no query timeout and a frozen server never applies `statement_timeout` | 503 in 0.5–1.0 s; recovers on resume (next call 22 ms) |
| PostgreSQL cut off the network | **No bound** without `connect_timeout`; 1.01 s with it for new connections | 503 in 0.5 s, then ~4 ms; recovers on reconnect (next call 19 ms) |

The router never waits longer than its `ledger_timeout_ms` (300 ms) in any case, so clients are bounded either way. The unbounded cases leave ledger instances hanging, which is a resource leak under load. **Decision (technical, D9):** each ledger reaches its database through an Envoy TCP proxy on loopback with `idle_timeout` 0.5 s and `connect_timeout` 0.25 s, the same pinned Envoy image M3 already uses, so no new image. It adds about 1 ms at p95 (14.64 against 13.63 ms at 50 req/s).

## Settle and abandoned calls

- **Settle awaited after the last event, before the stream closes:** completes; it delays the end of the stream by about 21 ms (0.131 s against 0.110 s for the whole stream).
- **A call started after the stream closed:** never completed. Settle must be awaited before close, as plan D6 already says.
- **A caller that gives up:** the callee finished its work every time (10 of 10 calls the caller abandoned after 20 ms still ran to completion). A reserve the router timed out on can therefore still land after the router's cancel. **Decision (technical, D7):** a cancel for a key the ledger has not seen writes a tombstone, and a later reserve with that key is refused, so the order of a late reserve and its cancel does not matter.

No secret appeared in any log.

## Open decision

The 25 ms router target and the ledger together. Options, with the figures above:

| Option | Paid requests with a budget, router-added p95 | Cost |
|---|---|---|
| Keep the design; raise the target for paid requests with a budget to 30 ms (free tiers keep 25 ms) | ≈ 27–29 ms | None; the ledger stays a separate service (ADR 0003) |
| Router calls the regional database's functions directly; the ledger service keeps refill, admin and expiry | ≈ 22–24 ms (estimated: removes the hop and both HMAC steps, about 5 ms) | ADR 0003 amended; the router holds a database credential limited to `EXECUTE` on reserve, settle and cancel |
| Keep 25 ms for every request | Not met | Task 7 fails its gate |
