# ADR 0011: Lanes are token-scoped entitlements

Status: Accepted
Date: 2026-12-15

## Context

Capacity is shared. If any caller can mark a request as priority, every caller will.

## Decision

Lanes: Reserved (bought in advance, never pre-empted), Priority, Standard (default for untagged requests), Flex and Batch (paused only between requests). A caller's lane tag is accepted only if the token's scopes include that lane; otherwise the request runs in Standard. Admission per site uses load bands (placeholders: below about 70% admit all, 70-90% admit by lane, above 90% Reserved and Priority only). Within a lane, fair share is the tie-breaker.

## Consequences

Priority is a product the tenant buys, not a header. Fragile workloads are expressed by what the tenant buys (batch API or reserved capacity), not predicted. Band thresholds are set from measured load in M3.
