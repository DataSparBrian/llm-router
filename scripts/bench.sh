#!/usr/bin/env bash
# Load tests: tests/load/router.k6.js straight to the mock (baseline), then through the router
# with the threshold p95 < baseline p95 + TARGET_MS; tests/load/burst.k6.js, one tenant far over
# its rate limit (429 p95 < TARGET_MS); then tests/load/issuer.k6.js against the token issuer
# (p95 < ISSUER_TARGET_MS). The router runs use dev-client-load, whose tenant limits are never
# reached, so they measure what admission costs. Needs k6 on PATH and the stack up with
# production timeouts (STACK_TIMEOUTS=production scripts/stack-up.sh, then
# scripts/wait-ready.sh). Tracing stays on, as in production. Summaries:
# .stack/bench-{mock,router,burst,issuer}.json. Exits non-zero if any run misses a threshold.
#   RATE, DURATION   router runs' arrival rate per second and length (default 50, 60s)
#   SKIP_ISSUER=1    skip the issuer run (CI)
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${TARGET_MS:=25}"
: "${ISSUER_TARGET_MS:=50}"
: "${RATE:=50}"
: "${DURATION:=60s}"
issuer=(-e ISSUER_URL="http://127.0.0.1:$ISSUER_PORT")
credentials() { # client id -> k6 arguments
  local secret
  secret="$(node -p "require('./$STACK_DIR/keys/clients.json')['$1']")"
  echo "-e CLIENT_ID=$1 -e CLIENT_SECRET=$secret"
}
read -r -a load <<<"$(credentials dev-client-load)"
read -r -a burst <<<"$(credentials dev-client-burst)"
read -r -a token_client <<<"$(credentials dev-client-a)"
shape=(-e RATE="$RATE" -e DURATION="$DURATION")

p95() { # summary file, metric
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(d.metrics[process.argv[2]].values["p(95)"].toFixed(2))' "$1" "${2:-http_req_waiting}"
}

echo "== baseline: mock provider directly ($RATE/s for $DURATION)"
k6 run --quiet "${issuer[@]}" "${load[@]}" "${shape[@]}" \
  -e TARGET_URL="http://127.0.0.1:$MOCK_PORT/v1/chat/completions" \
  -e SUMMARY_FILE="$STACK_DIR/bench-mock.json" tests/load/router.k6.js
base="$(p95 "$STACK_DIR/bench-mock.json")"

echo "== through the router (threshold p95 < $base + $TARGET_MS ms)"
status=0
k6 run --quiet "${issuer[@]}" "${load[@]}" "${shape[@]}" \
  -e TARGET_URL="http://127.0.0.1:$ROUTER_PORT/v1/chat/completions" \
  -e BASE_P95_MS="$base" -e TARGET_MS="$TARGET_MS" \
  -e SUMMARY_FILE="$STACK_DIR/bench-router.json" tests/load/router.k6.js || status=$?
routed="$(p95 "$STACK_DIR/bench-router.json")"

echo "baseline p95 ${base} ms, router p95 ${routed} ms, added $(node -e "console.log(($routed - $base).toFixed(2))") ms, target ${TARGET_MS} ms"

echo "== burst: one tenant over its limit (threshold 429 p95 < $TARGET_MS ms)"
k6 run --quiet "${issuer[@]}" "${burst[@]}" -e TARGET_MS="$TARGET_MS" \
  -e TARGET_URL="http://127.0.0.1:$ROUTER_PORT/v1/chat/completions" \
  -e SUMMARY_FILE="$STACK_DIR/bench-burst.json" tests/load/burst.k6.js || status=$?

if [[ "${SKIP_ISSUER:-0}" == "1" ]]; then exit "$status"; fi
echo "== token issuer (threshold p95 < $ISSUER_TARGET_MS ms)"
k6 run --quiet "${issuer[@]}" "${token_client[@]}" -e TARGET_MS="$ISSUER_TARGET_MS" \
  -e SUMMARY_FILE="$STACK_DIR/bench-issuer.json" tests/load/issuer.k6.js || status=$?
echo "issuer p95 $(p95 "$STACK_DIR/bench-issuer.json" http_req_duration) ms, target ${ISSUER_TARGET_MS} ms"
exit "$status"
