#!/usr/bin/env bash
# Catmux remote setup. Contains one PUBLIC key, never the private key.
set -euo pipefail
PUBLIC_KEY='@@PUBLIC_KEY@@'
PAIRING_ID='@@PAIRING_ID@@'
[[ "$(uname -s)" == Linux ]] || { printf '%s\n' 'Use the macOS script on a Mac.' >&2; exit 1; }
printf '%s\n' 'Catmux: authorize this public key for the CURRENT Linux account.' 'Client key fingerprint: @@KEY_FINGERPRINT@@' 'Existing keys and SSH authentication settings will be preserved. Firewall rules are not changed.'
read -r -p 'Install this public key? [y/N] ' answer
[[ "$answer" == y || "$answer" == Y ]] || exit 1
if [[ -n "${SUDO_USER:-}" && "$(id -un)" != "$SUDO_USER" ]]; then
  printf '%s\n' 'Run bash as your intended login user, not sudo bash. The script asks for sudo only when needed.' >&2; exit 1
fi
as_admin() { if [[ "$(id -u)" == 0 ]]; then "$@"; else sudo "$@"; fi; }
if ! command -v sshd >/dev/null 2>&1 && [[ ! -x /usr/sbin/sshd ]] || ! command -v tmux >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
  read -r -p 'Install OpenSSH server, tmux and python3 using the system package manager? Requires admin. [y/N] ' answer
  if [[ "$answer" == y || "$answer" == Y ]]; then
    if command -v apt-get >/dev/null; then as_admin apt-get update; as_admin apt-get install -y openssh-server tmux python3
    elif command -v dnf >/dev/null; then as_admin dnf install -y openssh-server tmux python3
    else printf '%s\n' 'Install openssh-server, tmux and python3 manually for this distribution.'; fi
  fi
fi
if command -v systemctl >/dev/null; then
  if ! systemctl is-active --quiet ssh && ! systemctl is-active --quiet sshd; then
    read -r -p 'Enable and start the SSH service (including boot startup)? Requires admin. [y/N] ' answer
    if [[ "$answer" == y || "$answer" == Y ]]; then
      if systemctl list-unit-files ssh.service --no-legend | awk '$1=="ssh.service"{found=1} END{exit !found}'; then as_admin systemctl enable --now ssh
      else as_admin systemctl enable --now sshd; fi
    fi
  fi
else printf '%s\n' 'Check/start the SSH daemon with this system init manager. Container/WSL may require manual service setup.'; fi
SSH_DIR="$HOME/.ssh"
AUTHORIZED="$SSH_DIR/authorized_keys"
[[ ! -L "$SSH_DIR" && ! -L "$AUTHORIZED" ]] || { printf '%s\n' 'Refusing symlinked SSH directory/authorized_keys.' >&2; exit 1; }
mkdir -p "$SSH_DIR"; [[ -O "$SSH_DIR" ]] || exit 1; chmod 700 "$SSH_DIR"
[[ ! -e "$AUTHORIZED" || ( -f "$AUTHORIZED" && -O "$AUTHORIZED" ) ]] || exit 1
mkdir "$SSH_DIR/.catmux-setup.lock" || { printf '%s\n' 'Another setup is running, or a stale lock needs review.' >&2; exit 1; }
trap 'rmdir "$SSH_DIR/.catmux-setup.lock"' EXIT
umask 077
touch "$AUTHORIZED"; chmod 600 "$AUTHORIZED"
KEY_DATA=$(printf '%s\n' "$PUBLIC_KEY" | awk '{print $2}')
if ! awk -v key="$KEY_DATA" '{for(i=1;i<=NF;i++) if($i==key) found=1} END{exit !found}' "$AUTHORIZED"; then
  if [[ -s "$AUTHORIZED" ]]; then cp -p "$AUTHORIZED" "$AUTHORIZED.catmux-backup.$(date +%Y%m%d%H%M%S).$$"; fi
  printf '\n%s\n' "$PUBLIC_KEY" >> "$AUTHORIZED"
fi
LOGIN_USER=$(id -un)
ADDRESSES=$(hostname -I 2>/dev/null || hostname)
PORT=22
if [[ -x /usr/sbin/sshd ]]; then SSHD=/usr/sbin/sshd; else SSHD=$(command -v sshd || true); fi
if [[ -n "$SSHD" ]]; then
  # Read effective settings only when allowed; never rewrite sshd_config.
  DETECTED=$({ "$SSHD" -T 2>/dev/null || true; } | awk '$1=="port" {print $2; exit}')
  [[ -z "$DETECTED" ]] || PORT="$DETECTED"
fi
FINGERPRINTS=''
for pub in /etc/ssh/ssh_host_*_key.pub; do
  [[ -f "$pub" ]] || continue
  fp=$(ssh-keygen -lf "$pub" -E sha256 2>/dev/null | awk '{print $2}' || true)
  [[ -z "$fp" ]] || FINGERPRINTS="${FINGERPRINTS}${FINGERPRINTS:+,}${fp}"
done
printf '%s\n' '--- Copy the entire block below back into Catmux ---' 'CATMUX_DEVICE_BEGIN' 'version=1' "pairing=$PAIRING_ID" 'platform=linux' "user=$LOGIN_USER" "addresses=$ADDRESSES" "port=$PORT" "fingerprints=$FINGERPRINTS" 'CATMUX_DEVICE_END'
printf '%s\n' 'If the port was not readable, 22 is only a default: check your SSH service port.' 'Your Catmux Mac must be able to reach one of these addresses. NAT, cloud security groups and firewall rules may require separate setup.'
command -v tmux >/dev/null || printf '%s\n' 'WARNING: tmux missing; Catmux tasks will not run.'
command -v python3 >/dev/null || printf '%s\n' 'WARNING: python3 missing; Catmux tasks will not run.'
