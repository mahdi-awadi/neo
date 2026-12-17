#!/usr/bin/env bash
# Run from a clean checkout after both frozen installs. No daemon, keys or state are mounted.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${DOCKER_HOST:-unix:///var/run/docker.sock}" in unix://*) ;; *) echo "Use a local Docker socket." >&2; exit 2;; esac
image=oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7
mounts=()
for path in src contracts tools/claude-token-audit.ts tools/security/guard.ts tools/disk/cleanup.ts tools/console-demo apps/web node_modules package.json; do
  [[ -e "$path" && ! -L "$path" ]] || exit 2
  mounts+=(--mount "type=bind,source=$PWD/$path,target=/app/$path,readonly")
done
uid=$(id -u)
if [[ "$uid" == 0 ]]; then uid=65534; fi
docker run --rm --init --network none --read-only --user "$uid:$(id -g)" \
  --pids-limit 128 --cpus 2 --memory 1g --cap-drop ALL --security-opt no-new-privileges \
  "${mounts[@]}" --workdir /app --tmpfs /tmp:rw,nosuid,nodev,noexec,size=128m \
  -e HOME=/tmp -e NEO_WORKSPACE=1 -e NEO_COMPANION=1 -e NEO_COMPANION_READ_ONLY=1 \
  "$image" bun --no-env-file tools/console-demo/check.ts
