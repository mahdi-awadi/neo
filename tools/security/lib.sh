#!/usr/bin/env bash
# Shared helpers for the security kit. Sourced, not run.
# Every scanner runs from a digest-pinned Docker image (images.env); nothing is installed on the host.
# A missing tool or Docker only WARNS — a scanner outage must never break editing or committing.

SEC_KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SEC_KIT/images.env"

sec_warn() { echo "[security] warn: $*" >&2; }

# Opt-in engine authority for neutral snapshots. Legacy hook invocations retain their
# existing defaults. These values come only from the trusted engine, never project settings.
if [[ -v NEO_SECURITY_DOCKER_HOST || -v NEO_SECURITY_DOCKER_CONFIG ]]; then
  if [[ ! "${NEO_SECURITY_DOCKER_HOST:-}" =~ ^unix:///[^[:space:]]+$ ]] ||
     [[ ! "${NEO_SECURITY_DOCKER_CONFIG:-}" = /* ]] ||
     [[ -L "$NEO_SECURITY_DOCKER_CONFIG" || ! -d "$NEO_SECURITY_DOCKER_CONFIG" ]] ||
     [[ "$(stat -c '%u:%a' "$NEO_SECURITY_DOCKER_CONFIG" 2>/dev/null)" != "$(id -u):700" ]] ||
     [[ -n "$(find "$NEO_SECURITY_DOCKER_CONFIG" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    sec_warn "invalid explicit engine Docker authority"; exit 2
  fi
  # Capture authority once; later environment changes must not redirect scanner calls.
  # Remove inherited export attributes: this capability belongs to this shell only.
  SEC_DOCKER_HOST="$NEO_SECURITY_DOCKER_HOST"
  SEC_DOCKER_CONFIG="$NEO_SECURITY_DOCKER_CONFIG"
  export -n SEC_DOCKER_HOST SEC_DOCKER_CONFIG
  readonly SEC_DOCKER_HOST SEC_DOCKER_CONFIG
  docker() {
    command docker --host "$SEC_DOCKER_HOST" --config "$SEC_DOCKER_CONFIG" "$@"
  }
  # Routing handshake is independent of the findings report protocol.
  SEC_DOCKER_ROUTING_CAPABILITY=neo-security-docker-routing-v1
  export -n SEC_DOCKER_ROUTING_CAPABILITY
fi

sec_have_docker() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1
}

# Warm scanner containers (ADR-0024): started once and reused, so a scan pays no container start.
# No network, a read-only root, and no host mount but the kit's rules: the files to scan are streamed
# in (sec_stage) and removed after. One pair per kit copy (the name carries a hash of its path), so two
# copies never recreate each other's container mid-scan; recreated when the image digest changes.
SEC_KIT_ID="$(printf '%s' "$SEC_KIT" | sha1sum | cut -c1-8)"
# An older kit at this same path may still be scanning with sleep as PID 1.
# Keep that pair intact and use the new names for both startup and locking.
SEC_SEMGREP_CTR="neo-sec-semgrep-$SEC_KIT_ID-init"
SEC_GITLEAKS_CTR="neo-sec-gitleaks-$SEC_KIT_ID-init"

sec_warm() { # name image → 0 when the container is up
  local name="$1" image="$2" want="$2|$SEC_KIT" fd rc=1
  exec {fd}>"/tmp/$name.lock"
  # NEO_SCAN_LOCK_WAIT_S (whole seconds): 0, unset or invalid = wait for the lock without a limit (#1194).
  local lw="${NEO_SCAN_LOCK_WAIT_S:-0}"; [[ "$lw" =~ ^[0-9]{1,7}$ ]] || lw=0
  { ((lw > 0)) && flock -w "$lw" "$fd"; } || { ((lw == 0)) && flock "$fd"; } || { exec {fd}>&-; return 1; } # two hooks at once: one starts it, the other waits
  if [[ "$(docker inspect -f '{{index .Config.Labels "neo.sec"}}|{{.State.Running}}' "$name" 2>/dev/null)" == "$want|true" ]]; then rc=0
  else
    docker rm -f "$name" >/dev/null 2>&1
    # sleep alone as PID 1 never reaps orphaned children of docker exec.
    docker run -d --name "$name" --init --label "neo.sec=$want" --network none --read-only \
      --tmpfs /scan:size=1g --tmpfs /tmp:size=256m -e HOME=/tmp \
      -v "$SEC_KIT/rules:/kit/rules:ro" --entrypoint sleep "$image" infinity >/dev/null 2>&1 && rc=0
  fi
  exec {fd}>&-
  return $rc
}

sec_stage() { # name repo relfile... → prints the scan id (files under /scan/<id>)
  local name="$1" repo="$2" id="s$$-$RANDOM"; shift 2
  tar -C "$repo" -cf - -- "$@" 2>/dev/null | docker exec -i "$name" sh -c "mkdir -p /scan/$id && tar -xf - -C /scan/$id" || return 1
  echo "$id"
}

sec_unstage() { docker exec "$1" rm -rf "/scan/$2" >/dev/null 2>&1 || true; }

# Files worth scanning (skip binaries, vendored, generated, lockfiles and huge files).
sec_scannable() {
  local f="$1"
  [[ -f "$f" ]] || return 1
  case "$f" in
    */tools/security/rules/tests/*) return 1 ;; # intentionally vulnerable rule fixtures
    */node_modules/*|*/vendor/*|*/.git/*|*/dist/*|*/build/*|*.min.js|*.map|*.lock|*-lock.json|*.png|*.jpg|*.jpeg|*.gif|*.webp|*.ico|*.pdf|*.zip|*.woff*|*.ttf) return 1 ;;
  esac
  [[ $(stat -c %s "$f" 2>/dev/null || echo 0) -le 1048576 ]]
}

# One heavy check at a time on this host (#20): a deep scan and a full test check (tools/test-shards.ts) take the same
# lock, because together they make timed tests fail. It only sets the order: after the wait limit, or when there is no
# lock to take, the caller runs anyway. NEO_HEAVY_HELD=1 means that a parent holds it or has waited.
# A scanner that outlives a killed scan keeps the lock, because it is still heavy. Close $sec_heavy_fd for anything else.
#   NEO_HEAVY_LOCK (default /tmp/neo-heavy-check.lock), NEO_HEAVY_WAIT_SEC (default 3600, 0 = do not wait)
sec_heavy_fd=""
sec_heavy_lock() {
  [[ "${NEO_HEAVY_HELD:-}" == 1 ]] && return 0
  local wait="${NEO_HEAVY_WAIT_SEC:-3600}" fd
  [[ "$wait" =~ ^[0-9]{1,7}$ ]] || wait=3600
  if ! command -v flock >/dev/null 2>&1 || ! { exec {fd}>>"${NEO_HEAVY_LOCK:-/tmp/neo-heavy-check.lock}"; } 2>/dev/null; then
    sec_warn "heavy check lock not available, running without it"; return 0
  fi
  if ! flock -n "$fd"; then
    echo "[security] waiting for another heavy check on this host (up to ${wait}s)"
    if ! flock -w "$wait" "$fd"; then
      exec {fd}>&-
      echo "[security] another heavy check is still running after ${wait}s, running anyway"; fd=""
    fi
  fi
  sec_heavy_fd="$fd"
  export NEO_HEAVY_HELD=1
}
