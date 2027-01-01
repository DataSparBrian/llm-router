# Runbook: operations

Everyday work on running regions: looking, tenants, limits, budgets, keys. If something is broken, go to [incidents](incidents.md). The commands are for the [local stack](local.md); elsewhere, use your own addresses, log store and metrics store.

## Metrics

The apps send traces, logs and Spin's own metrics to the OpenTelemetry Collector (`deploy/local/otel-collector.yaml`), which forwards traces to Jaeger and serves Prometheus metrics. Nothing in the apps produces metrics; the Collector derives them from the log lines.

```sh
curl -s localhost:8889/metrics | grep -E '^llm_router_'
```

| Series | What it counts |
|---|---|
| `llm_router_log_events_total{event,reason,lane,quotaFailure,budgetOutcome,ledgerFailure}` | Log lines; `none` where a line has no such field. `event="request_failed",reason="RATE_LIMITED"` is refusals for rate, `reason="LOAD_SHED"` for load, `event="quota_store_unavailable"` failed calls to the quota store, by class in `quotaFailure`; `event="reservation_created"` reservations by `budgetOutcome`, `event="ledger_unavailable"` failed ledger calls by `ledgerFailure` |
| `llm_router_decisions_total{tier,reason,pin,whenFull,cheaperHadRoom,complexityScore}` | Decisions, refusals included; a refusal has `tier="none"` and the refusal as its `reason` |
| `llm_router_tier_outcomes_total{tier_small,tier_large,tier_frontier,tier_economy}` | Decisions, with what happened to each tier. The Collector file lists the tiers by name; add one there when the config gains one |
| `llm_router_tier_breaker_events_total{event,tier,upstreamClass}` | A tier's breaker opening or closing, and the provider failure that opened it |
| `llm_router_attempts_total{event,tier,attempt,upstreamClass}` | The router's calls to the gateway (`event="upstream_started"`) and those that failed before an answer (`event="attempt_failed"`, with the failure's class; `none` when the gateway itself failed) |
| `llm_router_saved_requests_total{tier,reason}` | Whole answers that needed more than one call: `reason="MOVED_AFTER_FAILURE"` came from another tier, any other reason from a repeat on the same tier |
| `llm_router_unbilled_micro_total{tier}` | The most that providers may bill for failed calls no tenant paid for, in micro-units |
| `llm_router_credentials_removed_total{credentialFormat,tier}` | Credentials removed from answers, by format ([credentials in answers](#credentials-in-answers)) |
| `llm_router_quota_call_duration_milliseconds` | Histogram of the router's quota store call (the `quotaMs` field) |
| `llm_router_ledger_call_duration_milliseconds` | Histogram of the router's reserve call(s), once per paid request (the `ledgerMs` field) |
| `llm_router_settle_call_duration_milliseconds` | Histogram of the router's settle call (the `settleMs` field) |
| `traces_span_metrics_*` | Calls and durations of Spin's spans, by span name and service |
| `spin_*` | Spin's own metrics (request count, component memory and CPU) |

In the local stack Spin sends logs within half a second and its own metrics every 5 s, so a count appears a second or two after the request.

### Count refusals and slow calls

Refusals and outages are `llm_router_log_events_total` ([metrics](#metrics)); the cost of the store call is `llm_router_quota_call_duration_milliseconds`. For example, refusals for rate by lane, and the count of store calls over 5 ms:

```sh
curl -s localhost:8889/metrics | grep -E 'llm_router_log_events_total\{.*reason="(RATE_LIMITED|LOAD_SHED|QUOTA_UNAVAILABLE)"'
curl -s localhost:8889/metrics | grep -E 'llm_router_quota_call_duration_milliseconds_bucket\{.*le="5"'
```

### The edge's counters

The edge's counters are in its region's metrics as `llm_router_edge_*`. To see the limit work, count `llm_router_edge_cluster_upstream_rq_active_overflow_total{envoy_cluster_name="router"}`, which rises by one for each request refused at the limit.

## Tenants and limits

Each chat request makes one call to the quota store (Redis, through the Envoy proxy on the same machine; ADR 0018) before it goes to the gateway, and one more to release its slot when it ends. A refusal for rate is 429 `RATE_LIMITED` with `Retry-After`; a refusal for site load is 503 `LOAD_SHED`; a Flex or Batch request while the store is unavailable is 503 `QUOTA_UNAVAILABLE` with `Retry-After: 2`. The response's `Lane` header gives the lane the request ran in. `tests/integration/quota.test.ts` runs every drill below except failover on each CI run.

Each router decides a request's data classes and safety verdict before it chooses a tier, from its tenant's detectors (ADR 0020, ADR 0021). The detectors are compiled into the router when it is built. The optional model check runs after the answer and sends only flags for review (ADR 0022). `tests/integration/classifier.test.ts` runs the exit proof and every drill below on each CI run. The dev stack's classes differ from the example's: `restricted` allows only `small`, and `dev-tenant-open` (baseline `open`: large, economy, small) has a detector for `RSTR-` followed by six digits.

The tenants are in the config each region is built from, so adding, changing or removing one is a new build and a replacement of the routers and the issuer ([deploy](deploy.md#upgrade)).

### Change a tenant's limits

Limits are part of the router's built config (ADR 0014), so a change is a deploy. Add or edit the tenant under `router.quotas.tenants` (any of `requests_per_minute`, `tokens_per_minute`, `max_in_flight_share`; the rest come from `default`), then:

```sh
npm run build:stack -- config/local.yaml
scripts/stack-down.sh && scripts/stack-up.sh && scripts/wait-ready.sh
```

The tenant's buckets in Redis need no change: a lower limit applies from the next request (a bucket never holds more than the new capacity), a higher one fills at the new rate. A tenant that is not an issuer client is refused by `gen:config`, and so is a client whose tenant is not in `router.tenants` with a `host_label` and `regions` (ADR 0031).

### State a tier's capacity

`TIER_MAX_IN_FLIGHT=small:40,large:20 scripts/stack-up.sh` limits how many requests each tier runs at once at the site; the default, empty, sets no limit. A full tier answers 503 `LOAD_SHED`, logged with `whenFull` `refused` and `cheaperHadRoom`. [The router README](../../apps/router/README.md#tier-choice) gives each lane's share.

### Lanes and shares

Of a tier with room for 20, Flex and Batch may use 14, Standard 16, Priority 18 and Reserved all 20. A `LOAD_SHED` with a decision line is the tier (`whenFull` `refused`, or `capacity_skipped` when the quota store was down); one without is the site. Before raising a capacity, check whether requests were refused while a tier that costs no more had room; if so, the tenant can set `when_full: cheaper` instead:

```sh
curl -s localhost:8889/metrics | grep -E 'llm_router_decisions_total\{.*whenFull="refused"'   # compare cheaperHadRoom
```

A tier's slots are in Redis under `site:<site>:tier:<tier>:inflight` and drop to zero when its requests end. One left by a router that stopped mid-request expires by itself.

### Set a floor

`min_tier: <tier>` under `router.tenants.<tenant>` removes every tier with a lower `capability` for that tenant, the free one included, so its simple requests start to cost money: check its budget first. It is a config change, so rebuild and restart as in [change a tenant's limits](#change-a-tenants-limits). A request whose data class allows nothing at or above the floor is 503 `NO_TIER_AT_MIN`.

### Add or change a detector

Edit `router.tenants.<tenant>.detectors` in the config, then `npm run gen:config` and rebuild and redeploy the router. `gen-config` refuses a pattern outside the rule in ADR 0021, and any pattern slower than 2 ms on its 64 KiB test texts. Keyword lists and patterns end up in the router's Wasm file: anyone who can read that file can read them. A tenant's baseline other than the fallback needs at least one data-class detector; `safety_action: block` needs at least one safety detector.

### What the flags mean

`model_flagged` lines carry the classes and safety categories the model raised, with `flagSource: model`. They are for review only: the request was already routed by its detectors, and a flag never changes a tier or refuses a request. A flag says the model's score passed a threshold, not that the text holds that data. `model_checked` is a check that raised nothing. Only configured names are logged; anything else in a reply is dropped and logged as `modelFailure: contract`.

## Tier choice

[The router README](../../apps/router/README.md#tier-choice) has the rules. `tests/integration/decide.test.ts` runs every drill below on each CI run, against the router on 3014.

### Read a decision

Every request that reaches `decide` logs one `route_decided` line; find it by request id:

```sh
grep "\"requestId\":\"$REQUEST_ID\"" .stack/logs/router.log | grep route_decided
```

`tiers` gives every configured tier one outcome (`chosen`, `class`, `below_min`, `unhealthy`, `ranked_lower`, `full`, `downgraded_from`, `downgraded_to`), `reason` says why the chosen one won, and `complexityScore`, `pin` and `whenFull` say what else counted. To see how often each happens to one tier:

```sh
curl -s localhost:8889/metrics | grep -E 'llm_router_tier_outcomes_total\{.*tier_large="(unhealthy|full)"'
```

### Session pins

`pin` on the decision line is `set` (new), `used`, `kept` (the pinned tier was full for this one request), `broken` (`pinBroken` says why, and the session is pinned again to the new tier), `ignored` (the header's value is not allowed) or `error` (the quota store could not answer; the request was served without its pin). Many `broken` with `unhealthy` means a tier is going up and down. Pins expire 30 minutes after their last use; the stored key is a hash, so a session cannot be looked up by its value.

### Check the complexity score against outcomes

`scripts/complexity-report.ts` joins each decision to the end of its request and prints, per complexity score, the share of requests, the tiers used and the output tokens the provider reported (`outputTokens` on `request_completed`). If answers to requests scored 1 are about as long as those scored 2 or more, that speaks for ranking 1 as high; if they match score 0, for leaving it low (ADR 0024, decision 2). It needs real traffic: the mock provider's answers all have one length.

```sh
node scripts/complexity-report.ts .stack/logs/router.log
```

## Budgets

A request on a priced tier reserves its worst-case cost in its region's ledger before it goes to the gateway and settles at the provider's reported usage before its response ends (ADR 0019; [router README](../../apps/router/README.md#budgets)). Budgets are monthly, per tenant, in micro-units (10⁻⁶ of the currency unit), and live in the global ledger's database, not in the built config. `scripts/ledger-upkeep.sh` gives every `dev-tenant-*` a budget of 10¹² when the stack starts. `tests/integration/ledger.test.ts` runs the policies, two regions spending one budget, and every drill below on each CI run.

### Set or raise a budget

```sh
node scripts/ledger-admin.ts budget <tenant> <allowanceMicro> stop
node scripts/ledger-admin.ts budget <tenant> <allowanceMicro> downgrade
node scripts/ledger-admin.ts budget <tenant> <allowanceMicro> overage <capMicro>
```

A new allowance applies to the current month at once. Raising it lets the global ledger grant more; lowering it below what is already granted stops new grants, but slices already granted to regions stay usable until the month ends. `stop` refuses 402 `BUDGET_EXHAUSTED` when nothing is left; `downgrade` moves the request to the costliest allowed tier that still fits (a free tier always fits), with reason `BUDGET_DOWNGRADED`; `overage` keeps granting up to the cap past the allowance. A tenant without a budget is refused 402 and logged `budget_missing`.

### Read spend

```sh
node scripts/ledger-admin.ts spend <tenant>              # global: allowance and what regions were granted
node scripts/ledger-admin.ts spend <tenant> region-a     # one region: its lease, spent and held
```

Add `YYYY-MM` for an earlier month. Spent is settled cost; held is reservations not yet settled.

### Schedule the expiry sweep

A reservation whose settle never arrives (a router that crashed, a settle that timed out) stays held, then is charged in full once its hold time and 60 s of grace have passed. Only the sweep does that, so run it on each regional ledger from the operator's scheduler, about every 30 s (the local stack's `ledger-upkeep` does): `node scripts/ledger-admin.ts expire region-a`. Each call charges at most 500 and prints how many; repeat while it returns 500. A settle that arrives later replaces the full charge with the actual cost.

### Read `unbilledMicro`

A tenant pays nothing for a call that failed before its answer, but the provider may still bill it (ADR 0026). `unbilledMicro` on `attempt_failed` is that call's worst case: the whole input, and output up to the request's limit. It is an upper bound, and usually far too high: a refused connection counts too, though the provider never saw the request. Use `llm_router_unbilled_micro_total` for its trend, and compare it with the provider's invoice before drawing conclusions about money.

## Keys

Where each secret lives, and what changing it does to requests, is in [deploy](deploy.md#secrets).

### Rotate the signing key

Every region has its own issuer and signing key, and its routers trust no other (ADR 0031), so a rotation concerns one region. In the local stack the commands below act on region-a; put `ISSUER_REGION=region-b` in front for the other. The router caches the issuer's public keys (ADR 0017) and refreshes them at most every 30 s, and only once its copy is older than `key_cache_fresh_s`. So publish the next key first and wait at least `key_cache_fresh_s` plus 30 s before signing with it:

```sh
scripts/issuer.sh start current publish-next   # 1. publish .stack/keys/region-a/next.json's public key
sleep 32                                       #    production: key_cache_fresh_s (300 s) + 30 s
scripts/issuer.sh start next                   # 2. sign with next.json
```

Tokens signed with the old key keep working until they expire, because the old key stays published: in this stack `gen-keys.ts` lists it under `issuer.previous_public_keys`; in production, move the old public key there when you switch, with the `region` whose issuer signed with it, and remove it once the longest token lifetime (`max_lifetime_s`) has passed. `tests/integration/auth.test.ts` runs this drill on every CI run.

### Purge the key cache

Use it after removing a key that must stop working at once (a leaked key): the next request fetches the keys again from the issuer.

```sh
scripts/stack-down.sh
rm -f .stack/region-a-auth-keys.db       # the key-value store of region-a's routers
scripts/stack-up.sh && scripts/wait-ready.sh
```

In production, delete the `jwks` entry from the `auth-keys` store instead of the file.

### Rotate a ledger key

Every ledger accepts two keys per caller audience (`caller_keys`, `admin_keys`, as `kid:key,kid:key`; in the global ledger's `caller_keys` each entry starts with the region that holds the key, `region/kid:key`), so a key is rotated without refusing anyone: add the new key to the ledger's accepted keys and redeploy it, move the callers (the routers' `ledger_kid` and `ledger_key`, the regional ledgers' `global_kid` and `global_key`, the operator's `LEDGER_ADMIN_KID` and `LEDGER_ADMIN_KEY`) to the new key, then remove the old one. A caller signing with a key the ledger does not accept is refused 401: the router logs `ledgerFailure` `auth` on every paid request, which fail closed, and the breaker does not open, so the failure stays loud (`scripts/ledger.sh wrong-key` and `right-key` rehearse it). The global ledger also refuses a grant for a region other than the one its key belongs to, with `assertionFailure` `wrong_region`: look for the key under the wrong region in its `caller_keys`.

### Rotate the classifier key

The classifier accepts two keys (`assertion_keys`, `kid:key,kid:key`). Add the new key and redeploy it, move every router's `classifier_kid` and `classifier_key` to it, then remove the old one. A router signing with a key the classifier does not accept is logged `modelFailure` `auth` on every sampled request; the breaker does not open (`scripts/classifier.sh wrong-key` and `right-key` rehearse it).

## Credentials in answers

The gateway app's `output-check` component replaces credentials in answers with `[credential removed]` (ADR 0030). For each format found it logs one `output_redacted` line with `credentialFormat`, `credentials` (how many), `tier` and `requestId`, never the text.

**Add a format:** its name in `packages/contracts/src/output.ts`, its prefix, characters and least length in `packages/output-check/src/formats.ts`, and a sample built at run time in `samples.ts`. The tests then try it at every split point, and `tests/integration/output.test.ts` end to end. It needs a deploy.

**Not caught:** passwords, keys without a known prefix, credentials the model was asked to disguise (spaces, base64), personal data, and payment cards.
