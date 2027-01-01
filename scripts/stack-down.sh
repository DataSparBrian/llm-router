#!/usr/bin/env bash
# Stops everything scripts/stack-up.sh started. Logs stay in .stack/logs.
set -uo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

docker compose -f deploy/local/compose.yaml rm --stop --force edge-a edge-b

for file in "$STACK_DIR"/pids/*.pid; do
  [[ -e "$file" ]] || continue
  pid="$(cat "$file")"
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid"
    for _ in $(seq 1 50); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
    echo "stopped $(basename "$file" .pid)"
  fi
  rm -f "$file"
done
