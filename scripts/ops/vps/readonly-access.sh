#!/bin/bash
# Read-only SSH access to the hub for diagnosis (GAU-295): one account, gauss-ro, whose single key can run only
# the fixed checks in readonly/gauss-ro-cmd (status, logs, health, connectivity, version, disk, mem, egress),
# only from tailnet addresses, with no shell, forwarding or terminal. It never edits sshd_config or the firewall.
#   sudo bash scripts/ops/vps/readonly-access.sh install '<ssh-ed25519 public key line>'
#   sudo bash scripts/ops/vps/readonly-access.sh check
#   sudo bash scripts/ops/vps/readonly-access.sh remove        (undo: account, helpers, sudoers rule)
#   bash scripts/ops/vps/readonly-access.sh --dry-run install '<key>'   (prints the plan; no root, no changes)
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
U=gauss-ro; HOME_RO=/var/lib/gauss-ro; SBIN=/usr/local/sbin; SUDOERS=/etc/sudoers.d/gauss-ro
TAILNET_FROM='100.64.0.0/10,fd7a:115c:a1e0::/48'
DRY=0; [ "${1:-}" = --dry-run ] && { DRY=1; shift; }
die() { echo "readonly-access: $*" >&2; exit 1; }
run() { if [ "$DRY" = 1 ]; then echo "would run: $*"; else "$@"; fi; }
put() { # put <mode> <owner:group> <dest> (content on stdin)
  if [ "$DRY" = 1 ]; then echo "would write $3 ($1 $2):"; sed 's/^/    /'; return; fi
  local t; t=$(mktemp); cat >"$t"; install -m "$1" -o "${2%%:*}" -g "${2##*:}" "$t" "$3"; rm -f "$t"
}
valid_key() { # exactly one ed25519 public key line, no options, no private key material
  [ "$(printf '%s\n' "$1" | wc -l)" -eq 1 ] || return 1
  [[ "$1" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(\ [A-Za-z0-9@._-]{1,64})?$ ]] || return 1
  printf '%s\n' "$1" | ssh-keygen -lf - >/dev/null 2>&1
}
cmd="${1:-}"
case "$cmd" in
  install)
    key="${2:-}"; valid_key "$key" || die "give exactly one 'ssh-ed25519 AAAA... name' public key line (no options, no private key)"
    [ "$DRY" = 1 ] || [ "$(id -u)" = 0 ] || die "run with sudo (or --dry-run)"
    id "$U" >/dev/null 2>&1 || run useradd --system --home-dir "$HOME_RO" --create-home --shell /bin/bash "$U"
    run usermod -L "$U"
    run install -m 0755 -o root -g root "$D/readonly/gauss-ro-cmd" "$SBIN/gauss-ro-cmd"
    run install -m 0755 -o root -g root "$D/readonly/gauss-ro-logs" "$SBIN/gauss-ro-logs"
    rule="$U ALL=(root) NOPASSWD: $SBIN/gauss-ro-logs"
    if [ "$DRY" = 1 ]; then echo "would write $SUDOERS (0440, checked with visudo -cf first): $rule"
    else t=$(mktemp); echo "$rule" >"$t"; visudo -cf "$t" >/dev/null || { rm -f "$t"; die "sudoers rule did not validate"; }
      install -m 0440 -o root -g root "$t" "$SUDOERS"; rm -f "$t"; fi
    run install -d -m 0750 -o root -g "$U" "$HOME_RO/.ssh"
    printf 'restrict,from="%s",command="%s/gauss-ro-cmd" %s\n' "$TAILNET_FROM" "$SBIN" "$key" \
      | put 0640 "root:$U" "$HOME_RO/.ssh/authorized_keys"
    if [ "$DRY" = 0 ]; then
      au=$(sshd -T -C "user=$U,host=hub,addr=100.100.100.100" 2>/dev/null | awk '$1=="allowusers"{ $1=""; print }')
      [ -z "$au" ] || [[ " $au " == *" $U "* ]] || echo "NOTE: sshd AllowUsers is set ($au) and leaves out $U: add it there yourself, then reload ssh."
    fi
    echo "Done. Send Josh this host key fingerprint (it must match what Claude pinned):"
    run ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub ;;
  check)
    id "$U" 2>/dev/null || echo "no $U account"
    ls -l "$SBIN/gauss-ro-cmd" "$SBIN/gauss-ro-logs" "$SUDOERS" "$HOME_RO/.ssh/authorized_keys" 2>&1 || true
    [ -r "$HOME_RO/.ssh/authorized_keys" ] && cut -c1-120 "$HOME_RO/.ssh/authorized_keys" || true ;;
  remove)
    [ "$DRY" = 1 ] || [ "$(id -u)" = 0 ] || die "run with sudo (or --dry-run)"
    run rm -f "$SUDOERS" "$SBIN/gauss-ro-cmd" "$SBIN/gauss-ro-logs"
    if id "$U" >/dev/null 2>&1; then run pkill -u "$U" || true; run userdel -r "$U"; fi
    echo "gauss-ro removed." ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
