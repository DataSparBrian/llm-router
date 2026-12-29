# M7: provider gateway — implementation plan

Revision 2, 2026-12-29, after an independent review of the six owner decisions. Approved by the owner 2026-12-29, with the recommended option (a) for each of the owner decisions D2 to D6, and D11. Task 0 is merged for v0.6.1.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. The Global constraints below and those of the M1 to M6 plans apply to every task.

**Goal:** a provider that fails before it has started to answer costs the client a short delay, not an error; one that fails later gives a clear error. Tiers can use a provider that does not speak the OpenAI protocol, and a client can repeat a request without starting a second paid answer.

**Architecture:** the gateway stays a single-attempt translator: one adapter per provider protocol, with the existing chat schema as the common format. The router owns every retry, because it alone knows the allowed tiers, the breakers, the capacity slot and the reservation. It holds the client's response until the answer has started, so until then it can still try again.

```mermaid
flowchart LR
  B[budget] --> A[attempt:<br/>gateway, tier A]
  A -->|answer has started| C[relay to client]
  A -->|failed before that| R{retry rules D3}
  R -->|once| A
  R -->|once, tier no costlier,<br/>healthy, with room| M[attempt:<br/>gateway, tier B]
  M --> C
  R -->|nothing left| E[502 UPSTREAM_ERROR]
  C -->|fails later| X[error event,<br/>stream ends]
```

**Tech stack:** as M6. No new packages; the adapters call providers with `fetch`.

**Spec:** `docs/roadmap.md` (M7 row and the seven gates); ADRs 0006, 0008, 0009, 0010, 0013, 0016, 0019, 0022 to 0025. Task 1 records the decisions in ADRs 0026 (retries and who pays), 0027 (common schema and adapters) and 0028 (idempotency keys).

## What was checked first

| Question | Finding | Used in |
|---|---|---|
| Does v0.6.0 serve slow `stream: false` answers? | **No; a regression from M6.** Since #62 the gateway allows 10 s for the headers of a `stream: false` answer; before, it allowed 120 s for the whole answer. A provider that sends headers only once the answer is ready therefore fails after 10 s, and three such failures take a healthy tier out. Reproduced at 1/100 of the default times with an answer ready after "30 s": 200 before #62, 502 `timeout` in v0.6.0 | Task 0 |
| Can an abandoned provider call be cancelled? | Only by ending the app instance. In a throwaway app on Spin 4.3.1 and ComponentizeJS 0.25.0, `AbortController` rejected the `fetch` on time (it had no effect in the M1 spike), but the provider's connection stayed open for the 1.5 s the instance still ran, then closed with it. `reader.cancel()` behaved the same | D1 |
| Does a retry work in one instance? | Yes: a second `fetch` worked after a refused connection, a dropped connection, a 500 and a timeout | D3 |
| Do providers accept idempotency keys for inference? | None found: the [OpenAI API overview](https://developers.openai.com/api/reference/overview.md) and the [Claude API errors page](https://platform.claude.com/docs/en/api/errors) do not mention them. Neither says whether a failed call is billed | D4, D5 |
| What does the `Idempotency-Key` draft ask for? | [Draft 09](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html) (not an RFC): 409 while the first request runs, 422 for the same key with another body | D5 |
| What does the Claude Messages API require? | `max_tokens`; the system prompt in its own field; version `2026-10-21` answers 400 to `temperature` and `top_p` [on every model](https://platform.claude.com/docs/en/api/versioning); errors can arrive [inside a 200 stream](https://platform.claude.com/docs/en/build-with-claude/streaming); 529 means overloaded | D2, D6, D7 |

## Decisions

| # | Decision | Rule | Owner |
|---|---|---|---|
| D1 | One place retries | The router. The gateway makes one provider call per request and reports how it failed. If both retried, attempts would multiply, and the gateway cannot see probes, budgets or other tiers. A new gateway request is also a new instance, so the abandoned provider connection closes when the first one ends. Cost: one more gateway hop, only after a failure. | implementer |
| D2 | The hosted provider | **Recommended (a): the Claude Messages API.** Its request, stream events, usage and errors all differ from OpenAI's, and one static key is enough. It is also the hardest fit: it refuses sampling fields and can think for a long time before it writes. (b) Gemini API, the lower-risk choice if no tier will serve Claude: Google now labels `generateContent` [legacy](https://ai.google.dev/gemini-api/docs/generate-content/text-generation) in favour of a newer API, so the target is moving. (c) OpenAI: its chat protocol is the one we already speak, and its newer Responses API would add no provider we cannot reach today. | **owner** |
| D3 | What is retried | See the table below. **Recommended (a): as written, including a move to another tier after a timeout, which in practice means streamed requests only: a `stream: false` timeout comes after 120 s, outside the retry window.** (b) Never retry after a timeout: no risk that two providers bill for one answer, but a provider that hangs costs every client an error until the breaker opens. | **owner** |
| D4 | Who pays for failed attempts | **Recommended (a): a failure that comes quickly is free to the tenant; one that comes after the provider has had time to work is not.** See "Who pays". This changes M4 D6, under which a provider's 500 charges the tenant the request's full worst-case cost. (b) Free whenever no answer started: simpler, but a tenant could keep asking for `stream: false` answers too long to finish in 120 s, leave the operator with the bill and take the tier out for everyone. (c) Keep M4 D6 and also charge the worst case for each failed attempt that may have been billed: the operator never loses, but one outage can charge a tenant three times for no answer. | **owner** |
| D5 | Idempotency keys | **Recommended (a): at most one started answer per key and region, best effort, and no answer is stored.** It stops duplicates and retry storms; it is not a billing guarantee. See "Idempotency keys". (b) Also store the answer for replay: friendlier after a lost connection, but the router would keep model output at rest, which needs encryption, residency rules and output checks we do not have (M8, M9). | **owner** |
| D6 | Request fields a provider refuses | **Recommended (a): drop them and say so**, in a response header `x-llm-router-dropped: temperature,top_p` and in the log. The router chose the tier, so a client cannot know which fields are safe. A tenant that depends on a field, such as `temperature: 0`, can set `unsupported_fields: refuse` (default `drop`) and gets 400 `UNSUPPORTED_REQUEST` before the call, at no cost. (b) Refuse for everyone: strict, but the same request would pass or fail depending on routing. | **owner** |
| D7 | Common schema | `ChatRequest` and OpenAI-shaped answers and chunks stay the only format between client, router and gateway. A tier names its adapter: `adapter: openai` (default; bytes relayed as today) or `anthropic`. | implementer |
| D8 | When an answer has started | `stream: true`: the first chunk whose `delta` has a non-empty string other than `role`, or that has a `finish_reason`, or `[DONE]`, or the comment `: started`, which an adapter sends when the provider has begun work it does not show, such as thinking. Until then the router holds the chunks (at most 64 KiB, then it counts as started) and sends the client nothing, not even headers. `stream: false`: when the provider's 200 headers arrive, because the tokens are then paid for. | implementer |
| D9 | Time limits | A new attempt may start only within 15 s of the request's arrival (`retry_window_ms`). First content within 60 s of the gateway's headers (`gateway_first_content_timeout_ms`), else 502. A stream ends with an error event 600 s after the request arrived (`stream_total_timeout_ms`, refused above `stream_hold_ms`), counted from arrival and not per attempt, so it cannot outlive its slot after a retry; provider pings no longer extend it for ever. | implementer |
| D10 | Tier origins | One Spin variable per tier stays: outbound hosts must be listed in the manifest. `gen:config` now fails when a tier's origin or key variable is not declared in `apps/gateway/spin.toml`, instead of the first request failing. | implementer |
| D11 | One real provider run | **Recommended: yes, once, before the Claude adapter merges**, by hand on the test machine: about 30 short requests and one that thinks for a long time, under 0.05 USD at the smallest model's list price. The key belongs to a workspace with a spend limit, lives only in untracked `config/local*.yaml`, and is revoked afterwards. CI uses only the mock. Without it, the adapter is proven only against our own reading of the documentation. | **owner** |

### Retry rules (D3)

At most three provider calls per request: tier A, tier A again, tier B. Tier B is never retried.

| Failure before the answer started | Class | Same tier again | Another tier | Counts on the breaker |
|---|---|---|---|---|
| Connection refused or dropped; stream ended or sent an error before content | `connect`, `server` | once, after 100 to 400 ms at random | yes | yes |
| Provider 5xx, including 529 | `server` | once, same wait | yes | yes |
| Provider 429 | `rate` | no | yes | yes |
| No headers in time | `timeout` | no | yes, if within the 15 s window (so `stream: true` only) | yes |
| Headers, but no first content in 60 s | `timeout` | no | no (outside the window) | yes |
| Provider 401, 402, 403, 404: our key, account or model name | `account` (new) | no | yes | **yes (new)** |
| Any other provider 4xx | `client` | no | no | no |
| Gateway refused the connection | – | once, same wait | no | gateway breaker |
| Gateway sent no headers in time, or answered another error | – | no | no | as today |

- **Another tier** means the best-ranked tier that `decide` kept, is healthy (a half-open one takes the request as its probe), has room for the lane, and whose worst-case cost for this request is no higher than the failed tier's. The existing reservation therefore covers it: no second ledger call and never a costlier tier, also for a tenant whose `prefer` list names one.
- **Room** on that tier is judged by the request's own lane limit, as when `decide` replaces a down tier. ADR 0023's Flex limit is for moves because a tier is full, which stay opt-in.
- A request that is a tier's probe is not retried on that tier.
- Each tier's breaker counts at most one outcome per request: its last. Success is counted when the answer has started, not when headers arrive (this supersedes part of ADR 0023, decision 2). A probe's claim still lasts the headers timeout; a slower first answer may let in a second probe, which is harmless.
- A move leaves the session's pin as it is. The breaker breaks it if the tier stays down (ADR 0024).
- `account` is new because today a revoked provider key fails every request on its tier without ever opening the breaker.

### Who pays (D4)

| How the request ended | The tenant is charged |
|---|---|
| Usage arrived | the actual cost, at the serving tier's price |
| The answer started, but no usage arrived | the worst case for the serving tier, never more than the reservation |
| No answer; the last attempt ended in an error status, a refused or dropped connection, or no stream headers within 10 s | 0 |
| No answer; the last attempt ended at the `stream: false` total timeout (120 s) or the first-content limit (60 s) | the reserved amount, once |
| The router died, or its settle failed | the reserved amount, by the ledger's expiry sweep (ADR 0019), also when no answer started |

The operator absorbs what a provider may bill for the failed attempts that are free. `unbilledMicro` logs their worst case for every attempt the provider may have worked on: a timeout, or a connection dropped after the request was sent.

### Idempotency keys (D5)

A client may send `Idempotency-Key`: 1 to 64 characters of `[A-Za-z0-9._-]`; anything else is 400. Requests without the header are unaffected and make no extra call. The regional quota store holds `idem:` + base64url(SHA-256(tenant + `\n` + key)) with the body's SHA-256, a state and the slot id of the request that owns it; never the key or any text.

| Situation | Answer |
|---|---|
| New key | Claimed before admission, as in progress for the longest time an answer can take to start: 90 s for a stream, 150 s for `stream: false` |
| Same key, first request still running | 409 `IDEMPOTENCY_IN_PROGRESS`, `Retry-After: 5` |
| Same key, an answer had started (also one that broke later) | 409 `IDEMPOTENCY_ANSWERED`: use a new key to pay for a new answer. Kept 24 h |
| Same key, the claim ran out without a result (the router died, or could not free it) | 409 `IDEMPOTENCY_UNKNOWN`, kept 24 h: an answer may have been paid for |
| Same key, another body | 422 `IDEMPOTENCY_KEY_REUSED` |
| First request was refused or failed before an answer started | The key is free again |
| Quota store unavailable | 503 `IDEMPOTENCY_UNAVAILABLE`: the client asked for a guarantee we cannot give |

The router records "answered" before it sends the client the first byte. If that write fails, the answer is still sent, and the claim ends as `IDEMPOTENCY_UNKNOWN`.

Limits to document: a key protects within one region, and a Redis failover can lose it. After a lost connection the first answer runs on and is paid for; the repeat gets 409, and a new key pays again. The draft expects the first result to be returned instead, which would need stored answers.

### Claude adapter mapping (D2, D6)

| Common schema | Claude Messages API |
|---|---|
| Tier's `model`; `base_path` + `/messages` | `model`; headers `x-api-key` and `anthropic-version: 2026-10-21` |
| `system` messages, wherever they appear | joined with a newline into `system`, as Anthropic's own compatibility layer does |
| `max_completion_tokens`, else `max_tokens` (the router always sets one) | `max_tokens` |
| `stop` | `stop_sequences` |
| `temperature`, `top_p` | dropped and reported (D6) |
| `user` | dropped and reported: the provider asks for an opaque id, and clients may send an email address |
| No user message, or an assistant message last | refused before the call: 400 `UNSUPPORTED_REQUEST` |
| Tier's optional `effort` | `output_config.effort` |
| `finish_reason` `stop` / `length` / `content_filter` | `end_turn`, `stop_sequence` / `max_tokens`, `model_context_window_exceeded` / `refusal`; an unknown value is `stop`, logged |
| `prompt_tokens`; `completion_tokens` | `input_tokens` plus both cache counts; `output_tokens` (cumulative in `message_delta`: the last value counts) |

The first `content_block_start` of any type sends `: started` (D8), and each `ping` a `: ping` comment, so neither the first-content limit nor an idle timeout ends an answer that is still thinking. Unknown events are skipped. An `error` event, or an end without `message_stop`, is a failure. Thinking text is never relayed. Thinking tokens are part of `output_tokens`, and we expect them to use up `max_tokens` too (to be confirmed in Task 3, Step 3). On a model that always thinks, the default cap of 1,024 could then end in an empty answer with `length`; the README says so, and `effort: low` is the example setting.

## Global constraints

- Nothing is retried once the answer has started.
- The normal path gains no network call. Targets stay 35 ms (priced) and 25 ms (free) added p95 at 1 KiB; M6 left as little as 0.35 ms on the priced path.
- One outbound call at a time per router request (ADR 0022). The slot is held on exactly the tier being called and released once; the reservation is settled once.
- A tier removed by class, floor or health is never called, on any attempt.
- Provider error text never reaches a client or a log. Provider keys go only over https, or http to loopback.
- No real provider key in CI, config, fixtures or results. Examples use placeholder model names.

## Review focus

1. A client receives two answers joined together, or two sets of headers. Expected: impossible once the first content is sent. (Task 4)
2. A `stream: false` answer that takes a minute. Expected: served, tier stays healthy, not sent twice. (Tasks 0 and 4)
3. Every tier is failing. Expected: at most three provider calls per request, then breakers stop them. (Task 4)
4. A provider sends headers and pings but never starts. Expected: 502 after the first-content limit, counted on the breaker, charged as "Who pays" says. A model that thinks for two minutes is served. (Tasks 3 and 4)
5. Two requests with the same key arrive together, or the first one's instance dies. Expected: one claim wins; the dead one's key answers `IDEMPOTENCY_UNKNOWN` and buys nothing. (Task 5)

## Tasks

### Task 0: Restore slow `stream: false` answers

Done: PR #79, for v0.6.1. Files: `apps/gateway/src/forward.ts`, `apps/gateway/test/forward.test.ts`, `CHANGELOG.md`.

- [x] **Step 1:** Failing test: with `headersMs` 100 and `totalMs` 1200, a `stream: false` answer whose headers arrive after 300 ms is 200 with the provider's body; one with no headers by 1200 ms is 502, class `timeout`. A `stream: true` request with no headers by 100 ms is still 502.
- [x] **Step 2:** `forwardComplete` waits up to `totalMs` for headers and body together. Commit `fix(gateway): wait for slow stream:false answers`.

### Task 1: Contracts, ADRs, config, mock

Files: ADRs 0026 to 0028 and the status lines of 0008, 0019, 0023; `packages/contracts/src/{codes,config,decide,log}.ts`; `packages/contracts/openapi/{router,gateway}.yaml`; `config/example.yaml`; `scripts/gen-config.ts`, `scripts/gen-keys.ts`; `packages/mock-provider/src/server.ts`.

- [x] **Step 1:** Failing tests. Config: `adapter` is `openai` or `anthropic`, default `openai`; `effort` only with `anthropic`; tenant `unsupported_fields` is `drop` (default) or `refuse`; an undeclared origin or key variable fails `gen:config` and names the variable (D10). Codes: `UNSUPPORTED_REQUEST` 400 (gateway, passed through), the five idempotency reasons, and the success reason `MOVED_AFTER_FAILURE`; class `account`; headers `x-llm-router-dropped` and `idempotency-key`. Log: event `attempt_failed`; fields `attempt`, `attempts`, `unbilledMicro`, `droppedFields` (names from a fixed list only). ACL: the router user gains `~idem:*` and only the commands Task 5 needs.
- [x] **Step 2:** Mock tests: faults `drop-before-headers` and `drop-before-content` (200, a role-only chunk, then a closed connection); `POST /v1/messages` answering in the Claude format, complete and streamed, with `ping` events and an optional long thinking block, 400 when `temperature` or `top_p` is sent or `max_tokens` is missing, and an `overloaded-event` fault (an error event inside a 200 stream).
- [x] **Step 3:** Implement; write the ADRs. Commit `feat(contracts): provider gateway contracts; ADRs 0026 to 0028`.

### Task 2: Adapters in the gateway

Files: create `apps/gateway/src/adapters/{types,openai,index}.ts`; modify `apps/gateway/src/forward.ts`, `apps/router/src/serve.ts`. Produces:

```ts
type AdapterRequest = { path: string; headers: Record<string, string>; body: string; dropped: DroppedField[] };
type Adapter = {
  request(body: ChatRequest, tier: GatewayTier, key?: string): AdapterRequest | "UNSUPPORTED_REQUEST";
  complete(text: string): string | undefined; // the common format; undefined: not a valid answer
  // undefined: relay the provider's events unchanged. Otherwise called once per event.
  events?: () => (event: string) => { events: string[]; ended?: "done" | "error" };
};
```

- [x] **Step 1:** Failing tests: 401, 402, 403 and 404 give class `account`, 400 and 422 `client`, 429 `rate`, 500 and 529 `server`; the router treats `UNSUPPORTED_REQUEST` as never sent to a provider (cost 0, no retry, no breaker count) and passes `x-llm-router-dropped` to the client, for the serving attempt only. For a tenant that refuses unsupported fields the router tells the gateway so in an internal header; if that refusal meets a move, the client gets the original 502. The existing gateway tests pass unchanged for `openai`, byte for byte.
- [x] **Step 2:** Move the URL, headers and body of `forward.ts` into the `openai` adapter; `forward` keeps deadlines, failure classes and logging. Commit `refactor(gateway): one adapter per provider protocol`.

### Task 3: Claude adapter

Files: create `apps/gateway/src/adapters/anthropic.ts` and its test; `tests/spin-smoke/gateway.test.ts`.

- [x] **Step 1:** Failing tests, one per row of the mapping table; a stream split at every byte gives the same chunks as one unsplit; the first block start of any type gives one `: started`, a `ping` gives `: ping`, and thinking text and unknown events produce nothing; an error event gives our error event without the provider's text; an end without `message_stop` is an error; usage from `message_start` and the last `message_delta` becomes one usage chunk before `[DONE]`; the key is refused over plain http to another host.
- [x] **Step 2:** Implement; Spin smoke test through the mock's `/v1/messages`, complete and streamed.
- [x] **Step 3:** The real provider run, if D11 is approved, before this task merges: complete, streamed, each stop reason we can cause (not a refusal), a wrong key, usage against the provider's own count, whether thinking uses up `max_tokens`, and one long-thinking stream with the time to its first block, its pings and its first text. Record results without text or account details; keep the event shapes, with invented text, as test fixtures. Commit `feat(gateway): Claude Messages adapter`.

**As built:** the real run was made on a laptop, not the test machine (owner, 2026-12-29). It raised the idle limits to 45 s in the gateway and 50 s in the router, because a thinking model pings only every 30 s. Results: `docs/results/m7-claude-check.md`.

### Task 4: Retries in the router

Files: create `apps/router/src/attempts.ts` (the rules: a pure function) and `apps/router/src/started.ts` (holding a stream until it has started); modify `serve.ts`, `handler.ts`, `health.ts`, `packages/spin-support/src/sse.ts`, `apps/router/spin.toml`. Produces:

```ts
type FailedAttempt = { tier: string; kind: UpstreamClass | "gateway_refused" | "gateway_other"; probe: boolean };
// The next step after the failures so far; the caller supplies the tiers that may still be tried.
function nextAttempt(failed: readonly FailedAttempt[], elapsedMs: number, windowMs: number, others: readonly string[]):
  { step: "same" } | { step: "move"; tier: string } | { step: "stop" };
```

- [x] **Step 1:** Failing tests of `nextAttempt`, one per row of the retry table, plus: a probe is never `same`; nothing at or after `windowMs`; `stop` after three calls.
- [x] **Step 2:** Failing tests of the hold (D8): a role-only chunk is held; first content releases everything in order, byte for byte; over 64 KiB releases; an end, error or timeout before content gives no client bytes.
- [x] **Step 3:** Failing handler tests: retry and move each answer 200 with only the serving tier's text, and a move names the new tier and `MOVED_AFTER_FAILURE`; a full, open or costlier tier is not used, and then the client gets the original 502; the slot ends on no tier; one reserve and one settle, one test per row of "Who pays"; tokens refunded only when the charge is 0 and no attempt timed out; a two-minute thinking block is served; after first content, one provider call and an error event; `stream: false` with a body cut short after headers is not retried; the 600 s limit, counted from arrival, ends a stream that only pings.
- [x] **Step 4:** Implement. Each attempt is signed anew (ADR 0016). Commit `feat(router): retry before the answer starts`.

**As built:** the gateway call itself moved from `serve.ts` to `apps/router/src/gateway-call.ts`. Two points the tables leave open: a stream that sends headers and then nothing at all is ended by the gateway's 45 s idle limit, which the router sees as an error before content, so it is free to the tenant and only a stream that keeps pinging reaches the 60 s limit; and `unbilledMicro` also counts a provider connection that was refused, because the gateway's `connect` class does not tell that from one lost after sending, so it is an upper bound.

### Task 5: Idempotency keys

Files: create `packages/quota/src/idempotency.ts` and its Redis test; modify `apps/router/src/handler.ts`.

- [x] **Step 1:** Failing Redis tests: of 50 simultaneous claims one wins; each row of the table; only the owner's slot id can finish or free a claim; an abandoned claim turns into `IDEMPOTENCY_UNKNOWN`. Router tests: `answered` is written before the first byte; no header, no extra store call; the key and its hash never appear in a log.
- [x] **Step 2:** Implement `claim`, `answered` and `free`, one script each. Commit `feat(router): idempotency keys`.

As built: the claim's owner is a random id of its own, because the claim comes before admission makes the slot id. A claim call that timed out is freed at once, since the store may have made it. An unexpected router error leaves the claim to run out as unknown. A `stream: false` answer that breaks off after the provider's headers counts as answered, as it is paid for.

### Task 6: Metrics and exit proof

Files: `deploy/local/` metrics config, `tests/integration/provider.test.ts`, `docs/runbooks/local.md`.

- [x] **Step 1:** Metrics: attempts by tier, class and result; requests saved by a retry and by a move; unbilled worst-case amount; idempotency outcomes.
- [x] **Step 2: Exit proof**, end to end, with a separate mock process per provider so that one can really be killed: (a) killed before content: 200 from the other tier, one whole answer, one settle; (b) killed after content: the text so far, one error event, no `[DONE]`, one provider call; (c) every provider killed: 502, nothing charged, breakers open; (d) the same with the Claude-format provider; (e) `restricted` text is never sent to a tier its class forbids during any of these; (f) a repeated key makes no second provider call.
- [x] **Step 3:** Runbook: a tier that keeps being retried, a revoked provider key, reading `unbilledMicro`. Commit `test: provider gateway exit proof`.

As built: the router's `upstream_started` line carries `attempt`, so its calls are counted apart from the gateway's own line. Idempotency outcomes need no new series: they are `llm_router_log_events_total` by `reason`. The proof has its own router and gateway (ports 3015 and 3016), and starts and kills the four providers (8091 to 8094) itself.

### Task 7: SLO, real provider, gates, release

- [x] **Step 1:** Load on the test machine (needs the owner's go-ahead), M6 and M7 builds alternated: priced, free, tier down, and with an idempotency key; results in `docs/results/m7-baseline.md`. Also report the client's wait when a tier is killed under load.
- [x] **Step 2:** Gate table; changelog (changed: who pays for failures, headers now arrive with the first content); READMEs; the owner releases `v0.7.0`.

## Gate check for M7

| Gate | Status | Evidence |
|---|---|---|
| Contract | Met | `UNSUPPORTED_REQUEST` (400), the idempotency answers (409, 422, 503), and the `Idempotency-Key` and `x-llm-router-dropped` headers in the OpenAPI files; contract tests check the codes; ADRs 0026 to 0028 |
| SLO | Met, at a raised target | The owner raised the priced target from 35 to 40 ms (ADR 0029); at 35 ms, requests with an idempotency key would miss it. Router-added p95 at 1 KiB with 64 detectors per tenant, four runs: at most 34.65 ms priced, 21.16 ms free, 35.04 ms with the first tier down and 36.67 ms with an idempotency key (`docs/results/m7-baseline.md`). Not measured: the model check on, and a key together with a tier down |
| Failure mode | Met | End to end in CI with a real process per provider: killed before the first content, another tier answers and one answer is charged; killed after it, the text so far and one error event; all killed, 502 and nothing charged; the same with the Claude format. Under load, a killed provider failed no request before its answer started. A frozen one makes clients wait about 10 s until its breaker opens |
| Observability | Met | `llm_router_attempts_total`, `llm_router_saved_requests_total` and `llm_router_unbilled_micro_total`, checked end to end; idempotency outcomes in `llm_router_log_events_total` by reason |
| Tests in CI | Met | All seven CI jobs green on #88: 982 unit tests, 40 Spin smoke tests, 40 SQL tests, 70 Redis tests and 76 end-to-end tests, including the exit proof |
| Least privilege, no secrets | Met | The router's Redis user gained only the `~idem:*` keys, with its ACL test; an idempotency record never holds the request or the answer; no new outbound host in the app manifests and no new dependency; the key for the real-provider test was read from standard input and is in no file; gitleaks clean. Secret store still in M9 |
| Versioned deploys | Met | Changelog, runbook, READMEs and ADRs are up to date; the owner released `v0.7.0` on 2026-12-29 (`85a47f1`) |

## Not in this milestone

Tool calls, images and other request fields; prompt caching settings; provider `Retry-After`; retries across regions (M9); output checks (M8); telling the provider to stop when a client disconnects, which waits for the runtime to report it.

## Changes

- Revision 1: first draft.
- Revision 2: Task 0 done. After the review: a tenant pays the reserved amount when an answer times out late (D4); a thinking model counts as started (D8); the stream limit runs from arrival (D9); an abandoned idempotency key stays closed for 24 h (D5); a tenant can refuse unsupported fields (D6); the real provider run moves into Task 3 (D11).
- Revision 3: the priced target is 40 ms instead of 35 (ADR 0029).
