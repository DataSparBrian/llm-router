# M9 baseline: router-added latency through the edge

Date: 2027-01-01. Build: `99ca409`. Script: `scripts/bench-m9.sh`, four rounds on a dedicated test machine (NVIDIA GB10, 10 fast and 10 slow Arm cores) with production settings (`STACK_TIMEOUTS=production`), tracing and metrics on, the model check off, Spin 4.3.1 and k6 2.4.0. The three ways into region A shared one stack and were loaded in turn, in alternating order. Every figure was recomputed from the raw k6 summaries, which are kept but not published.

## Result

**Both targets are met through the edge: 40 ms for priced tiers and 25 ms for free ones.** The edge, which decrypts the connection, costs about 0.4 ms at the median and 0.4 to 0.5 ms at p95. A connection that first reaches the other region's edge and is passed on, still encrypted, takes at most 0.2 ms more at p95. That holds on one machine only: between real regions the distance comes on top.

Added p95 time to first byte at 1 KiB with 64 detectors per tenant, ms, rounds 1 to 4. Each load: 50 streaming requests a second for 60 s, about 3,000 requests, none failed and none dropped.

| Tier | Way in | Target | Added p95 | Mean | Over the router alone |
|---|---|---|---|---|---|
| Priced (`small`) | Straight to the router, as before M9 | 40 | 27.00 / 26.70 / 26.88 / 26.63 | 26.80 | – |
| Priced | Through the region's own edge | 40 | 27.25 / 27.14 / 27.13 / 27.20 | 27.18 | 0.4 |
| Priced | Passed on by the other region's edge | none | 27.08 / 27.32 / 27.26 / 27.22 | 27.22 | 0.4 |
| Free (`economy`) | Straight to the router | 25 | 16.09 / 16.08 / 16.11 / 16.06 | 16.09 | – |
| Free | Through the region's own edge | 25 | 16.55 / 16.52 / 16.58 / 16.57 | 16.55 | 0.5 |
| Free | Passed on by the other region's edge | none | 16.64 / 16.78 / 16.88 / 16.71 | 16.75 | 0.7 |

The mock alone took 0.53 to 0.60 ms at p95, already subtracted. A passed-on connection has no target, because it is always a DNS mistake (ADR 0031).

The slowest single request of the run took 158 ms, straight to the router; through an edge it was 108 ms. Such single slow requests appear on all three ways, and their cause was not looked for. The p99 was at most 29.2 ms on the priced tier and 18.3 ms on the free one.

## Limits of these results

1. **Opening a connection is not in these figures.** k6 keeps its 50 connections open, and the time to first byte starts after the handshake. The slowest handshake took 11.3 ms, every other load's slowest at most 2.0 ms, on a machine without network distance.
2. **One machine, no network, 1 KiB prompts.** Both edges, both regions' services and the load tool shared it. Other services on the machine were idle but running.
3. **Not repeated through the edge:** an idempotency key, a first tier down, and a killed or frozen provider. M8 measured them straight to the router (`docs/results/m8-baseline.md`); the edge treats those requests like any other.
4. **No earlier release ran beside this build**, so these figures say what the edge costs, not whether the router itself became faster or slower since v0.8.0.
5. **The model check was off.** M6 measured about 0.5 ms for it on the priced tier.

## Reproduce

The header of `scripts/bench-m9.sh` has the commands.
