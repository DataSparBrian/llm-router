#!/usr/bin/env bash
# For a CI runner too slow for the load check's fixed target: is this commit slower than its base?
# Builds the base commit's router and starts it beside this one, both fresh, with the same stack
# behind them. The base gets its own dev config, with this stack's keys and clients, so the check
# also works when a change alters the config format. Loads them in turn, three times, and compares
# the medians (scripts/ci-load-median.ts compare). Exits 1 if this commit is slower than allowed,
# or if the base cannot be built or run with this commit's stack.
#   scripts/ci-load-compare.sh [base commit]   default HEAD^: on a pull request's merge commit, and
#                                              on a squash merge, that is main before the change
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
base_commit="${1:-HEAD^}"
base_dir="$STACK_DIR/base"
CHANGED_PORT=3101
BASE_PORT=3102
RUNS=3
UNREACHABLE_MS=600000 # as in ci-load.sh: only errors fail a run

echo "== building the base router, $(git rev-parse --short "$base_commit")"
git worktree remove --force "$base_dir" 2>/dev/null || true
git worktree add --detach "$base_dir" "$base_commit"
# In the base commit's directory: the base's own dev config, for this stack.
write_base_config() {
  node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const [base, stack] = process.argv.slice(1);
    const read = (file) => JSON.parse(readFileSync(`${stack}/keys/${file}.json`, "utf8"));
    const { stackConfig } = await import(`${base}/scripts/gen-keys.ts`);
    const retired = { region: "region-a", ...read("region-a/signing").publicJwk };
    const example = readFileSync(`${base}/config/example.yaml`, "utf8");
    const config = stackConfig(example, read("clients"), [retired]);
    writeFileSync(`${stack}/base-config.yaml`, config);
  ' "$PWD" "$stack"
}
stack="$PWD/$STACK_DIR"
(cd "$base_dir" && npm ci && write_base_config &&
  node scripts/gen-config.ts "$stack/base-config.yaml" && npm run build --workspace apps/router) >"$STACK_DIR/logs/base-build.log" 2>&1 || {
  tail -20 "$STACK_DIR/logs/base-build.log" >&2
  echo "the base router does not build; nothing to compare with" >&2
  exit 1
}

router_build="$BUILD_DIR/region-a/apps/router"
pids=()
stop_routers() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
}
trap stop_routers EXIT

# Starts a copy of the stack's router: its kept command, with another app, port and breaker store.
start_copy() { # name, app directory, port
  local config="$STACK_DIR/$1-runtime-config.toml" command
  rm -f "$STACK_DIR/$1-breaker.db"
  sed "s#router-breaker.db#$1-breaker.db#" "$STACK_DIR/router-runtime-config.toml" >"$config"
  command="$(sed -e "s#--from $router_build #--from $2 #" -e "s#127.0.0.1:$ROUTER_PORT #127.0.0.1:$3 #" \
    -e "s#$STACK_DIR/router-runtime-config.toml#$config#" "$STACK_DIR/run/router.cmd")"
  (eval "exec $command") >"$STACK_DIR/logs/$1.log" 2>&1 &
  pids+=($!)
  for _ in $(seq 1 240); do
    curl --silent --fail --output /dev/null "http://127.0.0.1:$3/healthz" && return 0
    sleep 0.5
  done
  echo "$1 did not start (see $STACK_DIR/logs/$1.log)" >&2
  exit 1
}
start_copy load-changed "$router_build" "$CHANGED_PORT"
start_copy load-base "$base_dir/apps/router" "$BASE_PORT"

load() { # name, port, run
  local dir="$STACK_DIR/ci-$1-$3"
  echo "== $1, run $3 of $RUNS"
  ROUTER_PORT="$2" RATE=20 DURATION=10s TARGET_MS="$UNREACHABLE_MS" SKIP_ISSUER=1 SKIP_LEDGER=1 \
    scripts/bench.sh
  mkdir -p "$dir"
  cp "$STACK_DIR"/bench-{mock,router,burst}.json "$dir/"
}
changed=()
base=()
for run in $(seq 1 "$RUNS"); do
  # The order alternates, so neither router always runs first.
  if ((run % 2)); then
    load load-changed "$CHANGED_PORT" "$run"
    load load-base "$BASE_PORT" "$run"
  else
    load load-base "$BASE_PORT" "$run"
    load load-changed "$CHANGED_PORT" "$run"
  fi
  changed+=("$STACK_DIR/ci-load-changed-$run")
  base+=("$STACK_DIR/ci-load-base-$run")
done
join() { local IFS=,; echo "$*"; }
node scripts/ci-load-median.ts compare "$(join "${changed[@]}")" "$(join "${base[@]}")"
