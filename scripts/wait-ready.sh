#!/usr/bin/env bash
# Waits up to 120 s for every stack component and the containers (Jaeger, the Collector, the quota
# proxy, the ledger database proxy, the edges) to answer, and for the dev budgets. Exits 1 on timeout.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

urls=(
  "http://127.0.0.1:$MOCK_PORT/__control/stats"
  "http://127.0.0.1:$MOCK_B_PORT/__control/stats"
  "http://127.0.0.1:$ISSUER_PORT/healthz"
  "http://127.0.0.1:$ISSUER_B_PORT/healthz"
  "http://127.0.0.1:$GATEWAY_PORT/healthz"
  "http://127.0.0.1:$ROUTER_PORT/readyz"
  "http://127.0.0.1:$ROUTER_2_PORT/readyz"
  "http://127.0.0.1:$ROUTER_NO_GATEWAY_PORT/healthz"
  "http://127.0.0.1:$ROUTER_NO_COLLECTOR_PORT/healthz"
  "http://127.0.0.1:$ROUTER_NO_ISSUER_PORT/healthz"
  "http://127.0.0.1:$ROUTER_NO_LEDGER_PORT/healthz"
  "http://127.0.0.1:$ROUTER_B_PORT/readyz"
  "http://127.0.0.1:$ROUTER_DECIDE_PORT/healthz"
  "http://127.0.0.1:$ROUTER_PROVIDER_PORT/healthz"
  "http://127.0.0.1:$GATEWAY_B_PORT/healthz"
  "http://127.0.0.1:$GATEWAY_PROVIDER_PORT/healthz"
  "http://127.0.0.1:$JAEGER_QUERY_PORT/"
  "http://127.0.0.1:$JAEGER_QUERY_B_PORT/"
  "http://127.0.0.1:$JAEGER_QUERY_GLOBAL_PORT/"
  "http://127.0.0.1:$COLLECTOR_HEALTH_PORT/"
  "http://127.0.0.1:$COLLECTOR_HEALTH_B_PORT/"
  "http://127.0.0.1:$COLLECTOR_HEALTH_GLOBAL_PORT/"
  "http://127.0.0.1:$QUOTA_PROXY_ADMIN_PORT/ready"
  "http://127.0.0.1:$QUOTA_PROXY_B_ADMIN_PORT/ready"
  "http://127.0.0.1:$LEDGER_DB_PROXY_ADMIN_PORT/ready"
  "http://127.0.0.1:$LEDGER_DB_PROXY_B_ADMIN_PORT/ready"
  "http://127.0.0.1:$LEDGER_DB_PROXY_GLOBAL_ADMIN_PORT/ready"
  "http://127.0.0.1:$EDGE_A_ADMIN_PORT/ready"
  "http://127.0.0.1:$EDGE_B_ADMIN_PORT/ready"
  "http://127.0.0.1:$LEDGER_GLOBAL_PORT/healthz"
  "http://127.0.0.1:$LEDGER_A_PORT/healthz"
  "http://127.0.0.1:$LEDGER_B_PORT/healthz"
  "http://127.0.0.1:$CLASSIFIER_A_PORT/healthz"
  "http://127.0.0.1:$CLASSIFIER_B_PORT/healthz"
)
deadline=$((SECONDS + 120))
for url in "${urls[@]}"; do
  until curl --silent --fail --output /dev/null "$url"; do
    if ((SECONDS >= deadline)); then
      echo "not ready: $url (logs in $STACK_DIR/logs)" >&2
      exit 1
    fi
    sleep 0.5
  done
  echo "ready: $url"
done
# The dev tenants' budgets are set by ledger-upkeep once the global ledger answers.
until [[ -f "$STACK_DIR/ledger-seeded" ]]; do
  if ((SECONDS >= deadline)); then
    echo "not ready: dev budgets (see $STACK_DIR/logs/ledger-upkeep.log)" >&2
    exit 1
  fi
  sleep 0.5
done
echo "ready: dev budgets"
