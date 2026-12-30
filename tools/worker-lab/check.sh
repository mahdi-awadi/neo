#!/usr/bin/env bash
# No account login, provider transport, daemon mounts or project config.
set -euo pipefail
cd "$(dirname "$0")/../.."
control=${1:-}
[[ $# -le 1 && ( $# == 0 || -x "$control" ) ]] || exit 2
source tools/ops/local-docker.sh
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
image=oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7
bun build tools/worker-lab/replay.ts --target=bun --outfile="$root/run.js" >/dev/null
mkdir "$root/work"
printf 'P01\n' > "$root/work/evidence"
chmod 755 "$root/work"
chmod 444 "$root/run.js" "$root/work/evidence"
invoke() {
  # Allow for local Docker startup and teardown on busy hosts. A timeout is never a denial.
  timeout 45 "${isolated_image[@]}" --rm -i --init --read-only --user 65534:65534 \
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
    bun --no-env-file tools/worker-lab/audit.ts "$sdk" "$mode" < "$root/trace"
    if [[ -n "$control" ]]; then
      "$control" validate < "$root/trace" | grep -q '"ok":true'
    fi
    printf '{"provider":"%s","case":"%s","validated":true}\n' "$sdk" "$mode"
  done
  for change in '"P01" "P02"' '"subscription" "api"' '"read" "write"' '"epoch":2 "epoch":1'; do
    denied=${initial/${change% *}/${change#* }}
    code=0
    printf '%s\n' "$denied" | invoke "$sdk" success > "$root/trace" || code=$?
    if [[ $code != 1 || -s "$root/trace" ]]; then
      printf 'Unexpected worker denial result (%s, exit %s)\n' "$sdk" "$code" >&2
      exit 1
    fi
  done
  printf '{"provider":"%s","refused":["foreign_project","api","write","old_epoch"]}\n' "$sdk"
done
