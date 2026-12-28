# ADR 0011: Lanes are token-scoped entitlements

Status: Accepted; the M3 addendum's Reserved-like-Priority superseded for tiers with a stated capacity by ADR 0023; fair share still deferred (ADR 0023)
Date: 2026-12-15

## Context

Capacity is shared. If any caller can mark a request as priority, every caller will.

## Decision

Lanes: Reserved (bought in advance, never pre-empted), Priority, Standard (default for untagged requests), Flex and Batch (paused only between requests). A caller's lane tag is accepted only if the token's scopes include that lane; otherwise the request runs in Standard. Admission per site uses load bands (placeholders: below about 70% admit all, 70-90% admit by lane, above 90% Reserved and Priority only). Within a lane, fair share is the tie-breaker.

## Consequences

Priority is a product the tenant buys, not a header. Fragile workloads are expressed by what the tenant buys (batch API or reserved capacity), not predicted. Band thresholds are set from measured load in M3.

## Addendum (M3): how load is measured, and Reserved in M3

Load is the site's in-flight requests divided by `site_max_in_flight`, a per-site deploy setting the operator states from the backends' concurrent capacity; the router counts, it does not measure capacity. Bands: below 70% all lanes are admitted; from 70% to 90%, Reserved, Priority and Standard; above 90%, Reserved and Priority. A request refused by its band gets 503 `LOAD_SHED` with `Retry-After: 5`. The band is checked after the tenant's own limits, and a request that both limits would refuse gets 429. A lane is requested with the `x-llm-router-lane` header; a missing, unknown or unentitled value runs in Standard and every response names the lane used. In M3 Reserved is admitted like Priority: capacity set aside for it and fair share within a lane come with decide and health (M6). The counters are in the regional quota store (ADR 0018).
