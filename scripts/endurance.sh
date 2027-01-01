#!/usr/bin/env bash
# One long run of the load mix with the audit after it: neither the time per request nor the memory
# of any part may grow (M10 plan, Task 5). Compares the last sixth of the run with the second one.
#   RATE=<half the highest rate held> DURATION_S=3600 scripts/endurance.sh
# Start the stack with STACK_MIX=1 and STACK_TIMEOUTS=production, and keep them set here.
# Results: .stack/endurance/
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
DURATION_S="${DURATION_S:-3600}"
out="$STACK_DIR/endurance"
mkdir -p "$out"
: >"$out/use"
(while sleep "$((DURATION_S / 120 + 1))"; do scripts/process-use.sh >>"$out/use"; done) &
sampler=$!
trap 'kill "$sampler" 2>/dev/null || true' EXIT
status=0
RATE="${RATE:-25}" DURATION="${DURATION_S}s" scripts/mix.sh | tee "$out/audit.txt" || status=1
kill "$sampler" 2>/dev/null || true
cp "$STACK_DIR/mix/requests.jsonl" "$out/requests.jsonl"
node scripts/load-report.ts endurance "$out/requests.jsonl" "$out/use" "$DURATION_S" |
  tee "$out/report.txt" || status=1
exit "$status"
