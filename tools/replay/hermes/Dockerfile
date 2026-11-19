# The Hermes Agent race image (ADR-0123, plan v2 B.3). The base is pinned by digest: Hermes Agent v0.23.2, the
# multi-arch index of nousresearch/hermes-agent:v0.23.2 (published 2026-11-16). A new Hermes version is a new digest
# here, a new image tag in `replay.hermes.image`, and so a new harness key.
#
# Build (no pull of an unpinned image; the base is fetched by digest):
#   docker build -t neo-hermes-race:v0.23.2 tools/replay/hermes
#
# The engine runs this image twice per race run: as the agent (`hermes chat --oneshot`, as UID 10000, on an internal
# network) and as the egress proxy (`python3 /opt/neo/egress-proxy.py`, the only container with a route out).
# Both bypass the image's s6 entrypoint: no gateway, dashboard or supervised services.
FROM nousresearch/hermes-agent:v0.23.2@sha256:d6746a084e9341baada483e3d6210444d3c1aeb7c130f0915150065fb2851459

RUN install -d -m 0755 /opt/neo
COPY --chmod=0644 egress-proxy.py /opt/neo/egress-proxy.py

LABEL org.opencontainers.image.title="neo-hermes-race" \
      org.opencontainers.image.description="Hermes Agent v0.23.2 for Neo's weekly golden race (ADR-0123)" \
      neo.hermes.version="0.23.2"

USER 10000:10000
ENTRYPOINT []
CMD ["/opt/hermes/.venv/bin/hermes", "--version"]
