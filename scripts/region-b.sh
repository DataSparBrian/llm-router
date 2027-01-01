#!/usr/bin/env bash
# Stops and starts everything that belongs to region-b in the local stack: its edge, services,
# stores, telemetry and provider. For the drill "the other region goes down" (M9 plan, Task 7).
#   scripts/region-b.sh stop | start          start waits until the whole stack is ready again
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

compose=(docker compose -f deploy/local/compose.yaml --profile edge)
services=(mock-b issuer-b gateway-b ledger-b classifier-b router-b)
containers=(redis-b proxy-b postgres-b ledger-db-proxy-b jaeger-b collector-b edge-b)

running() { [[ -f "$STACK_DIR/pids/$1.pid" ]] && kill -0 "$(cat "$STACK_DIR/pids/$1.pid")" 2>/dev/null; }

stop_service() {
  running "$1" || return 0
  kill "$(cat "$STACK_DIR/pids/$1.pid")"
  for _ in $(seq 1 50); do
    running "$1" || break
    sleep 0.1
  done
  if running "$1"; then kill -9 "$(cat "$STACK_DIR/pids/$1.pid")"; fi
  rm -f "$STACK_DIR/pids/$1.pid"
}

# With the command that scripts/stack-up.sh kept.
start_service() {
  running "$1" && return 0
  (eval "exec $(cat "$STACK_DIR/run/$1.cmd")") >>"$STACK_DIR/logs/$1.log" 2>&1 &
  echo $! >"$STACK_DIR/pids/$1.pid"
}

case "${1:-}" in
  stop)
    for service in "${services[@]}"; do stop_service "$service"; done
    "${compose[@]}" stop -t 0 "${containers[@]}"
    ;;
  start)
    "${compose[@]}" start "${containers[@]}"
    for service in "${services[@]}"; do start_service "$service"; done
    scripts/wait-ready.sh
    ;;
  *)
    echo "usage: $0 stop | start" >&2
    exit 2
    ;;
esac
