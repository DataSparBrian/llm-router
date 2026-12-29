# ADR 0023: decide is a funnel, with tier health per node and tier capacity by lane

Status: Accepted; decision 3 amended by ADR 0025 for pinned sessions; decision 2 amended by ADR 0026 (when success is counted, and provider account errors)
Date: 2026-12-28
Supersedes: the ADR 0011 addendum's "in M3 Reserved is admitted like Priority", for tiers with a stated capacity.
Settles: the roadmap's M6 question "Priority when Small is full"; the plan is `docs/plans/2026-12-25-m6-decide-and-health.md` (D1 to D4, D7, D9).

## Context

M5 left `decide` taking the first tier the request's data classes allow. M6 has to choose among the remaining tiers, take a failing tier out of rotation and put it back, and keep each lane within its share of a tier, while adding at most one call to the regional quota store (ADR 0018) and never two outbound calls at once (ADR 0022). An independent review of the plan found that the M3 breaker reused as is would not open under concurrent calls lasting seconds, and that letting load move requests between tiers would bill tenants for tiers they did not expect.

## Decision

1. **Funnel.** `decide` runs, in this order: tiers the data classes allow (M5); the tenant's floor (ADR 0024); ranking (ADR 0024); health; then one Redis script for capacity and the session pin. `budget` (M4) follows and may downgrade only within the list `decide` kept, moving the capacity slot in one script call. No step adds a tier.
2. **Health per tier, per node.** One breaker per tier in each router node's `breaker` store. Counted, at most once per request: the provider answered 5xx or 429, could not be connected to, or sent no headers in time, as the gateway reports in `x-llm-router-upstream`; a provider error caused by the request (`client`) never counts. The router's own failure to reach the gateway counts on a separate `gateway` breaker that removes no tier. Open after 3; one probe after 5 s, claimed only for the tier the request is routed to; only the probe's outcome closes an open breaker, and state is re-read before each write, because the store has no compare-and-swap. Success is counted when headers arrive.
3. **Down tiers.** When health removes the tier that would have ranked first, the request may use only a healthy tier no costlier for it, unless the tenant's explicit `prefer` list puts a costlier one next. Otherwise 503 `NO_HEALTHY_TIER`, `Retry-After: 5`.
4. **Capacity by lane.** A site states per-tier capacity (`tier_max_in_flight`). Of each tier, Reserved alone may use `tier_reserved_share` (default 0.1); Standard, Flex and Batch may not use `tier_held_share` (0.2); Flex and Batch may use `tier_flex_share` (0.7). So by default Flex and Batch stop at 70%, Standard at 80%, Priority at 90%, Reserved at 100%: M3's band thresholds, per tier. The site band at the gate stays for the site total.
5. **No move when full.** A request whose chosen tier has no room for its lane is refused 503 `LOAD_SHED`, any lane, Reserved included, with `Retry-After` from 3 to 8 s at random. A tenant may opt in to `when_full: cheaper`: then it may move to a tier no costlier, admitted only under that tier's Flex limit.
6. **Quota store unavailable.** `decide` makes no call, logs `capacity_skipped`, and on tiers with a stated capacity serves Reserved, Priority and Standard but refuses Flex and Batch (ADR 0006: availability for default traffic).
7. **Explanation.** Every request that reaches `decide` logs one `route_decided` line naming every configured tier with one outcome, refusals included. Config allows at most 32 tiers. Refusals made while a tier no costlier had room are counted (`cheaperHadRoom`), so real traffic tests decision 5.
8. **Fair share within a lane** stays deferred: M3's per-tenant in-flight caps bound one tenant site-wide. It returns when a load run shows one tenant holding more of a full tier than its cap's share of the site.

## Consequences

Tiers keep their meaning under load, and no request is billed for a costlier tier it did not ask for, at the cost of refusing requests while another tier has room; `cheaperHadRoom` measures that cost. Reserved's share is small (2 slots on a 20-slot tier) and shared by every Reserved tenant. Breakers are per node, so one node can route around a tier another still uses; a session pin broken by one node's breaker re-pins for the region (ADR 0024).
