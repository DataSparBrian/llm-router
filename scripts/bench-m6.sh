#!/usr/bin/env bash
# M6 load runs (plan Task 7, Step 1): router-added time to first byte at 1 KiB, streaming, against
# the mock. In order:
#   no-capacity    priced tier, router with no stated capacity: decide makes no store call
#   priced, free   router-decide: decide's one store call on every request
#   tier-down      the first tier fails all through the run; traffic moves to the tenant's next one
#   nearly-full    the first tier's slots are taken up to 40 short of Standard's limit
#   downgrade      over budget on the first tier: reserve, refusal, slot moved, second reserve
#                  (M4's run, with its one-line prompt)
# Needs k6 on PATH and the stack up with production timeouts and room on every tier of
# router-decide, for example:
#   MODEL_SAMPLE_RATE=0 npm run gen:dev && npm run build
#   STACK_TIMEOUTS=production DECIDE_TIER_MAX_IN_FLIGHT=economy:500,small:500,large:500 \
#     scripts/stack-up.sh && scripts/wait-ready.sh
#   scripts/bench-m6.sh
#   RATE, DURATION   arrival rate per second and length of each run (default 50, 60s)
#   TIER_ROOM        the small tier's capacity given to stack-up.sh (default 500)
#   LABEL            names the summary files: .stack/bench-m6-<label>-<run>.json
# Prints per run the p95s, and from the router's log where requests went and what each call took
# (median / p95). Targets: 40 ms priced, 25 ms free; the downgrade is reported, not judged. Exits
# non-zero if a run misses its target or k6's own thresholds.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${RATE:=50}"
: "${DURATION:=60s}"
: "${TIER_ROOM:=500}"
: "${LABEL:=run}"
SLOTS_KEY="site:$DECIDE_SITE_ID:tier:small:inflight"
DOWNGRADE_ALLOWANCE_MICRO=15000 # as in M4's run: below large's worst case, above small's

p95() { # summary file
  node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    .metrics.http_req_waiting.values["p(95)"].toFixed(2)' "$1"
}
load() { # summary name, client, url, further k6 arguments
  local secret file="$STACK_DIR/bench-m6-$LABEL-$1.json" client="$2" url="$3"
  shift 3
  secret="$(node -p "require('./$STACK_DIR/keys/clients.json')['$client']")"
  k6 run --quiet -e ISSUER_URL="http://127.0.0.1:$ISSUER_PORT" -e CLIENT_ID="$client" \
    -e CLIENT_SECRET="$secret" -e TARGET_HOST="$(node scripts/dev-host.ts "$client")" -e RATE="$RATE" -e DURATION="$DURATION" -e PROMPT_BYTES=1024 \
    -e TARGET_URL="$url/v1/chat/completions" -e SUMMARY_FILE="$file" "$@" \
    tests/load/router.k6.js >/dev/null
}
status=0
run() { # name, client, router's port, its log, target or "-", further k6 arguments
  local name="$1" client="$2" port="$3" log="$4" target="$5" routed since judged=()
  shift 5
  [[ "$target" == - ]] || judged=(-e BASE_P95_MS="$base" -e TARGET_MS="$target")
  since="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  load "$name" "$client" "http://127.0.0.1:$port" "${judged[@]}" "$@" || status=$?
  routed="$(p95 "$STACK_DIR/bench-m6-$LABEL-$name.json")"
  printf '%-12s %10s %8s %8s   %s\n' "$name" "$routed" \
    "$(node -p "($routed - $base).toFixed(2)")" "$target" \
    "$(node scripts/decide-times.ts "$STACK_DIR/logs/$log.log" "$since")"
}
fault() { # model, status (0 clears it)
  curl --silent --fail --output /dev/null -X POST \
    "http://127.0.0.1:$MOCK_PORT/__control/model-fault" -d "{\"model\":\"$1\",\"status\":$2}"
}
redis_admin() {
  node --input-type=module -e 'import { asAdmin } from "./tests/redis/redis.ts";
    asAdmin(process.argv.slice(1));' "$@"
}
repair() {
  fault small-model 0 || true
  redis_admin DEL "$SLOTS_KEY" || true
}
trap repair EXIT

load mock dev-client-load "http://127.0.0.1:$MOCK_PORT" || status=$?
base="$(p95 "$STACK_DIR/bench-m6-$LABEL-mock.json")"
echo "mock alone: p95 $base ms"
printf '%-12s %10s %8s %8s   %s\n' run router_p95 added target "decisions; calls, median / p95 ms"
run no-capacity dev-client-load "$ROUTER_PORT" router 40
run priced dev-client-load "$ROUTER_DECIDE_PORT" router-decide 40
run free dev-client-load-free "$ROUTER_DECIDE_PORT" router-decide 25

# The requests that open the breaker fail, and so does one probe every 5 s: under 2% in all.
fault small-model 500
run tier-down dev-client-load "$ROUTER_DECIDE_PORT" router-decide 40 -e MAX_FAILED=0.02
fault small-model 0
sleep 6 # the breaker's open time, then the next request closes it

taken=$((TIER_ROOM * 80 / 100 - 40))
members=()
expires="$(node -p 'Date.now() + 10 * 60_000')"
for i in $(seq 1 "$taken"); do members+=("$expires" "bench-$i"); done
redis_admin ZADD "$SLOTS_KEY" "${members[@]}"
run nearly-full dev-client-load "$ROUTER_DECIDE_PORT" router-decide 40
redis_admin DEL "$SLOTS_KEY"

granted="$(node scripts/ledger-admin.ts spend dev-tenant-load-down |
  node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).grantedMicro')"
node scripts/ledger-admin.ts budget dev-tenant-load-down \
  $((granted + DOWNGRADE_ALLOWANCE_MICRO)) downgrade >/dev/null
# M4's one-line prompt, so the results compare and the allowance lasts for the whole run.
run downgrade dev-client-load-down "$ROUTER_DECIDE_PORT" router-decide - -e PROMPT_BYTES=0
echo "summaries: $STACK_DIR/bench-m6-$LABEL-*.json"
exit "$status"
