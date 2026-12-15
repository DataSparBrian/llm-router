# M0 + M1: foundation and walking skeleton — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One streamed chat request travels client → edge router → provider gateway → model and back, traced end to end, with a reason code on the response; CI proves it on every pull request.

**Architecture:** npm workspace monorepo. The edge router and the provider gateway are two separate Spin applications written in TypeScript (ADR 0002, 0003). The router runs a five-phase pipeline whose stages are stubs in M1; later milestones replace one stub each (ADR 0012). The gateway is the only component that holds provider credentials. A deterministic mock provider stands in for models in CI. Spin exports traces over OTLP and propagates trace context on inbound and outbound HTTP, so one trace spans both apps without custom tracing code.

**Tech stack:** TypeScript 7.0.x (the version the Spin `http-ts` template ships), Spin 4.x, `@spinframework/build-tools` 2.1.x, `@spinframework/wasi-http-proxy` 2.0.x, `@spinframework/spin-variables` 1.0.x, zod 4.x (boundary validation), yaml 2.x (config parsing), vitest 5.x, eslint 10 + typescript-eslint 8, prettier 3, Node.js 24 LTS in CI (22+ locally), Jaeger all-in-one for local and CI traces, k6 for load.

**Spec:** `docs/roadmap.md` (M0, M1 rows and the seven gates), `docs/adr/0002`, `0003`, `0008`, `0012`, and the design deck's speaker notes for slides "Every request passes five phases" and "Telemetry".

## Global constraints

- Pin every dependency to an exact version in `package.json` (no `^` or `~`); commit `package-lock.json`.
- Pin every GitHub Action by commit SHA with the version in a trailing comment.
- No hostnames, IP addresses, keys or account identifiers in the repository. Real values live in untracked `config/local*.yaml` or Spin variables supplied at run time.
- No prompt or response text in any log line, at any level.
- Every external input is validated with a zod schema at the boundary before use.
- Response headers on every router response: `x-request-id`, `x-llm-router-tier` (when a tier was chosen), `x-llm-router-reason`.
- Request body limit on the router: 1 MiB (1,048,576 bytes).
- Gateway upstream timeouts: 10 s to response headers, 30 s idle between stream chunks. Router timeout to gateway response headers: 12 s.
- Error status and reason from the gateway pass through the router unchanged.
- Code style: plain names, small functions, no clever one-liners (CLAUDE.md).

## Review focus

Inputs the spec implies but no happy-path test exercises, most likely first. Each line has a test in the owning task.

1. Malformed or oversized request body → 400 `INVALID_REQUEST` or 413 `BODY_TOO_LARGE`, never a 500 or a crash. (Task 6)
2. Gateway unreachable → 502 `GATEWAY_UNAVAILABLE`; provider slow to answer → 502 `UPSTREAM_ERROR` within 12 s; never a hung connection. (Tasks 4, 6, 7)
3. Provider fails after the first chunk → the stream ends with an SSE error event and `[DONE]` is not sent; nothing is retried (ADR 0008). (Tasks 4, 7)
4. `stream: false` request → one JSON body with the same headers as the streaming path. (Tasks 4, 6, 7)
5. Prompt text appearing in logs on an error path → test captures all log output and asserts the prompt string is absent. (Tasks 6, 7)

---

## File structure

```text
package.json                 workspace root: scripts lint, typecheck, test, build
tsconfig.base.json           shared strict compiler options
eslint.config.js             typescript-eslint recommended + strict
.prettierrc.json
.nvmrc                       24
packages/contracts/          shared types and schemas, no runtime dependencies beyond zod and yaml
  src/chat.ts                ChatRequest schema (OpenAI chat-completions subset)
  src/headers.ts             header names and reason codes
  src/config.ts              router and gateway config schemas, parse functions
  openapi/router.yaml        public contract of the router
  openapi/gateway.yaml       internal contract of the gateway
packages/mock-provider/      Node.js OpenAI-compatible fake with fault injection
  src/server.ts
apps/gateway/                Spin app: provider gateway
  spin.toml, build.mjs
  src/index.ts               HTTP handler (thin)
  src/forward.ts             forwarding logic, testable without Spin
apps/router/                 Spin app: edge router
  spin.toml, build.mjs
  src/index.ts               HTTP handler (thin)
  src/pipeline.ts            stage runner
  src/stages/gate.ts, lookups.ts, judge.ts, decide.ts   stubs in M1
  src/serve.ts               calls the gateway, passes the stream through
  src/log.ts                 structured logger that cannot take prompt text
deploy/local/compose.yaml    Jaeger all-in-one
config/example.yaml          extended with gateway section (placeholders)
tests/integration/           end-to-end tests against running apps
tests/load/router.k6.js      baseline load script
docs/runbooks/local.md       how to run, observe and stop the stack
.github/workflows/ci.yml     checks job + integration job
```

---

## M0 tasks

### Task 1: Workspace tooling and CI checks

**Files:** create root `package.json`, `tsconfig.base.json`, `eslint.config.js`, `.prettierrc.json`, `.nvmrc`, `.github/workflows/ci.yml`, `packages/contracts/package.json`, `packages/contracts/tsconfig.json`, `packages/contracts/src/index.ts`, `packages/contracts/test/smoke.test.ts`.

**Interfaces:** Produces root scripts `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`; each runs across all workspaces.

- [ ] **Step 1:** Write `packages/contracts/test/smoke.test.ts`: `expect(CONTRACTS_VERSION).toBe("0.1.0")`, importing from `../src/index.ts`.
- [ ] **Step 2:** Run `npm test` → FAIL (`CONTRACTS_VERSION` not exported).
- [ ] **Step 3:** Export `CONTRACTS_VERSION = "0.1.0"` from `src/index.ts`. Root `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `module: "esnext"`, `moduleResolution: "bundler"`, `target: "es2022"`.
- [ ] **Step 4:** Check tool compatibility: `npm ls typescript` must show no peer-dependency error from typescript-eslint. If typescript-eslint 8.x rejects TypeScript 7, pin the newest TypeScript 6.x for the whole workspace and record that in the PR description; do not mix TypeScript versions.
- [ ] **Step 5:** Run `npm run lint && npm run typecheck && npm test` → all PASS.
- [ ] **Step 6:** `ci.yml` job `checks` on `pull_request` and `push` to `main`: checkout (SHA-pinned v7.0.1), setup-node (SHA-pinned v7.2.0, node 24, npm cache), `npm ci`, lint, typecheck, test. Add `checks` to the branch-protection required contexts after the first green run.
- [ ] **Step 7:** Commit `build: workspace tooling and CI checks`.

### Task 2: Contracts

**Files:** create `packages/contracts/src/chat.ts`, `src/headers.ts`, `src/config.ts`, `openapi/router.yaml`, `openapi/gateway.yaml`, tests `test/chat.test.ts`, `test/config.test.ts`; modify `config/example.yaml`.

**Interfaces — produces:**

```ts
// chat.ts
export const ChatRequestSchema: z.ZodType<ChatRequest>;
export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type ChatRequest = { model?: string; messages: ChatMessage[]; stream?: boolean; max_tokens?: number; temperature?: number };

// headers.ts
export const HEADER = { requestId: "x-request-id", tier: "x-llm-router-tier", reason: "x-llm-router-reason" } as const;
export type ReasonCode =
  | "STUB_DEFAULT_TIER" | "INVALID_REQUEST" | "BODY_TOO_LARGE"
  | "GATEWAY_UNAVAILABLE" | "UPSTREAM_ERROR" | "NO_ALLOWED_TIER";
export type TierName = string;

// config.ts
export type RouterConfig = { tiers: Record<TierName, { adapter: string }>; data_classes: Record<string, TierName[]>; default_data_class: string };
export type GatewayConfig = { tiers: Record<TierName, { endpoint_variable: string; api_key_variable?: string; model: string }> };
export function parseRouterConfig(yamlText: string): RouterConfig;   // throws ConfigError with a path to the bad field
export function parseGatewayConfig(yamlText: string): GatewayConfig; // throws ConfigError
export class ConfigError extends Error { readonly path: string }
```

- [ ] **Step 1:** Tests in `chat.test.ts`: accepts `{messages:[{role:"user",content:"hi"}]}`; rejects empty `messages`; rejects `role:"tool"` (out of M1 scope); rejects `max_tokens: 0` and `max_tokens: 1.5`; rejects `temperature: 2.5` (range 0–2); unknown top-level fields are rejected (`.strict()`), so typos surface as 400s.
- [ ] **Step 2:** Tests in `config.test.ts`: `config/example.yaml` parses with both functions; a data class naming an undefined tier throws `ConfigError` whose `path` is `data_classes.internal[1]`; `default_data_class` not present in `data_classes` throws.
- [ ] **Step 3:** Run → FAIL. Implement. Extend `config/example.yaml` with `default_data_class: internal` and a `gateway:` section using `endpoint_variable` names (`tier_small_url`, …), never URLs.
- [ ] **Step 4:** Write `openapi/router.yaml` (OpenAPI 3.1): `POST /v1/chat/completions`, request schema matching `ChatRequest`, responses 200 (`text/event-stream` or `application/json`), 400, 413, 502, each documenting the three headers. `openapi/gateway.yaml`: `POST /v1/tiers/{tier}/chat/completions`, 200, 404 unknown tier, 502.
- [ ] **Step 5:** Add a test that loads both OpenAPI files and asserts every `ReasonCode` value appears in `router.yaml` (keeps contract and code in step).
- [ ] **Step 6:** Run → PASS. Commit `feat(contracts): chat, header and config contracts`.

### Task 3: Mock provider

**Files:** create `packages/mock-provider/src/server.ts`, `src/cli.ts`, `test/server.test.ts`.

**Interfaces — produces:** `startMockProvider(opts: { port: number }): Promise<{ url: string; close(): Promise<void> }>`; CLI `npm run -w mock-provider start -- --port 8090`.

Behaviour: `POST /v1/chat/completions` answers in OpenAI format. Streaming replies send exactly five content chunks `"mock-0 "` … `"mock-4 "` 20 ms apart, then `data: [DONE]`. Non-streaming replies return one body whose content is `"mock-0 mock-1 mock-2 mock-3 mock-4 "`. Request header `x-mock-fault` selects a failure: `before-first-token` (HTTP 500, no body stream), `mid-stream` (close the socket after chunk 2), `slow-headers` (wait 15 s before headers), `stall` (send chunk 0 then nothing for 40 s).

- [ ] **Step 1:** Tests: streaming reply yields the five chunks in order then `[DONE]`; non-streaming content equals the joined string; each fault mode produces its documented behaviour (use vitest fake timers or short test-only delays via an `opts.timeScale` multiplier so the suite stays under 5 s).
- [ ] **Step 2:** Run → FAIL. Implement with `node:http` only (no framework). Run → PASS.
- [ ] **Step 3:** Commit `feat(mock-provider): deterministic OpenAI-compatible fake with faults`.

---

## M1 tasks

### Task 4: Provider gateway (Spin app)

**Files:** create `apps/gateway/spin.toml`, `build.mjs`, `package.json`, `src/index.ts`, `src/forward.ts`, `test/forward.test.ts`.

**Interfaces:**
- Consumes: `ChatRequestSchema`, `HEADER`, `ReasonCode`, `parseGatewayConfig` (Task 2).
- Produces: HTTP contract `openapi/gateway.yaml`. Internally `forward(input: { tier: string; body: ChatRequest; requestId: string }, deps: { config: GatewayConfig; getVariable(name: string): string | null; fetch: typeof fetch; timeouts: { headersMs: number; idleMs: number } }): Promise<Response>`.

Manifest: variables `tier_small_url`, `tier_large_url`, `tier_frontier_url` (required), `tier_frontier_key` (secret, optional); `allowed_outbound_hosts = ["{{ tier_small_url }}", "{{ tier_large_url }}", "{{ tier_frontier_url }}"]`; config file mounted with `files = [{ source = "../../config/gateway.yaml", destination = "/config" }]` where `config/gateway.yaml` is generated from `example.yaml` for CI and untracked for real runs. Known limitation, revisited in M7: one manifest variable per tier.

- [ ] **Step 1:** Tests on `forward` with an injected `fetch`: unknown tier → 404 with reason `NO_ALLOWED_TIER`; upstream receives `model` from gateway config (caller's `model` is overwritten) and `Authorization: Bearer <key>` only when `api_key_variable` is set; streaming upstream body is passed through byte for byte; upstream 500 before any byte → 502 `UPSTREAM_ERROR`; no upstream response headers within `headersMs` → 502 `UPSTREAM_ERROR`; every error response carries `x-llm-router-reason`; upstream socket closes mid-stream → client stream receives `data: {"error":{"code":"UPSTREAM_ERROR"}}` and then ends, with no `[DONE]`; idle gap longer than `idleMs` → same error event; `x-request-id` is forwarded upstream; `x-mock-fault` is forwarded upstream only when variable `test_faults` is `"1"`.
- [ ] **Step 2:** Run → FAIL. Implement `forward` with `AbortController` for both timeouts and a `TransformStream` that watches for the upstream `[DONE]` to know whether to append the error event.
- [ ] **Step 3:** `src/index.ts`: route `POST /v1/tiers/:tier/chat/completions`, validate body with `ChatRequestSchema` (400 `INVALID_REQUEST`), read config once at first request from `/config/gateway.yaml`, call `forward` with the real `fetch` and `Variables.get`.
- [ ] **Step 4:** `npm run -w gateway build` produces `apps/gateway/dist/gateway.wasm`. Run tests → PASS.
- [ ] **Step 5:** Commit `feat(gateway): streaming passthrough with timeouts and mid-stream error event`.

### Task 5: Router pipeline and stub stages

**Files:** create `apps/router/src/pipeline.ts`, `src/stages/gate.ts`, `lookups.ts`, `judge.ts`, `decide.ts`, `test/pipeline.test.ts`, `test/stages.test.ts`.

**Interfaces — produces:**

```ts
export type RequestContext = {
  requestId: string;
  tenantId: string;            // "anonymous" until M2
  body: ChatRequest;
  dataClass?: string;
  allowedTiers?: TierName[];
  decision?: { tier: TierName; reason: ReasonCode };
};
export type StageResult =
  | { ok: true; ctx: RequestContext }
  | { ok: false; status: number; reason: ReasonCode };
export type Stage = (ctx: RequestContext, deps: PipelineDeps) => Promise<StageResult>;
export type PipelineDeps = { config: RouterConfig };
export function runPipeline(stages: Stage[], ctx: RequestContext, deps: PipelineDeps): Promise<StageResult>;
export const STAGES: Stage[]; // [gate, lookups, judge, decide] in that order
```

Stub behaviour (M1): `gate` passes through; `lookups` passes through; `judge` sets `dataClass = config.default_data_class`; `decide` sets `allowedTiers = config.data_classes[dataClass]` and picks the first, reason `STUB_DEFAULT_TIER`, or fails 503 `NO_ALLOWED_TIER` when the list is empty.

- [ ] **Step 1:** Tests: `runPipeline` stops at the first `ok:false` and later stages are not called; stages run in the order given; with `example.yaml`, `STAGES` yields tier `small` and reason `STUB_DEFAULT_TIER`; empty data-class list yields 503 `NO_ALLOWED_TIER`.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat(router): five-phase pipeline with stub stages`.

### Task 6: Router handler and serve

**Files:** create `apps/router/spin.toml`, `build.mjs`, `package.json`, `src/index.ts`, `src/serve.ts`, `src/log.ts`, `test/handler.test.ts`, `test/log.test.ts`.

**Interfaces:**
- Consumes: Task 2 contracts, Task 5 `runPipeline`, `STAGES`.
- Produces: HTTP contract `openapi/router.yaml`. `handle(req: Request, deps: { config: RouterConfig; gatewayUrl: string; fetch: typeof fetch; log: Logger; newId(): string }): Promise<Response>`.
- `log.ts`: `type LogFields = { requestId: string; event: string; tier?: string; reason?: ReasonCode; status?: number; durationMs?: number }`; `Logger = { info(f: LogFields): void; error(f: LogFields): void }`. The type admits no free-text field, so prompt text cannot be passed in.

Manifest: variables `gateway_url` (required) and `test_faults` (default `"0"`); `allowed_outbound_hosts = ["{{ gateway_url }}"]`; config mounted at `/config/router.yaml`.

- [ ] **Step 1:** Tests on `handle` with injected `fetch` and a capturing logger: invalid JSON → 400 `INVALID_REQUEST`; schema violation → 400; body of 1,048,577 bytes → 413 `BODY_TOO_LARGE` without reading past the limit; gateway fetch rejects, or sends no headers within 12 s → 502 `GATEWAY_UNAVAILABLE`; gateway answers 502 with reason `UPSTREAM_ERROR` → router answers 502 with the same reason; `x-mock-fault` is forwarded to the gateway only when variable `test_faults` is `"1"`; success → status 200, headers `x-request-id` (from `newId`), `x-llm-router-tier: small`, `x-llm-router-reason: STUB_DEFAULT_TIER`, body streamed unchanged; inbound `x-request-id` is reused if it matches `^[A-Za-z0-9-]{8,64}$`, otherwise replaced; `stream:false` path returns the JSON body with the same headers.
- [ ] **Step 2:** Log test: run every case above with the prompt `"SECRET-PROMPT-7f3a"` and assert no captured log line contains it.
- [ ] **Step 3:** Run → FAIL. Implement `serve.ts` (POST to `${gatewayUrl}/v1/tiers/${tier}/chat/completions`, forward `x-request-id`, return upstream body as the response body) and the thin `index.ts` wiring. Run → PASS. Build produces `apps/router/dist/router.wasm`.
- [ ] **Step 4:** Commit `feat(router): handler, gateway call and prompt-free logging`.

### Task 7: End-to-end integration, tracing and CI

**Files:** create `deploy/local/compose.yaml`, `tests/integration/e2e.test.ts`, `tests/integration/stack.ts`, `scripts/stack-up.sh`, `scripts/stack-down.sh`; modify `.github/workflows/ci.yml`.

**Interfaces:** `stack.ts` exports `routerUrl`, `jaegerUrl` from env (`ROUTER_URL`, `JAEGER_URL`), defaulting to `http://127.0.0.1:3000` and `http://127.0.0.1:16686`.

Stack (`stack-up.sh`): Jaeger all-in-one (OTLP HTTP on 4318); mock provider on 8090; gateway `spin up` on 3001 with `OTEL_SERVICE_NAME=llm-router-gateway`, tier variables pointing at the mock; router `spin up` on 3000 with `OTEL_SERVICE_NAME=llm-router-edge`, `gateway_url` pointing at 3001; both with `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`. Ports are local defaults, not committed hostnames.

- [ ] **Step 1:** Tests: streaming request returns the five mock chunks then `[DONE]` with the three headers; `stream:false` returns the joined content; `x-mock-fault: mid-stream` (both apps started with `test_faults=1`) ends with the error event and no `[DONE]`; `x-mock-fault: slow-headers` returns 502 with reason `UPSTREAM_ERROR` within 12 s; after one request with a known `x-request-id`, Jaeger `GET /api/traces?service=llm-router-edge&limit=20` returns a trace that also contains a span from `llm-router-gateway` (poll up to 10 s).
- [ ] **Step 2:** Run locally on a machine with Spin (lab host) → FAIL before wiring, PASS after.
- [ ] **Step 3:** CI job `integration` (needs `checks`): install Spin with the Spin setup action pinned by SHA (resolve the current release tag and SHA at implementation time; record both in the comment), Jaeger as a job service container, run `stack-up.sh`, then `npx vitest run tests/integration`. Add `integration` to required checks after the first green run.
- [ ] **Step 4:** Commit `test: end-to-end streaming, fault and trace tests in CI`.

### Task 8: M1 gate evidence and release

**Files:** create `tests/load/router.k6.js`, `docs/results/m1-baseline.md`, `docs/runbooks/local.md`, `CHANGELOG.md`.

- [ ] **Step 1:** k6 script: 50 virtual users for 60 s, streaming requests against the stack; thresholds `http_req_failed < 1%` and router-added time to first byte p95 measured against a direct-to-mock run of the same script. Record both p95 values and the difference in `docs/results/m1-baseline.md` with date, commit and machine description (no hostnames).
- [ ] **Step 2:** Runbook: start, check health, view a trace, stop, the three known failure modes and what each looks like in logs and traces.
- [ ] **Step 3:** Confirm the M1 exit proof from the roadmap: one streamed request traced end to end with a reason code (Task 7 test). Tag `v0.1.0`, changelog entry.
- [ ] **Step 4:** Commit `docs: M1 baseline, runbook, v0.1.0`.

---

## Gate check for M1

| Gate | Where it is met |
|---|---|
| Contract | Task 2 OpenAPI files and contract test |
| SLO | Task 8 baseline (M1 sets the measurement; targets are set in M3 once quotas and admission exist) |
| Failure mode | Tasks 4, 6, 7 fault tests |
| Observability | Task 7 trace test; Task 6 prompt-free logging |
| Tests in CI | Tasks 1 and 7 required checks |
| Least privilege, no secrets | Router may call only the gateway; only the gateway holds provider keys; secrets via Spin variables |
| Versioned deploys | Task 8 tag, changelog, runbook |
