# Edge router

Spin app (TypeScript) that receives `POST /v1/chat/completions`, validates the request, runs it through the routing pipeline and relays the answer from the provider gateway. It holds no provider credentials and can reach only the gateway, the issuer's key endpoint, the local quota proxy, its region's ledger and its region's classifier (`allowed_outbound_hosts`).

## Pipeline

```mermaid
flowchart LR
  A[gate<br/>admission] --> B[lookups<br/>tenant] --> C[judge<br/>data class] --> D[decide<br/>tier] --> F[budget<br/>reserve] --> E[serve<br/>call gateway, settle]
```

`gate` admits or refuses each request by its lane and quotas (M3, below); `judge` screens its text with the tenant's detectors (M5, below); `decide` chooses the tier (M6, below); `budget` reserves the chosen tier's worst-case cost in the region's ledger (M4, below). `lookups` is still a stub that passes every request (ADR 0012).

## Settings

| Spin variable | Default | Meaning |
|---|---|---|
| `gateway_origin` | required | `scheme://host:port` of the gateway, no path |
| `gateway_headers_timeout_ms` | 12000 | Streaming: wait this long for the gateway's response headers |
| `gateway_idle_timeout_ms` | 50000 | Streaming: end the stream with an error event after this long without data |
| `gateway_total_timeout_ms` | 125000 | `stream:false`: wait this long for the whole answer |
| `gateway_first_content_timeout_ms` | 60000 | Streaming: from the gateway's headers to the start of the answer; then 502 |
| `stream_total_timeout_ms` | 600000 | Streaming: end the stream with an error event this long after the request arrived. At most `stream_hold_ms`, or every request is 500 `CONFIG_INVALID` |
| `retry_window_ms` | 15000 | A failed call may be followed by another only this long after the request arrived (ADR 0026) |
| `issuer_origin` | required | `scheme://host:port` of the token issuer (https, or http to the same machine) |
| `region` | required | This router's region; tokens for another region are refused, and it is signed into each gateway request |
| `host_domain` | required | Hostnames served here are `<host_label>.<region>.<host_domain>` (ADR 0031), such as `example.com`, lower case. Another region's name, or a label that is not the token's tenant's, is 421 `MISDIRECTED_REQUEST` |
| `key_cache_fresh_s` | 300 | Use the cached issuer keys without refreshing for this long (ADR 0017) |
| `key_cache_stale_s` | 86400 | Keep verifying with cached keys this long if the issuer is unreachable; after that, 503 |
| `assertion_key` | required, secret | HMAC key (base64url, at least 32 bytes) that signs each gateway request (ADR 0016) |
| `assertion_kid` | required | Its key id, sent with each signature |
| `gateway_audience` | required | The gateway's name, signed into each request so a signature is valid for one gateway only |
| `quota_store_address` | required | `redis://127.0.0.1:<port>` of the Redis proxy on this machine (ADR 0018); any other host is refused |
| `quota_store_password` | required, secret | The router's password to that proxy (not Redis's) |
| `site_id` | required | This site's name (`[a-z0-9-]{1,32}`); routers of one site share its in-flight count |
| `site_max_in_flight` | required | Requests the site's backends can run at once, stated by the operator; load bands are fractions of it |
| `tier_max_in_flight` | empty | Requests each tier can run at once at this site, as `small:40,large:20`; a tier not listed is unbounded; an unknown tier or bad number is 500 `CONFIG_INVALID` |
| `tier_reserved_share` | 0.1 | Share of each stated capacity that only Reserved may use |
| `tier_held_share` | 0.2 | Share that Standard may not use; at least the Reserved share, at most 0.5 |
| `tier_flex_share` | 0.7 | Share that Flex and Batch may use; at most 1 minus the held share |
| `stream_hold_ms` | 600000 | How long a stream's in-flight slot and reservation last if never released (a client that disconnects) |
| `ledger_origin` | required | `scheme://host:port` of this region's ledger (ADR 0019) |
| `ledger_audience` | ledger | The ledger's audience, signed into each ledger request |
| `ledger_key` | required, secret | HMAC key (base64url, at least 32 bytes) that signs each ledger request |
| `ledger_kid` | required | Its key id |
| `ledger_timeout_ms` | 800 | Wait this long for a reserve; then 503 `BUDGET_UNAVAILABLE`. Keep it 400 above the ledger's `global_timeout_ms` (ADR 0033) |
| `ledger_settle_timeout_ms` | 300 | Wait this long for a settle or cancel before the response ends |
| `classifier_origin` | placeholder | `scheme://host:port` of this region's classifier (ADR 0021); read only when `router.classifier.enabled` |
| `classifier_audience` | classifier | The classifier's audience, signed into each classifier request |
| `classifier_key` | none, secret | HMAC key that signs each classifier request; with the check on and no key, 500 `CONFIG_INVALID` |
| `classifier_kid` | none | Its key id |
| `classifier_timeout_ms` | 500 | The most a model check may add to the end of an answer (ADR 0022) |

Each router timeout must stay above the gateway's matching one, so the gateway reports provider failures before the router gives up on the gateway. Routing configuration (tiers, data classes, fallback class) is generated into `config/router.yaml` by `npm run gen:config`, then validated and embedded when the app is built (ADR 0014); an invalid config fails the build.

## Authentication

Every chat request needs `Authorization: Bearer <token>` from the issuer (`apps/issuer/README.md`). The router checks it after the path and method and before reading the body: missing or malformed is 401 `AUTH_REQUIRED`, a token that fails verification (signature, expiry, issuer, audience, region) is 401 `TOKEN_INVALID`, a token without the `chat` scope is 403 `INSUFFICIENT_SCOPE`, and no usable issuer keys is 503 `AUTH_UNAVAILABLE` with `Retry-After`. The tenant comes from the token, and the log line for each request carries `tenant`, `sub`, `kid` and `jti`, never the token. The issuer's public keys are cached in the `auth-keys` key-value store (`runtime-config.toml` locally); see the runbook for rotation, outages and cache warm-up. Each request to the gateway carries an HMAC signature over its method, path, request id, region and body; the gateway refuses unsigned requests.

## Quotas and lanes

After the token and the body are checked, the `gate` resolves the lane (`x-llm-router-lane`, honoured only with the token scope `lane:<name>`, otherwise Standard) and makes one call to the regional quota store through the local proxy: per-tenant requests and tokens per minute (`router.quotas`, `router.tenants` in the config), the tenant's in-flight cap, and the site's load band (ADR 0011 addendum). A refusal is 429 `RATE_LIMITED` or 503 `LOAD_SHED`, each with `Retry-After`; every response from here on carries `x-llm-router-lane`. If the store cannot be reached, `quota_store_unavailable` is logged and the request is admitted without limits, except lanes listed in `router.quotas.refuse_on_store_failure` (default Flex and Batch), which are refused 503 `QUOTA_UNAVAILABLE` with `Retry-After: 2`; three outages in a row open a circuit breaker (the `breaker` key-value store) that skips the store for 5 s. An admitted request's slot is released when its answer ends.

Two defaults that tenants should know:

- **A request without an output limit is capped at 1,024 tokens** (`router.quotas.default_output_tokens`): the router sets that limit on the request it forwards and charges it against the tenant's tokens per minute. A client that needs longer answers sets `max_tokens` (or `max_completion_tokens`) itself.
- **429 and 503 refusals carry `Retry-After` and are safe to retry.** A client library that honours `Retry-After` waits that long instead of its own backoff, whatever the status code; 429 means the tenant's own limit, 503 `LOAD_SHED` means the site, or the tier chosen for the request, is full.

## Idempotency keys

A client that sends `Idempotency-Key` (1 to 64 characters of `[A-Za-z0-9._-]`, else 400) gets at most one started answer for that key in this region (ADR 0028). The key is claimed in the quota store after the body is read and before admission, for 90 s (`stream: true`) or 150 s, and marked answered just before the first byte.

| A repeat of the key arrives | Reply |
| --- | --- |
| while the first request runs | 409 `IDEMPOTENCY_IN_PROGRESS`, `Retry-After: 5` |
| after its answer started, also if it broke off | 409 `IDEMPOTENCY_ANSWERED`, for 24 h |
| after its claim ran out without a result | 409 `IDEMPOTENCY_UNKNOWN`, for 24 h |
| with another body (compared byte for byte) | 422 `IDEMPOTENCY_KEY_REUSED` |
| after it was refused or failed before an answer | the request runs normally |

The answer is not stored: a client that lost it needs a new key, and pays again. If the store cannot answer, a request with a key is refused 503 `IDEMPOTENCY_UNAVAILABLE` in every lane. The two claim times are fixed and fit the default timeouts; with longer ones, a slow first request can already show as `IDEMPOTENCY_UNKNOWN`, but never runs twice.

## Tier choice

`decide` narrows and orders the tiers in this order (ADRs 0023 to 0025); no step adds one:

1. **Class.** Keep the tiers every one of the request's data classes allows. None left is 503 `NO_ALLOWED_TIER`, which config validation makes unreachable.
2. **Floor.** With `router.tenants.<tenant>.min_tier` set, remove every tier with a lower `capability`, free tiers included. None left is 503 `NO_TIER_AT_MIN`.
3. **Ranking.** Low complexity ranks the cheapest first, by the request's worst-case price (`POLICY_CHEAPEST`); high complexity ranks the most capable first (`POLICY_CAPABLE`). The score counts one point each for 2 KiB of message text, 8 KiB, six messages, and a fenced code block; two points or more is high. A tenant's `prefer` replaces that rule: `cheapest`, `capable`, or a list of tiers tried in its order (`POLICY_TENANT_ORDER`), with the tiers it leaves out ranked after it by the default rule.
4. **Health.** Remove tiers whose breaker is open. If that removes the tier ranked first, only tiers that cost no more for this request remain, plus those the tenant's own `prefer` list names, and the healthy tier the request's session is pinned to (ADR 0025). None left is 503 `NO_HEALTHY_TIER` with `Retry-After: 5`. If the breaker store cannot be read or written, every tier counts as healthy and `health_store_error` is logged.
5. **Session pin.** A client that sends `x-llm-router-session` (1 to 64 of `A-Z a-z 0-9 . _ -`) stays on the tier its session last used, for 30 minutes after each use (`SESSION_PIN`). A complex request can move the pin to a more capable tier. The pin breaks, and a new tier is chosen, when an earlier step removes the pinned tier. Only a hash of the tenant and the value is stored; any other value is ignored.
6. **Capacity.** With `tier_max_in_flight` stated for the chosen tier, Reserved may use all of it, Priority 90%, Standard 80%, Flex and Batch 70% (the default shares, rounded down, at least 1). No room is 503 `LOAD_SHED` with `Retry-After` from 3 to 8 seconds at random. A tenant that sets `when_full: cheaper` is moved instead, only to a tier that costs no more for this request and has room under its Flex limit. When a pinned tier is full, the request takes the normal ranking if that tier costs no more, and the pin stays.

Reserved's own share is small (2 of 20 slots at the default) and every Reserved tenant shares it, so Reserved can still be refused when a tier is completely full.

The pin and the slot take one call to the quota store, made only when the request names a session or the first tier has a stated capacity. If the store cannot answer, `capacity_skipped` is logged, no pin is used, and Flex and Batch are refused 503 `LOAD_SHED` on a tier with a stated capacity; every other request is served uncounted. A budget downgrade moves the slot to the new tier, or is refused `LOAD_SHED` when that tier is full.

Every request that reaches `decide` logs one `route_decided` line. Its `tiers` field gives each configured tier one outcome:

| Outcome | Meaning |
|---|---|
| `chosen` | The tier the request was routed to |
| `class`, `below_min`, `unhealthy` | Removed by step 1, 2 or 4 |
| `ranked_lower` | Usable, but another tier was chosen |
| `full` | Checked, and had no room for the request's lane (or could not be counted because the quota store was down) |
| `downgraded_from`, `downgraded_to` | The two ends of a budget downgrade |

A refused request logs the line too, with the refusal as its `reason`, just before `request_failed`.

By default a simple request therefore goes to a free tier when its class allows one. A tenant that wants a better answer sets `min_tier` or `prefer`.

## Budgets

A provider call that fails before the answer starts may be followed by another (ADR 0026): the same tier once more after 100 to 400 ms (a refused or dropped connection, a 5xx), then one other tier `decide` kept that is healthy, has room and costs no more for this request (also after a 429, a timeout, or a 401 to 404). The client sees nothing of it but the serving tier and reason `MOVED_AFTER_FAILURE`. Until a stream has started, the router holds its chunks and sends no headers. Each failed call is logged as `attempt_failed`; `attempts` on the request's last line counts all calls. The rules are in `src/attempts.ts`, the hold in `src/started.ts`.

After `decide`, the `budget` stage prices the request on the chosen tier (`router.tiers.<tier>.price_in` and `price_out`, micro-units per million tokens): input is the UTF-8 bytes of the messages + 8 per message + `reserve_overhead_tokens`, output the request's cap. A free tier (both prices 0) makes no ledger call. Otherwise it reserves that worst case under a fresh key: `exhausted` with policy `stop`, or no budget, is 402 `BUDGET_EXHAUSTED`; with policy `downgrade` the request moves to the most capable tier `decide` kept that still fits (reason `BUDGET_DOWNGRADED`); a ledger that does not answer within `ledger_timeout_ms` is 503 `BUDGET_UNAVAILABLE` with `Retry-After: 2`, and three such failures open the `ledger` breaker for 5 s. A regional ledger that only failed to get a grant refuses that request the same way, without counting toward the breaker (ADR 0033). Before the response ends (a stream: after its last event, before it closes) the reservation is settled at the provider's reported usage; a stream always asks the provider for usage and removes that chunk unless the client asked for it. An answer that started but reported no usage costs the serving tier's worst case (`usage_missing`). A request that got no answer costs nothing if its last call failed quickly, and the reserved amount if it ended at the `stream:false` total or the first-content limit (ADR 0026). The end-of-request quota call gives back the tokens admission charged but the request did not use.

## Screening

`judge` scans every string a client sends that is forwarded: the message contents joined by newlines, `user` and each `stop` string (not `model`, which the gateway replaces). It first folds full-width ASCII to ASCII and removes invisible and direction characters. The tenant's detectors (`router.tenants.<tenant>.detectors`: keyword phrases, patterns to a strict rule, and the builtins `payment_card`, `iban`, `private_key`, `email`) are compiled when the router is built (ADR 0021), so changing one means rebuilding and redeploying the router; anyone who can read the Wasm file can read them. The request's classes are the tenant's baseline (`baseline_data_class`, default the fallback class) plus each class a detector matched; `decide` keeps the tiers that every class allows (ADR 0020).

What this does and does not do:

- **Text a detector matches never reaches a tier its class forbids**, on any route (first choice, budget downgrade). Data no detector describes, or that is encoded, misspelled or paraphrased, is not recognised: detectors find what they describe. In the M5 spike, rules found about 31% of a synthetic private-data set and about 5% of harmful messages in public sets (`docs/results/m5-spike.md`).
- **64 KiB is a product limit.** Text over `router.max_scan_bytes` (64 KiB, UTF-8, all scanned strings together; about 16,000 tokens) is routed on the fallback class's tiers, logged at `level: warn`, and refused 413 for a `block` tenant. Raising it waits for a 256 KiB measurement, which M5 did not take.
- Text over `router.max_scan_bytes`, a scan past `router.scan_deadline_ms` (50 ms), or an error gets the fallback class's tiers. A tenant whose safety action is `flag` is served and logged then, so **oversized text evades its safety detectors**; a tenant that needs a hard stop sets `safety_action: block`, which refuses that text 413 `TEXT_TOO_LARGE_TO_SCREEN` (or 503 `SCREENING_UNAVAILABLE`, `Retry-After: 2`). A match of a safety detector is 403 `SAFETY_BLOCKED` for a `block` tenant and a logged flag for a `flag` tenant; `off` runs no safety detectors.
- The scan is bounded by the deadline, checked every 1,024 words and before each pattern and builtin. One pattern on one string cannot be interrupted; the build refuses any pattern slower than 2 ms on 64 KiB test texts, but that is a guard measured in Node, not a bound in Spin.
- Scan time per KiB of text: 0.22 ms at the median and 0.44 ms at p95, measured at 64 KiB with 64 detectors (`docs/results/m5-baseline.md`).
- **A tenant's baseline can opt it out of failing closed.** ADR 0007's default is that text which cannot be classified gets the most restricted class. A tenant whose `baseline_data_class` is less restricted than the fallback sends text no detector matches to the baseline's tiers instead. The build requires such a tenant to have at least one data-class detector, but one detector meets that rule, and in the M5 spike rules found about 31% of private data (3.3% of text written to avoid them). Set a less restricted baseline only for traffic whose sensitive data the detectors are known to describe.
- Complexity (`low` or `high`) sets the default order of the tiers (Tier choice, above).

The optional model check (`router.classifier`, off by default) sends a sampled request's scanned texts to the region's classifier after the answer and the settle, before the stream closes, so it never delays the first byte and adds at most `classifier_timeout_ms` to the end (ADR 0022). Its flags are logged (`model_flagged`) for review and never change a tier or refuse a request. Three failures to connect, time out or get an answer open the `classifier` breaker for 5 s.

## Latency target

The p95 time to first byte the router may add over calling the provider directly, at 50 streaming requests per second, with the token check and the quota call on: **25 ms** for a free tier (final since M3, plan D7) and **40 ms** for a priced tier, which also reserves against its budget before the call (ADR 0029; `scripts/bench.sh`'s default `TARGET_MS`, since its runs pay). Settle adds its own time, about 13.5 ms at p95, to the end of a response, not to the first byte. It is checked by `scripts/bench.sh` on a dedicated test machine: `docs/results/m1-baseline.md` (16.43 ms, M1), `docs/results/m2-baseline.md` (14.45 ms, with authentication) and `docs/results/m3-baseline.md` (with quotas, and the arrival rate at which one node reaches the target) and `docs/results/m4-baseline.md` (with budgets: 29.60–30.45 ms priced, 16.37 ms free; one node held 200 requests a second for one tenant) and `docs/results/m5-baseline.md` (with 64 detectors per tenant, 1 KiB prompts: 31.64–32.89 ms priced, 18.18–18.86 ms free) and `docs/results/m6-baseline.md` (with tier choice, health and capacity: 33.79–34.27 ms priced, 20.25–20.52 ms free; with the model check on for 40% of requests, up to 34.65 ms and 21.08 ms) and `docs/results/m7-baseline.md` (with retries: 34.49–34.65 ms priced, 36.35–36.67 ms with an idempotency key, 20.98–21.16 ms free) and `docs/results/m8-baseline.md` (with the output check and a faster start of each request: 27.30–27.86 ms priced, 28.99–29.49 ms with an idempotency key, 16.67–17.03 ms free; one disturbed round took 35.27 ms, 36.53 ms with a key) and `docs/results/m9-baseline.md` (through the region's edge: 27.13–27.25 ms priced, 16.52–16.58 ms free). CI runs a short version on every change (`scripts/ci-load.sh`: three runs of 20 requests a second for 10 s, median added p95 under 50 ms).
