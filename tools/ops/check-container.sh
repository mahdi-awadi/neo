#!/usr/bin/env bash
# Measure the frozen queue using only a generated bundle and disposable tmpfs.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/ops/local-docker.sh
image=oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7
root=$(mktemp -d)
trap 'rm -f -- "$root/drill.js"; rmdir "$root"' EXIT
bun build --target bun tools/ops/drill.ts --outfile "$root/drill.js" >/dev/null
chmod 444 "$root/drill.js"
run_local_image --rm --init --read-only --user 65534:65534 --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 64 --memory 512m --cpus 1 \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=128m --mount "type=bind,source=$root/drill.js,target=/drill.js,readonly" \
  -e HOME=/tmp "$image" bun --no-env-file /drill.js
