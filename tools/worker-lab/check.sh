#!/usr/bin/env bash
# No account login, provider transport, daemon mounts or project config.
set -euo pipefail
cd "$(dirname "$0")/../.."
control=${1:?Pass the path of the locally built neo-control validator}
[[ -x "$control" ]] || exit 2
case "${DOCKER_HOST:-unix:///var/run/docker.sock}" in unix://*) ;; *) echo 'Use a local Docker socket.' >&2; exit 2;; esac
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
image=oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7
bun build tools/worker-lab/replay.ts --target=bun --outfile="$root/run.js" >/dev/null
mkdir "$root/work"
printf 'P01\n' > "$root/work/evidence"
chmod 755 "$root/work"
chmod 444 "$root/run.js" "$root/work/evidence"
invoke() {
  timeout 15 docker run --rm -i --init --network none --read-only --user 65534:65534 \
    --pids-limit 64 --cpus 1 --memory 256m --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,source=$root/work,target=/work,readonly" \
    --mount "type=bind,source=$root/run.js,target=/run.js,readonly" \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=32m --workdir /work -e HOME=/tmp -e NEO_SANDBOX_TEST=1 \
    "$image" bun --no-env-file /run.js "$@"
}
for sdk in claude codex; do
  initial=$(printf '{"v":1,"type":"start","job":"job1","project":"P01","epoch":2,"seq":1,"provider":"%s","billing":"subscription","capabilities":["read"]}' "$sdk")
  for mode in success cancel; do
    printf '%s\n' "$initial" | invoke "$sdk" "$mode" > "$root/trace"
    "$control" validate < "$root/trace" | grep -q '"ok":true'
    printf '{"provider":"%s","case":"%s","validated":true}\n' "$sdk" "$mode"
  done
  for change in '"P01" "P02"' '"subscription" "api"' '"read" "write"' '"epoch":2 "epoch":1'; do
    denied=${initial/${change% *}/${change#* }}
    code=0
    printf '%s\n' "$denied" | invoke "$sdk" success > "$root/trace" || code=$?
    [[ $code == 1 && ! -s "$root/trace" ]] || exit 1
  done
  printf '{"provider":"%s","refused":["foreign_project","api","write","old_epoch"]}\n' "$sdk"
done
