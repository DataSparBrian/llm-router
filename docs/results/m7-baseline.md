# M7 baseline: router-added latency with retries and idempotency keys

Date: 2026-12-29. New build: `b74877a`; old build: v0.6.1. Script: `scripts/bench-m7.sh`, four rounds on a dedicated test machine (NVIDIA GB10, 10 fast and 10 slow Arm cores) with production settings (`STACK_TIMEOUTS=production`), tracing and metrics on, the model check off, Spin 4.3.1 and k6 2.4.0. Both builds ran on one stack and were loaded in turn, in alternating order. Every figure was recomputed from the raw k6 summaries, which are kept but not published.

## Result

**The 35 ms target for priced tiers is met on the normal path, but missed with an idempotency key, by up to 1.7 ms.** With the first tier down it is missed in two of four rounds, by at most 0.04 ms. The 25 ms target for free tiers is met with about 4 ms of room.

Router-added p95 time to first byte at 1 KiB with 64 detectors per tenant, ms, rounds 1 to 4. Each run: 50 streaming requests a second for 60 s, about 3,000 requests, none dropped.

| Run | Target | v0.6.1 | New build | Difference of the means |
|---|---|---|---|---|
| Priced (`small`) | 35 | 33.84 / 33.87 / 33.76 / 33.97 | 34.65 / 34.63 / 34.49 / 34.55 | 0.72 |
| Priced, with an idempotency key | 35 | – | **36.37 / 36.35 / 36.38 / 36.67** | 1.86 over priced |
| Free (`economy`) | 25 | 20.20 / 20.35 / 20.47 / 20.38 | 21.04 / 21.03 / 20.98 / 21.16 | 0.70 |
| First tier down | 35 | 34.12 / 34.27 / 34.32 / 34.35 | **35.03** / 34.90 / **35.04** / 34.83 | 0.68 |

The mock alone took 0.71 / 0.66 / 0.63 / 0.65 ms at p95, already subtracted.

The two builds do not measure the same moment. v0.6.1 sent its headers before the provider's first content; the new build sends them with it (ADR 0026). The new figure is therefore the time to the first content, which for v0.6.1 was later than its first byte.

An idempotency key costs two more calls to the quota store: the claim, and marking it answered just before the first byte (ADR 0028).

## A failing provider

- **First tier answers 500 for the whole run.** v0.6.1 failed 14 or 15 of about 3,000 requests per run, those that opened the breaker or probed the tier. The new build failed none. The retried ones waited longer: the longest first byte was 436 to 470 ms, and p99 rose from about 38 ms to 41 to 44 ms.
- **First tier's provider killed for 15 s** at 50 requests a second. No request failed before its answer started. Five that were being answered at that moment ended with the error event, as designed. 19 requests were retried and answered by another tier, start to end in at most 531 ms (a normal answer takes about 140 ms). Then the breaker sent traffic elsewhere.
- **First tier's provider frozen for 15 s**, connections open but silent, at 10 requests a second. **Clients waited about 10 s**, the limit for a provider's headers, before another tier answered: 49 requests did, and none failed. The breaker cannot open before the first of these limits runs out. The load tool also ran out of free clients and left out 27 requests, so more would have waited.

## Limits of these results

1. **The model check was off.** M6 measured about 0.5 ms for it on the priced tier, so a priced request with the check on would come to about 35 ms. That was not run.
2. **A key was not measured together with a tier down.**
3. **One run each** for the killed and the frozen provider.
4. **One machine, no network.** With a network between the services, each call adds its round trip, and the router now opens a connection per call (`apps/router/runtime-config.toml`).
5. **1 KiB prompts only.** M5 has the larger sizes.

## Reproduce

The header of `scripts/bench-m7.sh` has the commands; `OLD_DIR` is a checkout of v0.6.1.
