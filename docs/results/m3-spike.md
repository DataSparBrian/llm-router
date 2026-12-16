# M3 spike: bounded Redis calls from Spin through a local proxy

Date: 2026-12-16. Plan: `docs/plans/2026-12-16-m3-quotas-and-lanes.md`, Task 1. The spike code was throwaway and is not in the repository; this file records what it showed.

## Setup

A minimal Spin component (Spin 4.3.1, `@spinframework/spin-redis` 1.0.1, ComponentizeJS 0.25.0) opens a Redis connection per request and runs one `EVAL` of a three-key Lua script (`TIME`, `ZREMRANGEBYSCORE`, `HINCRBY`, `HSET`, `ZADD`, `PEXPIRE`, `ZCARD`), shaped like the admission script. It connects to Envoy's Redis proxy on loopback, which authenticates the router with its own password and authenticates to Redis with a second one.

| Part | Version | Image |
|---|---|---|
| Proxy | Envoy v1.40.2 | `envoyproxy/envoy@sha256:8de97e654644827d62afdbf7e1d3dc9fee01a8690d410dd1c63a30dc6b6cecbb` |
| Store | Redis 8.12.2 | `redis@sha256:e490f9a6ba3361161b216cfd6f2fc4126c6e41d63b4c3611fb36dd3f14757030` |

Envoy settings that matter: Redis proxy filter with `op_timeout: 0.25s`, `downstream_auth_passwords` (the router's password), `catch_all_route` to one cluster; cluster `connect_timeout: 0.25s`, `lb_policy: RING_HASH`, upstream `auth_password` in `RedisProtocolOptions`. Same dedicated test machine as the M1 and M2 baselines.

## Results

**Envoy passes the script and bounds every failure.** The three-key `EVAL` returned its array as a flat list of `int64` results; every key had its TTL.

| Measure | Result |
|---|---|
| Spin request, no Redis, 50 req/s for 30 s | p50 1.32 ms, p95 1.63 ms |
| Spin request with open + `EVAL`, 50 req/s for 30 s | p50 3.78 ms, p95 5.06 ms, 0% failed |
| Added by the quota call | p50 2.46 ms, **p95 3.43 ms** (budget in the plan: 3 ms) |
| Inside the guest, 200 sequential | open (connect + auth to Envoy) p50 1.20 ms, p95 1.54 ms; `EVAL` p50 0.55 ms, p95 0.80 ms |
| Connections Redis received during 3,000 requests | 20 (Envoy pools; the router's per-request connections stop at Envoy) |
| First request after start | open 15.3 ms (cold) |

| Failure | What the guest saw | Time to the error |
|---|---|---|
| Redis paused (`docker pause`, no answer) | `EVAL` error | 252–262 ms |
| Redis stopped | `EVAL` error | 251–252 ms |
| Upstream unroutable (black hole) | `EVAL` error | 251–253 ms |
| Envoy itself down | `open` error (connection refused) | under 3 ms |
| Recovery after each case | next request succeeds | immediate |

A first run showed the black-hole case failing in under 3 ms; that was a start-up race (Docker publishes the port before Envoy listens), and the rerun above waited for Envoy. Every failure returned to the guest as an error within Envoy's 250 ms timeout, so the circuit breaker (D8) can count them. Without the proxy, Spin 4.3.1 sets no timeout, so a paused Redis would block the call until Redis resumed (from the plan review of Spin's source; not run here).

**Release at stream end.** A Redis call made in the stream's final pull delayed the end of a five-chunk stream by about 3.4 ms (median 108.95 ms without, 112.37 ms with, 20 each). It does not delay the earlier chunks. Task 4 should send `[DONE]` before the release call.

**Errors.** The Redis error reaches JavaScript as an `Error` whose details are in `error.payload`, not in the message. Task 3's error classes must read the payload.

**Envoy start-up warning.** Envoy warns that no limit is set on downstream connections; Task 2's Envoy config sets `envoy.resource_monitors.global_downstream_max_connections`, and the stack waits for Envoy's readiness endpoint, not the published port.

**Secrets.** The router's proxy password did not appear in Spin's output.

## Not measured

- TLS to Redis and 0.5 ms of added network delay: adding delay needs root on the test machine. The proxy keeps Redis connections pooled, so TLS and network distance are paid once per pooled connection rather than per request, but the per-call network time to a remote Redis is not covered here. Task 7 measures the whole path again.

## For the plan

- The quota call adds 3.43 ms at p95 against the spike's 3 ms budget. Most of it is the per-request connect and authentication to Envoy (1.2 ms at p50), which is local. Against the binding target (router-added p95 25 ms, M2 measured 14.45 ms), the estimate is about 18 ms. Owner decision, 2026-12-16: accept; the quota call's budget is 4 ms at p95, and the 25 ms target is unchanged (Task 7 measures the whole path).
