#!/bin/sh
# Build only from selected source, a local Node binary and a fresh offline npm install.
set -eu
cd "$(dirname "$0")/.."
test "$(uname -s)" = Linux
base="$(awk '/^FROM /{print $2}' Dockerfile)"
docker image inspect "$base" >/dev/null
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT
app="$context/apps/mobile"
mkdir -p "$app" "$context/contracts"
cp Dockerfile "$context/"
cp "$(node -p process.execPath)" "$context/node"
cp ../../contracts/ui.ts "$context/contracts/"
cp package.json package-lock.json "$app/"
(cd "$app" && npm ci --offline --ignore-scripts --no-audit --no-fund)
tar -cf - app.json App.tsx index.ts tsconfig.json jest.config.cjs assets/neo.png \
  src/*.ts src/*.tsx src/locales/en/*.json src/locales/ar/*.json \
  checks/export.sh checks/hermes/build/bin/hermesc checks/*.check.mts checks/*.screen.tsx | tar -xf - -C "$app"
docker build --pull=false --network=none --iidfile "$context/image-id" "$context"
docker run --rm --pull=never --network=none --cap-drop=ALL --security-opt=no-new-privileges \
  --read-only --tmpfs /tmp:rw,exec,mode=1777 --tmpfs /opt/neo/apps/mobile/.expo:rw,mode=1777 \
  "$(cat "$context/image-id")"
