# llm-router

An enterprise LLM routing platform: one endpoint, compatible with a documented subset of the OpenAI chat-completions API, in front of many models, with residency, data-class rules, quotas, budgets and safety enforced in one place, and every routing decision explained.

Status: M9 (residency) complete. Each region has its own edge, services, keys and logs, and only the tenant's own region can decrypt its requests; a connection for another region is closed, or passed on still encrypted. A client fetches a short-lived token from its region's issuer; the router checks it, admits or refuses the request by the tenant's rate limits and the site's load, in the lane the token entitles it to, and screens the text with the tenant's own detectors. It then picks one tier from those the data class allows, by the tenant's policy, tier health and capacity, keeping a session on its tier; reserves the worst-case cost against the tenant's monthly budget; and streams the request through the provider gateway, which speaks the OpenAI-compatible or the Claude protocol, to the model and back, settling the actual cost before the response ends. On the way back, credentials of known formats are removed from the answer. If a provider fails before the answer starts, the request is tried again there or on another allowed tier; an idempotency key keeps a repeated request from buying a second answer. Every decision is logged with what happened to each tier, and all of it is traced across the apps and counted in Prometheus metrics. Next: hardening and showcase (M10). See [the roadmap](docs/roadmap.md) and the [changelog](CHANGELOG.md).

## What it does

Every request passes five phases, and only one of them decides:

```mermaid
flowchart LR
  G[Gate<br/>location, auth, quotas] --> L[Lookups<br/>lane, budget, session]
  L --> J[Judge<br/>data class, safety, complexity]
  J --> D[Decide<br/>health, admission, tier policy]
  D --> S[Serve<br/>adapter, model call, output DLP, settle]
```

Phases before Decide only remove options. Decide ranks what is left and picks one tier.

## Design principles

- Residency is a physical fact: traffic is decrypted only in the tenant's authorized region.
- Tokens are issued by the region's own issuer and verified locally; signed, short-lived, minimal claims.
- Restricted data fails closed.
- Budgets reserve the worst case before a call and settle the actual cost after.
- Retries happen only before the first token reaches the client.
- Logs never carry prompt or response text.

Decisions and their reasons are recorded in [docs/adr](docs/adr/).

## API

`POST /v1/chat/completions` accepts this subset of the OpenAI request: `model`, `messages` (roles `system`, `user`, `assistant`; string content), `stream`, `stream_options.include_usage`, `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `stop`, `n` (1 only) and `user`. Any other field is rejected with 400, so typos never pass silently. The full contract, including every status and reason code, is in [packages/contracts/openapi](packages/contracts/openapi/).

### Claude tiers

A tier with `adapter: anthropic` speaks the Claude Messages API (ADR 0027). Clients see no difference, except:

- `temperature`, `top_p` and `user` are left out and named in the response header `x-llm-router-dropped`. A tenant with `unsupported_fields: refuse` gets 400 `UNSUPPORTED_REQUEST` instead.
- A request without a user message, or with an assistant message last, is refused with the same code.
- System messages are joined and sent first, wherever they were in the conversation.
- A model that thinks spends part of the output limit on thinking, which is never shown. With a small limit the answer can be cut short, or empty, with `finish_reason: length`. Set `effort: low` on the tier, or a higher `max_tokens`.

`node scripts/claude-check.ts <model> < key` tries the adapter against the real API: 18 requests, under 0.02 USD at the smallest model's list price. Last results: [docs/results/m7-claude-check.md](docs/results/m7-claude-check.md). It is never run in CI.

## Quick start

Requires Node.js 22.18 or later.

```sh
npm ci
npm run lint && npm run typecheck && npm test
npm run gen:config              # writes each app's config from config/example.yaml
npm run -w @llm-router/mock-provider start -- --port 8090   # fake model server for local runs
```

Running the apps needs Spin 4.3.1 on `PATH` (`scripts/install-spin.sh <dir>` installs the pinned, checksum-verified release on Linux x86-64):

```sh
npm run build                   # every app, with every region's tenants
npm run test:spin               # each app under Spin, with the mock behind it
```

The full local stack (mock, issuer, gateways, routers, budget ledgers, and in Docker the OpenTelemetry Collector, Jaeger, Redis and PostgreSQL behind their proxies), the end-to-end tests, the failure drills and the load tests are in the [runbook](docs/runbooks/local.md).

## Repository layout

| Path | Contents |
|---|---|
| `docs/roadmap.md` | Milestones, build order, definition of done |
| `docs/adr/` | Architecture decision records |
| `docs/plans/` | Per-milestone implementation plans |
| `packages/contracts/` | Request schema, status and reason codes, config schemas, logger, OpenAPI files |
| `packages/mock-provider/` | Deterministic fake model server with switchable faults, for tests |
| `packages/output-check/` | Finds credentials in answers, whole or arriving in pieces, and replaces them (ADR 0030) |
| `packages/spin-support/` | Helpers for the Spin apps: fetch-event wiring, deadline races, SSE watcher, body limit, key-value store, circuit breaker |
| `packages/auth/` | Token (JWS) signing and checks, and the router-to-gateway signature |
| `packages/quota/` | Admission: the Redis script (token buckets, in-flight caps, load bands), lane and cost estimate, error classes |
| `apps/router/` | Edge router (Spin app): token check, quotas and lanes, routing pipeline, gateway call ([README](apps/router/README.md)) |
| `apps/gateway/` | Provider gateway (Spin app): the `gateway` component is the only one that holds provider credentials; the `output-check` component in front of it removes credentials from answers |
| `apps/issuer/` | Token issuer (Spin app): OAuth 2.0 client credentials ([README](apps/issuer/README.md)) |
| `apps/ledger/` | Budget ledger (Spin app), regional and global roles, and its SQL in PostgreSQL ([README](apps/ledger/README.md)) |
| `tests/spin-smoke/` | Tests that run each built app under Spin |
| `tests/integration/` | End-to-end tests against the full stack, including the quota and ledger failure drills |
| `tests/postgres/` | Harness for the ledger's SQL tests (`npm run test:postgres`; the tests are in `apps/ledger/test/sql/`) |
| `tests/redis/` | Harness for the Redis tests (`npm run test:redis`; the admission script's own are in `packages/quota/test/redis/`) |
| `tests/load/` | k6 load tests (router, burst, ledger, issuer) |
| `scripts/` | Config, key and OpenAPI generators, Spin and k6 installers, local stack, failure-drill and load-test scripts |
| `deploy/local/` | Containers for the local stack and CI: OpenTelemetry Collector, Jaeger, Redis and PostgreSQL, each store behind an Envoy proxy |
| `docs/runbooks/` | How to run and inspect the stack |
| `docs/results/` | Measured results (spike, baselines) |
| `config/example.yaml` | Shape of the configuration (placeholder values only) |

## License

Apache License 2.0. See [LICENSE](LICENSE).
