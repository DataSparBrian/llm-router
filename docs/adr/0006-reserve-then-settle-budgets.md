# ADR 0006: Reserve then settle budgets

Status: Accepted; the store is chosen in ADR 0019
Date: 2026-12-15

## Context

Per-tenant and per-project budgets must not be overspent by concurrent requests, and the real cost is known only after a call.

## Decision

Before a call, reserve the worst-case cost from the budget ledger; after it, settle the actual cost and release the rest. Amounts are integer micro-units. Regions lease budget slices from the global ledger. When a budget is exhausted, the tenant's policy applies: downgrade, stop, or bill overage. Unsettled reservations expire.

## Consequences

No overspend under concurrency. Requires a consistent ledger store; its choice is made in M4. A ledger outage fails closed for paid tiers.
