#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1
# Metro otherwise allocates numeric IDs from a counter shared by both platforms.
export EXPO_USE_METRO_REQUIRE=1 REACT_NATIVE_OVERRIDE_HERMES_DIR="$PWD/checks/hermes"
node node_modules/expo/bin/cli export --max-workers 2 "$@"
# Metro records platforms in completion order. Keep identical exports byte-for-byte
# comparable without changing any asset arrays, bundle paths or platform data.
node - "$@" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let out = "dist";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--output-dir") out = args[++i];
  else if (args[i].startsWith("--output-dir=")) out = args[i].slice("--output-dir=".length);
}
const file = path.join(out, "metadata.json");
const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
const entries = metadata.fileMetadata;
metadata.fileMetadata = Object.fromEntries(Object.keys(entries).sort().map(key => [key, entries[key]]));
fs.writeFileSync(file, JSON.stringify(metadata));
JS
