#!/bin/bash
# Tests for scripts/ops/backup-all.sh and scripts/ops/backup-receive.sh (GAU-301 L4) on throwaway stores:
# no real data, no network, nothing installed. ssh is a stub that runs the receiver locally the way a
# forced-command authorized_keys entry would. With age installed the round trip uses real age keys;
# without it a stand-in (NOT encryption: a byte rotation behind age's header) takes its place and the
# run says so, so the crypto itself is then UNVERIFIED here.
#   bash scripts/ops/backup-all.test.sh       (part of npm run test:ops)
#   GAUSS_OPS_JUNIT=<file> also writes a JUnit report, one case per expect, named as the expect.
# shellcheck disable=SC2319,SC2010 # "[ condition ]; expect <name> $?" reads the condition's result at once, and the
# archives these tests list are ones they made, with plain names.
set -uo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
S="$D/backup-all.sh"; R="$D/backup-receive.sh"
JUNIT="${GAUSS_OPS_JUNIT:-}"; [ -z "$JUNIT" ] || . "$D/junit.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0; failed=0
expect() { # expect <name> <condition-exit-code>
  if [ "$2" = 0 ]; then pass=$((pass + 1)); echo "  ✓ $1"; else failed=$((failed + 1)); echo "  ✗ $1"; [ ! -s "$T/out" ] || sed 's/^/      /' "$T/out" | tail -n 15; fi
  [ -z "$JUNIT" ] || junit_case "$1" "$2"
}
if stat -c %a / >/dev/null 2>&1; then f_mode() { stat -c %a "$1"; }; else f_mode() { stat -f %Lp "$1"; }; fi
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
CANARY="CANARY-PLAINTEXT-7731"

mkdir -p "$T/bin" "$T/home" "$T/tmp" "$T/conf" "$T/remote" "$T/keys"
# --- age: real if installed, else a stand-in ---
if command -v age >/dev/null 2>&1 && command -v age-keygen >/dev/null 2>&1; then
  REAL_AGE=1
  age-keygen -o "$T/keys/id.txt" 2>/dev/null
  RECIP=$(age-keygen -y "$T/keys/id.txt")
  echo "  (round trip with real age $(age --version 2>/dev/null))"
else
  REAL_AGE=0
  RECIP=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq
  printf 'AGE-SECRET-KEY-1STANDINSTANDINSTANDIN\n' >"$T/keys/id.txt"
  cat >"$T/bin/age" <<'EOF'
#!/bin/bash
# Stand-in for age in tests only: NOT encryption. age's header line, then every byte rotated by 128.
out=""; dec=0; id=""; in=""; rs=0
while [ $# -gt 0 ]; do case $1 in -r) rs=$((rs + 1)); shift 2 ;; -o) out=$2; shift 2 ;; -d) dec=1; shift ;; -i) id=$2; shift 2 ;; *) in=$1; shift ;; esac; done
src() { if [ -n "$in" ]; then cat "$in"; else cat; fi; }
dst() { if [ -n "$out" ]; then cat >"$out"; else cat; fi; }
if [ "$dec" = 1 ]; then
  grep -q '^AGE-SECRET-KEY-1' "$id" 2>/dev/null || { echo "age: no identity matched" >&2; exit 1; }
  src | tail -c +48 | LC_ALL=C tr '\000-\377' '\200-\377\000-\177' | dst
else
  [ "$rs" -ge 1 ] || { echo "age: no recipients" >&2; exit 1; }
  { printf 'age-encryption.org/v1\n-> X25519 stand-in\n--- 0\n'; src | LC_ALL=C tr '\000-\377' '\200-\377\000-\177'; } | dst
fi
EOF
  chmod +x "$T/bin/age"
  echo "  (age not installed: round trip uses a stand-in, real encryption UNVERIFIED here)"
fi
# ssh stub: logs its options, then runs the receiver as the forced command (the last argument becomes
# SSH_ORIGINAL_COMMAND, exactly what sshd hands a command= key). SSHFAIL=1 fails like an unreachable host.
# The watch key (judith's check on another host's folder) runs the receiver's --watch mode over $T/hosts.
cat >"$T/bin/ssh" <<EOF
#!/bin/bash
echo "ssh \$*" >>"$T/ssh.log"
[ -z "\${SSHFAIL:-}" ] || { echo "ssh: connect to host talos port 22: Connection refused" >&2; exit 255; }
for last; do :; done
case "\$*" in *"$T/conf/watch_key"*) SSH_ORIGINAL_COMMAND="\$last" exec bash "$R" --watch "$T/hosts" ;; esac
SSH_ORIGINAL_COMMAND="\$last" exec bash "$R" "$T/remote" "\${RKEEP:-14}"
EOF
# argo stub: records what notify-failed would send
printf '#!/bin/bash\necho "argo $*" >>"%s/argo.log"\n' "$T" >"$T/bin/argo"; chmod +x "$T/bin/argo"
chmod +x "$T/bin/ssh"

# --- throwaway stores, each holding the canary ---
L="$T/live"; mkdir -p "$L/data/commerce" "$L/data/mesh/bundles" "$L/data/bedrock/archive"
sqlite3 "$L/.auth.db" "
  CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT, role TEXT);
  CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT, token TEXT);
  CREATE TABLE account (id TEXT PRIMARY KEY, userId TEXT, password TEXT);
  INSERT INTO user VALUES ('u1','$CANARY@example.test','admin'),('u2','o@example.test','operator');
  INSERT INTO account VALUES ('a1','u1','hash-a1'),('a2','u2','hash-a2');
  INSERT INTO session VALUES ('s1','u1','tok-live-session-9999');"
sqlite3 "$L/data/commerce/commerce.db" "CREATE TABLE org (id TEXT, name TEXT); INSERT INTO org VALUES ('o1','$CANARY org'),('o2','b'),('o3','c');"
echo "[{\"name\":\"judith\",\"note\":\"$CANARY\"}]" >"$L/data/mesh/devices.json"
echo "bundle $CANARY" >"$L/data/mesh/bundles/b1"
echo "{\"t\":1,\"x\":\"$CANARY\"}" >"$L/data/bedrock/telemetry.jsonl"
echo "old archive $CANARY" >"$L/data/bedrock/archive/a.gz"
echo "half-written" >"$L/data/bedrock/archive/b.gz.part"
echo 1 >"$L/data/bedrock/zz-small"; echo "a much longer line so its size sorts first $CANARY" >"$L/data/bedrock/0-big.jsonl"

conf() { # conf <extra lines...>: a config with the public recipient, a ship target and a known_hosts file
  : >"$T/conf/known_hosts"
  { echo "# test config"; echo "recipient=$RECIP"; echo "ship_target=backup@talos.example"; echo "known_hosts=$T/conf/known_hosts"; printf '%s\n' "$@"; } >"$T/conf/backup.conf"
}
B="$T/backups"
run() { # run <args>: backup-all.sh against the throwaway stores; output in $T/out
  env -i PATH="$T/bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$T/home" TMPDIR="$T/tmp" \
    GAUSS_BACKUP_CONF="$T/conf/backup.conf" GAUSS_BACKUP_DIR="$B" GAUSS_BACKUP_STAMP="${STAMP:-}" SSHFAIL="${SSHFAIL:-}" RKEEP="${RKEEP:-14}" \
    GAUSS_BACKUP_WATCH_EVERY="${WATCH_EVERY:-}" AUTH_DB_PATH="${AUTHDB:-$L/.auth.db}" COMMERCE_DB_PATH="$L/data/commerce/commerce.db" MESH_STORE_PATH="$L/data/mesh/devices.json" \
    MESH_BUNDLE_PATH="$L/data/mesh/bundles" GAUSS_BEDROCK_DIR="$L/data/bedrock" \
    bash "$S" "$@" >"$T/out" 2>&1
}
# flip <file> <offset>: change one byte for certain. A fixed letter can equal the byte already there (about
# 1 run in 64 in age's base64 header, 1 in 256 in ciphertext), which leaves the "corrupted" archive intact.
flip() {
  local b; b=$(dd if="$1" bs=1 skip="$2" count=1 2>/dev/null | od -An -tu1 | tr -d ' ')
  printf "\\$(printf '%03o' $((b ^ 1)))" | dd of="$1" bs=1 seek="$2" conv=notrunc 2>/dev/null
}
archives() { ls -1 "$B" 2>/dev/null | grep -E '^gauss-[0-9]{8}T[0-9]{6}Z-(full|incr)\.tar\.age$'; }

# --- config refusals ---
conf "recipient=AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"
run run; rc=$?
[ "$rc" = 1 ] && grep -q 'private key' "$T/out" && [ -z "$(archives)" ]; expect "backup: refuses to run when an age private key is in its config" $?
conf; cp "$T/keys/id.txt" "$T/conf/identity.txt"; [ "$REAL_AGE" = 1 ] || printf 'AGE-SECRET-KEY-1STANDIN\n' >"$T/conf/identity.txt"
run run; rc=$?; rm -f "$T/conf/identity.txt"
[ "$rc" = 1 ] && grep -q 'private key' "$T/out" && [ -z "$(archives)" ]; expect "backup: refuses when an age private key sits beside its config" $?
{ echo "recipient=age1short"; echo "ship_target=backup@talos.example"; } >"$T/conf/backup.conf"
run run; [ $? = 1 ] && grep -q 'recipient' "$T/out" && [ -z "$(archives)" ]; expect "backup: refuses a config without a valid public age recipient" $?
# age >= 1.4's age-keygen makes post-quantum hybrid keys (age1pq1..., 1959 chars) by default: accept them,
# keep refusing malformed ones. The fixed PQ value is synthetic (right length and alphabet, not a real key).
PQ="age1pq1$(printf 'q%.0s' $(seq 1 1952))"
vr() { env -i PATH=/usr/bin:/bin bash -c '. "$1" >/dev/null 2>&1; valid_recipient "$2"' _ "$D/lib/store-copy.sh" "$1"; }
vr "$PQ" && vr "$RECIP" && vr age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq; expect "recipient: accepts X25519 and post-quantum (age1pq1) public recipients" $?
! vr "${PQ}q" && ! vr "age1pq1qqqq" && ! vr "AGE-PLUGIN-X" && ! vr "$(printf '%s' "$PQ" | sed 's/q$/b/')"; expect "recipient: refuses post-quantum values of the wrong length or alphabet" $?
if [ "$REAL_AGE" = 1 ] && age-keygen -pq=false -o "$T/keys/x.txt" 2>/dev/null; then
  vr "$(age-keygen -y "$T/keys/x.txt")"; expect "recipient: accepts a real classic X25519 recipient from age-keygen -pq=false" $?
fi
conf "ship_target=backup@talos;rm -rf /"
run run; [ $? = 1 ] && [ -z "$(archives)" ]; expect "backup: refuses an ssh target with shell characters" $?
conf "colour=blue"
run run; [ $? = 1 ] && grep -q 'unknown' "$T/out"; expect "backup: refuses an unknown config key" $?

# --- dry run ---
conf
run run --dry-run; rc=$?
[ "$rc" = 0 ] && [ ! -e "$B" ] && [ -z "$(ls -A "$T/tmp")" ] && grep -q 'age -r' "$T/out"; expect "backup: --dry-run reads no store and writes nothing" $?
run ship --dry-run; [ $? = 0 ] && grep -q 'StrictHostKeyChecking=yes' "$T/out" && [ ! -s "$T/ssh.log" ]; expect "ship: --dry-run contacts nothing" $?

# --- run: one encrypted archive and a counts-only manifest ---
STAMP=20261210T010000Z run run; rc=$?
a1=$(archives | sed -n 1p); m1="$B/${a1%.tar.age}.manifest"
[ "$rc" = 0 ] && [ "$a1" = gauss-20261210T010000Z-full.tar.age ] && [ -f "$m1" ]; expect "backup: run makes one full encrypted archive and its manifest" $?
[ "$(f_mode "$B")" = 700 ] && [ "$(f_mode "$B/$a1")" = 600 ] && [ "$(f_mode "$m1")" = 600 ]; expect "backup: the backup dir is 0700 and its files 0600" $?
[ "$(head -c 21 "$B/$a1")" = age-encryption.org/v1 ] && grep -q "^archive $a1 bytes [0-9]* sha256 $(sha "$B/$a1")\$" "$m1"; expect "backup: the archive is age ciphertext and its sha256 is in the manifest" $?
ok=0; for f in auth/auth.db commerce/commerce.db mesh/devices.json mesh/bundles/b1 bedrock/telemetry.jsonl bedrock/archive/a.gz; do grep -qE "^file [0-9]+ [0-9a-f]{64} $f\$" "$m1" || ok=1; done
[ "$ok" = 0 ] && ! grep -q 'b.gz.part' "$m1" && grep -q '^rows commerce/commerce.db table org rows 3$' "$m1" && grep -q '^rows auth/auth.db table session rows 0$' "$m1"
expect "backup: the manifest lists names, sizes, sha256 and row counts, skips *.part, and the sign-in copy has no sessions" $?
! grep -rqa "$CANARY" "$B" && ! grep -qa "tok-live-session" "$m1" && [ -z "$(ls -A "$T/tmp")" ]
expect "backup: no plaintext outside the temp dir, which is removed" $?
run age; grep -qE '^configured=yes run_h=0 ship_h=never ship_failures=0' "$T/out"; expect "age: reports hours since the last run and that nothing has shipped" $?

# --- incremental bedrock ---
echo "{\"t\":2}" >>"$L/data/bedrock/telemetry.jsonl"; touch -t 202612100200 "$L/data/bedrock/telemetry.jsonl"
STAMP=20261210T020000Z run run; rc=$?
m2="$B/gauss-20261210T020000Z-incr.manifest"
[ "$rc" = 0 ] && [ -f "$m2" ] && grep -q '^file [0-9]* [0-9a-f]* bedrock/telemetry.jsonl$' "$m2" && ! grep -q '^file .* bedrock/archive/a.gz$' "$m2" \
  && ! grep -q '^file .* bedrock/zz-small$' "$m2" && ! grep -q '^file .* bedrock/0-big.jsonl$' "$m2" \
  && grep -q '^file .* auth/auth.db$' "$m2" && grep -q '^state .* bedrock/archive/a.gz$' "$m2"
expect "backup: bedrock is incremental: the next run carries only changed files, the databases every time" $?

# --- verify ---
run verify; [ $? = 0 ] && grep -q 'sha256 ok' "$T/out"; expect "verify: the newest archive matches its manifest" $?
run verify --identity "$T/keys/id.txt" --name "$a1"; rc=$?
[ "$rc" = 0 ] && grep -q 'restore drill ok' "$T/out" && grep -q 'auth-backup: restore test ok' "$T/out" && [ -z "$(ls -A "$T/tmp")" ]
expect "verify: the restore drill decrypts, checks every file, integrity and counts, then cleans up" $?
cp "$B/$a1" "$T/a1.bak"; flip "$B/$a1" 40
run verify --name "$a1"; [ $? = 1 ] && grep -q 'sha256 mismatch' "$T/out"; expect "verify: an archive that does not match its manifest fails" $?
cp "$T/a1.bak" "$B/$a1"
run verify --identity "$T/missing-id.txt"; [ $? != 0 ]; expect "verify: a missing identity file is refused" $?

# --- ship ---
: >"$T/ssh.log"
run ship; rc=$?
[ "$rc" = 0 ] && [ "$(ls -1 "$T/remote" | grep -c '\.tar\.age$')" = 2 ] && [ -z "$(ls -1 "$T/remote" | grep -v '\.tar\.age$')" ] \
  && cmp -s "$B/$a1" "$T/remote/$a1" && grep -q 'StrictHostKeyChecking=yes' "$T/ssh.log" && grep -q "UserKnownHostsFile=$T/conf/known_hosts" "$T/ssh.log" \
  && grep -q "put $a1" "$T/ssh.log" && ! grep -q 'StrictHostKeyChecking=no' "$T/ssh.log"
expect "ship: copies only ciphertext over ssh with StrictHostKeyChecking=yes to the forced-command receiver" $?
: >"$T/ssh.log"; run ship; [ $? = 0 ] && ! grep -q ' put ' "$T/ssh.log"; expect "ship: each archive is sent once" $?
run verify --remote; [ $? = 0 ] && grep -q 'remote sha256 ok' "$T/out"; expect "verify: the off-host copy's sha256 matches the manifest" $?
run age --max-h 30; [ $? = 0 ] && grep -qE 'ship_h=0 ship_failures=0' "$T/out"; expect "age: a fresh run and ship pass the 30 h limit" $?
echo "$(( $(date +%s) - 31 * 3600 ))" >"$B/.state/last-run"
run age --max-h 30; [ $? = 1 ] && grep -q 'run_h=31' "$T/out"; expect "age: a run older than the limit fails" $?
echo "$(date +%s)" >"$B/.state/last-run"
echo "{\"t\":3}" >>"$L/data/bedrock/telemetry.jsonl"; touch -t 202612100300 "$L/data/bedrock/telemetry.jsonl"
STAMP=20261210T030000Z run run
SSHFAIL=1 run ship; r1=$?; SSHFAIL=1 run ship; r2=$?
run age --max-h 30; r3=$?
[ "$r1" = 1 ] && [ "$r2" = 1 ] && [ "$r3" = 1 ] && grep -q 'ship_failures=2' "$T/out"; expect "ship: failures are counted, and two in a row fail the age check" $?
run ship; [ $? = 0 ] && run age --max-h 30 && grep -q 'ship_failures=0' "$T/out"; expect "ship: a later success clears the failure count" $?

# --- retention: newest N kept, plus the chain back to the full archive they build on ---
conf "keep=2" "full_every=3"
for h in 04 05 06; do echo "{\"t\":$h}" >>"$L/data/bedrock/telemetry.jsonl"; touch -t "202612100${h#0}00" "$L/data/bedrock/telemetry.jsonl"; STAMP=20261210T${h}0000Z run run; done
[ -f "$B/gauss-20261210T040000Z-full.manifest" ] && [ -f "$B/gauss-20261210T050000Z-incr.manifest" ]; expect "backup: a full archive again after full_every runs" $?
got=$(archives | tr '\n' ' ')
[ "$got" = "gauss-20261210T040000Z-full.tar.age gauss-20261210T050000Z-incr.tar.age gauss-20261210T060000Z-incr.tar.age " ] \
  && [ ! -e "$B/gauss-20261210T020000Z-incr.manifest" ] && [ ! -e "$B/gauss-20261210T010000Z-full.manifest" ]
expect "backup: keeps the newest N archives and the chain back to the full archive they build on" $?

# --- eviction on the target is noticed (B1; FM-32) ---
run ship; rc=$?; run age; [ "$rc" = 0 ] && grep -q ' evicted=0' "$T/out"; expect "ship: checks that every archive it shipped is still on the target" $?
rm -f "$T/remote/gauss-20261210T050000Z-incr.tar.age"
run ship; r1=$?; g=1; grep -q 'gone from backup@talos.example: gauss-20261210T050000Z-incr.tar.age' "$T/out" && g=0
run age --max-h 30; r2=$?
[ "$r1" = 1 ] && [ "$g" = 0 ] && [ "$r2" = 1 ] && grep -q ' evicted=1' "$T/out"
expect "[REQ-OPS-022] ship: an archive gone from the target fails the ship and the age check" $?
cp "$B/gauss-20261210T050000Z-incr.tar.age" "$T/remote/"; run ship; rc=$?; run age --max-h 30
[ "$rc" = 0 ] && [ $? = 0 ] && grep -q ' evicted=0' "$T/out"; expect "ship: the eviction alarm clears once the target holds every archive again" $?
{ echo "recipient=$RECIP"; } >"$T/conf/backup.conf"
run age --max-h 30; [ $? = 1 ] && grep -q 'ship_target=no' "$T/out"; expect "age: a config without ship_target fails the check (no copy leaves the host)" $?

# --- B2: another backup host's freshness, through the receiver's --watch key ---
mkdir -p "$T/hosts/hub"; : >"$T/conf/watch_key"
conf "watch=hub" "watch_key=$T/conf/watch_key"
cp "$T/a1.bak" "$T/hosts/hub/gauss-20261209T023000Z-full.tar.age"
echo "$(( $(date +%s) - 31 * 3600 )) gauss-20261209T023000Z-full.tar.age" >"$T/hosts/hub/.received"
WATCH_EVERY=0 run age --max-h 30; [ $? = 1 ] && grep -q 'watch=hub:31' "$T/out" && grep -q 'newest hub' "$T/ssh.log"
expect "[REQ-OPS-022] age: a watched host whose newest off-host archive is over 30 h old fails" $?
fresh="gauss-$(date -u -r $(( $(date +%s) - 600 )) +%Y%m%dT%H%M%SZ 2>/dev/null || date -u -d @$(( $(date +%s) - 600 )) +%Y%m%dT%H%M%SZ)-incr.tar.age"
SSH_ORIGINAL_COMMAND="put $fresh" bash "$R" "$T/hosts/hub" 14 <"$T/a1.bak" >/dev/null
run age --max-h 30; [ $? = 1 ] && grep -q 'watch=hub:31' "$T/out"; c=$?
WATCH_EVERY=0 run age --max-h 30; [ $? = 0 ] && [ "$c" = 0 ] && grep -q 'watch=hub:0' "$T/out" && grep -q 'run_h=0 ship_h=0' "$T/out"
expect "[REQ-OPS-022] age: fresh archives on this host and the watched host pass (asked at most hourly)" $?
SSH_ORIGINAL_COMMAND="put $fresh" bash "$R" --watch "$T/hosts" >"$T/out" 2>&1 </dev/null; [ $? = 1 ] && [ "$(ls "$T/hosts/hub" | grep -c tar.age)" = 2 ]
expect "receiver: the watch key can only ask for a host's newest archive" $?
conf

# --- failures alert at once; live stopped; leftovers ---
: >"$T/argo.log"
AUTHDB="$T/none.db" run nightly; r1=$?; run notify-failed
[ "$r1" = 1 ] && grep -q -- '-key backup-fail -every 6h' "$T/argo.log" && grep -q 'no sign-in database' "$T/argo.log"
expect "[REQ-OPS-022] notify-failed: a failed nightly run is sent at once with argo notify -key backup-fail" $?
mkdir -p "$T/tmp/gauss-backup.STALE"; echo "$CANARY" >"$T/tmp/gauss-backup.STALE/auth.db"
STAMP=20261210T064000Z run nightly --final; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$B/.state/final")" = gauss-20261210T064000Z-full.tar.age ] && [ -f "$T/remote/gauss-20261210T064000Z-full.tar.age" ] && [ ! -e "$B/.state/last-error" ]
expect "backup: with live stopped, nightly --final takes one full archive and ships it" $?
n=$(archives | wc -l); STAMP=20261210T065000Z run nightly --final; rc=$?
[ "$rc" = 0 ] && grep -q 'live is on the hub' "$T/out" && [ "$(archives | wc -l)" = "$n" ]
expect "backup: after the final archive, nightly --final does nothing" $?
rm -f "$B/.state/final"
[ ! -e "$T/tmp/gauss-backup.STALE" ]; expect "backup: a plaintext temp dir left by a killed run is wiped by the next run" $?
mv "$T/conf/backup.conf" "$T/conf/backup.conf.off"; run nightly; rc=$?; mv "$T/conf/backup.conf.off" "$T/conf/backup.conf"
[ "$rc" = 0 ] && grep -q 'not set up' "$T/out"; expect "backup: nightly with no config says so and succeeds" $?
fa=$(archives | grep -- "-full" | tail -n 1); AGE=age; [ "$REAL_AGE" = 1 ] || AGE="$T/bin/age"; "$AGE" -d -i "$T/keys/id.txt" -o "$T/in.tar" "$B/$fa" 2>/dev/null
tar -xOf "$T/in.tar" ./MANIFEST.txt >"$T/inner" 2>/dev/null; rm -f "$T/in.tar"
grep -q '^base self$' "$T/inner" && grep -v '^archive ' "$B/${fa%.tar.age}.manifest" | cmp -s - "$T/inner"
expect "backup: the manifest travels inside the archive, so an off-host copy restores without this host" $?

# --- receiver: forced command only ---
recv() { SSH_ORIGINAL_COMMAND="$1" bash "$R" "$T/remote" "${2:-14}" <"${3:-/dev/null}" >"$T/out" 2>&1; }
before=$(ls -A "$T/remote" | tr '\n' ' ')
bad=0
for c in "put ../gauss-20261210T010000Z-full.tar.age" "put /etc/passwd" "put gauss-20261210T010000Z-full.tar.age; rm -rf /" \
  "put gauss-20261210T010000Z-full.tar.age extra" "rm gauss-20261210T010000Z-full.tar.age" "" "put x.tar.age" "put .ssh/authorized_keys" \
  'put gauss-20261210T07000$(id)Z-full.tar.age' "sha256 ../../etc/shadow" "scp -t /tmp"; do
  recv "$c" "" "$T/a1.bak"; [ $? = 1 ] || { bad=1; echo "      accepted: $c"; }
done
[ "$bad" = 0 ] && [ "$(ls -A "$T/remote" | tr '\n' ' ')" = "$before" ]; expect "receiver: rejects bad names, paths and commands and writes nothing" $?
printf 'plain text, not age\n' >"$T/plain"
recv "put gauss-20261211T010000Z-full.tar.age" "" "$T/plain"; [ $? = 1 ] && [ ! -e "$T/remote/gauss-20261211T010000Z-full.tar.age" ] && [ -z "$(ls -A "$T/remote" | grep part)" ]
expect "receiver: refuses anything that is not age ciphertext and leaves no partial file" $?
cp "$T/a1.bak" "$T/a1.other"; flip "$T/a1.other" 200
recv "put $a1" "" "$T/a1.other"; [ $? = 1 ] && cmp -s "$T/a1.bak" "$T/remote/$a1"; expect "receiver: never overwrites an archive it already holds" $?
# A put cut off before "ok" arrived is sent again by the next ship: the same bytes answer ok, nothing changes.
recv "put $a1" "" "$T/a1.bak"; [ $? = 0 ] && grep -qx "ok $a1 $(sha "$T/a1.bak")" "$T/out" && cmp -s "$T/a1.bak" "$T/remote/$a1"
expect "receiver: the same archive sent again (a ship cut off before ok) answers ok and changes nothing" $?
head -c 2000 "$T/a1.bak" >"$T/tiny"
recv "put gauss-20261210T063000Z-full.tar.age" "" "$T/tiny"; [ $? = 1 ] && grep -q 'smaller than' "$T/out" && [ ! -e "$T/remote/gauss-20261210T063000Z-full.tar.age" ]
expect "receiver: refuses an archive below the size floor" $?
# B1: a stolen ship key or a clock years ahead must not evict the real archives through put.
real=$(ls -1 "$T/remote" | grep -E '\.tar\.age$' | tr '\n' ' ')
for i in $(seq -w 0 13); do recv "put gauss-20991231T0000${i}Z-full.tar.age" 14 "$T/a1.bak"; done
got=$(ls -1 "$T/remote" | grep -E '\.tar\.age$' | tr '\n' ' ')
[ "$got" = "$real" ] && [ -z "$(ls "$T/remote" | grep "^gauss-2099")" ] && grep -q 'stamped in the future' "$T/out"
expect "[REQ-OPS-022] receiver: 14 future-dated junk archives are refused and the real archives survive" $?
tsf() { date -u -r "$1" +%Y%m%dT%H%M%SZ 2>/dev/null || date -u -d "@$1" +%Y%m%dT%H%M%SZ; }
nowe=$(date +%s)
for i in $(seq 1 14); do recv "put gauss-$(tsf $((nowe - 1800 - i)))-full.tar.age" 14 "$T/a1.bak"; done
ok=0; for n in $real; do [ -f "$T/remote/$n" ] || ok=1; done
[ "$ok" = 0 ] && [ "$(ls -1 "$T/remote" | grep -c '\.tar\.age$')" -ge 16 ]
expect "[REQ-OPS-022] receiver: a burst of 14 valid-looking archives cannot evict archives received in the last N days" $?
# Retention by arrival: age every archive's arrival past N days, then one more put keeps the newest N by
# arrival plus the chain back to their full archive, whatever the names say.
rm -f "$T/remote"/*.tar.age "$T/remote/.received" "$T/remote/.pruned"
for n in 070000Z-full 080000Z-incr 090000Z-incr 093000Z-incr; do recv "put gauss-20261210T$n.tar.age" 2 "$T/a1.bak" || true; done
awk '{ $1 = $1 - 30 * 86400; print }' "$T/remote/.received" >"$T/r.t" && cp "$T/r.t" "$T/remote/.received"
recv "put gauss-20261209T230000Z-incr.tar.age" 2 "$T/a1.bak"
got=$(ls -1 "$T/remote" | grep -E '\.tar\.age$' | tr '\n' ' ')
[ "$got" = "gauss-20261209T230000Z-incr.tar.age gauss-20261210T070000Z-full.tar.age gauss-20261210T080000Z-incr.tar.age gauss-20261210T090000Z-incr.tar.age gauss-20261210T093000Z-incr.tar.age " ] \
  && [ -z "$(cat "$T/remote/.pruned" 2>/dev/null)" ]
expect "receiver: keeps the chain back to the full archive by arrival order" $?
recv "put gauss-20261210T094000Z-full.tar.age" 2 "$T/a1.bak"
awk '{ $1 = $1 - 30 * 86400; print }' "$T/remote/.received" >"$T/r.t" && cp "$T/r.t" "$T/remote/.received"
recv "put gauss-20261210T095000Z-incr.tar.age" 2 "$T/a1.bak"
got=$(ls -1 "$T/remote" | grep -E '\.tar\.age$' | tr '\n' ' ')
[ "$got" = "gauss-20261210T094000Z-full.tar.age gauss-20261210T095000Z-incr.tar.age " ] && [ "$(wc -l <"$T/remote/.pruned" | tr -d ' ')" = 5 ]
expect "receiver: writes atomically and prunes by arrival: the newest N received plus their chain, each removal logged" $?
recv "list"; [ $? = 0 ] && grep -q 'T095000Z-incr.tar.age' "$T/out"; expect "receiver: list and sha256 are read-only answers" $?

# --- restore a full + incremental chain with real age (X5) ---
if [ "$REAL_AGE" = 1 ]; then
  B="$T/chain"; conf; rm -rf "$T/restore"; mkdir -p "$T/restore"
  STAMP=20261210T100000Z run run
  echo '{"t":10}' >>"$L/data/bedrock/telemetry.jsonl"; touch -t 202612101000 "$L/data/bedrock/telemetry.jsonl"; echo new >"$L/data/bedrock/new.jsonl"
  STAMP=20261210T110000Z run run
  echo '{"t":11}' >>"$L/data/bedrock/telemetry.jsonl"; touch -t 202612101100 "$L/data/bedrock/telemetry.jsonl"
  STAMP=20261210T120000Z run run
  ok=0
  for a in $(archives); do age -d -i "$T/keys/id.txt" -o "$T/x.tar" "$B/$a" && tar -C "$T/restore" -xf "$T/x.tar" || ok=1; done; rm -f "$T/x.tar"
  live=$(cd "$L/data/bedrock" && find . -type f ! -name '*.part' -exec shasum -a 256 {} + | LC_ALL=C sort)
  got=$(cd "$T/restore/bedrock" && find . -type f -exec shasum -a 256 {} + | LC_ALL=C sort)
  [ "$ok" = 0 ] && [ "$(archives | tr '\n' ' ')" = "gauss-20261210T100000Z-full.tar.age gauss-20261210T110000Z-incr.tar.age gauss-20261210T120000Z-incr.tar.age " ] && [ "$live" = "$got" ] \
    && [ "$(sqlite3 "$T/restore/auth/auth.db" 'SELECT count(*) FROM user;')" = 2 ] && [ "$(sqlite3 "$T/restore/auth/auth.db" "SELECT email FROM user WHERE id='u1';")" = "$CANARY@example.test" ] \
    && [ "$(sqlite3 "$T/restore/auth/auth.db" 'SELECT count(*) FROM session;')" = 0 ] \
    && python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d[0]["name"]=="judith" else 1)' "$T/restore/mesh/devices.json"
  expect "[REQ-OPS-021] restore: a full + incremental chain decrypts with real age and rebuilds the stores as they were" $?
  cp "$B/gauss-20261210T120000Z-incr.tar.age" "$T/bad.age"; sz=$(wc -c <"$T/bad.age"); flip "$T/bad.age" $((sz - 40))
  age-keygen -o "$T/keys/other.txt" 2>/dev/null
  ! age -d -i "$T/keys/id.txt" -o "$T/x.tar" "$T/bad.age" 2>/dev/null && ! age -d -i "$T/keys/other.txt" -o "$T/x2.tar" "$B/gauss-20261210T120000Z-incr.tar.age" 2>/dev/null
  expect "[REQ-OPS-021] restore: real age refuses a corrupted archive and the wrong identity" $?
  rm -f "$T/x.tar" "$T/x2.tar"; B="$T/backups"
elif [ -n "${GAUSS_REQUIRE_AGE:-}" ]; then
  expect "[REQ-OPS-021] restore: a full + incremental chain decrypts with real age and rebuilds the stores as they were" 1
  expect "[REQ-OPS-021] restore: real age refuses a corrupted archive and the wrong identity" 1
  echo "      age is not installed but GAUSS_REQUIRE_AGE is set: install age (brew install age / apt install age)"
else
  echo "  - SKIPPED (UNVERIFIED): the real-age chain restore needs age and age-keygen; install age to run it (GAUSS_REQUIRE_AGE=1 makes this a failure)"
fi

# --- client files (GAU-297): backed up like bedrock, and a restore never brings back what was deleted ---
B="$T/orgb"; conf; O="$L/data/commerce/orgs"; o1=11111111-1111-4111-8111-111111111111; o2=22222222-2222-4222-8222-222222222222
for i in "$o1/ingests/a" "$o1/ingests/b" "$o2/ingests/c"; do mkdir -p "$O/$i"; echo "log $i $CANARY" >"$O/$i/upload.csv"; echo "{\"f\":\"$i\"}" >"$O/$i/meta.json"; done
mkdir -p "$O/$o1/tmp/half"; echo "half $CANARY" >"$O/$o1/tmp/half/upload.csv"
echo gone >"$L/data/mesh/bundles/b-gone"; echo gone >"$L/data/bedrock/gone.jsonl"
STAMP=20261211T010000Z run run; rc=$?; mo="$B/gauss-20261211T010000Z-full.manifest"
[ "$rc" = 0 ] && [ "$(grep -cE '^file [0-9]+ [0-9a-f]{64} orgs/' "$mo")" = 6 ] && grep -qE "^file [0-9]+ [0-9a-f]{64} orgs/$o1/ingests/a/upload.csv\$" "$mo" \
  && ! grep -q '/tmp/' "$mo" && ! grep -rqa "$CANARY" "$B" && [ -z "$(ls -A "$T/tmp")" ]
expect "[REQ-OPS-054] backup: client files are in the encrypted archive, without half-written uploads" $?
run verify --identity "$T/keys/id.txt"; [ $? = 0 ] && grep -q 'restore drill ok' "$T/out"; expect "[REQ-OPS-054] verify: the restore drill covers client files" $?
rm -rf "$O/$o1/ingests/b" "${O:?}/$o2" "$L/data/mesh/bundles/b-gone" "$L/data/bedrock/gone.jsonl"
mkdir -p "$O/$o1/ingests/d"; echo "new $CANARY" >"$O/$o1/ingests/d/upload.csv"
STAMP=20261211T020000Z run run; rc=$?; mi="$B/gauss-20261211T020000Z-incr.manifest"
[ "$rc" = 0 ] && [ "$(grep -c '^file .* orgs/' "$mi")" = 1 ] && grep -q "^file .* orgs/$o1/ingests/d/upload.csv\$" "$mi" && [ "$(grep -c '^state .* orgs/' "$mi")" = 3 ]
expect "[REQ-OPS-054] backup: client files are incremental and the manifest records which still exist" $?
run unpack --identity "$T/keys/id.txt" --to "$T/un"; rc=$?
tree() { (cd "$1" && find . -type f ! -name '*.part' ! -path './*/tmp/*' -exec shasum -a 256 {} + | LC_ALL=C sort); }
[ "$rc" = 0 ] && [ "$(tree "$T/un/orgs")" = "$(tree "$O")" ] && [ "$(tree "$T/un/bedrock")" = "$(tree "$L/data/bedrock")" ] && [ "$(tree "$T/un/mesh/bundles")" = "$(tree "$L/data/mesh/bundles")" ] \
  && [ ! -e "$T/un/orgs/$o2" ] && [ ! -e "$T/un/orgs/$o1/ingests/b" ] && [ "$(f_mode "$T/un")" = 700 ] && [ "$(ls -A "$T/un" | tr '\n' ' ')" = "auth bedrock commerce mesh orgs " ] \
  && [ "$(sqlite3 "$T/un/commerce/commerce.db" 'SELECT count(*) FROM org;')" = 3 ]
expect "[REQ-OPS-054] unpack: rebuilds a full + incremental chain exactly; files deleted in between do not come back" $?
run unpack --identity "$T/keys/id.txt" --to "$T/un"; [ $? = 1 ] && grep -q 'choose a new folder' "$T/out"; expect "[REQ-OPS-054] unpack: refuses a folder that is not empty" $?
# Off-host copies carry no manifest beside them; a missing link in the chain must not pass for a whole restore.
mkdir -p "$T/off"; cp "$B"/*.tar.age "$T/off/"; echo x >"$O/$o1/ingests/d/meta.json"; STAMP=20261211T030000Z run run; cp "$B"/*T030000Z-incr.tar.age "$T/off/"
keepB=$B; B="$T/off"; mv "$T/conf/backup.conf" "$T/conf/off.conf"
run unpack --identity "$T/keys/id.txt" --to "$T/un2"; r1=$?
rm "$T/off/gauss-20261211T020000Z-incr.tar.age"; run unpack --identity "$T/keys/id.txt" --to "$T/un3"; r2=$?
mv "$T/conf/off.conf" "$T/conf/backup.conf"; B=$keepB
[ "$r1" = 0 ] && [ "$(tree "$T/un2/orgs")" = "$(tree "$O")" ] && [ "$r2" = 1 ] && grep -q 'missing from the chain' "$T/out" && [ -z "$(ls -A "$T/un3" 2>/dev/null)" ]
expect "[REQ-OPS-054] unpack: works from off-host copies without a config, and refuses a chain with a missing archive" $?
# A client file deleted while the backup is copying (admin delete, end-date sweep) is left out, not a failed night.
echo z >"$O/$o1/ingests/d/results"
printf '#!/bin/bash\ncase "$*" in *orgs/*/results*) rm -f "%s" ;; esac\nexec /bin/cp "$@"\n' "$O/$o1/ingests/d/results" >"$T/bin/cp"; chmod +x "$T/bin/cp"
STAMP=20261211T040000Z run run; rc=$?; rm -f "$T/bin/cp"
[ "$rc" = 0 ] && ! grep -q 'd/results' "$B/gauss-20261211T040000Z-incr.manifest"
expect "[REQ-OPS-054] backup: a client file deleted during the run is left out and the run succeeds" $?
conf "keep=30" "full_every=7"; run run; r1=$?; g=1; grep -q '35 days' "$T/out" && g=0
conf "keep=28" "full_every=7"; run age; r2=$?
[ "$r1" = 1 ] && [ "$g" = 0 ] && [ "$r2" = 0 ]; expect "[REQ-OPS-054] backup: refuses a config that would keep nightly archives beyond 35 days" $?
conf; B="$T/backups"; rm -rf "$O"

# --- scheduling and alert wiring (as text: nothing is installed) ---
U="$D/vps/systemd"
grep -q '^OnCalendar=.*02:30' "$U/gauss-backup.timer" && grep -q '^Persistent=true' "$U/gauss-backup.timer" \
  && grep -q '^User=gauss' "$U/gauss-backup.service" && grep -q 'NoNewPrivileges=true' "$U/gauss-backup.service" \
  && grep -q 'ProtectSystem=strict' "$U/gauss-backup.service" && grep -q 'backup-all.sh nightly' "$U/gauss-backup.service" \
  && ! grep -q 'EnvironmentFile=/etc/gauss/hub.env' "$U/gauss-backup.service"
expect "schedule: the hub's systemd timer runs the backup nightly as gauss, sandboxed, without the hub's secrets" $?
G="$D/gauss-services.sh"
grep -q 'uk.lightbound.gauss-backup' "$G" && grep -q 'gauss-services.sh" backup nightly' "$G" && grep -q 'backup_watch' "$G"
expect "schedule: install writes a nightly backup agent on the Mac and the guard watches it" $?

# --- static ---
out=$(cd "$T/tmp" && env -i PATH=/usr/bin:/bin bash -c '. "$1"; for f in sha256 f_size wipe abs valid_recipient valid_target sqlite_counts stage_stores; do declare -F "$f" >/dev/null || echo "missing $f"; done' _ "$D/lib/store-copy.sh" 2>&1)
[ -z "$out" ] && [ -z "$(ls -A "$T/tmp")" ] && grep -q 'lib/store-copy.sh' "$S" && grep -q 'lib/store-copy.sh' "$D/vps/migrate-data.sh" \
  && ! grep -qE '^(wipe|valid_recipient|sqlite_counts)\(\)' "$S" "$D/vps/migrate-data.sh"
expect "static: lib/store-copy.sh defines the shared helpers, runs nothing when sourced, and both scripts use it" $?
! grep -nE 'StrictHostKeyChecking=(no|accept-new)|AGE-SECRET-KEY-1[A-Z0-9]{20,}' "$S" "$R" "$U/gauss-backup.service" >/dev/null
expect "static: no relaxed host-key checking and no private key in the backup scripts" $?
if command -v shellcheck >/dev/null; then shellcheck -S warning -x "$S" "$R" "$D/lib/store-copy.sh" "$0"; expect "static: backup scripts are shellcheck-clean" $?
else bash -n "$S" && bash -n "$R" && bash -n "$D/lib/store-copy.sh" && bash -n "$0"; expect "static: backup scripts parse (shellcheck not installed here, UNVERIFIED lint)" $?; fi

[ -z "$JUNIT" ] || junit_write backup-all "$JUNIT"
echo "backup-all: $pass passed, $failed failed$([ "$REAL_AGE" = 1 ] || echo " (age stand-in: encryption UNVERIFIED)")"
[ "$failed" = 0 ]
