#!/usr/bin/env bash
# One line of JSON per call: the processor time (seconds since each process began) and the memory
# (MB, resident) of every part of the local stack, added up by part. For the load runs of the M10
# plan, Task 5: two calls give what a part used in between.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
apps="$ROUTER_PORT=router $ROUTER_2_PORT=router $ROUTER_B_PORT=router \
$GATEWAY_PORT=gateway $GATEWAY_B_PORT=gateway $GATEWAY_PROVIDER_PORT=gateway \
$ISSUER_PORT=issuer $ISSUER_B_PORT=issuer $CLASSIFIER_A_PORT=classifier $CLASSIFIER_B_PORT=classifier \
$LEDGER_A_PORT=ledger $LEDGER_B_PORT=ledger $LEDGER_GLOBAL_PORT=ledger-global"
ps -eo cputimes=,rss=,args= | awk -v at="$(date +%s)" -v apps="$apps" '
  BEGIN { n = split(apps, list, " "); for (i = 1; i <= n; i++) { split(list[i], one, "="); app[one[1]] = one[2] } }
  function part() {
    if ($0 ~ /k6 run/) return "k6"
    if ($0 ~ /mock-provider|PROVIDER|mock.*cli/) return "providers"
    # Spin serves from a child process that shows its address but not its app.
    if (match($0, /spin trigger http .*--listen [0-9.]+:[0-9]+/)) {
      port = substr($0, RSTART, RLENGTH); sub(/.*:/, "", port); return app[port]
    }
    if ($0 ~ /^ *[0-9]+ +[0-9]+ +([^ ]*\/)?envoy /) return "envoy"
    if ($0 ~ /^ *[0-9]+ +[0-9]+ +([^ ]*\/)?redis-server/) return "redis"
    if ($0 ~ /^ *[0-9]+ +[0-9]+ +([^ ]*\/)?postgres/) return "postgres"
    if ($0 ~ /otelcol/) return "collector"
    if ($0 ~ /jaeger/) return "jaeger"
    return ""
  }
  { p = part(); if (p != "") { cpu[p] += $1; rss[p] += $2 } }
  END {
    printf "{\"at\":%d,\"parts\":{", at
    for (p in cpu) { printf "%s\"%s\":{\"cpuSeconds\":%d,\"mb\":%d}", sep, p, cpu[p], rss[p] / 1024; sep = "," }
    print "}}"
  }'
