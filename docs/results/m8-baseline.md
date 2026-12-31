# M8 baseline: router-added latency and memory with the output check

Date: 2026-12-31. New build: `bbff6dc` (M8; its apps are those of `d375d1a`). It was compared in two runs, with v0.7.0 and with `8b418ad`, the last build before M8, which has the speed task's changes but no output check. Script: `scripts/bench-m7.sh`, four rounds per run on a dedicated test machine (NVIDIA GB10, 10 fast and 10 slow Arm cores) with production settings (`STACK_TIMEOUTS=production`), tracing and metrics on, the model check off, Spin 4.3.1 and k6 2.4.0. Both builds of a run shared one stack and were loaded in turn, in alternating order. Every figure was recomputed from the raw k6 summaries, which are kept but not published.

## Result

**Both targets are met: 40 ms for priced tiers and 25 ms for free ones.** The output check costs about 3 ms at p95. The speed task before it won about 7 ms, so M8 is about 4 ms faster than v0.7.0.

Router-added p95 time to first byte at 1 KiB with 64 detectors per tenant, ms, rounds 1 to 4. Each load: 50 streaming requests a second for 60 s, about 3,000 requests, none failed and none dropped.

### Against v0.7.0

| Run | Target | v0.7.0 | M8 | Difference of the means |
|---|---|---|---|---|
| Priced (`small`) | 40 | 31.54 / 31.64 / 31.61 / 31.63 | 27.41 / 27.38 / 27.44 / 27.30 | −4.2 |
| Priced, with an idempotency key | 40 | – | 28.99 / 29.12 / 29.08 / 29.24 | 1.7 over priced |
| Free (`economy`) | 25 | 20.89 / 20.99 / 20.93 / 21.04 | 16.67 / 16.80 / 16.71 / 16.94 | −4.2 |
| First tier down | 40 | 31.82 / 31.87 / 31.81 / 31.91 | 27.42 / 27.44 / 27.62 / 27.57 | −4.3 |

v0.7.0 ran as released, without the memory setting that M8's changelog recommends. It measured about 3 ms less than in its own baseline two days earlier, on the same machine. So compare builds only within one run.

### Against the build without the check

Both builds keep 10 MB per request slot (`OLD_KEEP_RESIDENT=1`).

| Run | Target | Without the check | M8 | Difference of the means |
|---|---|---|---|---|
| Priced (`small`) | 40 | 24.47 / 24.44 / 24.40 / 24.34 | 27.86 / **35.27** / 27.71 / 27.76 | 5.2; 3.4 without round 2 |
| Priced, with an idempotency key | 40 | – | 29.49 / **36.53** / 29.38 / 29.44 | – |
| Free (`economy`) | 25 | 13.78 / 14.01 / 13.95 / 13.99 | 16.82 / 17.03 / 16.94 / 16.91 | 3.0 |
| First tier down | 40 | 24.67 / 24.81 / 24.89 / 24.70 | 27.79 / 27.81 / 27.79 / 27.84 | 3.0 |

The two high values in round 2 are still under the target. A system maintenance job (package and firmware checks) ran on the machine at that moment. That is the likely cause, but only the timing points to it. The other seven rounds of each load lie within 0.6 ms of each other.

The mock alone took 0.56 to 0.64 ms at p95, already subtracted.

The speed task's own goal, a priced request with an idempotency key under 35 ms, is met in seven of eight rounds (28.99 to 29.49 ms), with the check included. The disturbed round took 36.53 ms.

## Memory

The check runs as a second component of the gateway app, so **that app needs twice the memory**: about 10 MB more for each open request. The router and the ledger do not change. Peak in MB, one run each:

| Streams open | App | Without the check | M8 |
|---|---|---|---|
| 201 | Router | 2,347 | 2,349 |
| 201 | Gateway | 2,201 | 4,320 |
| 201 | Ledger | 181 | 192 |
| 400 | Router | 4,529 | 4,562 |
| 400 | Gateway | 4,261 | 8,423 |
| 400 | Ledger | 244 | 245 |

In the second case about 560 requests were sent at once. The tier's capacity in this setup let 400 through; the others got 503 `LOAD_SHED`, in both builds alike.

## A failing provider

As in M7, in both runs:

- **Killed for 15 s** at 50 requests a second. No request failed before its answer started. Five that were being answered ended with the error event, as designed. 19 were retried and answered by another tier, start to end in at most 552 ms.
- **Frozen for 15 s**, connections open but silent, at 10 requests a second. 49 requests waited about 10 s before another tier answered, and none failed. Answers already streaming paused and then finished, the longest after 15.1 s. The load tool ran out of free clients and left out 27 requests.

## Limits of these results

1. **No answer held a credential.** The load measures the check's normal path. Text made to be slow to scan costs far more: about 2.6 s of computing for 100 KB on a small cloud machine, against under 0.03 s for prose.
2. **The model check was off.** M6 measured about 0.5 ms for it on the priced tier.
3. **An idempotency key was not measured together with a tier down.**
4. **One run per build** for memory; one per comparison for the killed and the frozen provider.
5. **One machine, no network, 1 KiB prompts.** Other services on the machine were idle but running.

## Reproduce

The header of `scripts/bench-m7.sh` has the commands; `OLD_DIR` is a checkout of v0.7.0, or of `8b418ad` with `OLD_KEEP_RESIDENT=1`. The memory runs opened streams with a small k6 script and read each app's peak memory (`VmHWM`); that script is not in this repository.
