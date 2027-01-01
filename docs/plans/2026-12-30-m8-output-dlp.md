# M8: output DLP — implementation plan

Approved by the owner 2026-12-31, with the recommended option (a) for each of the owner decisions D1 to D4.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. The Global constraints below and those of the M1 to M7 plans apply to every task.

**Goal:** a credential in a model's answer does not reach the client, whether it arrives whole or split over many chunks, and no fault in the router can switch the check off. (DLP: data loss prevention.)

**Architecture:** a second, separately built Wasm component joins the gateway's Spin app and becomes its only public entrance. It passes each request on unchanged, and checks the answer on its way back. The gateway component loses its public route, so there is no other way to a provider. The detection itself is a library, `packages/output-check`.

```mermaid
flowchart LR
  R[router] -->|signed request| D
  subgraph app [gateway app]
    D[output check<br/>public route, no keys] -->|in memory, unchanged| G[gateway<br/>private route, provider keys]
  end
  G --> P[provider]
  P --> G
  G -->|answer| D
  D -->|checked answer| R
```

**Tech stack:** as M7. No new packages.

**Spec:** `docs/roadmap.md` (M8 row and the seven gates); ADRs 0003, 0014, 0016, 0020, 0026 and 0029. Task 1 records D1 to D4 in ADR 0030.

## What was checked first

A throwaway component with a crude check, on Spin 4.3.1, on a small cloud machine (not the test machine). Five runs of each kind in turn, 8 requests a second, 1 KiB, priced; client's time to first byte, median of the runs. Single runs of one kind differed by up to 10 ms, so read the differences as rough.

| Question | Finding | Used in |
|---|---|---|
| Can a component sit in front of the gateway without a network hop? | Yes. A component with `route = { private = true }` has no public route, and another in the same app reaches it [in memory](https://spinframework.dev/v4/http-trigger). Streaming and the router's signature passed through unchanged | D1 |
| Can a caller go round it? | Not in the spike: every public path reached the check, and a request with the internal host name was dropped | D1 |
| What does it cost in time? | Median 34.2 ms without a check, 37.7 ms with the component, 36.6 ms with a separate app; p95 37.2, 44.1 and 42.1 ms. So about 2 to 4 ms on the median and 5 to 7 ms at p95. The component is **not** faster than a separate app; its gain is that it cannot be bypassed and needs no key of its own | D1, Task 5 |
| What does it cost in memory? | With 201 answers open at once the gateway app peaked at 4.1 GB instead of 2.2 GB: about 10 MB more for each open request, with the 10 MB kept per request slot that the speed task set | D1 |
| How do others treat streams? | Amazon Bedrock Guardrails holds chunks until they are scanned by default; its faster mode can let bad content out first and [cannot mask](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-streaming.html) | D5 |
| Which formats can be recognised? | Those with a fixed prefix or header: see [gitleaks' rules](https://github.com/gitleaks/gitleaks/blob/master/config/gitleaks.toml) and [OpenRouter's list](https://openrouter.ai/docs/projects/docs/guides/features/guardrails/secret-formats). Passwords and AWS *secret* access keys have none | D3 |

## Decisions

| # | Decision | Rule | Owner |
|---|---|---|---|
| D1 | Where the check runs | **Recommended (a): its own component in the gateway's app, as the only entrance.** A router fault cannot avoid it, a gateway adapter fault cannot either, and the code that scans provider text holds no keys. It costs the time and memory above. (b) A separate app: the same cost, plus one more thing to deploy and one more signing key; worth it only if another team runs it. (c) A library inside the gateway: almost free, and a router fault still cannot avoid it, but a gateway fault could, and it changes ADR 0003. The library is the same in all three, so moving to (c) later is small if the cost hurts. | **owner** |
| D2 | What happens on a match | **Recommended (a): replace it with `[credential removed]` and go on.** The client keeps the rest of an answer it pays for. (b) End the stream with an error: stricter, but one example key in a long answer loses the whole answer, and the client is still charged. | **owner** |
| D3 | What is caught | **Recommended (a): the fixed list of credential formats below, and nothing else.** (b) Also payment cards and IBANs with the M5 detectors: these are often legitimate in an answer (a customer's own invoice), so they would need a rule per tenant. | **owner** |
| D4 | Who can turn it off | **Recommended (a): nobody; it is the same for every tenant.** The check does not know the tenant, and a switch sent by the router would let a router fault turn it off. Cost: a coding assistant cannot repeat a user's own key back. (b) A switch per tenant, signed by the router. | **owner** |
| D5 | Text split over chunks | Text that could still become a credential is held, and everything before it is sent at once. See "Holding text". | implementer |
| D6 | Which parts of an answer | Every string under a choice's `delta` or `message`, each with its own held text, so fields added by a provider later are covered. Every other string in an event is checked by itself. SSE comments other than `: started` and `: ping` become `: ping`; `event:` and `id:` lines are dropped. | implementer |
| D7 | When the check itself fails | Nothing unchecked is sent. `stream: false`: 500 `INTERNAL_ERROR`. A stream: an error event with that reason, and it ends. Before the answer has started, the router treats both as a gateway fault: no retry, and nothing counted against the tier. An event whose data is neither JSON nor `[DONE]` is such a failure. | implementer |
| D8 | What is recorded | Event `output_redacted` with the request id, tier, format names and counts. Never the text, its length or its position. | implementer |

### Formats (D3)

| Format | Shape |
|---|---|
| Anthropic, OpenAI | `sk-ant-api03-`, `sk-ant-admin01-`; `sk-` with the marker `T3BlbkFJ` |
| AWS access key id | `AKIA`, `ASIA`, `ABIA` or `ACCA` and 16 of `[A-Z2-7]`; not when it ends in `EXAMPLE`, as in AWS's documentation |
| GitHub, GitLab | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`; `glpat-` |
| Google, Slack, Stripe | `AIza`; `xoxb-`, `xoxp-`, `xapp-`; `sk_live_`, `rk_live_` |
| Hugging Face, npm | `hf_`; `npm_` |
| JSON Web Token | three parts, the first two starting `eyJ` |
| Private key | from a PEM or PGP `BEGIN … PRIVATE KEY` line to its `END` line |

Exact lengths follow gitleaks' rules at the commit named in the code. **Not caught, and documented as such:** passwords, secrets without a known shape, and a credential the model was asked to disguise (spaced out, reversed, encoded). This check stops accidents, not a determined user.

### Holding text (D5)

- Held: a run that starts a word and is a format's prefix, the beginning of one, or a prefix with valid characters after it. At most 256 characters; a longer run that matches nothing is sent.
- Once a format is complete, its marker is sent and the rest of the run is swallowed. A private key is swallowed to its `END` line.
- When the answer ends (a finish reason, `[DONE]` or a broken stream) while text is held: with a whole prefix and 16 or more characters after it, it is replaced, because a token limit may have cut a real key; otherwise it is sent before the ending.
- An event left with no text sends `: ping`, so the router's idle timer sees that the stream is alive. It does not count as the start of an answer.
- Usage chunks and finish reasons pass unchanged, so billing does not change.

## Global constraints

- Added p95 at 1 KiB stays within ADR 0029's 40 ms priced and 25 ms free. v0.7.0 measured 34.5 ms on the test machine, and this check may add 5 to 7. The plan made Task 3 wait for the speed task's result there; the owner changed the order on 2026-12-31, because the machine was in use. **Both results are still needed before the release** (Task 5).
- The check component gets no variables, no keys and one allowed host, `http://gateway.spin.internal`.
- Tests build credential-shaped values at run time; none is written in a file.
- No text of an answer in a log, trace or metric.

## Review focus

1. A credential split at any byte, also inside a multi-byte character next to it, or across two fields: nothing of it past the prefix leaves.
2. Ordinary text that looks like a start (`sk-learn`, `task-`, `hf_hub_download`, an answer ending in `hf_transfer`, `eyJ` in prose): arrives whole and in order.
3. `stream: false` answers with escapes (`\n` in a private key, `\u002d` for a dash): found after decoding.
4. A stream that ends while text is held: no text is lost, and none is sent after the finish reason.
5. A later edit of `spin.toml` that gives the gateway a public route: CI fails.

## Tasks

### Task 1: Formats, contracts, ADR

**Files:** `packages/output-check/src/formats.ts`, `packages/contracts/src/{codes,log}.ts`, `docs/adr/0030-output-check-in-front-of-the-gateway.md`.
**Produces:** `redactWhole(text: string): { text: string; found: Map<FormatName, number> }`.

- [x] **Step 1:** Failing tests: each format whole, at the start, middle and end of a text, twice in one text; one character short is left alone when more text follows, and replaced at the very end of the text ("Holding text"); AWS's documentation example is left alone; a private key block is replaced to its `END` line, and to the end of the text without one.
- [x] **Step 2:** Failing test for false alarms: no match in the repository's own Markdown and TypeScript.
- [x] **Step 3:** Implement; add the event `output_redacted`; write the ADR. Commit `feat(output-check): credential formats; ADR 0030`.

**As built:** the scanner that takes text in pieces (`createRedactor(): { push, end, found }` in `redact.ts`) is already here, because `redactWhole` is that scanner given one piece; Task 2 uses it instead of `createHold`. The test of every split point is therefore here too. A `BEGIN … PRIVATE KEY` line counts only when a line break or 16 key characters follow, so that a sentence that mentions such a line is not swallowed. `output_redacted` is one log line per format, with `credentialFormat` and `credentials`.

### Task 2: Checking a stream

**Files:** `packages/output-check/src/{hold,answer}.ts`.
**Consumes:** `redactWhole`; `takeEvent`, `eventData` from `@llm-router/spin-support/sse`.
**Produces:** `createHold(): { push(text: string): string; end(): string }`; `checkStream(body: ReadableStream<Uint8Array>, onEnd: (found: Map<FormatName, number>) => void): ReadableStream<Uint8Array>`; `checkComplete(json: string): { json: string; found: Map<FormatName, number> } | undefined` (undefined: not a JSON object).

- [x] **Step 1:** Failing tests of the hold: for every format and every split point the output equals `redactWhole` of the joined text; the same for the ordinary texts of Review focus 2; each rule of "Holding text", with 15 and 16 characters after a prefix at the end.
- [x] **Step 2:** Failing tests of the answer: two string fields held apart; a nested string in a tool call; a string outside the choices; usage and finish reason unchanged; comments as in D6; an event that is not JSON ends in an error event with nothing of it sent; Review focus 3 and 4.
- [x] **Step 3:** Implement. Commit `feat(output-check): check streamed and complete answers`.

**As built:** `answer.ts` holds both checks; there is no `hold.ts` (see Task 1). `checkStream` takes `{ errorEvent, onEnd }`. Three rules the plan did not have: a delta's `id`, `name`, `role` and `type` are checked by themselves and never held, because a held end would change an id; `logprobs` become `null`, because they repeat the answer in pieces too small to check; and answers are always written anew from the parsed value, so a repeated JSON name cannot hide a credential. When the gateway's stream breaks, the check sends what it holds and closes, and the router reports the failure as before.

### Task 3: The component

**Files:** `apps/gateway/output-check/` (entry point and build), `apps/gateway/spin.toml`, `scripts/test/manifest-settings.test.ts`, `apps/router/src/{started,gateway-call}.ts`.

- [x] **Step 1:** Failing tests: in the manifest only the check has a public route, and it has no variables and one allowed host. Request method, path, headers and body bytes arrive unchanged; a body over 1 MiB is 413 before the gateway is called; the gateway's error answers and headers pass through; a check that throws sends nothing unchecked (D7).
- [x] **Step 2:** Failing router test: an error event with `INTERNAL_ERROR` before the answer starts is `GATEWAY_ERROR`, one attempt, nothing on the tier's breaker.
- [x] **Step 3:** Implement; Spin smoke test through both components. Commit `feat(gateway): check every answer before it leaves`.

**As built:** the component is `apps/gateway/src/output-check/`, built by the gateway's `build.js`, and the manifest test has its own file, `scripts/test/gateway-entrance.test.ts`. Any successful answer that is not a stream must be a JSON object, `/healthz` included, or the check answers 500. A failed check is logged as `request_failed` `INTERNAL_ERROR`. Long answers full of credentials took quadratic time (over 4 s for 1 MB in Node); the scanner now works through one buffer (25 ms). The slowest text found, `sk-` repeated, takes about 2.6 s of computing per 100 KB in the component on a cloud machine, against under 0.03 s for prose.

### Task 4: Metrics and exit proof

- [x] **Step 1:** Metric: credentials removed, by format and tier. Runbook: what a sudden rise means, how to add a format, what is not caught.
- [x] **Step 2: Exit proof**, end to end, with a mock provider that sends credential-shaped text made at run time: (a) each format, streamed one character at a time and complete, from an OpenAI and a Claude provider: the client gets the marker, and the value is in no log; (b) **a router fault**: a correctly signed request sent straight to the gateway app, without the router, still gets a checked answer, and no path or host name reaches the unchecked gateway; (c) the check made to fail: an error, no unchecked text, and the tier stays in use; (d) a clean answer arrives with the same text and usage as before M8.
- [x] **Step 3:** Commit `test: output check exit proof`.

**As built:** `tests/integration/output.test.ts`, against the local stack. All formats travel in one answer per provider and mode, each on its own line, and the whole text is compared. The metric is `llm_router_credentials_removed_total{credentialFormat,tier}`.

### Task 5: SLO, gates, release

- [x] **Step 1:** Load on the test machine (needs the owner's go-ahead), v0.7.x and M8 builds in turn: priced, free, and memory with many streams open; results in `docs/results/m8-baseline.md`. If p95 is over the target, stop and bring the owner D1 (c) with the numbers.
- [x] **Step 2:** Gate table; changelog; README; the owner releases `v0.8.0`.

## Gate check for M8

| Gate | Status | Evidence |
|---|---|---|
| Contract | Met | ADR 0030. The component keeps the gateway's interface; `GATEWAY_ERROR` (502) is in the router's OpenAPI file, and contract tests check the codes |
| SLO | Met | Router-added p95 at 1 KiB with 64 detectors per tenant, eight rounds in two runs: priced 27.30 to 27.86 ms and one disturbed round at 35.27 (target 40), with an idempotency key 28.99 to 29.49 and one at 36.53, free at most 17.03 (target 25), first tier down at most 27.84 (`docs/results/m8-baseline.md`). The check costs about 3 ms and doubles the gateway app's memory. Not measured: the model check on, and a key together with a tier down |
| Failure mode | Met | End to end in CI: a credential split over chunks never reaches the client, streamed or not; a request sent straight to the gateway app still passes the check; when the check fails, nothing unchecked is sent. Under load, a killed or frozen provider behaves as in M7 |
| Observability | Met | `output_redacted` with format and count, `llm_router_credentials_removed_total`, checked end to end. The component has its own span, `execute_wasm_component output-check`, seen in Jaeger by hand; no test checks it |
| Tests in CI | Met | All seven CI jobs green on #101: 1,070 unit tests, 44 Spin smoke tests, 40 SQL tests, 70 Redis tests and 89 end-to-end tests, including the exit proof. After #100 merged, main was red once: a test setting let the signing keys expire just before a burst (fixed in #101) |
| Least privilege, no secrets | Met | The component has no variables and no keys, and one allowed host, `http://gateway.spin.internal`; the gateway has no public route, and a unit test fails if it gets one. No new dependency; gitleaks clean. Secret store still in M9 |
| Versioned deploys | Met | Changelog, runbook, READMEs and ADRs are up to date; the owner released `v0.8.0` on 2026-12-31 (`f4be695`) |

## Not in this milestone

Personal data and payment cards in answers; rules per tenant; a model that judges answers; checking what the client sends (M5); stored answers.
