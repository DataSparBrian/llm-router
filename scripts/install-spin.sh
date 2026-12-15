#!/usr/bin/env bash
# Installs a pinned Spin release after checking its SHA-256, for CI and test machines.
# Usage: scripts/install-spin.sh <install-dir>   (Linux x86-64 only)
set -euo pipefail

VERSION="v4.3.1"
SHA256="85b092600424a874d5ec2e603e56c8264e84ae2f4d8848a350c0dfe7dd0b850b"
ARCHIVE="spin-${VERSION}-linux-amd64.tar.gz"
URL="https://github.com/spinframework/spin/releases/download/${VERSION}/${ARCHIVE}"

install_dir="${1:?usage: install-spin.sh <install-dir>}"
if [[ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]]; then
  echo "install-spin.sh supports Linux x86-64 only" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl --fail --silent --show-error --location --retry 3 --output "$work/$ARCHIVE" "$URL"
echo "${SHA256}  $work/$ARCHIVE" | sha256sum --check --strict -
tar -xzf "$work/$ARCHIVE" -C "$work" spin
mkdir -p "$install_dir"
install -m 0755 "$work/spin" "$install_dir/spin"
"$install_dir/spin" --version
