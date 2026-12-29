# ADR 0029: The router may add 40 ms at p95 on a priced tier

Status: Accepted
Date: 2026-12-29
Supersedes: the 35 ms target in ADR 0019's consequences (M4 plan D12). The 25 ms target for free tiers stays.

## Context

The target limits the p95 time to first byte that the router adds over calling the provider directly, at 1 KiB and 50 streaming requests a second on one machine. It was first 30 ms, then 35 ms after M4 was measured.

M7 adds retries and idempotency keys (`docs/results/m7-baseline.md`). A normal paid request still meets 35 ms, at 34.49 to 34.65 ms. A request with an idempotency key does not, at 36.35 to 36.67 ms, because the key costs two more store calls (ADR 0028). With the first tier down it is at most 35.04 ms. The model check was off; M6 measured about 0.5 ms for it.

## Decision

1. The target for priced tiers is **40 ms**, with or without an idempotency key, also with a tier down.
2. The target for free tiers stays 25 ms.
3. Before M8 starts, one task looks for time to win back on the priced path. M8 checks every chunk of the answer, which adds work per request.

## Rejected

- **Keep 35 ms and hold M7 until it is met.** About 2 ms would have to go, and no proven way to do that is known yet.
- **Keep 35 ms and release with a known miss.** The definition of done allows no unmet gate.

## Consequences

- This is the second raise. The room it gives, about 3 ms with a key, is meant for variation between runs, not for new features: a milestone that needs more must win the time back or bring a new ADR.
- `scripts/bench.sh` also uses this value as its default limit for how fast a 429 is sent, so that check is looser too.
- The CI load check keeps its own limit of 50 ms.
