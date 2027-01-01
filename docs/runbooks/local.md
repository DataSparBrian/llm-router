# Runbook: local stack

The local stack is the mock provider, the token issuer, the provider gateway and four edge routers, run under Spin on one machine, with Jaeger for traces. CI runs the same stack (`integration` job). Nothing here talks to a real model.

Running it elsewhere: [deploy](deploy.md), [operations](operations.md) and [incidents](incidents.md).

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

### What a refused token looks like

What a refused request looks like: no or malformed `Authorization` is 401 `AUTH_REQUIRED`; a token that fails verification is 401 `TOKEN_INVALID` with `WWW-Authenticate: Bearer realm="llm-router", error="invalid_token"`, and the router log's `authFailure` gives the cause (`expired`, `bad_signature`, `unknown_kid`, `wrong_region`, ...); a token without the `chat` scope is 403 `INSUFFICIENT_SCOPE`. The router never reads the body of a refused request. A call to the gateway that the router did not sign is 401 `ASSERTION_INVALID`, cause in the gateway log's `assertionFailure`.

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

## Stop

```sh
scripts/stack-down.sh
docker compose -f deploy/local/compose.yaml down
```

Logs stay in `.stack/logs` until the next `stack-up.sh` overwrites them.

## What each fault looks like

These examples and the curl commands below need a token in `$TOKEN` ([get a token](#get-a-token)). Arm a fault for the next chat request with `curl -s -X POST localhost:8090/__control/next-fault -d '{"mode":"<mode>"}'`. A fault that does not apply to the next request (for example `stall` on a `stream:false` request) is not used: the mock answers that request with 409, which the client sees as 502 `UPSTREAM_ERROR`, and the fault stays armed (`armed` in `/__control/stats`). Reset with `POST /__control/reset`. Observed on the stack above, 2026-12-15, except the retried modes, which the end-to-end tests check since M7 (timings for `stream:true`):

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

## Load test

Needs k6 v2.4.0 on `PATH` (`scripts/install-k6.sh <dir>` installs it on Linux after checking its SHA-256). Start the stack with production timeouts, so slow answers are measured rather than cut off:

```sh
scripts/stack-down.sh
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh            # mock baseline, router, burst, issuer; exit 0 = thresholds met
```

`bench.sh` prints the p95 times to first byte straight to the mock and through the router, and the difference (target 40 ms, since the runs pay; set `TARGET_MS=25` for a free tier); then a burst from `dev-client-burst`, which must be refused with 429 and `Retry-After` in under that target at p95; then reserve and settle straight against the region-a ledger (reserve target 15 ms, `LEDGER_TARGET_MS`; `SKIP_LEDGER=1` skips it, `TENANT_COUNT` spreads it over tenants); then the issuer (target 50 ms). The router runs use `dev-client-load`, whose tenant limits are never reached, so they measure what admission costs, not refusals. `RATE` and `DURATION` change the router runs (default 50 a second for 60 s); `SKIP_ISSUER=1` skips the issuer. To find how far one node goes, raise `SITE_MAX_IN_FLIGHT` before `stack-up.sh` (so the load bands do not shed) and repeat at rising rates. Full summaries are in `.stack/bench-{mock,router,burst,ledger,issuer}.json`. Record results in `docs/results/`.

In this stack the routers reach the proxy through a port Docker publishes, which passes through Docker's own port proxy; every Redis call opens a new connection through it, and under sustained load quota calls fail in bursts, most likely because ports run short (seen from about 35 s into a 400-a-second run; `docs/results/m3-baseline.md`). In production the proxy listens on the router machine's loopback.

### Load runs per milestone

`scripts/bench-m5.sh` runs the same router test at 1, 16 and 64 KiB prompts of ordinary prose, for a priced tier (`dev-client-load`) and a free one (`dev-client-load-free`), each tenant with 64 detectors (52 keyword lists of 256 phrases, 8 patterns, the 4 builtins). It prints, per run, the router-added p95 time to first byte (targets at 1 KiB: 40 ms priced, 25 ms free) and the extra delay to the end of the answer, which the model check adds (ADR 0022). The model setting is part of the build: `MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build` for the check off, any rate up to 1 for it on (default 1), then restart the stack. `LABEL` names the summary files so runs with the check off and on are kept apart.

`scripts/bench-m6.sh` measures tier choice at 1 KiB: with and without decide's store call, on a free tier, with the first tier down, with it nearly full, and with a budget downgrade that reserves twice. Its header gives the stack settings it needs. After each run it prints, from the router's log, where the requests went and what each call took (`scripts/decide-times.ts`).

`scripts/bench-m7.sh` compares this checkout with an earlier release in turn on one stack (`OLD_DIR`, a checkout of that release): priced, free, first tier down, and with idempotency keys. Then it kills a provider under load, and freezes one, and prints how long clients waited by outcome and number of provider calls (`scripts/attempt-times.ts`). Time to first byte now ends at the first content, because the router holds the headers until then (ADR 0026).

`scripts/bench-m9.sh` compares three ways into region A on one stack: straight to its router, through its own edge, and through region B's edge, which passes the connection on. The third has no target.

For M10, with `STACK_MIX=1`: `scripts/limits.sh rise` raises the rate of the load mix until it is no longer held, and `scripts/limits.sh overload` then sends two and four times as much. `scripts/endurance.sh` runs the mix for an hour and compares the time per request and the memory of every part at its start and end. `scripts/startup-time.sh` times a router's start with up to four tenants that have the largest detector set, and `scripts/bench-m10-rest.sh` measures new connections, 256 KiB prompts, and an idempotency key while the first tier is down. Each header says which stack settings it needs.

If the first byte is about 40 ms later than the calls in the log explain, check that the router's runtime config has `connection_pooling = false` under `[outbound_http]` (`apps/router/runtime-config.toml` says why).

The compiled detectors are part of the router's Wasm file, and each of these two tenants adds about 46 MB: in the control builds on the test machine the file was 114.6 MB, against 22.8 MB with both tenants cut to one detector (an earlier local check gave 20 to 25 MB per tenant). The build used for the load runs was 111.2 MB. The larger file added about 1 ms to p95 time to first byte, and the router held 759 MiB idle (`docs/results/m5-baseline.md`). Start-up time with many such tenants has not been measured.

CI runs `scripts/ci-load.sh` after the end-to-end tests: the same runs at 20 a second for 10 s against the CI stack, three times. A run with errors or dropped requests fails the job at once; latency is judged on the median of the three runs (`scripts/ci-load-median.ts`): router-added p95 and the burst test's 429 p95, each under 50 ms. One run's p95 is only its tenth-worst request, so a single slow run on a shared runner does not fail the job.

Shared runners also differ in speed: the same commit has given a median of 56.49 ms on one and 32.75 ms on another. When the 50 ms target is missed, `scripts/ci-load-compare.sh` builds the base commit's router (`HEAD^`, main before the change), starts it beside the changed one and loads the two in turn, three times each. The job then fails only if the change's median added p95 or 429 p95 is more than 1.25 times the base's, or if the base cannot be built with the change's config. It adds about 4 minutes. A slowdown under a quarter passes on a slow runner, so the SLO is still judged on the test machine, never in CI.
