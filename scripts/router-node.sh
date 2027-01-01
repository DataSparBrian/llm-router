#!/usr/bin/env bash
# Stops, starts and drains region-a's two routers in the local stack (ADR 0035). Node 1 is the
# process "router", node 2 is "router-2".
#   scripts/router-node.sh stop <1|2>    stops it as a crash would: it stays on the edge's list, and
#                                        its open answers are cut off
#   scripts/router-node.sh start <1|2>   starts it, and lists it once it can serve (/readyz)
#   scripts/router-node.sh drain <1|2>   the way to replace one: no new requests, wait for its open
#                                        answers (at most 630 s, the edge's limit), then stop it
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

usage() {
  echo "usage: $0 stop|start|drain <1|2>" >&2
  exit 2
}
name_of() { [[ "$1" == 1 ]] && echo router || echo router-2; }
port_of() { [[ "$1" == 1 ]] && echo "$ROUTER_PORT" || echo "$ROUTER_2_PORT"; }
[[ $# -eq 2 && "$2" =~ ^[12]$ ]] || usage
node="$2"
name="$(name_of "$node")"
port="$(port_of "$node")"
pidfile="$STACK_DIR/pids/$name.pid"

running() { [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }

# Sets this node's place on the edge's list: on, draining or off. Kept in a file per node, because
# the list is always written whole.
list_as() {
  echo "$1" >"$STACK_DIR/run/router-node-$node"
  local entries=() one state
  for one in 1 2; do
    state="$(cat "$STACK_DIR/run/router-node-$one" 2>/dev/null || echo on)"
    case "$state" in
      on) entries+=("127.0.0.1:$(port_of "$one")") ;;
      draining) entries+=("127.0.0.1:$(port_of "$one")=draining") ;;
    esac
  done
  node scripts/edge-routers.ts "$STACK_DIR/edge/region-a/routers.json" ${entries[@]+"${entries[@]}"}
}

# What the edge says about this node, for example "healthy" for health_flags.
at_edge() {
  curl --silent "http://127.0.0.1:$EDGE_A_ADMIN_PORT/clusters" |
    sed -n "s/^router::127.0.0.1:$port::$1:://p"
}

wait_until() { # seconds, what for, command...
  local deadline=$((SECONDS + $1)) what="$2"
  shift 2
  until "$@"; do
    if ((SECONDS >= deadline)); then
      echo "$name: gave up waiting for $what" >&2
      return 1
    fi
    sleep 0.2
  done
}
ready() { curl --silent --fail --max-time 2 --output /dev/null "http://127.0.0.1:$port/readyz"; }
edge_uses_it() { [[ "$(at_edge health_flags)" == healthy ]]; }
edge_drains_it() { [[ "$(at_edge health_flags)" == *draining* ]]; }
no_open_requests() { [[ "$(at_edge rq_active)" == 0 ]]; }

stop() {
  if running; then
    kill "$(cat "$pidfile")"
    for _ in $(seq 1 50); do
      running || break
      sleep 0.1
    done
    if running; then kill -9 "$(cat "$pidfile")"; fi
  fi
  rm -f "$pidfile"
}

case "$1" in
  stop) stop ;;
  start)
    if running; then
      echo "$name is already running" >&2
      exit 1
    fi
    list_as off
    # With the command that scripts/stack-up.sh kept.
    (eval "exec $(cat "$STACK_DIR/run/$name.cmd")") >>"$STACK_DIR/logs/$name.log" 2>&1 &
    echo $! >"$pidfile"
    wait_until 120 "/readyz (log: $STACK_DIR/logs/$name.log)" ready
    list_as on
    wait_until 10 "the edge" edge_uses_it
    ;;
  drain)
    list_as draining
    wait_until 10 "the edge" edge_drains_it
    sleep 0.5 # a request the edge was just handing over is counted by then
    wait_until 630 "its open requests" no_open_requests || true # the edge has ended them by now
    list_as off
    stop
    ;;
  *) usage ;;
esac
echo "$name: $1 done"
