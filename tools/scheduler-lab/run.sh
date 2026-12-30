#!/usr/bin/env bash
# Produce one JSON report on stdout. Everything else goes to stderr.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
# Validate before creating any disposable resources.
NEO_LAB_TIMEOUT_MS="$(bun --no-env-file -e 'import {exerciseTimeoutMs} from "./limits"; console.log(exerciseTimeoutMs(process.env.NEO_LAB_TIMEOUT_MS))')"
[[ -x /usr/bin/timeout ]] || { echo "Install GNU timeout" >&2; exit 2; }
# An explicit context can override DOCKER_HOST. Refuse either remote form.
local_endpoint=$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')
if [[ $local_endpoint != unix:///* || ${DOCKER_HOST:-$local_endpoint} != unix:///* ]]; then
  echo "Use a local Docker Unix socket." >&2
  exit 2
fi
work=$(mktemp -d /tmp/neo-scheduler.XXXXXXXXXXXX)
project="neo-scheduler-${work##*.}"
project=${project,,}
compose() { docker compose --env-file /dev/null -f compose.yaml -p "$project" "$@"; }
cleanup() {
  compose down -v >&2 || echo "Remove the disposable stack $project manually" >&2
  rm -rf -- "$work"
}
export NEO_LAB_SOCKET="$work/sockets"
# A rootless daemon has a different UID. Only the bind mount inside this
# private, mode 0700 parent directory needs to be writable for initialization.
mkdir -m 0777 "$NEO_LAB_SOCKET"
mkdir "$work/home"
trap cleanup EXIT
export GOTOOLCHAIN=local
go mod verify >&2
go vet ./...
env -i HOME="$work/home" TMPDIR="$work/home" PATH="$PATH" GIT_ALLOW_PROTOCOL="" \
  GIT_CONFIG_NOSYSTEM=1 GIT_CEILING_DIRECTORIES="$work/home" \
  bun --no-env-file test --timeout 30000 ./completion.test.ts ./reverse.test.ts ./limits.test.ts >&2
go build -buildvcs=false -o "$work/neo-control" ./cmd/neo-control
compose up -d --wait --wait-timeout 100 db >&2
lab() { env -i NEO_LAB_SOCKET="$NEO_LAB_SOCKET" GOMAXPROCS=2 "$work/neo-control" "$@"; }
db() { compose exec -T db "$@"; }
lab seed-v1 >"$work/before.json"
db bash -e -o pipefail -c '
 createdb -U scheduler_lab neo_scheduler_restore
 pg_dump -U scheduler_lab -Fc neo_scheduler_lab |
   pg_restore -U scheduler_lab -d neo_scheduler_restore --single-transaction'
lab restore-check >"$work/after.json"
cmp "$work/before.json" "$work/after.json"

# Only propagate build settings and the disposable socket to the tests.
env -i HOME="$work/home" PATH="$PATH" GOPATH="$(go env GOPATH)" GOCACHE="$(go env GOCACHE)" \
  NEO_LAB_SOCKET="$NEO_LAB_SOCKET" GOMAXPROCS=3 GOTOOLCHAIN=local GOFLAGS=-buildvcs=false \
  go test -race -v -count=1 ./... | tee "$work/results" >&2
go version >"$work/go"
db postgres --version >"$work/pg"
db cat /sys/fs/cgroup/memory.max >"$work/memory" || echo unknown >"$work/memory"
db cat /sys/fs/cgroup/cpu.max >"$work/cpu" || echo unknown >"$work/cpu"
db cat /sys/fs/cgroup/pids.max >"$work/pids" || echo unknown >"$work/pids"

# cgroups can describe the whole host on rootless Docker. Independently sample
# PostgreSQL process memory inside the disposable container (~4 Hz).
compose exec -T -u postgres db bash -c '
 while [[ ! -f /tmp/stop ]]; do
   files=()
   complete=1
   for comm in /proc/[0-9]*/comm; do
     if ! read -r name 2>/dev/null < "$comm"; then complete=0; break; fi
     if [[ "$name" == postgres ]]; then files+=("${comm%/*}/smaps_rollup"); fi
   done
   if (( complete && ${#files[@]} )); then
     awk -v expected="${#files[@]}" "/^Pss:/ {s+=\$2; n++} END {if(n==expected && s>0) print s; else exit 1}" "${files[@]}" 2>/dev/null || echo miss
   else
     echo miss
   fi
   sleep 0.25
 done' >"$work/pss" &
sampler=$!
env -i HOME="$work/home" TMPDIR="$work/home" PATH="$PATH" NEO_LAB_SOCKET="$NEO_LAB_SOCKET" \
  NEO_LAB_TIMEOUT_MS="$NEO_LAB_TIMEOUT_MS" bun --no-env-file measure.ts "$work/neo-control" >"$work/measured.json"
db touch /tmp/stop
wait "$sampler"
env -i HOME="$work/home" PATH="$PATH" LAB_RESULTS="$work" bun --no-env-file -e '
 const read = name => require("node:fs").readFileSync(process.env.LAB_RESULTS+"/"+name, "utf8").trim();
 const lines = read("results").split("\n").filter(s => s.startsWith("--- PASS:"));
 const killPoints = read("results").split("\n").flatMap(s => {
   const match = /^\s*--- PASS: TestTransferCrash\/(\d+-projects\/(forward|reverse)-(before|after)) /.exec(s);
   return match ? [match[1]] : [];
 });
 if (new Set(killPoints).size!==12) throw Error("Missing ownership transfer crash evidence");
 import { summarizePss } from "./limits";
 const pg = summarizePss(read("pss"));
 const observed = {memory:read("memory"),cpu:read("cpu"),pids:read("pids")};
 const limitsVisible = observed.memory==="402653184" && observed.cpu==="100000 100000" && observed.pids==="80";
 const report = { ...JSON.parse(read("measured.json")), go: read("go"), postgres:read("pg"),
   transferKillPoints: killPoints, raceTests: lines.map(s => s.split(" ")[2]), vet: "pass",
   migration: {dump:"1", restore:"1", reapplied:"4", verifiedSha256:JSON.parse(read("after.json"))},
   pgResource: {observed, limitsVisible, ...pg} };
 console.log(JSON.stringify(report));
 if (!report.portfolios.every(p => p.clean)) process.exit(1);
'
