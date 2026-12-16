# M2 baseline: router-added latency with authentication, and the token issuer

Date: 2026-12-16. Commit: `b7d7ed0` (branch `m2/task-9-release`). Scripts: `tests/load/router.k6.js` and `tests/load/issuer.k6.js` via `scripts/bench.sh`.

## Result

**Both provisional targets are met.** With the token check (router) and the signed router-to-gateway request (both apps) in place, the router adds 14.45 ms at p95 to the time to first byte, against the 25 ms target (`apps/router/README.md`); M1 measured 16.43 ms without authentication. The issuer answers token requests in 8.03 ms at p95, against 50 ms. No request failed.

| Run | Requests | Failed | Checks | Dropped | Median | p95 | p99 | Max |
|---|---|---|---|---|---|---|---|---|
| Mock provider directly (baseline), TTFB | 3,002 | 0% | 100% | 0 | 0.51 ms | 0.83 ms | 1.06 ms | 8.07 ms |
| Through router and gateway, with a token, TTFB | 3,003 | 0% | 100% | 0 | 11.98 ms | 15.28 ms | 16.39 ms | 66.42 ms |
| Issuer, `POST /oauth/token`, whole request | 1,201 | 0% | 100% | 0 | 7.57 ms | 8.03 ms | 8.38 ms | 18.45 ms |

Added p95: 15.28 − 0.83 = **14.45 ms** (threshold: < 25.83 ms). k6 exited 0 for every run.

Load: router, 50 streaming requests per second for 60 s, every request carrying one bearer token fetched in k6's `setup()`; issuer, 20 token requests per second for 60 s. The mock streams five chunks 20 ms apart. Production settings (`STACK_TIMEOUTS=production`: key cache fresh for 300 s), tracing on.

## First run: target missed

At commit `934725f` (the same code without the warm-up below) the router added **26.24 ms** at p95, and 26.34 ms on a second run: over the target. The issuer was at 10.92 ms. Following the plan, the miss was reported to the owner, who chose a short profiling task before deciding.

Per-step timings inside the apps (throwaway instrumentation, 300 sequential streaming requests on the test machine, medians):

| Step | Router | Gateway |
|---|---|---|
| Token header and claims schemas (zod) | 5.08 ms | |
| Chat request schema (zod) | 3.85 ms | 2.19 ms |
| Key from the cache (store read 0.22 ms, Ed25519 key import 0.90 ms) | 1.24 ms | |
| Ed25519 signature check | 0.32 ms | |
| Sign the gateway request (HMAC, body hash) | 0.33 ms | |
| Check the router's signature (HMAC, body hash) | | 0.97 ms |

The cryptography was about 2 ms in total. Most of the cost was zod building each schema's internal checks on first use. Spin starts every request from the build snapshot (ADR 0014), so every request paid that setup again. The fix: each app parses one valid sample per request-path schema at build time (`warmValidators()`, `packages/contracts/src/warm.ts`, addendum to ADR 0014), so the snapshot holds schemas that are already built. A local check on a different, slower machine (not the test machine) showed the effect per step: after the change the token schemas took under 1 ms together, and the gateway's chat schema 0.3 ms against 8 ms before. On the test machine the added p95 fell from 26.24 ms to 14.45 ms, and the issuer from 10.92 ms to 8.03 ms. The fix was not a candidate for automated code optimisation: it removes repeated setup, not a hot loop.

The first run also had one failed request in 3,002: 503 `AUTH_UNAVAILABLE` in the first second, while the router's key cache was still empty and one request was fetching the keys (ADR 0017: concurrent instances back off rather than all calling the issuer). The load test now sends one untimed request in `setup()`, as the runbook says to do after a deploy ("Warm the cache after a deploy"). The behaviour itself stays: a router that takes traffic before its cache is warm refuses the requests that arrive during the first fetch (changelog, known limitations).

## Test machine

A dedicated test machine: 20-core Arm CPU (Cortex-X925), 121 GB RAM, Linux, otherwise idle. Spin 4.3.1, Node.js 24.24.0, k6 2.4.0, Jaeger 2.23.0 in Docker. The mock, the issuer, the gateway, four routers, Jaeger and k6 all ran on the same machine.

## Reproduce

```sh
npm run gen:dev && npm run build
docker compose -f deploy/local/compose.yaml up -d
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh            # mock baseline, router, issuer; exit 0 = every threshold met
scripts/stack-down.sh
```
