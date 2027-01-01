# ADR 0019: The budget ledger is PostgreSQL behind a ledger service, with regional leases

Status: Accepted; extended by the M6 plan, Task 0b (a grant reply says what the global ledger has left; at 0 a region stops asking for 5 seconds); what a failed request is charged is set by ADR 0026; the 35 ms target superseded by ADR 0029; what a failed grant means, and the router's 300 ms limit, changed by ADR 0033
Date: 2026-12-17
Settles: the ledger store left open by ADR 0006

## Context

ADR 0006 decided to reserve each paid request's worst-case cost before the call and settle the actual cost after it, with regions leasing slices of a tenant's budget from a global ledger. It left the store open. The store must never let concurrent requests spend the same money, must survive restarts, and must sit on the paid path of every request without adding much latency. On Spin every request is a new instance (ADR 0018), so nothing can be kept in the router's memory.

The M4 spike (`docs/results/m4-spike.md`) measured PostgreSQL from Spin: connections are pooled by the host, `bigint` is exact, lock waits are bounded by `lock_timeout`, and a reserve through a separate ledger service costs 12–13 ms at p95.

## Decision

1. **Store.** PostgreSQL, one database per ledger: a global ledger and one regional ledger per region. Every balance change is a single call to a SQL function that runs as one transaction, so a reservation either happens whole or not at all. Amounts are integer micro-units (10⁻⁶ of the currency unit) in `bigint`, checked as safe integers on the wire. (M4 plan D1, D5.)
2. **Service.** The ledger is its own Spin app with two roles, `regional` and `global` (ADR 0003: its state, secrets and failure differ from the router's). The router calls only its own region's ledger; regional ledgers call only the global ledger; databases never call each other.
3. **Budgets.** A tenant has a monthly allowance in micro-units (calendar month, UTC, no rollover) and an exhaustion policy: `stop` (default), `downgrade` or `overage` with a required cap. Both live in the global ledger's database and are set through a signed admin endpoint, not build-time config. A tenant without a budget has nothing to spend. (D2, D3.)
4. **Reservations.** The router generates a fresh key (`crypto.randomUUID()`) for every reserve; the client's request id is never a key. A repeat with the same key and amount returns the same reservation; anything else with that key is a conflict. Settle and cancel address the key, so a router that gave up on a reserve can still cancel it; a cancel for an unseen key leaves a tombstone, because a reserve the router abandoned can still arrive after its cancel. Unsettled reservations are charged in full by a bounded expiry sweep after their hold time plus 60 s; a late settle replaces that charge with the actual. (D6, D7.)
5. **Leases.** A regional ledger asks the global ledger for more only when a reservation is short. The global ledger sizes each grant: the larger of the shortfall and 5 % of the allowance, but the latter never more than half of what remains, and nothing beyond what remains and replies with the region's running total, which the region adopts and never lowers, so a lost or repeated reply cannot grant twice. The month comes from the regional database's clock; the global ledger accepts its current month, or the previous one in the first 10 minutes after midnight UTC. Leases are not returned early. (D4, D8.)
6. **Authentication.** Every ledger request carries an ADR 0016 HMAC assertion. Each audience has its own keys: `ledger` (router to regional), `ledger-global` (regional to global) and `ledger-admin` (operator). Each ledger's database has its own login role, granted `CONNECT` on that database and `EXECUTE` on its functions only; the functions are `SECURITY DEFINER` with a pinned `search_path`, and the tables belong to a migration role apps never use. (D10.)
7. **Bounded waits.** Login roles run with `statement_timeout` 200 ms and `lock_timeout` 100 ms. Each ledger reaches its database through an Envoy TCP proxy on loopback that drops a connection idle for 0.5 s, because a frozen or unreachable database is not bounded by the timeouts (spike). The router bounds a reserve at 300 ms. (D9.)

```mermaid
sequenceDiagram
    participant R as Router (region-a)
    participant L as Regional ledger (region-a)
    participant G as Global ledger
    R->>L: reserve(key, tenant, worst case)
    alt the region's lease covers it
        L-->>R: reserved
    else short
        L->>G: grant(region-a, tenant, month, shortfall)
        G-->>L: region-a total
        L-->>R: reserved, or exhausted with the tenant's policy
    end
    R->>R: call the provider
    R->>L: settle(key, actual cost)
```

## Consequences

- A second regional dependency joins the paid path. It fails closed: when the ledger cannot answer, requests to priced tiers are refused 503 `BUDGET_UNAVAILABLE`; free tiers never call it.
- It costs 12–13 ms at p95 per paid request (spike), so the router's added-latency target for priced tiers is 35 ms, and 25 ms for free tiers (M4 plan D12; first set at 30 ms, raised after the M4 baseline measured 29.60–30.45 ms).
- Every reserve and settle for one tenant in one region updates the same balance row, so a single busy tenant is limited by that row's lock: one node held 200 requests a second for one tenant and failed at 400, while 20 tenants at 400 ran normally (`docs/results/m4-baseline.md`). Splitting a tenant's regional lease over several rows would lift it; not done in M4.
- Money is held from reserve until settle or sweep. A router crash holds a reservation until the sweep charges it in full; a late settle corrects it.
- At a month's end a small slice can sit unused in one region while another refuses, bounded by that region's unspent lease.
- Each router node's region needs a PostgreSQL database and a ledger service deployed, monitored and backed up with it; the global ledger is one more.
