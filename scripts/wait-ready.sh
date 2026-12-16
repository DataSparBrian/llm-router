#!/usr/bin/env bash
# Waits up to 60 s for every stack component and the containers (Jaeger, the Collector, the quota
# proxy) to answer. Exits 1 on timeout.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

urls=(
  "http://127.0.0.1:$MOCK_PORT/__control/stats"
  "http://127.0.0.1:$ISSUER_PORT/healthz"
  "http://127.0.0.1:$GATEWAY_PORT/healthz"
  "http://127.0.0.1:$ROUTER_PORT/healthz"
  "http://127.0.0.1:$ROUTER_NO_GATEWAY_PORT/healthz"
  "http://127.0.0.1:$ROUTER_NO_COLLECTOR_PORT/healthz"
  "http://127.0.0.1:$ROUTER_NO_ISSUER_PORT/healthz"
  "http://127.0.0.1:$JAEGER_QUERY_PORT/"
  "http://127.0.0.1:$COLLECTOR_HEALTH_PORT/"
  "http://127.0.0.1:$QUOTA_PROXY_ADMIN_PORT/ready"
)
deadline=$((SECONDS + 60))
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
