#!/usr/bin/env bash
# Move Gauss's data from Judith (the Mac) to the hub VPS, encrypted end to end (GAU-282, README §9).
# Nothing here runs from an agent or from CI. Judith's stores are only read, never changed or deleted.
#
#   sudo bash migrate-data.sh receive-key [--dry-run]
#       VPS, root. Creates /etc/gauss/migrate.key (age, root 0600) if absent and prints only its public
#       recipient (age1...). The private key never leaves the VPS.
#   bash scripts/ops/vps/migrate-data.sh send <age1-recipient> <user@host> [--dry-run]
#       Judith, normal user, from the live checkout, with the backend STOPPED (refuses while
#       http://127.0.0.1:3001/health answers). In a 0700 temp dir (removed on exit): the sign-in db via
#       auth-backup.sh (consistent, checked, sessions removed), commerce via sqlite3 .backup, the mesh
#       device store and bundles, the bedrock dir (no *.part), client files (no half-written uploads). One tar | age -r <recipient>: only that
#       ciphertext leaves the temp dir, by scp (StrictHostKeyChecking=yes) to <host>:/var/tmp/gauss-migrate/.
#       Prints the file name, its sha256 and a manifest (names, sizes, row counts per table; no contents).
#       Paths: AUTH_DB_PATH, COMMERCE_DB_PATH, GAUSS_BEDROCK_DIR, MESH_STORE_PATH, MESH_BUNDLE_PATH,
#       ORG_DATA_ROOT (default orgs/ beside commerce.db) from this process's environment (never from .env), else the backend's defaults in this checkout.
#   sudo bash migrate-data.sh restore <file.age> <sha256> [--drop-passkeys] [--dry-run]
#       VPS, root. Checks the sha256, decrypts into a 0700 scratch dir, verifies (auth-backup.sh verify,
#       integrity_check on each db, row counts, devices.json shape). Only then: stops gauss-hub, moves each
#       store it replaces aside as <name>.before-migrate-<UTC> (never deletes), moves the new ones in at the
#       hub.env paths (gauss:gauss, dirs 0700, files 0600), keeps this VPS's own Argo device "vps" if the
#       incoming store lacks it, starts the hub (and argo-relay if it was running), waits for /health.
#       Any failure before the swap leaves the hub untouched.
#       --drop-passkeys deletes every passkey row from the incoming sign-in db before the swap (GAU-305). Use it
#       when this hub's host name differs from the source's: a passkey is bound to its RP ID (Judith: localhost),
#       so it can't sign in here and its account's passkey step-up would refuse every change with 428.
#
# --dry-run prints what would happen and changes nothing (no root, no network, no store is read).
# Test seams (tests only): GAUSS_MIGRATE_ROOT=<dir> puts /etc/gauss, /var/lib/gauss and /var/tmp under it
# and skips the root check and chown; send --to-dir <dir> copies the ciphertext there instead of scp;
# GAUSS_MIGRATE_HEALTH_URL replaces http://127.0.0.1:3001/health.
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
AUTH_BACKUP="$HERE/../auth-backup.sh"
TROOT="${GAUSS_MIGRATE_ROOT:-}"
ETC="$TROOT/etc/gauss"
DATA="$TROOT/var/lib/gauss"
INBOX=/var/tmp/gauss-migrate # on the VPS, as seen by scp
KEY="$ETC/migrate.key"
HEALTH_URL="${GAUSS_MIGRATE_HEALTH_URL:-http://127.0.0.1:3001/health}"
SVC_USER=gauss
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DRY=0
DROP_PASSKEYS=0
TO_DIR=""
WORK=""

usage() { sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
say() { printf '==> %s\n' "$*" >&2; }
die() { printf 'migrate-data: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY" = 1 ]; then printf '   + %s\n' "$*" >&2; else "$@"; fi; }
need() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "needs $c (not found)"; done; }
need_root() { [ -n "$TROOT" ] || [ "$(id -u)" = 0 ] || die "run as root: sudo bash $0 $1"; }
# sha256, f_size, wipe, abs, valid_recipient, valid_target, sqlite_counts, stage_stores (shared with backup-all.sh)
# shellcheck source=../lib/store-copy.sh
. "$HERE/../lib/store-copy.sh"
sc_note() { say "$*"; }
cleanup() { wipe "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# manifest <dir>: every file (relative name, bytes) and the row counts of each db in it
manifest() {
  local d=$1 f
  (cd "$d" && find . -type f ! -name MANIFEST.txt | LC_ALL=C sort) | while IFS= read -r f; do
    printf 'file %s bytes %s\n' "${f#./}" "$(f_size "$d/$f")"
  done
  for f in auth/auth.db commerce/commerce.db; do if [ -f "$d/$f" ]; then sqlite_counts "$d/$f" "$f"; fi; done
  return 0
}

# --- receive-key --------------------------------------------------------------------------------
receive_key() {
  if [ "$DRY" = 1 ]; then
    say "DRY RUN: nothing below is executed."
    say "would create $KEY with age-keygen (root, 0600) if absent, then print only its public recipient (age1...)"
    run age-keygen -o "$KEY"
    run age-keygen -y "$KEY"
    return 0
  fi
  need_root receive-key
  need age-keygen
  install -d -m 0700 "$ETC" 2>/dev/null || mkdir -p "$ETC"
  if [ ! -f "$KEY" ]; then
    age-keygen -o "$KEY" 2>/dev/null
    say "created $KEY (private, stays on this VPS)"
  else
    say "$KEY already exists; reusing it"
  fi
  chmod 0600 "$KEY"
  [ -n "$TROOT" ] || chown root:root "$KEY"
  local r; r=$(age-keygen -y "$KEY")
  valid_recipient "$r" || die "age-keygen -y did not give an age1 recipient"
  printf '%s\n' "$r"
}

# --- send (Judith) ------------------------------------------------------------------------------
send() {
  local recipient=$1 target=$2
  valid_recipient "$recipient" || die "not an age public recipient (X25519 age1... or post-quantum age1pq1...)"
  if [ -z "$TO_DIR" ]; then valid_target "$target" || die "ssh target must be user@host or host (letters, digits, . - _): $target"; fi
  local auth commerce mstore mbundles bedrock orgs
  auth=$(abs "${AUTH_DB_PATH:-$REPO/.auth.db}")
  commerce=$(abs "${COMMERCE_DB_PATH:-data/commerce/commerce.db}")
  mstore=$(abs "${MESH_STORE_PATH:-data/mesh/devices.json}")
  mbundles=$(abs "${MESH_BUNDLE_PATH:-data/mesh/bundles}")
  bedrock=$(abs "${GAUSS_BEDROCK_DIR:-$REPO/data/bedrock}")
  orgs=$(abs "${ORG_DATA_ROOT:-$(dirname "$commerce")/orgs}")
  local name="gauss-migrate-$STAMP.tar.age"
  local dest; if [ -n "$TO_DIR" ]; then dest="$TO_DIR/"; else dest="$target:$INBOX/"; fi
  if [ "$DRY" = 1 ]; then
    say "DRY RUN: nothing below is executed; no store is read."
    say "would refuse if $HEALTH_URL answers (stop the backend first: scripts/ops/gauss-services.sh stop)"
    say "sources: auth $auth; commerce $commerce; mesh $mstore + $mbundles; bedrock $bedrock (no *.part); client files $orgs"
    say "in a 0700 temp dir, removed on exit:"
    run bash "$AUTH_BACKUP" backup --db "$auth" --dir "<tmp>/auth-backup" --keep 1
    run sqlite3 -readonly "$commerce" ".backup '<tmp>/stage/commerce/commerce.db'"
    run cp "$mstore" "<tmp>/stage/mesh/devices.json"
    run cp -R "$mbundles" "<tmp>/stage/mesh/bundles"
    run tar -C "$bedrock" --exclude '*.part' -cf - . "| tar -C <tmp>/stage/bedrock -xf -"
    run cp -R "$orgs" "<tmp>/stage/orgs" "(then drop each <org>/tmp)"
    run tar -C "<tmp>/stage" -cf - . "| age -r $recipient -o <tmp>/out/$name"
    if [ -n "$TO_DIR" ]; then run cp "<tmp>/out/$name" "$dest"
    else
      run ssh -o StrictHostKeyChecking=yes "$target" "umask 077; mkdir -p $INBOX"
      run scp -o StrictHostKeyChecking=yes "<tmp>/out/$name" "$dest"
    fi
    say "would print $name, its sha256 and the manifest (file names, sizes, rows per table)"
    return 0
  fi
  need curl
  local code; code=$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || true)
  [ -z "$code" ] || [ "$code" = 000 ] || die "the backend still answers $HEALTH_URL ($code): stop it first (scripts/ops/gauss-services.sh stop)"
  need sqlite3 age tar
  [ -n "$TO_DIR" ] || need ssh scp
  [ -s "$auth" ] || die "no sign-in database at $auth (set AUTH_DB_PATH in this shell if the backend uses another)"
  if [ -n "$TO_DIR" ]; then [ -d "$TO_DIR" ] || die "--to-dir $TO_DIR is not a directory"; fi

  WORK=$(mktemp -d "${TMPDIR:-/tmp}/gauss-migrate.XXXXXX"); chmod 700 "$WORK"
  local st="$WORK/stage"; mkdir -p "$st/auth" "$WORK/out"
  stage_stores "$WORK" "$st" "$auth" "$commerce" "$mstore" "$mbundles"
  if [ -d "$bedrock" ]; then
    say "bedrock dir (without *.part)"
    mkdir -p "$st/bedrock"
    tar -C "$bedrock" --exclude '*.part' -cf - . | tar -C "$st/bedrock" -xf -
  else say "no bedrock dir at $bedrock: skipped"; fi
  if [ -d "$orgs" ]; then
    say "client files (without half-written uploads)"
    cp -R "$orgs" "$st/orgs"
    rm -rf -- "$st/orgs"/*/tmp
  else say "no client files at $orgs: skipped"; fi
  # Only plain files and dirs travel (a symlink could point anywhere on the VPS).
  [ -z "$(find "$st" -type l | sed -n 1p)" ] || die "a store holds a symlink; refusing (remove it or copy by hand)"
  manifest "$st" >"$st/MANIFEST.txt"
  echo "gauss-migrate v1 $STAMP" >"$st/FORMAT"

  local out="$WORK/out/$name"
  tar -C "$st" -cf - . | age -r "$recipient" -o "$out"
  local sum; sum=$(sha256 "$out")
  if [ -n "$TO_DIR" ]; then cp "$out" "$dest"
  else
    ssh -o StrictHostKeyChecking=yes "$target" "umask 077; mkdir -p $INBOX"
    scp -q -o StrictHostKeyChecking=yes "$out" "$dest"
  fi
  echo "manifest:"
  sed 's/^/  /' "$st/MANIFEST.txt"
  echo "file:   $name ($(f_size "$out") bytes, encrypted to $recipient)"
  echo "sha256: $sum"
  echo "copied to $dest$name. On the VPS: sudo bash /opt/gauss/src/scripts/ops/vps/migrate-data.sh restore $INBOX/$name $sum"
}

# --- restore (VPS) ------------------------------------------------------------------------------
# hub_path <KEY> <default>: the value in hub.env (never sourced, only this key is read), else the default.
hub_path() {
  local v=""
  [ -r "$ETC/hub.env" ] && v=$(sed -n "s/^$1=//p" "$ETC/hub.env" | tail -n1 | tr -d '"'"'")
  v=${v:-$2}
  [[ "$v" =~ ^/[A-Za-z0-9._/-]+$ && "$v" != *..* ]] || die "$1 in hub.env is not a plain absolute path"
  case $v in "$DATA"/*) ;; *) die "$1 ($v) is not under $DATA" ;; esac
  printf '%s' "$v"
}

# merge_vps <incoming devices.json> <current devices.json>: if incoming lacks device "vps" and current has it,
# append exactly that one entry. Prints "kept" when it did, "" otherwise.
merge_vps() {
  node -e '
    const fs = require("fs");
    const [inc, cur] = process.argv.slice(1);
    const a = JSON.parse(fs.readFileSync(inc, "utf8"));
    let b = [];
    try { b = JSON.parse(fs.readFileSync(cur, "utf8")); } catch { b = []; }
    if (!Array.isArray(a)) throw new Error("incoming devices.json is not an array");
    if (a.some((d) => d && d.name === "vps")) process.exit(0);
    const v = Array.isArray(b) ? b.find((d) => d && typeof d === "object" && d.name === "vps") : undefined;
    if (!v) process.exit(0);
    a.push(v);
    fs.writeFileSync(inc + ".tmp", JSON.stringify(a, null, 2), { mode: 0o600 });
    fs.renameSync(inc + ".tmp", inc);
    process.stdout.write("kept");
  ' "$1" "$2"
}

restore() {
  local file=$1 want=$2
  [[ "$want" =~ ^[0-9a-fA-F]{64}$ ]] || die "sha256 must be 64 hex characters"
  want=$(printf '%s' "$want" | tr 'A-F' 'a-f')
  case $file in *.age) ;; *) die "expected an .age file: $file" ;; esac
  local auth commerce mstore mbundles bedrock orgs
  auth=$(hub_path AUTH_DB_PATH "$DATA/auth/auth.db")
  commerce=$(hub_path COMMERCE_DB_PATH "$DATA/commerce/commerce.db")
  mstore=$(hub_path MESH_STORE_PATH "$DATA/mesh/devices.json")
  mbundles=$(hub_path MESH_BUNDLE_PATH "$DATA/mesh/bundles")
  bedrock=$(hub_path GAUSS_BEDROCK_DIR "$DATA/bedrock")
  orgs=$(hub_path ORG_DATA_ROOT "$(dirname "$commerce")/orgs")
  if [ "$DRY" = 1 ]; then
    say "DRY RUN: nothing below is executed."
    say "would check sha256 of $file = $want, then decrypt with $KEY into a 0700 scratch dir under $DATA"
    run age -d -i "$KEY" -o "<scratch>/bundle.tar" "$file"
    run bash "$AUTH_BACKUP" verify "<scratch>/in/auth/auth.db"
    [ "$DROP_PASSKEYS" = 0 ] || say "would delete every passkey row from the incoming sign-in db (--drop-passkeys)"
    say "would run PRAGMA integrity_check and count rows on each db, check devices.json is a list"
    run systemctl stop gauss-hub
    say "would move each replaced store aside as <name>.before-migrate-$STAMP (never deleted) and the new ones in:"
    say "  auth $auth; commerce $commerce; mesh $mstore + $mbundles; bedrock $bedrock; client files $orgs"
    say "would keep device \"vps\" from the current mesh store if the incoming one lacks it"
    run chown -R "$SVC_USER:$SVC_USER" "$DATA"
    run systemctl start gauss-hub
    say "would wait for $HEALTH_URL, start argo-relay again if it was running, and wipe the scratch dir"
    return 0
  fi
  need_root restore
  need age sqlite3 node tar curl systemctl
  [ -f "$file" ] || die "no such file: $file"
  [ -f "$KEY" ] || die "no $KEY: run receive-key first (and send to its recipient)"
  local got; got=$(sha256 "$file")
  [ "$got" = "$want" ] || die "sha256 mismatch: got $got, expected $want. Not restoring."
  say "sha256 ok"

  # Scratch on the same filesystem as the stores, so the swap is a rename and no plaintext is copied around.
  mkdir -p "$DATA"
  WORK=$(mktemp -d "$DATA/.migrate.XXXXXX"); chmod 700 "$WORK"
  age -d -i "$KEY" -o "$WORK/bundle.tar" "$file" || die "decrypt failed (wrong key, or not for this VPS)"
  # Only our own layout: no absolute names, no .., no links.
  local names; names=$(tar -tf "$WORK/bundle.tar")
  if printf '%s\n' "$names" | grep -Ec '^/|(^|/)\.\.(/|$)' >/dev/null; then die "archive has an absolute or .. path; refusing"; fi
  if printf '%s\n' "$names" | sed 's#^\./##' | grep -v '^$' | grep -Evc '^(FORMAT|MANIFEST\.txt|auth|commerce|mesh|bedrock|orgs)(/|$)' >/dev/null; then
    die "archive has unexpected entries; refusing"
  fi
  mkdir -p "$WORK/in"
  tar -C "$WORK/in" -xf "$WORK/bundle.tar"
  wipe_file "$WORK/bundle.tar"
  local in="$WORK/in"
  [ -z "$(find "$in" -type l -o ! -type f ! -type d | sed -n 1p)" ] || die "archive has links or special files; refusing"
  grep -q '^gauss-migrate v1 ' "$in/FORMAT" 2>/dev/null || die "not a gauss-migrate v1 archive"
  [ -f "$in/auth/auth.db" ] || die "archive has no auth/auth.db"

  say "verify"
  bash "$AUTH_BACKUP" verify "$in/auth/auth.db" >&2 || die "auth-backup.sh verify failed"
  local db
  for db in "$in/auth/auth.db" "$in/commerce/commerce.db"; do
    [ -f "$db" ] || continue
    [ "$(sqlite3 -batch -noheader "$db" 'PRAGMA integrity_check;' 2>&1 | sed -n 1p)" = ok ] || die "integrity_check failed: ${db#"$in"/}"
  done
  if [ -f "$in/mesh/devices.json" ]; then
    node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!Array.isArray(a)||!a.every(d=>d&&typeof d==="object"&&typeof d.name==="string")) process.exit(1)' \
      "$in/mesh/devices.json" || die "mesh devices.json is not a list of devices"
  fi
  manifest "$in" | sed 's/^/  /' >&2
  # Passkeys are bound to the source's RP ID (host name). Counts only are printed, never rows.
  local pk=0 adb="$in/auth/auth.db" after_note="Everyone signs in again."
  if [ "$(sqlite3 -batch -noheader "$adb" "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='passkey';")" = 1 ]; then
    pk=$(sqlite3 -batch -noheader "$adb" 'SELECT count(*) FROM passkey;')
  fi
  if [ "$DROP_PASSKEYS" = 1 ]; then
    if [ "$pk" != 0 ]; then
      sqlite3 -batch "$adb" 'PRAGMA secure_delete=ON; DELETE FROM passkey; VACUUM;' >/dev/null || die "could not drop the passkeys"
      [ "$(sqlite3 -batch -noheader "$adb" 'SELECT count(*) FROM passkey;')" = 0 ] || die "passkeys still present after --drop-passkeys"
    fi
    say "dropped $pk passkey(s) from the incoming sign-in db (--drop-passkeys)"
    after_note="Everyone signs in again with a password or SSO and registers a new passkey on this host."
  elif [ "$pk" != 0 ]; then
    say "NOTE: $pk passkey(s) came across. They work only if this hub's host name equals the source's (WebAuthn RP ID)."
    say "      If it differs (Judith used localhost), restore again with --drop-passkeys, or per account: npm run auth:reset-passkeys -- <email>"
    after_note="Everyone signs in again; passkeys from another host name need --drop-passkeys or npm run auth:reset-passkeys."
  fi
  local kept=""
  if [ -f "$in/mesh/devices.json" ] && [ -f "$mstore" ]; then kept=$(merge_vps "$in/mesh/devices.json" "$mstore") || die "could not merge device vps"; fi
  local relay=0
  if systemctl is-active --quiet argo-relay 2>/dev/null; then relay=1; fi

  # --- swap: from here the hub is stopped; nothing is deleted, only moved aside ---
  say "stopping gauss-hub"
  systemctl stop gauss-hub
  trap 'echo "migrate-data: interrupted during the swap. Moved-aside stores end in .before-migrate-'"$STAMP"'; gauss-hub is stopped." >&2' ERR
  local pair src dst aside ext
  for pair in "auth/auth.db|$auth" "commerce/commerce.db|$commerce" "mesh/devices.json|$mstore" "mesh/bundles|$mbundles" "bedrock|$bedrock" "orgs|$orgs"; do
    src="$in/${pair%%|*}"; dst=${pair#*|}
    [ -e "$src" ] || { say "${pair%%|*}: not in the archive, left as it is"; continue; }
    if [ -e "$dst" ]; then
      aside="$dst.before-migrate-$STAMP"
      mv "$dst" "$aside"
      for ext in -wal -shm; do if [ -e "$dst$ext" ]; then mv "$dst$ext" "$aside$ext"; fi; done
      say "kept the old ${pair%%|*} as $aside"
    fi
    mkdir -p "$(dirname "$dst")"
    mv "$src" "$dst"
  done
  [ "$kept" != kept ] || say "the incoming mesh store had no device \"vps\": kept this VPS's own entry"
  local d
  for d in "$(dirname "$auth")" "$(dirname "$commerce")" "$(dirname "$mstore")" "$mbundles" "$bedrock" "$orgs"; do
    [ -e "$d" ] || continue
    [ -n "$TROOT" ] || chown -R "$SVC_USER:$SVC_USER" "$d"
    find "$d" -type d -exec chmod 0700 {} + ; find "$d" -type f -exec chmod 0600 {} +
  done
  trap - ERR

  say "starting gauss-hub"
  systemctl start gauss-hub
  local i ok=0
  for i in $(seq 1 30); do curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1 && { ok=1; break; }; [ "$i" = 30 ] || sleep 2; done
  [ "$ok" = 1 ] || die "hub did not answer $HEALTH_URL: journalctl -u gauss-hub -n 50 (old stores: *.before-migrate-$STAMP)"
  [ "$relay" = 0 ] || systemctl start argo-relay
  say "restored; /health ok. Old stores kept as *.before-migrate-$STAMP. $after_note"
}

wipe_file() { if command -v shred >/dev/null 2>&1; then shred -u "$1" 2>/dev/null || rm -f "$1"; else rm -f "$1"; fi; }

# --- arguments ----------------------------------------------------------------------------------
cmd=${1:-}; [ -n "$cmd" ] || { usage >&2; exit 2; }; shift
args=()
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1 ;;
    --drop-passkeys) DROP_PASSKEYS=1 ;;
    --to-dir) [ $# -ge 2 ] || die "--to-dir needs a directory"; TO_DIR=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option: $1 (try --help)" ;;
    *) args+=("$1") ;;
  esac
  shift
done
case $cmd in
  receive-key) [ ${#args[@]} = 0 ] || die "receive-key takes no arguments"; receive_key ;;
  send)
    [ "$DROP_PASSKEYS" = 0 ] || die "--drop-passkeys is a restore option: send never changes the source data"
    if [ -n "$TO_DIR" ]; then [ ${#args[@]} = 1 ] || die "usage: send <age1-recipient> (--to-dir DIR | <user@host>)"; args+=("")
    else [ ${#args[@]} = 2 ] || die "usage: send <age1-recipient> <user@host>"; fi
    send "${args[0]}" "${args[1]}" ;;
  restore) [ ${#args[@]} = 2 ] || die "usage: restore <file.age> <sha256>"; restore "${args[0]}" "${args[1]}" ;;
  -h|--help|help) usage ;;
  *) usage >&2; exit 2 ;;
esac
