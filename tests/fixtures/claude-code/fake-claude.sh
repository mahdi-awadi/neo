#!/bin/sh
# A fake `claude -p` for tests/claude-code-harness.test.ts (ADR-0116). It never calls a model. It records its
# working folder, env and argv next to itself, runs body.sh when present, prints out.json and exits with `exit`.
d=$(dirname "$0")
pwd > "$d/cwd"
env > "$d/env"
: > "$d/argv"
for a in "$@"; do printf '%s\n--ARG--\n' "$a" >> "$d/argv"; done
if [ -f "$d/body.sh" ]; then sh "$d/body.sh"; fi
cat "$d/out.json"
code=0
if [ -f "$d/exit" ]; then code=$(cat "$d/exit"); fi
exit "$code"
