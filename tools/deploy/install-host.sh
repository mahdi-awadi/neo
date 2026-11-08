#!/usr/bin/env bash
# Install the Neo deploy shim on a remote host (ADR-0095, spec 5.2). Run by the operator, as root, on that host.
#   install-host.sh --pubkey <file> --from <ip,ip> --shim <file> --sha256 <hex> --config <file> [--print]
# --print writes nothing: it checks the inputs and prints every file and step. Idempotent: a second run converges.
set -euo pipefail

readonly SHIM_DIR=/usr/local/libexec/neo-deploy
readonly SHIM_PATH=/usr/local/libexec/neo-deploy/shim
readonly CONF_DIR=/etc/neo-deploy
readonly STATE_DIR=/var/lib/neo-deploy
readonly DROPIN=/etc/ssh/sshd_config.d/40-neo-deploy.conf
readonly SVC_USER=neo-deploy

PRINT=0 PUBKEY="" FROM="" SHIM="" SHA="" CONFIG=""
die() { printf 'install-host: %s\n' "$1" >&2; exit 1; }
usage() { die "usage: install-host.sh --pubkey <file> --from <ip,ip> --shim <file> --sha256 <hex> --config <file> [--print]"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --print) PRINT=1; shift ;;
    --pubkey|--from|--shim|--sha256|--config)
      [ "$#" -ge 2 ] || usage
      case "$1" in
        --pubkey) PUBKEY="$2" ;;
        --from) FROM="$2" ;;
        --shim) SHIM="$2" ;;
        --sha256) SHA="$2" ;;
        --config) CONFIG="$2" ;;
      esac
      shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$PUBKEY" ] && [ -n "$SHIM" ] && [ -n "$SHA" ] && [ -n "$CONFIG" ] || usage

# --- checks (all of them run in --print too) ---
[ -f "$PUBKEY" ] || die "public key file not found"
KEYLINE="$(head -n 1 -- "$PUBKEY" | tr -d '\r')"
case "$KEYLINE" in
  "ssh-ed25519 "*) ;;
  *) die "the key must be an ssh-ed25519 public key" ;;
esac
printf '%s' "$KEYLINE" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/]+=* ?[A-Za-z0-9@._ -]*$' || die "the public key line is malformed"

[ -n "$FROM" ] || die "--from must list at least one source address"
case "$FROM" in
  ,*|*,|*,,*) die "--from has an empty address" ;;
esac
IFS=',' read -r -a FROM_ITEMS <<< "$FROM"
[ "${#FROM_ITEMS[@]}" -gt 0 ] || die "--from must list at least one source address"
for item in "${FROM_ITEMS[@]}"; do
  [ -n "$item" ] || die "--from has an empty address"
  printf '%s' "$item" | grep -Eq '^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$' || die "--from has an invalid address"
done

printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{64}$' || die "--sha256 must be 64 lowercase hex characters"
[ -f "$SHIM" ] || die "shim file not found"
ACTUAL="$(sha256sum -- "$SHIM" | cut -d' ' -f1)"
[ "$ACTUAL" = "$SHA" ] || die "shim checksum mismatch"
[ -f "$CONFIG" ] || die "config file not found"
"$SHIM" --check-config "$CONFIG" >/dev/null || die "the host config does not validate (shim --check-config)"

if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" = "Enforcing" ] && ! command -v restorecon >/dev/null 2>&1; then
  die "SELinux is enforcing and restorecon is missing"
fi

AUTH_LINE="restrict,from=\"${FROM}\",command=\"${SHIM_PATH}\" ${KEYLINE}"
DROPIN_TEXT="Match User ${SVC_USER}
    ForceCommand ${SHIM_PATH}
    AllowTcpForwarding no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTTY no
    PermitTunnel no
    PermitUserRC no"

# --- actions ---
step() { if [ "$PRINT" = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }
# put_file <path> <owner:group> <mode> <content>: write through a temp file in the same folder, then rename.
put_file() {
  if [ "$PRINT" = 1 ]; then
    printf '== %s (owner %s, mode %s)\n%s\n' "$1" "$2" "$3" "$4"
    return 0
  fi
  local tmp
  tmp="$(mktemp -- "$1.XXXXXX")"
  printf '%s\n' "$4" > "$tmp"
  chown "$2" "$tmp"
  chmod "$3" "$tmp"
  mv -f -- "$tmp" "$1"
}

if [ "$PRINT" = 0 ]; then
  [ "$(id -u)" = 0 ] || die "run as root (or use --print)"
  getent group docker >/dev/null || die "the docker group does not exist"
else
  printf '# dry run: nothing is written\n'
fi

if [ "$PRINT" = 1 ] || ! id -u "$SVC_USER" >/dev/null 2>&1; then
  step useradd --system --create-home --shell /bin/bash --groups docker "$SVC_USER"
fi
step loginctl enable-linger "$SVC_USER"

step install -d -o root -g root -m 0755 "$SHIM_DIR"
step install -o root -g root -m 0755 "$SHIM" "$SHIM_PATH"
step install -d -o root -g "$SVC_USER" -m 0750 "$CONF_DIR" "$CONF_DIR/secrets"
step install -o root -g "$SVC_USER" -m 0640 "$CONFIG" "$CONF_DIR/config.json"
step install -d -o "$SVC_USER" -g "$SVC_USER" -m 0700 "$STATE_DIR"
# The shim checks the config as ITS user: ownership or mode problems for neo-deploy must stop the install, not pass as root.
step runuser -u "$SVC_USER" -- "$SHIM_PATH" --check-config "${CONF_DIR}/config.json"

if [ "$PRINT" = 1 ]; then SVC_HOME="/home/${SVC_USER}"; else SVC_HOME="$(getent passwd "$SVC_USER" | cut -d: -f6)"; fi
step install -d -o root -g root -m 0755 "${SVC_HOME}/.ssh"
put_file "${SVC_HOME}/.ssh/authorized_keys" root:root 0644 "$AUTH_LINE"

put_file "$DROPIN" root:root 0644 "$DROPIN_TEXT"
if command -v restorecon >/dev/null 2>&1; then step restorecon -R "$SHIM_DIR" "$CONF_DIR" "${SVC_HOME}/.ssh"; fi
step sshd -t
step systemctl reload sshd
# The drop-in must be what sshd really uses for this user (an earlier Match block or a missing Include can win).
verify_sshd() {
  if [ "$PRINT" = 1 ]; then
    printf '+ sshd -T -C user=%s,host=localhost,addr=127.0.0.1   (must show forcecommand %s and every forwarding, tty and tunnel option off)\n' "$SVC_USER" "$SHIM_PATH"
    return 0
  fi
  local eff
  eff="$(sshd -T -C "user=${SVC_USER},host=localhost,addr=127.0.0.1")" || die "sshd -T failed"
  grep -qx "forcecommand ${SHIM_PATH}" <<< "$eff" || die "sshd does not apply the ForceCommand to ${SVC_USER}: check the Include of sshd_config.d"
  local key
  for key in allowtcpforwarding allowagentforwarding allowstreamlocalforwarding x11forwarding permittty permituserrc; do
    grep -qx "${key} no" <<< "$eff" || die "sshd does not apply '${key} no' to ${SVC_USER}"
  done
  grep -Eqx 'permittunnel (no|false)' <<< "$eff" || die "sshd does not apply 'PermitTunnel no' to ${SVC_USER}"
}
verify_sshd

if [ "$PRINT" = 1 ]; then
  printf '# then print the host key line for the Neo config (ssh.hostKey):\n+ cut -d" " -f1,2 /etc/ssh/ssh_host_ed25519_key.pub\n'
elif [ -r /etc/ssh/ssh_host_ed25519_key.pub ]; then
  printf 'Host key for the Neo config (ssh.hostKey):\n'
  cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub
fi
