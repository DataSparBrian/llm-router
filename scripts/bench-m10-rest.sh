#!/usr/bin/env bash
# What earlier milestones left unmeasured (M10 plan, Task 5, Step 5), through region-a's edge on a
# priced tier, each against the same request straight to the mock:
#   usual        1 KiB, as scripts/bench-m9.sh, to compare with
#   new-conn     a new connection for every request: also prints what opening one takes
#   keyed-down   an idempotency key on every request while the first tier's provider fails
#   large        a 256 KiB prompt, at a tenth of the rate
# Needs k6 on PATH and the stack up as for scripts/bench-m9.sh.
#   RATE, DURATION   default 50 requests a second, 60s
# Summaries: .stack/bench-m10-<run>.json
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
: "${RATE:=50}"
: "${DURATION:=60s}"
export K6_NO_USAGE_REPORT=true
client=dev-client-load
host="$(node scripts/dev-host.ts "$client")"
secret="$(node -p "require('./$STACK_DIR/keys/clients.json')['$client']")"
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}$host"

fault() { # status; 0 clears it
  curl --silent --fail --output /dev/null -X POST \
    "http://127.0.0.1:$MOCK_PORT/__control/model-fault" -d "{\"model\":\"small-model\",\"status\":$1}"
}
trap 'fault 0 || true' EXIT

load() { # run, url, rate, prompt bytes, further k6 arguments
  local run="$1" url="$2" rate="$3" bytes="$4"
  shift 4
  k6 run --quiet -e ISSUER_URL="http://127.0.0.1:$ISSUER_PORT" -e CLIENT_ID="$client" \
    -e CLIENT_SECRET="$secret" -e TARGET_HOST="$host" -e RATE="$rate" -e DURATION="$DURATION" \
    -e PROMPT_BYTES="$bytes" -e TARGET_URL="$url/v1/chat/completions" \
    -e SUMMARY_FILE="$STACK_DIR/bench-m10-$run.json" "$@" tests/load/router.k6.js >/dev/null ||
    echo "$run: k6's own limits were missed"
}
measure() { # run, rate, prompt bytes, further k6 arguments for the edge
  local run="$1" rate="$2" bytes="$3"
  shift 3
  load "$run-mock" "http://127.0.0.1:$MOCK_PORT" "$rate" "$bytes"
  [[ "$run" != keyed-down ]] || fault 500
  load "$run" "https://$host" "$rate" "$bytes" -e EDGE="127.0.0.1:$EDGE_A_PORT" "$@"
  fault 0
  node -e '
    const [run, ...files] = process.argv.slice(1);
    const [mock, edge] = files.map((f) => JSON.parse(require("fs").readFileSync(f, "utf8")).metrics);
    const p95 = (metrics, name) => metrics[name].values["p(95)"];
    const added = p95(edge, "http_req_waiting") - p95(mock, "http_req_waiting");
    const open = p95(edge, "http_req_connecting") + p95(edge, "http_req_tls_handshaking");
    console.log(`${run}: added p95 ${added.toFixed(2)} ms, opening a connection p95 ` +
      `${open.toFixed(2)} ms, failed checks ${edge.checks.values.fails} of ` +
      `${edge.checks.values.passes + edge.checks.values.fails}`);
  ' "$run" "$STACK_DIR/bench-m10-$run-mock.json" "$STACK_DIR/bench-m10-$run.json"
}

measure usual "$RATE" 1024
measure new-conn "$RATE" 1024 -e NEW_CONNECTIONS=1
measure keyed-down "$RATE" 1024 -e IDEMPOTENCY=1
measure large "$((RATE / 10 > 0 ? RATE / 10 : 1))" 262144
