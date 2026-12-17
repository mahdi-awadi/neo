#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1
# Metro otherwise allocates numeric IDs from a counter shared by both platforms.
export EXPO_USE_METRO_REQUIRE=1 REACT_NATIVE_OVERRIDE_HERMES_DIR="$PWD/checks/hermes"
exec node node_modules/expo/bin/cli export --max-workers 2 "$@"
