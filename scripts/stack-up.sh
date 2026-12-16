#!/usr/bin/env bash
# Starts the mock provider, the token issuer, the gateway and four routers in the background:
#   router                (ROUTER_PORT)             normal path, traced
#   router-no-gateway     (ROUTER_NO_GATEWAY_PORT)  gateway unreachable
#   router-no-collector   (ROUTER_NO_COLLECTOR_PORT) trace collector unreachable
#   router-no-issuer      (ROUTER_NO_ISSUER_PORT)   issuer unreachable, own empty key cache
# Needs: npm run gen:dev (keys and config), npm run build, spin on PATH. Jaeger runs separately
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
  local issuer_origin="${5:-$issuer}" runtime_config="${6:-apps/router/runtime-config.toml}"
  start "$name" env \
    SPIN_VARIABLE_ISSUER_ORIGIN="$issuer_origin" \
    SPIN_VARIABLE_REGION="$REGION" \
    SPIN_VARIABLE_ASSERTION_KID="$assertion_kid" \
    SPIN_VARIABLE_ASSERTION_KEY="$assertion_key" \
    SPIN_VARIABLE_GATEWAY_AUDIENCE="$GATEWAY_AUDIENCE" \
    SPIN_VARIABLE_KEY_CACHE_FRESH_S="$KEY_CACHE_FRESH_S" \
    SPIN_VARIABLE_KEY_CACHE_STALE_S="$KEY_CACHE_STALE_S" \
    OTEL_SERVICE_NAME=llm-router-edge \
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="$collector" \
    OTEL_BSP_SCHEDULE_DELAY=500 \
    SPIN_VARIABLE_GATEWAY_ORIGIN="$gateway" \
    SPIN_VARIABLE_GATEWAY_HEADERS_TIMEOUT_MS="$ROUTER_HEADERS_MS" \
    SPIN_VARIABLE_GATEWAY_IDLE_TIMEOUT_MS="$ROUTER_IDLE_MS" \
    SPIN_VARIABLE_GATEWAY_TOTAL_TIMEOUT_MS="$ROUTER_TOTAL_MS" \
    spin up --from apps/router --runtime-config-file "$runtime_config" \
    --listen "127.0.0.1:$port"
}

keys="$STACK_DIR/keys"
if [[ ! -f "$keys/signing.json" ]]; then
  echo "no dev keys in $keys: run npm run gen:dev first" >&2
  exit 1
fi

# Router-to-gateway HMAC keys (ADR 0016): the gateway accepts both, the routers sign with the first.
read_assertion() {
  node -e 'const keys = Object.entries(require(process.argv[1]));
    const pick = { all: () => keys.map(([kid, key]) => `${kid}:${key}`).join(","),
      kid: () => keys[0][0], key: () => keys[0][1] };
    process.stdout.write(pick[process.argv[2]]());' "$PWD/$keys/assertion.json" "$1"
}
assertion_keys="$(read_assertion all)"
assertion_kid="$(read_assertion kid)"
assertion_key="$(read_assertion key)"

mock="http://127.0.0.1:$MOCK_PORT"
gateway="http://127.0.0.1:$GATEWAY_PORT"
issuer="http://127.0.0.1:$ISSUER_PORT"
# Every run starts with empty key caches, so cache tests see a known state. The no-issuer router
# has its own store, which stays empty because its issuer never answers (the negative control).
rm -f apps/router/.spin/auth-keys.db "$STACK_DIR/no-issuer-auth-keys.db"
cat >"$STACK_DIR/no-issuer-runtime-config.toml" <<'TOML'
[key_value_store.auth-keys]
type = "spin"
path = "no-issuer-auth-keys.db"
TOML

start mock node packages/mock-provider/src/cli.ts --port "$MOCK_PORT"
: >"$STACK_DIR/logs/issuer.log"
scripts/issuer.sh start current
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
  SPIN_VARIABLE_ASSERTION_KEYS="$assertion_keys" \
  SPIN_VARIABLE_GATEWAY_AUDIENCE="$GATEWAY_AUDIENCE" \
  SPIN_VARIABLE_REGION="$REGION" \
  spin up --from apps/gateway --listen "127.0.0.1:$GATEWAY_PORT"
start_router router "$ROUTER_PORT" "$gateway" "$otlp"
start_router router-no-gateway "$ROUTER_NO_GATEWAY_PORT" "http://127.0.0.1:$UNUSED_PORT" "$otlp"
start_router router-no-collector "$ROUTER_NO_COLLECTOR_PORT" "$gateway" "$dead_otlp"
start_router router-no-issuer "$ROUTER_NO_ISSUER_PORT" "$gateway" "$otlp" \
  "http://127.0.0.1:$UNUSED_PORT" "$STACK_DIR/no-issuer-runtime-config.toml"
