#!/usr/bin/env bash
# Nightly encrypted backups of every Gauss store, copied off this host (GAU-301 L4; FMEA FM-29, FM-30;
# REQ-OPS-021). Judith runs it from the uk.lightbound.gauss-backup LaunchAgent (gauss-services.sh install),
# the hub from scripts/ops/vps/systemd/gauss-backup.timer.
#
#   backup-all.sh run    [--dry-run]                     consistent copies -> one age archive + manifest, keep N
#   backup-all.sh ship   [--dry-run]                     copy new archives (ciphertext only) to ship_target over ssh
#   backup-all.sh nightly                                run, then ship when ship_target is set (no config: exit 0)
#   backup-all.sh verify [--name F] [--remote] [--identity FILE]
#       sha256 of the newest (or named) archive against its manifest; --remote also asks the off-host copy;
#       --identity runs a full restore drill in a temp dir (decrypt, every file's sha256, auth-backup.sh
#       verify, PRAGMA integrity_check, row counts), then removes it. Pass the identity only for the drill.
#   backup-all.sh age    [--max-h H]                     "configured=yes run_h=N ship_h=N|never ship_failures=N";
#       with --max-h: exit 1 when the run or ship is older than H h or shipping failed twice in a row, 3 when
#       not configured, 4 when the config is refused (gauss-services.sh check and the awake guard use this).
#
# What goes in (the same stores and the same consistent-copy steps as migrate-data.sh send on
# jzwnathan/gau-282-vps-cutover-kit, copied rather than shared while that kit is unmerged):
#   auth      auth-backup.sh backup (online copy, checked, sessions and one-time tokens removed)
#   commerce  sqlite3 .backup, then PRAGMA integrity_check
#   mesh      devices.json and the bundles dir
#   bedrock   incremental: only files whose size or mtime changed since the last manifest (*.part skipped);
#             a full copy on the first run and every full_every runs. Restoring an incremental needs the
#             chain back to its full archive, so retention never breaks a chain.
# Paths come from this process's environment (AUTH_DB_PATH, COMMERCE_DB_PATH, MESH_STORE_PATH,
# MESH_BUNDLE_PATH, GAUSS_BEDROCK_DIR), never from .env, else the backend's defaults in this checkout.
#
# Plaintext exists only in a 0700 mktemp dir removed (shredded where shred exists) on exit. The archive
# is `tar | age -r <recipient>...`; the manifest beside it holds names, sizes, sha256 and row counts only.
# Local dir 0700, files 0600, newest `keep` (default 14) archives kept plus the chain to their full one.
#
# Config (GAUSS_BACKUP_CONF; default ~/Library/Application Support/Gauss/backup/backup.conf on macOS,
# ${XDG_CONFIG_HOME:-~/.config}/gauss/backup/backup.conf elsewhere). key=value lines, never sourced:
#   recipient=age1...        PUBLIC age recipient, one or more lines (required)
#   ship_target=user@host    off-host copy over ssh to a forced-command key running backup-receive.sh
#   ship_port=22  ship_key=<ssh private key file>  known_hosts=<pinned known_hosts file>
#   keep=14  full_every=7  dir=<local backup dir>
# The private age key never lives on the backup host or the target: if any file in the config dir holds
# one (AGE-SECRET-KEY-), every command refuses. Josh keeps it offline (docs/INSTALL.md §8).
#
# Exit 0 ok, 1 failed, 2 usage. Test seams (tests only): GAUSS_BACKUP_STAMP fixes the archive time;
# GAUSS_BACKUP_DIR overrides the local dir.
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
DRY=0; NAME=""; REMOTE=0; IDENTITY=""; MAX_H=""
WORK=""; LOCK=""
RECIPIENTS=(); SHIP_TARGET=""; SHIP_PORT=""; SHIP_KEY=""; KNOWN_HOSTS=""; KEEP=14; FULL_EVERY=7; DIR=""

usage() { sed -n '6,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }
say() { printf 'backup-all: %s\n' "$*"; }
DIE_RC=1 # age uses 4, so a refused config is told apart from an overdue backup (1)
die() { printf 'backup-all: FAILED: %s\n' "$*" >&2; exit "$DIE_RC"; }
plan() { printf '   + %s\n' "$*"; }
need() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "needs $c (not found)"; done; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
f_size() { wc -c <"$1" | tr -d ' '; }
if stat -c %Y / >/dev/null 2>&1; then f_mtime() { stat -c %Y "$1"; }; else f_mtime() { stat -f %m "$1"; }; fi
abs() { case $1 in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$REPO" "$1" ;; esac; }
valid_recipient() { [[ "$1" =~ ^age1[02-9ac-hj-np-z]{58}$ ]]; } # X25519 recipient: bech32, 62 chars
valid_target() { [[ "$1" =~ ^([a-z_][a-z0-9_.-]{0,31}@)?[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$ ]]; }
# wipe <dir>: overwrite files first where shred exists (Linux), then remove. Only ever our own temp dirs.
wipe() {
  [ -n "${1:-}" ] && [ -d "$1" ] || return 0
  if command -v shred >/dev/null 2>&1; then find "$1" -type f -exec shred -u {} + 2>/dev/null || true; fi
  rm -rf -- "$1"
}
cleanup() { wipe "$WORK"; [ -z "$LOCK" ] || rm -rf -- "$LOCK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- config ---------------------------------------------------------------------------------------
load_conf() {
  [ -f "$CONF" ] || return 1
  RECIPIENTS=(); SHIP_TARGET=""; SHIP_PORT=""; SHIP_KEY=""; KNOWN_HOSTS=""; KEEP=14; FULL_EVERY=7; DIR=""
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
      recipient) valid_recipient "$v" || die "recipient is not an age X25519 public recipient (age1 + 58 bech32 characters)"; RECIPIENTS+=("$v") ;;
      ship_target) valid_target "$v" || die "ship_target must be user@host or host (letters, digits, . - _)"; SHIP_TARGET=$v ;;
      ship_port) [[ "$v" =~ ^[0-9]{1,5}$ ]] || die "ship_port must be a number"; SHIP_PORT=$v ;;
      ship_key) [ -f "$v" ] || die "ship_key $v not found"; SHIP_KEY=$v ;;
      known_hosts) [ -f "$v" ] || die "known_hosts $v not found"; KNOWN_HOSTS=$v ;;
      keep) [[ "$v" =~ ^[1-9][0-9]*$ ]] || die "keep must be a positive number"; KEEP=$v ;;
      full_every) [[ "$v" =~ ^[1-9][0-9]*$ ]] || die "full_every must be a positive number"; FULL_EVERY=$v ;;
      dir) case $v in /*) DIR=$v ;; *) die "dir must be an absolute path" ;; esac ;;
      *) die "unknown config key: $k" ;;
    esac
  done <"$CONF"
  [ "${#RECIPIENTS[@]}" -ge 1 ] || die "no recipient= line in $CONF (an age public recipient, age1...)"
  return 0
}
need_conf() { load_conf || die "no config at $CONF (one-time setup: docs/INSTALL.md §8)"; }
setup_dir() {
  DIR="${GAUSS_BACKUP_DIR:-${DIR:-$DEF_DIR}}"
  STATE="$DIR/.state"
}

ssh_opts() { # the one ssh command line: pinned host key, no prompts
  SSH=(ssh -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15)
  [ -z "$KNOWN_HOSTS" ] || SSH+=(-o "UserKnownHostsFile=$KNOWN_HOSTS")
  [ -z "$SHIP_PORT" ] || SSH+=(-p "$SHIP_PORT")
  [ -z "$SHIP_KEY" ] || SSH+=(-i "$SHIP_KEY" -o IdentitiesOnly=yes)
  SSH+=("$SHIP_TARGET")
}

# --- helpers over the backup dir -----------------------------------------------------------------
archives() { ls -1 "$DIR" 2>/dev/null | grep -E "$NAME_RE" | LC_ALL=C sort || true; } # oldest first
manifest_of() { printf '%s/%s.manifest' "$DIR" "${1%.tar.age}"; }
newest_manifest() { local a; a=$(archives | tail -n 1); [ -z "$a" ] || manifest_of "$a"; }
# prune <dir> <keep>: newest <keep> archives stay, and every older one back to (and including) the full
# archive the oldest kept one builds on. Ours only (gauss-*-full|incr.tar.age and their .manifest).
prune() {
  local d=$1 keep=$2 i=0 based=0 n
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

# sqlite_counts <db> <label>: "rows N label table" per table (names and numbers only, never contents)
sqlite_counts() {
  local db=$1 label=$2 t
  sqlite3 -readonly -batch -noheader "$db" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" |
    while IFS= read -r t; do
      printf 'rows %s %s %s\n' "$(sqlite3 -readonly -batch -noheader "$db" "SELECT count(*) FROM \"${t//\"/\"\"}\";")" "$label" "$t"
    done
}
# file_lines <stage>: "file BYTES SHA256 path" for every file staged
file_lines() {
  local st=$1 f
  (cd "$st" && find . -type f | LC_ALL=C sort) | while IFS= read -r f; do
    printf 'file %s %s %s\n' "$(f_size "$st/$f")" "$(sha256 "$st/$f")" "${f#./}"
  done
}

# --- run ------------------------------------------------------------------------------------------
cmd_run() {
  need_conf; setup_dir
  local auth commerce mstore mbundles bedrock
  auth=$(abs "${AUTH_DB_PATH:-$REPO/.auth.db}")
  commerce=$(abs "${COMMERCE_DB_PATH:-data/commerce/commerce.db}")
  mstore=$(abs "${MESH_STORE_PATH:-data/mesh/devices.json}")
  mbundles=$(abs "${MESH_BUNDLE_PATH:-data/mesh/bundles}")
  bedrock=$(abs "${GAUSS_BEDROCK_DIR:-$REPO/data/bedrock}")
  local rargs=() r; for r in "${RECIPIENTS[@]}"; do rargs+=(-r "$r"); done
  if [ "$DRY" = 1 ]; then
    say "DRY RUN: no store is read, nothing is written."
    say "sources: auth $auth; commerce $commerce; mesh $mstore + $mbundles; bedrock $bedrock (changed files only, no *.part)"
    say "in a 0700 temp dir, removed on exit:"
    plan bash "$AUTH_BACKUP" backup --db "$auth" --dir "<tmp>/auth-backup" --keep 1
    plan sqlite3 -readonly "$commerce" ".backup '<tmp>/stage/commerce/commerce.db'"
    plan cp "$mstore" "$mbundles" "<tmp>/stage/mesh/"
    plan "cp -p <changed bedrock files> <tmp>/stage/bedrock/"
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
    rm -rf -- "$LOCK"; mkdir "$LOCK"
  fi
  echo $$ >"$LOCK/pid"
  rm -f -- "$DIR"/.gauss-*.part
  local stamp="${GAUSS_BACKUP_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
  [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "bad stamp $stamp"
  local prev kind="full" since=0
  prev=$(newest_manifest)
  if [ -n "$prev" ] && [ -f "$prev" ]; then
    local a; for a in $(archives | LC_ALL=C sort -r); do case $a in *-full.tar.age) break ;; *) since=$((since + 1)) ;; esac; done
    if archives | grep -c -- '-full\.tar\.age$' >/dev/null && [ $((since + 1)) -lt "$FULL_EVERY" ]; then kind=incr; fi
  else prev=""; fi
  local name="gauss-$stamp-$kind.tar.age"
  [ ! -e "$DIR/$name" ] || die "$name already exists"

  WORK=$(mktemp -d "${TMPDIR:-/tmp}/gauss-backup.XXXXXX"); chmod 700 "$WORK"
  local st="$WORK/stage"; mkdir -p "$st/auth"
  GAUSS_AUTH_BACKUP_DIR="$WORK/auth-backup" bash "$AUTH_BACKUP" backup --db "$auth" --dir "$WORK/auth-backup" --keep 1 >/dev/null \
    || die "auth-backup.sh backup failed"
  local copy; copy=$(ls -1 "$WORK/auth-backup"/auth-*.db 2>/dev/null | sed -n 1p)
  [ -n "$copy" ] || die "auth-backup.sh made no copy"
  mv "$copy" "$st/auth/auth.db"
  if [ -s "$commerce" ]; then
    mkdir -p "$st/commerce"
    sqlite3 -readonly "$commerce" ".backup '$st/commerce/commerce.db'" || die "sqlite3 .backup of $commerce failed"
    [ "$(sqlite3 -batch -noheader "$st/commerce/commerce.db" 'PRAGMA integrity_check;' | sed -n 1p)" = ok ] || die "commerce copy failed integrity_check"
  fi
  if [ -f "$mstore" ]; then mkdir -p "$st/mesh"; cp "$mstore" "$st/mesh/devices.json"; fi
  if [ -d "$mbundles" ]; then mkdir -p "$st/mesh"; cp -R "$mbundles" "$st/mesh/bundles"; fi
  # bedrock: this run's listing, compared with the last manifest's
  local now_state="$WORK/state.now" prev_state="$WORK/state.prev"
  : >"$now_state"; : >"$prev_state"
  if [ -d "$bedrock" ]; then
    (cd "$bedrock" && find . -type f ! -name '*.part' | LC_ALL=C sort) | while IFS= read -r f; do
      printf 'state %s %s bedrock/%s\n' "$(f_size "$bedrock/$f")" "$(f_mtime "$bedrock/$f")" "${f#./}"
    done >"$now_state"
  fi
  [ -z "$prev" ] || [ "$kind" = full ] || grep '^state ' "$prev" >"$prev_state" || true
  # comm needs both sides sorted as whole lines (the listing is in path order, the lines start with sizes).
  LC_ALL=C sort -o "$now_state.s" "$now_state"; LC_ALL=C sort -o "$prev_state" "$prev_state"
  LC_ALL=C comm -23 "$now_state.s" "$prev_state" | while read -r _ _ _ p; do
    mkdir -p "$st/$(dirname "$p")"; cp -p "$bedrock/${p#bedrock/}" "$st/$p"
  done
  [ -z "$(find "$st" -type l | sed -n 1p)" ] || die "a store holds a symlink; refusing"

  local out="$DIR/.$name.part"
  ( cd "$st" && tar -cf - . ) | age "${rargs[@]}" -o "$out" || die "tar | age failed"
  chmod 600 "$out"
  [ "$(head -c 21 "$out")" = age-encryption.org/v1 ] || die "the archive is not age ciphertext"
  local man="$WORK/manifest"
  {
    echo "gauss-backup v1 $stamp $kind"
    echo "archive $name bytes $(f_size "$out") sha256 $(sha256 "$out")"
    echo "recipients ${#RECIPIENTS[@]}"
    file_lines "$st"
    local db; for db in auth/auth.db commerce/commerce.db; do [ ! -f "$st/$db" ] || sqlite_counts "$st/$db" "$db"; done
    cat "$now_state"
  } >"$man"
  mv "$out" "$DIR/$name"
  cp "$man" "$DIR/.${name%.tar.age}.manifest.part" && chmod 600 "$DIR/.${name%.tar.age}.manifest.part"
  mv "$DIR/.${name%.tar.age}.manifest.part" "$(manifest_of "$name")"
  wipe "$WORK"; WORK=""
  prune "$DIR" "$KEEP"
  date +%s >"$STATE/last-run"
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
  local a sent=0 want got
  for a in $(archives); do
    grep -qx "$a" "$STATE/shipped" && continue
    want=$(sha256 "$DIR/$a")
    if ! got=$("${SSH[@]}" "put $a" <"$DIR/$a" 2>"$STATE/ship-error"); then
      ship_failed "ssh put $a: $(tail -n 1 "$STATE/ship-error")"
    fi
    [ "$got" = "ok $a $want" ] || ship_failed "the receiver answered '$got' for $a (expected its sha256 $want)"
    echo "$a" >>"$STATE/shipped"; sent=$((sent + 1))
  done
  # Forget names that are no longer kept here.
  archives >"$STATE/kept"; grep -Fxf "$STATE/kept" "$STATE/shipped" >"$STATE/shipped.t" || true; mv "$STATE/shipped.t" "$STATE/shipped"
  rm -f "$STATE/kept" "$STATE/ship-error"
  echo 0 >"$STATE/ship-failures"
  date +%s >"$STATE/last-ship"
  say "shipped $sent archive(s) to $SHIP_TARGET"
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
  age -d -i "$IDENTITY" -o "$WORK/b.tar" "$DIR/$a" || die "decrypt failed (wrong identity?)"
  local names; names=$(tar -tf "$WORK/b.tar")
  if printf '%s\n' "$names" | grep -Ec '^/|(^|/)\.\.(/|$)' >/dev/null; then die "archive has an absolute or .. path"; fi
  if printf '%s\n' "$names" | sed 's#^\./##' | grep -v '^$' | grep -Evc '^(auth|commerce|mesh|bedrock)(/|$)' >/dev/null; then die "archive has unexpected entries"; fi
  mkdir "$WORK/in"; tar -C "$WORK/in" -xf "$WORK/b.tar"; rm -f "$WORK/b.tar"
  local in="$WORK/in"
  [ -z "$(find "$in" -type l -o ! -type f ! -type d | sed -n 1p)" ] || die "archive has links or special files"
  [ -f "$in/auth/auth.db" ] || die "archive has no auth/auth.db"
  # Every file the manifest names, with its sha256, and nothing else.
  file_lines "$in" >"$WORK/got"
  grep '^file ' "$man" >"$WORK/want" || true
  cmp -s "$WORK/got" "$WORK/want" || die "restored files differ from the manifest: $(diff "$WORK/want" "$WORK/got" | grep -c '^[<>]') line(s)"
  local check; check=$(bash "$AUTH_BACKUP" verify "$in/auth/auth.db") || die "auth-backup.sh verify failed: $check"
  echo "$check"
  local db
  for db in auth/auth.db commerce/commerce.db; do
    [ -f "$in/$db" ] || continue
    [ "$(sqlite3 -batch -noheader "$in/$db" 'PRAGMA integrity_check;' 2>&1 | sed -n 1p)" = ok ] || die "integrity_check failed: $db"
  done
  { for db in auth/auth.db commerce/commerce.db; do [ ! -f "$in/$db" ] || sqlite_counts "$in/$db" "$db"; done; } >"$WORK/rows"
  grep '^rows ' "$man" | cmp -s - "$WORK/rows" || die "row counts differ from the manifest"
  wipe "$WORK"; WORK=""
  say "restore drill ok: $a ($(grep -c '^file ' "$man") files, sha256, integrity and row counts match; temp dir removed)"
}

# --- age ------------------------------------------------------------------------------------------
cmd_age() {
  DIE_RC=4
  if ! load_conf; then echo "configured=no"; [ -z "$MAX_H" ] || exit 3; return 0; fi
  setup_dir
  local now run ship fails rh sh bad=0
  now=$(date +%s)
  run=$(cat "$STATE/last-run" 2>/dev/null || true); ship=$(cat "$STATE/last-ship" 2>/dev/null || true)
  fails=$(cat "$STATE/ship-failures" 2>/dev/null || echo 0); [[ "$fails" =~ ^[0-9]+$ ]] || fails=0
  if [[ "$run" =~ ^[0-9]+$ ]]; then rh=$(( (now - run) / 3600 )); else rh=never; fi
  if [[ "$ship" =~ ^[0-9]+$ ]]; then sh=$(( (now - ship) / 3600 )); else sh=never; fi
  echo "configured=yes run_h=$rh ship_h=$sh ship_failures=$fails ship_target=$([ -n "$SHIP_TARGET" ] && echo yes || echo no)"
  [ -n "$MAX_H" ] || return 0
  [ "$rh" != never ] && [ "$rh" -le "$MAX_H" ] || bad=1
  if [ -n "$SHIP_TARGET" ]; then { [ "$sh" != never ] && [ "$sh" -le "$MAX_H" ]; } || bad=1; fi
  [ "$fails" -lt 2 ] || bad=1
  [ "$bad" = 0 ] || exit 1
}

# --- arguments ------------------------------------------------------------------------------------
cmd=${1:-}; [ -n "$cmd" ] || usage; shift
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1 ;;
    --remote) REMOTE=1 ;;
    --name) NAME=${2:?--name needs an archive name}; shift ;;
    --identity) IDENTITY=${2:?--identity needs a file}; shift ;;
    --max-h) MAX_H=${2:?}; [[ "$MAX_H" =~ ^[0-9]+$ ]] || usage; shift ;;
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
    cmd_run
    if [ -n "$SHIP_TARGET" ]; then cmd_ship; fi
    ;;
  verify) cmd_verify ;;
  age) cmd_age ;;
  -h|--help|help) usage ;;
  *) usage ;;
esac
