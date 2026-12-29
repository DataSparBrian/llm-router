# ADR 0025: A pinned session keeps its healthy tier when a cheaper one is down

Status: Accepted
Date: 2026-12-29
Amends: ADR 0023, decision 3, and ADR 0024, decision 3, for sessions already pinned; both stand for every other request.

## Context

When the tier that ranks first is down, ADR 0023 lets a request use only tiers no costlier than it, so an outage never bills a tenant for a tier it did not choose. Taken literally, that also removes the healthy tier a session is already pinned to. With the free tier down, a session working on the large tier would lose its pin and be refused 503 `NO_HEALTHY_TIER`, although its own tier works and it already pays for it.

## Decision

1. A session pinned to a healthy tier may stay on it when the first-ranked tier is down, whatever it costs.
2. Only the pin opens that tier. No other request may use it: not a new session, not a move under `when_full: cheaper`, not a budget downgrade.
3. The other pin rules hold: class and floor still remove the tier, a complex request still moves its pin up, and a full pinned tier still gives the request to a first tier that costs no more, or refuses it.
4. If the store cannot read the pin, the request is treated as having none.

## Consequences

An outage of a cheap tier no longer breaks conversations on costlier ones, and it raises no session's price. A request with a session makes its one store call even when no other tier is left, because only the store knows the pin.
