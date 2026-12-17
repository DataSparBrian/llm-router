# M4 baseline: router-added latency with budgets, the ledger's own cost, and headroom

Date: 2026-12-17. App code: `be63580` (main after #40, Task 5) with this task's load-test changes (`tests/load/ledger.k6.js`, `scripts/bench.sh`, `LEASE_CHUNK_SHARE` in the local stack). #41 (Task 6) changed only drill scripts, tests and the Collector's metric config, so it does not change these paths; the reserve fix below came after the runs and touches only the branch where a region is short. Scripts: `scripts/bench.sh` (`tests/load/router.k6.js`, `burst.k6.js`, `ledger.k6.js`, `issuer.k6.js`), run on a dedicated test machine with production settings (`STACK_TIMEOUTS=production`), tracing and metrics on.

## Result

**The free-tier target is met; the priced-tier target is not, by a hair.** A request on a free tier, which never calls the ledger, gets 16.37 ms added at p95, against 25 ms (M3: 15.70 ms). A request on a priced tier, which reserves before the call, gets 29.60, 29.99 and 30.45 ms added at p95 in three runs of the same code, against the 30 ms of plan D12: one run of three misses it. The regional reserve itself takes 13.37 ms at p95 at the ledger, against the 13 ms in its README. Plan Task 7 stopped here for the owner, who raised the targets to 35 ms (priced) and 15 ms (reserve), which every run meets (plan D12, Task 7 amendment).

| Run (50 streaming requests a second for 60 s unless stated) | Requests | Failed | Median | p95 | p99 | Max | Added p95 |
|---|---|---|---|---|---|---|---|
| Mock provider directly (baseline), TTFB | 3,002 | 0% | 0.46 ms | 0.77 ms | 0.96 ms | 5.47 ms | |
| Through the router, priced tier (`small`), run 1 | 3,002 | 0% | 25.89 ms | 30.37 ms | 32.04 ms | 142.52 ms | **29.60 ms** |
| The same, run 2 (baseline 0.71 ms) | 3,003 | 0% | 25.92 ms | 30.70 ms | 32.54 ms | 129.88 ms | **29.99 ms** |
| The same, run 3 (baseline 0.73 ms) | 3,003 | 0% | 26.29 ms | 31.18 ms | 32.76 ms | 143.44 ms | **30.45 ms** |
| Through the router, free tier first (`economy`; baseline 0.77 ms) | 3,002 | 0% | 13.70 ms | 17.14 ms | 17.93 ms | 74.82 ms | **16.37 ms** |
| Burst: `dev-client-burst` at 20/s for 10 s, 429 responses | 200 of 202 refused | 0% | 8.79 ms | 11.07 ms | 11.51 ms | 19.05 ms | |
| Issuer, `POST /oauth/token`, 20/s | 1,201 | 0% | 7.88 ms | 8.38 ms | 8.82 ms | 18.51 ms | |

Each router run used `dev-client-load`, whose limits and budget are never reached, so every request was admitted and reserved. The free-tier run is the same stack built with the `restricted` data class listing `economy` first.

## What the budget path costs

From the router's own log fields over the same runs (ms, median / p95):

| | Run 1 | Run 3 | `stream:false`, 600 requests |
|---|---|---|---|
| Reserve call(s), `ledgerMs` | 11.66 / 14.68 | 11.93 / 14.90 | 12.04 / 15.22 |
| Quota call, `quotaMs` | 1.56 / 2.08 | 1.57 / 2.09 | 1.55 / 2.12 |
| Settle before the last byte, `settleMs` | 10.67 / 13.54 | 10.74 / 13.72 | 10.60 / 13.45 |

Run 2 was meant as a free-tier run, but the variant config did not take effect, so it ran priced; its k6 summary is valid, its router logs were not kept.

- **Against the free tier:** the priced runs add 13–14 ms at p95 over the free-tier run, the reserve call's own p95. Nothing else in the path changed.
- **Settle** delays a stream's end, and a `stream:false` answer, by its own time: 13.5 ms at p95, after the last event has been produced. It does not touch the time to first byte.
- **The regional ledger directly** (`tests/load/ledger.k6.js`, 50 reserve and settle pairs a second for 60 s, `dev-tenant-load`): reserve 10.38 / 13.37 ms, p99 14.37 ms; settle 9.67 / 12.09 ms; 0 failures. The router's reserve call adds about 1.3 ms at p95 to that (signing and the outbound request in Wasm). Task 1 measured 12–13 ms for the same path; there is still no single large cost to remove (`docs/results/m4-spike.md`).

## Downgrade and refill paths

- **Downgrade with two reserves:** the stack built with `restricted: [large, small, economy]` and `dev-tenant-load` on `downgrade` with an allowance of 15,000 micro-units, below `large`'s worst case. Every request reserved `large`, was refused, and reserved `small` (3,002 `BUDGET_DOWNGRADED`). Added p95 61.65 ms; `ledgerMs` 41.20 / 47.24 ms. The first reserve costs about 30 ms, not 12, because the region is short each time and asks the global ledger for more, which has nothing left to give: once a downgrade tenant's allowance is spent, every request pays a call to the global ledger before it is downgraded.
- **Refill:** with `lease_chunk_share` at 1 part per million, so that nearly every reserve has to ask the global ledger for more, reserves at 50 a second took 29.28 / 33.97 ms (settle 9.28 / 12.04 ms; 2,999 grants for 3,001 pairs), so a refill costs about 20 ms on top of a reserve. Only 50.12% of checks passed, but that is an artifact of the load test: under concurrency, a k6 settle can reach the ledger for a key whose reserve was refused, and the ledger records that settle as spend, which overdraws the lease. Sequential reserves in the same setup each made one grant and succeeded. The overdraw did expose a real defect, fixed here: a short reserve asked the global ledger only for its own amount and ignored a deficit (a settle above its reservation, or a late settle, can leave the lease negative), so the retry after the grant could still be refused. `ledger_reserve_at` now asks for the deficit too (SQL test added: lease 100, reserve 100, settle 130, then a reserve of 50 is short by 80).

## Headroom

The router run for 30 s at rising rates (`site_max_in_flight` 10,000, so no load band sheds), and the regional ledger directly:

| Requests a second | Router p95 TTFB | `ledgerMs` p95 | Ledger directly, one tenant: reserve p95 | Ledger directly, 20 tenants: reserve p95 |
|---|---|---|---|---|
| 100 | 30.16 ms | 14.38 ms | | |
| 200 | 30.26 ms | 14.87 ms | 12.52 ms, 0 failed | 12.34 ms, 0 failed |
| 400 | 1,502.93 ms, 66.9% failed, 439 dropped | 277.89 ms | 205.43 ms, 4.95% failed | 12.41 ms, 0 failed |

**One tenant's spend in one region is the limit, not the ledger.** M3's quota path held 800 requests a second on one node; with budgets, one node held 200 and collapsed at 400. At 400 a second the ledger served 20 tenants at 12.41 ms p95, but one tenant failed: every reserve and settle of a tenant in a region updates the same balance row, and at that rate they queue on its lock (PostgreSQL at 194% CPU against 54% for 20 tenants). The load test sends all traffic as one tenant, which is the worst case. Rates between 200 and 400 were not narrowed down. The machine also ran the mock, gateways, routers, three ledgers, PostgreSQL, Redis, their proxies, the Collector, Jaeger and k6; PostgreSQL and both proxies sat behind Docker's published ports.

## Reproduce

```sh
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh                                  # mock, router (priced), burst, ledger, issuer
# refill path: restart the stack with LEASE_CHUNK_SHARE=0.000001, give a tenant a budget, then
k6 run -e LEDGER_URL=http://127.0.0.1:3006 -e LEDGER_KID=... -e LEDGER_KEY=... \
  -e TENANT=<tenant> -e AMOUNT_MICRO=1000000 -e ACTUAL_MICRO=1000000 tests/load/ledger.k6.js
# many tenants: -e TENANT=<prefix> -e TENANT_COUNT=20 (each <prefix>-N needs a budget)
```
