#!/bin/sh
# A fake `docker` for the deploy harness (W5 T31). It answers only the calls the shim makes and keeps its state in
# plain files under $FAKE_DOCKER_STATE (default /var/lib/fake-docker):
#   running.tsv   service<TAB>image          what runs now
#   images.tsv    image<TAB>revision         images present on the host (revision may be empty)
#   unhealthy     one image per line         a container running such an image reports "unhealthy"
#   hold-migrate  if present, `run` waits until the file is removed
#   log           one line per mutating call (pull, up, migrate): the proof that nothing ran twice
set -eu
S="${FAKE_DOCKER_STATE:-/var/lib/fake-docker}"
mkdir -p "$S"
touch "$S/running.tsv" "$S/images.tsv" "$S/unhealthy"

cid() { printf '%s' "$1" | sha256sum | cut -c1-12; }
iid() { printf 'sha256:%s' "$(printf '%s' "$1" | sha256sum | cut -c1-64)"; }

case "${1:-}" in
  version) echo "27.0.0-fake" ;;
  pull)
    img="$2"
    echo "pull $img" >> "$S/log"
    grep -q "^$img	" "$S/images.tsv" || printf '%s\t%s\n' "$img" "" >> "$S/images.tsv"
    echo "pulled $img"
    ;;
  image)
    [ "${2:-}" = inspect ] || exit 1
    shift 2
    out=""
    for ref in "$@"; do
      while IFS="$(printf '\t')" read -r img rev; do
        [ -n "$img" ] || continue
        if [ "$ref" = "$img" ] || [ "$ref" = "$(iid "$img")" ]; then
          item="$(jq -n --arg id "$(iid "$img")" --arg d "$img" --arg r "$rev" \
            '{Id:$id, RepoDigests:[$d], Config:{Labels:(if $r=="" then {} else {"org.opencontainers.image.revision":$r} end)}}')"
          out="${out:+$out,}$item"
        fi
      done < "$S/images.tsv"
    done
    [ -n "$out" ] || { echo "Error: No such image" >&2; exit 1; }
    printf '[%s]\n' "$out"
    ;;
  inspect)
    shift
    out=""
    for id in "$@"; do
      while IFS="$(printf '\t')" read -r svc img; do
        [ -n "$svc" ] || continue
        [ "$(cid "$svc")" = "$id" ] || continue
        h=healthy
        grep -qxF "$img" "$S/unhealthy" && h=unhealthy
        item="$(jq -n --arg id "$(cid "$svc")" --arg i "$(iid "$img")" --arg h "$h" \
          '{Id:$id, Image:$i, State:{Status:"running", Health:{Status:$h}}, RestartCount:0}')"
        out="${out:+$out,}$item"
      done < "$S/running.tsv"
    done
    printf '[%s]\n' "$out"
    ;;
  compose)
    shift
    # `compose -p P ps --all --format json [svc]`  or  `compose ... up -d --no-deps --no-build --pull never svc...`
    mode=""; pin=""; prev=""
    for a in "$@"; do
      [ "$prev" = "-f" ] && pin="$a"
      case "$a" in ps) [ -z "$mode" ] && mode=ps ;; up) [ -z "$mode" ] && mode=up ;; esac
      prev="$a"
    done
    if [ "$mode" = ps ]; then
      want=""
      for a in "$@"; do want="$a"; done
      while IFS="$(printf '\t')" read -r svc img; do
        [ -n "$svc" ] || continue
        case "$want" in json|--all|ps|-p|"") ;; *) [ "$want" = "$svc" ] || continue ;; esac
        printf '{"Service":"%s","ID":"%s"}\n' "$svc" "$(cid "$svc")"
      done < "$S/running.tsv"
    elif [ "$mode" = up ]; then
      after=0
      for a in "$@"; do
        if [ "$after" = 1 ]; then
          img="$(jq -r --arg s "$a" '.services[$s].image' "$pin")"
          [ -n "$img" ] && [ "$img" != null ] || { echo "no image pinned for $a" >&2; exit 1; }
          grep -q "^$img	" "$S/images.tsv" || { echo "image not present: $img" >&2; exit 1; }
          grep -v "^$a	" "$S/running.tsv" > "$S/running.tmp" || true
          printf '%s\t%s\n' "$a" "$img" >> "$S/running.tmp"
          mv "$S/running.tmp" "$S/running.tsv"
          echo "up $a $img" >> "$S/log"
        fi
        [ "$a" = never ] && after=1
      done
    else
      echo "unsupported compose call" >&2; exit 1
    fi
    ;;
  run)
    echo "migrate $*" >> "$S/log"
    n=0
    while [ -e "$S/hold-migrate" ] && [ "$n" -lt 600 ]; do sleep 0.2; n=$((n+1)); done
    echo "migrated"
    ;;
  *) echo "fake docker: unsupported call: $*" >&2; exit 1 ;;
esac
exit 0 # the last loop above may leave a false status behind
