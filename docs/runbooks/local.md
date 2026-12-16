# Runbook: local stack

The local stack is the mock provider, the provider gateway and three edge routers, run under Spin on one machine, with Jaeger for traces. CI runs the same stack (`integration` job). Nothing here talks to a real model.

## Prerequisites

- Node.js 22.18 or later, `npm ci`.
- Spin 4.3.1 on `PATH`. On Linux x86-64: `scripts/install-spin.sh <dir>` (checks the release's SHA-256). Elsewhere, install Spin 4.3.1 from the Spin project's releases.
- Docker, for Jaeger.

## Start

```sh
npm run gen:config                                  # writes apps/*/config/*.yaml from config/example.yaml
npm run build                                       # builds both Wasm components
docker compose -f deploy/local/compose.yaml up -d   # Jaeger: OTLP 4318, UI and API 16686
scripts/stack-up.sh
scripts/wait-ready.sh                               # waits up to 60 s, exits 1 if anything is not up
```

| Process | Default port | Log |
|---|---|---|
| mock provider | 8090 | `.stack/logs/mock.log` |
| gateway | 3001 | `.stack/logs/gateway.log` |
| router | 3000 | `.stack/logs/router.log` |
| router whose gateway is unreachable | 3002 | `.stack/logs/router-no-gateway.log` |
| router whose trace collector is unreachable | 3003 | `.stack/logs/router-no-collector.log` |

Every port can be changed through the environment before `stack-up.sh`, `wait-ready.sh`, `stack-down.sh` and the tests (`MOCK_PORT`, `GATEWAY_PORT`, `ROUTER_PORT`, `ROUTER_NO_GATEWAY_PORT`, `ROUTER_NO_COLLECTOR_PORT`, `JAEGER_QUERY_PORT`; see `scripts/stack-env.sh`). The stack uses short timeouts so faults show up quickly: gateway headers 1 s, idle 2 s, total 5 s; router headers 2 s, idle 3 s, total 6 s.

## Health checks

```sh
curl -s localhost:3000/healthz    # {"status":"ok"} from the router
curl -s localhost:3001/healthz    # {"status":"ok"} from the gateway
curl -s localhost:8090/__control/stats   # {"chat_requests":..,"faults_fired":..,"armed":..}
```

The config file is validated when each app is built (ADR 0014), so a running app always has a valid config; edit `config/local.yaml`, then rerun `npm run gen:config` and `npm run build`. `/healthz` does not read Spin variables, so a healthy answer does not prove the origins and timeouts are valid; a chat request does.

## Send a request

```sh
curl -sN localhost:3000/v1/chat/completions \
  -H 'x-request-id: manual-test-0001' \
  -d '{"messages":[{"role":"user","content":"hello"}],"stream":true}'
```

Expect five `data:` chunks and `data: [DONE]`, with headers `x-request-id`, `x-llm-router-tier: small` and `x-llm-router-reason: STUB_DEFAULT_TIER` (add `-i` to see them).

## View a trace by id

Send a `traceparent` with a trace id you choose (32 lowercase hex digits), then look it up:

```sh
TRACE=$(openssl rand -hex 16)
curl -s -o /dev/null localhost:3000/v1/chat/completions \
  -H "traceparent: 00-$TRACE-$(openssl rand -hex 8)-01" \
  -d '{"messages":[{"role":"user","content":"hello"}],"stream":true}'
sleep 2
curl -s localhost:16686/api/traces/$TRACE    # JSON; or open http://localhost:16686/trace/$TRACE
```

The trace holds spans from both `llm-router-edge` and `llm-router-gateway`: for each app a server span `POST /...` (with `http.status_code`), a span for the Wasm component, one span per Spin variable read, and a client span `POST` for its outbound call (with `url.full`). Spans carry HTTP status and timing only; reason codes are in the logs.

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

Arm a fault for the next chat request with `curl -s -X POST localhost:8090/__control/next-fault -d '{"mode":"<mode>"}'`. A fault that does not apply to the next request (for example `stall` on a `stream:false` request) is not used: the mock answers that request with 409, which the client sees as 502 `UPSTREAM_ERROR`, and the fault stays armed (`armed` in `/__control/stats`). Reset with `POST /__control/reset`. Observed on the stack above, 2026-12-15 (timings for `stream:true`):

| Mode | Request | Client sees | Gateway log | Router log | Trace |
|---|---|---|---|---|---|
| `before-first-token` | either | 502, `UPSTREAM_ERROR` | `request_failed` `UPSTREAM_ERROR` 502 | `request_failed` `UPSTREAM_ERROR` 502 | server spans 502, short |
| `mid-stream` | `stream:true` | 200, some chunks, then `data: {"error":{"code":"UPSTREAM_ERROR",..}}`, no `[DONE]` | `request_failed` `UPSTREAM_ERROR` 200 | `request_failed` `UPSTREAM_ERROR` 200 | server spans 200, short |
| `stall` | `stream:true` | 200, first chunk, then the error event after the gateway idle timeout (2 s) | `request_failed` `UPSTREAM_ERROR` 200, ~2,030 ms | `request_failed` `UPSTREAM_ERROR` 200, ~2,050 ms | component spans last ~2 s |
| `slow-headers` | either | 502, `UPSTREAM_ERROR` after the gateway headers timeout (1 s) for `stream:true`, or its total timeout (5 s) for `stream:false` | `request_failed` `UPSTREAM_ERROR` 502, ~1,020 ms | `request_failed` `UPSTREAM_ERROR` 502, ~1,040 ms | gateway's client span to the mock has no status; server spans 502, ~1 s |
| `truncated-json` | `stream:false` | 502, `UPSTREAM_ERROR`, never a partial body | `request_failed` `UPSTREAM_ERROR` 502 | `request_failed` `UPSTREAM_ERROR` 502 | server spans 502, short |

Two failures need no fault: a request to the router on 3002 gets 502 `GATEWAY_UNAVAILABLE` (its gateway is unreachable), and a request to the router on 3003 succeeds normally although its traces cannot be exported.

No log line in either app contains prompt or answer text; the end-to-end tests check both on every CI run.

A provider's own error event inside a stream (`data: {"error":...}`) is not relayed: the gateway replaces it with the fixed `UPSTREAM_ERROR` event and logs `request_failed`.

A client that disconnects mid-stream is not reported to the apps under Spin 4.3.1: both log `request_received` and `upstream_started`, then nothing, and the gateway keeps its provider call open until the provider finishes or the idle timeout fires.

## Load test

Needs k6 v2.4.0 on `PATH`. Start the stack with production timeouts, so slow answers are measured rather than cut off:

```sh
scripts/stack-down.sh
STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
scripts/bench.sh            # baseline to the mock, then through the router; exit 0 = thresholds met
```

`bench.sh` prints both p95 times to first byte and the difference; full summaries are in `.stack/bench-mock.json` and `.stack/bench-router.json`. Record results in `docs/results/`.
