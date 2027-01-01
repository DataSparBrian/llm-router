#!/usr/bin/env bash
# Starts the mock provider, the token issuer, a gateway per region and eight routers in the
# background:
#   router                (ROUTER_PORT)             normal path, traced, region-a
#   router-no-gateway     (ROUTER_NO_GATEWAY_PORT)  gateway unreachable
#   router-no-collector   (ROUTER_NO_COLLECTOR_PORT) telemetry collector unreachable
#   router-no-issuer      (ROUTER_NO_ISSUER_PORT)   issuer unreachable, own empty key cache
#   router-no-ledger      (ROUTER_NO_LEDGER_PORT)   region-a ledger unreachable
#   router-b              (ROUTER_B_PORT)           region-b: gateway-b (GATEWAY_B_PORT), ledger-b
#   router-decide         (ROUTER_DECIDE_PORT)      its own site, with tier capacities (M6)
#   router-provider       (ROUTER_PROVIDER_PORT)    its own site and gateway (gateway-provider), whose
#                         tiers each have a provider of their own (PROVIDER_*_PORT). Nothing listens
#                         there until tests/integration/provider.test.ts starts them (M7)
# a classifier service per region (ADR 0021): classifier-a and classifier-b (CLASSIFIER_*_PORT),
# whose model server is the mock provider's decision endpoint,
# an edge per region (ADR 0031): edge-a and edge-b (EDGE_*_PORT), Envoy containers in front of
# router and router-b,
# and the budget ledgers (ADR 0019): ledger-global, ledger-a and ledger-b (LEDGER_*_PORT), with
# ledger-upkeep, which gives every dev tenant a budget and runs the expiry sweep every 30 s.
# Needs: npm run gen:dev (keys and config), npm run build, spin on PATH, and the containers in
# deploy/local/compose.yaml (Collector, Jaeger, Redis and its proxy, PostgreSQL and its proxy).
# Without the Redis proxy the routers
# fail open and log quota_store_unavailable (ADR 0018).
# Logs: .stack/logs/<name>.log. Stop with scripts/stack-down.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

mkdir -p "$STACK_DIR/logs" "$STACK_DIR/pids" "$STACK_DIR/run"
# Spin sends traces, logs and metrics to the Collector, which forwards traces to Jaeger.
otlp="http://127.0.0.1:${OTLP_PORT}"
dead_otlp="http://127.0.0.1:${UNUSED_OTLP_PORT}"
# OTLP settings for a Spin app (into the array otel): all three signals to one collector,
# flushed quickly.
otel_env() {
  otel=(
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$1/v1/traces"
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=$1/v1/logs"
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=$1/v1/metrics"
    OTEL_BSP_SCHEDULE_DELAY=500 OTEL_BLRP_SCHEDULE_DELAY=500 OTEL_METRIC_EXPORT_INTERVAL=5000
  )
}

start() {
  local name="$1"
  shift
  if [[ -f "$STACK_DIR/pids/$name.pid" ]] && kill -0 "$(cat "$STACK_DIR/pids/$name.pid")" 2>/dev/null; then
    echo "$name is already running; run scripts/stack-down.sh first" >&2
    exit 1
  fi
  # The command is kept, owner-only, so drills (scripts/ledger.sh) can restart one process.
  (umask 077 && printf '%q ' "$@" >"$STACK_DIR/run/$name.cmd")
  "$@" >"$STACK_DIR/logs/$name.log" 2>&1 &
  echo $! >"$STACK_DIR/pids/$name.pid"
  echo "started $name (pid $!)"
}

# Spin compiles each app's Wasm once and caches it. Many first compiles of the same app at once
# can starve a small machine (CI), so the first instance of each app must answer before more of it
# start; those then load from the cache.
wait_healthy() { # name, port
  local deadline=$((SECONDS + 120))
  until curl --silent --fail --output /dev/null "http://127.0.0.1:$2/healthz"; do
    if ((SECONDS >= deadline)); then
      echo "$1 did not start (see $STACK_DIR/logs/$1.log)" >&2
      exit 1
    fi
    sleep 0.5
  done
}

# As apps/router/runtime-config.toml, which says why connections are not reused.
# Each router gets its own breaker store (and the no-issuer router its own key cache), so one
# router's quota-store failures never open another's breaker.
runtime_config() {
  local name="$1" auth_keys="$2"
  cat >"$STACK_DIR/$name-runtime-config.toml" <<TOML
[key_value_store.auth-keys]
type = "spin"
path = "$auth_keys"

[key_value_store.breaker]
type = "spin"
path = "$PWD/$STACK_DIR/$name-breaker.db"

[outbound_http]
connection_pooling = false
TOML
  echo "$STACK_DIR/$name-runtime-config.toml"
}

# A router's region, ledger, site and tier capacities are the stack's unless ROUTER_REGION,
# ROUTER_LEDGER, ROUTER_SITE or ROUTER_TIER_CAPACITY is set for the call.
start_router() {
  local name="$1" port="$2" gateway="$3" collector="$4"
  local issuer_origin="${5:-$issuer}" auth_keys="${6:-$PWD/apps/router/.spin/auth-keys.db}"
  local region="${ROUTER_REGION:-$REGION}"
  local ledger="${ROUTER_LEDGER:-http://127.0.0.1:$LEDGER_A_PORT}"
  local classifier="${ROUTER_CLASSIFIER:-http://127.0.0.1:$CLASSIFIER_A_PORT}"
  local config
  config="$(runtime_config "$name" "$auth_keys")"
  otel_env "$collector"
  start "$name" env \
    SPIN_VARIABLE_ISSUER_ORIGIN="$issuer_origin" \
    SPIN_VARIABLE_REGION="$region" \
    SPIN_VARIABLE_HOST_DOMAIN="$HOST_DOMAIN" \
    SPIN_VARIABLE_ASSERTION_KID="$assertion_kid" \
    SPIN_VARIABLE_ASSERTION_KEY="$assertion_key" \
    SPIN_VARIABLE_GATEWAY_AUDIENCE="$GATEWAY_AUDIENCE" \
    SPIN_VARIABLE_KEY_CACHE_FRESH_S="$KEY_CACHE_FRESH_S" \
    SPIN_VARIABLE_KEY_CACHE_STALE_S="$KEY_CACHE_STALE_S" \
    SPIN_VARIABLE_QUOTA_STORE_ADDRESS="redis://127.0.0.1:$QUOTA_PROXY_PORT" \
    SPIN_VARIABLE_QUOTA_STORE_PASSWORD="$quota_password" \
    SPIN_VARIABLE_SITE_ID="${ROUTER_SITE:-$SITE_ID}" \
    SPIN_VARIABLE_SITE_MAX_IN_FLIGHT="$SITE_MAX_IN_FLIGHT" \
    SPIN_VARIABLE_TIER_MAX_IN_FLIGHT="${ROUTER_TIER_CAPACITY:-$TIER_MAX_IN_FLIGHT}" \
    SPIN_VARIABLE_LEDGER_ORIGIN="$ledger" \
    SPIN_VARIABLE_LEDGER_KID="$(ledger_signing ledger kid)" \
    SPIN_VARIABLE_LEDGER_KEY="$(ledger_signing ledger key)" \
    SPIN_VARIABLE_CLASSIFIER_ORIGIN="$classifier" \
    SPIN_VARIABLE_CLASSIFIER_KID="$(read_classifier kid)" \
    SPIN_VARIABLE_CLASSIFIER_KEY="$(read_classifier key)" \
    SPIN_VARIABLE_CLASSIFIER_AUDIENCE=classifier \
    OTEL_SERVICE_NAME=llm-router-edge \
    "${otel[@]}" \
    SPIN_VARIABLE_GATEWAY_ORIGIN="$gateway" \
    SPIN_VARIABLE_GATEWAY_HEADERS_TIMEOUT_MS="$ROUTER_HEADERS_MS" \
    SPIN_VARIABLE_GATEWAY_IDLE_TIMEOUT_MS="$ROUTER_IDLE_MS" \
    SPIN_VARIABLE_GATEWAY_TOTAL_TIMEOUT_MS="$ROUTER_TOTAL_MS" \
    spin up --from apps/router --runtime-config-file "$config" \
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
# Router-to-classifier HMAC keys (ADR 0021), the same shape as assertion.json.
read_classifier() {
  node -e 'const keys = Object.entries(require(process.argv[1]));
    const pick = { all: () => keys.map(([kid, key]) => `${kid}:${key}`).join(","),
      kid: () => keys[0][0], key: () => keys[0][1] };
    process.stdout.write(pick[process.argv[2]]());' "$PWD/$keys/classifier.json" "$1"
}
quota_password="$(node -p 'require(process.argv[1]).proxy' "$PWD/$keys/quota.json")"

# Budget ledger keys (ADR 0016 assertions, one key pair per audience) and database passwords.
ledger_keys() {
  node -e 'const k = require(process.argv[1]).keys[process.argv[2]];
    process.stdout.write(Object.entries(k).map(([kid, key]) => `${kid}:${key}`).join(","));' \
    "$PWD/$keys/ledger.json" "$1"
}
ledger_signing() { # first kid or key of an audience
  node -e 'const k = Object.entries(require(process.argv[1]).keys[process.argv[2]])[0];
    process.stdout.write(process.argv[3] === "kid" ? k[0] : k[1]);' "$PWD/$keys/ledger.json" "$1" "$2"
}
ledger_db_password() {
  node -e 'process.stdout.write(require(process.argv[1]).db[process.argv[2]]);' \
    "$PWD/$keys/ledger.json" "$1"
}

mock="http://127.0.0.1:$MOCK_PORT"
gateway="http://127.0.0.1:$GATEWAY_PORT"
issuer="http://127.0.0.1:$ISSUER_PORT"
# Every run starts with empty key caches and closed breakers, so tests see a known state. The
# no-issuer router has its own key cache, which stays empty because its issuer never answers (the
# negative control).
rm -f apps/router/.spin/auth-keys.db "$STACK_DIR/no-issuer-auth-keys.db" "$STACK_DIR"/*-breaker.db

start mock node packages/mock-provider/src/cli.ts --port "$MOCK_PORT"
: >"$STACK_DIR/logs/issuer.log"
scripts/issuer.sh start current
start_gateway() {
  local name="$1" port="$2" region="$3"
  local small="${4:-$mock}" large="${5:-$mock}" frontier="${6:-$mock}" economy="${7:-$mock}"
  otel_env "$otlp"
  start "$name" env \
    OTEL_SERVICE_NAME=llm-router-gateway \
    "${otel[@]}" \
    SPIN_VARIABLE_TIER_SMALL_ORIGIN="$small" \
    SPIN_VARIABLE_TIER_LARGE_ORIGIN="$large" \
    SPIN_VARIABLE_TIER_FRONTIER_ORIGIN="$frontier" \
    SPIN_VARIABLE_TIER_ECONOMY_ORIGIN="$economy" \
    SPIN_VARIABLE_TIER_FRONTIER_KEY=mock \
    SPIN_VARIABLE_UPSTREAM_HEADERS_TIMEOUT_MS="$GATEWAY_HEADERS_MS" \
    SPIN_VARIABLE_UPSTREAM_IDLE_TIMEOUT_MS="$GATEWAY_IDLE_MS" \
    SPIN_VARIABLE_UPSTREAM_TOTAL_TIMEOUT_MS="$GATEWAY_TOTAL_MS" \
    SPIN_VARIABLE_ASSERTION_KEYS="$assertion_keys" \
    SPIN_VARIABLE_GATEWAY_AUDIENCE="$GATEWAY_AUDIENCE" \
    SPIN_VARIABLE_REGION="$region" \
    spin up --from apps/gateway --listen "127.0.0.1:$port"
}
start_gateway gateway "$GATEWAY_PORT" "$REGION"
wait_healthy gateway "$GATEWAY_PORT"
start_gateway gateway-b "$GATEWAY_B_PORT" region-b
start_gateway gateway-provider "$GATEWAY_PROVIDER_PORT" "$REGION" \
  "http://127.0.0.1:$PROVIDER_SMALL_PORT" "http://127.0.0.1:$PROVIDER_LARGE_PORT" \
  "http://127.0.0.1:$PROVIDER_FRONTIER_PORT" "http://127.0.0.1:$PROVIDER_ECONOMY_PORT"

start_ledger() {
  local name="$1" port="$2" role="$3" region="$4" database="$5" caller_audience="$6"
  otel_env "$otlp"
  start "$name" env \
    OTEL_SERVICE_NAME=llm-router-ledger \
    "${otel[@]}" \
    SPIN_VARIABLE_LEDGER_ROLE="$role" \
    SPIN_VARIABLE_REGION="$region" \
    SPIN_VARIABLE_CALLER_KEYS="$(ledger_keys "$caller_audience")" \
    SPIN_VARIABLE_ADMIN_KEYS="$(ledger_keys ledger-admin)" \
    SPIN_VARIABLE_DB_HOST="127.0.0.1:$LEDGER_DB_PROXY_PORT" \
    SPIN_VARIABLE_DB_NAME="$database" \
    SPIN_VARIABLE_DB_USER="${database}_app" \
    SPIN_VARIABLE_DB_PASSWORD="$(ledger_db_password "${database}_app")" \
    SPIN_VARIABLE_GLOBAL_ORIGIN="http://127.0.0.1:$LEDGER_GLOBAL_PORT" \
    SPIN_VARIABLE_GLOBAL_KID="$(ledger_signing ledger-global kid)" \
    SPIN_VARIABLE_GLOBAL_KEY="$(ledger_signing ledger-global key)" \
    SPIN_VARIABLE_LEASE_CHUNK_SHARE="$LEASE_CHUNK_SHARE" \
    spin up --from apps/ledger --listen "127.0.0.1:$port"
}
start_ledger ledger-global "$LEDGER_GLOBAL_PORT" global global ledger_global ledger-global
wait_healthy ledger-global "$LEDGER_GLOBAL_PORT"
start_ledger ledger-a "$LEDGER_A_PORT" regional region-a ledger_region_a ledger
start_ledger ledger-b "$LEDGER_B_PORT" regional region-b ledger_region_b ledger
rm -f "$STACK_DIR/ledger-seeded"
start ledger-upkeep scripts/ledger-upkeep.sh

start_classifier() {
  local name="$1" port="$2" region="$3"
  otel_env "$otlp"
  start "$name" env \
    OTEL_SERVICE_NAME=llm-router-classifier \
    "${otel[@]}" \
    SPIN_VARIABLE_MODEL_ORIGIN="$mock" \
    SPIN_VARIABLE_MODEL_PATH=/v1/decide \
    SPIN_VARIABLE_ASSERTION_KEYS="$(read_classifier all)" \
    SPIN_VARIABLE_REGION="$region" \
    spin up --from apps/classifier --listen "127.0.0.1:$port"
}
start_classifier classifier-a "$CLASSIFIER_A_PORT" "$REGION"
wait_healthy classifier-a "$CLASSIFIER_A_PORT"
start_classifier classifier-b "$CLASSIFIER_B_PORT" region-b

start_router router "$ROUTER_PORT" "$gateway" "$otlp"
wait_healthy router "$ROUTER_PORT"
start_router router-no-gateway "$ROUTER_NO_GATEWAY_PORT" "http://127.0.0.1:$UNUSED_PORT" "$otlp"
start_router router-no-collector "$ROUTER_NO_COLLECTOR_PORT" "$gateway" "$dead_otlp"
start_router router-no-issuer "$ROUTER_NO_ISSUER_PORT" "$gateway" "$otlp" \
  "http://127.0.0.1:$UNUSED_PORT" "$PWD/$STACK_DIR/no-issuer-auth-keys.db"
ROUTER_LEDGER="http://127.0.0.1:$UNUSED_PORT" \
  start_router router-no-ledger "$ROUTER_NO_LEDGER_PORT" "$gateway" "$otlp"
ROUTER_REGION=region-b ROUTER_LEDGER="http://127.0.0.1:$LEDGER_B_PORT" \
  ROUTER_CLASSIFIER="http://127.0.0.1:$CLASSIFIER_B_PORT" \
  start_router router-b "$ROUTER_B_PORT" "http://127.0.0.1:$GATEWAY_B_PORT" "$otlp"
ROUTER_SITE="$DECIDE_SITE_ID" ROUTER_TIER_CAPACITY="$DECIDE_TIER_MAX_IN_FLIGHT" \
  start_router router-decide "$ROUTER_DECIDE_PORT" "$gateway" "$otlp"
ROUTER_SITE=local-provider \
  start_router router-provider "$ROUTER_PROVIDER_PORT" "http://127.0.0.1:$GATEWAY_PROVIDER_PORT" "$otlp"

# The edges: region A's closes connections for region B, region B's passes them on to A.
start_edge() { # letter, port, port for passed-on connections, admin port, router port, more options
  node scripts/gen-edge.ts --config "$STACK_DIR/config.yaml" --region "region-$1" \
    --domain "$HOST_DOMAIN" --listen "127.0.0.1:$2" --peer-listen "127.0.0.1:$3" \
    --admin "127.0.0.1:$4" --router "127.0.0.1:$5" --issuer "127.0.0.1:$ISSUER_PORT" \
    --certificates /etc/envoy/edge --out "$STACK_DIR/edge/region-$1/envoy.json" "${@:6}"
  docker compose -f deploy/local/compose.yaml up -d --force-recreate "edge-$1"
}
start_edge a "$EDGE_A_PORT" "$EDGE_A_PEER_PORT" "$EDGE_A_ADMIN_PORT" "$ROUTER_PORT"
start_edge b "$EDGE_B_PORT" "$EDGE_B_PEER_PORT" "$EDGE_B_ADMIN_PORT" "$ROUTER_B_PORT" \
  --peer "region-a=127.0.0.1:$EDGE_A_PEER_PORT"
