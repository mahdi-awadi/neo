# The opt-in deploy harness host (W5 T31, ADR-0095): a Debian with sshd, jq, a fake `docker` and the stubs the
# installer needs. The compiled shim is NOT baked in: the test copies it in and runs install-host.sh, as an operator would.
FROM debian@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server jq procps ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && ssh-keygen -A \
 && groupadd docker \
 && useradd --no-create-home harness \
 && install -d -m 0755 /opt/apps/shop \
 && printf 'services: {}\n' > /opt/apps/shop/compose.yaml \
 && chmod 0644 /opt/apps/shop/compose.yaml
COPY bin/fake-docker.sh /usr/local/bin/docker
COPY bin/systemctl-stub.sh /usr/local/bin/systemctl
COPY bin/systemctl-stub.sh /usr/local/bin/loginctl
COPY bin/shop-backup.sh /usr/local/bin/shop-backup
RUN chmod 0755 /usr/local/bin/docker /usr/local/bin/systemctl /usr/local/bin/loginctl /usr/local/bin/shop-backup
# Not root by default; compose.yml elevates this one local test container, because sshd and the installer need root.
USER harness
CMD ["sleep", "infinity"]
