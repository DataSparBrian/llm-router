# M5 baseline: router-added latency with screening, the model check's path cost, and headroom

Date: 2026-12-28. App code: `cdb158a` (main after #55), unchanged. Main already carries M6 work (#56 to #63), which these runs do not measure, so `v0.5.0` is released from `cdb158a` plus documentation. Script: `scripts/bench-m5.sh` (`tests/load/router.k6.js`), run on a dedicated test machine (NVIDIA GB10, 10 fast and 10 slow Arm cores) with production settings (`STACK_TIMEOUTS=production`), tracing and metrics on, Spin 4.3.1 and k6 2.4.0. Every figure was recomputed from the raw k6 summaries and logs, which are kept but not published.

## Result

**Both targets are met in every run.** With 64 detectors per tenant and a 1 KiB prompt, the router adds at most 32.89 ms at p95 on a priced tier (target 35 ms) and 18.86 ms on a free tier (target 25 ms). The priced tier has about 2 ms of room left. Larger prompts have no target and cost more: up to 92.25 ms priced and 77.24 ms free at 64 KiB.

Router-added p95 time to first byte, ms, runs 1 / 2 / 3. Each run: 50 streaming requests a second for 60 s, 3,002 or 3,003 requests, 0 failed, 0 dropped. "Model check on" samples 40% of requests, 20 checks a second, the rate the reference model sustained in `docs/results/m5-spike.md`.

| Prompt | Tier | Target | Model check off | Model check on |
|---|---|---|---|---|
| 1 KiB | Priced (`small`) | 35 | 31.74 / 31.76 / 31.64 | 32.89 / 32.79 / 32.70 |
| 1 KiB | Free (`economy`) | 25 | 18.19 / 18.18 / 18.21 | 18.86 / 18.84 / 18.84 |
| 16 KiB | Priced | none | 41.66 / 41.89 / 42.14 | 42.60 / 42.53 / 42.59 |
| 16 KiB | Free | none | 25.58 / 25.74 / 25.82 | 26.79 / 26.56 / 26.82 |
| 64 KiB | Priced | none | 88.49 / 92.25 / 88.82 | 92.15 / 89.54 / 88.99 |
| 64 KiB | Free | none | 66.48 / 67.07 / 67.58 | 77.24 / 67.51 / 68.10 |

The same 1 KiB runs before subtracting the mock's own p95 (0.54 to 0.77 ms), run 1, ms:

| Run | Median | p95 | p99 | Max |
|---|---|---|---|---|
| Priced, check off | 27.71 | 32.51 | 34.36 | 151.07 |
| Free, check off | 15.08 | 18.87 | 19.83 | 28.66 |
| Priced, check on | 28.28 | 33.64 | 35.44 | 163.09 |
| Free, check on | 15.68 | 19.56 | 20.46 | 26.55 |

## What screening costs

From the router's own log over the runs with the check off, both tiers together (ms, median / p95, lowest to highest of three runs):

| Prompt | Scan, `scanMs` | Reserve, `ledgerMs` | Quota, `quotaMs` |
|---|---|---|---|
| 1 KiB | 0.62–0.63 / 1.18 | 11.86–11.92 / 14.92–15.02 | 1.62 / 2.15–2.16 |
| 16 KiB | 3.89 / 7.67–7.68 | 12.34–12.54 / 18.14–18.31 | 1.61–1.62 / 2.14–2.15 |
| 64 KiB | 14.36–14.37 / 28.35–28.38 | 15.20–15.66 / 37.34–38.41 | 1.59–1.60 / 2.17–2.18 |

- **Per KiB of text**, the scan takes 0.22 ms at the median and 0.44 ms at p95 at 64 KiB.
- **No scan reached the 50 ms deadline** in any run; the longest took 37.99 ms.
- **The scan is only part of the cost of a large prompt.** On a free tier the median time to first byte rises from about 15 ms at 1 KiB to 45 ms at 64 KiB, and the scan explains about 14 ms of that. The rest is probably reading, parsing and re-serialising the prompt in the router and the gateway; that was not measured separately. The ledger call also slows with 64 KiB prompts; the cause was not investigated.

## The model check

The check runs after the answer, so it should not touch the first byte (ADR 0022). With it on, added p95 at 1 KiB was still about 1.1 ms higher on the priced tier and 0.7 ms higher on the free one. The runs with it on came after those with it off, on one shared machine, so this does not show whether the check or something else caused it.

Delay to the end of the answer beyond the delay to the first byte, 1 KiB, ms, runs 1 / 2 / 3. It is a difference between p95s, so an estimate, not a p95 of the difference. On the priced tier it includes the settle.

| Tier | Check off | Check on |
|---|---|---|
| Priced | 12.21 / 12.20 / 12.27 | 17.57 / 18.75 / 18.10 |
| Free | 0.14 / 0.41 / 0.31 | 7.66 / 7.37 / 7.51 |

**The classifier's own time**, excluding the model call, was 4.69 / 4.70 / 4.70 ms at p95 at 1 KiB (2,412, 2,432 and 2,424 checks), against its 15 ms target.

## Headroom

One priced tenant, 1 KiB, check off, 30 s at each rate (`site_max_in_flight` 10,000, so no load band sheds):

| Requests a second | p95 time to first byte (mock not subtracted) | Failed | Dropped |
|---|---|---|---|
| 100 | 32.30 ms | 0% | 0 |
| 200 | 32.28 ms | 0% | 0 |
| 400 | 1,881.00 ms | 63.01% | 529 |

M4 showed the same shape: it held 200 a second and collapsed at 400, because one tenant's requests in a region queue on one balance row (`docs/results/m4-baseline.md`). The cause was not measured again here.

## Router size and memory

- The router's Wasm file was 111.2 MB with the dev stack's tenants.
- The router process held 759 MiB when idle and 1,020 MiB after the runs with the check off; 805 and 1,067 MiB with it on.

Controls: single 30 s runs at 1 KiB with the check off, the same day; p95 time to first byte, mock not subtracted:

| Build | Wasm file | Priced | Free |
|---|---|---|---|
| M4's measured code, `be63580` | 22.9 MB | 30.78 ms | not run |
| `cdb158a`, the two load tenants cut to 1 detector each | 22.8 MB | 31.29 ms | 18.06 ms |
| `cdb158a`, as measured above | 114.6 MB | 32.51 ms | 18.91 ms |
| The same, stack on the 10 fast cores, k6 on the slow ones | 114.6 MB | 23.27 ms | 12.73 ms |

Each full detector set adds about 46 MB to the file ((114.6 − 22.8) / 2), more than the 20 to 25 MB an earlier local check gave. Together the two cost about 1 ms at p95. The control build of `cdb158a` was 3.4 MB larger than the one in the main runs; why was not checked. Which cores the stack runs on matters more: the fast ones took about 30% off.

## Limits of these results

1. **The model was a fake.** Checks called the mock's decision endpoint, so the "on" figures are the cost of the path, not of a real model. The spike measured 202 to 203 ms at p95 for the reference model at 20 checks a second.
2. **At 16 and 64 KiB the model was never asked.** Those prompts are over `model.max_text_bytes` (8,192), so the classifier answered `incomplete` and the router logged `model_unavailable`, 2,365 to 2,467 times per size and run. The router still made the call, which still delayed the end of the answer.
3. **One unexplained outlier.** An 8 s trial run before these added 114.90 ms (priced) and 43.04 ms (free) at 1 KiB. It did not happen again and its cause is unknown.
4. **One 64 KiB run stands out.** Free, check on, run 1 (77.24 ms) is about 10 ms above the other two. Not investigated.

Not measured in M5: the router's start-up time against the number of tenants, so `router.max_wasm_mb` on main (150) is still a placeholder; and a 256 KiB prompt, so the 64 KiB screening limit stays.

## Reproduce

```sh
MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build     # model check off; 0.4 for the runs with it on
export STACK_TIMEOUTS=production SITE_MAX_IN_FLIGHT=10000
scripts/stack-up.sh && scripts/wait-ready.sh
LABEL=off-1 scripts/bench-m5.sh                          # 1, 16 and 64 KiB, priced and free
node scripts/classifier-slo.ts .stack/logs/classifier-a.log
```
