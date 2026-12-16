#!/usr/bin/env bash
# Installs a pinned k6 release after checking its SHA-256, for CI and test machines.
# Usage: scripts/install-k6.sh <install-dir>   (Linux x86-64 or arm64)
set -euo pipefail

VERSION="v2.4.0"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ARCH=amd64 SHA256="5a5ecf23529ccf93135bc7e5b0c1cd5126ecf5f2672e22eed1556a0ab74abb87" ;;
  Linux-aarch64) ARCH=arm64 SHA256="7bb415f59d81ad649a86f6da6b3e1bd2e4e64e84909deef13e9bca70608abccb" ;;
  *)
    echo "install-k6.sh supports Linux x86-64 and arm64 only" >&2
    exit 1
    ;;
esac
NAME="k6-${VERSION}-linux-${ARCH}"
URL="https://github.com/grafana/k6/releases/download/${VERSION}/${NAME}.tar.gz"

install_dir="${1:?usage: install-k6.sh <install-dir>}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl --fail --silent --show-error --location --retry 3 --output "$work/$NAME.tar.gz" "$URL"
echo "${SHA256}  $work/$NAME.tar.gz" | sha256sum --check --strict -
tar -xzf "$work/$NAME.tar.gz" -C "$work" "$NAME/k6"
mkdir -p "$install_dir"
install -m 0755 "$work/$NAME/k6" "$install_dir/k6"
"$install_dir/k6" version
