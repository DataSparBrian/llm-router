# M0 + M1: foundation and walking skeleton — implementation plan

Revision 3, 2026-12-15: incorporates two independent reviews (revision 1: config mounting, idle timeout, Spin spike, TypeScript version, status table, fault injection, gate honesty; revision 2: per-app CI timeouts, buffered non-streaming responses, CI wiring for Spin tests, generated OpenAPI schema, measurable SLO, trace-only export, positive log controls, wider spike).

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged.

**Goal:** One streamed chat request travels client → edge router → provider gateway → model and back, traced end to end, with a reason code on the response and in the logs; CI proves it on every pull request.

**Architecture:** npm workspace monorepo. The edge router and the provider gateway are two separate Spin applications written in TypeScript (ADR 0002, 0003). The router runs a five-phase pipeline whose stages are stubs in M1; later milestones replace one stub each (ADR 0012). The gateway is the only component that holds provider credentials. A deterministic mock provider stands in for models in CI. Spin exports traces over OTLP and propagates W3C trace context on inbound and outbound HTTP, so one trace spans both apps without custom tracing code.

**Tech stack (exact pins):** TypeScript 6.0.3 workspace-wide (typescript-eslint 8.76.0 supports `<6.1.0`; the Spin template's TypeScript 7 is replaced), Spin 4.x (exact version pinned in CI at Task 1), `@spinframework/build-tools` 2.1.3, `@spinframework/wasi-http-proxy` 2.0.0, `@spinframework/spin-variables` 1.0.1, file reading through `wasi:filesystem` directly in `packages/spin-support` (the spike showed `@spinframework/wasi-ext` needs a plugin that injects Node.js shims; see `docs/results/spin-spike.md`), zod 4.6.7 (boundary validation, `jitless` mode in Wasm), yaml 2.9.1, vitest 5.1.2, eslint 10.17.0, typescript-eslint 8.76.0, prettier 3.10.3, Node.js 24 LTS in CI plus a Node 22 compatibility job (22.18+ locally, for type stripping), Jaeger v2.23.0 all-in-one, k6 v2.4.0.

**Workspace package names:** `@llm-router/contracts`, `@llm-router/mock-provider`, `@llm-router/spin-support` (Spin-only helpers, exercised by the Spin smoke tests), `@llm-router/gateway`, `@llm-router/router`.

**Amendment after the first Task 9 baseline (2026-12-15, owner decision on issue #13):** config is validated at build time and embedded in each app (ADR 0014); the mounted-file reader is removed. Task 5–8 text below that mentions mounted files describes the original build.

**Owner approval (2026-12-15):** every amendment made during M1 is approved: the Task 4 spike amendment below, the router gateway timeouts added in Task 7 (`gateway_idle_timeout_ms` and its siblings), the Task 8 failure test that points the router at an unreachable trace collector instead of stopping Jaeger, and build-time config (ADR 0014).

**Amendment after the Task 4 spike (2026-12-15):** outbound deadlines are races, mounted files are read through `wasi:filesystem` directly, and the provisional router-added p95 time-to-first-byte target is 25 ms. Evidence: `docs/results/spin-spike.md`.

**Spec:** `docs/roadmap.md` (M0, M1 rows and the seven gates) and ADRs 0002, 0003, 0007, 0008, 0012.

**Already done in M0:** public repository, Apache-2.0 licence, CLAUDE.md, ADRs 0001–0012, gitleaks workflow, GitHub secret scanning with push protection, private vulnerability reporting, `main` protected against force-push and deletion (commit `ca25893`).

## Global constraints

- Pin every dependency to an exact version (no `^` or `~`); commit `package-lock.json`.
- Pin every GitHub Action by commit SHA, container images by digest, with the version in a trailing comment. Every workflow declares `permissions: contents: read` unless a job needs more.
- No hostnames, IP addresses, keys or account identifiers in the repository. Real values live in untracked `config/local.yaml` or Spin variables supplied at run time.
- No prompt or response text in any log line, at any level, from either app.
- Every external input is validated with a zod schema at the boundary before use. Types are derived with `z.infer`, never written by hand alongside a schema.
- Every router and gateway response except `/healthz` carries `x-request-id` and `x-llm-router-reason`; router success responses also carry `x-llm-router-tier`.
- Every error response uses one body shape: `{"error":{"code":"<REASON>","message":"<fixed text for that code>","request_id":"<id>"}}`. The message is fixed per code and never echoes input or upstream text. A mid-stream SSE error event carries the same object: `data: {"error":{...}}`.
- Request body limit for both apps: `MAX_REQUEST_BODY_BYTES` (1 MiB, 1,048,576 bytes), exported by contracts; no app writes the number itself. Both read the body with `readBodyText` from `packages/spin-support`, which stops one chunk past the limit, refuses an over-limit Content-Length without reading, and refuses invalid UTF-8 (400 `INVALID_REQUEST`) so a body cannot grow when the router re-encodes it.
- Outbound deadlines are enforced by racing `fetch()` against a timer; `AbortController` does not interrupt a pending `fetch` in Spin (spike item 5). Idle timeouts race `reader.read()` against a timer.
- Timeouts are Spin variables with these defaults: gateway `upstream_headers_timeout_ms` 10000 and `upstream_idle_timeout_ms` 30000 (streaming); gateway `upstream_total_timeout_ms` 120000 (`stream:false`, where the gateway reads the whole upstream body, checks it parses as JSON, then returns it); router `gateway_headers_timeout_ms` 12000 and `gateway_idle_timeout_ms` 35000 (streaming; added in Task 7, so the router ends a broken or silent gateway stream with an SSE error event, since spike item 12 showed a break otherwise reaches the client as a clean close) and `gateway_total_timeout_ms` 125000 (`stream:false`). Each router timeout is above the matching gateway one. CI overrides them with short values to run fault tests end to end.
- Both apps parse and validate their config at build time and embed it (ADR 0014, amendment after the first Task 9 baseline); an invalid config fails the build. Spin variables are still read per request.
- Deferred, not forgotten: pre-first-token retry and tier fallback (ADR 0008) are M7; service-to-service authentication of router → gateway is M2.
- Code style: plain names, small functions, no clever one-liners (CLAUDE.md).

## Status and reason codes (single source)

Both OpenAPI files and all tests use this table. A contract test checks that every row appears in the OpenAPI file of each app that emits it or passes it through.

| Reason | Status | Emitted by | When |
|---|---|---|---|
| `STUB_DEFAULT_TIER` | 200 | router | M1 stub decision |
| `FORWARDED` | 200 | gateway | Provider answer passed through (added after the M0 review) |
| `INVALID_REQUEST` | 400 | router, gateway | Body is not JSON or fails the schema |
| `NOT_FOUND` | 404 | router, gateway | Unknown path |
| `UNKNOWN_TIER` | 404 | gateway | Tier not in gateway config |
| `METHOD_NOT_ALLOWED` | 405 | router, gateway | Wrong method on a known path |
| `BODY_TOO_LARGE` | 413 | router, gateway | Body over `MAX_REQUEST_BODY_BYTES` (gateway added after Task 5 review) |
| `CONFIG_INVALID` | 500 | router, gateway | A required Spin variable (origin or timeout) is missing or invalid; the config file itself is validated at build time (ADR 0014) |
| `INTERNAL_ERROR` | 500 | router, gateway | Anything unexpected |
| `UPSTREAM_ERROR` | 502 | gateway (router passes it through) | Provider non-2xx, no headers in time, total deadline passed, or (as an SSE error event) stream broken or idle |
| `GATEWAY_UNAVAILABLE` | 502 | router | Gateway unreachable, no headers in time, no complete answer in time, or (as an SSE error event) the gateway stream broke or went idle |
| `GATEWAY_ERROR` | 502 | router | Gateway answered with any non-2xx other than 502 `UPSTREAM_ERROR`, or a 2xx that is not the expected stream or JSON |
| `NO_ALLOWED_TIER` | 503 | router | Data class allows no tier |

Provider error bodies are never relayed. Health endpoints: `GET /healthz` on both apps returns 200 `{"status":"ok"}` without reading config.

## Review focus

Inputs the spec implies but no happy-path test exercises, most likely first. Each has a test in the task named.

1. Malformed or oversized request body → 400 `INVALID_REQUEST` or 413 `BODY_TOO_LARGE`, never a 500 or a crash. (Task 7)
2. Gateway unreachable → 502 `GATEWAY_UNAVAILABLE`; provider slow to send headers → 502 `UPSTREAM_ERROR` within the configured timeout; provider stalls mid-stream → SSE error event and close within the idle timeout; never a hung connection. (Tasks 5, 7, 8)
3. Provider fails after the first chunk → the stream ends with an SSE error event and `[DONE]` is not sent; nothing is retried in M1. (Tasks 5, 8)
4. `stream:false` request → one JSON body with the same headers as the streaming path; a truncated JSON body from the provider → 502 `UPSTREAM_ERROR`, never a partial body. (Tasks 5, 7, 8)
5. Prompt text appearing in logs on any path → unit tests capture the logger; the end-to-end test greps both apps' captured stdout and stderr for the prompt marker. (Tasks 7, 8)

---

## File structure

```text
package.json                    workspace root: scripts lint, typecheck, test, build, gen:config
tsconfig.base.json
eslint.config.js
.prettierrc.json
.nvmrc                          24
packages/contracts/
  src/chat.ts                   ChatRequest schema (OpenAI chat-completions subset)
  src/codes.ts                  header names, reason codes, status table, error body builder
  src/config.ts                 router and gateway config schemas, parse functions
  src/log.ts                    shared structured logger (no free-text fields)
  openapi/router.yaml           public contract of the router
  openapi/gateway.yaml          internal contract of the gateway
packages/mock-provider/
  src/server.ts                 OpenAI-compatible fake with a control endpoint for faults
apps/gateway/
  spin.toml, build.js, package.json
  config/                       generated, gitignored
  src/index.ts                  thin HTTP handler
  src/forward.ts                forwarding logic, testable without Spin
apps/router/
  spin.toml, build.js, package.json
  config/                       generated, gitignored
  src/index.ts                  thin HTTP handler
  src/pipeline.ts
  src/stages/gate.ts, lookups.ts, judge.ts, decide.ts
  src/serve.ts
scripts/gen-config.ts          splits config/example.yaml or config/local.yaml into each app's config/
scripts/gen-openapi.ts         writes the ChatRequest JSON Schema into both OpenAPI files
scripts/stack-env.sh, stack-up.sh, stack-down.sh, wait-ready.sh, bench.sh
deploy/local/compose.yaml       Jaeger all-in-one
tests/spin-smoke/               spin up smoke tests per app
tests/integration/              end-to-end tests
tests/load/router.k6.js
docs/results/spin-spike.md, m1-baseline.md
docs/runbooks/local.md
.github/workflows/ci.yml
```

---

## M0 tasks

### Task 1: Workspace tooling and CI checks

**Files:** create root `package.json`, `tsconfig.base.json`, `eslint.config.js`, `.prettierrc.json`, `.nvmrc`, `.github/workflows/ci.yml`, `packages/contracts/{package.json,tsconfig.json,src/index.ts,test/smoke.test.ts}`; modify `.gitignore` (add `apps/*/config/`).

**Produces:** root scripts `npm run lint`, `typecheck`, `test`, `build`, `gen:config`, `gen:openapi`, `test:spin`, `test:e2e`. `npm test` runs unit tests only and excludes `tests/spin-smoke/` and `tests/integration/`; `test:spin` and `test:e2e` run with `--no-file-parallelism`.

- [x] **Step 1:** Write `packages/contracts/test/smoke.test.ts`: `expect(CONTRACTS_VERSION).toBe("0.1.0")`.
- [x] **Step 2:** Run `npm test` → FAIL (`CONTRACTS_VERSION` not exported).
- [x] **Step 3:** Export `CONTRACTS_VERSION = "0.1.0"`. `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `module: "esnext"`, `moduleResolution: "bundler"`, `target: "es2022"`. eslint uses typescript-eslint `strictTypeChecked`.
- [x] **Step 4:** Run `npm run lint && npm run typecheck && npm test` → all PASS, including at least one type-aware lint rule (prove it by temporarily adding a floating promise and seeing lint fail).
- [x] **Step 5:** `ci.yml`, `permissions: contents: read`, job `checks` on `pull_request` and `push` to `main`: checkout (v7.0.1 by SHA), setup-node (v7.2.0 by SHA, node 24, npm cache), `npm ci`, lint, typecheck, test.
- [x] **Step 6:** Commit `build: workspace tooling and CI checks`. Owner action after the first green run: add `checks` to the required status checks on `main` (the implementer can run the `gh` command with the owner's approval).

### Task 2: Contracts

**Files:** create `packages/contracts/src/{chat.ts,codes.ts,config.ts,log.ts}`, `openapi/router.yaml`, `openapi/gateway.yaml`, tests `test/{chat,codes,config,log,openapi}.test.ts`; replace `config/example.yaml`; modify `README.md` ("OpenAI-compatible" → "OpenAI chat-completions compatible (documented subset)").

**Produces:**

```ts
// chat.ts
export const ChatRequestSchema;                       // zod, .strict()
export type ChatRequest = z.infer<typeof ChatRequestSchema>;
// accepted fields: model?, messages (1..256; role system|user|assistant; content string),
// stream?, stream_options? {include_usage?: boolean}, max_tokens? (int >= 1),
// temperature? (0..2), top_p? (0..1), stop? (string | string[1..4])

// codes.ts
export const HEADER = { requestId: "x-request-id", tier: "x-llm-router-tier", reason: "x-llm-router-reason" } as const;
export const REASONS;                                 // the status table above, as data
export type ReasonCode = keyof typeof REASONS;
export function errorResponse(reason: ReasonCode, requestId: string): Response;   // status, headers, fixed body

// config.ts
export const RouterConfigSchema, GatewayConfigSchema; // .strict() within their own section
export type RouterConfig = z.infer<typeof RouterConfigSchema>;   // { tiers: Record<string,{}>; data_classes: Record<string,string[]>; fallback_data_class: string }
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>; // { tiers: Record<string,{ origin_variable: string; base_path: string; model: string; api_key_variable?: string }> }
export function parseRouterConfig(yamlText: string): RouterConfig;   // throws ConfigError
export function parseGatewayConfig(yamlText: string): GatewayConfig; // throws ConfigError
export class ConfigError extends Error { readonly path: string }

// log.ts
export type LogEvent = "request_received" | "route_decided" | "upstream_started" | "request_completed" | "request_failed";
export type LogFields = { requestId: string; traceId?: string; event: LogEvent; tier?: string; reason?: ReasonCode; status?: number; durationMs?: number };
export function createLogger(write: (line: string) => void): { info(f: LogFields): void; error(f: LogFields): void };  // one JSON line per call
```

Resulting `config/example.yaml` (exact):

```yaml
# Shape of llm-router configuration. Placeholder values only.
router:
  tiers: { small: {}, large: {}, frontier: {} }
  data_classes:
    public: [small, large, frontier]
    internal: [small, large]
    restricted: [small]
  fallback_data_class: restricted   # ADR 0007: undetermined class is treated as most restricted
gateway:
  tiers:
    small:    { origin_variable: tier_small_origin,    base_path: /v1, model: small-model }
    large:    { origin_variable: tier_large_origin,    base_path: /v1, model: large-model }
    frontier: { origin_variable: tier_frontier_origin, base_path: /v1, model: frontier-model, api_key_variable: tier_frontier_key }
tenants: {}   # reserved; validated from M2
```

Each parser validates only its own top-level section, rejects unknown keys inside it, and ignores other top-level sections.

- [x] **Step 1:** `chat.test.ts`: accepts a minimal request; accepts `top_p`, `stop`, `stream_options`; rejects empty `messages`, `role:"tool"`, `max_tokens: 0` and `1.5`, `temperature: 2.5`, `top_p: 1.5`, five `stop` strings, and any unknown top-level field.
- [x] **Step 2:** `config.test.ts`: `example.yaml` parses with both functions; a data class naming an undefined tier throws `ConfigError` with `path` `router.data_classes.internal[1]`; `fallback_data_class` not in `data_classes` throws; an unknown key under `router` throws; `fallback_data_class` in the example is `restricted` (ADR 0007).
- [x] **Step 3:** `codes.test.ts`: `errorResponse("UPSTREAM_ERROR", "req-12345678")` has status 502, both headers and the exact body shape; every reason in `REASONS` has a status and a fixed message.
- [x] **Step 4:** `log.test.ts`: output is one JSON line per call; passing an `event` outside `LogEvent` is a type error (`// @ts-expect-error` test).
- [x] **Step 5:** Run → FAIL. Implement. Write both OpenAPI 3.1 files: router `POST /v1/chat/completions`, gateway `POST /v1/tiers/{tier}/chat/completions`, both `GET /healthz`, every status from the table for that app, the error body schema, the three headers.
- [x] **Step 6:** `scripts/gen-openapi.ts` writes `components.schemas.ChatRequest` in both OpenAPI files from `z.toJSONSchema(ChatRequestSchema)` with the top-level `$schema` key removed. `openapi.test.ts`: every row in `REASONS` appears in the OpenAPI file of each app that emits or passes it through; running the generator leaves both files unchanged (no diff).
- [x] **Step 7:** Run → PASS. Commit `feat(contracts): chat, codes, config and logger contracts`.

### Task 3: Mock provider and config generator

**Files:** create `packages/mock-provider/src/{server.ts,cli.ts}`, `test/server.test.ts`, `scripts/gen-config.ts`, `test/gen-config.test.ts` (root).

**Produces:** `startMockProvider(opts: { port: number; timeScale?: number }): Promise<{ url: string; close(): Promise<void> }>`; CLI `npm run -w @llm-router/mock-provider start -- --port 8090`; `node scripts/gen-config.ts [source.yaml]` writes `apps/router/config/router.yaml` and `apps/gateway/config/gateway.yaml` (default source `config/local.yaml` if present, else `config/example.yaml`).

Mock behaviour: `POST /v1/chat/completions` in OpenAI format. Streaming sends five content chunks `"mock-0 "` … `"mock-4 "` 20 ms apart (× `timeScale`), a final chunk with `finish_reason: "stop"`, then `data: [DONE]`; non-streaming returns content `"mock-0 mock-1 mock-2 mock-3 mock-4 "`. Faults are armed out of band and never through request headers: `POST /__control/next-fault` with `{"mode": "before-first-token" | "mid-stream" | "slow-headers" | "stall" | "truncated-json"}` applies to the next request it can apply to (a mismatched request gets 409 and the fault stays armed); `POST /__control/reset` clears it and zeroes the counters; `GET /__control/stats` returns request and fault counts. `before-first-token`: HTTP 500. `mid-stream`: close the socket after chunk 2. `slow-headers`: wait 15 s × `timeScale` before headers. `stall`: chunk 0 then silence for 40 s × `timeScale`. `truncated-json`: `stream:false` response declares the full `Content-Length`, sends half the body, then closes the socket.

- [x] **Step 1:** Tests: streaming and non-streaming outputs as specified; each fault fires once and the following request is normal; control endpoints reject unknown modes with 400. Use `timeScale: 0.05` so the suite runs under 5 s.
- [x] **Step 2:** `gen-config.test.ts`: generated files contain only their own section and parse with Task 2 parsers.
- [x] **Step 3:** Run → FAIL. Implement with `node:http` only. Run → PASS.
- [x] **Step 4:** Commit `feat(mock-provider): deterministic fake with out-of-band faults; config generator`.

---

## M1 tasks

### Task 4: Spin spike (throwaway code, kept findings)

Purpose: prove every Spin-specific behaviour the later tasks rely on before building on it.

**Files:** create `spike/` (two minimal Spin apps, not merged) and `docs/results/spin-spike.md` (merged).

- [x] **Step 1:** In a throwaway app, prove each item with a `spin up` + `curl` check and record pass/fail with the exact command in `spin-spike.md`:
  1. `{ source = "config/x.yaml", destination = "/config/x.yaml" }` mounts the file and `readFileSync` from `@spinframework/wasi-ext` (via its esbuild plugin) reads it inside the handler.
  2. `allowed_outbound_hosts = ["{{ upstream_origin }}"]` accepts an origin-only variable (`http://127.0.0.1:8090`) and blocks other hosts.
  3. A streamed response from the mock passes through `new Response(upstream.body)` chunk by chunk (timestamps show chunks arriving 20 ms apart, not all at the end).
  4. Idle timeout: with the mock's `stall` fault, a race between `reader.read()` and a timer fires, the handler writes an SSE error event, closes, and calls `reader.cancel()`; the client sees the close within timeout + 1 s.
  5. Header timeout: with `slow-headers`, `AbortController` on the pending `fetch` aborts in time.
  6. Two apps with `OTEL_SERVICE_NAME` set differently and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` at Jaeger (traces only) produce one trace containing spans from both, fetched by a known `traceparent` trace id.
  7. zod (with `z.config({ jitless: true })`) and yaml run inside the bundle; record the `.wasm` size.
  8. Timeouts, origins and a secret are read through `@spinframework/spin-variables`, including the component-level variable mapping; an unset optional secret returns `null`.
  9. The inbound request body can be read incrementally and reading stops at 1 MiB (bytes consumed recorded).
  10. The guest sees the inbound `traceparent` header and can log its trace id.
  11. Component `console.log` output reaches the stdout captured by `spin up` redirection.
  12. When the second app's response stream errors after headers, what the client of the first app receives (error event, reset, or clean close) is recorded.
  13. Latency sample: added time to first byte through one and through two Spin apps over 100 sequential requests to the mock; the median and p95 set the provisional target in Task 9.
- [x] **Step 2:** Any item that fails: record it, propose the replacement in `spin-spike.md`, and amend this plan in the same pull request before Task 5 starts. Owner approves the amendment.
- [x] **Step 3:** Commit `docs: Spin spike results` (spike code is not merged).

### Task 5: Provider gateway (Spin app)

**Consumes:** Task 2 contracts and logger, Task 3 generator, Task 4 findings.
**Produces:** HTTP contract `openapi/gateway.yaml`; `forward(input: { tier: string; body: ChatRequest; requestId: string; traceId?: string; startedAt: number }, deps: { config: GatewayConfig; getVariable: (name: string) => string | null; fetch: typeof fetch; timeouts: { headersMs: number; idleMs: number; totalMs: number }; log: Logger; now: () => number }): Promise<Response>`; `watchSse(body: ReadableStream<Uint8Array>, options: { idleMs: number; requestId: string; onEnd?: (outcome: "completed" | "upstream_error" | "client_cancelled") => void }): ReadableStream<Uint8Array>` in `stream.ts` (the request id goes into the error event; `onEnd` lets the caller log the outcome when the stream finishes); `withDeadline` and `readMountedFile` in `packages/spin-support`; `traceIdFromTraceparent` in contracts (the router uses it too).

Decisions made while building (2026-12-15): a streamed request answered with a 2xx that is not `text/event-stream` → 502 `UPSTREAM_ERROR`; a tier with `api_key_variable` whose key is empty or unset → 500 `CONFIG_INVALID` without calling out (fail closed, ADR 0007); `/healthz` carries no reason headers, as in the OpenAPI file; the upstream URL is built only from an origin-only variable (no path, query or credentials).

Manifest: variables `tier_small_origin`, `tier_large_origin`, `tier_frontier_origin` (required, origin only: `scheme://host:port`), `tier_frontier_key` (secret, optional), the three gateway timeout variables with defaults; `allowed_outbound_hosts = ["{{ tier_small_origin }}", "{{ tier_large_origin }}", "{{ tier_frontier_origin }}"]`; `files = [{ source = "config/gateway.yaml", destination = "/config/gateway.yaml" }]`. Known limitation, revisited in M7: one manifest variable per tier.

- [x] **Step 1:** `forward` tests with injected `fetch` and a capturing logger: unknown tier → 404 `UNKNOWN_TIER`; upstream URL is origin + `base_path` + `/chat/completions` (test the join with and without trailing slashes); caller's `model` replaced by config `model`; `Authorization: Bearer <key>` only when `api_key_variable` is set; `x-request-id` forwarded (Spin sets `traceparent` on outbound requests itself; the gateway only reads it for logging); any upstream non-2xx → 502 `UPSTREAM_ERROR` with the fixed body (upstream body not relayed); streaming: no headers within `headersMs` → 502 `UPSTREAM_ERROR`; `stream:false`: the whole body is read within `totalMs`, parsed as JSON and returned; timeout or invalid JSON (mock `truncated-json`) → 502 `UPSTREAM_ERROR`.
- [x] **Step 2:** `watchSse` tests: chunks pass through byte for byte; applied only when the upstream `content-type` is `text/event-stream`; upstream ends without `[DONE]` → appends `data: {"error":{"code":"UPSTREAM_ERROR","message":"<fixed text>","request_id":"<id>"}}\n\n` then closes; `[DONE]` split across two chunks is still recognised (tail buffer); idle gap over `idleMs` → same error event, close, and upstream `cancel()` called.
- [x] **Step 3:** Run → FAIL. Implement; the idle timeout is the `reader.read()`-versus-timer race and the header and total deadlines are `fetch()`-versus-timer races, all proven in Task 4. Config is read with `readMountedFile` from `packages/spin-support`.
- [x] **Step 4:** `index.ts`: routes `POST /v1/tiers/:tier/chat/completions` and `GET /healthz`; 404/405 per the table; per request read `/config/gateway.yaml` (500 `CONFIG_INVALID` on failure), validate body (400 `INVALID_REQUEST`), call `forward`; unexpected throw → 500 `INTERNAL_ERROR`. Logs `request_received`, `upstream_started`, `request_completed` or `request_failed`.
- [x] **Step 5:** `tests/spin-smoke/gateway.test.ts`: `gen:config`, build, `spin up` with the mock as every tier origin, then `GET /healthz` → 200 and one streamed request → five chunks and `[DONE]`. Create CI job `spin` (needs `checks`): install Spin with `scripts/install-spin.sh` (exact release and the SHA-256 of its archive, checked before use; chosen over the Spin setup action, whose pinned release declares the deprecated Node 20 action runtime and adds third-party code to the job), `npm ci`, `npm run gen:config`, build, `npm run test:spin`.
- [x] **Step 6:** Run unit and smoke tests → PASS. Commit `feat(gateway): streaming passthrough, timeouts and mid-stream error event`.

### Task 6: Router pipeline and stub stages

**Produces:**

```ts
export type RequestContext = {
  requestId: string;
  traceId?: string;
  tenantId: string;            // "anonymous" until M2
  body: ChatRequest;
  dataClass?: string;
  allowedTiers?: readonly string[];
  decision?: { tier: string; reason: ReasonCode };
};
export type StageResult = { ok: true; ctx: RequestContext } | { ok: false; reason: ErrorReason };  // status comes from REASONS
export type Stage = (ctx: RequestContext, deps: PipelineDeps) => Promise<StageResult>;
export type PipelineDeps = { config: RouterConfig };
export function runPipeline(stages: Stage[], ctx: RequestContext, deps: PipelineDeps): Promise<StageResult>;
export const STAGES: readonly Stage[]; // [gate, lookups, judge, decide]
```

Stubs: `gate` and `lookups` pass through; `judge` sets `dataClass = config.fallback_data_class` (ADR 0007); `decide` sets `allowedTiers = config.data_classes[dataClass]` and picks the first with reason `STUB_DEFAULT_TIER`, or fails `NO_ALLOWED_TIER` when the list is empty or the data class is missing or unknown (fail closed). Stages return a new context and never mutate the one they receive. One file per stage under `apps/router/src/stages/`, since each grows in a later milestone.

- [x] **Step 1:** Tests: `runPipeline` stops at the first failure and later stages are not called; order is respected; with `example.yaml`, `STAGES` yields data class `restricted`, tier `small`, reason `STUB_DEFAULT_TIER`; empty list → `NO_ALLOWED_TIER`.
- [x] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [x] **Step 3:** Commit `feat(router): five-phase pipeline with stub stages`.

### Task 7: Router handler and serve

**Consumes:** Tasks 2, 6. **Produces:** HTTP contract `openapi/router.yaml`; `handleRequest(req: Request, deps: { readConfig: () => string; getVariable: (name: string) => string | null; fetch: typeof fetch; log: Logger; newId: () => string; now: () => number }): Promise<Response>` in `handler.ts` (same shape as the gateway's, so config, origin and timeout errors are unit-tested); `serve(input: { requestId; traceId?; tier; reason; body; startedAt }, deps: { gatewayOrigin; fetch; timeouts: { headersMs; idleMs; totalMs }; log; now }): Promise<Response>` in `serve.ts`. Shared with the gateway through `packages/spin-support` (moved there in this task): `watchSse` (`sse`, now taking the error event as a parameter and optionally treating an upstream error event as the end), `parseOrigin`, `readMilliseconds`, `isJsonObject`, and stream test helpers (`testing`); `sseErrorEvent(reason, requestId)` moved to contracts.

Manifest: variables `gateway_origin` (required, origin only) and the three router timeout variables; `allowed_outbound_hosts = ["{{ gateway_origin }}"]`; `files = [{ source = "config/router.yaml", destination = "/config/router.yaml" }]`.

- [x] **Step 1:** `handle` tests with injected `fetch` and capturing logger: invalid JSON → 400 `INVALID_REQUEST`; schema violation → 400; body of `MAX_REQUEST_BODY_BYTES` + 1 bytes → 413 `BODY_TOO_LARGE` via `readBodyText` (bytes consumed asserted in its own tests); invalid UTF-8 → 400 `INVALID_REQUEST`; unknown path → 404 `NOT_FOUND`; `GET /v1/chat/completions` → 405; gateway fetch rejects or no headers within `headersMs` → 502 `GATEWAY_UNAVAILABLE`; gateway 502 `UPSTREAM_ERROR` → router 502 `UPSTREAM_ERROR`; gateway 404 `UNKNOWN_TIER` or 400 → router 502 `GATEWAY_ERROR`; success → 200 with `x-request-id`, `x-llm-router-tier: small`, `x-llm-router-reason: STUB_DEFAULT_TIER`, body streamed unchanged; `stream:false` → JSON body, same headers; `stream:false` with no gateway answer within `totalMs` → 502 `GATEWAY_UNAVAILABLE`; inbound `x-request-id` reused only if it matches `^[A-Za-z0-9-]{8,64}$`; inbound `traceparent` trace id logged as `traceId`.
- [x] **Step 2:** Log test: every case above with prompt `"SECRET-PROMPT-7f3a"`; no captured line contains it; the success case logs `route_decided` with `tier` and `reason`.
- [x] **Step 3:** Run → FAIL. Implement `serve.ts` (POST to `${gatewayOrigin}/v1/tiers/${tier}/chat/completions`, forward `x-request-id`; Spin sets `traceparent`) and the thin `index.ts` with `/healthz`, per-request config read (500 `CONFIG_INVALID`), and 500 `INTERNAL_ERROR` on unexpected throws.
- [x] **Step 4:** `tests/spin-smoke/router.test.ts`: `spin up` the router in front of the real gateway from Task 5, with the mock behind it → one streamed request returns the three headers.
- [x] **Step 5:** Run → PASS. Commit `feat(router): handler, gateway call and prompt-free logging`.

### Task 8: End-to-end integration, tracing and CI

**Files:** create `deploy/local/compose.yaml`, `scripts/{stack-env.sh,stack-up.sh,stack-down.sh,wait-ready.sh}`, `tests/integration/{stack.ts,e2e.test.ts}`, `vitest.e2e.config.ts`; modify `.github/workflows/ci.yml`, `package.json` (`test:e2e`).

Stack: Jaeger v2.23.0 (digest-pinned; OTLP HTTP 4318, query 16686); mock on 8090; gateway `spin up` on 3001 (`OTEL_SERVICE_NAME=llm-router-gateway`); router on 3000 (`OTEL_SERVICE_NAME=llm-router-edge`, `gateway_origin=http://127.0.0.1:3001`); a second router on 3002 with `gateway_origin` pointing at an unused port; a third router on 3003 whose trace endpoint points at an unused port (collector unreachable; replaces "Jaeger stopped", so the check is deterministic and needs no container control); every port overridable from the environment (`scripts/stack-env.sh`), because 8090 is taken on the test machine; both with `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces` (traces only; Jaeger does not accept metrics or logs) and `OTEL_BSP_SCHEDULE_DELAY=500`; short timeouts for tests, router always above gateway: gateway headers 1000 ms, idle 2000 ms, total 5000 ms; router headers 2000 ms, idle 3000 ms, total 6000 ms. Each app's stdout and stderr go to `.stack/logs/<app>.log`. `wait-ready.sh` polls every `/healthz` and Jaeger for up to 60 s. Ports are local defaults, not committed hostnames.

- [x] **Step 1:** Tests: streamed request → five chunks, `[DONE]`, three headers; `stream:false` → joined content; armed `mid-stream` → error event, no `[DONE]`; armed `stall` → error event and close within 3 s; armed `slow-headers` → 502 `UPSTREAM_ERROR` within 3 s; armed `truncated-json` → 502 `UPSTREAM_ERROR`; router on 3002 → 502 `GATEWAY_UNAVAILABLE`; request sent with `traceparent: 00-<known 32-hex trace id>-<16-hex span id>-01` → `GET /api/traces/<trace id>` (poll up to 30 s) contains spans from both `llm-router-edge` and `llm-router-gateway`, and the router log line for that request carries the same `traceId` with `reason: STUB_DEFAULT_TIER`; after all tests, each log file first contains a `request_completed` line with a known test `requestId` (positive control), then neither contains `SECRET-PROMPT-7f3a`; last, a streamed request through the router whose collector is unreachable succeeds (tracing failure never affects serving); `before-first-token` → 502 `UPSTREAM_ERROR`.
- [x] **Step 2:** Run locally on a dedicated test machine → FAIL before wiring, PASS after.
- [x] **Step 3:** CI job `integration` (needs `spin`): same Spin setup as the `spin` job, `npm ci`, `npm run gen:config`, build both apps, Jaeger as a digest-pinned service container, `stack-up.sh`, `wait-ready.sh`, `npm run test:e2e`, upload `.stack/logs` as an artifact on failure.
- [x] **Step 4:** Commit `test: end-to-end streaming, fault and trace tests in CI`. Owner action after the first green run: add `spin` and `integration` to required status checks.

Result (2026-12-15): 11 end-to-end tests pass against the real stack with Jaeger 2.23.0 (binary, checksum-verified) in a cloud workspace, and fail 10 of 11 with the stack stopped (the eleventh reads logs from the earlier run). CI runs the same stack with Jaeger as a digest-pinned service container.

### Task 9: M1 gate evidence and release

**Files:** create `tests/load/router.k6.js`, `docs/results/m1-baseline.md`, `docs/runbooks/local.md`, `CHANGELOG.md`, `apps/router/README.md`.

- [x] **Step 1:** k6 (v2.4.0) script with a constant arrival rate of 50 streaming requests per second for 60 s. Run it directly against the mock first and record p95 time to first byte as `BASE_P95_MS`; then run it against the router with `BASE_P95_MS` and `TARGET_MS` passed as environment variables, thresholds `p(95) < BASE_P95_MS + TARGET_MS` on time to first byte and `http_req_failed` < 1%. `TARGET_MS` is the provisional router-added p95, set from the Task 4 latency sample and approved by the owner; it is written in `apps/router/README.md`. Record both p95 values, the difference, date, commit and a machine description (no hostnames) in `docs/results/m1-baseline.md`. If the threshold fails, record it, open an issue, and do not tag until the owner decides.
- [x] **Step 2:** Runbook: start, health checks, view a trace by id, stop, and what each of the five fault modes looks like in logs and traces.
- [x] **Step 3:** Confirm the M1 exit proof (Task 8 trace test). Tag `v0.1.0`, changelog entry.
- [x] **Step 4:** Commit `docs: M1 baseline, runbook, v0.1.0`.

---

Result of Step 1 (2026-12-15): first run, the router added 31.75 ms at p95 against the 25 ms target, with 0% failures; about 18.6 ms was reading and validating the config file per request; issue #13 opened. Owner chose build-time validation (ADR 0014). Re-run at `dc2fddc`: **16.43 ms** added at p95, 0% failures, k6 exit 0. Both runs in `docs/results/m1-baseline.md`.

---

## Gate check for M1

| Gate | Status | Evidence |
|---|---|---|
| Contract | Met | Task 2 OpenAPI files; status-table and schema-equality contract tests |
| SLO | Met (provisional) | Router-added p95 TTFB 16.43 ms against the 25 ms provisional target, 0% failures at 50 streaming req/s (`docs/results/m1-baseline.md`; first run missed at 31.75 ms, fixed by ADR 0014); run by hand on a dedicated test machine; CI load runs and final targets in M3 |
| Failure mode | Met | Tasks 5, 7, 8: five provider faults, gateway unreachable and trace collector down, unit and end to end |
| Observability | Partial | One trace across both apps, checked end to end (Task 8); prompt- and answer-free structured logs in both apps, asserted on real stdout with a positive control; router log lines carry the trace id only when the client sends `traceparent` (join through `requestId`); metrics not collected until M3 |
| Tests in CI | Met | `checks`, `node-22-compat`, `spin` and `integration` jobs run on every pull request and are required to merge, with `gitleaks` |
| Least privilege, no secrets | Partial | Router can reach only the gateway; only the gateway holds provider keys; secrets as Spin variables. Router → gateway is unauthenticated until M2; a secret-store variable provider is chosen in M9 |
| Versioned deploys | Met | Changelog and runbook in place; `v0.1.0` tagged with a GitHub release |
