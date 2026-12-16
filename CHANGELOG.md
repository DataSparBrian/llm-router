# Changelog

All notable changes to this project. Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, any release may change the API.

## [0.2.0] - 2026-12-16

M2, authentication: every chat request carries a short-lived signed token from a new issuer, and every router-to-gateway request is signed, so only known clients reach the router and only routers reach the gateway.

### Added

- Token issuer (Spin, TypeScript): OAuth 2.0 client credentials at `POST /oauth/token`, EdDSA tokens with a 15-minute default lifetime (ADR 0015), public keys at `/.well-known/jwks.json`, hashed client secrets, scopes per client. OpenAPI file `issuer.yaml`.
- Router: bearer token check before the request body is read; 401 `AUTH_REQUIRED` and `TOKEN_INVALID` (with `WWW-Authenticate`), 403 `INSUFFICIENT_SCOPE`, 503 `AUTH_UNAVAILABLE` with `Retry-After`. Tenant from the token; `tenant`, `sub`, `kid`, `jti` on log lines; the token is never logged.
- Router: issuer keys cached in a Spin key-value store, refreshed at most every 30 s once older than `key_cache_fresh_s`, and still used for `key_cache_stale_s` while the issuer is unreachable (ADR 0017).
- Router-to-gateway HMAC signature over method, path and query, request id, time, audience, region and body hash (ADR 0016). The gateway checks the header before reading the body and the signature before looking up the tier, refuses anything else with 401 `ASSERTION_INVALID`, and accepts two keys at once for rotation.
- Request-path schemas are warmed at build time (`warmValidators`, addendum to ADR 0014), which cut the router-added p95 from 26.24 ms to 14.45 ms.
- Development keys and clients generated per checkout (`npm run gen:dev`); none are in the repository.
- `scripts/issuer.sh` to stop, start and rotate the local issuer; runbook sections: get a token, rotate the signing key, issuer down, purge the key cache, warm the cache after a deploy.
- End-to-end proof in CI: forged, expired and wrong-region tokens refused, unsigned gateway calls refused, service through an issuer outage, key rotation without failed requests, and a router with no reachable issuer refusing with 503.
- Load tests carry a token; issuer load test; M2 baseline (`docs/results/m2-baseline.md`): router adds 14.45 ms at p95 (target 25 ms), issuer p95 8.03 ms (target 50 ms).

### Changed

- Chat requests to the router now require a token, and requests to the gateway require the router's signature. Clients of 0.1.0 must fetch a token first.
- New required Spin variables: router `issuer_origin`, `region`, `assertion_key`, `assertion_kid`, `gateway_audience`; gateway `assertion_keys`, `gateway_audience`, `region`; issuer `signing_key`, `signing_kid`.

### Known limitations

- A router that takes traffic before its key cache is filled answers 503 `AUTH_UNAVAILABLE` to requests that arrive while the first key fetch is in flight. Warm each new router with one request before sending it traffic (runbook).
- Revoking a single token before it expires is not supported; tokens are short-lived instead. Removing a signing key takes effect when routers next refresh, or at once after purging their caches.
- The issuer is not traced. Metrics still arrive in M3.
- Secrets are Spin variables; a secret-store variable provider is chosen in M9.

## [0.1.0] - 2026-12-15

M1, walking skeleton: one streamed chat request travels client → edge router → provider gateway → model and back, traced across both apps, with a reason code on every chat response and on the log line that ends each request.

### Added

- Edge router (Spin, TypeScript): `POST /v1/chat/completions` (OpenAI chat-completions subset), five-phase pipeline with stub stages, `/healthz`.
- Provider gateway (Spin, TypeScript): one route per configured tier, the only component that can hold provider keys, streaming passthrough with header, idle and total deadlines.
- Contracts package: request schema, status and reason table, error body, OpenAPI 3.1 files for both apps (generated parts checked in CI), config schemas, prompt-free structured logger.
- Failure handling: every provider or gateway failure becomes a fixed error body or, mid-stream, one SSE error event instead of `[DONE]`; never a silent cut-off stream.
- Config is parsed and validated when each app is built and embedded in it (ADR 0014); an invalid config fails the build instead of failing requests.
- One request body limit (1 MiB) for both apps; invalid UTF-8 refused.
- A provider's own error event inside a stream is replaced by the fixed `UPSTREAM_ERROR` event; provider text never reaches the client.
- The gateway sends a provider key only over https (or plain http to the same machine).
- Deterministic mock provider with five switchable faults.
- Tests: unit tests, Spin smoke tests per app, end-to-end tests of streaming, faults and tracing against the full stack with Jaeger; all in CI.
- Local stack scripts, runbook (`docs/runbooks/local.md`), load test (`tests/load/router.k6.js`), M1 baseline (`docs/results/m1-baseline.md`).

### Known limitations

- Router → gateway calls are not authenticated (M2).
- No retries or tier fallback (M7); no metrics (M3).
- One Spin variable per tier origin.
- A config change needs a rebuild and redeploy of the app (ADR 0014).
- Under Spin 4.3.1 a client that disconnects mid-stream is not reported to the app: the upstream call continues until it ends or the idle timeout fires, and no final log line is written for that request.
- Router log lines carry a `traceId` only when the client sends `traceparent`; gateway lines always do. Join router logs to a trace through the `requestId`.
- Data of any kind, including SSE comments, resets the idle timeout; there is no cap on total stream length yet (M7).

[0.2.0]: https://github.com/DataSparBrian/llm-router/releases/tag/v0.2.0
[0.1.0]: https://github.com/DataSparBrian/llm-router/releases/tag/v0.1.0
