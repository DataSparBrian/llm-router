#!/usr/bin/env bash
# CI only: pull Docker Hub images through Google's public Docker Hub mirror (mirror.gcr.io); the
# daemon falls back to Docker Hub for anything the mirror lacks. GitHub's shared runners often hit
# Docker Hub's anonymous pull limit (429 on auth.docker.io). Every image in this repo is pinned by
# digest, so the mirror cannot change what runs.
set -euo pipefail
config=/etc/docker/daemon.json
current="$(sudo cat "$config" 2>/dev/null || echo '{}')"
jq '. + {"registry-mirrors": ["https://mirror.gcr.io"]}' <<<"$current" | sudo tee "$config" >/dev/null
sudo systemctl restart docker
echo "registry mirrors: $(docker info --format '{{.RegistryConfig.Mirrors}}')"
