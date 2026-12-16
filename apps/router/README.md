# Edge router

Spin app (TypeScript) that receives `POST /v1/chat/completions`, validates the request, runs it through the routing pipeline and relays the answer from the provider gateway. It holds no provider credentials and can reach only the gateway (`allowed_outbound_hosts`).

## Pipeline

```mermaid
flowchart LR
  A[gate<br/>admission] --> B[lookups<br/>tenant, budget] --> C[judge<br/>data class] --> D[decide<br/>tier] --> E[serve<br/>call gateway]
```

In M1 the first four phases are stubs: `gate` and `lookups` pass every request, `judge` assigns the configured fallback data class (the most restrictive, ADRs 0007 and 0013), and `decide` picks the first tier that class allows (`STUB_DEFAULT_TIER`) or refuses with 503 `NO_ALLOWED_TIER`. Later milestones replace one stub each (ADR 0012).

## Settings

| Spin variable | Default | Meaning |
|---|---|---|
| `gateway_origin` | required | `scheme://host:port` of the gateway, no path |
| `gateway_headers_timeout_ms` | 12000 | Streaming: wait this long for the gateway's response headers |
| `gateway_idle_timeout_ms` | 35000 | Streaming: end the stream with an error event after this long without data |
| `gateway_total_timeout_ms` | 125000 | `stream:false`: wait this long for the whole answer |

Each router timeout must stay above the gateway's matching one, so the gateway reports provider failures before the router gives up on the gateway. Routing configuration (tiers, data classes, fallback class) is generated into `config/router.yaml` by `npm run gen:config`, then validated and embedded when the app is built (ADR 0014); an invalid config fails the build.

## Latency target (provisional)

`TARGET_MS` = **25 ms**: the p95 time to first byte the router may add over calling the provider directly, at 50 streaming requests per second. Set from the Task 4 spike, where two Spin hops added about 5.3 ms at p95 over calling the mock directly (100 sequential requests) and reading config cost about 3 ms per request; the rest is headroom for concurrent load. It is checked by `tests/load/router.k6.js` on a dedicated test machine; results are in `docs/results/m1-baseline.md`. Final targets are set in M3.
