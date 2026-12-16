# Changelog

All notable changes to this project. Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, any release may change the API.

## [0.1.0] - 2026-12-15

M1, walking skeleton: one streamed chat request travels client → edge router → provider gateway → model and back, traced across both apps, with a reason code on every chat response and on the log line that ends each request.

### Added

- Edge router (Spin, TypeScript): `POST /v1/chat/completions` (OpenAI chat-completions subset), five-phase pipeline with stub stages, `/healthz`.
- Provider gateway (Spin, TypeScript): one route per configured tier, the only component that can hold provider keys, streaming passthrough with header, idle and total deadlines.
- Contracts package: request schema, status and reason table, error body, OpenAPI 3.1 files for both apps (generated parts checked in CI), config schemas, prompt-free structured logger.
- Failure handling: every provider or gateway failure becomes a fixed error body or, mid-stream, one SSE error event instead of `[DONE]`; never a silent cut-off stream.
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
- Each app reads and validates its config file on every request (Spin starts a new instance per request); this costs about 9 ms per app and puts the router 6.75 ms over its provisional 25 ms p95 target (`docs/results/m1-baseline.md`, issue #13).
- Under Spin 4.3.1 a client that disconnects mid-stream is not reported to the app: the upstream call continues until it ends or the idle timeout fires, and no final log line is written for that request.
- Router log lines carry a `traceId` only when the client sends `traceparent`; gateway lines always do. Join router logs to a trace through the `requestId`.
- Data of any kind, including SSE comments, resets the idle timeout; there is no cap on total stream length yet (M7).

[0.1.0]: https://github.com/DataSparBrian/llm-router/releases/tag/v0.1.0
