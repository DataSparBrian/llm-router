#!/usr/bin/env bash
# After a failed integration job: says why requests failed, from the stack's logs. k6 reports only
# the share of failed requests, and a test only what it expected. Tests that cause failures on
# purpose are counted too, so read the times. Run after the containers' logs are saved.
set -euo pipefail
cd "$(dirname "$0")/.."
LOGS=.stack/logs

echo "== failed requests per router, by reason"
for log in "$LOGS"/router*.log; do
  grep '"request_failed"' "$log" | grep -o '"reason":"[A-Z_]*"' | sort | uniq -c |
    sed "s|^|$(basename "$log" .log) |" || true
done

echo "== the main router's last ledger and quota failures"
grep -E '"(ledger_unavailable|ledger_breaker_open|quota_store_unavailable)"' "$LOGS/router.log" | tail -15 || true

echo "== the ledgers' last errors"
for log in "$LOGS"/ledger-a.log "$LOGS"/ledger-global.log; do
  grep -E '"level":"(warn|error)"' "$log" | tail -10 || true
done

# A statement's duration leaves out its commit, so a slow disk shows up as lock timeouts instead.
echo "== PostgreSQL: cancelled statements, statements over 100 ms, and how long checkpoints took"
grep -E 'canceling statement|duration: |checkpoint complete' "$LOGS/containers.log" | cut -c1-250 | tail -30 || true
