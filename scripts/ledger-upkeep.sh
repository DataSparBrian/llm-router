#!/usr/bin/env bash
# Local stack: gives every dev tenant a budget once the global ledger answers, then runs the expiry
# sweep (M4 plan D7) on both regional ledgers every 30 s, as an operator's scheduler would.
# Started and stopped by scripts/stack-up.sh and scripts/stack-down.sh.
set -uo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

# 1,000,000 currency units a month each: more than any test spends. Tests that need a small or
# exhausted budget set their own tenant's budget.
DEV_TENANTS=(dev-tenant-a dev-tenant-b dev-tenant-std dev-tenant-flex dev-tenant-burst dev-tenant-load
  dev-tenant-table dev-tenant-open dev-tenant-free dev-tenant-internal dev-tenant-load-free
  dev-tenant-decide dev-tenant-cheaper dev-tenant-provider)
DEV_ALLOWANCE_MICRO=1000000000000

admin() { node scripts/ledger-admin.ts "$@"; }

for _ in $(seq 1 120); do
  curl --silent --fail --output /dev/null "http://127.0.0.1:$LEDGER_GLOBAL_PORT/healthz" && break
  sleep 0.5
done
for tenant in "${DEV_TENANTS[@]}"; do
  until admin budget "$tenant" "$DEV_ALLOWANCE_MICRO" stop; do sleep 1; done
done
touch "$STACK_DIR/ledger-seeded"
echo "dev budgets set"

while true; do
  sleep 30
  admin expire region-a
  admin expire region-b
done
