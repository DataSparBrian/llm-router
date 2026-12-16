# M3 baseline: router-added latency with quotas, burst refusals and headroom

Date: 2026-12-16. App code: `88deed8` (main after #31), with this task's load-test changes (`tests/load/`, `scripts/bench.sh`, the `dev-client-load` client). Scripts: `tests/load/router.k6.js`, `tests/load/burst.k6.js` and `tests/load/issuer.k6.js` via `scripts/bench.sh`.

## Result

**Both targets are met, now final (plan D7).** With the token check and the quota call on every request, the router adds 15.70 ms at p95 to the time to first byte, against 25 ms. The quota call itself takes 2.25 ms at p95, inside the 4 ms budget set after the spike; Redis ran on the same machine without TLS, so a production call adds network time and TLS, not measured here. A tenant far over its limit is refused in 10.75 ms at p95. The issuer answers in 8.33 ms at p95, against 50 ms. No request failed.

| Run | Requests | Failed | Checks | Dropped | Median | p95 | p99 | Max |
|---|---|---|---|---|---|---|---|---|
| Mock provider directly (baseline), TTFB | 3,003 | 0% | 100% | 0 | 0.50 ms | 0.81 ms | 1.05 ms | 6.06 ms |
| Through router and gateway, token and quota call, TTFB | 3,003 | 0% | 100% | 0 | 13.11 ms | 16.51 ms | 17.32 ms | 81.45 ms |
| Burst: `dev-client-burst` at 20/s for 10 s, 429 responses, whole request | 200 of 202 refused | 0% | 100% | 0 | 8.91 ms | 10.75 ms | 11.22 ms | 12.89 ms |
| Issuer, `POST /oauth/token`, whole request | 1,201 | 0% | 100% | 0 | 7.79 ms | 8.33 ms | 8.67 ms | 9.49 ms |

Added p95: 16.51 − 0.81 = **15.70 ms** (threshold: < 25.81 ms). k6 exited 0 for every run. An earlier run of the same code the same day gave 15.66 ms.

Load: router, 50 streaming requests per second for 60 s as `dev-client-load`, a tenant whose limits (1,000,000 requests and 1,000,000,000 tokens a minute) are never reached, so every request is admitted and the run measures what admission costs; burst, 20 requests a second for 10 s from a tenant allowed 5 a minute; issuer, 20 token requests a second for 60 s. The mock streams five chunks 20 ms apart. Production settings (`STACK_TIMEOUTS=production`), tracing and metrics on, `site_max_in_flight` 100.

## What the quota path costs

- **The quota call:** the router's own `quotaMs` over the 3,203 admitted requests of this run: median 1.59 ms, p95 2.25 ms, p99 2.75 ms. No call failed (`quota_store_unavailable` 0).
- **Against M2, same machine, same day:** `v0.2.0` at 50 requests a second gave a router p95 of 15.62 ms; this release gives 16.51 ms, so quotas add about 0.9 ms at p95 at this rate.
- **The release call at the end of a stream** (plan Task 4 left this to measure): p95 of the time from first byte to last was 102.37 ms straight to the mock, 102.35 ms through `v0.2.0` and 103.44 ms through this release, so the release call delays the last bytes by about 1 ms at p95.

## Headroom

How far one router node goes before the added p95 reaches 25 ms: the same router run for 30 s at rising rates, `site_max_in_flight` raised to 10,000 so the load bands shed nothing.

| Requests per second | Added p95, proxy through Docker's published port (local stack) | Added p95, proxy on the host's loopback (the production layout) | `v0.2.0` router p95 (not added; the mock alone was 0.3–0.7 ms), no quota call |
|---|---|---|---|
| 100 | 15.49 ms | | |
| 200 | 15.38 ms | | |
| 300 | 16.26 ms | | |
| 400 | 17.38 ms | | 14.44 ms |
| 600 | 21.42 ms (p99 202.96 ms) | 15.59 ms | 14.40 ms |
| 800 | 269.17 ms, 58 dropped iterations | 17.27 ms | 14.74 ms |
| 1,000 | 3,144.73 ms, 29.86% failed | 40.25 ms | |

**Router headroom: in one 30 s run per rate, one node on this machine held the 25 ms target at 800 requests a second with the proxy on loopback, and missed it at 1,000.** The streams were short (about 0.1 s each); longer real streams hold more requests in flight at the same rate. Redis was local, without TLS. The machine also ran the mock, the gateway, the issuer, the other routers, the Collector, Jaeger, Redis and k6, so a dedicated router node should do better. The rate between 800 and 1,000 was not narrowed down. `site_max_in_flight` stays an operator setting; at 800 requests a second about 100 requests are in flight (rate × about 0.12 s each).

**The local stack's limit is Docker's published-port path, not the quota path's design.** In the local stack the routers reach Envoy through a port Docker publishes on 127.0.0.1, which passes through Docker's userland proxy. Spin opens a new connection for each Redis call and each admitted request makes two (admission and release), so at 800 requests a second about 1,600 connections a second pass through it: 15 s into that run there were 12,175 sockets to the published port and Envoy had accepted 23,902 connections. Envoy (45% CPU, 99 router connections open, none refused, 20 kept to Redis) and Redis (18%) were far from their limits; Docker's proxy used 409% CPU. With the store unreachable (the breaker open, no Redis calls) the same stack's router p95 was 15.93 ms at 800 requests a second, and with Envoy on the host network the quota path held 17.27 ms with no failed call up to 1,000. In production the proxy runs on each router machine's loopback (ADR 0018), as in the third column.

The mechanism is most likely ports, not CPU. A second run held 400 requests a second for 5 minutes through the published port: quota calls began failing between 30 and 41 s in, then failed again in bursts every 60 to 75 s (about 30 failures per burst, 144 by 257 s), while the sockets in TIME_WAIT (closed connections whose port the kernel holds for 60 s) stayed near 12,500. A steady load that fails periodically, first at about the time the free ports would run out, fits ports better than CPU; the container's side of the connections could not be inspected, so this is not confirmed. If ports are the limit, the local stack sustains far less than 600 requests a second without failed quota calls. The 30 s sweep runs did not separate failures by rate: the runs at 100–400 had none; the runs at 400–1,000 had 1,677 together, all `connect`.

**Overload turned quota enforcement off.** When quota calls failed (800 and 1,000 requests a second through Docker's proxy), the breaker opened and every request was admitted without limits, as v0.3.0 was designed (quotas fail open). The burst test run straight after was not refused at all (0 of 202), against 200 of 202 normally: the failures outlasted the load. Fail open turns an overload into more load. The load bands do not prevent it, because they are checked inside the same Redis call that fails. v0.3.1 refuses Flex and Batch while the store is unavailable (503 `QUOTA_UNAVAILABLE`; `router.quotas.refuse_on_store_failure`; ADR 0018, amendment 1); Reserved, Priority and Standard are still admitted without limits, so the burst tenant above, which runs in Standard, would still be admitted. That remainder belongs to the budget ledger (M4) and a per-node ingress cap (M10).

## Test machine

The dedicated test machine of the M2 baseline: 20-core Arm CPU (Cortex-X925), 121 GB RAM, Linux, otherwise idle. Spin 4.3.1, Node.js 24.24.0, k6 2.4.0, Docker 29.6.2; Envoy 1.40.2, Redis 8.12.2, OpenTelemetry Collector contrib 0.166.0 and Jaeger 2.23.0 in Docker.

## Reproduce

```sh
npm run gen:dev && npm run build
docker compose -f deploy/local/compose.yaml up -d
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh                                       # baseline, router, burst, issuer
scripts/stack-down.sh

# headroom: nothing shed, rising rates
SITE_MAX_IN_FLIGHT=10000 STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
for r in 400 600 800 1000; do RATE=$r DURATION=30s SKIP_ISSUER=1 scripts/bench.sh; done
```

For the loopback column, run the proxy container with `network_mode: host`, listening on the port the routers use, and point it at Redis on a published port; Envoy keeps its 20 connections to Redis open, so Docker's proxy carries little on that side.
