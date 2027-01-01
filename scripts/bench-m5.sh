#!/usr/bin/env bash
# M5 load runs (plan Task 7, Step 1): router-added time to first byte, and the delay to the end of
# the answer, at 1, 16 and 64 KiB prompts, for a priced tier (dev-client-load, baseline internal:
# small) and a free tier (dev-client-load-free, baseline free_first: economy). Both tenants carry
# 64 detectors (scripts/gen-keys.ts). Each size first runs straight to the mock with the same body
# (baseline), then through the router.
#
# Needs k6 on PATH and the stack up with production timeouts and the build matching the model
# setting wanted, for example:
#   MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build          # model check off
#   STACK_TIMEOUTS=production scripts/stack-up.sh && scripts/wait-ready.sh
#   scripts/bench-m5.sh
# then the same with MODEL_SAMPLE_RATE set to a rate the model server can sustain.
#   RATE, DURATION   arrival rate per second and length of each run (default 50, 60s)
#   SIZES            prompt sizes in bytes (default "1024 16384 65536")
#   LABEL            names the summary files: .stack/bench-m5-<label>-<tier>-<bytes>-{mock,router}.json
# Prints one line per run. Targets (ADR 0029) apply at 1 KiB: 40 ms priced, 25 ms free; other sizes
# are reported, not judged. Exits non-zero if a 1 KiB run misses its target or any run fails k6's
# own thresholds (errors, unfinished streams, dropped iterations).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${RATE:=50}"
: "${DURATION:=60s}"
: "${SIZES:=1024 16384 65536}"
: "${LABEL:=run}"

credentials() { # client id -> k6 arguments
  local secret
  secret="$(node -p "require('./$STACK_DIR/keys/clients.json')['$1']")"
  echo "-e CLIENT_ID=$1 -e CLIENT_SECRET=$secret -e TARGET_HOST=$(node scripts/dev-host.ts "$1")"
}
metric() { # summary file, metric, stat
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(d.metrics[process.argv[2]].values[process.argv[3]].toFixed(2))' "$1" "$2" "$3"
}

issuer=(-e ISSUER_URL="http://127.0.0.1:$ISSUER_PORT")
shape=(-e RATE="$RATE" -e DURATION="$DURATION")
status=0
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%-7s %-6s %10s %10s %8s %8s %12s\n' tier bytes base_p95 router_p95 added target end_delay_p95
for tier in priced free; do
  if [[ "$tier" == priced ]]; then client=dev-client-load target=40; else client=dev-client-load-free target=25; fi
  read -r -a creds <<<"$(credentials "$client")"
  for bytes in $SIZES; do
    prefix="$STACK_DIR/bench-m5-$LABEL-$tier-$bytes"
    k6 run --quiet "${issuer[@]}" "${creds[@]}" "${shape[@]}" -e PROMPT_BYTES="$bytes" \
      -e TARGET_URL="http://127.0.0.1:$MOCK_PORT/v1/chat/completions" \
      -e SUMMARY_FILE="$prefix-mock.json" tests/load/router.k6.js >/dev/null || status=$?
    base="$(metric "$prefix-mock.json" http_req_waiting 'p(95)')"
    base_end="$(metric "$prefix-mock.json" http_req_duration 'p(95)')"
    k6_target=()
    [[ "$bytes" == 1024 ]] && k6_target=(-e BASE_P95_MS="$base" -e TARGET_MS="$target")
    k6 run --quiet "${issuer[@]}" "${creds[@]}" "${shape[@]}" -e PROMPT_BYTES="$bytes" \
      "${k6_target[@]}" -e TARGET_URL="http://127.0.0.1:$ROUTER_PORT/v1/chat/completions" \
      -e SUMMARY_FILE="$prefix-router.json" tests/load/router.k6.js >/dev/null || status=$?
    routed="$(metric "$prefix-router.json" http_req_waiting 'p(95)')"
    routed_end="$(metric "$prefix-router.json" http_req_duration 'p(95)')"
    added="$(node -e "console.log(($routed - $base).toFixed(2))")"
    end_delay="$(node -e "console.log((($routed_end - $base_end) - ($routed - $base)).toFixed(2))")"
    shown_target="-"
    [[ "$bytes" == 1024 ]] && shown_target="$target"
    printf '%-7s %-6s %10s %10s %8s %8s %12s\n' "$tier" "$bytes" "$base" "$routed" "$added" "$shown_target" "$end_delay"
  done
done
node scripts/classifier-slo.ts "$STACK_DIR/logs/classifier-a.log" "$started"
echo "end_delay_p95: the router's added time to the end of the answer minus its added time to the first"
echo "byte, from p95s (an estimate, not a p95 of the difference). Summaries: $STACK_DIR/bench-m5-$LABEL-*.json"
exit "$status"
