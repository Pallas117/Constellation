# shellcheck shell=bash
# Shared helpers for copying Gauss's stores consistently (GAU-301 L4 backup-all.sh, GAU-282 vps/migrate-data.sh).
# Sourced only: defines functions and runs nothing. The caller provides die() and REPO (for abs) and, for
# stage_stores, AUTH_BACKUP (scripts/ops/auth-backup.sh). Define sc_note() after sourcing to see progress.
#
#   sha256 <file>   f_size <file>   wipe <dir>   abs <path>   valid_recipient <age1...>   valid_target <user@host>
#   sqlite_counts <db> <label>      "<label> table <T> rows <N>" per table (names and numbers only)
#   stage_stores <work> <stage> <auth> <commerce> <mstore> <mbundles>
#       the sign-in db via auth-backup.sh (consistent, checked, sessions and one-time tokens removed) to
#       <stage>/auth/auth.db, commerce via sqlite3 .backup + integrity_check, the mesh store and bundles.
#       Bedrock is the caller's (migrate copies all of it, backup-all only what changed).

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
f_size() { wc -c <"$1" | tr -d ' '; }
# wipe <dir>: overwrite files first where shred exists (Linux), then remove. Only ever our own temp dirs.
wipe() {
  [ -n "${1:-}" ] && [ -d "$1" ] || return 0
  if command -v shred >/dev/null 2>&1; then find "$1" -type f -exec shred -u {} + 2>/dev/null || true; fi
  rm -rf -- "$1"
}
# valid_recipient <r>: an age PUBLIC recipient. X25519: age1 + 58 bech32 chars (62). Post-quantum hybrid
# (ML-KEM-768 + X25519, age-keygen's default from age 1.4): age1pq1 + 1952 bech32 chars (1959). The length
# is checked separately because macOS regex bounds stop at 255.
valid_recipient() {
  [[ "$1" =~ ^age1[02-9ac-hj-np-z]{58}$ ]] && return 0
  [ "${#1}" -eq 1959 ] && [[ "$1" =~ ^age1pq1[02-9ac-hj-np-z]+$ ]]
}
valid_target() { [[ "$1" =~ ^([a-z_][a-z0-9_.-]{0,31}@)?[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$ ]]; }
# abs <path>: an env value as the backend resolves it (path.resolve against its working dir, this checkout).
abs() { case $1 in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$REPO" "$1" ;; esac; }
sc_note() { :; }

sqlite_counts() {
  local db=$1 label=$2 t
  sqlite3 -readonly -batch -noheader "$db" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" |
    while IFS= read -r t; do
      printf '%s table %s rows %s\n' "$label" "$t" "$(sqlite3 -readonly -batch -noheader "$db" "SELECT count(*) FROM \"${t//\"/\"\"}\";")"
    done
}

stage_stores() {
  local work=$1 st=$2 auth=$3 commerce=$4 mstore=$5 mbundles=$6
  mkdir -p "$st/auth"
  sc_note "sign-in db (auth-backup.sh: consistent copy, checked, sessions removed)"
  GAUSS_AUTH_BACKUP_DIR="$work/auth-backup" bash "$AUTH_BACKUP" backup --db "$auth" --dir "$work/auth-backup" --keep 1 >"$work/auth-backup.log" 2>&1 \
    || { sed -n '$p' "$work/auth-backup.log" >&2; die "auth-backup.sh backup failed"; }
  local copy; copy=$(ls -1 "$work/auth-backup"/auth-*.db 2>/dev/null | sed -n 1p)
  [ -n "$copy" ] || die "auth-backup.sh made no copy"
  mv "$copy" "$st/auth/auth.db"
  if [ -s "$commerce" ]; then
    sc_note "commerce db (sqlite3 .backup)"
    mkdir -p "$st/commerce"
    sqlite3 -readonly "$commerce" ".backup '$st/commerce/commerce.db'" || die "sqlite3 .backup of $commerce failed"
    [ "$(sqlite3 -batch -noheader "$st/commerce/commerce.db" 'PRAGMA integrity_check;' | sed -n 1p)" = ok ] || die "commerce copy failed integrity_check"
  else sc_note "no commerce db at $commerce: skipped"; fi
  if [ -f "$mstore" ]; then mkdir -p "$st/mesh"; cp "$mstore" "$st/mesh/devices.json"; else sc_note "no mesh device store at $mstore: skipped"; fi
  if [ -d "$mbundles" ]; then mkdir -p "$st/mesh"; cp -R "$mbundles" "$st/mesh/bundles"; else sc_note "no mesh bundles at $mbundles: skipped"; fi
  return 0
}
