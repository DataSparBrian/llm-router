# Runbook: incidents

Start with the table: find the signal, run the query, go to the section. Each of these faults was caused on purpose under load, and `scripts/chaos.sh` repeats it ([local stack](local.md#faults-under-load)).

```sh
# Every refusal by reason, and every failed call to another part, since the routers started:
curl -s localhost:8889/metrics | grep -E 'llm_router_log_events_total\{' | grep -vE 'reason="(none|POLICY_)'
```

| Clients see | The log or metric says | Meaning | Go to |
|---|---|---|---|
| Flex and Batch 503 `QUOTA_UNAVAILABLE`, requests with a key 503 `IDEMPOTENCY_UNAVAILABLE` | `quota_store_unavailable`, `quota_breaker_open` | The quota store is down; limits are off for the other lanes | [Redis down](#redis-down) |
| Every paid request 503 `BUDGET_UNAVAILABLE` | `ledger_unavailable` with `ledgerFailure` `connect`, `timeout` or `unavailable` | The region's ledger or its database is down | [Ledger down](#ledger-down) |
| Some tenants 503 `BUDGET_UNAVAILABLE` | `ledger_unavailable` with `ledgerFailure` `grant` | The global ledger is down or too far | [Global ledger down](#global-ledger-down) |
| 503 `AUTH_UNAVAILABLE`, or no tokens | `key_cache_stale`, `key_cache_refresh_failed` | The issuer is down | [Issuer down](#issuer-down) |
| Nothing, or slower first bytes | `attempt_failed`, `tier_breaker_open` | A provider fails; requests move to another tier | [A tier down](#a-tier-down) |
| 503 `NO_HEALTHY_TIER` | `tier_breaker_open` | A provider fails, and the data class allows no other tier | [A tier down](#a-tier-down) |
| Nothing; answers end up to 0.5 s later | `model_unavailable`, `classifier_breaker_open` | The classifier is down | [Classifier down](#classifier-down) |
| Nothing | Metrics and traces stop | The Collector is down | [Collector down](#collector-down) |
| Some answers cut off at one moment | `edge_failure` with `GATEWAY_UNAVAILABLE` at that moment | A router died | [A router died](#a-router-died) |
| Every request 502 `GATEWAY_UNAVAILABLE` | `gateway_breaker_open` | The gateway is down | [The gateway is down](#the-gateway-is-down) |
| 503 `SITE_UNAVAILABLE` | `edge_failure` with that reason | No router can be reached | [`edge_failure`](#edge_failure) |
| 503 `LOAD_SHED` | `request_failed` with it, or `edge_failure` with it | Too many open requests | [Overload](#overload) |
| Connections closed, one region only | `wrong_region` at another region's edge | DNS points to the wrong region | [A connection for the wrong region](#a-connection-for-the-wrong-region) |

## The edge

### `edge_failure`

`edge_failure` in the edge's log is a request that got no answer from the router or the issuer. `flags` holds [Envoy's reason](https://www.envoyproxy.io/docs/envoy/latest/configuration/observability/access_log/usage), and `reason` what the client was told (ADR 0034):

| `reason` | Meaning | Look at |
|---|---|---|
| `LOAD_SHED` | The edge has as many open requests as `--max-requests` allows | Why the router's own limits did not refuse first: is the quota store down, or `site_max_in_flight` above the edge's limit? |
| `SITE_UNAVAILABLE` | No router accepts a connection, or the list is empty | The router processes |
| `GATEWAY_UNAVAILABLE` | The router got the request and stopped, or took over 630 s | The router's log for the request id |
| `INVALID_REQUEST` | Not valid HTTP, headers too large, or sent too slowly | The client |

### A connection for the wrong region

This is a DNS mistake. The client sees its connection closed during the TLS handshake. The edge logs `wrong_region` with the other region's name (`target`), what it did (`action`), sizes and duration, never the hostname or the client's address. Correct the DNS entry; `forward` keeps clients working until then, but the region that passes the connection on sees the server name, the client's address, sizes and times.

**A name of no configured region**, or a connection that is not TLS, is closed without a log line. To count them, ask the edge's admin port: `curl -s localhost:9903/stats | grep no_filter_chain_match`.

### Overload

`LOAD_SHED` from the router is the site's or a tier's limit at work: lower lanes are refused first ([lanes and shares](operations.md#lanes-and-shares)). From the edge it means that the router's limits did not refuse first. Look for an outage of the quota store before you raise anything; a higher limit needs the memory for it ([sizing](deploy.md#sizing)).

## Routers and gateway

### A router died

The answers it had open are cut off, and the edge logs an `edge_failure` for each. New requests go to the other routers at once. A request it had paid for is charged in full about a minute after its hold time, by the sweep, and its place counts as taken for `stream_hold_ms`. A request with an idempotency key stays closed ([below](#a-closed-idempotency-key)). Start the router again; it gets requests once `/readyz` says 200.

### The gateway is down

Every request is refused 502 `GATEWAY_UNAVAILABLE`, and the routers log `gateway_breaker_open`. It removes no tier. Start the gateway, or repair the path to it.

### A closed idempotency key

A key whose request died stays closed for 24 h (409 `IDEMPOTENCY_UNKNOWN`), because an answer may have been paid for. The client should send a new key; there is no need to touch the store, which holds only hashes. Many `IDEMPOTENCY_UNKNOWN` replies mean that routers die mid-request, or that the store fails between the claim and the answer: look for `quota_store_unavailable` lines.

### Issuer down

Routers keep verifying with their cached keys for `key_cache_stale_s` (here 45 s, production 24 h) and log `key_cache_stale` once their copy is older than `key_cache_fresh_s`, and `key_cache_refresh_failed` for each refresh that fails. Clients cannot get new tokens, so traffic continues only as long as their tokens last. Once the cache is older than `key_cache_stale_s`, or for a router that never fetched keys, chat requests are 503 `AUTH_UNAVAILABLE` with `Retry-After: 2`; the router on 3005 shows that state permanently. Restart the issuer with `scripts/issuer.sh start current`; routers pick its keys up on their next refresh.

```sh
scripts/issuer.sh stop
grep -c key_cache_stale .stack/logs/router.log
```

### Collector down

No request is affected: the apps drop what they cannot send. Metrics and traces for that time are lost; the log files are complete. Restart it and check its health port.

## Quota store

### Redis down

Whether Redis is stopped, frozen or cut off the network, the router admits Reserved, Priority and Standard requests without limits and refuses Flex and Batch with 503 `QUOTA_UNAVAILABLE` (the lanes in `router.quotas.refuse_on_store_failure`; list every lane to fail closed; ADR 0018, amendment 1). Money is guarded by the budget ledger, which fails closed. Either way it logs `quota_store_unavailable` with `quotaFailure` `slow` or `connect`. The proxy bounds each call at 0.25 s. After three such failures the router's breaker opens: it logs `quota_breaker_open` and stops calling the store for 5 s, then lets one request through as a probe every 2 s; the first that succeeds logs `quota_breaker_closed` and limits apply again. Measured on the test machine: about 0.27 s per request while the breaker is closed, 0.015 s once it is open. Rehearse it with:

```sh
scripts/redis.sh stop       # or pause, or black-hole
# send requests; grep -c quota_breaker_open .stack/logs/router.log
scripts/redis.sh repair     # waits until a script runs through the proxy again
```

`scripts/redis.sh wrong-password` shows a defect rather than an outage: requests are admitted (Flex and Batch refused, as above), `quotaFailure` is `auth` on every request, and the breaker never opens, so the failure stays loud until someone fixes the password. Alert on `event="quota_store_unavailable"` by `quotaFailure`, not on the breaker alone.

### Redis failover

Not rehearsed locally (the local stack has a single Redis). In production the proxy points at one endpoint in front of a primary with replicas (a managed service, or Sentinel with a proxy). While the endpoint still points at a node that has become a replica, calls fail with `READONLY`: requests are admitted, `quotaFailure` is `readonly`, and the breaker does not open, because the endpoint moves in seconds. If `readonly` persists, the endpoint has not moved; fix the endpoint. Writes the old primary had not yet replicated are lost, which can briefly let a tenant spend a little more than its limit.

### Proxy down

The router's only route to Redis is the proxy on its own machine, so a stopped proxy looks like Redis down (`quotaFailure` `connect`, refused at once, then the breaker opens); the Spin smoke test checks this with an address nothing listens on. Restart it with `docker compose -f deploy/local/compose.yaml up -d proxy` and check `curl -s localhost:9901/ready`. The proxy, not the router, holds the Redis password; the router has only its password to the proxy.

## Providers

### A tier down

Three requests in a row whose last call to a tier failed (5xx, 429, 401 to 404, a refused connection or a timeout; never another 4xx) open the tier's breaker on that router node, logged once as `tier_breaker_open` with `upstreamClass`. For 5 s the tier's outcome is `unhealthy`; then one request probes it, and a success logs `tier_breaker_closed`. When the tier that ranked first is down, only tiers that cost no more take its traffic, plus those in the tenant's `prefer` list; a session already pinned to a healthy tier stays there. If none is left the answer is 503 `NO_HEALTHY_TIER` with `Retry-After: 5`: with the default order that is what a simple request gets when the free tier is down. Rehearse it by failing one model, then clear it with status 0:

```sh
curl -s -X POST localhost:8090/__control/model-fault -d '{"model":"economy-model","status":500}'
# send requests; grep -E "tier_breaker_(open|closed)" .stack/logs/router.log
curl -s -X POST localhost:8090/__control/model-fault -d '{"model":"economy-model","status":0}'
```

`gateway_breaker_open` is different: this node cannot reach its gateway. It removes no tier, so fix the gateway or the path to it. `health_store_error` means the node's breaker store cannot be read or written: every tier is treated as healthy, so a failing tier keeps receiving requests until the store is fixed.

### A tier that keeps being retried

A tier can fail many first calls and never open its breaker, because the breaker counts a request's last call to a tier: when the repeat works, that is a success. Clients see only slower answers. Watch the share of first calls that fail:

```
sum by (tier) (rate(llm_router_attempts_total{event="attempt_failed",attempt="1"}[5m]))
  / sum by (tier) (rate(llm_router_attempts_total{event="upstream_started",attempt="1"}[5m]))
```

`upstreamClass` says why: `connect` is a refused or dropped connection, `server` a 5xx. `rate` and `timeout` are never repeated on the same tier; the request moves. If many requests move, `llm_router_saved_requests_total{reason="MOVED_AFTER_FAILURE"}` names the tier now carrying the load: check that it has the capacity. `tests/integration/provider.test.ts` kills providers for real, before and after an answer started, on each CI run.

### A revoked provider key

A provider that refuses the key (401 or 403), the account (402) or the model name (404) logs `attempt_failed` with `upstreamClass` `account`. The request moves at once, and three in a row open the breaker, so the tier's traffic runs elsewhere. It does not recover by itself: each probe fails with `account` again. Put the new key in the tier's `api_key_variable`, restart the gateways, and wait for `tier_breaker_closed`.

### Credentials in answers rise

**A sudden rise** in `llm_router_credentials_removed_total` means one of three things. Take a `requestId` from the lines and look at the router's lines for it, which name the tenant:

- One tenant, many requests: a prompt, document or tool result of theirs holds real credentials and the model repeats them. Tell the tenant to replace those keys: the provider has already seen them.
- One format, many tenants: probably a false alarm. Look for a new kind of text with that prefix, and add it to `ORDINARY` in `packages/output-check/test/samples.ts` as a failing test before changing the format.
- One tier: its model may be making up keys in example code. Harmless, but the examples lose their placeholder.

**When the check fails** the client gets 502 `GATEWAY_ERROR`, or an `INTERNAL_ERROR` event if the answer had started, and the gateway app logs `request_failed` `INTERNAL_ERROR`. The tier stays in use, because its provider did nothing wrong. Nobody can switch the check off; to go back, deploy the previous release.

## Ledgers

### Ledger down

A regional ledger that cannot be reached, or cannot reach its database, makes the router refuse paid requests 503 `BUDGET_UNAVAILABLE` with `Retry-After: 2` (fail closed, ADR 0006) and log `ledger_unavailable` with `ledgerFailure` `connect`, `timeout` or `unavailable`. A reserve is bounded by `ledger_timeout_ms` (800 ms); a timed-out one is then cancelled, bounded by `ledger_settle_timeout_ms`. After three failures the router's `ledger` breaker opens (`ledger_breaker_open`) and refuses paid requests at once for 5 s, then probes every 2 s; the first success logs `ledger_breaker_closed`. Free tiers never call the ledger. Settles that fail while the ledger is down leave their reservations to the sweep. Rehearse:

```sh
scripts/ledger.sh stop ledger-a     # or pg-stop, pg-pause
scripts/ledger.sh repair            # restarts what is stopped and waits for both regional ledgers
```

### PostgreSQL down

Each ledger reaches its database through the Envoy proxy on its machine (`ledger-db-proxy`, admin `localhost:9902`), which bounds a stopped or frozen database at 0.5 s; the roles bound each query at 200 ms. To the router this is "ledger down" above, for every region whose database is affected. `scripts/ledger.sh pg-stop` and `pg-pause` rehearse it; `scripts/ledger.sh repair` undoes either.

### Global ledger down

Regions keep serving from the slices they already hold. A reservation that needs more than its region's slice is refused 503 `BUDGET_UNAVAILABLE`; the regional ledger logs `ledger_unavailable` for its call to the global ledger (bounded by `global_timeout_ms`, 400 ms) and asks again on the next reservation that needs more. The router logs `ledgerFailure` `grant`, and no breaker opens, so other tenants are not affected (ADR 0033). Rehearse with `scripts/ledger.sh stop ledger-global` and `start ledger-global`, or `frozen` and `near` for one that accepts connections and never answers.

A short run of these refusals in the first seconds of a month, with the global ledger up, is many tenants asking for their first slice at once; clients that honour `Retry-After` are served. If it lasts, look at the processors of the ledgers' machines.

If the global ledger is far from a region, check both limits: `global_timeout_ms` at least four round trips plus 50 ms, and the router's `ledger_timeout_ms` 400 ms more than that. `scripts/ledger.sh far 100` adds a round trip of 100 ms between region A's ledger and the global one; `near` removes it.

## Other

### Another region down

Region A needs nothing of region B. While B is down, A serves everything, also a reservation that needs a new slice, because the global ledger is in no region. Connections for B that arrive at A are closed or fail, as its `wrong_region` setting says. Rehearse with `scripts/region-b.sh stop` and `start`, which stop and start B's edge, services, stores and telemetry.

### Classifier down

Requests are served on the same tiers. A classifier that cannot be reached is logged `model_unavailable` with `modelFailure` `connect`; one that does not answer within `classifier_timeout_ms`, `timeout`, and each such answer ends that much late. After three, the router's `classifier` breaker opens (`classifier_breaker_open`): no calls for 5 s, then a probe every 2 s; the first success logs `classifier_breaker_closed`. Rehearse:

```sh
scripts/classifier.sh stop      # or pause
scripts/classifier.sh repair
```
