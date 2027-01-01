#!/usr/bin/env bash
# How long a router takes to start when 0, 1, 2 or 4 tenants carry the largest set of detectors,
# which are compiled into it (M10 plan, Task 5). Needs the stack up; starts one more router on a
# port of its own, several times per size, and stops it again.
#   TENANTS="0 1 2 4" TIMES=5 scripts/startup-time.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
port="${PORT:-3099}"
work="$STACK_DIR/startup"
mkdir -p "$work"
for tenants in ${TENANTS:-0 1 2 4}; do
  node scripts/startup-time.ts "$STACK_DIR/config.yaml" "$tenants" "$work/config-$tenants.yaml"
  began="$(date +%s)"
  scripts/build-regions.sh "$work/config-$tenants.yaml" "$work/$tenants" >/dev/null
  built=$(($(date +%s) - began))
  app="$work/$tenants/region-a/apps/router"
  sed -e "s#--from [^ ]*#--from $app#" -e "s#--listen [^ ]*#--listen 127.0.0.1:$port#" \
    "$STACK_DIR/run/router.cmd" >"$work/router.cmd"
  times=()
  for _ in $(seq 1 "${TIMES:-5}"); do
    began="$(date +%s%3N)"
    bash -c "exec $(cat "$work/router.cmd")" >"$work/router.log" 2>&1 &
    pid=$!
    until curl -sf -m1 -o /dev/null "http://127.0.0.1:$port/healthz"; do
      kill -0 "$pid" 2>/dev/null || { tail -5 "$work/router.log" >&2 && exit 1; }
      sleep 0.05
    done
    times+=($(($(date +%s%3N) - began)))
    kill "$pid"
    wait "$pid" || true
  done
  size=$(($(stat -c %s "$app/dist/router.wasm") / 1000000))
  echo "$tenants tenants: router file $size MB, both regions built in $built s, start ${times[*]} ms"
done
