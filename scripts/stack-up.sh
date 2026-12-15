#!/usr/bin/env bash
# Starts the mock provider, the gateway and three routers in the background:
#   router                (ROUTER_PORT)             normal path, traced
#   router-no-gateway     (ROUTER_NO_GATEWAY_PORT)  gateway unreachable
#   router-no-collector   (ROUTER_NO_COLLECTOR_PORT) trace collector unreachable
# Needs: npm run gen:config, npm run build, spin on PATH. Jaeger runs separately
# (deploy/local/compose.yaml locally, a service container in CI).
# Logs: .stack/logs/<name>.log. Stop with scripts/stack-down.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

mkdir -p "$STACK_DIR/logs" "$STACK_DIR/pids"
otlp="http://127.0.0.1:${JAEGER_OTLP_PORT}/v1/traces"
dead_otlp="http://127.0.0.1:${UNUSED_OTLP_PORT}/v1/traces"

start() {
  local name="$1"
  shift
  if [[ -f "$STACK_DIR/pids/$name.pid" ]] && kill -0 "$(cat "$STACK_DIR/pids/$name.pid")" 2>/dev/null; then
    echo "$name is already running; run scripts/stack-down.sh first" >&2
    exit 1
  fi
  "$@" >"$STACK_DIR/logs/$name.log" 2>&1 &
  echo $! >"$STACK_DIR/pids/$name.pid"
  echo "started $name (pid $!)"
}

start_router() {
  local name="$1" port="$2" gateway="$3" collector="$4"
  start "$name" env \
    OTEL_SERVICE_NAME=llm-router-edge \
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="$collector" \
    OTEL_BSP_SCHEDULE_DELAY=500 \
    SPIN_VARIABLE_GATEWAY_ORIGIN="$gateway" \
    SPIN_VARIABLE_GATEWAY_HEADERS_TIMEOUT_MS="$ROUTER_HEADERS_MS" \
    SPIN_VARIABLE_GATEWAY_IDLE_TIMEOUT_MS="$ROUTER_IDLE_MS" \
    SPIN_VARIABLE_GATEWAY_TOTAL_TIMEOUT_MS="$ROUTER_TOTAL_MS" \
    spin up --from apps/router --listen "127.0.0.1:$port"
}

mock="http://127.0.0.1:$MOCK_PORT"
gateway="http://127.0.0.1:$GATEWAY_PORT"

start mock node packages/mock-provider/src/cli.ts --port "$MOCK_PORT"
start gateway env \
  OTEL_SERVICE_NAME=llm-router-gateway \
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="$otlp" \
  OTEL_BSP_SCHEDULE_DELAY=500 \
  SPIN_VARIABLE_TIER_SMALL_ORIGIN="$mock" \
  SPIN_VARIABLE_TIER_LARGE_ORIGIN="$mock" \
  SPIN_VARIABLE_TIER_FRONTIER_ORIGIN="$mock" \
  SPIN_VARIABLE_UPSTREAM_HEADERS_TIMEOUT_MS="$GATEWAY_HEADERS_MS" \
  SPIN_VARIABLE_UPSTREAM_IDLE_TIMEOUT_MS="$GATEWAY_IDLE_MS" \
  SPIN_VARIABLE_UPSTREAM_TOTAL_TIMEOUT_MS="$GATEWAY_TOTAL_MS" \
  spin up --from apps/gateway --listen "127.0.0.1:$GATEWAY_PORT"
start_router router "$ROUTER_PORT" "$gateway" "$otlp"
start_router router-no-gateway "$ROUTER_NO_GATEWAY_PORT" "http://127.0.0.1:$UNUSED_PORT" "$otlp"
start_router router-no-collector "$ROUTER_NO_COLLECTOR_PORT" "$gateway" "$dead_otlp"
