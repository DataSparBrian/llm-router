# ADR 0024: Tiers are ranked by price or capability, sessions are pinned, tenants may set a floor

Status: Accepted; decision 3 amended by ADR 0025 for pinned sessions
Date: 2026-12-28
Supersedes: ADR 0020, decision 7, on how a score of 1 ranks ("near the threshold counts as high"); the M4 plan's downgrade to the costliest tier that fits.
Settles: the roadmap's M6 questions "session pin rules" and "downgrade cap"; the plan is `docs/plans/2026-12-25-m6-decide-and-health.md` (D5, D6, D8).

## Context

`decide` needs a rule for which allowed tier to try first, a way for a conversation to stay on one tier, and a way for a tenant to say no answer may come from below a given tier. A review of the owner's earlier decisions found that "near counts as high" would send most multi-turn and code traffic to the most expensive tier on an unchecked heuristic, and that a pin set by a session's first request would override complexity for the whole session.

## Decision

1. **Capability.** Each tier has a `capability` rank in config: a positive integer, unique, higher is more capable. It is a breaking config change.
2. **Ranking.** Low complexity ranks the remaining tiers cheapest first by worst-case price for the request (ties to higher capability, then name); high complexity ranks most capable first (ties to cheaper). A score of 1 ranks as **low** and is logged as near, until an outcome check on real traffic (plan Task 7) shows otherwise. A tenant may set `prefer: cheapest`, `prefer: capable`, or an ordered list, which replaces the complexity rule; tiers not in the list follow it by the default rule. Reasons: `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`, `SESSION_PIN`.
3. **Session pins.** A client may send `x-llm-router-session` (1 to 64 of `[A-Za-z0-9._-]`; anything else is ignored). The regional quota store keeps the tier under `pin:` + base64url(SHA-256(tenant + newline + session)) for 30 minutes, renewed by each request that uses it; the value itself is never stored or logged. The pinned tier is tried first while it is still in the ranked list, except that a complex request whose ranking puts a more capable tier first moves the pin up. A pin breaks and is set again when class, floor or health removes its tier. When the pinned tier is only full, that request is placed by the normal ranking if its first tier is no costlier than the pin, otherwise refused, and the pin stays; a budget downgrade moves only that request. The pin wins over `prefer`. A pin the store cannot read is treated as none.
4. **Floor.** A tenant may set `min_tier`: every tier less capable is removed before any other step, so no ranking, pin, capacity move or budget downgrade can reach it, free tiers included. Class and floor leaving nothing is 503 `NO_TIER_AT_MIN`; a downgrade with nothing that fits above the floor is 402 `BUDGET_EXHAUSTED`. Config refuses a floor the fallback class cannot meet.
5. **Downgrade order.** A budget downgrade picks the most capable tier that fits among those `decide` kept, not the costliest.

## Consequences

Default ranking favours cheap tiers; the complexity heuristic decides little until it is checked against outcomes, and a new ADR records that result. Pins give a conversation a stable tier without blocking upgrades or cheaper placements. A floor turns some downgrades into 402s, which is the point of setting one.
