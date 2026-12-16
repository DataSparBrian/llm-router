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
| `issuer_origin` | required | `scheme://host:port` of the token issuer (https, or http to the same machine) |
| `region` | required | This router's region; tokens for another region are refused, and it is signed into each gateway request |
| `key_cache_fresh_s` | 300 | Use the cached issuer keys without refreshing for this long (ADR 0017) |
| `key_cache_stale_s` | 86400 | Keep verifying with cached keys this long if the issuer is unreachable; after that, 503 |
| `assertion_key` | required, secret | HMAC key (base64url, at least 32 bytes) that signs each gateway request (ADR 0016) |
| `assertion_kid` | required | Its key id, sent with each signature |
| `gateway_audience` | required | The gateway's name, signed into each request so a signature is valid for one gateway only |

Each router timeout must stay above the gateway's matching one, so the gateway reports provider failures before the router gives up on the gateway. Routing configuration (tiers, data classes, fallback class) is generated into `config/router.yaml` by `npm run gen:config`, then validated and embedded when the app is built (ADR 0014); an invalid config fails the build.

## Authentication

Every chat request needs `Authorization: Bearer <token>` from the issuer (`apps/issuer/README.md`). The router checks it after the path and method and before reading the body: missing or malformed is 401 `AUTH_REQUIRED`, a token that fails verification (signature, expiry, issuer, audience, region) is 401 `TOKEN_INVALID`, a token without the `chat` scope is 403 `INSUFFICIENT_SCOPE`, and no usable issuer keys is 503 `AUTH_UNAVAILABLE` with `Retry-After`. The tenant comes from the token, and the log line for each request carries `tenant`, `sub`, `kid` and `jti`, never the token. The issuer's public keys are cached in the `auth-keys` key-value store (`runtime-config.toml` locally); see the runbook for rotation, outages and cache warm-up. Each request to the gateway carries an HMAC signature over its method, path, request id, region and body; the gateway refuses unsigned requests.

## Latency target (provisional)

`TARGET_MS` = **25 ms**: the p95 time to first byte the router may add over calling the provider directly, at 50 streaming requests per second. Set from the Task 4 spike, where two Spin hops added about 5.3 ms at p95 over calling the mock directly (100 sequential requests) and reading config cost about 3 ms per request; the rest is headroom for concurrent load. It is checked by `tests/load/router.k6.js` on a dedicated test machine; results are in `docs/results/m1-baseline.md` (16.43 ms) and, with authentication, `docs/results/m2-baseline.md` (14.45 ms). Final targets are set in M3.
