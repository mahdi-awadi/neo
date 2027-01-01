#!/usr/bin/env bash
# One entry point for every layer of the security checks.
#
#   scan.sh file   <repo> <file>...   write-time (Claude Code hook): semgrep + gitleaks on the files
#   scan.sh staged <repo>             pre-commit: staged files only, < ~10 s
#   scan.sh push   <repo> [log-opts]  pre-push: the commits not yet pushed (default "HEAD --not --remotes"),
#                                     their files, deps, Dockerfiles, security tests. The host's host.json
#                                     "pushScan" sets it: auto (unset) = the change picks deep or quick (scope.ts),
#                                     quick = secrets + changed files, off = nothing;
#                                     NEO_PUSH_SCAN=deep always runs every layer
#   scan.sh scope  <repo> [log-opts]  prints the push Scan scope (deep|quick, then one reason per line); scans nothing
#   scan.sh full   <repo>             nightly: everything, full git history, images, SBOM, DAST on dev
#   scan.sh baseline <repo>           record today's findings as the baseline (tracked, not blocking)
#
# Exit 1 = new high/critical findings (blocks). Exit 0 = clean, only baselined/low findings, or a scan
# that could not run (it warns). Reports are written only for repos with .security/config.json.
# Per-project settings live in <repo>/.security/config.json (devUrls, images, testCmd, zapAuth,
# semgrepChunkFiles, semgrepTimeoutSec, osvMemoryMb, osvTimeoutSec, osvLockWaitSec, osvGoTags). A scan part with no result is recorded as missing
# (ADR-0051).
set -uo pipefail
# An installed scan.sh can be newer than lib.sh. Require freshly established routing
# before even probing Docker when the engine supplied either authority key.
sec_engine_docker_requested=0
if [[ -v NEO_SECURITY_DOCKER_HOST || -v NEO_SECURITY_DOCKER_CONFIG ]]; then
  sec_engine_docker_requested=1
  unset SEC_DOCKER_ROUTING_CAPABILITY SEC_DOCKER_HOST SEC_DOCKER_CONFIG
  unset -f docker
fi
# shellcheck disable=SC1091
source "$(cd "$(dirname "$0")" && pwd)/lib.sh" || exit 2
if ((sec_engine_docker_requested)) &&
   { [[ "${SEC_DOCKER_ROUTING_CAPABILITY:-}" != neo-security-docker-routing-v1 ]] ||
     ! declare -F docker >/dev/null; }; then
  echo "[security] invalid or unsupported installed Docker routing capability" >&2
  exit 2
fi

mode="${1:-}"; repo="$(cd "${2:-.}" && git rev-parse --show-toplevel 2>/dev/null || pwd)"; shift 2 2>/dev/null || shift $#
cfg="$repo/.security/config.json"; baseline="$repo/.security/baseline.json"
work="$(mktemp -d /tmp/neo-sec.XXXXXX)"; trap 'rm -rf "$work"' EXIT
specs=()
: > "$work/missing" # explicit completion inventory, even when every part completes

src="$repo" # where the scanned files are read from (staged: a copy of the index)
# No fixed limit (#1194): a scan is never cut by a limit nobody chose. NEO_SCAN_TIMEOUT_S (seconds, 0 or unset
# = none) is the one switch for the gitleaks run, every semgrep part and the Go analysis; the per-repo keys
# semgrepTimeoutSec / osvTimeoutSec stay as finer settings. A value that is not a whole number counts as 0.
scan_timeout_env="${NEO_SCAN_TIMEOUT_S:-}"
[[ "$scan_timeout_env" =~ ^[0-9]{1,7}$ ]] || scan_timeout_env=""
inner_timeout="${scan_timeout_env:-0}"
# tlimit N → the `timeout N` words, or nothing when N is 0 (read as: "${t[@]}" via mapfile-free array).
tlimit() { if (($1 > 0)); then echo "timeout $1"; fi; }

cfg_get() { # key → the value (arrays one per line)
  [[ -f "$cfg" ]] && bun -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=c[process.argv[2]];if(v!==undefined)console.log(Array.isArray(v)?v.join("\n"):typeof v==="object"?JSON.stringify(v):v)' "$cfg" "$1" 2>/dev/null
}
cfg_nn() { # key default → a whole number >= 0 from config.json (0 = no limit), else the default
  local v; v="$(cfg_get "$1")"
  if [[ "$v" =~ ^[0-9]{1,7}$ ]]; then echo "$v"; else echo "$2"; fi
}
cfg_int() { # key default → a positive integer from config.json, else the default
  local v; v="$(cfg_get "$1")"
  if [[ "$v" =~ ^[1-9][0-9]{0,6}$ ]]; then echo "$v"; else echo "$2"; fi
}

# Semgrep runs in parts (ADR-0051): each part is staged, scanned and removed on its own, under its own
# time limit, so a slow part loses only its own files. Per repo in .security/config.json.
semgrep_part="$(cfg_int semgrepChunkFiles 200)"
semgrep_timeout="${scan_timeout_env:-$(cfg_nn semgrepTimeoutSec 0)}"
# Semgrep's own per-rule, per-file limit (a safety bound, kept at 20 s): NEO_SEMGREP_RULE_TIMEOUT_S, 0 = none.
semgrep_rule_timeout="${NEO_SEMGREP_RULE_TIMEOUT_S:-20}"
[[ "$semgrep_rule_timeout" =~ ^[0-9]{1,5}$ ]] || semgrep_rule_timeout=20
# A scan that produced no result is a missing part, recorded in the baseline/report (ADR-0051).
missing_part() { printf '%s\t%s\n' "$1" "$2" >> "$work/missing"; } # tool detail

# auto_scope <range> → sets scope_level (deep|quick) and scope_reasons (lines); scope_ok=0 when scope.ts failed
# (the caller then runs deep, ADR-0024 amendment 2026-11-26). The classifier reads file names and added lines only.
scope_level=deep; scope_reasons=(); scope_ok=0
auto_scope() {
  local logargs out
  read -ra logargs <<<"$1"
  scope_level=deep; scope_reasons=(); scope_ok=0
  git -C "$repo" log -z --name-only --format= --diff-filter=ACMRD "${logargs[@]}" > "$work/scope.paths" 2>/dev/null || return 0
  git -C "$repo" log -p -U0 --format= "${logargs[@]}" > "$work/scope.diff" 2>/dev/null || return 0
  out="$(bun "$SEC_KIT/scope.ts" "$work/scope.paths" "$work/scope.diff" 2>/dev/null)" || return 0
  case "${out%%$'\n'*}" in
    deep|quick) scope_level="${out%%$'\n'*}"; scope_ok=1 ;;
    *) return 0 ;;
  esac
  [[ "$out" == *$'\n'* ]] && mapfile -t scope_reasons <<<"${out#*$'\n'}"
  return 0
}
if [[ "$mode" == scope ]]; then # no scanner and no Docker: only the verdict
  auto_scope "${1:-HEAD --not --remotes}"
  echo "$scope_level"; ((${#scope_reasons[@]})) && printf '%s\n' "${scope_reasons[@]}"
  exit 0
fi

if ! sec_have_docker; then sec_warn "docker unavailable — security scan skipped"; exit 0; fi

# Semgrep and file-gitleaks run in the background (both in warm containers); report() waits for them.
run_semgrep() { # repo-relative files...
  (($#)) || return 0
  local rel=("$@") n=$((($# + semgrep_part - 1) / semgrep_part)) k
  local deep=(); [[ "${SEC_DEEP:-0}" == 1 ]] && deep=(--deep)
  for ((k = 1; k <= n; k++)); do specs+=("semgrep:$work/semgrep-$k.json"); done
  (
    sec_warm "$SEC_SEMGREP_CTR" "$SEMGREP_IMAGE" || {
      sec_warn "semgrep container did not start — skipped"; missing_part semgrep "all $n parts: the container did not start"; exit 0
    }
    for ((k = 1; k <= n; k++)); do
      part=("${rel[@]:$(((k - 1) * semgrep_part)):$semgrep_part}")
      mapfile -t configs < <(bun "$SEC_KIT/rules.ts" configs "${deep[@]}" --base /kit/rules "${part[@]}")
      id="$(sec_stage "$SEC_SEMGREP_CTR" "$src" "${part[@]}")" || {
        sec_warn "could not stage semgrep part $k/$n — skipped"; missing_part semgrep "part $k/$n (${#part[@]} files): could not stage its files"; continue
      }
      docker exec -w "/scan/$id" "$SEC_SEMGREP_CTR" $(tlimit "$semgrep_timeout") semgrep scan --experimental --metrics=off \
        --disable-version-check --quiet --json --timeout "$semgrep_rule_timeout" "${configs[@]}" "${part[@]}" > "$work/semgrep-$k.json" 2>"$work/semgrep-$k.err"
      rc=$?
      if [[ ! -s "$work/semgrep-$k.json" ]]; then # semgrep exits non-zero with findings too: only no output is a miss
        sec_warn "semgrep part $k/$n did not finish (limit ${semgrep_timeout}s, 0 = none, or error) — its findings are missing"
        missing_part semgrep "part $k/$n (${#part[@]} files, from ${part[0]}): no output — limit ${semgrep_timeout}s (0 = none) or error"
      elif ((rc != 0 && rc != 1)); then
        missing_part semgrep "part $k/$n: scanner execution failed (exit $rc)"
      fi
      sec_unstage "$SEC_SEMGREP_CTR" "$id"
    done
  ) &
}

run_gitleaks_files() { # repo-relative files...
  (($#)) || return 0
  local rel=() f; for f in "$@"; do [[ -f "$src/$f" ]] && rel+=("$f"); done
  ((${#rel[@]})) || return 0
  specs+=("gitleaks:$work/gitleaks-files.json")
  (
    sec_warm "$SEC_GITLEAKS_CTR" "$GITLEAKS_IMAGE" || {
      sec_warn "gitleaks container did not start — skipped"; missing_part gitleaks "file scan: the container did not start"; exit 0
    }
    id="$(sec_stage "$SEC_GITLEAKS_CTR" "$src" "${rel[@]}")" || {
      sec_warn "could not stage files for gitleaks — skipped"; missing_part gitleaks "file scan: could not stage its files"; exit 0
    }
    docker exec -w "/scan/$id" "$SEC_GITLEAKS_CTR" $(tlimit "$inner_timeout") gitleaks dir . --no-banner --exit-code 0 --report-format json \
      --report-path "/tmp/$id.json" >/dev/null 2>&1
    rc=$?; ((rc == 0)) || missing_part gitleaks "file scan: scanner execution failed (exit $rc)"
    docker exec "$SEC_GITLEAKS_CTR" cat "/tmp/$id.json" > "$work/gitleaks-files.json" 2>/dev/null || missing_part gitleaks "file scan: could not read scanner report"
    [[ -s "$work/gitleaks-files.json" ]] || missing_part gitleaks "file scan (${#rel[@]} files): no output — limit ${inner_timeout}s (0 = none) or error"
    docker exec "$SEC_GITLEAKS_CTR" rm -f "/tmp/$id.json" >/dev/null 2>&1
    sec_unstage "$SEC_GITLEAKS_CTR" "$id"
  ) &
}

run_gitleaks_git() { # log-opts
  # A worktree's .git is a file pointing at the main repo's git dir: mount that too, or gitleaks sees
  # no repository and reports "no leaks" for history it never read.
  local common mounts=(-v "$repo:$repo:ro")
  common="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
  [[ -n "$common" && "$common" != "$repo/.git" ]] && mounts+=(-v "$common:$common:ro")
  mkdir -p "$work/gl"
  docker run --rm "${mounts[@]}" -v "$work/gl:/out" -w "$repo" "$GITLEAKS_IMAGE" git "$repo" --no-banner \
    --exit-code 0 --log-opts="$1" --report-format json --report-path /out/gitleaks-git.json >"$work/gl/err" 2>&1
  [[ -f "$work/gl/gitleaks-git.json" ]] || {
    sec_warn "gitleaks history scan failed: $(tail -1 "$work/gl/err")"; missing_part gitleaks "history scan ($1): no report"
  }
  specs+=("gitleaks:$work/gl/gitleaks-git.json")
}

run_hadolint() { # repo-relative dockerfiles...
  local f n=0 rc
  for f in "$@"; do
    n=$((n + 1))
    docker run --rm -i "$HADOLINT_IMAGE" hadolint --no-fail -f json - < "$src/$f" > "$work/hadolint-$n.raw.json" 2>/dev/null
    rc=$?; ((rc == 0)) || missing_part hadolint "file scan: scanner execution failed (exit $rc)"
    if ! bun -e 'const a=JSON.parse(await Bun.stdin.text());if(!Array.isArray(a))throw new Error("invalid hadolint report");console.log(JSON.stringify(a.map(x=>({...x,file:process.argv[1]}))))' "$f" \
      < "$work/hadolint-$n.raw.json" > "$work/hadolint-$n.json" 2>/dev/null; then
      missing_part hadolint "file scan: no valid scanner report"
    fi
    specs+=("hadolint:$work/hadolint-$n.json")
  done
}

# osv-scanner runs Go call analysis (govulncheck) only with a Go toolchain on PATH (ADR-0066), so it runs
# in the pinned Go image through osv-go.sh. The repo is mounted as a copy-on-write overlay (Docker's
# local volume driver mounts it; the container gets no extra rights): Go may write go.sum files, the
# writes land in $work, and paths, so fingerprints, are unchanged. Each module is analysed on its own
# (GOWORK=off), the way its own build sees it; gomods.ts links a local replace target that is only a
# mount placeholder to the repo's module of that path, inside the overlay. One Go analysis at a time on
# the host (memory). No usable result (no binary, out of memory or time, no overlay, invalid output):
# the plain osv image scans read-only, and every Go finding keeps its full severity (findings.ts).
osv_go_lock="${NEO_SEC_OSV_LOCK:-/tmp/neo-sec-osv-go.lock}" # one Go analysis at a time on this host

run_osv() {
  local mem limit wait tags fd line lock_start remaining="" failed=()
  mem="$(cfg_int osvMemoryMb 8192)"; limit="${scan_timeout_env:-$(cfg_nn osvTimeoutSec 0)}"; wait="$(cfg_nn osvLockWaitSec 0)"
  # Without a limit the image starts the script through `env` (no timer); with one, through `timeout N`.
  local osv_entry=env osv_pre=(); ((limit > 0)) && { osv_entry=timeout; osv_pre=("$limit"); }
  tags="$(cfg_get osvGoTags)"
  [[ "$tags" =~ ^[A-Za-z0-9_.,]*$ ]] || { sec_warn "osvGoTags ignored: only letters, digits, _ . and , are allowed"; tags=""; }
  mkdir -p "$work/osv-up" "$work/osv-wk" "$work/osv-meta"
  : > "$work/osv-go.err"
  if [[ "$repo$work" =~ [,\"=:\\] ]]; then # these would break the overlay's mount options
    echo "the repo path holds a character the overlay mount cannot take" >> "$work/osv-go.err"
  elif ! bun "$SEC_KIT/gomods.ts" prepare --repo "$repo" --upper "$work/osv-up" --list "$work/osv-meta/modules.txt" 2>>"$work/osv-go.err"; then
    echo "could not list the Go modules" >> "$work/osv-go.err"
  else
    exec {fd}>"$osv_go_lock"
    lock_start=$SECONDS
    # osvLockWaitSec 0 (default) waits for the lock without a limit; N > 0 waits N seconds, then the plain scan.
    if { ((wait > 0)) && flock -w "$wait" "$fd"; } || { ((wait == 0)) && flock "$fd"; }; then
      # Docker can outlive this launcher and its host lock. Share the wait budget
      # with the second lock held by the scanner inside the Go cache volume.
      if ((wait > 0)); then
        remaining=$((wait - (SECONDS - lock_start)))
        if ((remaining < 0)); then remaining=0; fi
      fi
      # No swap: an analysis too big for the limit fails fast (full severity) instead of thrashing the host.
      # GOMEMLIMIT makes osv's in-process govulncheck collect harder before it reaches the limit.
      docker run --rm --init --memory "${mem}m" --memory-swap "${mem}m" -e GOMEMLIMIT="$((mem * 85 / 100))MiB" \
        -e OSV_LOCK_WAIT_SEC="$remaining" \
        --mount "type=volume,dst=$repo,volume-driver=local,volume-opt=type=overlay,volume-opt=device=overlay,\"volume-opt=o=lowerdir=$repo,upperdir=$work/osv-up,workdir=$work/osv-wk\"" \
        -v neo-sec-gocache:/neo -v "$work/osv-meta:/meta" -v "$SEC_KIT/osv-go.sh:/kit/osv-go.sh:ro" \
        -e GOMODCACHE=/neo/mod -e GOCACHE=/neo/build -e CGO_ENABLED=0 -e GOWORK=off \
        -e GOFLAGS="-buildvcs=false -mod=readonly${tags:+ -tags=$tags}" \
        -e OSV_BIN_URL="$OSV_BIN_URL" -e OSV_BIN_SHA256="$OSV_BIN_SHA256" \
        --entrypoint "$osv_entry" "$GO_IMAGE" "${osv_pre[@]}" sh /kit/osv-go.sh "$repo" /meta/modules.txt /meta/go-versions.txt /neo \
        > "$work/osv.json" 2>>"$work/osv-go.err" || true
    else
      echo "another Go analysis held the host lock for ${wait}s" >> "$work/osv-go.err"
    fi
    exec {fd}>&-
  fi
  if ! bun "$SEC_KIT/findings.ts" json-ok "$work/osv.json"; then
    rm -f "$work/osv-meta/go-versions.txt"
    sec_warn "osv-scanner with Go call analysis gave no result ($(grep -v '^Scanned' "$work/osv-go.err" | tail -1)) — scanned without it; Go findings keep full severity"
    docker run --rm -v "$repo:$repo:ro" "$OSV_IMAGE" scan source -r --format json "$repo" > "$work/osv.json" 2>/dev/null || true
    # No output is a complete result (no lockfiles, ADR-0051); output that is not JSON is a scan that failed.
    [[ ! -s "$work/osv.json" ]] || bun "$SEC_KIT/findings.ts" json-ok "$work/osv.json" || missing_part osv "dependency scan: its output is not valid JSON"
  else
    while IFS= read -r line; do
      [[ "$line" =~ ^Failed\ to\ run\ code\ analysis\ \(govulncheck\)\ on\ \'(.*)\'\ because ]] && failed+=("${BASH_REMATCH[1]#"$repo"/}")
    done < "$work/osv-go.err"
    ((${#failed[@]})) && sec_warn "Go call analysis failed for ${failed[*]} — their Go findings keep full severity"
  fi
  specs+=("osv:$work/osv.json")
}

run_trivy_fs() { # scanners (the kit's rule packs quote example secrets: never scanned as project code)
  local tree="${2:-$repo}" output="${3:-$work/trivy-fs.json}"
  docker run --rm -v "$tree:$repo:ro" -v neo-sec-trivy-cache:/root/.cache "$TRIVY_IMAGE" fs --quiet --format json \
    --scanners "$1" --severity MEDIUM,HIGH,CRITICAL --skip-dirs node_modules --skip-dirs .git \
    --skip-dirs "**/tools/security/rules" "$repo" > "$output" 2>/dev/null || true
  specs+=("trivy:$output")
}

run_gosec() {
  [[ -f "$repo/go.mod" || -f "$repo/go.work" ]] || return 0
  docker run --rm -v "$repo:$repo:ro" -w "$repo" -e GOFLAGS=-buildvcs=false "$GOSEC_IMAGE" -quiet -fmt json -no-fail ./... > "$work/gosec.json" 2>/dev/null || true
  specs+=("gosec:$work/gosec.json")
}

run_tests() {
  local cmd; cmd="$(cfg_get testCmd)"
  [[ -n "$cmd" ]] || return 0
  echo "[security] security tests: $cmd"
  # No fixed limit (#1194): NEO_SCAN_TESTCMD_TIMEOUT_S (whole seconds, 0/unset/invalid = none) bounds the test command.
  local tl="${NEO_SCAN_TESTCMD_TIMEOUT_S:-0}" tt=(); [[ "$tl" =~ ^[0-9]{1,7}$ ]] || tl=0; ((tl > 0)) && tt=(timeout "$tl")
  # A server that the command leaves behind must not keep the heavy check lock.
  ([[ -z "$sec_heavy_fd" ]] || exec {sec_heavy_fd}>&-; cd "$repo" && "${tt[@]}" bash -c "$cmd") || { echo "[security] BLOCK: security tests failed ($cmd)"; return 1; }
}

report() { # label
  wait # the background scanners
  local out=() rc
  if [[ -f "$cfg" ]]; then # only a repo that turned the checks on (init.ts) gets report files
    mkdir -p "$repo/.security/reports"
    out=(--out "$repo/.security/reports/$1-$(date +%Y%m%d-%H%M%S).json")
  fi
  bun "$SEC_KIT/findings.ts" report --report-protocol neo-security-report-v1 --root "$repo" --src "$src" --baseline "$baseline" "${out[@]}" --label "$1" \
    --missing "$work/missing" --osv-go-versions "$work/osv-meta/go-versions.txt" "${specs[@]}"
  rc=$?
  ls -1t "$repo/.security/reports/$1-"*.json 2>/dev/null | tail -n +31 | xargs -r rm -f # keep 30 per layer
  [[ $rc -eq 3 ]] && return 0 # the baseline is unreadable: findings.ts warned; never block on that
  return $rc
}

is_dockerfile() { [[ "${1##*/}" =~ ^Dockerfile|\.dockerfile$ ]]; }
tracked_inventory() {
  if ! git -C "$repo" ls-files -z > "$work/tracked.paths"; then
    missing_part inventory "could not list tracked files"; return 1
  fi
  mapfile -d '' -t tracked < "$work/tracked.paths"
}
list_dockerfiles() { local f; for f in "$@"; do is_dockerfile "$f" && printf '%s\0' "$f"; done; }
scannable() { local f; for f in "$@"; do sec_scannable "$src/$f" && printf '%s\0' "$f"; done; }

# push_scan_level → auto | deep | quick | off: what a push scans on this host. It is the operator's setting, host.json
# "pushScan" next to the kit (the host's own file: the installer never overwrites it). A readable file with no
# pushScan, or "auto", is auto: the pushed change picks deep or quick (scope.ts). A missing or unreadable file, or any
# other value, is deep, which is every layer. The environment can only ask for more: NEO_PUSH_SCAN=deep (the
# /security-scan command) scans every layer whatever the host says; no variable lowers the level.
push_scan_level() {
  local v=""
  if [[ "${NEO_PUSH_SCAN:-}" == deep ]]; then echo deep; return; fi
  [[ -f "$SEC_KIT/host.json" ]] && v="$(bun -e 'try{const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pushScan;console.log(v===undefined?"auto":typeof v==="string"?v:"invalid")}catch{}' "$SEC_KIT/host.json" 2>/dev/null)"
  case "$v" in auto|quick|off) echo "$v" ;; *) echo deep ;; esac
}

case "$mode" in
  file)
    rel=(); for f in "$@"; do f="$(realpath -m "$f")"; [[ "$f" == "$repo/"* ]] && rel+=("${f#"$repo"/}"); done
    mapfile -d '' -t files < <(scannable "${rel[@]}")
    ((${#files[@]})) || exit 0
    run_semgrep "${files[@]}"; run_gitleaks_files "${files[@]}"
    report write ;;
  staged)
    # Scan what will be committed: the index, not the working tree (a staged secret removed from the
    # working copy afterwards is still committed).
    if ! git -C "$repo" diff --cached --name-only -z --diff-filter=ACMR > "$work/staged.paths"; then
      missing_part staged "could not list the staged index"; report commit; exit $?
    fi
    mapfile -d '' -t staged < "$work/staged.paths"
    ((${#staged[@]})) || exit 0
    src="$work/idx"; mkdir -p "$src"
    if ! git -C "$repo" checkout-index -z --stdin --prefix="$src/" < "$work/staged.paths" 2>/dev/null; then
      missing_part staged "could not extract the staged index"; report commit; exit $?
    fi
    # Keep exact paths rather than line-delimited scannable output (Git quoting is disabled by -z).
    files=(); for f in "${staged[@]}"; do sec_scannable "$src/$f" && files+=("$f"); done
    dfs=(); for f in "${staged[@]}"; do is_dockerfile "$f" && dfs+=("$f"); done
    run_semgrep "${files[@]}"; run_gitleaks_files "${staged[@]}"; run_hadolint "${dfs[@]}"
    report commit ;;
  push)
    # How much a push scans is the operator's call (host.json pushScan, ADR-0024 amendment 2026-11-12).
    push_scan="$(push_scan_level)"
    if [[ "$push_scan" == off ]]; then
      echo "[security] push scan is off on this host (host.json pushScan) — run /security-scan for the deep scan"
      exit 0
    fi
    # The commits not yet on any remote. The pre-push hook passes "<local sha>... --not --remotes".
    range="${1:-HEAD --not --remotes}"; read -ra logargs <<<"$range"
    from_auto=0
    if [[ "$push_scan" == auto ]]; then
      from_auto=1
      auto_scope "$range"
      if ((scope_ok)); then
        reasons=""; ((${#scope_reasons[@]})) && { printf -v reasons '%s, ' "${scope_reasons[@]}"; reasons="${reasons%, }"; }
        echo "[security] auto push scan: $scope_level${reasons:+ ($reasons)}"
      else
        echo "[security] auto push scan: scope check failed, running deep"
      fi
      push_scan="$scope_level"
    fi
    if [[ "$push_scan" == quick ]]; then
      ((from_auto)) || echo "[security] quick push scan (host.json pushScan): secrets and changed files only — run /security-scan for dependencies, Dockerfiles and security tests"
      if ! git -C "$repo" log -z --name-only --format= --diff-filter=ACMR "${logargs[@]}" > "$work/changed.paths" 2>/dev/null; then
        missing_part inventory "could not list publication changes"; report push; exit $?
      fi
      mapfile -d '' -t raw_changed < <(sort -zu "$work/changed.paths")
      changed=(); for f in "${raw_changed[@]}"; do [[ -n "$f" ]] && changed+=("$f"); done
      mapfile -d '' -t files < <(scannable "${changed[@]}")
      SEC_DEEP=1 run_semgrep "${files[@]}"; run_gitleaks_git "$range"
      report push; exit $?
    fi
    sec_heavy_lock
    # Resolve and materialize before starting any scanner; a bad publication subject blocks.
    bun "$SEC_KIT/push-snapshots.ts" "$repo" "$work/push-trees" "${logargs[@]}" > "$work/push-trees.manifest" || exit 1
    if ! git -C "$repo" log -z --name-only --format= --diff-filter=ACMR "${logargs[@]}" > "$work/changed.paths" 2>/dev/null; then
      missing_part inventory "could not list publication changes"; report push; exit $?
    fi
    if ! sort -zu "$work/changed.paths" > "$work/changed.sorted.paths"; then
      missing_part inventory "could not normalize publication changes"; report push; exit $?
    fi
    mapfile -d '' -t raw_changed < "$work/changed.sorted.paths"
    changed=(); for f in "${raw_changed[@]}"; do [[ -n "$f" ]] && changed+=("$f"); done
    mapfile -d '' -t files < <(scannable "${changed[@]}")
    if ! tracked_inventory; then report push; exit $?; fi
    mapfile -d '' -t dfs < <(list_dockerfiles "${tracked[@]}")
    SEC_DEEP=1 run_semgrep "${files[@]}"; run_gitleaks_git "$range"; run_osv
    while IFS= read -r -d '' tip && IFS= read -r -d '' tree; do
      echo "[security] trivy publication tree $tip"
      run_trivy_fs misconfig "$tree" "$work/trivy-$tip.json"
    done < "$work/push-trees.manifest"
    run_hadolint "${dfs[@]}"
    go_changed=false; for f in "${changed[@]}"; do [[ "$f" == *.go ]] && go_changed=true; done
    "$go_changed" && run_gosec
    rc=0; report push || rc=1; run_tests || rc=1; exit $rc ;;
  full|baseline)
    sec_heavy_lock
    if ! tracked_inventory; then label=nightly; [[ "$mode" == baseline ]] && label=baseline; report "$label"; exit $?; fi
    all=("${tracked[@]}")
    mapfile -d '' -t keep < <(scannable "${all[@]}")
    mapfile -d '' -t dfs < <(list_dockerfiles "${all[@]}")
    SEC_DEEP=1 run_semgrep "${keep[@]}"; run_gitleaks_git "--all"; run_osv; run_trivy_fs vuln,misconfig,secret
    run_hadolint "${dfs[@]}"; run_gosec
    if [[ "$mode" == full ]]; then
      mkdir -p "$repo/.security/sbom"; n=0
      while read -r img; do
        [[ -n "$img" ]] || continue; n=$((n + 1))
        docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v neo-sec-trivy-cache:/root/.cache "$TRIVY_IMAGE" image --quiet \
          --format json --scanners vuln,secret --severity MEDIUM,HIGH,CRITICAL "$img" > "$work/trivy-img-$n.json" 2>/dev/null || true
        specs+=("trivy:$work/trivy-img-$n.json")
        docker run --rm -v /var/run/docker.sock:/var/run/docker.sock "$SYFT_IMAGE" "$img" -o cyclonedx-json -q \
          > "$repo/.security/sbom/$(echo "$img" | tr '/:@' '___').cdx.json" 2>/dev/null || true
      done < <(cfg_get images)
      n=0
      while read -r url; do
        [[ -n "$url" ]] || continue; n=$((n + 1))
        # ZAP runs as its own user: open only its folder, never $work (raw scanner output lives there).
        mkdir -p "$work/zap"; chmod 777 "$work/zap"
        docker run --rm -v "$work/zap:/zap/wrk" "$ZAP_IMAGE" zap-baseline.py -t "$url" -J "zap-$n.json" -I -m 3 >/dev/null 2>&1 || true
        specs+=("zap:$work/zap/zap-$n.json")
        host="${url#*://}"; host="${host%%/*}"
        if [[ "$url" == https://* ]]; then
          mkdir -p "$repo/.security/reports"
          docker run --rm "$TESTSSL_IMAGE" --quiet --severity HIGH --color 0 "$host" > "$repo/.security/reports/testssl-$host.txt" 2>&1 || true
          grep -E 'HIGH|CRITICAL' "$repo/.security/reports/testssl-$host.txt" | head -5 | sed 's/^/[security] testssl: /'
        fi
      done < <(cfg_get devUrls)
      report nightly; exit $?
    fi
    wait; mkdir -p "$repo/.security"
    bun "$SEC_KIT/findings.ts" baseline --root "$repo" --baseline "$baseline" --missing "$work/missing" \
      --osv-go-versions "$work/osv-meta/go-versions.txt" "${specs[@]}" ;;
  *) sed -n '2,14p' "$0"; exit 2 ;;
esac
