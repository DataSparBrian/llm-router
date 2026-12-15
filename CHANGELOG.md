# Changelog

All notable changes to this project. Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, any release may change the API.

## [0.1.0] - 2026-12-15

M1, walking skeleton: one streamed chat request travels client → edge router → provider gateway → model and back, traced across both apps, with a reason code on every response and log line.

### Added

- Edge router (Spin, TypeScript): `POST /v1/chat/completions` (OpenAI chat-completions subset), five-phase pipeline with stub stages, `/healthz`.
- Provider gateway (Spin, TypeScript): one route per configured tier, the only component that can hold provider keys, streaming passthrough with header, idle and total deadlines.
- Contracts package: request schema, status and reason table, error body, OpenAPI 3.1 files for both apps (generated parts checked in CI), config schemas, prompt-free structured logger.
- Failure handling: every provider or gateway failure becomes a fixed error body or, mid-stream, one SSE error event instead of `[DONE]`; never a silent cut-off stream.
- One request body limit (1 MiB) for both apps; invalid UTF-8 refused.
- Deterministic mock provider with five switchable faults.
- Tests: unit tests, Spin smoke tests per app, end-to-end tests of streaming, faults and tracing against the full stack with Jaeger; all in CI.
- Local stack scripts, runbook (`docs/runbooks/local.md`), load test (`tests/load/router.k6.js`), M1 baseline (`docs/results/m1-baseline.md`).

### Known limitations

- Router → gateway calls are not authenticated (M2).
- No retries or tier fallback (M7); no metrics (M3).
- One Spin variable per tier origin.

[0.1.0]: https://github.com/DataSparBrian/llm-router/releases/tag/v0.1.0
