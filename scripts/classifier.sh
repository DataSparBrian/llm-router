#!/usr/bin/env bash
# Breaks and repairs region-a's classifier service in the local stack, for M5 drills (plan Task 6).
#   scripts/classifier.sh stop | start        the process stopped: calls fail to connect
#   scripts/classifier.sh pause | resume      the process frozen: connections open, nothing answers
#   scripts/classifier.sh wrong-key | right-key
#                                             it accepts only a key the routers do not have
#   scripts/classifier.sh repair              undo whichever of the above is in effect
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh

name=classifier-a
pidfile="$STACK_DIR/pids/$name.pid"
wrong_key_marker="$STACK_DIR/run/$name.wrong-key"

healthy() { curl --silent --fail --max-time 1 --output /dev/null "http://127.0.0.1:$CLASSIFIER_A_PORT/healthz"; }
pid() { [[ -f "$pidfile" ]] && cat "$pidfile"; }

# `spin up` serves from a child process (`spin trigger http`), so a pause signals the whole tree.
tree() {
  local p="$1" child
  echo "$p"
  for child in $(pgrep -P "$p"); do tree "$child"; done
}
signal_tree() { kill "-$1" $(tree "$(pid)"); }

stop_it() {
  local p
  p="$(pid)" || return 0
  if kill -0 "$p" 2>/dev/null; then
    kill -CONT $(tree "$p") 2>/dev/null || true
    kill "$p"
    for _ in $(seq 1 50); do
      kill -0 "$p" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$p" 2>/dev/null && kill -9 "$p"
  fi
  rm -f "$pidfile"
}

# Restarts with the command scripts/stack-up.sh kept, or with the one given.
start_it() {
  local command="${1:-$(cat "$STACK_DIR/run/$name.cmd")}"
  stop_it
  (eval "exec $command") >>"$STACK_DIR/logs/$name.log" 2>&1 &
  echo $! >"$pidfile"
  for _ in $(seq 1 240); do
    healthy && return 0
    sleep 0.5
  done
  echo "$name did not start" >&2
  exit 1
}

case "${1:-}" in
  stop) stop_it ;;
  start) start_it ;;
  pause) signal_tree STOP ;;
  resume) signal_tree CONT ;;
  wrong-key)
    right="$STACK_DIR/secrets/region-a/classifier"
    wrong="$STACK_DIR/secrets/region-a/classifier-wrong-key"
    (umask 077 && mkdir -p "$wrong" && cp "$right"/* "$wrong/" &&
      node -p '"wrong-1:" + require("node:crypto").randomBytes(32).toString("base64url")' >"$wrong/assertion_keys")
    command="$(sed "s#$right #$wrong #" "$STACK_DIR/run/$name.cmd")"
    touch "$wrong_key_marker"
    start_it "$command"
    ;;
  right-key)
    rm -f "$wrong_key_marker"
    start_it
    ;;
  repair)
    if p="$(pid)"; then kill -CONT $(tree "$p") 2>/dev/null || true; fi
    if [[ -f "$wrong_key_marker" ]]; then
      rm -f "$wrong_key_marker"
      start_it
    fi
    healthy || start_it
    ;;
  *)
    echo "usage: $0 stop|start|pause|resume|wrong-key|right-key|repair" >&2
    exit 2
    ;;
esac
