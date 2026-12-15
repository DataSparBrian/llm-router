#!/usr/bin/env bash
# M1 load test: runs tests/load/router.k6.js straight to the mock (baseline), then through the
# router with the threshold p95 < baseline p95 + TARGET_MS. Needs k6 on PATH and the stack up
# with production timeouts (STACK_TIMEOUTS=production scripts/stack-up.sh, then
# scripts/wait-ready.sh). Tracing stays on, as in production. Summaries:
# .stack/bench-{mock,router}.json.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${TARGET_MS:=25}"

p95() {
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(d.metrics.http_req_waiting.values["p(95)"].toFixed(2))' "$1"
}

echo "== baseline: mock provider directly"
k6 run --quiet -e TARGET_URL="http://127.0.0.1:$MOCK_PORT/v1/chat/completions" \
  -e SUMMARY_FILE="$STACK_DIR/bench-mock.json" tests/load/router.k6.js
base="$(p95 "$STACK_DIR/bench-mock.json")"

echo "== through the router (threshold p95 < $base + $TARGET_MS ms)"
status=0
k6 run --quiet -e TARGET_URL="http://127.0.0.1:$ROUTER_PORT/v1/chat/completions" \
  -e BASE_P95_MS="$base" -e TARGET_MS="$TARGET_MS" \
  -e SUMMARY_FILE="$STACK_DIR/bench-router.json" tests/load/router.k6.js || status=$?
routed="$(p95 "$STACK_DIR/bench-router.json")"

echo "baseline p95 ${base} ms, router p95 ${routed} ms, added $(node -e "console.log(($routed - $base).toFixed(2))") ms, target ${TARGET_MS} ms"
exit "$status"
