# Runbook: local stack

The local stack is the mock provider, the token issuer, the provider gateway and four edge routers, run under Spin on one machine, with Jaeger for traces. CI runs the same stack (`integration` job). Nothing here talks to a real model.

## Prerequisites

- Node.js 22.18 or later, `npm ci`.
- Spin 4.3.1 on `PATH`. On Linux x86-64: `scripts/install-spin.sh <dir>` (checks the release's SHA-256). Elsewhere, install Spin 4.3.1 from the Spin project's releases.
- Docker, for the containers. The edges use the host's network; Docker Desktop needs "Enable host networking" in its settings for that.
- `openssl`, for the test certificates.

## Start

```sh
npm run gen:dev                                     # dev keys in .stack/keys, then apps/*/config/*.yaml
npm run build:stack                                 # the apps, built once per region, in .stack/build
docker compose -f deploy/local/compose.yaml up -d   # the stores and telemetry, see the second table
scripts/stack-up.sh
scripts/wait-ready.sh                               # waits up to 120 s, exits 1 if anything is not up
```

| Process | Default port | Log |
|---|---|---|
| mock providers of region-a and region-b | 8090, 8095 | `.stack/logs/mock.log`, `mock-b.log` |
| gateway | 3001 | `.stack/logs/gateway.log` |
| router | 3000 | `.stack/logs/router.log` |
| router whose gateway is unreachable | 3002 | `.stack/logs/router-no-gateway.log` |
| router whose trace collector is unreachable | 3003 | `.stack/logs/router-no-collector.log` |
| token issuers of region-a and region-b | 3004, 3017 | `.stack/logs/issuer.log`, `issuer-b.log` |
| router whose issuer is unreachable, own empty key cache | 3005 | `.stack/logs/router-no-issuer.log` |
| regional ledgers, region-a and region-b | 3006, 3007 | `.stack/logs/ledger-a.log`, `ledger-b.log` |
| global ledger | 3008 | `.stack/logs/ledger-global.log` |
| router whose ledger is unreachable | 3009 | `.stack/logs/router-no-ledger.log` |
| region-b router, with its own gateway (3011) and ledger-b | 3010 | `.stack/logs/router-b.log`, `gateway-b.log` |
| router at its own site (`local-decide`) with tier capacities, economy 20 and large 10 | 3014 | `.stack/logs/router-decide.log` |
| router at its own site (`local-provider`), whose gateway (3016) has one provider per tier on 8091 to 8094; they run only during `tests/integration/provider.test.ts` | 3015 | `.stack/logs/router-provider.log` |
| edges of region-a and region-b (HTTPS, started by `stack-up.sh`) | 8443, 8444 | `docker compose -f deploy/local/compose.yaml logs edge-a edge-b` |

Each region has stores and telemetry of its own, and so has the global ledger, which is in no region. They share no container, network or password:

| Container (region-a; region-b adds `-b`, the global ledger `-global`) | region-a | region-b | global ledger |
|---|---|---|---|
| `collector`: OTLP, metrics, health | 4318, 8889, 13133 | 4319, 8890, 13134 | 4320, 8891, 13135 |
| `jaeger` | 16686 | 16687 | 16688 |
| `redis`, reached through `proxy`: calls, admin | 6380, 9901 | 6381, 9905 | none |
| `postgres`, reached through `ledger-db-proxy`: calls, admin | 5433, 9902 | 5434, 9906 | 5435, 9907 |

The commands in this runbook look at region-a, and the drills (`scripts/redis.sh`, and `pg-stop` and `pg-pause` in `scripts/ledger.sh`) break region-a's stores only. A trace ends at the region's own services: the global ledger's part of it is in the global ledger's Jaeger, under the same trace id.

Every port can be changed through the environment before `stack-up.sh`, `wait-ready.sh`, `stack-down.sh` and the tests (`MOCK_PORT`, `GATEWAY_PORT`, `ROUTER_PORT`, `ROUTER_NO_GATEWAY_PORT`, `ROUTER_NO_COLLECTOR_PORT`, `ISSUER_PORT`, `ISSUER_B_PORT`, `ROUTER_NO_ISSUER_PORT`, `LEDGER_A_PORT`, `LEDGER_B_PORT`, `LEDGER_GLOBAL_PORT`, `ROUTER_NO_LEDGER_PORT`, `ROUTER_B_PORT`, `ROUTER_DECIDE_PORT`, `GATEWAY_B_PORT`, `JAEGER_QUERY_PORT`; see `scripts/stack-env.sh`). The stack uses short timeouts so faults show up quickly: gateway headers 1 s, idle 2 s, total 5 s; router headers 2 s, idle 3 s, total 6 s; key cache fresh for 2 s, usable for 45 s (production: 300 s and 86,400 s).

`npm run gen:dev` writes new keys on every run: for each region (`.stack/keys/<region>/`), its issuer's signing key and the next one, two keys for each kind of call between its services and the quota store passwords (`quota.json`, plus the files the containers read from `.stack/redis/<region>` and `.stack/proxy/<region>`); and six clients with their secrets in `.stack/keys/clients.json`: `dev-client-a` (scopes `chat lane:priority`), `dev-client-std` (`chat`), `dev-client-flex` (`chat lane:flex`), `dev-client-burst` (tenant `dev-tenant-burst`, limited to 5 requests per minute) and `dev-client-load` (tenant `dev-tenant-load`, limits the load tests never reach), all in `region-a`, and `dev-client-b` in `region-b`. `.stack` is git-ignored. Rebuild after it (`npm run build:stack`), and restart the containers (`docker compose -f deploy/local/compose.yaml up -d --force-recreate redis proxy`): each region's client list is part of its issuer's built config, and Redis and the proxy read their passwords at start.

The quota store has its own tests: `npm run test:redis` (needs the redis and proxy containers; it waits for the proxy's `/ready`).

## Health checks

```sh
curl -s localhost:3000/healthz    # {"status":"ok"} from the router
curl -s localhost:3001/healthz    # {"status":"ok"} from the gateway
curl -s localhost:3004/healthz    # {"status":"ok"} from the issuer
curl -s localhost:8090/__control/stats   # {"chat_requests":..,"faults_fired":..,"armed":..}
```

The config file is validated when each app is built (ADR 0014), so a running app always has a valid config; edit `config/local.yaml`, then rerun `npm run gen:config` and `npm run build`. `/healthz` does not read Spin variables, so a healthy answer does not prove the origins and timeouts are valid. The router's `/readyz` does, and that it has the issuer's keys; whether the other services answer, only a chat request shows.

## Get a token

```sh
SECRET=$(node -p 'require("./.stack/keys/clients.json")["dev-client-a"]')
TOKEN=$(curl -s localhost:3004/oauth/token -u "dev-client-a:$SECRET" \
  -d grant_type=client_credentials | node -p 'JSON.parse(require("fs").readFileSync(0)).access_token')
ROUTER_HOST=$(node scripts/dev-host.ts dev-client-a)
```

The router answers only on the hostname of the token's tenant in its own region, `<host_label>.<region>.<host_domain>` (ADR 0031). `$ROUTER_HOST` is that name for dev-client-a; without it, every chat request is 421 `MISDIRECTED_REQUEST`. A 421 whose log line (`request_failed`) has a `tenant` means the label is not that tenant's; without a `tenant`, the name is not of this region. The log does not hold the name.

The token lasts 15 minutes (`expires_in` in the answer); clients keep it until then rather than asking per request. A wrong secret is 401 `invalid_client`, logged by the issuer as `request_failed` with status 401; the log never holds the secret or the token.

## Send a request

```sh
curl -sN localhost:3000/v1/chat/completions -H "Host: $ROUTER_HOST" \
  -H "authorization: Bearer $TOKEN" \
  -H 'x-request-id: manual-test-0001' \
  -d '{"messages":[{"role":"user","content":"hello"}],"stream":true}'
```

Expect five `data:` chunks and `data: [DONE]`, with headers `x-request-id`, `x-llm-router-tier: small` and `x-llm-router-reason: POLICY_CHEAPEST` (add `-i` to see them).

## The edges

Each region's edge (Envoy, ADR 0031) decrypts only names of its own region: `auth.<region>.<domain>` goes to the issuer, every other name to one of the region's routers. Region A has two here. Through region A's edge, with the `$SECRET`, `$TOKEN` and `$ROUTER_HOST` from above:

```sh
AT_EDGE_A="--cacert .stack/edge/ca.pem --connect-to ::127.0.0.1:8443"
curl -s $AT_EDGE_A https://auth.region-a.example.com/oauth/token -u "dev-client-a:$SECRET" \
  -d grant_type=client_credentials
curl -sN $AT_EDGE_A https://$ROUTER_HOST/v1/chat/completions -H "authorization: Bearer $TOKEN" \
  -d '{"messages":[{"role":"user","content":"hello"}],"stream":true}'
```

With port 8444 the same requests reach region B's edge, which is set to `wrong_region: forward` in the local stack and passes them on to region A, still encrypted. Region A's edge has the default, `close`.

**A connection for the wrong region** is a DNS mistake. The client sees its connection closed during the TLS handshake. The edge logs `wrong_region` with the other region's name (`target`), what it did (`action`), sizes and duration, never the hostname or the client's address. Correct the DNS entry; `forward` keeps clients working until then, but the region that passes the connection on sees the server name, the client's address, sizes and times.

**A name of no configured region**, or a connection that is not TLS, is closed without a log line. To count them, ask the edge's admin port: `curl -s localhost:9903/stats | grep no_filter_chain_match`.

**`edge_failure` in the edge's log** is a request that got no answer from the router or the issuer. `flags` holds [Envoy's reason](https://www.envoyproxy.io/docs/envoy/latest/configuration/observability/access_log/usage), and `reason` what the client was told (ADR 0034):

| `reason` | Meaning | Look at |
|---|---|---|
| `LOAD_SHED` | The edge has as many open requests as `--max-requests` allows | Why the router's own limits did not refuse first: is the quota store down, or `site_max_in_flight` above the edge's limit? |
| `SITE_UNAVAILABLE` | No router accepts a connection, or the list is empty | The router processes |
| `GATEWAY_UNAVAILABLE` | The router got the request and stopped, or took over 630 s | The router's log for the request id |
| `INVALID_REQUEST` | Not valid HTTP, headers too large, or sent too slowly | The client |

The edge's counters are in its region's metrics as `llm_router_edge_*`. To see the limit work, count `llm_router_edge_cluster_upstream_rq_active_overflow_total{envoy_cluster_name="router"}`, which rises by one for each request refused at the limit.

### Several routers

Region A's edge shares requests over `router` (node 1) and `router-2` (node 2), port 3019, log `.stack/logs/router-2.log` (ADR 0035). To see what the edge thinks of them (`healthy`, `/failed_active_hc` or draining) and how many requests each has open:

```sh
curl -s localhost:9903/clusters | grep -E '^router::.*(health_flags|rq_active)'
```

| To | Run | What clients notice |
|---|---|---|
| Replace a router | `scripts/router-node.sh drain 1`, then `start 1` | Nothing |
| Rehearse a crash | `scripts/router-node.sh stop 1`, then `start 1` | Its open answers are cut off |

`drain` can take as long as the longest open answer, at most 630 s. `start` lists the router once `/readyz` answers 200. If it never does, ask it why: `curl localhost:3000/readyz` says `misconfigured` (an address, limit or key it was started with is missing or not valid) or `no signing keys` (is the issuer up?). A request to a router's own port does not go through the edge, so `drain` does not wait for it.

In a deployment:

- Put the routers on the edge's list with `node scripts/edge-routers.ts <file> <host:port>...`. Write the file with that script also later: the edge notices only a file that is moved into place. Mark a router `<host:port>=draining` before you stop it.
- Give each router its own key-value store file.
- `node scripts/gen-edge.ts` (see its header) writes one region's Envoy configuration. Give the edge its own region's certificate and key only.
- Choose `--max-requests` from memory: plan 33 MB for each open request if the routers and the gateway run on the same machine, and leave room for everything else on it. Set the router's `site_max_in_flight` below it. With 16 GB free, 400 and 300 are a start.
- Only other regions' edges should reach the `--peer-listen` port.
- Envoy reads the certificate at start, so a renewed one needs a new edge: start it beside the old one, move traffic, and let the old one finish its streams (at most 630 s).

## The load mix and its audit

`scripts/mix.sh` sends 20 tenants' requests of every kind through both edges: priced and free, all lanes, three prompt sizes, streamed or not, with sessions, idempotency keys, restricted text and answers that hold a made-up credential. Then `scripts/audit.ts` compares what the client got with the ledgers, the quota store, the providers' own records and every log, and prints one line per broken promise.

```sh
export STACK_MIX=1     # for the stack and the script: a provider per tier, small grants
scripts/stack-up.sh && scripts/wait-ready.sh
RATE=6 DURATION=30s scripts/mix.sh
```

It needs k6 (`scripts/install-k6.sh <dir>`) and ledger databases that were not used without `STACK_MIX`, because large slices from before would leave nobody asking for a grant (`docker compose -f deploy/local/compose.yaml down -v` removes them). `SEED` decides the requests: the same seed, rate and duration send the same ones. The client's record stays in `.stack/mix/requests.jsonl`. An audit takes about 30 s, and after a crash (`--crashed`, see the script) up to two minutes more.

## Faults under load

`scripts/chaos.sh` breaks one part after another under the same mix, repairs it, and compares what happened with what `scripts/chaos-checks.ts` says may happen: which requests are refused and why, and that all is normal again 10 s after the repair. Then it runs the audit. A fault that touched no request fails, unless touching none is the promise.

```sh
export STACK_MIX=1                            # as above
scripts/chaos.sh                              # all 17, about 50 minutes
scripts/chaos.sh provider-killed router-killed
```

The table it prints is also in `.stack/chaos/report.md`, and each fault's requests, steps and findings are in `.stack/chaos/<fault>/`. `RATE`, `BEFORE`, `DURING` and `AFTER` change the load and the seconds of each phase. If you stop it, it repairs what it broke. CI runs five of the faults with shorter phases.

## View a trace by id

Send a `traceparent` with a trace id you choose (32 lowercase hex digits), then look it up:

```sh
TRACE=$(openssl rand -hex 16)
curl -s -o /dev/null localhost:3000/v1/chat/completions \
  -H "Host: $ROUTER_HOST" -H "authorization: Bearer $TOKEN" \
  -H "traceparent: 00-$TRACE-$(openssl rand -hex 8)-01" \
  -d '{"messages":[{"role":"user","content":"hello"}],"stream":true}'
sleep 2
curl -s localhost:16686/api/traces/$TRACE    # JSON; or open http://localhost:16686/trace/$TRACE
```

The trace holds spans from both `llm-router-edge` and `llm-router-gateway`: for each app a server span `POST /...` (with `http.status_code`), a span for the Wasm component (two in the gateway app: `output-check`, then `gateway`), one span per Spin variable read, and a client span `POST` for its outbound call (with `url.full`). Spans carry HTTP status and timing only; reason codes are in the logs.

Joining logs to a trace: gateway log lines always carry the `traceId`, because Spin sends trace context to the gateway. Router log lines carry it only when the client sent `traceparent` (the router cannot see the trace Spin starts for it). Without one, go from the router's `requestId` to the gateway line with the same `requestId`, which has the `traceId`.

```sh
grep "\"traceId\":\"$TRACE\"" .stack/logs/router.log .stack/logs/gateway.log
```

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
| `llm_router_credentials_removed_total{credentialFormat,tier}` | Credentials removed from answers, by format (see "Credentials in answers") |
| `llm_router_quota_call_duration_milliseconds` | Histogram of the router's quota store call (the `quotaMs` field) |
| `llm_router_ledger_call_duration_milliseconds` | Histogram of the router's reserve call(s), once per paid request (the `ledgerMs` field) |
| `llm_router_settle_call_duration_milliseconds` | Histogram of the router's settle call (the `settleMs` field) |
| `traces_span_metrics_*` | Calls and durations of Spin's spans, by span name and service |
| `spin_*` | Spin's own metrics (request count, component memory and CPU) |

In the local stack Spin sends logs within half a second and its own metrics every 5 s, so a count appears a second or two after the request.

## Stop

```sh
scripts/stack-down.sh
docker compose -f deploy/local/compose.yaml down
```

Logs stay in `.stack/logs` until the next `stack-up.sh` overwrites them.

## Tokens and keys

What a refused request looks like: no or malformed `Authorization` is 401 `AUTH_REQUIRED`; a token that fails verification is 401 `TOKEN_INVALID` with `WWW-Authenticate: Bearer realm="llm-router", error="invalid_token"`, and the router log's `authFailure` gives the cause (`expired`, `bad_signature`, `unknown_kid`, `wrong_region`, ...); a token without the `chat` scope is 403 `INSUFFICIENT_SCOPE`. The router never reads the body of a refused request. A call to the gateway that the router did not sign is 401 `ASSERTION_INVALID`, cause in the gateway log's `assertionFailure`.

### Where the secrets are

Each service reads its secrets once, when it starts, from a directory of its own (ADR 0032): `scripts/with-secrets.sh <directory> <name>... -- <command>`. No secret is shared by two regions, except the quota store's password while the local stack has one quota store for both. Every file is named after the Spin variable it fills, which is marked `secret = true` in the service's `spin.toml`. In the local stack the directories are `.stack/secrets/<region>/<service>`, written by `npm run gen:dev`.

A service does not start when a file is missing, empty, or readable by everyone on the machine; the message names the file. To fill a directory from a secret store, use what your platform has for that, such as a store's agent that writes templates, a CSI volume or systemd credentials. Three things to get right:

- Give each service only its own directory, and no region the directory of another.
- Files must not be readable by everyone. Kubernetes mounts secrets with mode 0644 unless you set `defaultMode: 0400`.
- Keep the directory in memory (tmpfs) where the platform allows it.

Spin gets the values in its environment, so the user the service runs as, and the machine's administrator, can read them from the running process.

**To change a secret,** replace the file and restart the service. What that does to requests:

| Secret | Read by | Two at a time? | While it changes |
|---|---|---|---|
| `signing_key` | issuer | Yes | Nothing refused, if you follow the steps below |
| `assertion_key` and `assertion_keys` | router; gateway | Yes | Nothing refused: new key to the gateway, then to the routers, then remove the old one |
| `classifier_key` and `assertion_keys` | router; classifier | Yes | The same order. A mistake costs flags, never requests |
| `ledger_key`, `global_key`, `caller_keys`, `admin_keys` | router, ledgers, operator | Yes | The same order ("Rotate a ledger key") |
| `db_password` | each ledger | No | Paid requests are 503 `BUDGET_UNAVAILABLE` in that region from the change in PostgreSQL until its ledger has restarted; free tiers go on. For the global ledger: nothing, unless a region's slice of a budget runs out in that time |
| `quota_store_password` | router | The proxy can accept two (`downstream_auth_passwords`) | Nothing refused if the proxy accepts both for a while. Otherwise limits are not enforced and Flex and Batch are 503 `QUOTA_UNAVAILABLE` until the routers have restarted |
| `tier_frontier_key` and other provider keys | gateway | If the provider lets two keys be valid | Nothing refused if the old key stays valid until every gateway has restarted. If not, see "A revoked provider key" |

### Rotate the signing key

Every region has its own issuer and signing key, and its routers trust no other (ADR 0031), so a rotation concerns one region. In the local stack the commands below act on region-a; put `ISSUER_REGION=region-b` in front for the other. The router caches the issuer's public keys (ADR 0017) and refreshes them at most every 30 s, and only once its copy is older than `key_cache_fresh_s`. So publish the next key first and wait at least `key_cache_fresh_s` plus 30 s before signing with it:

```sh
scripts/issuer.sh start current publish-next   # 1. publish .stack/keys/region-a/next.json's public key
sleep 32                                       #    production: key_cache_fresh_s (300 s) + 30 s
scripts/issuer.sh start next                   # 2. sign with next.json
```

Tokens signed with the old key keep working until they expire, because the old key stays published: in this stack `gen-keys.ts` lists it under `issuer.previous_public_keys`; in production, move the old public key there when you switch, with the `region` whose issuer signed with it, and remove it once the longest token lifetime (`max_lifetime_s`) has passed. `tests/integration/auth.test.ts` runs this drill on every CI run.

### Issuer down

Routers keep verifying with their cached keys for `key_cache_stale_s` (here 45 s, production 24 h) and log `key_cache_stale` once their copy is older than `key_cache_fresh_s`, and `key_cache_refresh_failed` for each refresh that fails. Clients cannot get new tokens, so traffic continues only as long as their tokens last. Once the cache is older than `key_cache_stale_s`, or for a router that never fetched keys, chat requests are 503 `AUTH_UNAVAILABLE` with `Retry-After: 2`; the router on 3005 shows that state permanently. Restart the issuer with `scripts/issuer.sh start current`; routers pick its keys up on their next refresh.

```sh
scripts/issuer.sh stop
grep -c key_cache_stale .stack/logs/router.log
```

### Purge the key cache

Use it after removing a key that must stop working at once (a leaked key): the next request fetches the keys again from the issuer.

```sh
scripts/stack-down.sh
rm -f .stack/region-a-auth-keys.db       # the key-value store of region-a's routers
scripts/stack-up.sh && scripts/wait-ready.sh
```

In production, delete the `jwks` entry from the `auth-keys` store instead of the file.

### Warm the cache after a deploy

A router with an empty cache fetches the keys on its first chat request, so that request waits for the issuer (at most 2 s). Send one request with a valid token through each new router before moving traffic to it, then check its log for `key_cache_refreshed`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/v1/chat/completions \
  -H "Host: $ROUTER_HOST" -H "authorization: Bearer $TOKEN" \
  -d '{"messages":[{"role":"user","content":"warm-up"}]}'
grep -c key_cache_refreshed .stack/logs/router.log
```

## What each fault looks like

These examples and the curl commands below need a token in `$TOKEN` (see "Get a token"). Arm a fault for the next chat request with `curl -s -X POST localhost:8090/__control/next-fault -d '{"mode":"<mode>"}'`. A fault that does not apply to the next request (for example `stall` on a `stream:false` request) is not used: the mock answers that request with 409, which the client sees as 502 `UPSTREAM_ERROR`, and the fault stays armed (`armed` in `/__control/stats`). Reset with `POST /__control/reset`. Observed on the stack above, 2026-12-15, except the retried modes, which the end-to-end tests check since M7 (timings for `stream:true`):

| Mode | Request | Client sees | Gateway log | Router log | Trace |
|---|---|---|---|---|---|
| `before-first-token`, `drop-before-headers` | either | 200: the router calls the tier again after 100 to 400 ms (ADR 0026) | `request_failed` `UPSTREAM_ERROR` 502, then `request_completed` | `attempt_failed`, then `request_completed` with `attempts` 2 | two gateway calls in one trace |
| `drop-before-content` | `stream:true` | the same | `request_failed` `UPSTREAM_ERROR` 200, then `request_completed` | the same | the same |
| `mid-stream` | `stream:true` | 200, some chunks, then `data: {"error":{"code":"UPSTREAM_ERROR",..}}`, no `[DONE]` | `request_failed` `UPSTREAM_ERROR` 200 | `request_failed` `UPSTREAM_ERROR` 200 | server spans 200, short |
| `stall` | `stream:true` | 200, first chunk, then the error event after the gateway idle timeout (2 s) | `request_failed` `UPSTREAM_ERROR` 200, ~2,030 ms | `request_failed` `UPSTREAM_ERROR` 200, ~2,050 ms | component spans last ~2 s |
| `slow-headers` | either | 502, `UPSTREAM_ERROR` after the gateway headers timeout (1 s) for `stream:true`, or its total timeout (5 s) for `stream:false`; a request that may use another tier gets its answer from there instead | `request_failed` `UPSTREAM_ERROR` 502, ~1,020 ms | `request_failed` `UPSTREAM_ERROR` 502, ~1,040 ms | gateway's client span to the mock has no status; server spans 502, ~1 s |
| `truncated-json` | `stream:false` | 502, `UPSTREAM_ERROR`, never a partial body | `request_failed` `UPSTREAM_ERROR` 502 | `request_failed` `UPSTREAM_ERROR` 502 | server spans 502, short |

Two failures need no fault: a request to the router on 3002 gets 502 `GATEWAY_UNAVAILABLE` (its gateway is unreachable), and a request to the router on 3003 succeeds normally although its traces cannot be exported.

No log line in either app contains prompt or answer text; the end-to-end tests check both on every CI run.

A provider's own error event inside a stream (`data: {"error":...}`) is not relayed: the gateway replaces it with the fixed `UPSTREAM_ERROR` event and logs `request_failed`.

A client that disconnects mid-stream is not reported to the apps under Spin 4.3.1: both log `request_received` and `upstream_started`, then nothing, and the gateway keeps its provider call open until the provider finishes or the idle timeout fires.

## Credentials in answers

The gateway app's `output-check` component replaces credentials in answers with `[credential removed]` (ADR 0030). For each format found it logs one `output_redacted` line with `credentialFormat`, `credentials` (how many), `tier` and `requestId`, never the text.

**A sudden rise** in `llm_router_credentials_removed_total` means one of three things. Take a `requestId` from the lines and look at the router's lines for it, which name the tenant:

- One tenant, many requests: a prompt, document or tool result of theirs holds real credentials and the model repeats them. Tell the tenant to replace those keys: the provider has already seen them.
- One format, many tenants: probably a false alarm. Look for a new kind of text with that prefix, and add it to `ORDINARY` in `packages/output-check/test/samples.ts` as a failing test before changing the format.
- One tier: its model may be making up keys in example code. Harmless, but the examples lose their placeholder.

**Add a format:** its name in `packages/contracts/src/output.ts`, its prefix, characters and least length in `packages/output-check/src/formats.ts`, and a sample built at run time in `samples.ts`. The tests then try it at every split point, and `tests/integration/output.test.ts` end to end. It needs a deploy.

**Not caught:** passwords, keys without a known prefix, credentials the model was asked to disguise (spaces, base64), personal data, and payment cards.

**When the check fails** the client gets 502 `GATEWAY_ERROR`, or an `INTERNAL_ERROR` event if the answer had started, and the gateway app logs `request_failed` `INTERNAL_ERROR`. The tier stays in use, because its provider did nothing wrong. Nobody can switch the check off; to go back, deploy the previous release.

## Quotas and lanes

Each chat request makes one call to the quota store (Redis, through the Envoy proxy on the same machine; ADR 0018) before it goes to the gateway, and one more to release its slot when it ends. A refusal for rate is 429 `RATE_LIMITED` with `Retry-After`; a refusal for site load is 503 `LOAD_SHED`; a Flex or Batch request while the store is unavailable is 503 `QUOTA_UNAVAILABLE` with `Retry-After: 2`. The response's `Lane` header gives the lane the request ran in. `tests/integration/quota.test.ts` runs every drill below except failover on each CI run.

### Change a tenant's limits

Limits are part of the router's built config (ADR 0014), so a change is a deploy. Add or edit the tenant under `router.quotas.tenants` (any of `requests_per_minute`, `tokens_per_minute`, `max_in_flight_share`; the rest come from `default`), then:

```sh
npm run build:stack -- config/local.yaml
scripts/stack-down.sh && scripts/stack-up.sh && scripts/wait-ready.sh
```

The tenant's buckets in Redis need no change: a lower limit applies from the next request (a bucket never holds more than the new capacity), a higher one fills at the new rate. A tenant that is not an issuer client is refused by `gen:config`, and so is a client whose tenant is not in `router.tenants` with a `host_label` and `regions` (ADR 0031).

### A closed idempotency key

A key whose request died stays closed for 24 h (409 `IDEMPOTENCY_UNKNOWN`), because an answer may have been paid for. The client should send a new key; there is no need to touch the store, which holds only hashes. Many `IDEMPOTENCY_UNKNOWN` replies mean that routers die mid-request, or that the store fails between the claim and the answer: look for `quota_store_unavailable` lines.

### State a tier's capacity

`TIER_MAX_IN_FLIGHT=small:40,large:20 scripts/stack-up.sh` limits how many requests each tier runs at once at the site; the default, empty, sets no limit. A full tier answers 503 `LOAD_SHED`, logged with `whenFull` `refused` and `cheaperHadRoom`. The router README's "Tier choice" gives each lane's share.

### Read the metrics

Refusals and outages are `llm_router_log_events_total` (see "Metrics"); the cost of the store call is `llm_router_quota_call_duration_milliseconds`. For example, refusals for rate by lane, and the count of store calls over 5 ms:

```sh
curl -s localhost:8889/metrics | grep -E 'llm_router_log_events_total\{.*reason="(RATE_LIMITED|LOAD_SHED|QUOTA_UNAVAILABLE)"'
curl -s localhost:8889/metrics | grep -E 'llm_router_quota_call_duration_milliseconds_bucket\{.*le="5"'
```

### Redis down

Whether Redis is stopped, frozen or cut off the network, the router admits Reserved, Priority and Standard requests without limits and refuses Flex and Batch with 503 `QUOTA_UNAVAILABLE` (the lanes in `router.quotas.refuse_on_store_failure`; list every lane to fail closed; ADR 0018, amendment 1). Money is guarded by the budget ledger, which fails closed. Either way it logs `quota_store_unavailable` with `quotaFailure` `slow` or `connect`. The proxy bounds each call at 0.25 s. After three such failures the router's breaker opens: it logs `quota_breaker_open` and stops calling the store for 5 s, then lets one request through as a probe every 2 s; the first that succeeds logs `quota_breaker_closed` and limits apply again. Measured on the test machine: about 0.27 s per request while the breaker is closed, 0.015 s once it is open. Rehearse it with:

```sh
scripts/redis.sh stop       # or pause, or black-hole
# send requests; grep -c quota_breaker_open .stack/logs/router.log
scripts/redis.sh repair     # waits until a script runs through the proxy again
```

`scripts/redis.sh wrong-password` shows a defect rather than an outage: requests are admitted (Flex and Batch refused, as above), `quotaFailure` is `auth` on every request, and the breaker never opens, so the failure stays loud until someone fixes the password. Alert on `event="quota_store_unavailable"` by `quotaFailure`, not on the breaker alone.

### Redis failover

Not rehearsed locally (the local stack has a single Redis). In production the proxy points at one endpoint in front of a primary with replicas (a managed service, or Sentinel with a proxy). While the endpoint still points at a node that has become a replica, calls fail with `READONLY`: requests are admitted, `quotaFailure` is `readonly`, and the breaker does not open, because the endpoint moves in seconds. If `readonly` persists, the endpoint has not moved; fix the endpoint. Writes the old primary had not yet replicated are lost, which can briefly let a tenant spend a little more than its limit.

### Proxy down

The router's only route to Redis is the proxy on its own machine, so a stopped proxy looks like Redis down (`quotaFailure` `connect`, refused at once, then the breaker opens); the Spin smoke test checks this with an address nothing listens on. Restart it with `docker compose -f deploy/local/compose.yaml up -d proxy` and check `curl -s localhost:9901/ready`. The proxy, not the router, holds the Redis password; the router has only its password to the proxy.

## Tier choice

The router README's "Tier choice" has the rules. `tests/integration/decide.test.ts` runs every drill below on each CI run, against the router on 3014.

### Read a decision

Every request that reaches `decide` logs one `route_decided` line; find it by request id:

```sh
grep "\"requestId\":\"$REQUEST_ID\"" .stack/logs/router.log | grep route_decided
```

`tiers` gives every configured tier one outcome (`chosen`, `class`, `below_min`, `unhealthy`, `ranked_lower`, `full`, `downgraded_from`, `downgraded_to`), `reason` says why the chosen one won, and `complexityScore`, `pin` and `whenFull` say what else counted. To see how often each happens to one tier:

```sh
curl -s localhost:8889/metrics | grep -E 'llm_router_tier_outcomes_total\{.*tier_large="(unhealthy|full)"'
```

### A tier down

Three requests in a row whose last call to a tier failed (5xx, 429, 401 to 404, a refused connection or a timeout; never another 4xx) open the tier's breaker on that router node, logged once as `tier_breaker_open` with `upstreamClass`. For 5 s the tier's outcome is `unhealthy`; then one request probes it, and a success logs `tier_breaker_closed`. When the tier that ranked first is down, only tiers that cost no more take its traffic, plus those in the tenant's `prefer` list; a session already pinned to a healthy tier stays there. If none is left the answer is 503 `NO_HEALTHY_TIER` with `Retry-After: 5`: with the default order that is what a simple request gets when the free tier is down. Rehearse it by failing one model, then clear it with status 0:

```sh
curl -s -X POST localhost:8090/__control/model-fault -d '{"model":"economy-model","status":500}'
# send requests; grep tier_breaker .stack/logs/router.log
curl -s -X POST localhost:8090/__control/model-fault -d '{"model":"economy-model","status":0}'
```

`gateway_breaker_open` is different: this node cannot reach its gateway. It removes no tier, so fix the gateway or the path to it. `health_store_error` means the node's breaker store cannot be read or written: every tier is treated as healthy, so a failing tier keeps receiving requests until the store is fixed.

### A tier that keeps being retried

A tier can fail many first calls and never open its breaker, because the breaker counts a request's last call to a tier: when the repeat works, that is a success. Clients see only slower answers. Watch the share of first calls that fail:

```
sum by (tier) (rate(llm_router_attempts_total{event="attempt_failed",attempt="1"}[5m]))
  / sum by (tier) (rate(llm_router_attempts_total{event="upstream_started",attempt="1"}[5m]))
```

`upstreamClass` says why: `connect` is a refused or dropped connection, `server` a 5xx. `rate` and `timeout` are never repeated on the same tier; the request moves. If many requests move, `llm_router_saved_requests_total{reason="MOVED_AFTER_FAILURE"}` names the tier now carrying the load: check that it has the capacity. `tests/integration/provider.test.ts` kills providers for real, before and after an answer started, on each CI run.

### A revoked provider key

A provider that refuses the key (401 or 403), the account (402) or the model name (404) logs `attempt_failed` with `upstreamClass` `account`. The request moves at once, and three in a row open the breaker, so the tier's traffic runs elsewhere. It does not recover by itself: each probe fails with `account` again. Put the new key in the tier's `api_key_variable`, restart the gateways, and wait for `tier_breaker_closed`.

### Read `unbilledMicro`

A tenant pays nothing for a call that failed before its answer, but the provider may still bill it (ADR 0026). `unbilledMicro` on `attempt_failed` is that call's worst case: the whole input, and output up to the request's limit. It is an upper bound, and usually far too high: a refused connection counts too, though the provider never saw the request. Use `llm_router_unbilled_micro_total` for its trend, and compare it with the provider's invoice before drawing conclusions about money.

### Lanes and shares

Of a tier with room for 20, Flex and Batch may use 14, Standard 16, Priority 18 and Reserved all 20. A `LOAD_SHED` with a decision line is the tier (`whenFull` `refused`, or `capacity_skipped` when the quota store was down); one without is the site. Before raising a capacity, check whether requests were refused while a tier that costs no more had room; if so, the tenant can set `when_full: cheaper` instead:

```sh
curl -s localhost:8889/metrics | grep -E 'llm_router_decisions_total\{.*whenFull="refused"'   # compare cheaperHadRoom
```

A tier's slots are in Redis under `site:<site>:tier:<tier>:inflight` and drop to zero when its requests end. One left by a router that stopped mid-request expires by itself.

### Check the complexity score against outcomes

`scripts/complexity-report.ts` joins each decision to the end of its request and prints, per complexity score, the share of requests, the tiers used and the output tokens the provider reported (`outputTokens` on `request_completed`). If answers to requests scored 1 are about as long as those scored 2 or more, that speaks for ranking 1 as high; if they match score 0, for leaving it low (ADR 0024, decision 2). It needs real traffic: the mock provider's answers all have one length.

```sh
node scripts/complexity-report.ts .stack/logs/router.log
```

### Session pins

`pin` on the decision line is `set` (new), `used`, `kept` (the pinned tier was full for this one request), `broken` (`pinBroken` says why, and the session is pinned again to the new tier), `ignored` (the header's value is not allowed) or `error` (the quota store could not answer; the request was served without its pin). Many `broken` with `unhealthy` means a tier is going up and down. Pins expire 30 minutes after their last use; the stored key is a hash, so a session cannot be looked up by its value.

### Set a floor

`min_tier: <tier>` under `router.tenants.<tenant>` removes every tier with a lower `capability` for that tenant, the free one included, so its simple requests start to cost money: check its budget first. It is a config change, so rebuild and restart as in "Change a tenant's limits". A request whose data class allows nothing at or above the floor is 503 `NO_TIER_AT_MIN`.

## Budgets

A request on a priced tier reserves its worst-case cost in its region's ledger before it goes to the gateway and settles at the provider's reported usage before its response ends (ADR 0019; `apps/router/README.md`, "Budgets"). Budgets are monthly, per tenant, in micro-units (10⁻⁶ of the currency unit), and live in the global ledger's database, not in the built config. `scripts/ledger-upkeep.sh` gives every `dev-tenant-*` a budget of 10¹² when the stack starts. `tests/integration/ledger.test.ts` runs the policies, two regions spending one budget, and every drill below on each CI run.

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

### Ledger down

A regional ledger that cannot be reached, or cannot reach its database, makes the router refuse paid requests 503 `BUDGET_UNAVAILABLE` with `Retry-After: 2` (fail closed, ADR 0006) and log `ledger_unavailable` with `ledgerFailure` `connect`, `timeout` or `unavailable`. A reserve is bounded by `ledger_timeout_ms` (800 ms); a timed-out one is then cancelled, bounded by `ledger_settle_timeout_ms`. After three failures the router's `ledger` breaker opens (`ledger_breaker_open`) and refuses paid requests at once for 5 s, then probes every 2 s; the first success logs `ledger_breaker_closed`. Free tiers never call the ledger. Settles that fail while the ledger is down leave their reservations to the sweep. Rehearse:

```sh
scripts/ledger.sh stop ledger-a     # or pg-stop, pg-pause
scripts/ledger.sh repair            # restarts what is stopped and waits for both regional ledgers
```

### PostgreSQL down

Each ledger reaches its database through the Envoy proxy on its machine (`ledger-db-proxy`, admin `localhost:9902`), which bounds a stopped or frozen database at 0.5 s; the roles bound each query at 200 ms. To the router this is "ledger down" above, for every region whose database is affected. `scripts/ledger.sh pg-stop` and `pg-pause` rehearse it; `scripts/ledger.sh repair` undoes either.

### Global ledger down

Regions keep serving from the slices they already hold. A reservation that needs more than its region's slice is refused 503 `BUDGET_UNAVAILABLE`; the regional ledger logs `ledger_unavailable` for its call to the global ledger (bounded by `global_timeout_ms`, 400 ms) and asks again on the next reservation that needs more. The router logs `ledgerFailure` `grant`, and no breaker opens, so other tenants are not affected (ADR 0033). Rehearse with `scripts/ledger.sh stop ledger-global` and `start ledger-global`, or `frozen` and `near` for one that accepts connections and never answers.

A short run of these refusals in the first seconds of a month, with the global ledger up, is many tenants asking for their first slice at once; clients that honour `Retry-After` are served. If it lasts, look at the processors of the ledgers' machines.

If the global ledger is far from a region, check both limits: `global_timeout_ms` at least four round trips plus 50 ms, and the router's `ledger_timeout_ms` 400 ms more than that. `scripts/ledger.sh far 100` adds a round trip of 100 ms between region A's ledger and the global one; `near` removes it.

### Another region down

Region A needs nothing of region B. While B is down, A serves everything, also a reservation that needs a new slice, because the global ledger is in no region. Connections for B that arrive at A are closed or fail, as its `wrong_region` setting says. Rehearse with `scripts/region-b.sh stop` and `start`, which stop and start B's edge, services, stores and telemetry.

### Rotate a ledger key

Every ledger accepts two keys per caller audience (`caller_keys`, `admin_keys`, as `kid:key,kid:key`; in the global ledger's `caller_keys` each entry starts with the region that holds the key, `region/kid:key`), so a key is rotated without refusing anyone: add the new key to the ledger's accepted keys and redeploy it, move the callers (the routers' `ledger_kid` and `ledger_key`, the regional ledgers' `global_kid` and `global_key`, the operator's `LEDGER_ADMIN_KID` and `LEDGER_ADMIN_KEY`) to the new key, then remove the old one. A caller signing with a key the ledger does not accept is refused 401: the router logs `ledgerFailure` `auth` on every paid request, which fail closed, and the breaker does not open, so the failure stays loud (`scripts/ledger.sh wrong-key` and `right-key` rehearse it). The global ledger also refuses a grant for a region other than the one its key belongs to, with `assertionFailure` `wrong_region`: look for the key under the wrong region in its `caller_keys`.

## Screening

Each router decides a request's data classes and safety verdict before it chooses a tier, from its tenant's detectors (ADR 0020, ADR 0021). The detectors are compiled into the router when it is built. The optional model check runs after the answer and sends only flags for review (ADR 0022). `tests/integration/classifier.test.ts` runs the exit proof and every drill below on each CI run. The dev stack's classes differ from the example's: `restricted` allows only `small`, and `dev-tenant-open` (baseline `open`: large, economy, small) has a detector for `RSTR-` followed by six digits.

### Add or change a detector

Edit `router.tenants.<tenant>.detectors` in the config, then `npm run gen:config` and rebuild and redeploy the router. `gen-config` refuses a pattern outside the rule in ADR 0021, and any pattern slower than 2 ms on its 64 KiB test texts. Keyword lists and patterns end up in the router's Wasm file: anyone who can read that file can read them. A tenant's baseline other than the fallback needs at least one data-class detector; `safety_action: block` needs at least one safety detector.

### Turn the model check on

1. Run a model server that answers the decision request (`ModelRequest` in `packages/contracts/src/classifier.ts`) on your own network, with request logging off: it receives request text.
2. Deploy a classifier per region with `model_origin`, `model_path`, `assertion_keys` and `region`. Set `classifier.model.checks` (name, the class or category it flags, question, threshold) from labelled data for that model; the example's thresholds are placeholders, and a model's score is not a calibrated probability.
3. Give each router `classifier_origin`, `classifier_kid` and `classifier_key`. Set `router.classifier: { enabled: true, sample_rate: <0 to 1> }` and rebuild the router. With the check on and no key, the router answers `CONFIG_INVALID`.

Each sampled answer ends later by the check's time, at most `classifier_timeout_ms` (500 ms); the first byte is not delayed. Start with a low sample rate and watch `llm_router_model_call_duration_milliseconds`.

### What the flags mean

`model_flagged` lines carry the classes and safety categories the model raised, with `flagSource: model`. They are for review only: the request was already routed by its detectors, and a flag never changes a tier or refuses a request. A flag says the model's score passed a threshold, not that the text holds that data. `model_checked` is a check that raised nothing. Only configured names are logged; anything else in a reply is dropped and logged as `modelFailure: contract`.

### Classifier down

Requests are served on the same tiers. A classifier that cannot be reached is logged `model_unavailable` with `modelFailure` `connect`; one that does not answer within `classifier_timeout_ms`, `timeout`, and each such answer ends that much late. After three, the router's `classifier` breaker opens (`classifier_breaker_open`): no calls for 5 s, then a probe every 2 s; the first success logs `classifier_breaker_closed`. Rehearse:

```sh
scripts/classifier.sh stop      # or pause
scripts/classifier.sh repair
```

### Rotate the classifier key

The classifier accepts two keys (`assertion_keys`, `kid:key,kid:key`). Add the new key and redeploy it, move every router's `classifier_kid` and `classifier_key` to it, then remove the old one. A router signing with a key the classifier does not accept is logged `modelFailure` `auth` on every sampled request; the breaker does not open (`scripts/classifier.sh wrong-key` and `right-key` rehearse it).

## Load test

Needs k6 v2.4.0 on `PATH` (`scripts/install-k6.sh <dir>` installs it on Linux after checking its SHA-256). Start the stack with production timeouts, so slow answers are measured rather than cut off:

```sh
scripts/stack-down.sh
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh            # mock baseline, router, burst, issuer; exit 0 = thresholds met
```

`bench.sh` prints the p95 times to first byte straight to the mock and through the router, and the difference (target 40 ms, since the runs pay; set `TARGET_MS=25` for a free tier); then a burst from `dev-client-burst`, which must be refused with 429 and `Retry-After` in under that target at p95; then reserve and settle straight against the region-a ledger (reserve target 15 ms, `LEDGER_TARGET_MS`; `SKIP_LEDGER=1` skips it, `TENANT_COUNT` spreads it over tenants); then the issuer (target 50 ms). The router runs use `dev-client-load`, whose tenant limits are never reached, so they measure what admission costs, not refusals. `RATE` and `DURATION` change the router runs (default 50 a second for 60 s); `SKIP_ISSUER=1` skips the issuer. To find how far one node goes, raise `SITE_MAX_IN_FLIGHT` before `stack-up.sh` (so the load bands do not shed) and repeat at rising rates. Full summaries are in `.stack/bench-{mock,router,burst,ledger,issuer}.json`. Record results in `docs/results/`.

In this stack the routers reach the proxy through a port Docker publishes, which passes through Docker's own port proxy; every Redis call opens a new connection through it, and under sustained load quota calls fail in bursts, most likely because ports run short (seen from about 35 s into a 400-a-second run; `docs/results/m3-baseline.md`). In production the proxy listens on the router machine's loopback.

### Screening load runs (M5)

`scripts/bench-m5.sh` runs the same router test at 1, 16 and 64 KiB prompts of ordinary prose, for a priced tier (`dev-client-load`) and a free one (`dev-client-load-free`), each tenant with 64 detectors (52 keyword lists of 256 phrases, 8 patterns, the 4 builtins). It prints, per run, the router-added p95 time to first byte (targets at 1 KiB: 40 ms priced, 25 ms free) and the extra delay to the end of the answer, which the model check adds (ADR 0022). The model setting is part of the build: `MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build` for the check off, any rate up to 1 for it on (default 1), then restart the stack. `LABEL` names the summary files so runs with the check off and on are kept apart.

`scripts/bench-m6.sh` measures tier choice at 1 KiB: with and without decide's store call, on a free tier, with the first tier down, with it nearly full, and with a budget downgrade that reserves twice. Its header gives the stack settings it needs. After each run it prints, from the router's log, where the requests went and what each call took (`scripts/decide-times.ts`).

`scripts/bench-m7.sh` compares this checkout with an earlier release in turn on one stack (`OLD_DIR`, a checkout of that release): priced, free, first tier down, and with idempotency keys. Then it kills a provider under load, and freezes one, and prints how long clients waited by outcome and number of provider calls (`scripts/attempt-times.ts`). Time to first byte now ends at the first content, because the router holds the headers until then (ADR 0026).

`scripts/bench-m9.sh` compares three ways into region A on one stack: straight to its router, through its own edge, and through region B's edge, which passes the connection on. The third has no target.

If the first byte is about 40 ms later than the calls in the log explain, check that the router's runtime config has `connection_pooling = false` under `[outbound_http]` (`apps/router/runtime-config.toml` says why).

The compiled detectors are part of the router's Wasm file, and each of these two tenants adds about 46 MB: in the control builds on the test machine the file was 114.6 MB, against 22.8 MB with both tenants cut to one detector (an earlier local check gave 20 to 25 MB per tenant). The build used for the load runs was 111.2 MB. The larger file added about 1 ms to p95 time to first byte, and the router held 759 MiB idle (`docs/results/m5-baseline.md`). Start-up time with many such tenants has not been measured.

CI runs `scripts/ci-load.sh` after the end-to-end tests: the same runs at 20 a second for 10 s against the CI stack, three times. A run with errors or dropped requests fails the job at once; latency is judged on the median of the three runs (`scripts/ci-load-median.ts`): router-added p95 and the burst test's 429 p95, each under 50 ms. One run's p95 is only its tenth-worst request, so a single slow run on a shared runner does not fail the job.

Shared runners also differ in speed: the same commit has given a median of 56.49 ms on one and 32.75 ms on another. When the 50 ms target is missed, `scripts/ci-load-compare.sh` builds the base commit's router (`HEAD^`, main before the change), starts it beside the changed one and loads the two in turn, three times each. The job then fails only if the change's median added p95 or 429 p95 is more than 1.25 times the base's, or if the base cannot be built with the change's config. It adds about 4 minutes. A slowdown under a quarter passes on a slow runner, so the SLO is still judged on the test machine, never in CI.

### Memory kept between requests

Spin gives every request a fresh instance and, by default, hands all but 2 MB of its memory back to the system afterwards, so the next request pays to get it again. `SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT` (bytes) raises that amount. `scripts/stack-env.sh` sets 10 MB for every app; set the same in your own deployment, for the router, gateway and ledger.

On a shared 4-core cloud machine at 8 requests a second, 10 MB took the median time to first byte of a priced request from 57.2 to 52.8 ms and the p95 from 67.4 to 57.8 ms (medians of five runs each, in turn). Runs of the same build differed by up to 12 ms there, so it could not tell 8, 10 and 16 MB apart.

It costs memory. Spin fills the whole kept amount for each slot, and a slot stays full until the app restarts, which keeps memory near its peak after a busy spell. Plan for about 11 MB for each request open at the busiest moment, in the router and again in each of the gateway app's two components. With 561 streams open at once, measured before the gateway app had its output check:

| App | Peak, default | Peak, 10 MB | A few seconds after, default | A few seconds after, 10 MB |
| --- | --- | --- | --- | --- |
| Router | 5.5 GB | 6.0 GB | 1.5 GB | 6.0 GB |
| Gateway | 3.9 GB | 5.9 GB | 1.5 GB | 5.9 GB |
| Ledger | 0.2 GB | 0.2 GB | 0.1 GB | 0.2 GB |

With the output check, on the test machine with 400 streams open and 10 MB kept, the gateway app peaked at 8.4 GB instead of 4.3 GB, and the router at 4.6 GB (`docs/results/m8-baseline.md`).

At 16 MB, 200 streams already took 3.5 GB in the router, against 2.3 GB at 10 MB; 500 would need about 8.6 GB (estimated). On a small machine, lower the value or the site's `max_in_flight`.

The variable is in Spin 4.3.1's source but not in its help, and Spin ignores a name it does not know. After a Spin upgrade, check that it still works: the app's memory should stay up after a burst.

### Detectors and the router's size

The router build refuses a Wasm file larger than `router.max_wasm_mb` (default 150, a placeholder until start-up time is measured against tenant count, which M5 did not do) and names the size. Detectors move out of the router, in a new ADR superseding ADR 0021's decision 1, when either holds: the limit is reached with the detectors tenants need, or start-up p95 passes a target, still to be set from that measurement.
