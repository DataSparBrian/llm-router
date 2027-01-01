#!/usr/bin/env bash
# M7 load runs (plan Task 7, Step 1): router-added time to first byte at 1 KiB, streaming, against
# the mock, this checkout ("new") and an earlier release ("old") in turn on one stack, so drift
# falls on both alike:
#   priced, free   the normal path (router-decide's settings)
#   tier-down      the first tier fails all through the run; traffic moves to the next one
#   keyed          new only: every request has an idempotency key of its own
# then, once each, on the routers and providers of the M7 exit proof:
#   killed         the first tier's provider is killed under load and started again
#   frozen         it stops answering but keeps its connections, then goes on
# Needs k6 on PATH, OLD_DIR (a checkout of the earlier release after npm ci), and the stack up as
# for scripts/bench-m6.sh:
#   MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build
#   STACK_TIMEOUTS=production SITE_MAX_IN_FLIGHT=10000 \
#     DECIDE_TIER_MAX_IN_FLIGHT=economy:500,small:500,large:500 \
#     scripts/stack-up.sh && scripts/wait-ready.sh
#   OLD_DIR=../old scripts/bench-m7.sh
#   ROUNDS, RATE, DURATION   default 4 rounds, 50 requests a second, 60s
#   OLD_KEEP_RESIDENT=1      the old build keeps memory between requests too (v0.7.0 did not)
#   FAULT_S                  seconds before, during and after a provider's fault (default 15)
# Summaries: .stack/bench-m7-<round>-<run>-<build>.json. Exits non-zero if a run of the new build
# misses its target (40 ms priced, 25 ms free) or k6's own thresholds.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${OLD_DIR:?set OLD_DIR to a checkout of the release to compare with}"
: "${ROUNDS:=4}"
: "${RATE:=50}"
: "${DURATION:=60s}"
: "${FAULT_S:=15}"
: "${OLD_KEEP_RESIDENT:=}"
: "${OLD_ROUTER_PORT:=3103}"
: "${OLD_GATEWAY_PORT:=3104}"
OLD_DIR="$(cd "$OLD_DIR" && pwd)"
export K6_NO_USAGE_REPORT=true
pids=()
provider_small="" # process id of the first tier's provider

fault() { # model, status (0 clears it)
  curl --silent --fail --output /dev/null -X POST \
    "http://127.0.0.1:$MOCK_PORT/__control/model-fault" -d "{\"model\":\"$1\",\"status\":$2}"
}
clean_up() {
  fault small-model 0 || true
  # Not kill -9: spin up must pass the signal on to the process that serves.
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null && kill -CONT "$pid" || true; done
}
trap clean_up EXIT

wait_for() { # url
  for _ in $(seq 1 240); do
    curl --silent --fail --output /dev/null "$1" && return 0
    sleep 0.5
  done
  echo "no answer from $1" >&2
  exit 1
}

# The old release with its own config format, but this stack's keys, clients and tenants.
build_old() {
  mkdir -p "$OLD_DIR/.stack"
  node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const [old, stack] = process.argv.slice(1);
    const read = (file) => JSON.parse(readFileSync(`${stack}/keys/${file}.json`, "utf8"));
    const { stackConfig } = await import(`${old}/scripts/gen-keys.ts`);
    const retired = { region: "region-a", ...read("region-a/signing").publicJwk };
    const example = readFileSync(`${old}/config/example.yaml`, "utf8");
    const config = stackConfig(example, read("clients"), [retired]);
    writeFileSync(`${old}/.stack/config.yaml`, config);
  ' "$OLD_DIR" "$PWD/$STACK_DIR"
  (cd "$OLD_DIR" && node scripts/gen-config.ts .stack/config.yaml && npm run build)
}

# A copy of a running app: its kept command, with the old build, another port, and for the router
# the old gateway and a breaker store of its own.
start_old() { # name, copied from, app, its port, new port
  local command config="$STACK_DIR/$1-runtime-config.toml"
  if curl --silent --output /dev/null "http://127.0.0.1:$5/healthz"; then
    echo "port $5 is in use" >&2
    exit 1
  fi
  if [[ -f "$STACK_DIR/$2-runtime-config.toml" ]]; then
    rm -f "${STACK_DIR:?}/${1:?}-breaker.db"*
    sed "s#$2-breaker.db#$1-breaker.db#" "$STACK_DIR/$2-runtime-config.toml" >"$config"
    # A release before v0.7.0 reused connections: leave out the setting that M7 added at the end.
    grep -q '^\[outbound_http\]' "$OLD_DIR/apps/$3/runtime-config.toml" ||
      sed -i.bak '/^\[outbound_http\]/,$d' "$config"
  fi
  command="$(sed -e "s#--from $BUILD_DIR/region-a/apps/$3 #--from $OLD_DIR/apps/$3 #" \
    -e "s#--listen 127.0.0.1:$4 #--listen 127.0.0.1:$5 #" \
    -e "s#GATEWAY_ORIGIN=http://127.0.0.1:$GATEWAY_PORT #GATEWAY_ORIGIN=http://127.0.0.1:$OLD_GATEWAY_PORT #" \
    -e "s#$STACK_DIR/$2-runtime-config.toml#$config#" "$STACK_DIR/run/$2.cmd")"
  # Unless asked, without the memory kept between requests, which stack-env.sh sets.
  if [[ -z "$OLD_KEEP_RESIDENT" ]]; then
    command="-u SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT $command"
  fi
  (eval "exec env $command") >"$STACK_DIR/logs/$1.log" 2>&1 &
  pids+=($!)
  wait_for "http://127.0.0.1:$5/healthz"
}

p() { # summary file, statistic
  node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    .metrics.http_req_waiting.values[process.argv[2]].toFixed(2)' "$1" "$2"
}
failed() { # summary file
  node -p 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).metrics;
    `${m.checks.values.fails} failed checks, ${m.dropped_iterations?.values.count ?? 0} dropped`' "$1"
}
load() { # summary name, client, url, further k6 arguments
  local secret client="$2" url="$3" file="$STACK_DIR/bench-m7-$1.json"
  shift 3
  secret="$(node -p "require('./$STACK_DIR/keys/clients.json')['$client']")"
  k6 run --quiet -e ISSUER_URL="http://127.0.0.1:$ISSUER_PORT" -e CLIENT_ID="$client" \
    -e CLIENT_SECRET="$secret" -e TARGET_HOST="$(node scripts/dev-host.ts "$client")" -e RATE="$RATE" -e DURATION="$DURATION" -e PROMPT_BYTES=1024 \
    -e TARGET_URL="$url/v1/chat/completions" -e SUMMARY_FILE="$file" "$@" \
    tests/load/router.k6.js >/dev/null
}

status=0
run() { # round, run, build, client, target, further k6 arguments
  local name="$1-$2-$3" build="$3" client="$4" target="$5" port log since routed file judged=()
  shift 5
  port="$ROUTER_DECIDE_PORT" log=router-decide
  if [[ "$build" == old ]]; then port="$OLD_ROUTER_PORT" log=router-old; fi
  [[ "$build" == old ]] || judged=(-e BASE_P95_MS="$base" -e TARGET_MS="$target")
  since="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  load "$name" "$client" "http://127.0.0.1:$port" "${judged[@]}" "$@" ||
    [[ "$build" == old ]] || status=1
  file="$STACK_DIR/bench-m7-$name.json"
  routed="$(p "$file" 'p(95)')"
  printf '%-18s %8s %8s %6s   %s; %s\n' "$name" "$routed" \
    "$(node -p "($routed - $base).toFixed(2)")" "$target" "$(failed "$file")" \
    "$(node scripts/decide-times.ts "$STACK_DIR/logs/$log.log" "$since")"
}

start_provider() { # port; leaves the process id in $!
  node packages/mock-provider/src/cli.ts --port "$1" >/dev/null 2>&1 &
  pids+=($!)
}
# Load on router-provider while the first tier's provider has a fault in the middle of the run.
provider_fault() { # name, requests a second, signal
  local since loading file="$STACK_DIR/bench-m7-$1.json"
  RATE="$2" DURATION="$((3 * FAULT_S))s" \
    load "$1" dev-client-load "http://127.0.0.1:$ROUTER_PROVIDER_PORT" 2>/dev/null &
  loading=$!
  sleep "$FAULT_S"
  since="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  kill "-$3" "$provider_small"
  sleep "$FAULT_S"
  if [[ "$3" == STOP ]]; then
    kill -CONT "$provider_small"
  else
    start_provider "$PROVIDER_SMALL_PORT"
    provider_small=$!
  fi
  wait "$loading" || true # k6's limits do not judge this run
  echo "$1, $2 requests a second: first byte p99 $(p "$file" 'p(99)') ms, longest" \
    "$(p "$file" max) ms; $(failed "$file"). From the fault on:"
  node scripts/attempt-times.ts "$STACK_DIR/logs/router-provider.log" "$since" | sed 's/^/  /'
}

build_old >"$STACK_DIR/logs/old-build.log" 2>&1 || {
  tail -20 "$STACK_DIR/logs/old-build.log" >&2
  exit 1
}
start_old gateway-old gateway gateway "$GATEWAY_PORT" "$OLD_GATEWAY_PORT"
start_old router-old router-decide router "$ROUTER_DECIDE_PORT" "$OLD_ROUTER_PORT"

printf '%-18s %8s %8s %6s   %s\n' run p95 added target "failures; decisions; calls, median / p95 ms"
for round in $(seq 1 "$ROUNDS"); do
  load "$round-mock" dev-client-load "http://127.0.0.1:$MOCK_PORT" || status=1
  base="$(p "$STACK_DIR/bench-m7-$round-mock.json" 'p(95)')"
  echo "round $round, mock alone: p95 $base ms"
  order="new old"
  ((round % 2 == 1)) || order="old new"
  for build in $order; do run "$round" priced "$build" dev-client-load 40; done
  run "$round" keyed new dev-client-load 40 -e IDEMPOTENCY=1
  for build in $order; do run "$round" free "$build" dev-client-load-free 25; done
  # In the old build the requests that open the breaker fail, and so does one probe every 5 s.
  fault small-model 500
  for build in $order; do
    run "$round" tier-down "$build" dev-client-load 40 -e MAX_FAILED=0.02
  done
  fault small-model 0
  sleep 6 # the breaker's open time, then the next request closes it
done

for port in "$PROVIDER_LARGE_PORT" "$PROVIDER_FRONTIER_PORT" "$PROVIDER_ECONOMY_PORT"; do
  start_provider "$port"
done
start_provider "$PROVIDER_SMALL_PORT"
provider_small=$!
wait_for "http://127.0.0.1:$PROVIDER_SMALL_PORT/__control/stats"
provider_fault killed "$RATE" KILL
sleep 6
provider_fault frozen 10 STOP
echo "summaries: $STACK_DIR/bench-m7-*.json"
exit "$status"
