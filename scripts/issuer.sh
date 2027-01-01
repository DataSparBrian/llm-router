#!/usr/bin/env bash
# Stops or (re)starts a region's token issuer in the local stack, for outage and key-rotation drills.
# The region is region-a unless ISSUER_REGION=region-b.
#   scripts/issuer.sh stop
#   scripts/issuer.sh start [current|next] [publish-next]
#     current | next   which key in .stack/keys/<region> signs tokens (default: current = signing.json)
#     publish-next     also publish next.json's public key (step 1 of a rotation)
# The current key stays published after signing moves to next.json: gen-keys.ts lists it under
# previous_public_keys in .stack/config.yaml. The log is appended to .stack/logs/issuer.log
# (issuer-b.log for region-b).
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

region="${ISSUER_REGION:-region-a}"
case "$region" in
  region-a) name=issuer port="$ISSUER_PORT" ;;
  region-b) name=issuer-b port="$ISSUER_B_PORT" ;;
  *) echo "unknown region: $region (region-a or region-b)" >&2 && exit 2 ;;
esac
keys="$STACK_DIR/keys/$region"
pidfile="$STACK_DIR/pids/$name.pid"
log="$STACK_DIR/logs/$name.log"
health="http://127.0.0.1:$port/healthz"

json_field() { # file, top-level field; objects are printed as JSON
  node -e 'const v = require(process.argv[1])[process.argv[2]];
    process.stdout.write(typeof v === "string" ? v : JSON.stringify(v))' "$PWD/$1" "$2"
}

stop() {
  if [[ -f "$pidfile" ]]; then
    local pid
    pid="$(cat "$pidfile")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid"
      for _ in $(seq 1 50); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.1
      done
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
    fi
    rm -f "$pidfile"
  fi
  for _ in $(seq 1 50); do
    curl --silent --output /dev/null "$health" || return 0
    sleep 0.1
  done
  echo "$name still answering on $health" >&2
  exit 1
}

start() {
  local signer="${1:-current}" publish="${2:-}" file secrets next_public=""
  case "$signer" in
    current) file="$keys/signing.json" secrets="$STACK_DIR/secrets/$region/issuer" ;;
    next) file="$keys/next.json" secrets="$STACK_DIR/secrets/$region/issuer-next" ;;
    *) echo "usage: $0 start [current|next] [publish-next]" >&2 && exit 2 ;;
  esac
  if [[ "$publish" == "publish-next" ]]; then
    next_public="$(json_field "$keys/next.json" publicJwk)"
  elif [[ -n "$publish" ]]; then
    echo "usage: $0 start [current|next] [publish-next]" >&2 && exit 2
  fi
  stop
  mkdir -p "$STACK_DIR/logs" "$STACK_DIR/pids" "$STACK_DIR/run"
  local command=(
    scripts/with-secrets.sh "$secrets" signing_key -- env
    SPIN_VARIABLE_SIGNING_KID="$(json_field "$file" kid)"
    SPIN_VARIABLE_NEXT_PUBLIC_KEY="$next_public"
    spin up --from "$BUILD_DIR/$region/apps/issuer" --listen "127.0.0.1:$port"
  )
  printf '%q ' "${command[@]}" >"$STACK_DIR/run/$name.cmd" # as stack-up.sh does for the others
  "${command[@]}" >>"$log" 2>&1 &
  echo $! >"$pidfile"
  for _ in $(seq 1 300); do
    if curl --silent --fail --output /dev/null "$health"; then
      echo "$name up (signing with $signer${publish:+, $publish})"
      return 0
    fi
    sleep 0.1
  done
  echo "$name did not start; see $log" >&2
  exit 1
}

case "${1:-}" in
  stop) stop ;;
  start) start "${2:-}" "${3:-}" ;;
  *) echo "usage: $0 stop | start [current|next] [publish-next]" >&2 && exit 2 ;;
esac
