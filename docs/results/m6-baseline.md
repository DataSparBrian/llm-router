# M6 baseline: router-added latency with tier choice, health and capacity

Date: 2026-12-29. App code: `4e7fb48` (the same tree as main at `3bb533d`). Script: `scripts/bench-m6.sh` (`tests/load/router.k6.js`), three rounds on a dedicated test machine (NVIDIA GB10, 10 fast and 10 slow Arm cores) with production settings (`STACK_TIMEOUTS=production`), tracing and metrics on, the model check off, Spin 4.3.1 and k6 2.4.0. Every figure was recomputed from the raw k6 summaries and router logs, which are kept but not published.

## Result

**Both targets are met in every run, with little room left on priced tiers.** At 1 KiB with 64 detectors per tenant, the router adds at most 34.24 ms at p95 on a priced tier (target 35 ms) and 20.39 ms on a free tier (target 25 ms). A tier that is down or nearly full does not change that much. M5 left 3.2 ms on the priced tier with the model check off; M6 used about 2.2 ms of it in normal running.

Router-added p95 time to first byte, ms, runs 1 / 2 / 3. Each run: 50 streaming requests a second for 60 s, 3,000 or 3,001 load requests, none dropped.

| Run | Target | Added p95 | Failed requests |
|---|---|---|---|
| Priced, no store call in `decide` | 35 | 32.99 / 32.99 / 33.02 | 0 |
| Priced (`small`) | 35 | 33.95 / 33.80 / 33.94 | 0 |
| Free (`economy`) | 25 | 20.25 / 20.39 / 20.37 | 0 |
| First tier down, traffic on the next | 35 | 34.14 / 34.22 / 34.24 | 16 / 15 / 15 |
| First tier 40 slots short of Standard's limit | 35 | 33.79 / 34.07 / 34.07 | 0 |
| Budget downgrade, two reserves | none | 48.42 / 48.46 / 48.74 | 7 / 2 / 1 |

Before subtracting the mock's own p95 (0.75 / 0.66 / 0.68 ms), run 1, ms:

| Run | Median | p95 | p99 | Max |
|---|---|---|---|---|
| Priced, no store call | 28.58 | 33.74 | 35.90 | 161.65 |
| Priced | 29.31 | 34.70 | 36.61 | 41.91 |
| Free | 17.08 | 21.01 | 22.05 | 32.61 |
| First tier down | 29.49 | 34.89 | 38.55 | 80.56 |
| First tier nearly full | 29.57 | 34.55 | 36.38 | 65.36 |
| Budget downgrade | 42.57 | 49.17 | 52.52 | 98.56 |

## Where the time goes

From the router's own log, ms, median / p95, lowest to highest of three runs:

| Run | `decide`'s store call, `capacityMs` | Reserve, `ledgerMs` | Quota, `quotaMs` |
|---|---|---|---|
| Priced, no store call | none | 11.94–11.95 / 14.94–15.11 | 1.57–1.59 / 2.08–2.09 |
| Priced | 0.88–0.89 / 1.28–1.29 | 11.68–11.80 / 14.89–14.98 | 1.57–1.59 / 2.07–2.09 |
| Free | 0.86–0.88 / 1.28–1.29 | none | 1.60–1.62 / 2.14–2.17 |
| First tier down | 0.83–0.84 / 1.23–1.26 | 11.70–11.73 / 14.94–15.01 | 1.57–1.59 / 2.09–2.10 |
| First tier nearly full | 0.89 / 1.30–1.31 | 11.69–11.91 / 14.92–15.03 | 1.57–1.58 / 2.07–2.11 |
| Budget downgrade | 0.87 / 1.29 | 24.77–24.89 / 29.43–29.62 | 1.53–1.55 / 2.07–2.08 |

- **The store call costs about 0.9 ms** of added p95: 33.80–33.95 ms with it, 32.99–33.02 ms without. A site that states no capacity and gets no session names does not pay it.
- **The rest of M6 costs about 1.3 ms**, against M5's 31.64–31.76 ms. That compares runs on two days, not side by side, and was not broken down.
- **The reserve costs what it did in M5** (14.92–15.02 ms at p95), so the change that keeps an unreachable ledger from ending a request (#67) added nothing measurable.

## Tier down, tier nearly full

- **Down:** the first tier answered 500 for the whole run. The requests that opened its breaker, and one probe about every 5 s after that, failed with `UPSTREAM_ERROR`: 15 or 16 of about 3,000. The rest went to the next tier in the tenant's list.
- **Nearly full:** 360 of the first tier's 500 slots were taken before the run, 40 below Standard's limit of 400. No request was refused.

## Budget downgrade

M4 measured 61.65 ms for the same path. It is now 48.42 to 48.74 ms, and the ledger's share fell from 41.20 / 47.24 ms to about 24.8 / 29.5 ms, because a region that was told the global ledger has nothing left stops asking for 5 s.

Seven, two and one requests per run were refused `BUDGET_EXHAUSTED`, and between 7 and 92 were served by a tier other than `small`. The allowance is 15,000 micro-units, so a few overlapping reservations use it up for a moment; a request reserves at most twice.

## Limits of these results

1. **The model check was off.** With it on, M5's priced runs were about 1.1 ms slower at p95, and whether the check caused that was not settled. The same difference here would put a priced tier at about 35 ms, so the target with the check on is **not shown to be met**.
2. **No request named a session.** Pins are read and written in the same store call, but their cost was not measured separately.
3. **One machine, no network.** Redis, the ledger's database and every service ran on the same machine. A production store call adds network time and TLS.
4. **1 KiB only**, apart from the downgrade run, which uses M4's one-line prompt. M5 has the larger sizes.

Still not measured: the router's start-up time against the number of tenants (the Wasm file was 111.1 MB; `router.max_wasm_mb` stays a placeholder), and a 256 KiB prompt.

## Reproduce

```sh
MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build
docker compose -f deploy/local/compose.yaml up -d
export STACK_TIMEOUTS=production SITE_MAX_IN_FLIGHT=10000
DECIDE_TIER_MAX_IN_FLIGHT=economy:500,small:500,large:500 scripts/stack-up.sh && scripts/wait-ready.sh
LABEL=1 scripts/bench-m6.sh
scripts/stack-down.sh
```
