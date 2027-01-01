# ADR 0035: Several routers behind one edge

Status: Accepted
Date: 2027-01-01

## Context

A region had one router. When it stopped, its open answers were cut off and the region refused everything until it was back. Every router upgrade was therefore a short outage. Spin does not wait for open answers when it is told to stop.

## Decision

1. **The edge shares requests over a list of routers** (`gen-edge --routers-file`, written by `scripts/edge-routers.ts`). It reads the list again when the file is replaced, without a restart. A new request goes to the router with the fewest open requests, because long streams make taking turns uneven.
2. **Readiness.** The edge asks each router `GET /readyz` every second. The answer is 200 if the router is configured and has signing keys it may still use (ADR 0017, rule 6). Without such keys it fetches them, under rule 5's limit, and answers 503 until it has them. A router that answers 503 is out at once, one that does not answer after two tries, and both are back after one good answer. A router that is out gets no new requests and keeps its open ones.
3. **If no router is ready, requests are sent anyway.** Under overload every router may answer the check late, and that must not take the region out.
4. **Failed answers do not count against a router.** Routers answer 503 on purpose, for example while a ledger is down, and would all be left out.
5. **The edge tries another router only if no connection was made.** A request that reached a router is never sent twice; ADR 0026 stays the only rule for that.
6. **Draining.** To replace a router, mark it `draining` in the list, wait until the edge has no open request on it (at most 630 s, the limit for one answer), take it off the list, then stop it. A new router goes on the list only after it is ready. `scripts/router-node.sh` does both in the local stack.
7. **`/readyz` is not for clients:** the edge answers 404 for it.

## Rejected

- **Leaving out routers by their error rate** (Envoy's outlier detection), because of rule 4.
- **Counting the ledger, the quota store or the gateway as part of readiness.** All routers of a region share them, so the check would fail for all at once and help nobody.

## Consequences

- A crash costs the answers that router had open. Their places in the limits are free again after `stream_hold_ms`, and their reservations are charged by the sweep (ADR 0019).
- Until the edge notices a stopped router, at most about 2 s, a request meant for it finds no connection and goes to another. One that hangs without closing its connections costs those sent to it in that time.
- A router that answers the check but hangs on requests keeps receiving some, though fewer.
- Each router has its own circuit breakers and its own cache of signing keys, so a broken part is found once per router. Each needs its own memory.
- Two versions of the router run side by side during an upgrade, so neighbouring versions must understand the same quota store, ledger and gateway.
- With the issuer down, a router without any keys does not join. It could not serve anyone.
- **Still single in a region:** the edge, the gateway, the regional ledger and the stores. Replacing one of those is still a short outage.
