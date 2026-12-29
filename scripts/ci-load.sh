#!/usr/bin/env bash
# CI load check (M3 plan D7; M6 plan Task 0f): scripts/bench.sh at 20 streaming requests a second
# for 10 s against the CI stack, three times. Each run fails at once on errors or dropped
# requests; latency is judged on the median of the three runs (scripts/ci-load-median.ts):
# router-added p95 and the burst test's 429 p95, each under TARGET_MS. Runners differ in speed by
# more than a change usually costs, so a miss is judged again against the base commit's router on
# the same runner (scripts/ci-load-compare.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
STACK_DIR=.stack
TARGET_MS=50
RUNS=3
# The runs' own latency thresholds are set out of reach, so only errors fail a run.
UNREACHABLE_MS=600000
# On failure, count the reasons in the router's log: k6 reports only a share of failed requests.
# The burst test's 429s and the end-to-end tests' refusals are counted too.
print_reasons() {
  local status=$?
  if [[ "$status" == 0 ]]; then return; fi
  echo "== failed requests in the router's log, by reason"
  grep '"request_failed"' "$STACK_DIR/logs/router.log" | grep -o '"reason":"[A-Z_]*"' | sort | uniq -c || true
  echo "== the last five that were not refused for rate"
  grep '"request_failed"' "$STACK_DIR/logs/router.log" | grep -v RATE_LIMITED | tail -5 || true
  echo "== the last five lines from the Spin runtime itself"
  grep -v '^{' "$STACK_DIR/logs/router.log" | tail -5 || true
}
trap print_reasons EXIT
dirs=()
for run in $(seq 1 "$RUNS"); do
  echo "== CI load run $run of $RUNS"
  RATE=20 DURATION=10s TARGET_MS="$UNREACHABLE_MS" SKIP_ISSUER=1 SKIP_LEDGER=1 scripts/bench.sh
  dir="$STACK_DIR/ci-load-$run"
  mkdir -p "$dir"
  cp "$STACK_DIR"/bench-{mock,router,burst}.json "$dir/"
  dirs+=("$dir")
done
if node scripts/ci-load-median.ts "$TARGET_MS" "${dirs[@]}"; then exit 0; fi
echo "== over the target: comparing with the base commit on this machine"
scripts/ci-load-compare.sh
