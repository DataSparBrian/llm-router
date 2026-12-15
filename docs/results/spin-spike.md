# Spin spike results (M1 Task 4)

Date: 2026-12-15. Commit: `e332be7`. Machine: dedicated test machine, 20 cores, Linux arm64, Spin 4.3.1, Node.js 26.15.0. Two throwaway Spin apps (TypeScript, `@spinframework/build-tools` 2.1.3) and the repository's mock provider at `timeScale` 0.2. Spike code was not merged.

## Results

| # | Assumption | Result | Evidence |
|---|---|---|---|
| 1 | A file mounted with `{ source, destination = "/config/x.yaml" }` can be read inside the handler | Pass, two ways | Direct `wasi:filesystem/preopens` reader: 31 bytes read and parsed. `@spinframework/wasi-ext` 0.2.0 also works, but only with its esbuild plugin, which shims `fs`, `path`, `process` and `Buffer` |
| 2 | `allowed_outbound_hosts = ["{{ upstream_origin }}"]` accepts an origin-only variable and blocks other hosts | Pass | A fetch to an unlisted host failed with `NetworkError` |
| 3 | `new Response(upstream.body)` streams chunk by chunk | Pass | Chunks arrived at 0, 0, 4, 9, 14, 19 ms (mock gap 4 ms) |
| 4 | Idle timeout as a race between `reader.read()` and a timer | Pass | Stalled upstream: error event written and stream closed at 2,011 ms (`idle_ms` 2000) |
| 5 | `AbortController` on a pending `fetch` enforces a header timeout | **Fail** | With headers delayed 3 s and a 1,000 ms abort, the full answer arrived after 3 s; the abort had no effect |
| 5b | Header timeout as a race between `fetch()` and a timer | Pass | 502 returned at 1,002 ms (client saw 1,013 ms); the next request through the same app was normal |
| 6 | Two apps with different `OTEL_SERVICE_NAME` produce one trace, fetched by a known `traceparent` trace id | Pass | 8 spans from `spike-edge` and `spike-gw` in one trace, visible in Jaeger 2 s after the request (`OTEL_BSP_SCHEDULE_DELAY` 500) |
| 7 | zod (`jitless`) and yaml run inside the bundle | Pass | `.wasm` size: 22.4 MB with zod, yaml and wasi-ext shims; 12.8 MB for an app with only spin-variables |
| 8 | Variables, component-level mapping, optional secret | Pass | Mapped values read; an empty optional secret reads as `""`; an undeclared variable reads as `null` |
| 9 | The inbound body can be read incrementally and reading stops at 1 MiB | Pass | 2 MiB body: reading stopped after 1,051,648 bytes; 5-byte body read in full |
| 10 | The guest sees the inbound `traceparent` | Pass | Header value returned unchanged |
| 11 | `console.log` reaches the captured stdout | Pass | Log lines present in both apps' stdout files; the prompt marker never appeared |
| 12 | What a client of the first app sees when the second app's stream breaks | **Silent** | With plain pass-through, the client got HTTP 200 and a clean close after 3 chunks; nothing marks the answer as incomplete. When the gateway appends an SSE error event, the event passes through the edge app unchanged |
| 13 | Latency (time to first byte, 100 sequential requests) | Measured | Direct to mock: median 0.36 ms, p95 0.61 ms. Through one Spin app: median 2.57 ms, p95 3.53 ms. Through two Spin apps: median 4.93 ms, p95 5.88 ms. Reading, parsing and validating a config file adds about 3.0 ms median per request (4.32 ms against 1.32 ms for `/healthz`) |

## Consequences for the plan

1. **Timeouts are races, not aborts.** Header and total deadlines on outbound calls (gateway to provider, router to gateway) race `fetch()` against a timer. The abandoned upstream request is not cancelled; cancelling it is revisited in M7.
2. **Mounted files are read through `wasi:filesystem` directly**, in a small Spin-only module, instead of `@spinframework/wasi-ext`. The library needs a plugin that injects Node.js shims, which the runtime-source lint rule exists to prevent.
3. **The gateway's SSE error event is required**, not optional: without it a broken provider stream reaches the client as a complete answer (item 12).
4. **Provisional latency target:** the router path is two Spin hops plus two config reads, about 11 ms median from the figures above. The proposed provisional router-added p95 time-to-first-byte target is **25 ms**, measured in Task 9 and confirmed or revised in M3.
5. Reading config per request costs about 3 ms per app. Acceptable for M1; caching or build-time embedding is an M3 optimization if the measured SLO needs it.
