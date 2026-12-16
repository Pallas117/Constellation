#!/usr/bin/env bash
# Nightly encrypted backups of every Gauss store, copied off this host (GAU-301 L4; FMEA FM-29, FM-30;
# REQ-OPS-021). Judith runs it from the uk.lightbound.gauss-backup LaunchAgent (gauss-services.sh install),
# the hub from scripts/ops/vps/systemd/gauss-backup.timer.
#
#   backup-all.sh run    [--dry-run]                     consistent copies -> one age archive + manifest, keep N
#   backup-all.sh ship   [--dry-run]                     copy new archives (ciphertext only) to ship_target over ssh
#   backup-all.sh nightly [--final]                      run, then ship when ship_target is set (no config: exit 0);
#       --final (gauss-services.sh backup nightly while live is stopped on this host after GAU-282): one last
#       full archive of the frozen stores, shipped, then every later night only says live is on the hub
#   backup-all.sh verify [--name F] [--remote] [--identity FILE]
#       sha256 of the newest (or named) archive against its manifest; --remote also asks the off-host copy;
#       --identity runs a full restore drill in a temp dir (decrypt, every file's sha256, auth-backup.sh
#       verify, PRAGMA integrity_check, row counts), then removes it. Pass the identity only for the drill.
#   backup-all.sh unpack --identity FILE --to DIR [--name F]
#       restore: rebuilds every store as it was at the newest (or named) archive into DIR (new or empty, 0700),
#       from its full archive and each incremental after it, in order. Files deleted between archives are not
#       brought back (client files an organisation had deleted stay deleted). Needs no config: for copies fetched
#       from the target, set GAUSS_BACKUP_DIR to their folder. DIR then holds plaintext: use it and remove it.
#   backup-all.sh age    [--max-h H] [--frozen]
#       "configured=yes run_h=N|never ship_h=N|never ship_failures=N ship_target=yes|no evicted=N [watch=host:H,...]";
#       with --max-h: exit 1 when the run or ship is older than H h, shipping failed twice in a row, there is no
#       ship_target, an archive shipped earlier is gone from the target (evicted), or a watched host's newest
#       off-host archive is older than H h; 3 when not configured, 4 when the config is refused
#       (gauss-services.sh check and the awake guard use this). --frozen (live stopped here): this host's own
#       run and ship ages are not held against it, the rest still are.
#   backup-all.sh notify-failed                          the hub's OnFailure unit: log the last failure and send it
#       with `argo notify -key backup-fail` where argo is installed (judith's watch= check is the net either way)
#
# What goes in (the consistent-copy steps are shared with vps/migrate-data.sh send: lib/store-copy.sh):
#   auth      auth-backup.sh backup (online copy, checked, sessions and one-time tokens removed)
#   commerce  sqlite3 .backup, then PRAGMA integrity_check
#   mesh      devices.json and the bundles dir
#   bedrock   incremental: only files whose size or mtime changed since the last manifest (*.part skipped);
#             a full copy on the first run and every full_every runs. Restoring an incremental needs the
#             chain back to its full archive, so retention never breaks a chain.
#   orgs      client uploads and results (GAU-297), incremental the same way; half-written ones (<org>/tmp) are
#             skipped. The manifest names them by id only. keep + full_every is at most 35, so a nightly schedule
#             drops a deleted client file from every archive within 35 days (GAU-226).
# ORG_DATA_ROOT defaults to orgs/ beside the commerce database, as in the backend. Paths come from this process's environment (AUTH_DB_PATH, COMMERCE_DB_PATH, MESH_STORE_PATH,
# MESH_BUNDLE_PATH, GAUSS_BEDROCK_DIR, ORG_DATA_ROOT), never from .env, else the backend's defaults in this checkout.
#
# Plaintext exists only in a 0700 mktemp dir removed (shredded where shred exists) on exit; one left by a
# killed run is wiped by the next. The archive is `tar | age -r <recipient>...`; the manifest beside it holds
# names, sizes, sha256 and row counts only, and a copy (MANIFEST.txt, with the full archive an incremental
# builds on) travels inside the archive, so an off-host copy restores without this host.
# Local dir 0700, files 0600, newest `keep` (default 14) archives kept plus the chain to their full one.
#
# Config (GAUSS_BACKUP_CONF; default ~/Library/Application Support/Gauss/backup/backup.conf on macOS,
# ${XDG_CONFIG_HOME:-~/.config}/gauss/backup/backup.conf elsewhere). key=value lines, never sourced:
#   recipient=age1...        PUBLIC age recipient, one or more lines (required)
#   ship_target=user@host    off-host copy over ssh to a forced-command key running backup-receive.sh
#   ship_port=22  ship_key=<ssh private key file>  known_hosts=<pinned known_hosts file>
#   keep=14  full_every=7  dir=<local backup dir>   (the receiver's keep must be at least this keep)
#   watch=<host>             another backup host's folder on the target to watch (judith: watch=hub), one per
#   watch_key=<file>         line, asked through the receiver's --watch key with this ssh key, at most hourly
# The private age key never lives on the backup host or the target: if any file in the config dir holds
# one (AGE-SECRET-KEY-), every command refuses. Josh keeps it offline (docs/INSTALL.md §8).
#
# Exit 0 ok, 1 failed, 2 usage. Test seams (tests only): GAUSS_BACKUP_STAMP fixes the archive time;
# GAUSS_BACKUP_DIR overrides the local dir; GAUSS_BACKUP_WATCH_EVERY (s, default 3600) the watch cache.
set -euo pipefail
umask 077
export COPYFILE_DISABLE=1 # no macOS ._ files in the tar
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" # age from Homebrew under launchd's short PATH (appended, never first)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
AUTH_BACKUP="$HERE/auth-backup.sh"
if [ "$(uname)" = Darwin ]; then
  CONF="${GAUSS_BACKUP_CONF:-$HOME/Library/Application Support/Gauss/backup/backup.conf}"
  DEF_DIR="$HOME/Library/Application Support/Gauss/backups/all"
else
  CONF="${GAUSS_BACKUP_CONF:-${XDG_CONFIG_HOME:-$HOME/.config}/gauss/backup/backup.conf}"
  DEF_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/gauss/backups/all"
fi
NAME_RE='^gauss-[0-9]{8}T[0-9]{6}Z-(full|incr)\.tar\.age$'
HOST_RE='^[a-z0-9][a-z0-9-]{0,31}$'
DRY=0; NAME=""; REMOTE=0; IDENTITY=""; TO=""; MAX_H=""; FINAL=0; FROZEN=0
WORK=""; LOCK=""; STATE=""
RECIPIENTS=(); SHIP_TARGET=""; SHIP_PORT=""; SHIP_KEY=""; KNOWN_HOSTS=""; KEEP=14; FULL_EVERY=7; DIR=""; WATCH=(); WATCH_KEY=""

usage() { sed -n '6,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }
say() { printf 'backup-all: %s\n' "$*"; }
DIE_RC=1 # age uses 4, so a refused config is told apart from an overdue backup (1)
die() { # the reason (paths and counts, never contents) is also kept for notify-failed
  printf 'backup-all: FAILED: %s\n' "$*" >&2
  [ -z "$STATE" ] || [ ! -d "$STATE" ] || [ "$DIE_RC" = 4 ] || printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >"$STATE/last-error" 2>/dev/null || true
  exit "$DIE_RC"
}
plan() { printf '   + %s\n' "$*"; }
need() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "needs $c (not found)"; done; }
# sha256, f_size, wipe, abs, valid_recipient, valid_target, sqlite_counts, stage_stores (shared with vps/migrate-data.sh)
# shellcheck source=lib/store-copy.sh
. "$HERE/lib/store-copy.sh"
if stat -c %Y / >/dev/null 2>&1; then f_mtime() { stat -c %Y "$1"; }; else f_mtime() { stat -f %m "$1"; }; fi
cleanup() { wipe "$WORK"; [ -z "$LOCK" ] || rm -rf -- "$LOCK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- config ---------------------------------------------------------------------------------------
load_conf() {
  [ -f "$CONF" ] || return 1
  RECIPIENTS=(); SHIP_TARGET=""; SHIP_PORT=""; SHIP_KEY=""; KNOWN_HOSTS=""; KEEP=14; FULL_EVERY=7; DIR=""; WATCH=(); WATCH_KEY=""
  # A private age key anywhere in the config dir (one level) means someone put it on the backup host.
  local f
  for f in "$(dirname "$CONF")"/* "$(dirname "$CONF")"/.[!.]*; do
    [ -f "$f" ] || continue
    if grep -q 'AGE-SECRET-KEY-' "$f" 2>/dev/null; then
      die "an age private key is in $f: it must not be on the backup host. Move it offline (docs/INSTALL.md §8) and keep only public recipients here."
    fi
  done
  local line k v
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case $line in ''|'#'*) continue ;; esac
    [[ "$line" == *=* ]] || die "config line without '=': $line"
    k=${line%%=*}; v=${line#*=}
    case $k in
      recipient) valid_recipient "$v" || die "recipient is not an age public recipient (X25519 age1... or post-quantum age1pq1...)"; RECIPIENTS+=("$v") ;;
      ship_target) valid_target "$v" || die "ship_target must be user@host or host (letters, digits, . - _)"; SHIP_TARGET=$v ;;
      ship_port) [[ "$v" =~ ^[0-9]{1,5}$ ]] || die "ship_port must be a number"; SHIP_PORT=$v ;;
      ship_key) [ -f "$v" ] || die "ship_key $v not found"; SHIP_KEY=$v ;;
      known_hosts) [ -f "$v" ] || die "known_hosts $v not found"; KNOWN_HOSTS=$v ;;
      keep) [[ "$v" =~ ^[1-9][0-9]*$ ]] || die "keep must be a positive number"; KEEP=$v ;;
      full_every) [[ "$v" =~ ^[1-9][0-9]*$ ]] || die "full_every must be a positive number"; FULL_EVERY=$v ;;
      dir) case $v in /*) DIR=$v ;; *) die "dir must be an absolute path" ;; esac ;;
      watch) [[ "$v" =~ $HOST_RE ]] || die "watch must be a host folder name (a-z, 0-9, -)"; WATCH+=("$v") ;;
      watch_key) [ -f "$v" ] || die "watch_key $v not found"; WATCH_KEY=$v ;;
      *) die "unknown config key: $k" ;;
    esac
  done <"$CONF"
  [ $((KEEP + FULL_EVERY)) -le 35 ] || die "keep + full_every is over 35: nightly archives would hold deleted client files beyond 35 days (GAU-226)"
  [ "${#RECIPIENTS[@]}" -ge 1 ] || die "no recipient= line in $CONF (an age public recipient, age1...)"
  return 0
}
need_conf() { load_conf || die "no config at $CONF (one-time setup: docs/INSTALL.md §8)"; }
setup_dir() {
  DIR="${GAUSS_BACKUP_DIR:-${DIR:-$DEF_DIR}}"
  STATE="$DIR/.state"
}

ssh_opts() { # ssh_opts [key]: the one ssh command line: pinned host key, no prompts
  local key=${1:-$SHIP_KEY}
  SSH=(ssh -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15)
  [ -z "$KNOWN_HOSTS" ] || SSH+=(-o "UserKnownHostsFile=$KNOWN_HOSTS")
  [ -z "$SHIP_PORT" ] || SSH+=(-p "$SHIP_PORT")
  [ -z "$key" ] || SSH+=(-i "$key" -o IdentitiesOnly=yes)
  SSH+=("$SHIP_TARGET")
}

# --- helpers over the backup dir -----------------------------------------------------------------
# shellcheck disable=SC2010 # the names are filtered by the strict pattern on this line
archives() { ls -1 "$DIR" 2>/dev/null | grep -E "$NAME_RE" | LC_ALL=C sort || true; } # oldest first
manifest_of() { printf '%s/%s.manifest' "$DIR" "${1%.tar.age}"; }
newest_manifest() { local a; a=$(archives | tail -n 1); [ -z "$a" ] || manifest_of "$a"; }
# prune <dir> <keep>: newest <keep> archives stay, and every older one back to (and including) the full
# archive the oldest kept one builds on. Ours only (gauss-*-full|incr.tar.age and their .manifest).
prune() {
  local d=$1 keep=$2 i=0 based=0 n
  # shellcheck disable=SC2010 # the names are filtered by the strict pattern on this line
  for n in $(ls -1 "$d" | grep -E "$NAME_RE" | LC_ALL=C sort -r); do
    i=$((i + 1))
    if [ "$i" -le "$keep" ]; then
      if [ "$i" = "$keep" ]; then case $n in *-full.tar.age) based=1 ;; esac; fi # the oldest kept one is itself full
      continue
    fi
    if [ "$based" = 0 ]; then case $n in *-full.tar.age) based=1 ;; esac; continue; fi
    rm -f -- "$d/$n" "$d/${n%.tar.age}.manifest"
  done
}

# row_lines <stage>: "rows <label> table <T> rows <N>" for each database staged (lib's sqlite_counts)
row_lines() { local db; for db in auth/auth.db commerce/commerce.db; do [ ! -f "$1/$db" ] || sqlite_counts "$1/$db" "$db" | sed 's/^/rows /'; done; }
# file_lines <stage>: "file BYTES SHA256 path" for every file staged (not the MANIFEST.txt copy)
file_lines() {
  local st=$1 f
  (cd "$st" && find . -type f ! -path ./MANIFEST.txt | LC_ALL=C sort) | while IFS= read -r f; do
    printf 'file %s %s %s\n' "$(f_size "$st/$f")" "$(sha256 "$st/$f")" "${f#./}"
  done
}
# list_state <dir> <label>: "state BYTES MTIME label/path" for every file now in a store copied incrementally
# (not *.part, nor a half-written upload in <org>/tmp). A file deleted while listing is left out.
list_state() {
  local dir=$1 label=$2 f size mtime
  [ -d "$dir" ] || return 0
  (cd "$dir" && find . -type f ! -name '*.part' | LC_ALL=C sort) | while IFS= read -r f; do
    f=${f#./}
    if [ "$label" = orgs ] && [[ "$f" =~ ^[^/]+/tmp/ ]]; then continue; fi
    if size=$(f_size "$dir/$f" 2>/dev/null) && mtime=$(f_mtime "$dir/$f" 2>/dev/null); then
      printf 'state %s %s %s/%s\n' "$size" "$mtime" "$label" "$f"
    elif [ -e "$dir/$f" ]; then die "cannot read $label/$f"
    fi
  done
}
# open_archive <archive file> <work dir> <out dir>: decrypt with $IDENTITY and extract, only our own layout
open_archive() {
  local a=$1 w=$2 out=$3 names
  age -d -i "$IDENTITY" -o "$w/b.tar" "$a" || die "decrypt failed for ${a##*/} (wrong identity?)"
  names=$(tar -tf "$w/b.tar")
  if printf '%s\n' "$names" | grep -Ec '^/|(^|/)\.\.(/|$)' >/dev/null; then die "archive has an absolute or .. path"; fi
  if printf '%s\n' "$names" | sed 's#^\./##' | grep -v '^$' | grep -Evc '^(auth|commerce|mesh|bedrock|orgs)(/|$)|^MANIFEST\.txt$' >/dev/null; then die "archive has unexpected entries"; fi
  mkdir "$out"; tar -C "$out" -xf "$w/b.tar"; rm -f "$w/b.tar"
  [ -z "$(find "$out" -type l -o ! -type f ! -type d | sed -n 1p)" ] || die "archive has links or special files"
  [ -f "$out/auth/auth.db" ] || die "archive has no auth/auth.db"
}

# --- run ------------------------------------------------------------------------------------------
cmd_run() {
  need_conf; setup_dir
  local auth commerce mstore mbundles bedrock orgs
  auth=$(abs "${AUTH_DB_PATH:-$REPO/.auth.db}")
  commerce=$(abs "${COMMERCE_DB_PATH:-data/commerce/commerce.db}")
  mstore=$(abs "${MESH_STORE_PATH:-data/mesh/devices.json}")
  mbundles=$(abs "${MESH_BUNDLE_PATH:-data/mesh/bundles}")
  bedrock=$(abs "${GAUSS_BEDROCK_DIR:-$REPO/data/bedrock}")
  orgs=$(abs "${ORG_DATA_ROOT:-$(dirname "$commerce")/orgs}")
  local rargs=() r; for r in "${RECIPIENTS[@]}"; do rargs+=(-r "$r"); done
  if [ "$DRY" = 1 ]; then
    say "DRY RUN: no store is read, nothing is written."
    say "sources: auth $auth; commerce $commerce; mesh $mstore + $mbundles; bedrock $bedrock (changed files only, no *.part); client files $orgs (changed files only)"
    say "in a 0700 temp dir, removed on exit:"
    plan bash "$AUTH_BACKUP" backup --db "$auth" --dir "<tmp>/auth-backup" --keep 1
    plan sqlite3 -readonly "$commerce" ".backup '<tmp>/stage/commerce/commerce.db'"
    plan cp "$mstore" "$mbundles" "<tmp>/stage/mesh/"
    plan "cp -p <changed bedrock files> <tmp>/stage/bedrock/"
    plan "cp -p <changed client files> <tmp>/stage/orgs/"
    plan "tar -C <tmp>/stage -cf - . | age ${rargs[*]} -o $DIR/gauss-<UTC>-full|incr.tar.age"
    say "then the manifest (names, sizes, sha256, row counts) beside it, and keep the newest $KEEP plus their chain"
    return 0
  fi
  need sqlite3 age tar
  [ -s "$auth" ] || die "no sign-in database at $auth (set AUTH_DB_PATH if the backend uses another)"
  mkdir -p "$DIR" "$STATE"; chmod 700 "$DIR" "$STATE"
  LOCK="$DIR/.lock"
  if ! mkdir "$LOCK" 2>/dev/null; then
    local p; p=$(cat "$LOCK/pid" 2>/dev/null || true)
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then LOCK=""; die "another backup is running (pid $p)"; fi
    rm -rf -- "$LOCK"; mkdir "$LOCK" 2>/dev/null || { LOCK=""; die "another backup took the lock"; }
  fi
  echo $$ >"$LOCK/pid"
  rm -f -- "$DIR"/.gauss-*.part
  # A run killed outright (SIGKILL, power loss, OOM) skips its EXIT trap: wipe its plaintext dir now.
  local old
  while IFS= read -r old; do wipe "$old"; done < <(find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'gauss-backup.*' -user "$(id -u)" 2>/dev/null
    find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'gauss-drill.*' -user "$(id -u)" -mmin +1440 2>/dev/null)
  local stamp="${GAUSS_BACKUP_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
  [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "bad stamp $stamp"
  local prev kind="full" since=0
  prev=$(newest_manifest)
  if [ -n "$prev" ] && [ -f "$prev" ]; then
    local a; for a in $(archives | LC_ALL=C sort -r); do case $a in *-full.tar.age) break ;; *) since=$((since + 1)) ;; esac; done
    if archives | grep -c -- '-full\.tar\.age$' >/dev/null && [ $((since + 1)) -lt "$FULL_EVERY" ]; then kind=incr; fi
  else prev=""; fi
  [ "$FINAL" = 0 ] || kind=full
  local base=self; [ "$kind" = full ] || base=$(archives | grep -- '-full\.tar\.age$' | tail -n 1)
  local name="gauss-$stamp-$kind.tar.age"
  [ ! -e "$DIR/$name" ] || die "$name already exists"

  WORK=$(mktemp -d "${TMPDIR:-/tmp}/gauss-backup.XXXXXX"); chmod 700 "$WORK"
  local st="$WORK/stage"
  stage_stores "$WORK" "$st" "$auth" "$commerce" "$mstore" "$mbundles"
  # bedrock and client files: this run's listing, compared with the last manifest's
  local now_state="$WORK/state.now" prev_state="$WORK/state.prev"
  : >"$now_state"; : >"$prev_state"
  { list_state "$bedrock" bedrock; list_state "$orgs" orgs; } >"$now_state"
  [ -z "$prev" ] || [ "$kind" = full ] || grep '^state ' "$prev" >"$prev_state" || true
  # comm needs both sides sorted as whole lines (the listing is in path order, the lines start with sizes).
  LC_ALL=C sort -o "$now_state.s" "$now_state"; LC_ALL=C sort -o "$prev_state" "$prev_state"
  # A file deleted since the listing (an organisation's data removed mid-run) leaves the manifest too.
  local gone="$WORK/gone" line p from; : >"$gone"
  LC_ALL=C comm -23 "$now_state.s" "$prev_state" | while IFS= read -r line; do
    read -r _ _ _ p <<<"$line"
    case $p in orgs/*) from="$orgs/${p#orgs/}" ;; *) from="$bedrock/${p#bedrock/}" ;; esac
    mkdir -p "$st/$(dirname "$p")"
    if ! cp -p "$from" "$st/$p" 2>"$WORK/cp-error"; then
      [ ! -e "$from" ] || die "copy failed: $(tail -n 1 "$WORK/cp-error")"
      rm -f -- "$st/$p"; printf '%s\n' "$line" >>"$gone"
    fi
  done
  if [ -s "$gone" ]; then grep -vxFf "$gone" "$now_state" >"$now_state.k" || true; mv "$now_state.k" "$now_state"; fi
  [ -z "$(find "$st" -type l | sed -n 1p)" ] || die "a store holds a symlink; refusing"
  # The manifest without its archive line travels inside the archive too.
  local body="$WORK/manifest.body"
  {
    echo "base $base"
    echo "recipients ${#RECIPIENTS[@]}"
    file_lines "$st"
    row_lines "$st"
    cat "$now_state"
  } >"$body"
  { echo "gauss-backup v1 $stamp $kind"; cat "$body"; } >"$st/MANIFEST.txt"

  local out="$DIR/.$name.part"
  ( cd "$st" && tar -cf - . ) | age "${rargs[@]}" -o "$out" || die "tar | age failed"
  chmod 600 "$out"
  [ "$(head -c 21 "$out")" = age-encryption.org/v1 ] || die "the archive is not age ciphertext"
  local man="$WORK/manifest"
  {
    echo "gauss-backup v1 $stamp $kind"
    echo "archive $name bytes $(f_size "$out") sha256 $(sha256 "$out")"
    cat "$body"
  } >"$man"
  mv "$out" "$DIR/$name"
  cp "$man" "$DIR/.${name%.tar.age}.manifest.part" && chmod 600 "$DIR/.${name%.tar.age}.manifest.part"
  mv "$DIR/.${name%.tar.age}.manifest.part" "$(manifest_of "$name")"
  wipe "$WORK"; WORK=""
  prune "$DIR" "$KEEP"
  date +%s >"$STATE/last-run"
  [ "$FINAL" = 0 ] || echo "$name" >"$STATE/final"
  say "ok $name ($(f_size "$DIR/$name") bytes, $kind, encrypted to ${#RECIPIENTS[@]} recipient(s); kept $(archives | wc -l | tr -d ' '))"
}

# --- ship -----------------------------------------------------------------------------------------
cmd_ship() {
  need_conf; setup_dir
  [ -n "$SHIP_TARGET" ] || die "no ship_target in $CONF"
  ssh_opts
  if [ "$DRY" = 1 ]; then
    say "DRY RUN: nothing is sent."
    plan "${SSH[*]} put <name> < $DIR/<name>   (each archive not yet shipped, oldest first; ciphertext only)"
    return 0
  fi
  mkdir -p "$STATE"
  touch "$STATE/shipped"
  local a sent=0 bytes=0 want got
  for a in $(archives); do
    grep -qx "$a" "$STATE/shipped" && continue
    want=$(sha256 "$DIR/$a")
    if ! got=$("${SSH[@]}" "put $a" <"$DIR/$a" 2>"$STATE/ship-error"); then
      ship_failed "ssh put $a: $(tail -n 1 "$STATE/ship-error")"
    fi
    [ "$got" = "ok $a $want" ] || ship_failed "the receiver answered '$got' for $a (expected its sha256 $want)"
    echo "$a" >>"$STATE/shipped"; sent=$((sent + 1)); bytes=$((bytes + $(f_size "$DIR/$a")))
  done
  # Forget names that are no longer kept here.
  archives >"$STATE/kept"; grep -Fxf "$STATE/kept" "$STATE/shipped" >"$STATE/shipped.t" || true; mv "$STATE/shipped.t" "$STATE/shipped"
  rm -f "$STATE/kept" "$STATE/ship-error"
  echo 0 >"$STATE/ship-failures"
  date +%s >"$STATE/last-ship"
  say "shipped $sent archive(s), $bytes bytes, to $SHIP_TARGET"
  # B1/FM-32: every archive shipped earlier and still kept here must still be on the target. The receiver
  # prunes by its own arrival order and keeps at least as much as this host, so a gap means eviction.
  local remote gone=()
  remote=$("${SSH[@]}" list </dev/null 2>"$STATE/ship-error") || ship_failed "ssh list: $(tail -n 1 "$STATE/ship-error")"
  rm -f "$STATE/ship-error"
  while IFS= read -r a; do
    if [ -n "$a" ] && ! grep -qxF -- "$a" <<<"$remote"; then gone+=("$a"); fi
  done <"$STATE/shipped"
  echo "${#gone[@]}" >"$STATE/evicted"
  [ "${#gone[@]}" = 0 ] || die "${#gone[@]} archive(s) shipped earlier are gone from $SHIP_TARGET: ${gone[*]} (see .pruned there)"
}
ship_failed() {
  local n; n=$(cat "$STATE/ship-failures" 2>/dev/null || echo 0); [[ "$n" =~ ^[0-9]+$ ]] || n=0
  echo $((n + 1)) >"$STATE/ship-failures"
  rm -f "$STATE/ship-error"
  die "ship failed ($((n + 1)) in a row): $1"
}

# --- verify ---------------------------------------------------------------------------------------
cmd_verify() {
  need_conf; setup_dir
  local a=${NAME:-$(archives | tail -n 1)}
  [ -n "$a" ] || die "no archive in $DIR"
  [[ "$a" =~ $NAME_RE ]] || die "not an archive name: $a"
  local man; man=$(manifest_of "$a")
  [ -f "$DIR/$a" ] && [ -f "$man" ] || die "$a or its manifest is missing"
  local want; want=$(sed -n "s/^archive $a bytes [0-9]* sha256 \([0-9a-f]\{64\}\)$/\1/p" "$man")
  [ -n "$want" ] || die "$man has no archive line for $a"
  [ "$(sha256 "$DIR/$a")" = "$want" ] || die "sha256 mismatch for $a: the archive does not match its manifest"
  say "$a sha256 ok"
  if [ "$REMOTE" = 1 ]; then
    [ -n "$SHIP_TARGET" ] || die "--remote needs ship_target"
    ssh_opts
    local got; got=$("${SSH[@]}" "sha256 $a" </dev/null) || die "could not ask $SHIP_TARGET for $a"
    [ "$got" = "$want" ] || die "remote sha256 mismatch for $a on $SHIP_TARGET: got '$got'"
    say "$a remote sha256 ok ($SHIP_TARGET)"
  fi
  [ -n "$IDENTITY" ] || return 0
  [ -f "$IDENTITY" ] || die "no identity file at $IDENTITY"
  need age sqlite3 tar
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/gauss-drill.XXXXXX"); chmod 700 "$WORK"
  local in="$WORK/in"
  open_archive "$DIR/$a" "$WORK" "$in"
  # Every file the manifest names, with its sha256, and nothing else.
  file_lines "$in" >"$WORK/got"
  grep '^file ' "$man" >"$WORK/want" || true
  cmp -s "$WORK/got" "$WORK/want" || die "restored files differ from the manifest: $(diff "$WORK/want" "$WORK/got" | grep -c '^[<>]') line(s)"
  if [ -f "$in/MANIFEST.txt" ]; then grep -v '^archive ' "$man" | cmp -s - "$in/MANIFEST.txt" || die "the manifest inside the archive differs from the one beside it"; fi
  local check; check=$(bash "$AUTH_BACKUP" verify "$in/auth/auth.db") || die "auth-backup.sh verify failed: $check"
  echo "$check"
  local db
  for db in auth/auth.db commerce/commerce.db; do
    [ -f "$in/$db" ] || continue
    [ "$(sqlite3 -batch -noheader "$in/$db" 'PRAGMA integrity_check;' 2>&1 | sed -n 1p)" = ok ] || die "integrity_check failed: $db"
  done
  row_lines "$in" >"$WORK/rows"
  grep '^rows ' "$man" | cmp -s - "$WORK/rows" || die "row counts differ from the manifest"
  wipe "$WORK"; WORK=""
  say "restore drill ok: $a ($(grep -c '^file ' "$man") files, sha256, integrity and row counts match; temp dir removed)"
}

# --- unpack ---------------------------------------------------------------------------------------
cmd_unpack() {
  [ -n "$IDENTITY" ] && [ -n "$TO" ] || die "usage: unpack --identity FILE --to DIR [--name F]"
  [ -f "$IDENTITY" ] || die "no identity file at $IDENTITY"
  load_conf || true
  setup_dir
  need age sqlite3 tar
  local a=${NAME:-$(archives | tail -n 1)} n chain=()
  [ -n "$a" ] || die "no archive in $DIR"
  [[ "$a" =~ $NAME_RE ]] || die "not an archive name: $a"
  [ -f "$DIR/$a" ] || die "no $a in $DIR"
  # The chain: the newest full archive at or before this one, and everything after it up to this one.
  for n in $(archives); do
    case $n in *-full.tar.age) chain=() ;; esac
    chain+=("$n")
    [ "$n" != "$a" ] || break
  done
  case ${chain[0]} in *-full.tar.age) ;; *) die "no full archive before $a in $DIR" ;; esac
  if [ -e "$TO" ] && { [ ! -d "$TO" ] || [ -n "$(ls -A "$TO")" ]; }; then die "$TO is not empty; choose a new folder"; fi
  mkdir -p "$TO"; chmod 700 "$TO"
  WORK=$(mktemp -d "$TO/.unpack.XXXXXX") # beside its destination, so the last step is a rename; wiped on failure
  local out="$WORK/out" in="$WORK/in" s base size p
  mkdir "$out"
  for n in "${chain[@]}"; do
    open_archive "$DIR/$n" "$WORK" "$in"
    [ -f "$in/MANIFEST.txt" ] || die "$n has no manifest inside"
    base=$(sed -n 's/^base //p' "$in/MANIFEST.txt")
    [ "$base" = self ] || [ "$base" = "${chain[0]}" ] || die "$n builds on $base, which is missing from the chain"
    file_lines "$in" >"$WORK/got"; grep '^file ' "$in/MANIFEST.txt" | cmp -s - "$WORK/got" || die "$n: files differ from its manifest"
    # The databases and mesh store are whole in every archive; bedrock and client files add up.
    for s in auth commerce mesh; do rm -rf -- "${out:?}/$s"; [ ! -e "$in/$s" ] || mv "$in/$s" "$out/$s"; done
    for s in bedrock orgs; do [ ! -d "$in/$s" ] || { mkdir -p "$out/$s"; (cd "$in/$s" && tar -cf - .) | tar -C "$out/$s" -xf -; }; done
    mv "$in/MANIFEST.txt" "$WORK/last"; rm -rf -- "$in"
  done
  # Keep exactly what existed at that archive: drop what had been deleted by then, and miss nothing.
  sed -n 's/^state \([0-9]*\) [0-9]* /\1 /p' "$WORK/last" | LC_ALL=C sort >"$WORK/want"
  for s in bedrock orgs; do [ ! -d "$out/$s" ] || (cd "$out" && find "$s" -type f); done | while IFS= read -r p; do
    size=$(f_size "$out/$p")
    if grep -qxF -- "$size $p" "$WORK/want"; then printf '%s %s\n' "$size" "$p" >>"$WORK/have"; else rm -f -- "$out/$p"; fi
  done
  touch "$WORK/have"; LC_ALL=C sort -o "$WORK/have" "$WORK/have"
  local miss; miss=$(LC_ALL=C comm -23 "$WORK/want" "$WORK/have" | wc -l | tr -d ' ')
  [ "$miss" = 0 ] || die "$miss file(s) of $a are missing from the chain (is an archive between ${chain[0]} and it missing?)"
  for s in bedrock orgs; do [ ! -d "$out/$s" ] || find "$out/$s" -mindepth 1 -type d -empty -delete; done
  bash "$AUTH_BACKUP" verify "$out/auth/auth.db" || die "auth-backup.sh verify failed"
  for s in "$out"/*; do mv "$s" "$TO/"; done
  wipe "$WORK"; WORK=""
  say "unpacked $a (${#chain[@]} archive(s)) into $TO: plaintext, remove it when the restore is done"
}

# --- age ------------------------------------------------------------------------------------------
cmd_age() {
  DIE_RC=4
  if ! load_conf; then echo "configured=no"; [ -z "$MAX_H" ] || exit 3; return 0; fi
  setup_dir
  local now run ship fails ev rh sh bad=0 h wl="" wh
  now=$(date +%s)
  run=$(cat "$STATE/last-run" 2>/dev/null || true); ship=$(cat "$STATE/last-ship" 2>/dev/null || true)
  fails=$(cat "$STATE/ship-failures" 2>/dev/null || echo 0); [[ "$fails" =~ ^[0-9]+$ ]] || fails=0
  ev=$(cat "$STATE/evicted" 2>/dev/null || echo 0); [[ "$ev" =~ ^[0-9]+$ ]] || ev=0
  if [[ "$run" =~ ^[0-9]+$ ]]; then rh=$(( (now - run) / 3600 )); else rh=never; fi
  if [[ "$ship" =~ ^[0-9]+$ ]]; then sh=$(( (now - ship) / 3600 )); else sh=never; fi
  for h in ${WATCH[@]+"${WATCH[@]}"}; do wh=$(watch_age "$h" "$now"); wl+="${wl:+,}$h:$wh"; [ "$wh" != never ] && [ "$wh" -le "${MAX_H:-999999}" ] || bad=1; done
  echo "configured=yes run_h=$rh ship_h=$sh ship_failures=$fails ship_target=$([ -n "$SHIP_TARGET" ] && echo yes || echo no) evicted=$ev${wl:+ watch=$wl}"
  [ -n "$MAX_H" ] || return 0
  if [ "$FROZEN" = 0 ]; then
    [ "$rh" != never ] && [ "$rh" -le "$MAX_H" ] || bad=1
    if [ -n "$SHIP_TARGET" ]; then { [ "$sh" != never ] && [ "$sh" -le "$MAX_H" ]; } || bad=1; else bad=1; fi
  fi
  [ "$fails" -lt 2 ] || bad=1
  [ "$ev" = 0 ] || bad=1
  [ "$bad" = 0 ] || exit 1
}
# watch_age <host> <now>: hours since the newest archive of <host> reached the target, by the target's clock
# (cached in .state/watch-<host> and asked again at most every GAUSS_BACKUP_WATCH_EVERY s); "never" if unknown.
watch_age() {
  local h=$1 now=$2 c="$STATE/watch-$1" checked="" name="" arr="" rnow="" every=${GAUSS_BACKUP_WATCH_EVERY:-3600} got
  [ ! -f "$c" ] || read -r checked name arr rnow <"$c" || true
  if ! [[ "$checked" =~ ^[0-9]+$ ]] || [ $((now - checked)) -ge "$every" ]; then
    if [ -n "$SHIP_TARGET" ] && [ -n "$WATCH_KEY" ]; then
      ssh_opts "$WATCH_KEY"
      got=$("${SSH[@]}" "newest $h" </dev/null 2>/dev/null) || got=""
      if [[ "$got" =~ ^newest\ (none|gauss-[0-9]{8}T[0-9]{6}Z-(full|incr)\.tar\.age)\ (-|[0-9]+)\ ([0-9]+)\ [0-9]+$ ]]; then
        name=${BASH_REMATCH[1]}; arr=${BASH_REMATCH[3]}; rnow=${BASH_REMATCH[4]}; checked=$now
        mkdir -p "$STATE" && echo "$checked $name $arr $rnow" >"$c"
      fi
    fi
  fi
  if [[ "$checked" =~ ^[0-9]+$ ]] && [[ "$arr" =~ ^[0-9]+$ ]] && [[ "$rnow" =~ ^[0-9]+$ ]]; then
    echo $(( ((now - checked) + (rnow - arr)) / 3600 ))
  else echo never; fi
}

# --- notify-failed (the hub's OnFailure unit) ---------------------------------------------------------
cmd_notify_failed() {
  load_conf || true; setup_dir
  local why argo host
  host=$(hostname -s 2>/dev/null || echo hub)
  why=$(sed -n 1p "$STATE/last-error" 2>/dev/null | cut -d' ' -f2-); why=${why:-"no reason recorded; journalctl -u gauss-backup"}
  say "backup failed on $host: $why"
  argo=$(command -v argo 2>/dev/null || echo /usr/local/bin/argo)
  if [ -x "$argo" ]; then
    "$argo" notify -key backup-fail -every 6h "Gauss $host: backup failed" "$why" >/dev/null 2>&1 || say "argo notify failed; judith's watch check still flags a stale backup"
  else say "argo not installed here: judith's watch check (watch=<host>) flags it within 30 h"; fi
}

# --- arguments ------------------------------------------------------------------------------------
cmd=${1:-}; [ -n "$cmd" ] || usage; shift
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1 ;;
    --remote) REMOTE=1 ;;
    --name) NAME=${2:?--name needs an archive name}; shift ;;
    --identity) IDENTITY=${2:?--identity needs a file}; shift ;;
    --to) TO=${2:?--to needs a folder}; shift ;;
    --max-h) MAX_H=${2:?}; [[ "$MAX_H" =~ ^[0-9]+$ ]] || usage; shift ;;
    --final) FINAL=1 ;;
    --frozen) FROZEN=1 ;;
    *) usage ;;
  esac
  shift
done
case $cmd in
  run) cmd_run ;;
  ship) cmd_ship ;;
  nightly)
    # Installed on every Gauss Mac by gauss-services.sh install: until the one-time setup, say so and succeed.
    if [ ! -f "$CONF" ]; then say "not set up: no $CONF (one-time steps: docs/INSTALL.md §8)"; exit 0; fi
    if [ "$FINAL" = 1 ]; then
      need_conf; setup_dir
      fin=$(cat "$STATE/final" 2>/dev/null || true)
      done_ship=0; if [ -z "$SHIP_TARGET" ]; then done_ship=1; elif grep -qxF -- "$fin" "$STATE/shipped" 2>/dev/null; then done_ship=1; fi
      if [ -n "$fin" ] && [ -f "$DIR/$fin" ] && [ "$done_ship" = 1 ]; then
        say "live is on the hub: the final archive of this host's stopped stores ($fin) is taken and shipped; nothing to do"
        exit 0
      fi
      [ -n "$fin" ] && [ -f "$DIR/$fin" ] || cmd_run
    else cmd_run; fi
    if [ -n "$SHIP_TARGET" ]; then cmd_ship; fi
    rm -f "$STATE/last-error"
    ;;
  notify-failed) cmd_notify_failed ;;
  verify) cmd_verify ;;
  unpack) cmd_unpack ;;
  age) cmd_age ;;
  -h|--help|help) usage ;;
  *) usage ;;
esac
