# Sourced by the isolated recovery and build checks. Pin the socket even if
# ~/.docker/config.json selects a different daemon. Never fetch an image.
case "${DOCKER_CONTEXT:-default}" in default) ;; *) echo "Unset DOCKER_CONTEXT for local checks." >&2; exit 2;; esac
local_socket=${DOCKER_HOST:-unix:///var/run/docker.sock}
case "$local_socket" in unix:///*) ;; *) echo "Use a local Docker socket." >&2; exit 2;; esac
isolated_image=(docker --host="$local_socket" run --pull=never --network none)
run_local_image() {
  "${isolated_image[@]}" "$@"
}
