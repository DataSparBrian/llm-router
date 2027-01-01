#!/usr/bin/env bash
# Finds the highest rate of the load mix that the running stack holds, then sends twice and four
# times as much (M10 plan, Task 5). "Held": at most 1% not served, and both latency targets met.
#   scripts/limits.sh rise                 tries RATES in turn, stops at the first one not held
#   HELD=<rate> scripts/limits.sh overload
# Start the stack with STACK_MIX=1 and STACK_TIMEOUTS=production, for `rise` also with a
# SITE_MAX_IN_FLIGHT that is never reached, and keep them set here.
#   RATES (default "25 50 75 100 150 200 300 400"), SECONDS_EACH (30), OVERLOAD_SECONDS (60)
#   ONLY_TENANT=mix-a-04                   all requests from this one tenant
# Every line also goes to .stack/limits/report.txt; each run's record is kept beside it.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
RATES="${RATES:-25 50 75 100 150 200 300 400}"
SECONDS_EACH="${SECONDS_EACH:-30}"
OVERLOAD_SECONDS="${OVERLOAD_SECONDS:-60}"
out="$STACK_DIR/limits"
mkdir -p "$out"

load() { # name, rate, seconds; leaves $out/<name>.jsonl and $out/<name>.use
  rm -f "$STACK_DIR/mix/requests.jsonl"
  RATE="$2" DURATION="$3s" scripts/mix.sh --no-audit >"$out/$1.log" 2>&1 &
  local run=$!
  # The set-up before the load must not count as use.
  until grep -qs '"since"' "$STACK_DIR/mix/requests.jsonl"; do
    kill -0 "$run" 2>/dev/null || break
    sleep 0.2
  done
  scripts/process-use.sh >"$out/$1.use"
  sleep "$(($3 - 2))"
  scripts/process-use.sh >>"$out/$1.use"
  wait "$run" || { tail -5 "$out/$1.log" >&2 && return 1; }
  cp "$STACK_DIR/mix/requests.jsonl" "$out/$1.jsonl"
}
say() { tee -a "$out/report.txt"; }

who="${ONLY_TENANT:-mix}"
case "${1:-}" in
  rise)
    held=""
    for rate in $RATES; do
      load "$who-$rate" "$rate" "$SECONDS_EACH"
      node scripts/load-report.ts held "$out/$who-$rate.jsonl" "$out/$who-$rate.use" "$rate" \
        "$SECONDS_EACH" | say || break
      held="$rate"
      sleep 3 # the last answers settle
    done
    echo "$who: highest rate held: ${held:-none}" | say
    ;;
  overload)
    : "${HELD:?HELD is the highest rate held, from 'rise'}"
    status=0
    for times in 2 4; do
      rate=$((HELD * times))
      AFTER_RATE="$HELD" load "$who-over-$times" "$rate" "$OVERLOAD_SECONDS"
      node scripts/load-report.ts overload "$out/$who-over-$times.jsonl" \
        "$out/$who-over-$times.use" "$rate" "$OVERLOAD_SECONDS" "$HELD" | say || missed=1
      # Four times the rate is for information.
      [[ "$times" == 4 ]] || status="${missed:-0}"
    done
    exit "$status"
    ;;
  *) echo "usage: limits.sh rise|overload" >&2 && exit 2 ;;
esac
