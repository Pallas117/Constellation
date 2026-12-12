#!/usr/bin/env bash
# Tests for scripts/ops/auth-backup.sh on a throwaway sign-in database (no real data, no network).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
S="$here/auth-backup.sh"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
# Portable stat: GNU `stat -f` means filesystem info, so probe `stat -c` (GNU) first, else BSD.
if stat -c %a / >/dev/null 2>&1; then f_mode() { stat -c %a "$1"; }; else f_mode() { stat -f %Lp "$1"; }; fi
pass=0; failed=0
ok() { pass=$((pass + 1)); }
bad() { failed=$((failed + 1)); echo "not ok: $*"; }
# GAUSS_OPS_JUNIT=<file>: one JUnit case per section, named as the section (the verify gate matches FMEA evidence by name).
JUNIT="${GAUSS_OPS_JUNIT:-}"; [ -z "$JUNIT" ] || . "$here/junit.sh"
cur=""; cur_failed=0
section() { # section <name>: closes the previous section's case, opens the next
  if [ -n "$cur" ] && [ -n "$JUNIT" ]; then junit_case "$cur" "$([ "$failed" -eq "$cur_failed" ] && echo 0 || echo 1)"; fi
  cur=$1; cur_failed=$failed
}
expect() { # expect <name> <pattern> <output>
  if grep -Eq -- "$2" <<<"$3"; then ok; else bad "$1: wanted /$2/ in: $3"; fi
}

db="$t/live/.auth.db"; dir="$t/backups"
mkdir -p "$t/live"
sqlite3 "$db" "
  CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT, role TEXT);
  CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT, token TEXT);
  CREATE TABLE account (id TEXT PRIMARY KEY, userId TEXT, password TEXT);
  CREATE TABLE verification (id TEXT PRIMARY KEY, identifier TEXT, value TEXT);
  INSERT INTO user VALUES ('u1','a@example.test','admin'),('u2','o@example.test','operator'),('u3','v@example.test','user');
  INSERT INTO account VALUES ('a1','u1','hash-a1'),('a2','u2','hash-a2'),('a3','u3','hash-a3');
  INSERT INTO session VALUES ('s1','u1','tok-live-admin-1111'),('s2','u2','tok-live-oper-2222');
  INSERT INTO verification VALUES ('v1','reset:a@example.test','tok-reset-3333');
"

# 1. Backup: a checked copy, private, with a manifest line.
section "auth backup: a checked, private copy with a counts-only manifest"
out=$("$S" backup --db "$db" --dir "$dir" 2>&1); rc=$?
[ $rc -eq 0 ] && ok || bad "backup exit $rc: $out"
expect "backup line" '^auth-backup: ok auth-[0-9TZ]+\.db users=3 admins=1 operators=1 fewpasskeys=-' "$out"
f=$(ls "$dir"/auth-*.db | sed -n 1p)
[ "$(f_mode "$f")" = 600 ] && ok || bad "copy is not 0600"
[ "$(f_mode "$dir")" = 700 ] && ok || bad "folder is not 0700"
expect "manifest" '"users":"3","admins":"1","operators":"1","fewpasskeys":"-"' "$(cat "$dir/manifest.jsonl")"
grep -q 'example.test' "$dir/manifest.jsonl" && bad "manifest must hold counts only, no emails" || ok
ls "$dir"/*.part >/dev/null 2>&1 && bad "a .part file was left" || ok

# 1b. The copy holds no usable session or one-time token, not even in free pages; accounts and credentials stay.
section "auth backup: a copy holds no session or one-time token and keeps accounts and credentials"
[ "$(sqlite3 "$f" 'SELECT count(*) FROM session;')" = 0 ] && ok || bad "backup still has session rows"
[ "$(sqlite3 "$f" 'SELECT count(*) FROM verification;')" = 0 ] && ok || bad "backup still has verification rows"
grep -aq 'tok-live-\|tok-reset-' "$f" && bad "a token is still in the backup file's bytes" || ok
[ "$(sqlite3 "$f" 'SELECT count(*) FROM account WHERE password LIKE '"'"'hash-%'"'"';')" = 3 ] && ok || bad "credentials lost in backup"
[ "$(sqlite3 "$db" 'SELECT count(*) FROM session;')" = 2 ] && ok || bad "backup must not touch the live database's sessions"

# 1b2. OAuth provider tokens (Google SSO access/refresh/id tokens on account rows) never stay in a copy or a restore (GAU-305).
section "auth backup: a copy and a restore hold no OAuth provider token, and work when the account table has no token columns"
od="$t/oauth/.auth.db"; mkdir -p "$t/oauth"
sqlite3 "$od" "
  CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT, role TEXT);
  CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT, token TEXT);
  CREATE TABLE account (id TEXT PRIMARY KEY, userId TEXT, providerId TEXT, password TEXT,
    accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt INTEGER);
  INSERT INTO user VALUES ('u1','a@example.test','admin'),('u2','g@example.test','user');
  INSERT INTO account VALUES ('a1','u1','credential','hash-a1',NULL,NULL,NULL,NULL),
    ('a2','u2','google',NULL,'oauth-access-AAAA','oauth-refresh-RRRR','oauth-idtok-IIII',1);
"
out=$("$S" backup --db "$od" --dir "$t/b-oauth" 2>&1); rc=$?
[ $rc -eq 0 ] && ok || bad "backup with OAuth token columns exit $rc: $out"
of=$(ls "$t/b-oauth"/auth-*.db 2>/dev/null | sed -n 1p)
[ -n "$of" ] && [ "$(sqlite3 "$of" 'SELECT count(*) FROM account WHERE accessToken IS NOT NULL OR refreshToken IS NOT NULL OR idToken IS NOT NULL;')" = 0 ] && ok \
  || bad "backup still holds OAuth provider tokens"
[ -n "$of" ] && grep -aq 'oauth-access-\|oauth-refresh-\|oauth-idtok-' "$of" && bad "an OAuth token is still in the backup file's bytes" || ok
[ -n "$of" ] && [ "$(sqlite3 "$of" "SELECT count(*) FROM account WHERE providerId='google' AND userId='u2';")" = 1 ] \
  && [ "$(sqlite3 "$of" "SELECT password FROM account WHERE id='a1';")" = hash-a1 ] && ok || bad "backup lost the SSO account link or a password hash"
[ "$(sqlite3 "$od" "SELECT refreshToken FROM account WHERE id='a2';")" = oauth-refresh-RRRR ] && ok || bad "backup must not touch the live database's tokens"
out=$("$S" restore "$od" --db "$t/oauth/restored.db" 2>&1); rc=$?
[ $rc -eq 0 ] && [ "$(sqlite3 "$t/oauth/restored.db" 'SELECT count(*) FROM account WHERE accessToken IS NOT NULL OR refreshToken IS NOT NULL OR idToken IS NOT NULL;')" = 0 ] \
  && ok || bad "restore of an old copy brought OAuth tokens back ($rc): $out"
grep -aq 'oauth-access-\|oauth-refresh-\|oauth-idtok-' "$t/oauth/restored.db" && bad "an OAuth token is still in the restored file's bytes" || ok
# Only some token columns (older schema): still works, clears what is there.
sqlite3 "$t/oauth/partial.db" "CREATE TABLE user (id TEXT, role TEXT); CREATE TABLE session (id TEXT); CREATE TABLE account (id TEXT, accessToken TEXT);
  INSERT INTO account VALUES ('a1','oauth-access-PPPP');"
"$S" restore "$t/oauth/partial.db" --db "$t/oauth/partial-restored.db" >/dev/null 2>&1 \
  && [ "$(sqlite3 "$t/oauth/partial-restored.db" 'SELECT count(*) FROM account WHERE accessToken IS NOT NULL;')" = 0 ] && ok || bad "partial token columns not cleared"
# No token columns at all (the main fixture above): the scrub must not fail.
"$S" backup --db "$db" --dir "$t/b-notok" >/dev/null 2>&1 && ok || bad "backup of an account table without token columns should work"

# 1c. A killed run leaves no .part (it holds live tokens); stale ones are removed at start; real backups are not touched.
section "auth backup: stale and interrupted .part files are removed"
d2="$t/backups-part"; mkdir -p "$d2"
echo stale > "$d2/auth-20200101T000000Z.db.part"
echo keep > "$d2/auth-20200101T000001Z.db"; echo keep > "$d2/notes.txt"
"$S" backup --db "$db" --dir "$d2" >/dev/null 2>&1 && ok || bad "backup with a stale .part should work"
[ -e "$d2/auth-20200101T000000Z.db.part" ] && bad "stale .part was not removed" || ok
[ "$(cat "$d2/auth-20200101T000001Z.db")" = keep ] && [ "$(cat "$d2/notes.txt")" = keep ] && ok || bad "a real backup or other file was touched"
cat > "$t/stall-sqlite" <<'W'
#!/usr/bin/env bash
case "$*" in *integrity_check*) sleep 30 ;; esac
exec sqlite3 "$@"
W
chmod +x "$t/stall-sqlite"
d3="$t/backups-kill"; mkdir -p "$d3"
SQLITE3="$t/stall-sqlite" "$S" backup --db "$db" --dir "$d3" >/dev/null 2>&1 &
bp=$!
for _ in $(seq 1 50); do ls "$d3"/*.part >/dev/null 2>&1 && break; sleep 0.1; done
ls "$d3"/*.part >/dev/null 2>&1 && ok || bad "the stalled run never made a .part"
kill -TERM "$bp" 2>/dev/null; pkill -TERM -P "$bp" 2>/dev/null
wait "$bp" 2>/dev/null
ls "$d3"/*.part >/dev/null 2>&1 && bad "a killed run left its .part" || ok
ls "$d3"/auth-*.db >/dev/null 2>&1 && bad "a killed run left a finished copy" || ok

# 2. Restore test on a temporary copy; passkeys counted once the table exists.
section "auth backup: restore test on a temporary copy warns when admins have fewer than two passkeys"
out=$("$S" verify --dir "$dir" 2>&1); rc=$?
[ $rc -eq 0 ] && ok || bad "verify exit $rc: $out"
expect "verify line" '^auth-backup: restore test ok auth-.*users=3 admins=1 operators=1 fewpasskeys=-, 0 h old\)$' "$out"
sqlite3 "$db" "CREATE TABLE passkey (id TEXT PRIMARY KEY, userId TEXT); INSERT INTO passkey VALUES ('p1','u1'),('p2','u1'),('p3','u2');"
sleep 1; "$S" backup --db "$db" --dir "$dir" >/dev/null
out=$("$S" verify --dir "$dir" 2>&1)
expect "passkey warning" 'fewpasskeys=1.*WARN: 1 admin/operator account\(s\) have fewer than two passkeys' "$out"

# 3. Keep only the newest N.
section "auth backup: keeps only the newest N copies"
for i in 1 2 3; do sleep 1; "$S" backup --db "$db" --dir "$dir" --keep 3 >/dev/null; done
[ "$(ls "$dir"/auth-*.db | wc -l | tr -d ' ')" = 3 ] && ok || bad "keep 3: $(ls "$dir")"

# 4. A corrupt or wrong file never counts as a backup; a missing database fails.
section "auth backup: a corrupt or wrong file never counts and a missing database fails"
printf 'not a database' > "$t/corrupt.db"
out=$("$S" verify "$t/corrupt.db" 2>&1); rc=$?
[ $rc -eq 1 ] && ok || bad "verify of a corrupt file should fail (exit $rc)"
expect "corrupt" 'FAILED: restore test of corrupt.db' "$out"
sqlite3 "$t/other.db" "CREATE TABLE user (id TEXT);"
out=$("$S" backup --db "$t/other.db" --dir "$t/b2" 2>&1); rc=$?
[ $rc -eq 1 ] && ok || bad "backup of a database without the sign-in tables should fail"
expect "missing tables" 'missing table session' "$out"
ls "$t/b2"/auth-*.db >/dev/null 2>&1 && bad "a failed copy must not be kept" || ok
out=$("$S" backup --db "$t/nope.db" --dir "$dir" 2>&1); rc=$?
[ $rc -eq 1 ] && ok || bad "missing database should fail"

# 5. No admin: a warning, not a failure.
section "auth backup: no admin account is a warning, not a failure"
sqlite3 "$t/noadmin.db" "CREATE TABLE user (id TEXT, role TEXT); CREATE TABLE session (id TEXT); CREATE TABLE account (id TEXT); INSERT INTO user VALUES ('x','user');"
out=$("$S" verify "$t/noadmin.db" 2>&1); rc=$?
[ $rc -eq 0 ] && ok || bad "no admin should warn, not fail"
expect "no admin" 'WARN: no admin account' "$out"

# 6. Restore keeps the old file aside and never deletes it.
section "auth backup: restore keeps the old database aside and refuses a bad file"
newest=$(ls -1t "$dir"/auth-*.db | sed -n 1p)
sqlite3 "$db" "INSERT INTO user VALUES ('u4','late@example.test','user');"
out=$("$S" restore "$newest" --db "$db" 2>&1); rc=$?
[ $rc -eq 0 ] && ok || bad "restore exit $rc: $out"
aside=$(ls "$t/live"/.auth.db.before-restore-* 2>/dev/null | sed -n 1p)
[ -n "$aside" ] && [ "$(sqlite3 "$aside" 'SELECT count(*) FROM user;')" = 4 ] && ok || bad "old database not kept aside"
[ "$(sqlite3 "$db" 'SELECT count(*) FROM user;')" = 3 ] && ok || bad "restored database has the backup's rows"
out=$("$S" restore "$t/corrupt.db" --db "$db" 2>&1); rc=$?
[ $rc -eq 1 ] && ok || bad "restoring a corrupt file must be refused"
[ "$(sqlite3 "$db" 'SELECT count(*) FROM user;')" = 3 ] && ok || bad "a refused restore must leave the database alone"

# 6b. Restore never revives a session, even from an old copy that still holds them (taken before this fix).
section "auth backup: restore ends every session so an old session token is refused, and keeps accounts and credentials"
cp "$aside" "$t/old-style.db"   # a copy with live session rows, as older backups have
sqlite3 "$db" "INSERT INTO session VALUES ('s9','u1','tok-live-new-9999');"
out=$("$S" restore "$t/old-style.db" --db "$db" 2>&1); rc=$?
[ $rc -eq 0 ] && ok || bad "restore of an old-style copy exit $rc: $out"
expect "restore line" 'all sessions ended' "$out"
# better-auth looks a session cookie up by its token: no row means the cookie is refused (401).
[ -z "$(sqlite3 "$db" "SELECT id FROM session WHERE token IN ('tok-live-admin-1111','tok-live-oper-2222','tok-live-new-9999');")" ] && ok || bad "an old session token survived restore"
[ "$(sqlite3 "$db" 'SELECT count(*) FROM verification;')" = 0 ] && ok || bad "one-time tokens survived restore"
grep -aq 'tok-live-\|tok-reset-' "$db" && bad "a token is still in the restored file's bytes" || ok
[ "$(sqlite3 "$db" 'SELECT count(*) FROM user;')" = 4 ] && ok || bad "accounts lost on restore"
[ "$(sqlite3 "$db" 'SELECT count(*) FROM account WHERE password LIKE '"'"'hash-%'"'"';')" = 3 ] && ok || bad "credentials lost on restore"
[ "$(sqlite3 "$t/old-style.db" 'SELECT count(*) FROM session;')" = 2 ] && ok || bad "restore must not change the source file"
ls "$t/live"/*.restore-part >/dev/null 2>&1 && bad "a staged restore file was left" || ok
sqlite3 "$t/nosess.db" "CREATE TABLE user (id TEXT, role TEXT); CREATE TABLE session (id TEXT); CREATE TABLE account (id TEXT);"
"$S" restore "$t/nosess.db" --db "$t/live/x.db" >/dev/null 2>&1 && ok || bad "restore without a verification table should work"

# 7. Usage.
section "auth backup: usage errors exit 2"
"$S" >/dev/null 2>&1; [ $? -eq 2 ] && ok || bad "no command: exit 2"
"$S" backup --keep 0 >/dev/null 2>&1; [ $? -eq 2 ] && ok || bad "--keep 0: exit 2"

section ""
[ -z "$JUNIT" ] || junit_write auth-backup "$JUNIT"
echo "auth-backup tests: $pass passed, $failed failed"
[ $failed -eq 0 ]
