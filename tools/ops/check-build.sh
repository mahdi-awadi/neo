#!/usr/bin/env bash
# Local development evidence only. Never publish, sign or contact an application provider.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
source tools/security/images.env
artifacts_only=false
if [[ ${1:-} == --artifacts-only ]]; then
  artifacts_only=true
  shift
  [[ $# == 1 ]] || exit 2
else
  [[ $# == 2 ]] || exit 2
  cache=${2:?Use a local Trivy cache with a current DB}
fi
out=${1:?Use a new absolute directory outside the checkout}
case "$out" in /*) ;; *) exit 2;; esac
[[ "$(realpath -m "$out")" == "$out" && "$out" != "$PWD" && "$out" != "$PWD/"* && ! -e "$out" ]]
revision=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
check_tree() {
  [[ "$(git rev-parse HEAD)" == "$revision" && -z "$(git status --porcelain --untracked-files=all)" ]] || {
    echo "A clean local revision is required." >&2
    return 1
  }
}
check_tree
if [[ $artifacts_only == false ]]; then
  [[ "$(realpath "$cache")" == "$cache" && -f "$cache/db/trivy.db" ]]
  source tools/ops/local-docker.sh
  # Reject an expired or implausibly dated feed before running offline.
  bun --no-env-file -e '
    const meta = await Bun.file(process.argv.at(-1)).json();
    const now=Date.now();
    if (!(Date.parse(meta.UpdatedAt)<=now && now<Date.parse(meta.NextUpdate))) throw Error("Refresh the Trivy database");
  ' "$cache/db/metadata.json"
fi
mkdir "$out"
mkdir -p "$out"/{web,manifests/apps/{web,mobile},manifests/tools/scheduler-lab}
cp package.json bun.lock "$out/manifests/"
cp apps/web/{package.json,bun.lock} "$out/manifests/apps/web/"
cp apps/mobile/{package.json,package-lock.json} "$out/manifests/apps/mobile/"
cp tools/scheduler-lab/go.{mod,sum} "$out/manifests/tools/scheduler-lab/"
scan_dependencies() {
  run_local_image --rm --cap-drop ALL --security-opt=no-new-privileges \
    --user "$(id -u):$(id -g)" -e HOME=/tmp --mount "type=bind,source=$out/manifests,target=/src,readonly" \
    --mount "type=bind,source=$cache,target=/cache" "$TRIVY_IMAGE" fs --cache-dir /cache \
    --offline-scan --skip-db-update --skip-java-db-update --scanners vuln --include-dev-deps --no-progress "$@" /src
}
check_inputs() {
  local name
  for name in package.json bun.lock apps/web/{package.json,bun.lock} apps/mobile/{package.json,package-lock.json} tools/scheduler-lab/go.{mod,sum}; do
    git show "$revision:$name" | cmp - "$out/manifests/$name"
  done
}
check_inputs
if [[ $artifacts_only == false ]]; then
  scan_dependencies --format json --severity HIGH,CRITICAL --exit-code 1 > "$out/dependencies.json"
  scan_dependencies --format cyclonedx > "$out/sbom.cdx.json"
fi
cp apps/web/{index.html,style.css} "$out/web/"
bun --no-env-file build apps/web/app.tsx --target browser --minify --define 'process.env.NODE_ENV="production"' --outfile "$out/web/app.js" >&2
(
  cd apps/mobile
  env -i PATH="$PATH" HOME="$HOME" CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1 EXPO_NO_DOTENV=1 \
    sh checks/export.sh --platform ios --platform android --output-dir "$out/mobile" >&2
)
check_tree
check_inputs
if [[ $artifacts_only == true ]]; then
  bun --no-env-file tools/ops/build-evidence.ts --artifacts "$out" "$revision" "$tree" > "$out/artifacts.json"
  bun --no-env-file tools/ops/build-evidence.ts --verify-artifacts "$out" "$revision" "$tree"
  exit 0
fi
bun --no-env-file tools/ops/build-evidence.ts "$out" "$revision" "$tree" > "$out/development.json"
bun --no-env-file tools/ops/build-evidence.ts --verify "$out" "$revision" "$tree"
