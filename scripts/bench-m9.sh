#!/usr/bin/env bash
# M9 load runs (plan Task 7, Step 2): added time to first byte at 1 KiB, streaming, against the
# mock, on one stack in turn, so drift falls on all alike:
#   router      straight to region-a's router, as before M9
#   edge        through region-a's edge
#   passed-on   through region-b's edge, which passes the connection on to region-a's
# each on a priced and on a free tier. Needs k6 on PATH and the stack up with:
#   MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build:stack
#   STACK_TIMEOUTS=production SITE_MAX_IN_FLIGHT=10000 scripts/stack-up.sh && scripts/wait-ready.sh
#   ROUNDS, RATE, DURATION   default 4 rounds, 50 requests a second, 60s
# Summaries: .stack/bench-m9-<round>-<path>-<tier>.json. Exits non-zero if the router or its own
# edge misses the target (40 ms priced, 25 ms free; ADR 0029), or if any run misses k6's own limits.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${ROUNDS:=4}"
: "${RATE:=50}"
: "${DURATION:=60s}"
export K6_NO_USAGE_REPORT=true

p95() { # summary file
  node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    .metrics.http_req_waiting.values["p(95)"].toFixed(2)' "$1"
}
failures() { # summary file
  node -p 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).metrics;
    `${m.checks.values.fails} failed checks, ${m.dropped_iterations?.values.count ?? 0} dropped`' "$1"
}
load() { # summary file, client, url, further k6 arguments
  local file="$1" client="$2" url="$3" secret host
  shift 3
  secret="$(node -p "require('./$STACK_DIR/keys/clients.json')['$client']")"
  host="$(node scripts/dev-host.ts "$client")"
  # The hostname stands for an address on this machine, so an outbound proxy must not get it.
  NO_PROXY="${NO_PROXY:+$NO_PROXY,}$host" k6 run --quiet -e ISSUER_URL="http://127.0.0.1:$ISSUER_PORT" -e CLIENT_ID="$client" \
    -e CLIENT_SECRET="$secret" -e TARGET_HOST="$host" \
    -e RATE="$RATE" -e DURATION="$DURATION" -e PROMPT_BYTES=1024 \
    -e TARGET_URL="$url/v1/chat/completions" -e SUMMARY_FILE="$file" "$@" \
    tests/load/router.k6.js >/dev/null
}

status=0
run() { # round, path, tier, client, target
  local file="$STACK_DIR/bench-m9-$1-$2-$3.json" url options=() added
  url="https://$(node scripts/dev-host.ts "$4")"
  case "$2" in
    router) url="http://127.0.0.1:$ROUTER_PORT" ;;
    edge) options=(-e EDGE="127.0.0.1:$EDGE_A_PORT") ;;
    passed-on) options=(-e EDGE="127.0.0.1:$EDGE_B_PORT") ;;
  esac
  # A connection that arrives at the wrong region has no target.
  [[ "$2" == passed-on ]] || options+=(-e BASE_P95_MS="$base" -e TARGET_MS="$5")
  load "$file" "$4" "$url" "${options[@]}" || status=1
  added="$(node -p "($(p95 "$file") - $base).toFixed(2)")"
  printf '%-20s %8s %8s %6s   %s\n' "$1-$2-$3" "$(p95 "$file")" "$added" "$5" "$(failures "$file")"
}

printf '%-20s %8s %8s %6s   %s\n' run p95 added target failures
for round in $(seq 1 "$ROUNDS"); do
  load "$STACK_DIR/bench-m9-$round-mock.json" dev-client-load "http://127.0.0.1:$MOCK_PORT"
  base="$(p95 "$STACK_DIR/bench-m9-$round-mock.json")"
  echo "round $round, mock alone: p95 $base ms"
  paths="router edge passed-on"
  ((round % 2 == 1)) || paths="passed-on edge router"
  for path in $paths; do run "$round" "$path" priced dev-client-load 40; done
  for path in $paths; do run "$round" "$path" free dev-client-load-free 25; done
done
echo "summaries: $STACK_DIR/bench-m9-*.json"
exit "$status"
