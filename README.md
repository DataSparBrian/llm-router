# llm-router

llm-router is one endpoint in front of many language models, compatible with a documented subset of the OpenAI chat-completions API. For every request it enforces where text may be read, which models may see it, who may send how much and what it may cost, and then picks the model and explains the choice. It is written in TypeScript, runs on [Spin](https://spinframework.dev) (WebAssembly) behind Envoy, and was built in public as a reference design: with a decision record for every choice and the measured results beside it.

```mermaid
flowchart LR
  C[Clients] -- HTTPS --> E[Edge<br/>decrypts only its region]
  E --> G[Gate<br/>who, how much]
  subgraph Router
    G --> J[Judge<br/>data class, safety] --> D[Decide<br/>tier, health, room] --> S[Serve<br/>reserve, call, settle]
  end
  S --> W[Gateway<br/>credentials removed from answers] --> M[Models]
  G -.-> Q[(Quotas)]
  S -.-> L[(Budgets)]
```

- **Text stays in its region.** Only the tenant's own region holds the key that decrypts its requests.
- **Restricted text fails closed.** Rules remove models from the list before anything ranks what is left.
- **Nobody overspends.** The worst-case cost is reserved before a call, the actual cost settled after it.
- **A failing provider is hidden.** Until the first word of an answer, another call can still be made.
- **Every decision is explained,** and no log, metric or trace holds text of a request or an answer.

[The architecture](docs/architecture.md) tells the rest in ten minutes.

## See it work

You need Linux, or macOS with host networking enabled in Docker Desktop, Node.js 22.18 or later, Docker, `openssl` and Spin 4.3.1. On Linux x86-64, `scripts/install-spin.sh <dir>` installs Spin and checks its checksum. No model and no account: a fake provider answers.

```sh
git clone https://github.com/datasparbrian/llm-router.git && cd llm-router
npm ci
npm run gen:dev                                     # keys, test certificates and configuration, in .stack
docker compose -f deploy/local/compose.yaml up -d   # Redis, PostgreSQL, telemetry
npm run build:stack                                 # the apps, once per region
export STACK_MIX=1                                  # one fake provider per tier, for step 5 of the demo
scripts/stack-up.sh && scripts/wait-ready.sh
scripts/demo.sh
```

The demo sends real requests through both regions' edges and shows the answers' decision headers: two questions on two tiers, restricted text kept on its tier, a burst and an empty budget refused, a provider killed while the answer still comes, a credential removed, a request to the wrong region that cannot be read, and one request followed through every service. It checks each result, and CI runs it. From clone to the last step takes about two minutes, plus the first download of packages and container images.

To stop: `scripts/stack-down.sh && docker compose -f deploy/local/compose.yaml down`.

## Measured

What the router adds to the time to the first byte, at the 95th percentile, through the edge, with 1 KiB prompts at 50 requests a second on a dedicated test machine:

| Tier | Added | Target |
|---|---|---|
| Priced, with a budget reservation | 27.1 to 27.3 ms | 40 ms |
| Free | 16.5 to 16.6 ms | 25 ms |

How it was measured, and what it does not say: [docs/results/m9-baseline.md](docs/results/m9-baseline.md). All results are in [docs/results](docs/results/).

## Known limits

It has run on one machine with two simulated regions, not in a real cloud deployment. Its guarantees end at the model provider, which gets the prompt in plain text. Detectors and the output check find only what they are told to look for. The [architecture page](docs/architecture.md#known-limits) has the full list.

## API

`POST /v1/chat/completions` accepts this subset of the OpenAI request: `model`, `messages` (roles `system`, `user`, `assistant`; string content), `stream`, `stream_options.include_usage`, `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `stop`, `n` (1 only) and `user`. Any other field is rejected with 400, so typos never pass silently. The full contract, including every status and reason code, is in [packages/contracts/openapi](packages/contracts/openapi/).

### Claude tiers

A tier with `adapter: anthropic` speaks the Claude Messages API (ADR 0027). Clients see no difference, except:

- `temperature`, `top_p` and `user` are left out and named in the response header `x-llm-router-dropped`. A tenant with `unsupported_fields: refuse` gets 400 `UNSUPPORTED_REQUEST` instead.
- A request without a user message, or with an assistant message last, is refused with the same code.
- System messages are joined and sent first, wherever they were in the conversation.
- A model that thinks spends part of the output limit on thinking, which is never shown. With a small limit the answer can be cut short, or empty, with `finish_reason: length`. Set `effort: low` on the tier, or a higher `max_tokens`.

`node scripts/claude-check.ts <model> < key` tries the adapter against the real API: 18 requests, under 0.02 USD at the smallest model's list price. Last results: [docs/results/m7-claude-check.md](docs/results/m7-claude-check.md). It is never run in CI.

## Develop

```sh
npm ci
npm run lint && npm run typecheck && npm test
npm run build && npm run test:spin    # needs Spin 4.3.1 on PATH
```

The end-to-end tests, failure drills and load tests need the local stack: see its [runbook](docs/runbooks/local.md). What comes next is in [the roadmap](docs/roadmap.md), what changed in the [changelog](CHANGELOG.md).

## Repository layout

| Path | Contents |
|---|---|
| `docs/architecture.md` | How it is built and why, in ten minutes |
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
| `tests/load/` | k6 load tests (router, burst, ledger, issuer, and the mix of every kind of request) |
| `scripts/` | Config, key and OpenAPI generators, Spin and k6 installers, local stack, failure-drill and load-test scripts |
| `deploy/local/` | Containers for the local stack and CI: OpenTelemetry Collector, Jaeger, Redis and PostgreSQL, each store behind an Envoy proxy |
| `docs/runbooks/` | [Local stack](docs/runbooks/local.md), [deploy](docs/runbooks/deploy.md), [operations](docs/runbooks/operations.md), [incidents](docs/runbooks/incidents.md) |
| `docs/results/` | Measured results (spike, baselines) |
| `config/example.yaml` | Shape of the configuration (placeholder values only) |

## License

Apache License 2.0. See [LICENSE](LICENSE).
