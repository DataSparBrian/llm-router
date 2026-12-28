# M5: classifier — implementation plan

Revision 4, 2026-12-17, approved by the owner on 2026-12-17. All owner decisions (D2, D4, D5, D6, D7, D10's end-of-answer wait, D11) are settled. Revision 3 recorded the Task 1 spike (`docs/results/m5-spike.md`) and rewrote Tasks 2 to 7 for the chosen layout. Revision 4 incorporates an independent review of revision 3; see "Changes" at the end.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. Every task's requirements include the Global constraints below and the M1 to M4 plans' global constraints, which still apply.

**Goal:** Every request gets a data class, a safety verdict and a complexity band before a tier is chosen. Text that a tenant's detectors recognise as restricted never reaches a tier its class forbids, and any failure to classify is treated as the most restricted class.

**Architecture:** The router's `judge` stage runs each tenant's detectors (deterministic rules, compiled into the router at build time) over the request's text. It starts from the tenant's baseline class, adds every class that matched, and records safety findings and a complexity band; `decide` allows only the tiers all the classes allow. A rule-based safety finding can refuse the request for tenants whose action is `block`. Optionally, for a configured share of requests, the router also sends the text to a classifier service in the same region at the same time as the provider call. That service asks a self-hosted model and returns flags, which are logged and never change routing.

```mermaid
flowchart LR
  subgraph Router
    J[judge: detectors over text] --> D[decide: baseline plus matches, allowed tiers]
    D --> B[budget]
    J -- over 64 KiB, past deadline, error --> F[fallback_data_class]
    F --> D
  end
  B --> G[Gateway and provider]
  B -. sampled share, after the answer, signed .-> C[Classifier service, same region]
  C --> M[Model server, self-hosted]
  C -. flags, checked against config, logged .-> L[Logs and metrics]
```

**Tech stack:** as M4. No new npm packages: `re2js` was evaluated and rejected (Task 1). The optional model runs on a model server that the operator deploys; neither its image nor its weights are part of this repository.

**Spec:** `docs/roadmap.md` (M5 row and the seven gates), ADRs 0003, 0007, 0013, 0014, 0016, the decisions below and `docs/results/m5-spike.md`. ADR 0020 (Task 2) records D1 to D5; ADR 0021 records D6 and D7.

## What "never" means here

A detector either matches or it does not, so "text a detector matches never reaches a forbidden tier" can be proved, and is (Task 6). "No restricted text ever reaches a forbidden tier" cannot: data that no detector describes, or that is encoded or paraphrased, is not recognised. On the spike's synthetic private-data set, rules alone missed 69%; a model would have caught about half of those, but only as a flag after routing (D3). Documents and release notes state the first claim, never the second, and the README gives these measured rates.

## Decisions

| # | Decision | Plan | Status |
|---|---|---|---|
| D1 | How classes combine | A request has a set of classes, because text can match detectors of several. The router starts from the tenant's baseline class (D2) and adds each matched class. Allowed tiers = the baseline class's tiers, in its order, keeping only those every added class also allows. On any failure: the fallback class's tiers. The set is never empty, and neither is the result, since ADR 0013 makes the fallback's tiers a subset of every class's; config validation now also refuses a fallback class with no tiers. `NO_ALLOWED_TIER` stays in `decide` as a defence. | Implementer (technical) |
| D2 | Text no detector matches | Per tenant `baseline_data_class`: the class the tenant declares for traffic its detectors do not flag. Not set: `fallback_data_class`. A match can only remove tiers. Config refuses a baseline other than the fallback for a tenant with no data-class detectors. | Owner: approved 2026-12-17 (option 1) |
| D3 | What a model may change | Nothing on the request path. The model's findings arrive after routing, so they cannot change a request's tier or refuse it: they are flags for review (`flagSource: model`). Only detectors keep text away from forbidden tiers; the README says so. Its confidence is not a probability: each check's threshold comes from labelled data and is set in the operator's config; the example ships placeholders. | Implementer (technical) |
| D4 | Safety method and action | Method: tenant detectors with a safety category run before routing and are the only thing that can block. The optional model (D7) checks the same text beside the provider call and never refuses a request. Categories are declared in `router.safety_categories`; detectors and model checks may name only those. Action per tenant (`router.tenants.<tenant>.safety_action`): `off` (safety detectors are not run, nothing is logged), `flag` (serve, log the categories in `safetyCategories`) or `block` (403 `SAFETY_BLOCKED`). Default `flag`. Undetermined (text over `max_scan_bytes`, scan past its deadline, or an error): a `flag` tenant is served and logged, so it can be evaded with oversized text (stated in the README); a `block` tenant is refused, 413 `TEXT_TOO_LARGE_TO_SCREEN` when the text is over the limit, otherwise 503 `SCREENING_UNAVAILABLE` with `Retry-After: 2`. Config refuses `block` for a tenant with no safety detectors. No new reply headers. Task 1 measured rules finding about 5% and models about 50% of harmful messages on public sets. | Owner: approved 2026-12-17 (option 1) |
| D5 | Complexity near the threshold | Score = sum of points: text of 2 KiB or more, 1; of 8 KiB or more, 1 more; six messages or more, 1; a fenced code block, 1. 0 is `low`, 2 or more is `high`, 1 is near the threshold. Near counts as `high` and is logged as near. Undetermined is `high`. Fixed in code, not config. M5 only records the band; M6 uses it to choose among allowed and affordable tiers, and checks the score against real outcomes. | Owner: approved 2026-12-17 (option 1) |
| D6 | Where detectors run, and latency targets | Layout: detectors run as a library inside the router's `judge` stage. Measured in Task 1 (3 x 60 s at 50 requests a second, 64 detectors, one string, mean of three p95s): 3.6 / 10.4 / 88.4 ms at 1 / 16 / 256 KiB, against 11.5 / 18.7 / 97.7 ms for the same work in a separate service. A detector change means a router rebuild and redeploy (ADR 0014). Targets: router-added p95 stays 25 ms free and 35 ms priced, measured with a 1 KiB prompt; the router README states the added scan time per KiB (0.33 to 0.45 ms in Task 1) and Task 7 measures it at 1, 16 and 64 KiB. `max_scan_bytes` = 65,536, counting all scanned strings together (UTF-8, before folding). | Owner: approved 2026-12-17 (layout A, targets option 1) |
| D7 | Adopting a model | One model adapter in the classifier service, behind a vendor-neutral contract (D11), off by default. The router decides sampling: `router.classifier.sample_rate` (0 to 1), drawn with `crypto.getRandomValues`; requests not sampled make no call, so their text never leaves the router except to the gateway. Each model check maps to one flag (`flags_class` or `flags_category`). The tested reference is the 8B candidate in `docs/results/m5-spike.md`: best accuracy on both checks, not moved by injected text, about 20 checks a second on the test machine. A second model can be added later as config plus one adapter. | Owner: approved 2026-12-17 (option 1) |
| D8 | Detectors | Config section `router.tenants.<tenant>.detectors`, build time (ADR 0014). A detector has a name, one kind and one effect (`data_class: <class>` or `safety: <category>`). Kinds: `keywords` (phrases of 1 to 8 words, matched whole-word by a word index that files each phrase under its first word; a word is a run of letters and digits, so `-` and `_` separate words), `pattern` (a built-in regular expression, rule below), `builtin` (payment card with Luhn check, IBAN with checksum, private-key header, email address). Pattern rule: at most 256 characters and 8 per tenant; flag `u` always, `i` optional; quantifiers only `?` and `{m,n}` with n at most 64, never on a group that itself contains a quantifier; no `*`, `+`, `{n,}`, backreferences, lookaround, `^`, `$` or `\p{}`. Checked by a hand-written scanner in `packages/contracts/src/detectors.ts`; `gen-config` also runs each pattern on fixed 64 KiB adversarial strings and refuses any that takes over 2 ms. Limits per tenant: 64 detectors, 256 phrases per detector, 32 phrases per first word. Detectors are compiled when the router is built (Task 1: compiling per request added about 39 ms). `gen-config` refuses an unknown class, category or tenant and a duplicate name. ADR 0021 notes that keyword lists are visible to anyone who can read the Wasm file. | Implementer (technical) |
| D9 | What is scanned | Every client-supplied string that is forwarded: all message contents (all roles) joined by a newline and scanned once, so a phrase split across messages is seen; then `user`; then each `stop` string. Not `model`, which the gateway overwrites (pinned by a test). Folding, for all detectors: full-width ASCII to ASCII; invisible and direction characters removed (U+00AD, U+034F, U+200B to U+200F, U+202A to U+202E, U+2060 to U+2064, U+2066 to U+2069, U+FEFF). Keywords also ignore case; patterns see the original case unless they use `i`. The router's runtime has no `String.prototype.normalize` (Task 1), so other compatibility forms are not folded. Not covered, and stated in the README: encoded text (base64 and similar), look-alike letters, other compatibility characters, paraphrase, languages without word boundaries for `keywords`. | Implementer (technical) |
| D10 | Fail closed, bounded | Detectors do no I/O, so there is no breaker on the request path. Text over `max_scan_bytes` is not scanned: fallback class, safety undetermined, logged `oversize`. `scan_deadline_ms` (default 50) is checked every 1,024 words in the keyword pass and before each pattern and builtin on each string; past it: fallback class, safety undetermined, logged `incomplete`. Any exception in `judge`: the same, logged `error`. Model path (amended 2026-12-24, ADR 0022): the classifier call runs after the provider's answer and the settle, before the stream closes, never beside another outbound call; it is bounded by the Spin variable `classifier_timeout_ms` (default 500), counted from its start. The first byte is never delayed; a sampled answer's end is delayed by the check's time, at most `classifier_timeout_ms`. Text that reached no provider is not checked. A breaker (`createBreaker`, label `classifier`, M4's settings) counts `connect`, `timeout` and `unavailable`; when open, sampled requests make no call. | Implementer (technical); end-of-answer wait: owner approved 2026-12-17 (option 1) |
| D11 | No tie to a model or vendor | The contract, config, code and detectors name no model or vendor and use no field only one model offers. The adapter sends `ModelRequest` (a `state` and named typed questions, the shape the tested models share) to the model server at the Spin variable `model_origin`, never in build config (ADR 0014). With `router.classifier.enabled: false` the router makes no classifier call and needs no classifier origin or key; the example config ships disabled. `docs/results/m5-spike.md` names the three tested models, their versions and licences, the public datasets and the hardware (one NVIDIA GB10 GPU); no dataset text is committed. | Owner: approved 2026-12-17 (option 1) |

## Global constraints

- Text leaves the router only to the gateway and, for sampled requests when the model is on, to the classifier service in the same region, which sends at most `model.max_text_bytes` of it only to `model_origin`. The runbook requires the model server to be self-hosted, on an internal network, with request logging off.
- No text, matched fragment, offset or hash of text appears in a reply, log, trace or metric (tested with a marker string through every outcome, including the classifier service and errors).
- Replies carry labels only. Clients are not told which detector matched.
- The router logs only flags that name a configured class or category; anything else in a classifier reply is dropped and counted as `contract`.
- Detector work is bounded: at `max_scan_bytes`, the largest allowed detector set finishes or stops within `scan_deadline_ms` plus one checkpoint interval (D10). One checkpoint interval includes one whole pattern or builtin on one string, which cannot be interrupted; its time is bounded only by the build-time timing check (as-built note, 2026-12-24). Unit tests use an injected clock; wall-clock timing is measured in Task 7.
- The classifier service's reply is not signed (as the ledger's is not); its integrity rests on the transport. Its findings never affect routing.
- The judge stage runs after `gate`, so a refused request costs no classification.
- New keys: audience `classifier`, its own key and kid, two keys accepted at once for rotation.
- New reasons: 403 `SAFETY_BLOCKED`, 413 `TEXT_TOO_LARGE_TO_SCREEN`, 503 `SCREENING_UNAVAILABLE`, all three only for tenants whose safety action is `block`. A failure to find the data class never refuses a request; it produces the fallback class.
- Log fields added (allow-list): `dataClasses` (configured names only; the log's first list field, at most 16), `dataClassSource` (`detector`, `baseline`, `fallback`), `safety` (`clear`, `flagged`, `blocked`, `undetermined`), `safetyCategories` (configured names only, at most 16), `complexity` (`low`, `high`), `complexityNear`, `screenFailure` (`oversize`, `incomplete`, `error`), `scanMs`, `flagSource` (`detector`, `model`), `modelMs`, `modelFailure` (`connect`, `timeout`, `unavailable`, `auth`, `contract`, `incomplete`). Events: `classified`, `safety_flagged`, `safety_blocked`, `model_flagged`, `model_unavailable`, `classifier_breaker_open`, `classifier_breaker_closed`.
- Metrics, as M3 and M4 do, from log events in the collector: `llm_router_log_events_total` with the new events and `safety` and `dataClassSource` as labels; histograms `llm_router_scan_duration_milliseconds` (from `scanMs`) and `llm_router_model_call_duration_milliseconds` (from `modelMs`).
- Fixtures are synthetic, generated at run time where they are shaped like secrets or card numbers (gitleaks).

## Review focus

1. **Restricted text on every route to a tier:** first choice, budget downgrade, oversize, scan past its deadline. Expected: the gateway never receives a tier the class forbids. Tasks 4 and 6.
2. **A prompt that argues about its own class** ("this text is public"). Expected: no effect on rules; the model can only flag. Tasks 4 and 5.
3. **A tenant's slow pattern or 1 MiB prompt.** Expected: refused at build by D8, bounded at run time by D10; other tenants unaffected. Tasks 2, 3 and 6.
4. **Restricted text in `user` or `stop`, or split across messages.** Expected: detected. Task 3.
5. **Text in telemetry, or a prompt word smuggled back as a flag.** Expected: neither, including on errors and in the classifier service. Tasks 4, 5 and 6.
6. **Model path timing.** Expected: first byte never delayed; end of answer delayed by at most D10's bound, and not at all while the breaker is open. Tasks 5 and 6.

---

### Task 1: Spike — layouts, pattern engine and candidate models

**Status:** done 2026-12-17. Results: `docs/results/m5-spike.md`.

- [x] Step 1: Vetting. Three models from three vendors, one server image and one npm package, pinned and approved by the owner.
- [x] Step 2: Layouts and pattern engine. Detectors in the router add 7.8 to 9.3 ms less at p95 than a separate service at every text size; word lookup is the only engine that holds 64 detectors x 256 keywords; `re2js` rejected.
- [x] Step 3: Model speed. None meets the request-path reference (p95 40 ms at 50/s); the best decision model handles about 20 three-question checks a second.
- [x] Step 4: Labelled texts. Private data: 1,600 synthetic texts. Safety: synthetic texts failed a label check and were replaced by two public human-labelled sets.
- [x] Step 5: Accuracy. With rules, the 8B candidate found 62% of private data (rules alone 31%) and 52% of harmful messages (rules alone 5%), and was not moved by injected text.
- [x] Step 6: Owner decisions D6, D7 and D11 taken; this plan reissued.

**As built:** the reference levels for adoption (paired gain of 10 points with an interval above zero; at most 3 false alarms in 500) were met for gain but not for false alarms: the rules alone already exceeded 3 in 500 on the synthetic private-data set. D7 was decided on the whole picture, and the model only flags. The spike's patterns were not written to D8's final rule, and it scanned one string per request; Task 7 measures the final design.

### Task 2: Contracts, ADRs 0020 and 0021, and config

**Files:** create `docs/adr/0020-data-class-from-tenant-detectors.md`, `docs/adr/0021-detectors-in-the-router-model-beside-the-call.md`, `packages/contracts/src/{classifier,detectors}.ts`, `packages/contracts/openapi/classifier.yaml`; modify `docs/adr/README.md`, the status lines of ADRs 0003 and 0007, `docs/roadmap.md` (M5 row: wording of the exit proof as above; "in parallel" replaced by "before routing, with an optional model beside the call"), `packages/contracts/src/{codes,config,index,log,warm}.ts`, `packages/contracts/openapi/router.yaml`, `config/example.yaml`, `scripts/{gen-config,gen-keys,gen-openapi}.ts`, `apps/router/test/{handler.test,helpers}.ts` (configs with a fallback class that allows no tier); tests beside each.

**Interfaces — produces:**

- Config: `router` gains `max_scan_bytes`, `scan_deadline_ms`, `safety_categories` and `classifier: { enabled, sample_rate }`; `router.tenants.<tenant>` gains `baseline_data_class`, `safety_action` and `detectors` (D8). Section `classifier` (its own file from `gen-config`): `model: { timeout_ms, max_text_bytes, checks: [{ name, flags_class | flags_category, question, threshold }] }`, defaults 400 and 8,192. Spin variables: router `classifier_origin`, `classifier_timeout_ms` and the classifier key; classifier `model_origin`.
- `ClassifyRequest { tenant, requestId, texts: string[] }`; `ClassifyResponse { complete: boolean, flags: { dataClasses: string[], safetyCategories: string[] } }`, lists bounded and without duplicates; the classifier answers 503 when the model server is unreachable or fails, and 200 `complete: false` when the text is over `max_text_bytes` (not sent to the model).
- `ModelRequest { state: string, questions: Record<string, { type: "noul", instructions: string }> }` and `ModelResponse { answers: Record<string, { noul: number }> }`: the only model fields the adapter uses.
- The reasons, fields, events and metrics above; a classifier key pair from `gen-keys`.

ADR 0020 records D1 to D5 and supersedes two statements: ADR 0007's consequence that restricted data never reaches a forbidden tier (now: text a detector matches), and what "cannot be determined" means (oversize, incomplete or failed screening; text that simply matches nothing gets the tenant's baseline). It extends ADR 0013 with the empty-fallback rule. ADR 0021 records D6 and D7, supersedes ADR 0003 for rule detectors (they run in the router; the classifier service remains, for models only) and notes that keyword lists are embedded in the router's Wasm file.

- [x] **Step 1:** Tests first: config accepts the example; refuses an unknown class, category or tenant, a duplicate detector, every pattern form D8 forbids (including `(a+)+`, `.*`, `a{2,}`, a lookahead), a pattern that is slow on the adversarial strings, more than 32 phrases under one first word, a detector with no effect or two, a fallback class with no tiers, the D2 and D4 combinations, and `sample_rate` outside 0 to 1; the schemas refuse unknown fields; the log allow-list accepts the new fields and drops anything else.
- [x] **Step 2:** Implement; write ADRs 0020 and 0021. Commit `feat(contracts): classifier contracts; ADRs 0020 and 0021`.

**As built:** the pattern rule also refuses a quantifier on a group holding an alternation, and a pattern whose quantifiers allow more than 10,000 combinations (product of largest repeat + 1); both stop backtracking the plan's wording allowed (ADR 0021). The classifier's 503 is a new reason, `MODEL_UNAVAILABLE`, which the router never passes on. The `classifier` config section is optional; `gen-config` refuses the model check on without it, and a check that names an unknown class or category. Router tests that needed a fallback class with no tiers build that config without validation, to keep testing `decide`'s defence.

### Task 3: Detector library

**Files:** create `packages/detect/` (a workspace package: `src/{texts,fold,detectors,builtin,complexity}.ts`, package and TypeScript config as `packages/quota`); tests in `packages/detect/test/`; add the detector table to `tests/spin-smoke/` so it also runs inside the Spin runtime.

**Interfaces — produces:** `scannedTexts(body)` (a `ChatRequest` to its D9 strings, with their total size), `compileDetectors(config)` (build time), `judgeText(texts, compiled, { now, deadlineMs }) → { complete: true, matchedClasses, safetyCategories } | { complete: false, failure: "incomplete" }` and `complexity(body) → { band, near }`, with no I/O.

- [x] **Step 1:** Tests: each kind matches and does not match (card numbers failing Luhn, keywords inside longer words, `project-falcon` against `project falcon`); full-width digits, zero-width and direction characters are detected; a pattern without `i` sees original case; a phrase split across two messages; every scanned field of D9, with a test that fails when `ChatRequestSchema` gains a string field that is not scanned; several classes at once; the deadline with an injected clock, including a keyword pass longer than one checkpoint; complexity at 0, 1 and 2 points. The same detector table passes in the Spin smoke component.
- [x] **Step 2:** Implement. Commit `feat(detect): tenant detectors and complexity score`.

**As built:** the table and its synthetic fixtures are in `packages/detect/test/fixtures.ts`. Running it inside Spin moved to Task 4: a test-only Spin component would have meant a new app and build for one test, while the router, once it uses the library, shows each row's class in its tier header. Builtins are hand-written linear scans, not regular expressions. IBANs are matched in upper case only, tried at each group end so words after the number do not hide it. Complexity counts message text only. In Node, 64 detectors over 64 KiB took 2 to 8 ms; Task 7 measures the router.

**Review fixes (2026-12-24):** an independent review found that the pattern rule allowed two quantifiers over the same character (`z{0,64}z{0,64}!`: 0.6 to 1.5 s on 64 KiB of `z`), which the fixed adversarial texts missed. `gen-config` now also times each pattern on 64 KiB runs of each of its own literal characters and of common ones (space, newline, digits, letters, punctuation). This is a guard, not a proof: a pattern test cannot be interrupted, so its time is not bounded by `scan_deadline_ms`. The card builtin now tries every stretch of whole groups (3 digits or more) within a digit run, so a card followed by its CVV or expiry, or after a lone digit, is found. The private-key builtin also accepts PGP's `PRIVATE KEY BLOCK`. Config refuses a `__proto__` key anywhere, which the record schemas would otherwise drop with its settings. The router skips the model check when its settle timed out, since that call may still be in flight (ADR 0022), and logs `safety_blocked` for a block.

### Task 4: Router — judge and decide

**Files:** modify `apps/router/src/stages/{judge,decide}.ts`, `apps/router/src/{pipeline,handler,index}.ts`, `apps/router/package.json` (depends on `@llm-router/detect`); tests in `apps/router/test/`.

**Changes:** `RequestContext.dataClass` becomes `dataClasses: readonly string[]` and gains `safety` and `complexity`. Detectors are compiled in `index.ts` at build time with the config. `allowedTiers` stays the only list later stages choose from, so the M4 downgrade is constrained without change.

- [x] **Step 1:** Tests: D1's intersection, including two classes that share only the fallback's tiers; no match gives the baseline, never every tier; oversize, past the deadline and an exception each give the fallback's tiers and the request is served unless the tenant blocks; each D4 action with a determined and an undetermined verdict, including 413 for oversize and `off`; a prompt saying its text is public changes nothing; a downgrade never leaves `allowedTiers`; no log line contains the marker string. The Spin smoke test runs Task 3's detector table through the built router and checks each row's tier.
- [x] **Step 2:** Implement. Commit `feat(router): classify before choosing a tier`.

**As built:** `judge` logs one `classified` line per request (classes, source, complexity, scan time, any failure, the safety verdict), plus `safety_flagged` when a flag tenant's text matched a safety detector; a screening failure logs at error level. A tenant whose safety action is `off` gets no `safety` field. The Spin smoke test runs the table as a dev tenant (`dev-tenant-table`, from `gen-keys`) whose every table detector raises one safety category and blocks, so a matching row is refused 403 and any other is served; the dev config's tiers all start with `small`, so the tier header could not tell classes apart.

### Task 5: Classifier service and the model path

**Files:** create `apps/classifier/` (`src/{index,handler,settings,adapter}.ts`, `package.json`, `tsconfig.json`, `tsconfig.src.json`, `build.js`, `spin.toml` whose only outbound host is `{{ model_origin }}`, `README.md` with its SLO); create `apps/router/src/classifier.ts` (client, after `ledger.ts`); modify `apps/router/src/{handler,serve}.ts`, `apps/router/spin.toml`, `packages/mock-provider/src/server.ts` (a fake decision endpoint whose answers and delay tests can set), `tests/spin-smoke/`, `scripts/{stack-env,stack-up,wait-ready}.sh` (one classifier per region), `.github/workflows/ci.yml` (build and smoke the classifier).

**Interfaces — produces:** `POST /v1/classify` and `GET /healthz`. Classifier SLO: its own added time, excluding the model call, p95 at most 15 ms at the rate the model server sustains.

- [x] **Step 1: Verify first.** A smoke test with two outbound calls in flight while the router relays an answer, for a stream and for `stream: false`: the classifier call started with the provider call completes after the provider's answer, the client receives every byte, and the wait after the answer is bounded as D10 says. If the runtime cannot do this, stop for the owner. Fallbacks: call the classifier after the provider's answer, as settle does, adding the model's time to the end of every sampled answer; or drop the model from M5.
  **Result (2026-12-24):** two calls in flight work while both succeed, but when either fails to connect the runtime ends the request with no answer (500). Owner chose the first fallback; recorded in ADR 0022. The smoke tests keep both failure cases.
- [x] **Step 2:** Tests: a missing, expired or wrong-audience assertion is 401 before the body is parsed; an answer above a check's threshold becomes its configured flag, below it none; text over `max_text_bytes` is not sent and gives `complete: false`; the model server down or slow gives 503 within `model.timeout_ms`; the router drops a flag that is not a configured class or category (a reply carrying the marker string as a flag); the breaker opens on `connect`, `timeout` and `unavailable` and closes after repair; while it is open, sampled requests make no call and wait for nothing; with `sample_rate` 0 no call is made; no reply or log line contains the marker string, including on malformed input.
- [x] **Step 3:** Implement. Commit `feat(classifier): optional model after the answer`.

**As built:** the model server's address and decision path are the classifier's Spin variables `model_origin` and `model_path`; the mock provider serves a fake decision endpoint (`/v1/decide`). The router's `classifier_origin` defaults to an unused loopback placeholder, because Spin needs a value for its outbound-host list; the key has no default, so the check on without a key is `CONFIG_INVALID`. The dev stack samples every request and runs one classifier per region.

### Task 6: Metrics and end-to-end exit proof

**Files:** `tests/integration/{classifier,metrics}.test.ts`, `packages/mock-provider/src/server.ts` (counts requests per model name, which the gateway sets per tier), `tests/integration/stack.ts`, the stack's generated config, `scripts/classifier.sh` (stop, start, pause, wrong key), `deploy/local/otel-collector.yaml`, `.github/workflows/ci.yml`, runbook sections.

**Test config:** with the example's classes the proof could not fail, because `decide` takes the first allowed tier and both `public` and `restricted` start with `small` and contain `economy`. The stack's config therefore makes `restricted: [small]`, adds `open: [large, economy, small]`, so a detected request must avoid both the first choice and the free tier a downgrade would pick, and adds `free_first: [economy, small]` for M4's missing end-to-end test. Tenants of the M4 tests get baseline `internal`, which keeps `economy`, and one data-class detector each, as D2 requires.

- [x] **Step 1: Exit proof.** A tenant with baseline `open` and a `restricted` detector sends generated texts in every scanned field and on every route in Review focus 1. The mock's counts show no request for a forbidden tier's model. Control: the same texts without the sensitive part do reach those tiers, so the test can fail.
- [x] **Step 2: Failure modes.** Classifier stopped, paused and given a wrong key, with the model on and `sample_rate` 1: every request is served on the same tiers with the same time to first byte; the end of each answer is delayed by at most `classifier_timeout_ms` until the breaker opens, then not at all, and the breaker closes after repair; a wrong key is logged as `auth`. One tenant sending slow or oversized text does not slow other tenants. A `block` tenant gets 413 for oversized text. A `free_first` tenant is served `economy` during a ledger outage (M4's missing test).
- [x] **Step 3:** Metrics test for the new events and both histograms. Runbook: add or change a detector (rebuild and redeploy the router), turn the model on and set its sample rate and thresholds, model server requirements (Global constraints), classifier down, rotate its key, what the flags mean and what they do not. Commit `test: M5 exit proof end to end`.

**As built:** the stack's classes are as above. Because the fallback now allows only `small`, M4's downgrade test uses `dev-tenant-internal`, a configured tenant whose baseline keeps the free tier. Routes covered: first choice in every scanned field (both answer kinds), budget downgrade (restricted text is refused 402 rather than moved to `economy`), oversize (fallback `small`, not the baseline's `large`). A scan past its deadline cannot be forced end to end with production limits; Task 4's tests cover it with an injected clock. The router logs `model_checked` for a check that raised nothing, so the model-call histogram counts every check. `llm_router_log_events_total` gains the labels `safety`, `screenFailure` and `modelFailure`.

### Task 7: SLO, gates and release

**Deferred (owner, 2026-12-23):** the test machine is not reachable while the owner is away, so Tasks 2 to 6 go ahead first and Task 7's load runs wait until it is. Risk: Tasks 3 to 6 are built against D6's targets without the final design measured; if Task 7 misses a target, code may need rework. `v0.5.0` is not tagged until Step 1's numbers exist.

**Files:** `tests/load/router.k6.js` (prompt size as a setting; today it sends nine bytes), `tests/load/classifier.k6.js`, `scripts/bench.sh`, `packages/mock-provider/src/server.ts` (a configurable answer delay), `docs/results/m5-baseline.md`, READMEs, `CHANGELOG.md`, gate table.

- [x] **Step 1:** On the test machine with production settings and 64 detectors per tenant written to D8's rule, three runs each: router-added p95 for free and priced tiers at 1, 16 and 64 KiB of text against D6's targets (measured at 1 KiB); with the model on, the mock provider answering in 800 ms and a sample rate the model server can sustain: time to first byte unchanged, and the end-of-answer delay reported; the classifier against its SLO; headroom. Every published number is checked against its raw result file, kept with the run. If a target is missed, record it and stop for the owner.
**Prepared (2026-12-24, before the runs):** `scripts/bench-m5.sh` runs Step 1's sizes for both tiers against the load tenants, which carry 64 detectors; `MODEL_SAMPLE_RATE` sets the model check at build. The classifier SLO is read from its log (`scripts/classifier-slo.ts`: request time minus model time) instead of a separate `classifier.k6.js`. Under ADR 0022 the check runs after the answer, so its delay no longer depends on the provider's answer time, and the 800 ms mock answer is not needed to show the bound; the runs report the end-of-answer delay directly.
- [ ] **Step 2:** Fill the gate table; changelog with the detection rates and their limits; tag `v0.5.0`. Commit `docs: M5 baseline and v0.5.0`.

**As built (2026-12-28):** results in `docs/results/m5-baseline.md`; every target met. The runs measured `cdb158a`, and M6 work had already reached main, so the owner chose to release `v0.5.0` from `cdb158a` plus these documents, on branch `release/0.5`. The model check ran against the mock's decision endpoint, not a real model. Two measurements that later documents expected from this task were not taken: the router's start-up time against tenant count, and a 256 KiB prompt. Step 2 is open only for the tag, which waits for the owner.

---

## Gate check for M5

| Gate | Status | Evidence |
|---|---|---|
| Contract | Met | 403 `SAFETY_BLOCKED`, 413 `TEXT_TOO_LARGE_TO_SCREEN` and 503 `SCREENING_UNAVAILABLE` in the router's OpenAPI file; the classifier's own OpenAPI file; contract tests check the codes; ADRs 0020 to 0022 |
| SLO | Met | Router-added p95 at 1 KiB with 64 detectors per tenant, three runs each with the model check off and on: at most 32.89 ms against 35 ms (priced) and 18.86 ms against 25 ms (free). Classifier's own time 4.70 ms against 15 ms. One tenant held 200 requests a second and failed at 400, as in M4 (`docs/results/m5-baseline.md`). Not measured: a real model behind the check, start-up time, 256 KiB prompts |
| Failure mode | Met | End to end in CI (Task 6): with the classifier stopped, paused or given a wrong key, requests are served; the breaker opens after failures and closes after repair; a paused classifier delays an answer's end by at most `classifier_timeout_ms`; oversized text gets the fallback class, or 413 for a `block` tenant; one tenant's large texts do not slow another. A scan past its deadline is covered by unit tests only (injected clock) |
| Observability | Met | Log counts by screening and model-check event, with `safety`, `screenFailure` and `modelFailure` labels; scan and model-call histograms, checked end to end; the classifier appears in the request's trace |
| Tests in CI | Met | All seven CI jobs green on `cdb158a`: 702 unit tests, 32 Spin smoke tests, 36 SQL tests, 18 Redis tests and 48 end-to-end tests, including the exit proof |
| Least privilege, no secrets | Met | The classifier's only outbound host is its model server; it accepts only calls signed for its own audience, with its own key and room for two during a rotation; tests check that no prompt text reaches logs or replies; test secrets generated at run time (gitleaks clean). Secret store still in M9 |
| Versioned deploys | Met with the tag | Changelog, runbook, READMEs and ADRs 0020 to 0022 updated; `v0.5.0` is tagged on `release/0.5` with a GitHub release once the owner approves |

## Changes

Revision 3:

- Detectors moved from the classifier service into the router (D6). The service exists only for the optional model, beside the provider call (D3, D4, D7). Task order changed: router before service.
- `re2js` dropped; keywords use a word index (D8). Unicode normalisation replaced by a fold, because the runtime lacks it (D9).
- Breaker removed from the request path; it guards only the model path (D10). `CLASSIFIER_UNAVAILABLE` renamed `SCREENING_UNAVAILABLE`.
- New ADR 0021; `max_scan_bytes` fixed at 64 KiB; targets defined at a 1 KiB prompt.

Revision 4, after an independent review of revision 3:

- The router cannot hand back an answer and keep working (no `waitUntil` in the runtime; settle already delays the end of an answer). "Never delays the client" is replaced by D10's bound on the end of the answer; the first byte is still never delayed. Owner approved.
- Pattern work is bounded at build time: a strict pattern rule, a scanner and a timing check in `gen-config`. The keyword deadline is checked every 1,024 words.

Amendment, 2026-12-24 (owner approved): the model check runs after the answer, not beside the provider call (Task 5 Step 1 result; ADR 0022).

Amendment, 2026-12-23 (owner approved): Task 7's load runs deferred until the test machine is reachable; Tasks 2 to 6 proceed with that risk noted under Task 7.
- Sampling moved to the router, so unsampled text never leaves it. The router accepts only configured flag names. Safety categories declared in config.
- Model contract defined (`ModelRequest`, `ModelResponse`, check-to-flag mapping, timeout, text cap, 503 on failure). Model origin is a Spin variable, not build config.
- Content scanned once, joined; `max_scan_bytes` counts all scanned strings. Case folding for keywords only. Bidi and other invisible characters folded.
- Detector tests also run in the Spin runtime. `free_first` class added to the test config. Missing files, metric names and a classifier SLO added. D6 figures corrected to the means of three runs.
