# M1 baseline: router-added latency

Date: 2026-12-15. Commit: `dc2fddc` (branch `m1/task-9-release`). Script: `tests/load/router.k6.js` via `scripts/bench.sh`.

## Result

**The provisional target is met.** The router adds 16.43 ms at p95 to the time to first byte; the target (`TARGET_MS`, `apps/router/README.md`) is 25 ms. Every request succeeded.

| Run | Requests | Failed | Streams ending `[DONE]` | Dropped | TTFB median | TTFB p95 | TTFB p99 | TTFB max |
|---|---|---|---|---|---|---|---|---|
| Mock provider directly (baseline) | 3,000 | 0% | 100% | 0 | 0.51 ms | 0.83 ms | 1.13 ms | 2.19 ms |
| Through router and gateway | 3,001 | 0% | 100% | 0 | 13.83 ms | 17.26 ms | 18.15 ms | 26.11 ms |

Added p95: 17.26 − 0.83 = **16.43 ms** (threshold: < 25.83 ms). k6 exited 0.

Load: 50 streaming requests per second for 60 s (constant arrival rate). The mock streams five chunks 20 ms apart.

## Where the time goes

Sequential requests (300 each, no load) on the same machine and stack:

| Path | TTFB median | TTFB p95 |
|---|---|---|
| Router `/healthz` (new Spin instance) | 1.48 ms | 1.97 ms |
| Router chat with invalid JSON (instance, body read, then 400) | 2.82 ms | 3.73 ms |
| Gateway chat, streaming (request validation and the provider call) | 8.79 ms | 11.56 ms |
| Router chat, streaming (through the gateway) | 16.27 ms | 19.69 ms |

The router's own work before it calls the gateway is about 1.3 ms over a bare instance; the rest is the gateway hop and the gateway's own outbound call, each about 7 ms. Where those 7 ms go (outbound connection setup, span export, stream relay) is not yet broken down; that is M3 work.

## History: first run, before ADR 0014

Commit `3e4b6a4`, same machine and method. The router added **31.75 ms** at p95 (mock p95 0.88 ms, router p95 32.63 ms; k6 exited 99, threshold crossed), with 0% failures. Sequential requests showed the cause: a chat request with invalid JSON took 10.8 ms against 1.5 ms for `/healthz` in each app, because each app read, parsed and validated its mounted YAML config on every request. Spin 4 does not reuse instances for WASI 0.2 HTTP components (Spin v4 HTTP trigger documentation), so that cost, about 9.3 ms per app, was paid per request. The owner chose to validate config at build time and embed it ([ADR 0014](../adr/0014-config-validated-at-build-time.md), [issue #13](https://github.com/DataSparBrian/llm-router/issues/13)); the invalid-JSON path dropped from 10.8 ms to 2.8 ms and the added p95 from 31.75 ms to 16.43 ms.

## Test machine

A dedicated test machine: 20-core Arm CPU (Cortex-X925), 121 GB RAM, Linux, otherwise idle. Spin 4.3.1, Node.js 24.24.0 (for the mock), k6 2.4.0, Jaeger 2.23.0 in Docker. The mock, the gateway, three routers, Jaeger and k6 all ran on the same machine. Stack started with production timeouts (`STACK_TIMEOUTS=production`). Tracing was on.

## Reproduce

```sh
docker compose -f deploy/local/compose.yaml up -d
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh
scripts/stack-down.sh
```
