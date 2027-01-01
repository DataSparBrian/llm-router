#!/usr/bin/env bash
# Starts a service with its secrets, read once from files (ADR 0032).
#   scripts/with-secrets.sh <directory> <name>... -- <command> [argument]...
# Each <name> is a file in the directory and the Spin variable that gets its content, without the
# newline at its end. Nothing starts when a file is missing, empty, or readable by everyone on the
# machine; the message names the file, never the content. The values are in the environment of the
# command, not in its arguments, which every user of the machine can list.
set -euo pipefail

usage() {
  echo "usage: $0 <directory> <name>... -- <command> [argument]..." >&2
  exit 2
}
refuse() {
  echo "secret file $1 $2" >&2
  exit 1
}

directory="${1:-}"
[[ -n "$directory" && "$directory" != "--" ]] || usage
shift
while (($# > 0)) && [[ "$1" != "--" ]]; do
  name="$1"
  shift
  [[ "$name" =~ ^[a-z][a-z0-9_]*$ ]] || usage
  file="$directory/$name"
  [[ -f "$file" ]] || refuse "$file" "is missing"
  # -L: platforms often mount secrets as links, and the link's own mode says nothing.
  [[ -z "$(find -L "$file" -perm -004)" ]] || refuse "$file" "is readable by everyone (chmod o-r)"
  [[ -r "$file" ]] || refuse "$file" "cannot be read by this user"
  value="$(<"$file")"
  [[ -n "$value" ]] || refuse "$file" "is empty"
  export "SPIN_VARIABLE_$(tr '[:lower:]' '[:upper:]' <<<"$name")=$value"
done
(($# > 1)) || usage
shift
exec "$@"
