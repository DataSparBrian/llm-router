#!/usr/bin/env bash
# Shows what the router does, in eight steps on the running local stack (scripts/demo.ts), and checks
# each result. Start the stack with STACK_MIX=1, and keep it set for this script.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
[[ -n "$STACK_MIX" ]] || { echo "start the stack and this script with STACK_MIX=1" >&2 && exit 2; }
scripts/wait-ready.sh >/dev/null
exec node scripts/demo.ts
