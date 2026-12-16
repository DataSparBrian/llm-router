# M1 baseline: router-added latency

Date: 2026-12-15. Commit: `3e4b6a4` (branch `m1/task-9-release`). Script: `tests/load/router.k6.js` via `scripts/bench.sh`.

## Result

**The provisional target is missed.** The router adds 31.75 ms at p95 to the time to first byte; the target (`TARGET_MS`, `apps/router/README.md`) is 25 ms. Every request succeeded.

| Run | Requests | Failed | Streams ending `[DONE]` | Dropped | TTFB median | TTFB p95 | TTFB p99 | TTFB max |
|---|---|---|---|---|---|---|---|---|
| Mock provider directly (baseline) | 3,000 | 0% | 100% | 0 | 0.53 ms | 0.88 ms | 1.20 ms | 2.32 ms |
| Through router and gateway | 3,000 | 0% | 100% | 0 | 26.21 ms | 32.63 ms | 33.79 ms | 38.98 ms |

Added p95: 32.63 − 0.88 = **31.75 ms** (threshold: < 25.88 ms). k6 exited 99 (threshold crossed).

Load: 50 streaming requests per second for 60 s (constant arrival rate). The mock streams five chunks 20 ms apart.

## Where the time goes

Sequential requests (200 each, no load) on the same machine and stack:

| Path | TTFB median | TTFB p95 |
|---|---|---|
| Mock provider directly | 0.99 ms | 1.78 ms |
| Gateway `/healthz` (new Spin instance, no config read) | 1.54 ms | 1.70 ms |
| Gateway chat with invalid JSON (instance + config read and validation, then 400) | 10.86 ms | 12.25 ms |
| Gateway chat, streaming (also request validation and the provider call) | 17.54 ms | 19.72 ms |
| Router `/healthz` | 1.38 ms | 1.82 ms |
| Router chat with invalid JSON | 10.80 ms | 12.14 ms |
| Router chat, streaming (through the gateway) | 32.65 ms | 39.26 ms |

The latency is per-request work, not load: sequential requests through the router are as slow as the load test. Reading and validating the mounted YAML config costs about 9.3 ms in each app (10.8 ms − 1.5 ms), about 18.6 ms of the 31.75 ms added. Request validation, the pipeline and the extra hop make up most of the rest. Without the per-request config cost, the added p95 would be about 13 ms.

Spin 4 does not reuse instances for WASI 0.2 HTTP components, so the config is parsed on every request (Spin v4 HTTP trigger documentation). Options are tracked in [issue #13](https://github.com/DataSparBrian/llm-router/issues/13).

## Test machine

A dedicated test machine: 20-core Arm CPU (Cortex-X925), 121 GB RAM, Linux, otherwise idle. Spin 4.3.1, Node.js 24.24.0 (for the mock), k6 2.4.0, Jaeger 2.23.0 in Docker. The mock, the gateway, three routers, Jaeger and k6 all ran on the same machine. Stack started with production timeouts (`STACK_TIMEOUTS=production`). Tracing was on.

## Reproduce

```sh
docker compose -f deploy/local/compose.yaml up -d
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh
scripts/stack-down.sh
```
