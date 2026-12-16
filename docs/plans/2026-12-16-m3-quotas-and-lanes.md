# M3: quotas and lanes — implementation plan

Revision 2, 2026-12-16, approved by the owner the same day: incorporates one independent review (Redis calls cannot be bounded from the guest, so a node-local proxy bounds them; password kept out of `allowed_outbound_hosts`; in-flight slots keyed by a fresh id and released on every path; per-tenant concurrency cap; token-charge rules; tests that can pass; CI and metrics wiring; error classes; breaker probe claim).

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. Every task's requirements include the Global constraints below and the M1 and M2 plans' global constraints, which still apply.

**Goal:** Every chat request is admitted or refused at the edge by per-tenant rate limits and by site load, in its lane: a burst gets 429 with `Retry-After`, untagged traffic runs in Standard, and only a token that carries a lane's scope can use that lane.

**Architecture:** The router's `gate` stage (a stub since M1) resolves the request's lane from the `x-llm-router-lane` header and the token's scopes, then makes one atomic call to a regional Redis: a Lua script that refills and charges two token buckets (requests per minute, tokens per minute) for the tenant, and checks the tenant's and the site's in-flight counts against their caps and the lane's admission band. The counters live in Redis, not in the router's memory, because Spin starts a fresh instance for every request (`docs/results/m1-baseline.md`). The owner accepted a central Redis per region on condition that it is highly available (2026-12-16). Spin 4.3.1 sets no timeout on Redis calls and the guest cannot bound them, so the router reaches Redis through a node-local proxy on loopback that enforces connect and response timeouts and pools connections (owner decision, 2026-12-16). A circuit breaker in the router's local key-value store skips Redis while it is failing. If Redis cannot be reached, requests are admitted and the outage is logged (fail open: quotas protect capacity; M4's ledger protects money). Metrics come from Spin's OTLP output (request counts, logs, spans) turned into counts and durations by an OpenTelemetry Collector.

**Tech stack:** as M2, plus `@spinframework/spin-redis` 1.0.1 (same publisher as `spin-kv` and `spin-variables`; `execute` passes any command, so `EVAL` works), Redis 7.0 or later (official image, pinned by digest), a Redis-aware or TCP proxy chosen in Task 1 (pinned by digest, vetted and approved by the owner before use), and the OpenTelemetry Collector contrib distribution (pinned) for metrics.

**Spec:** `docs/roadmap.md` (M3 row and the seven gates), ADR 0003 (quotas in the edge router), ADR 0011 (lanes), ADR 0005 and ADR 0015 (token scopes), ADR 0017 (key-value store rules), and the owner decisions below. Open decision settled here: quota defaults (D3).

## Decisions

| # | Decision | Plan | Status |
|---|---|---|---|
| D1 | Where quota state lives | One Redis per region: a single primary with replicas and automatic failover, behind one endpoint (a managed service, or Sentinel with a proxy). Not sharded Cluster mode: the script reads tenant and site keys together, which Cluster allows only within one hash slot. ADR 0018 records it, supersedes ADR 0003 in part (quota state leaves the process; a regional dependency joins the request path) and amends the roadmap's "in-process". | Owner: approved (central Redis if HA) |
| D2 | Redis unreachable | Fail open: admit, log `quota_store_unavailable` with its class, count it. | Owner: approved |
| D3 | Quota defaults (roadmap open decision) | Per tenant: 600 requests/min, 1,000,000 tokens/min (owner, 2026-12-16: higher than real use needs, because the whole output cap is charged up front); per-tenant concurrency cap 25% of the site's. Burst: each bucket holds 10 seconds' worth of its rate (100 requests, 166,666 tokens) and refills continuously at the per-minute rate ÷ 60 per second (owner, 2026-12-16). Deferred to M4: when the ledger settles real cost, unused output tokens are refunded to the bucket in the same end-of-request call that releases the slot. | Owner approved |
| D4 | Tokens charged at admission | Input: UTF-8 bytes of all message content ÷ 4, rounded up. Output: the larger of `max_completion_tokens` and `max_tokens`; if neither is set, `default_output_tokens` (1,024) and the router sets `max_completion_tokens` to that value on the forwarded body, so the charge is a real cap. A cost above the bucket size (166,666 tokens by default) is charged as the bucket size and logged. Not corrected after the call; settling real cost is M4. | Owner: approved |
| D5 | Admission bands | Load = in-flight requests at the site ÷ `site_max_in_flight`. Below 70%: all lanes. 70–90%: Reserved, Priority, Standard. Above 90%: Reserved and Priority. Refused by band: 503 `LOAD_SHED`, `Retry-After: 5`. `site_max_in_flight` is a per-site deploy setting stated by the operator from the backends' concurrent capacity, not measured by the router. Reserved is admitted like Priority in M3; reserved capacity and fair share inside a lane are M6 (ADR 0011 addendum). | Owner: approved |
| D6 | Metrics | Spin exports request counts, every log line and its spans over OTLP. The Collector counts log lines by `event`, `reason` and `lane` (`count` connector, `default_value: none`) and derives durations from spans (`spanmetrics` connector), including the Redis call; Prometheus exporter. Traces continue to Jaeger through the Collector. No metrics code in the apps. | Owner: approved, kept in M3 |
| D7 | Final latency targets | Router-added p95 25 ms and issuer p95 50 ms become final, measured with the quota path on. A short CI load run, non-blocking for its first week, then blocking at added p95 under 50 ms. | Owner: approved, kept in M3 |
| D8 | Circuit breaker on Redis | Closed: call Redis. Three failures in a row open it (a failure is a `connect` or `slow` error, see the Global constraints). Open: skip Redis for 5 s, admit, log `quota_breaker_open`. Half-open: the first instance to see it writes a probe claim and calls Redis; others see the claim and stay open for up to 2 s; success closes, failure reopens. State in a node-local key-value store. | Owner: requested |
| D9 | Bounding the Redis call | The router connects to a proxy on loopback. The proxy enforces a connect timeout and a response timeout (250 ms default) and closes the connection when either expires, so every failure returns to the guest as an error; it pools upstream connections and holds the Redis password. Task 1 chooses the proxy (candidates: Envoy's Redis proxy, HAProxy in TCP mode) by whether it passes `EVAL`, enforces both timeouts and pools, and brings it to the owner for approval. | Owner: approved |


## Global constraints

- Lanes, exactly: `reserved`, `priority`, `standard`, `flex`, `batch`. The scope that entitles a lane is `lane:<name>`; `standard` needs no scope. A request asks for a lane with one `x-llm-router-lane` header, exact lowercase match. A missing, repeated, unknown or unentitled value runs in `standard`, never refused. Logs carry `lane` and `laneRequested`, the latter only if it is one of the five names, else `invalid`. Every response carries `x-llm-router-lane` with the lane used, so a downgrade is visible.
- Redis access per admitted request: one `EVAL` (script text sent each call; a per-request instance cannot remember a SHA) and one best-effort release on its own connection when the request ends. Denied requests make the one `EVAL`. While the breaker is open, no Redis call is made.
- The router reaches Redis only through the loopback proxy (D9). Variables: `quota_store_address` (`redis://127.0.0.1:<port>`, not secret, the only Redis entry in `allowed_outbound_hosts`) and `quota_store_password` (secret, the proxy's client password). The router builds the URL with the password percent-encoded. No log line, error or span contains it (tested).
- The Redis connection is opened lazily inside `admit`'s error handling, so a failing `open` is a `connect` failure, not a 500.
- Error classes (`quotaFailure`): `connect`, `slow` (the proxy's timeout), `auth`, `readonly` (after a failover), `script`, `other`. `connect` and `slow` count toward the breaker; `auth`, `script` and `other` are defects: they fail open, log at error level and have their own count, and the runbook treats them as bugs, not outages. The raw error string is never logged.
- Bucket time comes from Redis (`TIME` inside the script), never from the router. The Lua admission logic is a function of `now`; production wraps it with `TIME`, tests call it with a supplied time. If `now` is earlier than a bucket's `updated_at` (a new primary's clock is behind), elapsed is 0 and `updated_at` becomes `now`.
- Keys: `q:<tenant>:rpm`, `q:<tenant>:tpm` (hash: tokens, updated_at), `q:<tenant>:inflight` and `site:<site>:inflight` (sorted sets; member a fresh `crypto.randomUUID()` per admission, never the request id; score expiry in ms). Every key has a TTL; the script removes expired members before counting.
- Slot hold time: `holdMs` = router total timeout for `stream:false`; `stream_hold_ms` (default 600,000) for streams, which have no total deadline. The handler releases in a `finally` that covers everything after admission (later stage refusals, errors, stream end).
- Site settings are deploy variables: `site_id` (`[a-z0-9-]{1,32}`) and `site_max_in_flight`. Tenant limits are build-time config under `router.quotas` and `router.tenants` (a change is a rebuild and redeploy, ADR 0014); tenants are looked up with `Object.hasOwn`.
- Redis 7.0 or later. The router's Redis user has an ACL limited to `q:*` and `site:*` and the commands the script and release use. TLS outside loopback.
- 429 `RATE_LIMITED` carries `Retry-After` in whole seconds (at least 1) from the script; a tenant at its concurrency cap also gets 429, with `Retry-After: 1`; 503 `LOAD_SHED` carries 5. When both apply, the request is refused 429. Bodies are the fixed error body; no limit values are disclosed.
- No prompt text reaches Redis or the logs: the token estimate is a number computed in the router.
- Breaker state: one entry in a new node-local key-value store labelled `breaker` (ADR 0017 reserves `auth-keys` for keys only), declared in `spin.toml` and `runtime-config.toml`; each local router gets its own file, deleted by `stack-up.sh`. The breaker reads once per request and writes only on a state change, a failure, a probe claim, or a success when the stored failure count is above zero. No compare-and-swap: probe claims are best effort (as ADR 0017 rule 4). An unreadable or unwritable store behaves as closed, so a store fault cannot switch quotas off.

## Review focus

1. **Redis hangs or black-holes.** Expected: each call ends within the proxy's timeout as a `slow` error; with requests sent one at a time, at most three wait, each no longer than that timeout; then requests skip Redis until a probe succeeds. Tasks 1 and 6.
2. **A request that never releases its slot** (client disconnect, which Spin 4.3.1 does not report). Expected: the slot expires at its hold time, so the band never sticks. Task 4.
3. **One tenant floods concurrency.** Expected: its own cap refuses it with 429 before it pushes other tenants into `LOAD_SHED`. Task 3.
4. **A tenant hitting both limits at once.** Expected: one 429, `Retry-After` is the longer wait, neither bucket charged. Task 3.
5. **A Redis error that is a bug, not an outage** (a script error, a wrong password). Expected: fail open, logged as a defect, breaker not opened. Task 3.

---

### Task 1: Spike — bounded Redis from Spin

**Files:** `spikes/m3-redis/` (throwaway, not merged), `docs/results/m3-spike.md`.

- [x] **Step 1:** Choose the proxy: for each candidate, check it passes `EVAL` with a multi-key script, enforces connect and response timeouts and closes the connection on expiry, pools upstream connections and authenticates upstream. Vet the image (publisher, maintenance, pinned digest) and bring the choice to the owner before Step 2.
- [x] **Step 2:** On the test machine, from a minimal Spin component through the proxy, measure p50/p95 of open + `EVAL` at 50 req/s, with a password, and again with TLS to Redis and 0.5 ms added network delay; record connections per second at Redis. Budget: the quota path adds at most 3 ms at p95 (raised to 4 ms by the owner after the spike; see the amendment below).
- [x] **Step 3:** Failure timing: Redis stopped, Redis paused (`SIGSTOP`), and the upstream black-holed; the guest must see an error within the proxy timeout in each case. Also measure whether a blocking call in the stream's end handler delays the last bytes to the client. If any case blocks longer than the timeout, stop and bring it to the owner.
- [x] **Step 4:** Record results in `docs/results/m3-spike.md`. Commit `spike(m3): bounded Redis latency and failure timing`.

Amendment (Task 1 results, `docs/results/m3-spike.md`): proxy is Envoy v1.40.2 (`envoyproxy/envoy@sha256:8de97e654644827d62afdbf7e1d3dc9fee01a8690d410dd1c63a30dc6b6cecbb`, owner-approved), Redis 8.12.2 (`redis@sha256:e490f9a6ba3361161b216cfd6f2fc4126c6e41d63b4c3611fb36dd3f14757030`). Every failure (Redis paused, stopped, black-holed) reached the guest as an error in 251–262 ms; Envoy down, under 3 ms. The quota call added 3.43 ms at p95; the owner accepted it and set this call's budget to 4 ms (2026-12-16); the 25 ms target is unchanged. Consequences for later tasks: Task 3 reads Redis error details from `error.payload`; Task 4 sends `data: [DONE]` before the release call (a call at stream end delays the last bytes by about 3 ms); Task 2's Envoy config sets `global_downstream_max_connections`, and the stack waits for Envoy's readiness endpoint, not the published port. Not measured: TLS to Redis and added network delay (needs root on the test machine); Task 7 measures the whole path.

### Task 2: Contracts, ADR 0018, config and the Redis test harness

**Files:** create `docs/adr/0018-quota-state-in-regional-redis.md`; modify `docs/adr/README.md`, `docs/roadmap.md` (M3 row), `docs/adr/0011-…` (addendum: load measure, Reserved in M3), `packages/contracts/src/{codes,config,log,auth}.ts`, `packages/contracts/openapi/router.yaml`, `config/example.yaml` (`issuer.scopes` gains the four lane scopes; `router.quotas`, `router.tenants`), `scripts/{gen-config,gen-keys}.ts`, `deploy/local/compose.yaml` (Redis, proxy), `vitest.redis.config.ts` (excluded from `npm test`), `.github/workflows/ci.yml` (new `quota` job: `gen:dev`, then `docker compose up -d redis proxy`, then the Redis tests); tests beside each.

**Interfaces — produces:** reasons `RATE_LIMITED` 429 and `LOAD_SHED` 503 (both `retryAfterS`); `LANES`, `Lane`, `laneScope(lane)`; config `router.quotas: { default: { requests_per_minute, tokens_per_minute, max_in_flight_share }, default_output_tokens }`, `router.tenants: { <id>: { requests_per_minute?, tokens_per_minute? } }`; log fields `lane`, `laneRequested`, `quotaFailure`, `inFlight`; events `quota_store_unavailable`, `quota_breaker_open`, `quota_breaker_closed`; dev clients from `gen-keys.ts`, all in `region-a` unless noted: `dev-client-a` (`chat lane:priority`), `dev-client-std` (`chat`), `dev-client-flex` (`chat lane:flex`), `dev-client-burst` on tenant `dev-tenant-burst` with `requests_per_minute: 5`; `dev-client-b` stays in `region-b`. The Redis and proxy passwords are generated base64url values in `.stack/keys/`.

- [ ] **Step 1:** Tests first: status table rows; config accepts the example and refuses zero or negative limits, unknown tenant fields and a share outside (0, 1]; lane scopes pass the issuer's scope check; log allow-list accepts the new fields and drops anything else.
- [ ] **Step 2:** Implement; write ADR 0018 (D1, D2, D8, D9, key layout, fail open, what it costs, supersession of ADR 0003 in part). Commit `feat(contracts): quota and lane contracts; ADR 0018; Redis test harness`.

Implementation notes (Task 2, implementer's choices within the plan): a fourth event, `quota_cost_clamped`, logs D4's clamped charge; each bucket holds at least 1 unit, so a rate under 6 per minute still admits (`dev-tenant-burst` at 5/min holds 1 request and refills one every 12 s); `router.quotas` is required and `router.tenants` optional, and gen-config refuses a tenant limit whose tenant no issuer client has; Redis runs with an ACL file (default user off; `router` limited to `q:*`, `site:*` and `ROUTER_REDIS_COMMANDS` in `scripts/gen-keys.ts`, which Task 3 extends if its script needs more; `admin` for tests), and the proxy logs in as `router`; `x-llm-router-lane` is on chat responses from admission onward (200, 429, 500, 502, 503), absent from earlier refusals.

### Task 3: `@llm-router/quota` package and the breaker

**Files:** create `packages/quota/src/{admit,script,estimate,lane,errors}.ts` (the Lua script as a TypeScript string) and tests; Redis tests under `packages/quota/test/redis/` (run by `vitest.redis.config.ts` against the compose Redis and proxy); create `packages/spin-support/src/breaker.ts` with its export and a `KeyStore` type moved there from `apps/router/src/keys.ts`; add `packages/quota/src/**` to the ESLint runtime-source list. The Node-side test client is `redis-cli` through `docker exec` (no new dependency).

**Interfaces — produces:** `createBreaker(store: KeyStore, settings: { name: string; failureThreshold: number; openMs: number; probeMs: number }, nowMs: () => number): { allow(): "closed" | "probe" | "open"; success(): void; failure(): void }`; `estimateTokens(body: ChatRequest, defaultOutput: number): { tokens: number; setOutputCap?: number }`; `resolveLane(header: string | null, scopes: readonly string[]): { lane: Lane; requested: Lane | "invalid" | null }`; `admit(open: () => RedisConn, input: AdmitInput): AdmitResult` with `AdmitInput = { tenant, site, lane, tokens, limits: { rpm, tpm, tenantMaxInFlight }, siteMaxInFlight, holdMs }`, `AdmitResult = { ok: true; slot: string; inFlight: number } | { ok: false; reason: "RATE_LIMITED" | "LOAD_SHED"; retryAfterS: number; inFlight: number } | { ok: false; reason: "STORE_UNAVAILABLE"; failure: QuotaFailure }`; `release(open: () => RedisConn, keys: { tenant, site }, slot: string): void` (own connection, never throws).

- [ ] **Step 1:** Unit tests: breaker opens after three counted failures in a row and not after two split by a success; defects never count; open skips for `openMs`; one instance claims the probe and others stay open within `probeMs`; probe success closes, failure reopens; an unreadable or unwritable store behaves as closed; estimate examples (larger of two caps, default cap set, cost above bucket clamped); lane matrix (header × scopes, repeated header, mixed case); error classification for each class; a throwing `open` gives `connect`.
- [ ] **Step 2:** Redis tests (supplied `now`): a requests bucket of 100 (600/min) admits 100 at one instant and refuses the 101st with `Retry-After` 1; after 10 s of supplied time it admits 100 more, and after 1 s only 10; both limits exceeded charges neither and returns the longer wait; a `now` earlier than `updated_at` does not add tokens; a tenant at its concurrency cap is refused 429 while another tenant is admitted; band refusals per D5 with a seeded site set; expired members are removed before counting; every key has a TTL; the production wrapper takes no time argument.
- [ ] **Step 3:** Implement: script order is remove expired, refill, check both buckets, check tenant cap, check band, then charge both and add both slots, or change nothing. Commit `feat(quota): token buckets, concurrency caps and bands in one Redis script; breaker`.

Implementation notes (Task 3): the release is one `EVAL` of two `ZREM`s (one round trip); an in-flight set's TTL is only ever lengthened (`PTTL`), so a short hold cannot expire a stream's slot; band edges are load < 70% all lanes, ≤ 90% Standard and above, otherwise Reserved and Priority, with no hard site cap beyond that (tenant caps bound it); `success()` and `failure()` return whether they changed the breaker, so the router logs `quota_breaker_open` and `quota_breaker_closed` once per transition; `KeyStore` moved to `packages/spin-support/src/key-store.ts`; error classes come from the strings Envoy v1.40.2 and Redis 8.12.2 return (`upstream failure` is `slow`, `no upstream host` is `connect`); Envoy re-resolves Redis every second. Also fixed: Docker Desktop kept serving a bind-mounted password file's old content after `gen:dev` rewrote it, so the containers now mount `.stack/redis` and `.stack/proxy` directories whose files are replaced by rename.

### Task 4: Router gate stage

**Files:** modify `apps/router/src/{pipeline,handler,serve,index}.ts`, `apps/router/src/stages/gate.ts`, `apps/router/spin.toml` (`quota_store_address`, `quota_store_password` secret, `site_id`, `site_max_in_flight`, `stream_hold_ms`, store `breaker`), `apps/router/runtime-config.toml`, `apps/router/package.json` (`@spinframework/spin-redis` 1.0.1); `scripts/stack-up.sh` and `tests/spin-smoke/` (all four local routers and the smoke routers get the new variables; smoke routers use a dead `quota_store_address` and assert fail open); tests in `apps/router/test/`.

**Interfaces — consumes:** Task 3. **Changes:** `RequestContext` gains `scopes`, `laneHeader`, `lane`, `slot`; a stage failure may carry `retryAfterS`; `PipelineDeps` gains the quota and breaker dependencies.

- [ ] **Step 1:** Tests: 429 and 503 with `Retry-After`, the fixed body and `x-llm-router-lane`, gateway not called; store unavailable admits and logs its class; breaker open makes no Redis call, admits and logs `quota_breaker_open`; unentitled or invalid lane header runs Standard with both log fields; the slot is released on stream end, stream error, idle timeout, a later stage refusal (`NO_ALLOWED_TIER`) and a thrown error; a client disconnect leaves a slot that expires at its hold time; the forwarded body gets `max_completion_tokens` when no cap was sent; auth failures never reach the gate; no log line contains the password.
- [ ] **Step 2:** Implement; the gate runs after authentication and body validation, before `judge`. Commit `feat(router): quotas and lanes in the gate stage`.

Implementation notes (Task 4): `quota_store_address` must name a loopback host (`127.0.0.1`, `localhost` or `[::1]`), else `CONFIG_INVALID`; the pipeline's failure result now carries the context reached so far, so the handler can release the slot and set `x-llm-router-lane`; `serve` takes an `onFinished` callback, called once when the answer ends (after a stream's last event has been enqueued and the stream closed, in the same step; whether Spin has flushed it by then is measured in Task 7); while the breaker is open each skipped request logs `quota_breaker_open`; `stack-up.sh` gives each local router its own runtime config with its own breaker file, and points all four at the compose proxy (`QUOTA_PROXY_PORT`, default 6380), so without the proxy they fail open. Checked by hand under Spin against a password-protected Redis: `dev-client-burst` got 200 then 429 with `Retry-After: 12`, an entitled Priority request ran in Priority, and every slot was released.

### Task 5: Metrics

**Files:** `deploy/local/{compose.yaml,otel-collector.yaml}`, `scripts/{stack-env,stack-up}.sh` (Spin's `OTEL_EXPORTER_OTLP_{TRACES,LOGS,METRICS}_ENDPOINT` point at the Collector), CI `integration` job (Collector started by a compose step after checkout, not as a `services:` container), `docs/runbooks/local.md`.

- [ ] **Step 1:** Collector: OTLP in; JSON log bodies parsed; `count` connector by `event`, `reason`, `lane` with `default_value: none`; `spanmetrics` for durations, including the Redis call span; Prometheus exporter; traces forwarded to Jaeger.
- [ ] **Step 2:** End-to-end check: after one 429, the Prometheus endpoint shows the `RATE_LIMITED` count up by one, and a Redis call duration series exists. Commit `feat(stack): metrics through the OpenTelemetry Collector`.

Amendment (Task 5, owner decision 2026-12-16): Spin 4.3.1 exports request spans, its own metrics and every guest log line over OTLP, but no spans for Redis or key-value calls (checked with trace-level logging), so D6's Redis duration cannot come from spans. The router measures the quota call itself and logs it as `quotaMs` on the request's line; the Collector's `signal_to_metrics` connector turns it into the histogram `llm_router_quota_call_duration_milliseconds`. Collector: `otel/opentelemetry-collector-contrib` 0.166.0, `sha256:3e18fe04181de50bdd72e23ad4a4d6214b54351e63d496f1c58127cc4541ad7f` (owner-approved; the connectors used are alpha). The connectors emit per-batch deltas, so a `delta_to_cumulative` processor sits before the Prometheus exporter. Jaeger no longer receives OTLP directly; the Collector forwards traces to it.

### Task 6: End-to-end exit proof

**Files:** `tests/integration/quota.test.ts`, `scripts/redis.sh` (stop, start, pause, resume, black-hole), runbook sections.

- [ ] **Step 1:** Exit proof: `dev-client-burst` past 5 requests a minute gets 429 with `Retry-After`, and after waiting that long is admitted; `dev-client-std` untagged runs in Standard; `dev-client-std` with `priority` runs in Standard; `dev-client-a` with `priority` runs in Priority; with the site set seeded above 70% through Redis, `dev-client-flex` with `flex` is refused 503 `LOAD_SHED` and `dev-client-a` with `priority` is admitted. Other tests' tenants are untouched.
- [ ] **Step 2:** Failure modes, requests sent one at a time: Redis stopped, black-holed and paused: at most three requests wait, each no longer than the proxy timeout, then the breaker opens and the rest are admitted at normal speed with `quota_breaker_open`; Redis restored: after `openMs` one probe closes the breaker and limits apply again. A wrong password: requests admitted, `auth` logged as a defect, breaker stays closed.
- [ ] **Step 3:** Runbook: change a tenant's limits, read the metrics, Redis down, Redis failover, proxy down. Commit `test: M3 exit proof end to end`.

### Task 7: SLO, gates and release

**Files:** `tests/load/router.k6.js` (limits set high so the run measures cost, not refusals), `tests/load/burst.k6.js`, `scripts/bench.sh`, CI load step (k6 pinned and checksum-verified), `docs/results/m3-baseline.md`, READMEs, `CHANGELOG.md` (including the dismissed `minimatch` alerts, recheck when `@spinframework/build-tools` updates), gate table.

- [ ] **Step 1:** On the test machine with production settings and the proxy: router-added p95 against 25 ms with the quota path on; if missed, record it and stop for the owner. Record router headroom (the arrival rate where added p95 reaches 25 ms); `site_max_in_flight` stays an operator setting.
- [ ] **Step 2:** CI: a 10 s, 20 req/s k6 run in the `integration` job, non-blocking for a week, then blocking at added p95 under 50 ms. Fill the gate table; changelog; tag `v0.3.0`. Commit `docs: M3 baseline and v0.3.0`.

Accepted, recorded in ADR 0018: a denied request still opens a connection to the proxy (loopback, cheap; Redis sees the proxy's pooled connections only).

---

## Gate check for M3

| Gate | Status | Evidence |
|---|---|---|
| Contract | | |
| SLO | | |
| Failure mode | | |
| Observability | | |
| Tests in CI | | |
| Least privilege, no secrets | | |
| Versioned deploys | | |
