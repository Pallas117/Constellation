#!/usr/bin/env bash
# Forced-command receiver for off-host Gauss backups (GAU-301 L4; FMEA FM-30). Runs on the target (Talos)
# only through one authorized_keys line, so the backup host's key can do nothing else:
#
#   command="/opt/gauss-backup/backup-receive.sh /srv/gauss-backups 14",restrict ssh-ed25519 AAAA... gauss-backup@judith
#
# `restrict` turns off port, agent and X11 forwarding, the pty and ~/.ssh/rc. sshd puts what the client
# asked for in SSH_ORIGINAL_COMMAND; this accepts exactly:
#   put <name>      archive on stdin -> <dir>/<name>, written to a hidden .part and renamed when complete;
#                   prints "ok <name> <sha256>". Refuses an existing name, anything that is not age
#                   ciphertext (first line age-encryption.org/v1) and more than GAUSS_RECEIVE_MAX_BYTES
#                   (default 20 GiB). Then keeps the newest <keep> plus the chain back to their full archive.
#   list            the archive names held, oldest first
#   sha256 <name>   that archive's sha256 (backup-all.sh verify --remote)
# <name> must match gauss-YYYYmmddTHHMMSSZ-(full|incr).tar.age: no paths, no shell characters. Nothing here
# can read another file, delete by request, or decrypt: the private age key is never on this machine.
set -euo pipefail
umask 077
die() { printf 'backup-receive: refused: %s\n' "$*" >&2; exit 1; }
NAME_RE='^gauss-[0-9]{8}T[0-9]{6}Z-(full|incr)\.tar\.age$'
dir=${1:-}; keep=${2:-14}
[ -n "$dir" ] && [ -d "$dir" ] && [ ! -L "$dir" ] || die "backup dir missing or a link: ${dir:-<none>}"
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "keep must be a positive number"
max=${GAUSS_RECEIVE_MAX_BYTES:-21474836480}
line=${SSH_ORIGINAL_COMMAND:-}
[[ "$line" =~ ^(put|sha256)\ [A-Za-z0-9._-]+$|^list$ ]] || die "only 'put <name>', 'sha256 <name>' or 'list'"
verb=${line%% *}; name=${line#* }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# prune: same rule as backup-all.sh: newest <keep>, and everything back to the full one the oldest builds on.
prune() {
  local i=0 based=0 n
  for n in $(ls -1 "$dir" | grep -E "$NAME_RE" | LC_ALL=C sort -r); do
    i=$((i + 1))
    if [ "$i" -le "$keep" ]; then
      if [ "$i" = "$keep" ]; then case $n in *-full.tar.age) based=1 ;; esac; fi
      continue
    fi
    if [ "$based" = 0 ]; then case $n in *-full.tar.age) based=1 ;; esac; continue; fi
    rm -f -- "${dir:?}/$n"
  done
}

case $verb in
  list) ls -1 "$dir" | grep -E "$NAME_RE" | LC_ALL=C sort || true ;;
  sha256)
    [[ "$name" =~ $NAME_RE ]] || die "bad name"
    [ -f "$dir/$name" ] || die "no such archive"
    sha256 "$dir/$name" ;;
  put)
    [[ "$name" =~ $NAME_RE ]] || die "bad name"
    [ ! -e "$dir/$name" ] || die "$name already exists (archives are never overwritten)"
    tmp="$dir/.$name.part.$$"
    trap 'rm -f -- "$tmp"' EXIT
    head -c $((max + 1)) >"$tmp"
    size=$(wc -c <"$tmp" | tr -d ' ')
    [ "$size" -le "$max" ] || die "larger than $max bytes"
    [ "$(head -c 22 "$tmp")" = "age-encryption.org/v1" ] || die "not age ciphertext"
    if command -v sync >/dev/null 2>&1; then sync "$tmp" 2>/dev/null || true; fi
    [ ! -e "$dir/$name" ] || die "$name already exists"
    mv -- "$tmp" "$dir/$name"
    trap - EXIT
    echo "ok $name $(sha256 "$dir/$name")"
    prune ;;
esac
