#!/usr/bin/env bash
# Breaks and repairs the local quota store (deploy/local/compose.yaml), for failure drills.
#   scripts/redis.sh stop | start           Redis stopped (the proxy cannot reach it)
#   scripts/redis.sh pause | resume         Redis frozen: connections open, nothing answers
#   scripts/redis.sh black-hole | restore   Redis cut off the network: no route, no address
#   scripts/redis.sh wrong-password | right-password
#                                           the proxy expects a password the routers do not have
#   scripts/redis.sh repair                 undo whichever of the above is in effect
#   scripts/redis.sh wait                   wait until a script runs through the proxy
# Every repair waits until the proxy can run a script on Redis again.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

compose=(docker compose -f deploy/local/compose.yaml)
proxy_dir="$STACK_DIR/proxy"

container() { "${compose[@]}" ps -aq "$1"; }

# The router's own path: through the proxy, with the router's proxy password.
probe() {
  local password
  password="$(node -p 'require(process.argv[1]).proxy' "$PWD/$STACK_DIR/keys/quota.json")"
  REDISCLI_AUTH="$password" "${compose[@]}" exec -T -e REDISCLI_AUTH redis \
    redis-cli --no-auth-warning -h proxy -p 6380 EVAL "return 1" 1 q:probe 2>/dev/null
}

wait_ready() {
  for _ in $(seq 1 100); do
    if curl --silent --fail --output /dev/null "http://127.0.0.1:$QUOTA_PROXY_ADMIN_PORT/ready" &&
      [[ "$(probe)" == "1" ]]; then
      echo "quota store ready"
      return 0
    fi
    sleep 0.2
  done
  echo "quota store not ready" >&2
  exit 1
}

# Replaces the proxy's password file by rename (see scripts/gen-keys.ts) and restarts the proxy.
set_proxy_password() {
  printf '%s' "$1" >"$proxy_dir/proxy-password.tmp"
  chmod 644 "$proxy_dir/proxy-password.tmp"
  mv "$proxy_dir/proxy-password.tmp" "$proxy_dir/proxy-password"
  "${compose[@]}" restart proxy >/dev/null
}

case "${1:-}" in
  stop) "${compose[@]}" stop -t 0 redis >/dev/null ;;
  start) "${compose[@]}" start redis >/dev/null && wait_ready ;;
  pause) "${compose[@]}" pause redis >/dev/null ;;
  resume) "${compose[@]}" unpause redis >/dev/null && wait_ready ;;
  black-hole)
    id="$(container redis)"
    network="$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' "$id")"
    echo "$network" >"$STACK_DIR/redis-network"
    docker network disconnect "$network" "$id"
    ;;
  restore)
    docker network connect --alias redis "$(cat "$STACK_DIR/redis-network")" "$(container redis)"
    rm -f "$STACK_DIR/redis-network"
    wait_ready
    ;;
  wrong-password)
    set_proxy_password "wrong-$(node -p 'require("node:crypto").randomUUID()')"
    for _ in $(seq 1 100); do
      curl --silent --fail --output /dev/null "http://127.0.0.1:$QUOTA_PROXY_ADMIN_PORT/ready" && break
      sleep 0.2
    done
    ;;
  right-password)
    set_proxy_password "$(node -p 'require(process.argv[1]).proxy' "$PWD/$STACK_DIR/keys/quota.json")"
    wait_ready
    ;;
  repair)
    id="$(container redis)"
    state="$(docker inspect -f '{{.State.Status}}' "$id")"
    [[ "$state" == "paused" ]] && "${compose[@]}" unpause redis >/dev/null
    [[ "$state" == "exited" ]] && "${compose[@]}" start redis >/dev/null
    if [[ -f "$STACK_DIR/redis-network" ]]; then
      network="$(cat "$STACK_DIR/redis-network")"
      if [[ -z "$(docker inspect -f "{{index .NetworkSettings.Networks \"$network\"}}" "$id" | grep -v '<no value>')" ]]; then
        docker network connect --alias redis "$network" "$id"
      fi
      rm -f "$STACK_DIR/redis-network"
    fi
    expected="$(node -p 'require(process.argv[1]).proxy' "$PWD/$STACK_DIR/keys/quota.json")"
    [[ "$(cat "$proxy_dir/proxy-password")" == "$expected" ]] || set_proxy_password "$expected"
    wait_ready
    ;;
  wait) wait_ready ;;
  *)
    echo "usage: $0 stop|start|pause|resume|black-hole|restore|wrong-password|right-password|repair|wait" >&2
    exit 2
    ;;
esac
