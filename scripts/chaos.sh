#!/usr/bin/env bash
# Breaks one part after another of the running local stack under the load mix, and checks that each
# fault did what was expected and no more, and that every promise held (M10 plan, Task 4).
#   scripts/chaos.sh [fault...]      without one: all of them, listed below
# Start the stack with STACK_MIX=1, and keep it set for this script. The expectations are in
# scripts/chaos-checks.ts. Settings: RATE (5 a second), BEFORE, DURING and AFTER (30, 30 and 60 s).
# BEFORE needs 60 requests, so that every kind is sent once before the fault.
# The results table: .stack/chaos/report.md. Each fault's records: .stack/chaos/<fault>/.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
[[ -n "$STACK_MIX" ]] || { echo "start the stack and this script with STACK_MIX=1" >&2 && exit 2; }

ALL=(quota-frozen ledger-db-frozen ledger-stopped global-stopped global-frozen issuer-stopped
  issuer-stopped-empty-router provider-killed provider-frozen classifier-frozen collector-stopped
  router-killed gateway-killed router-drained region-b-stopped quota-frozen-provider-killed global-far)
RATE="${RATE:-5}"
BEFORE="${BEFORE:-30}"
DURING="${DURING:-30}"
AFTER="${AFTER:-60}"
REPAIR_S=15 # the longest repair: region B's

out="$STACK_DIR/chaos"
compose=(docker compose -f deploy/local/compose.yaml)
now() { date -u +%FT%T.%3NZ; }

# `spin up` serves from a child process, so a signal goes to the whole tree.
tree() {
  local child
  echo "$1"
  for child in $(pgrep -P "$1"); do tree "$child"; done
}
signal() { kill "-$1" $(tree "$(cat "$STACK_DIR/pids/$2.pid")"); } # signal, process
answers() { curl --silent --fail --max-time 1 --output /dev/null "$1"; }
start_process() { # name, its health address; with the command that scripts/stack-up.sh kept
  (eval "exec $(cat "$STACK_DIR/run/$1.cmd")") >>"$STACK_DIR/logs/$1.log" 2>&1 &
  echo $! >"$STACK_DIR/pids/$1.pid"
  for _ in $(seq 1 300); do
    answers "$2" && return 0
    sleep 0.1
  done
  echo "$1 did not start" >&2
  return 1
}
small_provider="http://127.0.0.1:$PROVIDER_SMALL_PORT/__control/stats"
# Answers that take seconds, so that some are open when a process is killed or drained.
pace() { # pause between two pieces in ms; 0: the usual one
  local port
  for port in "$PROVIDER_SMALL_PORT" "$PROVIDER_LARGE_PORT" "$PROVIDER_FRONTIER_PORT" "$PROVIDER_ECONOMY_PORT"; do
    curl --silent --fail --data "$([[ "$1" == 0 ]] && echo '{}' || echo "{\"gapMs\":$1}")" \
      "http://127.0.0.1:$port/__control/pace"
  done
}
router_2_listed() { grep -q "$ROUTER_2_PORT" "$STACK_DIR/edge/region-a/routers.json"; }
redis_state() { docker inspect -f '{{.State.Status}}' "$("${compose[@]}" ps -aq "$1")"; }

# Per fault: what to prepare before the load, how to break it, a check that it is broken, how to
# repair it (returns once the part itself runs again), and what to undo after the load.
prepare() {
  case "$1" in
    global-frozen) scripts/ledger.sh far 0 ;;
    global-far) scripts/ledger.sh far 100 ;;
    router-killed | gateway-killed | router-drained) pace 400 ;;
  esac
}
break_it() {
  case "$1" in
    quota-frozen) scripts/redis.sh pause ;;
    ledger-db-frozen) scripts/ledger.sh pg-pause ;;
    ledger-stopped) scripts/ledger.sh stop ledger-a ;;
    global-stopped) scripts/ledger.sh stop ledger-global ;;
    global-frozen) signal STOP relay ;;
    issuer-stopped) scripts/issuer.sh stop ;;
    issuer-stopped-empty-router)
      scripts/issuer.sh stop
      scripts/router-node.sh drain 2
      rm -f "$STACK_DIR/router-2-auth-keys.db"
      scripts/router-node.sh start 2 &
      ;;
    provider-killed) signal TERM mock-small ;;
    provider-frozen) signal STOP mock-small ;;
    classifier-frozen) scripts/classifier.sh pause ;;
    collector-stopped) "${compose[@]}" stop -t 0 collector ;;
    router-killed) signal KILL router-2 ;;
    gateway-killed) signal KILL gateway ;;
    router-drained) scripts/router-node.sh drain 2 ;;
    region-b-stopped) scripts/region-b.sh stop ;;
    quota-frozen-provider-killed) break_it quota-frozen && break_it provider-killed ;;
    global-far) ;;
  esac
}
in_place() {
  case "$1" in
    quota-frozen) [[ "$(redis_state redis)" == paused ]] ;;
    ledger-db-frozen) [[ "$(redis_state postgres)" == paused ]] ;;
    ledger-stopped) ! answers "http://127.0.0.1:$LEDGER_A_PORT/healthz" ;;
    global-stopped) ! answers "http://127.0.0.1:$LEDGER_GLOBAL_PORT/healthz" ;;
    global-frozen) ! answers "http://127.0.0.1:$LEDGER_RELAY_PORT/healthz" ;;
    issuer-stopped) ! answers "http://127.0.0.1:$ISSUER_PORT/healthz" ;;
    issuer-stopped-empty-router)
      in_place issuer-stopped && answers "http://127.0.0.1:$ROUTER_2_PORT/healthz" &&
        ! answers "http://127.0.0.1:$ROUTER_2_PORT/readyz" && ! router_2_listed
      ;;
    provider-killed | provider-frozen) ! answers "$small_provider" ;;
    classifier-frozen) ! answers "http://127.0.0.1:$CLASSIFIER_A_PORT/healthz" ;;
    collector-stopped) ! answers "http://127.0.0.1:$COLLECTOR_HEALTH_PORT/" ;;
    router-killed) ! answers "http://127.0.0.1:$ROUTER_2_PORT/healthz" && router_2_listed ;;
    gateway-killed) ! answers "http://127.0.0.1:$GATEWAY_PORT/healthz" ;;
    router-drained) ! answers "http://127.0.0.1:$ROUTER_2_PORT/healthz" && ! router_2_listed ;;
    region-b-stopped) ! answers "http://127.0.0.1:$ROUTER_B_PORT/healthz" ;;
    quota-frozen-provider-killed) in_place quota-frozen && in_place provider-killed ;;
    global-far) answers "http://127.0.0.1:$LEDGER_RELAY_PORT/healthz" ;;
  esac
}
repair() {
  case "$1" in
    quota-frozen) scripts/redis.sh resume ;;
    ledger-db-frozen) scripts/ledger.sh pg-resume ;;
    ledger-stopped) scripts/ledger.sh start ledger-a ;;
    global-stopped) scripts/ledger.sh start ledger-global ;;
    global-frozen) signal CONT relay ;;
    issuer-stopped) scripts/issuer.sh start ;;
    issuer-stopped-empty-router)
      scripts/issuer.sh start
      local since=$SECONDS
      until router_2_listed; do
        ((SECONDS - since <= 10)) || { echo "router-2 did not join within 10 s" >&2 && return 1; }
        sleep 0.2
      done
      ;;
    provider-killed) start_process mock-small "$small_provider" ;;
    provider-frozen) signal CONT mock-small ;;
    classifier-frozen) scripts/classifier.sh resume ;;
    collector-stopped) "${compose[@]}" start collector ;;
    router-killed | router-drained) scripts/router-node.sh start 2 ;;
    gateway-killed) start_process gateway "http://127.0.0.1:$GATEWAY_PORT/healthz" ;;
    region-b-stopped) scripts/region-b.sh start ;;
    quota-frozen-provider-killed) repair quota-frozen && repair provider-killed ;;
    global-far) ;;
  esac
}
undo() {
  case "$1" in
    global-frozen | global-far) scripts/ledger.sh near ;;
    router-killed | gateway-killed | router-drained) pace 0 ;;
  esac
}

broken=""   # the fault in force, for the trap
prepared="" # the fault whose preparation is not undone yet
load=""
clean_up() {
  [[ -z "$load" ]] || kill "$load" 2>/dev/null || true
  [[ -z "$broken" ]] || repair "$broken" || true
  [[ -z "$prepared" ]] || undo "$prepared" || true
}
trap clean_up EXIT

run() {
  local fault="$1" dir="$out/$1" record="$STACK_DIR/mix/requests.jsonl"
  local fault_at repair_at repaired_at in_place=false bad=0
  rm -rf "$dir" && mkdir -p "$dir"
  prepared="$fault"
  # "|| return 1": set -e does not hold inside a function whose result is checked.
  prepare "$fault" >>"$dir/steps.log" 2>&1 || return 1
  scripts/wait-ready.sh >>"$dir/steps.log" 2>&1 || return 1

  rm -f "$record"
  RATE="$RATE" DURATION="$((BEFORE + DURING + AFTER + REPAIR_S))s" scripts/mix.sh --no-audit >"$dir/load.log" 2>&1 &
  load=$!
  until grep -qs '"since"' "$record"; do
    kill -0 "$load" 2>/dev/null || { cat "$dir/load.log" >&2 && return 1; }
    sleep 0.2
  done
  sleep "$BEFORE"
  broken="$fault"
  fault_at="$(now)"
  break_it "$fault" >>"$dir/steps.log" 2>&1 || bad=1
  sleep "$((DURING / 2))"
  if in_place "$fault"; then in_place=true; fi
  sleep "$((DURING - DURING / 2))"
  repair_at="$(now)"
  repair "$fault" >>"$dir/steps.log" 2>&1 || bad=1
  repaired_at="$(now)"
  broken=""
  wait "$load" || bad=1
  load=""
  printf '{"faultAt":"%s","repairAt":"%s","repairedAt":"%s","inPlace":%s}\n' \
    "$fault_at" "$repair_at" "$repaired_at" "$in_place" >"$dir/marks.json"
  cp "$record" "$dir/requests.jsonl"

  node scripts/chaos-report.ts "$fault" "$dir/marks.json" "$dir/requests.jsonl" | tee "$dir/report.txt" || bad=1
  local about=(--after-fault)
  case "$fault" in
    router-killed | gateway-killed) about+=(--crashed "${fault%-killed}" --at "$fault_at") ;;
    region-b-stopped) about+=(--unreachable region-b --from "$fault_at" --to "$repaired_at") ;;
  esac
  node scripts/audit.ts --record "$dir/requests.jsonl" --since "$(cat "$STACK_DIR/mix/since")" \
    "${about[@]}" | tee "$dir/audit.txt" | sed 's/^/  /' || bad=1
  undo "$fault" >>"$dir/steps.log" 2>&1 || bad=1
  prepared=""
  head -1 "$dir/report.txt" | sed "s/\$/ $([[ $bad == 0 ]] && echo yes || echo NO) |/" >>"$out/report.md"
  return "$bad"
}

faults=("$@")
((${#faults[@]})) || faults=("${ALL[@]}")
for fault in "${faults[@]}"; do
  [[ " ${ALL[*]} " == *" $fault "* ]] || { echo "unknown fault: $fault (${ALL[*]})" >&2 && exit 2; }
done
mkdir -p "$out"
{
  echo "| Fault | Requests | Served | Refused | Cut off | Normal again after | As expected |"
  echo "|---|---|---|---|---|---|---|"
} >"$out/report.md"
failed=()
for fault in "${faults[@]}"; do run "$fault" || failed+=("$fault"); done
echo
cat "$out/report.md"
((${#failed[@]} == 0)) || { echo "not as expected: ${failed[*]}" >&2 && exit 1; }
