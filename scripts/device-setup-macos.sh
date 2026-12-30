#!/usr/bin/env bash
# Catmux remote setup. Contains one PUBLIC key, never the private key.
set -euo pipefail
PUBLIC_KEY='@@PUBLIC_KEY@@'
PAIRING_ID='@@PAIRING_ID@@'
[[ "$(uname -s)" == Darwin ]] || { printf '%s\n' 'Use the Linux script on Linux.' >&2; exit 1; }
[[ "$(id -u)" != 0 ]] || { printf '%s\n' 'Run bash as the intended login user, not sudo bash.' >&2; exit 1; }
printf '%s\n' 'Catmux: authorize this PUBLIC key for the current Mac account.' 'Client key fingerprint: @@KEY_FINGERPRINT@@' 'Existing public keys are preserved; no password authentication or firewall settings are changed.'
read -r -p 'Install this public key? [y/N] ' answer
[[ "$answer" == y || "$answer" == Y ]] || exit 1
SSH_DIR="$HOME/.ssh"
AUTHORIZED="$SSH_DIR/authorized_keys"
[[ ! -L "$SSH_DIR" && ! -L "$AUTHORIZED" ]] || { printf '%s\n' 'Refusing symlinked SSH directory/authorized_keys.' >&2; exit 1; }
mkdir -p "$SSH_DIR"; [[ -O "$SSH_DIR" ]] || exit 1; chmod 700 "$SSH_DIR"
[[ ! -e "$AUTHORIZED" || ( -f "$AUTHORIZED" && -O "$AUTHORIZED" ) ]] || exit 1
mkdir "$SSH_DIR/.catmux-setup.lock" || exit 1
trap 'rmdir "$SSH_DIR/.catmux-setup.lock"' EXIT
umask 077
touch "$AUTHORIZED"; chmod 600 "$AUTHORIZED"
KEY_DATA=$(printf '%s\n' "$PUBLIC_KEY" | awk '{print $2}')
if ! awk -v key="$KEY_DATA" '{for(i=1;i<=NF;i++) if($i==key) found=1} END{exit !found}' "$AUTHORIZED"; then
  if [[ -s "$AUTHORIZED" ]]; then cp -p "$AUTHORIZED" "$AUTHORIZED.catmux-backup.$(date +%Y%m%d%H%M%S).$$"; fi
  printf '\n%s\n' "$PUBLIC_KEY" >> "$AUTHORIZED"
fi
read -r -p 'Enable macOS Remote Login (SSH)? Requires admin, sometimes Full Disk Access. [y/N] ' answer
if [[ "$answer" == y || "$answer" == Y ]]; then
  sudo /usr/sbin/systemsetup -setremotelogin on || printf '%s\n' 'Enable Remote Login manually: System Settings > General > Sharing. Allow this user; verify Full Disk Access permissions if needed.'
fi
if ! command -v tmux >/dev/null || ! command -v python3 >/dev/null; then
  read -r -p 'Install tmux and python3 with existing Homebrew? [y/N] ' answer
  if [[ "$answer" == y || "$answer" == Y ]]; then
    if command -v brew >/dev/null; then brew install tmux python
    else printf '%s\n' 'Homebrew is not installed. Install required tools using your approved installation method.'; fi
  fi
fi
LOGIN_USER=$(id -un)
ADDRESSES=$(ifconfig | awk '$1=="inet" && $2!="127.0.0.1" {print $2}' | tr '\n' ' ')
[[ -n "$ADDRESSES" ]] || ADDRESSES=$(hostname)
PORT=22
DETECTED=$({ /usr/sbin/sshd -T 2>/dev/null || true; } | awk '$1=="port" {print $2; exit}')
[[ -z "$DETECTED" ]] || PORT="$DETECTED"
FINGERPRINTS=''
for pub in /etc/ssh/ssh_host_*_key.pub; do
  [[ -f "$pub" ]] || continue
  fp=$(ssh-keygen -lf "$pub" -E sha256 2>/dev/null | awk '{print $2}' || true)
  [[ -z "$fp" ]] || FINGERPRINTS="${FINGERPRINTS}${FINGERPRINTS:+,}${fp}"
done
printf '%s\n' '--- Copy the entire block below back into Catmux ---' 'CATMUX_DEVICE_BEGIN' 'version=1' "pairing=$PAIRING_ID" 'platform=macos' "user=$LOGIN_USER" "addresses=$ADDRESSES" "port=$PORT" "fingerprints=$FINGERPRINTS" 'CATMUX_DEVICE_END'
printf '%s\n' 'If no fingerprints are shown, first enable Remote Login and run the script again.' 'Verify the real SSH port (22 is a fallback), Remote Login allowed users, and network reachability.'
