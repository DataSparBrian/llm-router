#!/usr/bin/env bash
# Breaks and repairs the budget ledgers of the local stack, for failure drills (M4 plan, Task 6).
#   scripts/ledger.sh pg-stop | pg-start      region-a's PostgreSQL stopped (its proxy is up)
#   scripts/ledger.sh pg-pause | pg-resume    PostgreSQL frozen: connections open, nothing answers
#   scripts/ledger.sh stop <ledger> | start <ledger>
#                                             one ledger process stopped: ledger-a, ledger-b or
#                                             ledger-global
#   scripts/ledger.sh wrong-key | right-key   ledger-a accepts a key the routers do not have
#   scripts/ledger.sh far <ms> | frozen | near
#                                             ledger-a reaches the global ledger through a relay that
#                                             adds a round trip of <ms>, or never answers
#   scripts/ledger.sh repair                  undo whichever of the above is in effect
# Every repair waits until both regional ledgers can read their database again.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

compose=(docker compose -f deploy/local/compose.yaml)
wrong_key_marker="$STACK_DIR/run/ledger-a.wrong-key"

port_of() {
  case "$1" in
    ledger-a) echo "$LEDGER_A_PORT" ;;
    ledger-b) echo "$LEDGER_B_PORT" ;;
    ledger-global) echo "$LEDGER_GLOBAL_PORT" ;;
    *)
      echo "unknown ledger: $1 (ledger-a, ledger-b or ledger-global)" >&2
      exit 2
      ;;
  esac
}

healthy() { curl --silent --fail --output /dev/null "http://127.0.0.1:$(port_of "$1")/healthz"; }

stop_ledger() {
  local pidfile="$STACK_DIR/pids/$1.pid" pid
  [[ -f "$pidfile" ]] || return 0
  pid="$(cat "$pidfile")"
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid"
    for _ in $(seq 1 50); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
  fi
  rm -f "$pidfile"
}

# Restarts a ledger with the command scripts/stack-up.sh kept, or with the one given.
start_ledger() {
  local name="$1" command="${2:-$(cat "$STACK_DIR/run/$1.cmd")}"
  stop_ledger "$name"
  (eval "exec $command") >>"$STACK_DIR/logs/$name.log" 2>&1 &
  echo $! >"$STACK_DIR/pids/$name.pid"
  for _ in $(seq 1 240); do
    healthy "$name" && return 0
    sleep 0.5
  done
  echo "$name did not start" >&2
  exit 1
}

# Both regional ledgers can read their database (an admin read through the database proxy). Each is
# asked about a tenant of its own region: the question appears in that region's traces.
wait_db() {
  for _ in $(seq 1 120); do
    if node scripts/ledger-admin.ts spend dev-tenant-a region-a >/dev/null 2>&1 &&
      node scripts/ledger-admin.ts spend dev-tenant-b region-b >/dev/null 2>&1; then
      echo "ledgers ready"
      return 0
    fi
    sleep 0.5
  done
  echo "ledgers not ready" >&2
  exit 1
}

# Puts scripts/distance.ts between ledger-a and the global ledger.
start_relay() { # round trip in ms, or "frozen"
  stop_ledger relay
  node scripts/distance.ts "$LEDGER_RELAY_PORT" "$LEDGER_GLOBAL_PORT" "$1" >>"$STACK_DIR/logs/relay.log" 2>&1 &
  echo $! >"$STACK_DIR/pids/relay.pid"
  start_ledger ledger-a "$(sed "s#127.0.0.1:$LEDGER_GLOBAL_PORT#127.0.0.1:$LEDGER_RELAY_PORT#" "$STACK_DIR/run/ledger-a.cmd")"
}
stop_relay() {
  stop_ledger relay
  start_ledger ledger-a
}

case "${1:-}" in
  pg-stop) "${compose[@]}" stop -t 0 postgres >/dev/null ;;
  pg-start) "${compose[@]}" start postgres >/dev/null && wait_db ;;
  pg-pause) "${compose[@]}" pause postgres >/dev/null ;;
  pg-resume) "${compose[@]}" unpause postgres >/dev/null && wait_db ;;
  stop)
    port_of "${2:-}" >/dev/null
    stop_ledger "$2"
    ;;
  start)
    port_of "${2:-}" >/dev/null
    start_ledger "$2"
    ;;
  wrong-key)
    right="$STACK_DIR/secrets/region-a/ledger"
    wrong="$STACK_DIR/secrets/region-a/ledger-wrong-key"
    (umask 077 && mkdir -p "$wrong" && cp "$right"/* "$wrong/" &&
      node -p '"wrong-1:" + require("node:crypto").randomBytes(32).toString("base64url")' >"$wrong/caller_keys")
    command="$(sed "s#$right #$wrong #" "$STACK_DIR/run/ledger-a.cmd")"
    touch "$wrong_key_marker"
    start_ledger ledger-a "$command"
    ;;
  right-key)
    rm -f "$wrong_key_marker"
    start_ledger ledger-a
    ;;
  far) start_relay "${2:?round trip in ms}" ;;
  frozen) start_relay frozen ;;
  near) stop_relay ;;
  repair)
    state="$(docker inspect -f '{{.State.Status}}' "$("${compose[@]}" ps -aq postgres)")"
    [[ "$state" == "paused" ]] && "${compose[@]}" unpause postgres >/dev/null
    [[ "$state" == "exited" ]] && "${compose[@]}" start postgres >/dev/null
    if [[ -f "$wrong_key_marker" ]]; then
      rm -f "$wrong_key_marker"
      start_ledger ledger-a
    fi
    [[ -f "$STACK_DIR/pids/relay.pid" ]] && stop_relay
    for name in ledger-global ledger-a ledger-b; do
      healthy "$name" || start_ledger "$name"
    done
    wait_db
    ;;
  *)
    echo "usage: $0 pg-stop|pg-start|pg-pause|pg-resume|stop <ledger>|start <ledger>|wrong-key|right-key|far <ms>|frozen|near|repair" >&2
    exit 2
    ;;
esac
