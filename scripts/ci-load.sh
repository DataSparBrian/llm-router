#!/usr/bin/env bash
# CI load check (plan D7): scripts/bench.sh at 20 streaming requests a second for 10 s, against
# the CI stack: router-added p95 under 50 ms, and the burst test. Until BLOCKING_FROM a missed
# threshold is reported as a warning; from that date it fails the job.
set -uo pipefail
cd "$(dirname "$0")/.."
BLOCKING_FROM="2026-12-23"
RATE=20 DURATION=10s TARGET_MS=50 SKIP_ISSUER=1 SKIP_LEDGER=1 scripts/bench.sh
status=$?
if ((status != 0)) && [[ "$(date -u +%F)" < "$BLOCKING_FROM" ]]; then
  echo "::warning::load thresholds missed (exit $status); this check blocks from $BLOCKING_FROM"
  exit 0
fi
exit "$status"
