# ADR 0034: The edge limits open requests, and refuses in the API's format

Status: Accepted
Date: 2027-01-01
Settles: the limit per node that ADR 0018, amendment 1, left to M10

## Context

Every open request keeps memory in the router and the gateway, about 33 MB together at the busiest moment (`docs/runbooks/local.md`, "Memory kept between requests"). The limits that know tenants and lanes are in the quota store (ADR 0018). While that store is down they do not hold, and nothing else stopped a node from filling its memory except Envoy's own limit of 1,024 requests. Whatever Envoy refused, it refused in plain text, without a reason or a request id.

## Decision

1. **One total limit per edge** on requests open to the router (`gen-edge --max-requests`). It has no default: the operator sets it from the memory of the machines behind the edge, and sets `site_max_in_flight` below it. The tenant's limits and the load bands then refuse first, and the edge's limit only works when they cannot.
2. **How.** Envoy's `max_requests` for the router's cluster. Its limits on connections and waiting requests are raised out of the way: in a trial, the first made requests wait instead of refusing them, and the second refused bursts below the limit. The issuer has a fixed limit of its own, 100, so that a flood of token requests cannot use up the router's.
3. **Every HTTP answer the edge makes has the API's error format**, with the client's request id if it has the allowed shape:

| What happened | Answer |
|---|---|
| Over the limit | 503 `LOAD_SHED`, `Retry-After: 2` |
| No router accepts a connection | 503 `SITE_UNAVAILABLE`, `Retry-After: 2` |
| The router stopped, or passed the 630 s limit, before its answer began | 502 `GATEWAY_UNAVAILABLE`, without `Retry-After`, because the request may have been charged |
| Not valid HTTP, headers too large, sent too slowly | 400 `INVALID_REQUEST` |

4. **Its counters go to the region's collector**, and its log line for a failed request carries the reason. Neither holds a hostname or a client address (ADR 0031).

## Rejected

- **A rate limit per hostname at the edge.** It would separate tenants while the quota store is down, but the edge sees the name before the token is checked, and the name is readable on the network, so an outsider could use up a tenant's share.
- **A default limit.** Any number would be wrong for some machine, and a wrong one is only noticed under load.

## Consequences

- While the quota store is down, one tenant can still take most of the edge's limit.
- Envoy counts per thread without a lock, so a few more requests than the limit can be open for a moment.
- A client cannot tell the edge's answers from the router's, except that they have no `x-llm-router-lane`.
- An answer that breaks after it began is still cut off: no proxy can change a status that was already sent.
