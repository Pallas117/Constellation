#!/usr/bin/env bash
# Forced-command receiver for off-host Gauss backups (GAU-301 L4; FMEA FM-30, FM-32). Runs on the target (Talos)
# only through authorized_keys lines, so a backup host's key can do nothing else. One directory per backup
# host, so one host's archives can never prune or shadow another's:
#
#   command="/opt/gauss-backup/backup-receive.sh /srv/gauss-backups/hub 14",restrict ssh-ed25519 AAAA... gauss-backup@hub
#   command="/opt/gauss-backup/backup-receive.sh /srv/gauss-backups/judith 14",restrict ssh-ed25519 AAAA... gauss-backup@judith
#   command="/opt/gauss-backup/backup-receive.sh --watch /srv/gauss-backups",restrict ssh-ed25519 AAAA... gauss-watch@judith
#
# `restrict` turns off port, agent and X11 forwarding, the pty and ~/.ssh/rc. sshd puts what the client
# asked for in SSH_ORIGINAL_COMMAND; a host's line accepts exactly:
#   put <name>      archive on stdin -> <dir>/<name>, written to a hidden .part and renamed when complete;
#                   prints "ok <name> <sha256>". Refuses: a name stamped more than an hour ahead of this
#                   machine's clock, anything that is not age ciphertext (age-encryption.org/v1, then a
#                   "-> " recipient stanza), less than GAUSS_RECEIVE_MIN_BYTES (default 4096) or more than
#                   GAUSS_RECEIVE_MAX_BYTES (default 20 GiB), and an existing name with different bytes (the
#                   same bytes again answer ok: a ship cut off before "ok" arrived is resent safely).
#   list            the archive names held, in arrival order
#   sha256 <name>   that archive's sha256 (backup-all.sh verify --remote)
#   newest          "newest <name>|none <arrival-epoch>|- <now-epoch> <count>" (read-only)
# The --watch line (judith's guard; FM-32) accepts only `newest <host>`: the same answer for
# <parent>/<host>, so judith can tell when the hub's nightly copy stopped arriving. Nothing else.
#
# Retention is by THIS machine's arrival order (the .received index), never by the sender's names: an
# archive stays while it is among the newest <keep> received, or arrived in the last <keep> days, or is in
# the chain (back to its full archive, by arrival) of one that stays. So a burst of junk from a stolen ship
# key cannot push out what arrived over the last <keep> days, and there are never fewer than <keep>.
# Each removal is a line in .pruned; backup-all.sh ship compares what it shipped with `list`.
# <name> must match gauss-YYYYmmddTHHMMSSZ-(full|incr).tar.age (a real date and time): no paths, no shell
# characters. Nothing here can read another file, delete by request, or decrypt: the private age key is
# never on this machine.
set -euo pipefail
umask 077
die() { printf 'backup-receive: refused: %s\n' "$*" >&2; exit 1; }
NAME_RE='^gauss-20[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z-(full|incr)\.tar\.age$'
HOST_RE='^[a-z0-9][a-z0-9-]{0,31}$'
line=${SSH_ORIGINAL_COMMAND:-}
now=$(date +%s)

# held <dir>: archive names in arrival order. Indexed ones in .received order; a file not in the index
# (copied in by hand, or from before the index) counts as older than all of them, in name order.
names_in() { local f; for f in "$1"/*; do f=${f##*/}; [[ $f =~ $NAME_RE ]] && printf '%s\n' "$f"; done; return 0; } # ours only, by name
held() {
  local d=$1 idx="$1/.received" n
  [ -f "$idx" ] || : >"$idx"
  {
    names_in "$d" | LC_ALL=C sort | while IFS= read -r n; do
      awk -v n="$n" '$2==n {f=1} END {exit !f}' "$idx" || echo "$n"
    done
    while read -r _ n; do [ -f "$d/$n" ] && echo "$n"; done <"$idx"
  } | awk '!seen[$0]++'
}
arrived() { # arrived <dir> <name>: the epoch it arrived (index), else its mtime
  local e; e=$(awk -v n="$2" '$2==n {print $1}' "$1/.received" | tail -n 1)
  if [ -n "$e" ]; then echo "$e"; elif stat -c %Y / >/dev/null 2>&1; then stat -c %Y "$1/$2"; else stat -f %m "$1/$2"; fi
}
newest() { # newest <dir>
  local d=$1 all n c; all=$(held "$d"); n=$(printf '%s\n' "$all" | sed -n '$p'); c=$(printf '%s\n' "$all" | grep -c . || true)
  if [ -z "$n" ]; then echo "newest none - $now 0"; else echo "newest $n $(arrived "$d" "$n") $now $c"; fi
}

if [ "${1:-}" = --watch ]; then
  parent=${2:-}
  [ -n "$parent" ] && [ -d "$parent" ] && [ ! -L "$parent" ] || die "watch dir missing or a link: ${parent:-<none>}"
  [[ "$line" =~ ^newest\ [a-z0-9-]+$ ]] || die "only 'newest <host>' on the watch key"
  host=${line#newest }
  [[ "$host" =~ $HOST_RE ]] || die "bad host"
  [ -d "$parent/$host" ] && [ ! -L "$parent/$host" ] || die "no such host dir"
  # Read-only: never create the index here.
  if [ -f "$parent/$host/.received" ]; then newest "$parent/$host"; else echo "newest none - $now 0"; fi
  exit 0
fi

dir=${1:-}; keep=${2:-14}
[ -n "$dir" ] && [ -d "$dir" ] && [ ! -L "$dir" ] || die "backup dir missing or a link: ${dir:-<none>}"
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "keep must be a positive number"
max=${GAUSS_RECEIVE_MAX_BYTES:-21474836480}
min=${GAUSS_RECEIVE_MIN_BYTES:-4096}
[[ "$line" =~ ^(put|sha256)\ [A-Za-z0-9._-]+$|^list$|^newest$ ]] || die "only 'put <name>', 'sha256 <name>', 'list' or 'newest'"
verb=${line%% *}; name=${line#* }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
stamp_of() { local s=${1#gauss-}; echo "${s%%-*}"; }
fmt() { date -u -d "@$1" +%Y%m%dT%H%M%SZ 2>/dev/null || date -u -r "$1" +%Y%m%dT%H%M%SZ; }

prune() {
  local -a a=(); local n i j e keepset=" " cut_e=$((now - keep * 86400))
  while IFS= read -r n; do [ -z "$n" ] || a+=("$n"); done < <(held "$dir")
  local total=${#a[@]}
  for ((i = 0; i < total; i++)); do
    e=$(arrived "$dir" "${a[$i]}")
    if [ "$i" -ge $((total - keep)) ] || [ "$e" -gt "$cut_e" ]; then
      j=$i # it stays, with its chain back to its full archive (by arrival)
      while [ "$j" -ge 0 ]; do
        keepset+="${a[$j]} "
        case ${a[$j]} in *-full.tar.age) break ;; esac
        j=$((j - 1))
      done
    fi
  done
  for n in "${a[@]}"; do
    case $keepset in *" $n "*) continue ;; esac
    echo "$now $n $(arrived "$dir" "$n")" >>"$dir/.pruned"
    rm -f -- "${dir:?}/$n"
  done
  # Forget index lines for files that are gone.
  local t="$dir/.received.t"
  while read -r e n; do [ ! -f "$dir/$n" ] || echo "$e $n"; done <"$dir/.received" >"$t" && mv -- "$t" "$dir/.received"
}

case $verb in
  list) held "$dir" ;;
  newest) newest "$dir" ;;
  sha256)
    [[ "$name" =~ $NAME_RE ]] || die "bad name"
    [ -f "$dir/$name" ] || die "no such archive"
    sha256 "$dir/$name" ;;
  put)
    [[ "$name" =~ $NAME_RE ]] || die "bad name"
    [[ ! "$(stamp_of "$name")" > "$(fmt $((now + 3600)))" ]] || die "$name is stamped in the future (this machine's clock: $(fmt "$now"))"
    tmp="$dir/.$name.part.$$"
    trap 'rm -f -- "$tmp"' EXIT
    head -c $((max + 1)) >"$tmp"
    size=$(wc -c <"$tmp" | tr -d ' ')
    [ "$size" -le "$max" ] || die "larger than $max bytes"
    [ "$size" -ge "$min" ] || die "smaller than $min bytes: not a backup archive"
    [ "$(head -c 22 "$tmp")" = "age-encryption.org/v1" ] && [ "$(sed -n 2p "$tmp" | head -c 3)" = "-> " ] || die "not age ciphertext"
    if [ -e "$dir/$name" ]; then
      [ "$(sha256 "$tmp")" = "$(sha256 "$dir/$name")" ] || die "$name already exists with different bytes (archives are never overwritten)"
      echo "ok $name $(sha256 "$dir/$name")"
      exit 0
    fi
    if command -v sync >/dev/null 2>&1; then sync "$tmp" 2>/dev/null || true; fi
    mv -- "$tmp" "$dir/$name"
    trap - EXIT
    [ -f "$dir/.received" ] || : >"$dir/.received"
    echo "$now $name" >>"$dir/.received"
    echo "ok $name $(sha256 "$dir/$name")"
    prune ;;
esac
