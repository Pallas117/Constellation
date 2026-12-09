#!/bin/bash
# install-fleet-wrapper.sh: one-time setup, for Josh at a device (GAU-265 phase 1). Run as yourself, from a
# clean checkout of origin/main; it asks for sudo only for the two install steps and prints each first.
#   bash scripts/ops/fleet/install-fleet-wrapper.sh [--dry-run]
# Installs gauss-component-install root-owned 0755 in /usr/local/sbin and /etc/sudoers.d/gauss-fleet (0440),
# after `visudo -c` accepts the sudoers file. Undo: sudo rm /etc/sudoers.d/gauss-fleet /usr/local/sbin/gauss-component-install
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); dry=0; [ "${1:-}" = --dry-run ] && dry=1
[ "$(id -u)" != 0 ] || { echo "run it as yourself, not root"; exit 64; }
git -C "$here" rev-parse --git-dir >/dev/null 2>&1 || { echo "not in a git checkout: refusing"; exit 65; }
[ -z "$(git -C "$here" status --porcelain)" ] || { echo "checkout has local changes: refusing"; exit 65; }
git -C "$here" fetch -q origin main
[ "$(git -C "$here" rev-parse HEAD)" = "$(git -C "$here" rev-parse origin/main)" ] || { echo "HEAD is not origin/main: check out origin/main first"; exit 65; }
op=$(id -un); [[ "$op" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "unexpected user name: $op"; exit 64; }
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
sed "s/^OPERATOR /$op /" "$here/sudoers.gauss-fleet" >"$tmp"
bash -n "$here/gauss-component-install"
run() { echo "+ $*"; [ "$dry" = 1 ] || "$@"; }
run sudo visudo -c -f "$tmp"
run sudo install -m 0755 -o root -g root "$here/gauss-component-install" /usr/local/sbin/gauss-component-install
run sudo install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/gauss-fleet
[ "$dry" = 1 ] || { sudo -n -l /usr/local/sbin/gauss-component-install gate-runner --check >/dev/null && echo "ok: passwordless for gate-runner only"; }
echo "undo: sudo rm /etc/sudoers.d/gauss-fleet /usr/local/sbin/gauss-component-install"
