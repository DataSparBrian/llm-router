#!/usr/bin/env bash
# Sends the load mix through both edges of the running local stack, then audits what every part kept
# (M10 plan, Task 3).
#   RATE=10 DURATION=30s scripts/mix.sh [--no-audit]
# Start the stack with STACK_MIX=1 (scripts/stack-env.sh), and keep it set for this script.
# SEED (default 1) decides the requests; ONLY_TENANT=<tenant> sends them all as one tenant. Results: .stack/mix/requests.jsonl, the client's record, and
# .stack/mix/since, when the run began.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

[[ -n "$STACK_MIX" ]] || { echo "start the stack and this script with STACK_MIX=1" >&2 && exit 2; }
RATE="${RATE:-10}"
DURATION="${DURATION:-30s}"
[[ "$DURATION" =~ ^([0-9]+)(s|m|h)$ ]] || { echo "DURATION must be like 30s, 5m or 1h" >&2 && exit 2; }
seconds="${BASH_REMATCH[1]}"
case "${BASH_REMATCH[2]}" in m) seconds=$((seconds * 60)) ;; h) seconds=$((seconds * 3600)) ;; esac

dir="$STACK_DIR/mix"
mkdir -p "$dir"
node scripts/mix-tenants.ts "$dir/tenants.json" "$((RATE * seconds))"
rm -f "$dir/requests.jsonl"
# The hostnames lead to this machine, so a proxy set in the environment must not get them.
export NO_PROXY=".$HOST_DOMAIN,127.0.0.1" no_proxy=".$HOST_DOMAIN,127.0.0.1"
k6 run --quiet --no-usage-report --log-format raw --console-output "$dir/requests.jsonl" \
  -e TENANTS="$PWD/$dir/tenants.json" -e RUN="$(date +%s | tail -c 7)" -e SEED="${SEED:-1}" \
  -e RATE="$RATE" -e DURATION="$DURATION" -e AFTER_RATE="${AFTER_RATE:-0}" \
  -e EDGE_A="127.0.0.1:$EDGE_A_PORT" -e EDGE_B="127.0.0.1:$EDGE_B_PORT" tests/load/mix.k6.js
node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").split("\n")[0]).since' \
  "$PWD/$dir/requests.jsonl" >"$dir/since"
[[ "${1:-}" == --no-audit ]] && exit 0
node scripts/audit.ts --record "$dir/requests.jsonl" --since "$(cat "$dir/since")"
