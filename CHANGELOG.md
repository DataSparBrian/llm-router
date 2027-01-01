# Changelog

All notable changes to this project. Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, any release may change the API.

## [Unreleased]

### Changed

- **Worth knowing when you upgrade (M10, ADR 0033):** the regional ledger waits up to 400 ms for a grant (`global_timeout_ms`, was 150) and the router up to 800 ms for a reserve (`ledger_timeout_ms`, was 300), so a global ledger about 85 ms away fits. If you set either yourself, keep the router's 400 ms above the ledger's, and upgrade the router first.

- **Needed when you upgrade (M10, ADR 0034):** `gen-edge` has a new required option, `--max-requests`: how many requests the edge lets be open at once. Set it from the machine's memory and above the router's `site_max_in_flight`.
- **Needed when you upgrade (M10, ADR 0035):** `gen-edge` takes `--routers-file <path>` instead of `--router <host:port>`. Write the list of routers to that file with `scripts/edge-routers.ts` before the edge starts. An edge without the file has no router.
- The edge refuses in the API's error format, with a reason and the client's request id, instead of Envoy's plain text. Two statuses change: a router that stops before its answer begins is 502 `GATEWAY_UNAVAILABLE` (was 503), and malformed requests are 400 `INVALID_REQUEST`.

### Added

- `scripts/demo.sh` shows on the local stack, in eight checked steps, what the router decides and why; [the architecture page](docs/architecture.md) explains it in ten minutes, and the README starts with both (M10).
- Runbooks for operators: [deploy](docs/runbooks/deploy.md), [operations](docs/runbooks/operations.md) and [incidents](docs/runbooks/incidents.md), split off from the one for the local stack. A test checks every name and link in them. Upgrading from v0.9.0 and going back were rehearsed under load (M10).
- Several routers per region behind one edge (ADR 0035). A router can be replaced without cutting off an answer, and one that stops costs only the answers it had open. `GET /readyz` says whether a router can serve; the local stack runs two in region A, and `scripts/router-node.sh` stops, starts and drains them.
- `scripts/mix.sh` sends a mix of every kind of request through both edges and then audits the ledgers, the quota store, the providers' records and every log for broken promises: money, slots, data classes, whole answers, regions and logs. CI runs it.
- `scripts/chaos.sh` breaks one part after another under that load (17 faults) and checks that each did only what was expected, that all was normal again within 10 s of the repair, and that no promise was broken. CI runs five of them.
- The reason `SITE_UNAVAILABLE` (503): no router of the region can be reached.
- `gen-edge --collector` sends the edge's counters to the region's OpenTelemetry Collector, as `llm_router_edge_*`.

### Fixed

- A tenant with money left could be told its budget was used up (402 `BUDGET_EXHAUSTED`, or a cheaper tier with `downgrade`): when several of its requests needed a new slice at once, another one could take the slice first. The regional ledger now asks again for as long as the global ledger has money and `global_timeout_ms` allows. The load mix's audit checks for it (M10).
- While the global ledger was down, one tenant that needed a new grant made the router refuse every paying tenant in its region. Now only requests that need a grant are refused (503 `BUDGET_UNAVAILABLE`). The regional ledger answers them 503 with the new reason `GRANT_UNAVAILABLE`, and the router logs `ledgerFailure` `grant` and does not open its ledger breaker.

## [0.9.0] - 2027-01-01

M9, residency: a tenant's prompts and answers are decrypted only in the tenant's own region, because the keys that open them exist only there. A connection that reaches the wrong region is closed, or passed on still encrypted. Where it ends: the provider, which gets the prompt in plain text; the router only makes sure a region uses providers declared for it.

Measured with 64 detectors per tenant and 1 KiB prompts at 50 requests a second (`docs/results/m9-baseline.md`): through the region's edge the router adds 27.1 to 27.3 ms at p95 on a priced tier and 16.5 to 16.6 ms on a free tier (targets 40 and 25 ms). The edge itself costs about 0.4 ms.

### Changed

- **Worth knowing when you upgrade (M9, ADR 0032):** `scripts/with-secrets.sh` starts a service with its secrets read from files, one per Spin variable marked `secret`, and refuses a file that is missing, empty or readable by everyone. The local stack uses it, so no secret is in a process's arguments or in `.stack/run` any more. The variables themselves are unchanged.
- **Needed when you upgrade (M9, ADR 0031):** the config source has a new section, `regions`, and `gen:config` refuses it without these: every issuer client's tenant is listed in `router.tenants` with a random `host_label` (`node scripts/gen-host-label.ts` prints one) and its `regions`, and every gateway tier and the classifier's `model` name the `regions` their provider runs in.
- **Needed when you upgrade (M9, ADR 0031):** the router needs the new Spin variable `host_domain`, and clients must call `<host_label>.<region>.<host_domain>` with the label of their own tenant. Any other name, an IP address included, is 421 `MISDIRECTED_REQUEST`; there is no setting to turn this off. `/healthz` answers on any name.
- **Needed when you upgrade (M9, ADR 0031):** every region has an issuer and keys of its own. In the global ledger's `caller_keys`, each entry now starts with the region that holds the key (`region/kid:key`), and a grant for any other region is 401 `ASSERTION_INVALID`, logged with `assertionFailure` `wrong_region`. In the config, each of `issuer.previous_public_keys` needs the `region` whose issuer signed with it.

### Added

- The local stack gives each region its own quota store, PostgreSQL server, collector, trace store and mock provider, and the global ledger its own PostgreSQL server, collector and trace store. The names and ports without a suffix are region-a's; the rest are in the runbook.
- `scripts/build-regions.sh` builds the router, gateway, issuer and classifier once per region, each with only its region's tenants and clients. The local stack runs those builds (`npm run build:stack`), an issuer per region, and different keys in each region.
- An edge per region (ADR 0031): `scripts/gen-edge.ts` writes an Envoy configuration that decrypts only the region's own hostnames and closes a connection for another region, or passes it on, still encrypted, with `wrong_region: forward`. The local stack starts one per region, with test certificates made by `npm run gen:dev`.
- `npm run gen:config -- --region <name>` writes config with only that region's tenants and clients.
- Reasons 421 `MISDIRECTED_REQUEST` and 425 `EARLY_DATA_REFUSED` in the router's API. The router sends 425 for a request with an `Early-Data` header, which a proxy adds when it passes on TLS early data.

### Fixed

- With a provider refusing connections, about 1 in 50 overlapping gateway calls ended in a bare 500 without an error code, and the router then did not try another tier. The gateway now always answers 502 `UPSTREAM_ERROR`. The ledger and the classifier make their calls the same way.
- The collector configuration (`deploy/local/otel-collector.yaml`) dropped a counter after 5 minutes without a new event, and the first events after such a gap could go uncounted. It now keeps counters for 24 hours; change your own collector likewise (`max_stale`, `metric_expiration`).
- `npm run gen:config` times tenant patterns by processor time instead of time on the clock, so a busy machine no longer makes it refuse a fast pattern.

### Known limits

- Moving a tenant to another region changes its address, and clients have to be told.
- The server name of a connection can be read on the network: it shows a random label and the region, not the tenant (ADR 0031).
- A provider whose region is declared wrongly breaks residency, and nothing notices.
- The issuer reads its signing key from a file; a key management service is not supported yet (ADR 0032).
- Regions were simulated on one machine. Real DNS, public certificates and cloud deployments were not tried.

## [0.8.0] - 2026-12-31

M8, output check: credentials are removed from answers before a client sees them, by a component that no request can go round. The router is also faster than v0.7.0, even with the check.

Measured with 64 detectors per tenant and 1 KiB prompts at 50 requests a second (`docs/results/m8-baseline.md`): against v0.7.0 on the same stack, the time the router adds at p95 fell from 31.5–31.6 to 27.3–27.4 ms on a priced tier and from 20.9–21.0 to 16.7–16.9 ms on a free tier (targets 40 and 25 ms). With an idempotency key it is 29.0 to 29.2 ms, with the first tier down 27.4 to 27.6 ms. In a second run, one round was slower, at 35.27 ms and 36.53 ms with a key. The check itself costs about 3 ms, and twice the memory in the gateway app.

### Added

- Credentials are removed from answers (ADR 0030): a new component, `output-check`, is the gateway app's only entrance and replaces API keys, access tokens, JSON web tokens and private keys of known formats with `[credential removed]`, in streamed and complete answers. It cannot be turned off, and it logs `output_redacted` with the format and count, never the text. The metric `llm_router_credentials_removed_total` counts them. Personal data and secrets without a known shape are not covered.

### Changed

- **Worth knowing when you upgrade:** the gateway app now runs two components per request, about 10 MB more memory for each open request. `logprobs` in an answer are always `null`, because they repeat the text in pieces too small to check. A gateway that fails before the answer starts (`INTERNAL_ERROR` in the stream) gives 502 `GATEWAY_ERROR`, without a retry.
- **Worth setting when you upgrade:** `SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT=10485760` in the environment of the router, gateway and ledger. Spin then keeps 10 MB of memory for each request slot instead of 2 MB, which took about 4 ms off the median time to first byte and 10 ms off the p95 on a cloud machine. The price is memory: about 11 MB for each request open at the busiest moment, in the router and in the gateway, held until a restart (`docs/runbooks/local.md`). The local stack sets it.
- The router, gateway and ledger read all their settings with one call to Spin instead of up to 34, about 1.6 ms off the median time to first byte on a cloud machine. The variables you set are the same, but a value may no longer contain the control character U+001F: such an app answers 500 `CONFIG_INVALID`.
- Tokens, keys and signatures are decoded by the JavaScript engine's own base64 decoder, and the crypto library is set up when the component is built instead of on each request: together about 6.5 ms off the median time to first byte on a cloud machine. The router's Wasm file is about 10 % larger.

## [0.7.0] - 2026-12-29

M7, provider gateway: tiers can speak the Claude API as well as the OpenAI-compatible one, a provider that fails before the answer starts is replaced by another, and an idempotency key keeps a repeated request from buying a second answer.

Measured with 64 detectors per tenant and 1 KiB prompts at 50 requests a second (`docs/results/m7-baseline.md`): the router adds 34.49 to 34.65 ms at p95 on a priced tier, 34.83 to 35.04 ms with the first tier down, 36.35 to 36.67 ms with an idempotency key, and 20.98 to 21.16 ms on a free tier (target 25 ms). The target for priced tiers is now 40 ms, raised from 35 ms (ADR 0029).

### Added

- Tiers that speak the Claude Messages API: `adapter: anthropic` and an optional `effort` (ADR 0027). Request fields the provider refuses are left out and named in `x-llm-router-dropped`; a tenant can set `unsupported_fields: refuse` to get 400 `UNSUPPORTED_REQUEST` instead.
- Retries before the answer starts (ADR 0026): a refused or dropped connection or a 5xx is tried once more on the same tier, then on one other tier that costs no more; a 429, a timeout or a refused key goes to the other tier at once. At most three calls, none later than 15 s after the request arrived (`retry_window_ms`). A moved answer has reason `MOVED_AFTER_FAILURE`.
- Idempotency keys (ADR 0028): with an `Idempotency-Key` header, a repeated request does not buy a second answer in the same region. It gets 409 while the first runs, after its answer started, or when its outcome is unknown, and 422 for another body. The answer itself is not stored or sent again. While the quota store cannot be reached, a request with a key is refused 503.
- Metrics for provider calls: `llm_router_attempts_total`, `llm_router_saved_requests_total` and `llm_router_unbilled_micro_total`. The router's `upstream_started` log line now carries `attempt`.
- Two limits for streams: 60 s from headers to the start of the answer (`gateway_first_content_timeout_ms`), and 600 s in all (`stream_total_timeout_ms`), so a provider that only sends pings no longer holds a request for ever.

### Changed

- **Check before upgrading:** add `[outbound_http]` with `connection_pooling = false` to the router's Spin runtime config, as in `apps/router/runtime-config.toml`. Without it the first content of most streamed answers arrives about 40 ms late, because Spin's server does not set `TCP_NODELAY`. Earlier releases had the same delay between the headers and the first content.
- **Check before upgrading:** give the router's Redis user the key pattern `~idem:*`; it needs no new commands. Without it, every request with an `Idempotency-Key` is refused 503.
- **Check before upgrading:** a router whose `stream_hold_ms` is set below 600000 must set `stream_total_timeout_ms` to the same value or less; otherwise every request is 500 `CONFIG_INVALID`.
- A request that got no answer now costs the tenant nothing when its last provider call failed quickly; before, a provider's 500 cost the request's worst case. One that ran into the 120 s limit of `stream: false` or the 60 s first-content limit still costs the reserved amount.
- A streamed response's headers now arrive with its first content.
- A provider's 401, 402, 403 or 404 (a refused key, an unpaid account, an unknown model) now counts against its tier, class `account`. Before, a revoked key failed every request without the tier being left out.
- A stream may be silent for longer before it is ended: 45 s in the gateway (`upstream_idle_timeout_ms`, was 30 s) and 50 s in the router (`gateway_idle_timeout_ms`, was 35 s). A thinking Claude model sends a sign of life only every 30 s.
- The `frontier` tier in `config/example.yaml` is now a Claude tier.

### Known limits

- A provider that accepts connections but stays silent costs a client about 10 s before another tier answers, until its breaker opens.
- The model check together with M7, and a key together with a tier down, were not measured.
- `unbilledMicro` is an upper bound of what a provider may have charged for a failed call.
- Idempotency keys are best effort: a Redis failover can lose them, only the region that took the first request knows them, and a repeat never gets the first answer back.

## [0.6.1] - 2026-12-29

### Fixed

- A `stream: false` request failed with 502 `UPSTREAM_ERROR` when the provider took more than 10 s (`upstream_headers_timeout_ms`) to send its headers, which a provider that sends them only with the finished answer does for any long answer; three such failures in a row took a healthy tier out. Introduced in 0.6.0. The gateway again waits up to `upstream_total_timeout_ms` (120 s) for headers and body together. Streamed requests are unchanged.

### Known limits

- A provider that hangs on `stream: false` requests now counts against its tier only after 120 s, not 10 s.

## [0.6.0] - 2026-12-29

M6, decide and health: the router ranks the tiers a request may use by the tenant's policy, leaves out one that is down, limits each tier by lane, keeps a session on its tier, and logs what happened to every tier.

Measured with 64 detectors per tenant and 1 KiB prompts at 50 requests a second (`docs/results/m6-baseline.md`): the router adds 33.79 to 34.27 ms at p95 on a priced tier (target 35 ms), also with a tier down or nearly full, and 20.25 to 20.52 ms on a free one (target 25 ms). With the model check on for 40% of requests, up to 34.65 and 21.08 ms. A budget downgrade adds 48.42 to 48.74 ms (M4: 61.65 ms).

### Breaking

- Every tier needs a `capability` rank in config (a positive integer, unique, higher is more capable). Fix: add `capability: <n>` to each `router.tiers.<tier>`.

### Added

- Tenant settings `prefer`, `min_tier` and `when_full`; reasons `NO_TIER_AT_MIN`, `NO_HEALTHY_TIER`, `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`, `SESSION_PIN` (ADRs 0023 and 0024).
- Tier health: a tier that fails three times in a row is left out for 5 s, then tried with one request; its traffic moves only to a tier no costlier, or to the next in the tenant's `prefer` list (ADR 0023).
- Tier capacity: `tier_max_in_flight` states how many requests each tier can run at a site, divided by lane (Reserved 100%, Priority 90%, Standard 80%, Flex and Batch 70% by default). A request whose tier is full gets 503 `LOAD_SHED` with `Retry-After` from 3 to 8 s, or moves to a tier no costlier when its tenant sets `when_full: cheaper` (ADR 0023).
- Session pins: requests with the same `x-llm-router-session` value stay on one tier for 30 minutes (ADR 0024), also when a cheaper tier that ranks first is down (ADR 0025). Only a hash of the value is stored.
- The decision log: every request that reaches `decide`, refused or served, logs one `route_decided` line with `tiers`, what happened to each configured tier, and `complexityScore`. A refusal now logs that line before `request_failed`, with the refusal as its reason.
- Metrics `llm_router_decisions_total`, `llm_router_tier_outcomes_total` and `llm_router_tier_breaker_events_total`, and the log event `health_store_error`: the breaker store could not be read or written, so every tier counts as healthy. The exit proof `tests/integration/decide.test.ts`, on a seventh local router with tier capacities.
- `request_completed` lines carry `outputTokens` when the provider reported its usage, and `scripts/complexity-report.ts` reports output length per complexity score.
- Results: `docs/results/m6-baseline.md`.

### Changed

- **Defaults:** `decide` ranks tiers instead of taking the first one the data class lists: cheapest first for a simple request, most capable first for a complex one, or the tenant's `prefer`; `min_tier` sets a floor. To keep a class's listed order, set the tenant's `prefer` to that list. A complexity score of 1 now ranks as low. A budget downgrade picks the most capable tier that fits, not the costliest. Reason `STUB_DEFAULT_TIER` is gone.
- A region stops asking the global ledger for 5 s once it reports nothing left. The router build refuses a Wasm file over `router.max_wasm_mb` (150). Text over 64 KiB is logged as a warning. The CI load check uses the median of three runs, and when the runner is too slow for the 50 ms target, compares the change with its base commit on the same runner.

### Fixed

- With the ledger unreachable, a freshly started router on a busy machine could answer a paid request 500 instead of 503 `BUDGET_UNAVAILABLE`. The Spin runtime ended the request when the connection failed while its body was being sent; the router now lets the event loop turn once before it sends a body.
- The log report scripts crashed on, or skipped, log lines holding two records.

### Known limits

- The priced tier has under 1 ms of room to its target. The model check together with a tier down was not measured.
- A complexity score of 1 ranks as low. Whether that is right needs a run on real traffic, which has not happened.
- Tier health is kept per router node: each node learns of a down tier from its own failures.
- Start-up time against tenant count and prompts over 64 KiB are still not measured.

## [0.5.0] - 2026-12-28

M5, classifier: the router screens each request's text with the tenant's own detectors before it chooses a tier, so text a detector matches never reaches a tier its data class forbids. An optional model check after the answer raises flags for review. Released from the measured code (`cdb158a`), not from main, which already holds M6 work.

Measured with 64 detectors per tenant and 1 KiB prompts at 50 requests a second (`docs/results/m5-baseline.md`): the router adds 31.64 to 32.89 ms at p95 on a priced tier (target 35 ms) and 18.18 to 18.86 ms on a free one (target 25 ms).

### Added

- Tenant detectors in the router's `judge` stage (ADRs 0020 and 0021): keyword phrases, patterns to a strict rule checked and timed at build, and builtins for payment cards (Luhn), IBANs (checksum), private-key headers and email addresses. Each request's data classes are the tenant's baseline plus every class a detector matched; `decide` keeps only the tiers all of them allow. Text over 64 KiB, a scan past 50 ms, or an error gets the fallback class.
- Safety actions per tenant: `off`, `flag` (serve and log) or `block` (403 `SAFETY_BLOCKED`; 413 `TEXT_TOO_LARGE_TO_SCREEN` or 503 `SCREENING_UNAVAILABLE` when the text cannot be screened).
- A complexity band (`low`, `high`) on each request, for M6.
- `apps/classifier`, the optional model check: after a sampled request's answer, the router sends its text to its region's classifier, which asks a self-hosted model yes/no questions and returns flags for review. Off by default; never changes routing; adds at most `classifier_timeout_ms` (500 ms) to the end of a sampled answer, never to the first byte (ADR 0022).
- Log events `classified`, `safety_flagged`, `safety_blocked`, `model_checked`, `model_flagged`, `model_unavailable`, `classifier_breaker_open`, `classifier_breaker_closed`; metric labels `safety`, `screenFailure`, `modelFailure`; histograms `llm_router_scan_duration_milliseconds` and `llm_router_model_call_duration_milliseconds`.
- The M5 exit proof and drills end to end, `scripts/classifier.sh`, `scripts/bench-m5.sh`, and runbook sections.
- Results: `docs/results/m5-spike.md` and `docs/results/m5-baseline.md`.

### Changed

- A data class that cannot be determined no longer means "never reaches a forbidden tier": it means screening failed, and the request gets the fallback class's tiers (ADR 0020, superseding part of ADR 0007). The fallback class must now allow at least one tier.
- The quota slot is released before the model check, so a check does not hold in-flight capacity.

### Known limits

- Detectors find only what they describe. In the M5 spike, rules alone found 30.7% of a synthetic private-data set (3.3% of texts written to avoid them, 3.8% false alarms) and 4.8% of harmful messages in public sets (no false alarms). With the best model tested they found 62.3% (7.0% false alarms) and 51.5% (0.8%). Those are single runs on one test set, with spike rules that are not shipped. A `flag` tenant can be evaded with text over the scan limit.
- Detectors are compiled into the router's Wasm file: changing one means a rebuild, anyone who can read the file can read them, and each tenant with the maximum detector set adds about 46 MB to the file (the dev stack's file, with two such tenants, was 111.2 MB in the load runs).
- Larger prompts have no latency target and cost more: up to 92.25 ms added at p95 at 64 KiB on a priced tier.
- The model check's load runs used a fake model, and prompts over 8,192 bytes never reach the model. Start-up time against tenant count and prompts over 64 KiB were not measured.

## [0.4.1] - 2026-12-17

Tests only; no change to behaviour.

### Added

- Unit tests that check the log line for each ledger event the M4 plan lists but no test checked: `lease_granted` (regional and global ledgers), `reservation_cancelled` (the ledger's cancel and the router's cancel after a timed-out reserve) and `reservation_expired` (the sweep).

### Fixed

- The two-region end-to-end test failed intermittently on a slow CI runner: a new tenant's first wave sends every reserve to the global ledger at once, and some took longer than `ledger_timeout_ms` (300 ms) and were refused 503 `BUDGET_UNAVAILABLE`, as designed. The test now accepts that refusal in its concurrent waves; its checks on spend are unchanged.

## [0.4.0] - 2026-12-17

M4, budget ledger: every request to a priced tier reserves its worst-case cost against the tenant's monthly budget before the call and settles the actual cost before the response ends. Concurrent requests in two regions never spend more than the budget; when the ledger cannot answer, priced requests are refused and free tiers keep working.

### Added

- `apps/ledger`, one Spin app in two roles (ADR 0019). A regional ledger holds each tenant's lease for its region in PostgreSQL and answers reserve, settle and spend; a short region asks the global ledger, which holds the monthly allowance, for more: its shortfall, or if larger the smaller of 5% of the allowance and half of what remains. Money is integer micro-units. Reserve, settle, grant and expiry are single SQL functions; a bounded sweep charges reservations nobody settled, and a late settle corrects it. Each ledger reaches its database through an Envoy proxy on loopback.
- Router `budget` stage (after `decide`): prices the request on the chosen tier, reserves under a fresh key, and applies the tenant's policy when the budget is spent: `stop` (402 `BUDGET_EXHAUSTED`) or `downgrade` (the costliest allowed tier that still fits, reason `BUDGET_DOWNGRADED`). A free tier makes no ledger call. A ledger that does not answer in `ledger_timeout_ms` (300) is 503 `BUDGET_UNAVAILABLE` with `Retry-After: 2`; three such failures open a breaker for 5 s.
- Settle at the provider's reported usage: streams ask the provider for usage and drop that chunk unless the client asked for it; without usage the reserved amount is charged (`usage_missing`); a request the gateway never forwarded costs 0. The end-of-request quota call gives back unused tokens; admission and release share one Redis connection per request.
- A region-b router and gateway in the local stack; failure drills for the ledger (database stopped and paused, a ledger stopped, a wrong key, a dropped settle) and the two-region proof that spend never exceeds the allowance.
- Metrics `llm_router_ledger_call_duration_milliseconds` and `llm_router_settle_call_duration_milliseconds`, and log counts by budget outcome and ledger failure class.
- `tests/load/ledger.k6.js`, reserve and settle straight against a regional ledger; `scripts/bench.sh` runs it (`SKIP_LEDGER=1` skips it, as CI does).
- Results: `docs/results/m4-spike.md` and `docs/results/m4-baseline.md`.

### Changed

- Router-added p95 target for priced tiers is 35 ms (free tiers stay at 25 ms); regional reserve target 15 ms (plan D12). Measured: 29.60–30.45 ms priced, 16.37 ms free, reserve 13.37 ms.

### Known limitations

- One tenant's traffic in one region updates one balance row: one node held 200 requests a second for a single tenant and failed at 400 (M3 held 800 without budgets), while 20 tenants at 400 ran normally.
- A downgrade tenant whose allowance is spent pays a call to the global ledger on every request (61.65 ms added at p95).

### Fixed

- A short reserve asked the global ledger only for its own amount, ignoring a deficit left by a settle above its reservation, so it could be refused with budget left.

## [0.3.1] - 2026-12-16

A review of the M3 load test found that fail open turns overload into more load: when overload makes quota calls fail, every request is admitted without limits, and the load bands cannot help because they are checked inside the call that fails.

### Changed

- When the quota store is unavailable or the breaker is open, lanes listed in the new setting `router.quotas.refuse_on_store_failure` (default Flex and Batch) are refused 503 `QUOTA_UNAVAILABLE` with `Retry-After: 2`; the other lanes are still admitted without limits. List every lane to fail closed. Amends plan decision D2 and ADR 0018 (amendment 1); owner-approved.
- New reason `QUOTA_UNAVAILABLE` in the status table and both OpenAPI files.
- The failure drills check that Flex is refused while the breaker is open.

### Fixed

- `docs/results/m3-baseline.md` and the 0.3.0 notes overstated the evidence: the headroom figure comes from one 30 s run per rate with short streams and a local Redis; the local stack's limit is Docker's published-port path, most likely its ports rather than its CPU (a 5-minute run at 400 requests a second failed quota calls in bursts from about 35 s); and the load bands are not a guard against store failures. ADR 0018 no longer says only three requests per node wait during an outage.

## [0.3.0] - 2026-12-16

M3, quotas and lanes: every chat request is admitted or refused at the edge by its tenant's rate limits and by the site's load, in the lane its token entitles it to. A burst gets 429 with `Retry-After`; untagged traffic runs in Standard.

### Added

- Router `gate` stage: one call per request to a regional Redis through a proxy on the same machine (Envoy, ADR 0018) runs one script that refills and charges the tenant's two token buckets (requests and tokens per minute; defaults 600 and 1,000,000, each holding 10 seconds' worth), checks the tenant's in-flight cap (25% of the site's) and the site's load band, and records the request's slot. Refusals: 429 `RATE_LIMITED` and 503 `LOAD_SHED`, both with `Retry-After`. The slot is released when the answer ends, on every path.
- Lanes (ADR 0011 addendum): Reserved, Priority, Standard, Flex, Batch. The `x-llm-router-lane` request header is honoured only with the token scope `lane:<name>`; otherwise the request runs in Standard. Under load, lower lanes are shed first (all lanes below 70% of the site's in-flight capacity, Standard and above to 90%, then Reserved and Priority only). Every response from admission on carries `x-llm-router-lane`.
- A request with no output limit gets `max_completion_tokens` set to `default_output_tokens` (1,024), and the whole cap is charged to the tokens bucket up front.
- Fail open with a circuit breaker: if the store cannot be reached the request is admitted and `quota_store_unavailable` logged with its class (`connect`, `slow`, `auth`, `readonly`, `script`, `other`); three outages in a row open the breaker, which skips the store for 5 s and then lets one request through every 2 s as a probe; the first that succeeds closes it. Defects (`auth`, `script`) never open it, so they stay visible.
- Metrics: an OpenTelemetry Collector receives traces, logs and Spin's metrics, forwards traces to Jaeger, and serves Prometheus metrics derived from log lines: `llm_router_log_events_total` by event, reason, lane and quota failure class, and `llm_router_quota_call_duration_milliseconds` from the new `quotaMs` log field.
- `packages/quota` (admission script, lane resolution, cost estimate, error classes) and a circuit breaker in `packages/spin-support`.
- `scripts/redis.sh` breaks and repairs the local quota store (stop, pause, network cut, wrong password); end-to-end tests in CI: burst refusal and recovery, lane entitlement, load shedding, and the failure drills. Runbook sections: change a tenant's limits, read the metrics, Redis down, Redis failover, proxy down.
- M3 baseline (`docs/results/m3-baseline.md`): router adds 15.70 ms at p95 with quotas on (target 25 ms), the quota call 2.25 ms, a burst is refused in 10.75 ms, issuer 8.33 ms (target 50 ms); in one 30 s run per rate, one node held the target at 800 requests a second with the proxy on loopback (local Redis, short streams).
- Load tests: `tests/load/burst.k6.js` (one tenant far over its limit), a load-test tenant whose limits are never reached, and a short load run in CI (`scripts/ci-load.sh`, k6 installed by the checksum-verified `scripts/install-k6.sh`; it only warns until 2026-12-23, then fails the job).

### Changed

- Latency targets are final (plan D7), measured with the quota path on: router-added p95 time to first byte 25 ms, issuer p95 50 ms. CI checks added p95 under 50 ms.
- New router Spin variables: `quota_store_address` (must be a loopback address), `quota_store_password` (secret), `site_id`, `site_max_in_flight`, and optional `stream_hold_ms`; new key-value store `breaker`. The config requires `router.quotas`; `router.tenants` sets per-tenant limits.
- The local stack and CI run the Collector, Jaeger, Redis and the proxy from `deploy/local/compose.yaml`; Jaeger receives traces through the Collector.
- CI pulls Docker Hub images through `mirror.gcr.io` (images stay pinned by digest), because GitHub's shared runners hit Docker Hub's anonymous pull limit.

### Security

- Two Dependabot alerts for `minimatch` (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4, medium) dismissed as not used: it reaches the repository only at build time through `@spinframework/build-tools` → `@bytecodealliance/jco` → `jco-std`, whose glob shim no component imports, and no outside input reaches it. The fix needs a new major version the build tools do not use. Recheck when `@spinframework/build-tools` updates.

### Known limitations

- Quotas fail open: while the store is unreachable, limits are not enforced. Money will be protected by the budget ledger, which fails closed (M4). Overload that makes the quota call fail has the same effect: on the test machine, with the proxy behind Docker's port proxy, 800 requests a second did that (`docs/results/m3-baseline.md`). The load bands do not prevent it; 0.3.1 refuses Flex and Batch during store failures.
- The whole output cap is charged up front; unused tokens are refunded when the ledger settles real cost (M4).
- Under Spin 4.3.1 a client that disconnects mid-stream is not reported, so its slot is held until `stream_hold_ms` (default 10 minutes).
- Redis failover is documented but not rehearsed: the local stack has one Redis.
- Spin exports no spans for Redis calls, so the quota call's time comes from the router's own `quotaMs` field. The Collector connectors used are alpha.

## [0.2.0] - 2026-12-16

M2, authentication: every chat request carries a short-lived signed token from a new issuer, and every router-to-gateway request is signed, so only known clients reach the router and only routers reach the gateway.

### Added

- Token issuer (Spin, TypeScript): OAuth 2.0 client credentials at `POST /oauth/token`, EdDSA tokens with a 15-minute default lifetime (ADR 0015), public keys at `/.well-known/jwks.json`, hashed client secrets, scopes per client. OpenAPI file `issuer.yaml`.
- Router: bearer token check before the request body is read; 401 `AUTH_REQUIRED` and `TOKEN_INVALID` (with `WWW-Authenticate`), 403 `INSUFFICIENT_SCOPE`, 503 `AUTH_UNAVAILABLE` with `Retry-After`. Tenant from the token; `tenant`, `sub`, `kid`, `jti` on log lines; the token is never logged.
- Router: issuer keys cached in a Spin key-value store, refreshed at most every 30 s once older than `key_cache_fresh_s`, and still used for `key_cache_stale_s` while the issuer is unreachable (ADR 0017).
- Router-to-gateway HMAC signature over method, path and query, request id, time, audience, region and body hash (ADR 0016). The gateway checks the header before reading the body and the signature before looking up the tier, refuses anything else with 401 `ASSERTION_INVALID`, and accepts two keys at once for rotation.
- Request-path schemas are warmed at build time (`warmValidators`, addendum to ADR 0014), which cut the router-added p95 from 26.24 ms to 14.45 ms.
- Development keys and clients generated per checkout (`npm run gen:dev`); none are in the repository.
- `scripts/issuer.sh` to stop, start and rotate the local issuer; runbook sections: get a token, rotate the signing key, issuer down, purge the key cache, warm the cache after a deploy.
- End-to-end proof in CI: forged, expired and wrong-region tokens refused, unsigned gateway calls refused, service through an issuer outage, key rotation without failed requests, and a router with no reachable issuer refusing with 503.
- Load tests carry a token; issuer load test; M2 baseline (`docs/results/m2-baseline.md`): router adds 14.45 ms at p95 (target 25 ms), issuer p95 8.03 ms (target 50 ms).

### Changed

- Chat requests to the router now require a token, and requests to the gateway require the router's signature. Clients of 0.1.0 must fetch a token first.
- New required Spin variables: router `issuer_origin`, `region`, `assertion_key`, `assertion_kid`, `gateway_audience`; gateway `assertion_keys`, `gateway_audience`, `region`; issuer `signing_key`, `signing_kid`.

### Known limitations

- A router that takes traffic before its key cache is filled answers 503 `AUTH_UNAVAILABLE` to requests that arrive while the first key fetch is in flight. Warm each new router with one request before sending it traffic (runbook).
- Revoking a single token before it expires is not supported; tokens are short-lived instead. Removing a signing key takes effect when routers next refresh, or at once after purging their caches.
- The issuer is not traced. Metrics still arrive in M3.
- Secrets are Spin variables; a secret-store variable provider is chosen in M9.

## [0.1.0] - 2026-12-15

M1, walking skeleton: one streamed chat request travels client → edge router → provider gateway → model and back, traced across both apps, with a reason code on every chat response and on the log line that ends each request.

### Added

- Edge router (Spin, TypeScript): `POST /v1/chat/completions` (OpenAI chat-completions subset), five-phase pipeline with stub stages, `/healthz`.
- Provider gateway (Spin, TypeScript): one route per configured tier, the only component that can hold provider keys, streaming passthrough with header, idle and total deadlines.
- Contracts package: request schema, status and reason table, error body, OpenAPI 3.1 files for both apps (generated parts checked in CI), config schemas, prompt-free structured logger.
- Failure handling: every provider or gateway failure becomes a fixed error body or, mid-stream, one SSE error event instead of `[DONE]`; never a silent cut-off stream.
- Config is parsed and validated when each app is built and embedded in it (ADR 0014); an invalid config fails the build instead of failing requests.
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
- A config change needs a rebuild and redeploy of the app (ADR 0014).
- Under Spin 4.3.1 a client that disconnects mid-stream is not reported to the app: the upstream call continues until it ends or the idle timeout fires, and no final log line is written for that request.
- Router log lines carry a `traceId` only when the client sends `traceparent`; gateway lines always do. Join router logs to a trace through the `requestId`.
- Data of any kind, including SSE comments, resets the idle timeout; there is no cap on total stream length yet (M7).

[0.2.0]: https://github.com/DataSparBrian/llm-router/releases/tag/v0.2.0
[0.1.0]: https://github.com/DataSparBrian/llm-router/releases/tag/v0.1.0
