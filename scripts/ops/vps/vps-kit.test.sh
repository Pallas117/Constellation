#!/bin/bash
# Tests for the VPS kit (scripts/ops/vps). Nothing here installs, enrols or touches a network:
# bootstrap.sh and confirm-peer.sh are run with --dry-run or with bad input, and the unit files
# and scripts are checked as text.
#   bash scripts/ops/vps/vps-kit.test.sh      (part of the ops tests)
#   GAUSS_OPS_JUNIT=<file> also writes a JUnit report, one case per expect, named as the expect.
# shellcheck disable=SC2319 # "[ condition ]; expect <name> $?" is this file's pattern: $? is the condition's result, read at once.
set -uo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
JUNIT="${GAUSS_OPS_JUNIT:-}"; [ -z "$JUNIT" ] || . "$D/../junit.sh"
pass=0; failed=0
expect() { # expect <name> <condition-exit-code>
  if [ "$2" = 0 ]; then pass=$((pass + 1)); echo "  ✓ $1"; else failed=$((failed + 1)); echo "  ✗ $1"; fi
  [ -z "$JUNIT" ] || junit_case "$1" "$2"
}
has() { grep -q -- "$1" "$2"; }
B="$D/bootstrap.sh"; C="$D/confirm-peer.sh"; H="$D/systemd/gauss-hub.service"; A="$D/systemd/argo-relay.service"

# --- bootstrap.sh dry run ---
out=$(TS_AUTHKEY=tskey-auth-TESTSECRET0123 bash "$B" --dry-run 2>&1); rc=$?
[ "$rc" = 0 ]; expect "vps bootstrap --dry-run exits 0 without root, network or a prompt" $?
n=$(printf '%s\n' "$out" | grep -c '^==> [1-9]/9 '); [ "$n" = 9 ]; expect "vps bootstrap --dry-run lists all nine steps" $?
[[ "$out" != *TESTSECRET0123* && "$out" != *tskey-* ]]; expect "vps bootstrap never prints the Tailscale auth key" $?
[[ "$out" == *"--auth-key=file:"* && "$out" != *"--auth-key=tskey"* ]]; expect "vps bootstrap passes the auth key to tailscale as a file, not on the command line" $?
[[ "$out" == *"--set-path /api http://127.0.0.1:3001/api"* && "$out" == *"--set-path /ws http://127.0.0.1:3001/ws"* && "$out" == *"--set-path /health http://127.0.0.1:3001/health"* ]]; expect "vps hub API, websocket and health are exposed only through tailscale serve to 127.0.0.1" $?
[[ "$out" == *"--set-path / /opt/gauss/src/frontend/dist"* ]]; expect "vps web app is served from the built dist folder on the same origin" $?
[[ "$out" == *"VITE_HELIO_PROXY_URL=same-origin npm run -s build"* ]]; expect "vps web app is built same-origin, as on Judith" $?
! printf '%s\n' "$out" | grep -E 'tailscale (serve|funnel)' | grep -cE 'funnel|0\.0\.0\.0' >/dev/null; expect "vps never uses Funnel or a public bind" $?

# --- Tailscale with no key (recommended path) ---
out_nokey=$(env -u TS_AUTHKEY bash "$B" --dry-run 2>&1); rc=$?
[ "$rc" = 0 ] && [[ "$out_nokey" == *"timeout 600 tailscale up --hostname=gauss-hub --accept-dns=false"* ]]; expect "vps bootstrap with no key logs in by URL and waits up to 10 min" $?
[[ "$out_nokey" != *"--auth-key"* ]]; expect "vps bootstrap with no key passes no auth key at all" $?
has 'tailscale ip -4 >/dev/null 2>&1 \\' "$B" && has 'login was not approved' "$B"; expect "vps bootstrap checks the tailnet answers after the login and says clearly when it did not" $?

# --- Node pinned, clone ownership, hub.env ---
[ "$(tr -d '[:space:]' < "$D/node-version")" = 26.15.0 ]; expect "vps Node version is pinned to 26.15.0 (Dec 2026 security release) in node-version" $?
[[ "$out" == *"node-v26.15.0-linux-"*"https://nodejs.org/dist/v26.15.0/"* ]] && ! has 'latest-v' "$B"; expect "vps bootstrap fetches exactly the pinned Node from nodejs.org/dist/v<version>" $?
# One Go version everywhere: go.mod's toolchain, the Containerfile (pinned by digest) and bootstrap's fallback (GAU-330).
GO_PIN=$(awk '$1=="toolchain"{sub(/^go/,"",$2); print $2}' "$D/../../../tools/argo/go.mod")
[ "$GO_PIN" = 1.26.12 ]; expect "Argo's Go toolchain is pinned to 1.26.12 (Dec 2026 security release)" $?
grep -Eq "^FROM docker\.io/library/golang:${GO_PIN//./\\.}@sha256:[0-9a-f]{64} AS build$" "$D/../../../tools/argo/Containerfile"; expect "Argo's Containerfile builds with go.mod's Go version, pinned by digest" $?
grep -Eq "^GO_VER=${GO_PIN//./\\.}$" "$B"; expect "vps bootstrap's fallback Go version matches go.mod" $?
has 'TODO(GAU-282 follow-up): also verify SHASUMS256.txt.sig' "$B"; expect "vps Node signature check is a named follow-up until a keyring is pinned" $?
has 'chown -R "$SVC_USER:$SVC_USER" "$SRC"' "$B" && has 'fetch --unshallow' "$B"; expect "vps bootstrap hands a root-owned clone to gauss and deepens a shallow one" $?
[[ "$out" == *"chown -R gauss:gauss /opt/gauss/src"* ]]; expect "vps bootstrap --dry-run says what it does with a cloud-init clone" $?
! sed -n '/^\*\*C\./,/^\*\*D\./p' "$D/README.md" | grep -c 'git clone' >/dev/null; expect "vps README step C has no manual git clone" $?
for k in PASSKEY_RP_ID=gauss-hub.TAILNET.ts.net PASSKEY_ORIGINS=https://gauss-hub.TAILNET.ts.net AUTH_DB_PATH=/var/lib/gauss/auth/auth.db \
  COMMERCE_DB_PATH=/var/lib/gauss/commerce/commerce.db GAUSS_BEDROCK_DIR=/var/lib/gauss/bedrock NODE_ENV=production; do
  [[ "$out" == *"$k"* ]] || { echo "    missing $k"; false; }
done; expect "vps hub.env sets production, passkeys for the tailnet name and data paths under /var/lib/gauss" $?
[[ "$out" == *"install -d -m 0700 -o gauss -g gauss /var/lib/gauss"* ]]; expect "vps data folders are 0700 and owned by gauss" $?
[[ "$out" == *" sqlite3 age "* ]]; expect "vps bootstrap installs sqlite3 and age for the data move" $?
! grep -v '^ *#' "$B" | grep -c 'auth:migrate' >/dev/null; expect "vps bootstrap never creates an auth database inside the checkout" $?
[[ "$out" == *"ufw default deny incoming"* && "$out" == *"ufw allow in on tailscale0"* ]]; expect "vps firewall denies incoming except on tailscale0" $?
fw=$(printf '%s\n' "$out" | grep -n 'ufw --force enable' | cut -d: -f1); sv=$(printf '%s\n' "$out" | grep -n 'tailscale serve' | tail -n1 | cut -d: -f1)
[ -n "$fw" ] && [ -n "$sv" ] && [ "$fw" -gt "$sv" ]; expect "vps firewall is enabled last, after the tailnet exposure works" $?
[[ "$out" == *"unattended-upgrades"* && "$out" == *"20auto-upgrades"* ]]; expect "vps unattended security upgrades are installed and switched on" $?
[[ "$out" == *"useradd --system"*"/usr/sbin/nologin gauss"* ]]; expect "vps services run as a non-login system user" $?
[[ "$out" != *"enable --now argo-relay"* ]]; expect "vps bootstrap leaves the Argo relay stopped until fingerprints are confirmed" $?
[[ "$out" == *"systemd/gauss-backup.service /etc/systemd/system/gauss-backup.service"* && "$out" == *"systemd/gauss-backup.timer /etc/systemd/system/gauss-backup.timer"* \
  && "$out" == *"systemd/gauss-backup-alert.service /etc/systemd/system/gauss-backup-alert.service"* && "$out" != *"enable --now gauss-backup"* ]]
expect "vps bootstrap installs the backup units without enabling them" $?
U="$D/systemd"; grep -qx 'ConditionPathExists=/etc/gauss/backup/backup.conf' "$U/gauss-backup.service" && grep -qx 'OnFailure=gauss-backup-alert.service' "$U/gauss-backup.service" \
  && grep -q 'backup-all.sh notify-failed' "$U/gauss-backup-alert.service" && ! grep -q 'hub.env' "$U/gauss-backup-alert.service"
expect "[REQ-OPS-022] vps backup unit: skipped until configured, and a failure runs the alert unit at once" $?
[[ "$out" == *"sha256"* || "$out" == *"SHA-256"* ]]; expect "vps downloads of Node and Go are checked against published checksums" $?

# --- bootstrap.sh refuses bad input ---
bash "$B" --repo http://example.com/x.git --dry-run >/dev/null 2>&1; [ $? = 1 ]; expect "vps bootstrap refuses a non-https repo URL" $?
bash "$B" --ref 'main;rm -rf /' --dry-run >/dev/null 2>&1; [ $? = 1 ]; expect "vps bootstrap refuses a git ref with shell characters" $?
bash "$B" --nope >/dev/null 2>&1; [ $? = 1 ]; expect "vps bootstrap refuses an unknown option" $?
bash "$B" --help | grep -c -- '--dry-run' >/dev/null; expect "vps bootstrap --help documents --dry-run" $?
if [ "$(id -u)" != 0 ]; then bash "$B" >/dev/null 2>&1; [ $? = 1 ]; expect "vps bootstrap refuses to run for real without root" $?; fi

# --- confirm-peer.sh ---
bash "$C" laptop >/dev/null 2>&1; [ $? = 1 ]; expect "vps confirm-peer needs a device and a fingerprint" $?
bash "$C" laptop "AAAA BBBB" --dry-run >/dev/null 2>&1; [ $? = 1 ]; expect "vps confirm-peer refuses a short fingerprint" $?
bash "$C" 'Ju dith' "AAAA BBBB CCCC DDDD EEEE" --dry-run >/dev/null 2>&1; [ $? = 1 ]; expect "vps confirm-peer refuses an odd device name" $?
out=$(bash "$C" laptop "aaaa bbbb cccc dddd eeee" --dry-run 2>&1); [ $? = 0 ] && [[ "$out" == *"argo keys trust laptop"* ]]; expect "vps confirm-peer --dry-run accepts a valid fingerprint and changes nothing" $?
has 'MISMATCH: not trusting' "$C" && has 'enable --now argo-relay' "$C"; expect "vps confirm-peer refuses on mismatch and is the only thing that starts the relay" $?
has 'Type yes' "$C"; expect "vps confirm-peer asks for a typed yes before pinning" $?

# --- units ---
! grep -q '0\.0\.0\.0' "$H" "$A" && has 'EnvironmentFile=/etc/gauss/hub.env' "$H"; expect "vps hub unit reads its secrets from /etc/gauss/hub.env, not the unit" $?
has 'PROXY_HOST=127.0.0.1' "$B"; expect "vps hub environment binds the backend to 127.0.0.1" $?
bad=""
for u in "$H" "$A"; do has '^User=gauss' "$u" && has 'NoNewPrivileges=true' "$u" && has 'ProtectSystem=strict' "$u" && has 'MemoryMax=' "$u" || bad=1; done
[ -z "$bad" ]; expect "vps units run as gauss with NoNewPrivileges, ProtectSystem=strict and a memory cap" $?
has 'ExecStart=/usr/local/bin/argo loop' "$A" && has 'keys publish' "$A"; expect "vps relay unit runs argo loop and publishes its key" $?
has '^Requires=gauss-hub.service' "$A"; expect "vps relay unit starts after the hub it uses" $?

# --- no secrets, no weakened TLS anywhere in the kit ---
! grep -rIEn 'tskey-(auth|api|client)-[A-Za-z0-9]{6,}|BEGIN [A-Z ]*PRIVATE KEY' "$D" --exclude=vps-kit.test.sh >/dev/null; expect "vps kit contains no keys or tokens" $?
! grep -rIEn 'curl +(-[A-Za-z]*k|--insecure)|InsecureSkipVerify|NODE_TLS_REJECT_UNAUTHORIZED|--no-check-certificate' "$D" --exclude=vps-kit.test.sh >/dev/null; expect "vps kit never weakens TLS verification" $?
! { grep -hEv '^ *#' "$B" "$C" "$D/migrate-data.sh" | grep -v 'sudo bash' | grep -E 'curl[^|]*\| *(ba)?sh|sudo '; } >/dev/null; expect "vps scripts never pipe a download into a shell or call sudo themselves" $?

# --- migrate-data.sh (GAU-282 data move) ---
M="$D/migrate-data.sh"
REC=age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs7pzvq3
MT=$(mktemp -d); trap 'kill "${HPID:-0}" 2>/dev/null; rm -rf "$MT"' EXIT
mkdir -p "$MT/tmp" "$MT/to"
out=$(TMPDIR="$MT/tmp" bash "$M" send "$REC" josh@gauss-hub --dry-run 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"age -r $REC"* && "$out" == *"scp -o StrictHostKeyChecking=yes"* && "$out" == *"josh@gauss-hub:/var/tmp/gauss-migrate/"* ]] && [ -z "$(ls -A "$MT/tmp")" ]
expect "migrate send --dry-run: plans tar | age to the recipient and scp with StrictHostKeyChecking=yes, writes nothing" $?
[[ "$out" == *"--exclude *.part"* && "$out" == *"auth-backup.sh backup"* && "$out" == *"would refuse if http://127.0.0.1:3001/health answers"* ]]
expect "migrate send --dry-run: auth via auth-backup.sh, bedrock without *.part, refuses while /health answers" $?
out=$(bash "$M" receive-key --dry-run 2>&1); [ $? = 0 ] && [[ "$out" == *"age-keygen -o /etc/gauss/migrate.key"* && "$out" == *"age-keygen -y"* ]]
expect "migrate receive-key --dry-run exits 0 without root and changes nothing" $?
out=$(bash "$M" restore /var/tmp/gauss-migrate/x.tar.age "$(printf 'a%.0s' {1..64})" --dry-run 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"systemctl stop gauss-hub"* && "$out" == *"before-migrate-"* && "$out" == *"systemctl start gauss-hub"* && "$out" == *'"vps"'* ]]
expect "migrate restore --dry-run: verify, stop, move aside, keep device vps, start" $?
out=$(bash "$M" restore /var/tmp/gauss-migrate/x.tar.age "$(printf 'a%.0s' {1..64})" --drop-passkeys --dry-run 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"would delete every passkey row from the incoming sign-in db"* ]] \
  && ! bash "$M" send "$REC" josh@gauss-hub --drop-passkeys --dry-run >/dev/null 2>&1
expect "migrate restore --drop-passkeys --dry-run plans deleting the incoming passkeys; send refuses the option" $?
bad=0
bash "$M" send age1short josh@gauss-hub --dry-run >/dev/null 2>&1 && bad=1
bash "$M" send "AGE1${REC#age1}" josh@gauss-hub --dry-run >/dev/null 2>&1 && bad=1
bash "$M" send "${REC%?}b" josh@gauss-hub --dry-run >/dev/null 2>&1 && bad=1   # b is not bech32
bash "$M" send "$REC" 'josh@host;rm -rf /' --dry-run >/dev/null 2>&1 && bad=1
bash "$M" send "$REC" -oProxyCommand=x --dry-run >/dev/null 2>&1 && bad=1
bash "$M" send "$REC" --dry-run >/dev/null 2>&1 && bad=1
[ $bad = 0 ]; expect "migrate send refuses a bad recipient, an odd ssh target, an option as target and missing arguments" $?
bad=0
bash "$M" restore x.tar.age deadbeef --dry-run >/dev/null 2>&1 && bad=1
bash "$M" restore x.tar "$(printf 'a%.0s' {1..64})" --dry-run >/dev/null 2>&1 && bad=1
bash "$M" nope >/dev/null 2>&1; [ $? = 2 ] || bad=1
[ $bad = 0 ]; expect "migrate restore refuses a short sha256 or a non-.age file; unknown subcommand is usage" $?
if [ "$(id -u)" != 0 ]; then
  env -u GAUSS_MIGRATE_ROOT bash "$M" receive-key >/dev/null 2>&1; a=$?
  env -u GAUSS_MIGRATE_ROOT bash "$M" restore /nonexistent.age "$(printf 'a%.0s' {1..64})" >/dev/null 2>&1; b=$?
  [ $a = 1 ] && [ $b = 1 ]; expect "migrate receive-key and restore refuse to run for real without root" $?
fi
# A throwaway local listener stands in for a running backend.
mkdir -p "$MT/www"; echo ok >"$MT/www/health"
PORT=$((20000 + RANDOM % 20000))
python3 -m http.server --bind 127.0.0.1 --directory "$MT/www" "$PORT" >/dev/null 2>&1 & HPID=$!
for _ in $(seq 1 50); do curl -fsS -m 1 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 0.1; done
AUTHDB="$MT/judith/auth.db"; mkdir -p "$MT/judith/mesh/bundles/judith" "$MT/judith/bedrock/archive" "$MT/judith/commerce"
sqlite3 "$AUTHDB" "CREATE TABLE user(id TEXT, email TEXT, role TEXT); CREATE TABLE session(id TEXT, token TEXT); CREATE TABLE account(id TEXT);
  CREATE TABLE verification(id TEXT); INSERT INTO user VALUES('u1','a@example.invalid','admin'),('u2','b@example.invalid','user');
  INSERT INTO session VALUES('s1','SESSIONTOKENPLAINTEXT'); INSERT INTO account VALUES('a1');
  CREATE TABLE passkey(id TEXT, userId TEXT, publicKey TEXT, credentialID TEXT);
  INSERT INTO passkey VALUES('p1','u1','PASSKEYPUBLICKEY1','PASSKEYCREDID1'),('p2','u1','PASSKEYPUBLICKEY2','PASSKEYCREDID2');" 2>/dev/null
sqlite3 "$MT/judith/commerce/commerce.db" "CREATE TABLE orgs(id TEXT); INSERT INTO orgs VALUES('o1'),('o2'),('o3');" 2>/dev/null
echo '[{"name":"judith","owner":"u1","tokenHash":"h","enrolledAt":"2026-11-01T00:00:00Z"}]' >"$MT/judith/mesh/devices.json"
echo 'ciphertext-bundle' >"$MT/judith/mesh/bundles/judith/b1.bundle"
echo '{"bz_gsm_nT":-3.2}' >"$MT/judith/bedrock/telemetry.jsonl"; echo partial >"$MT/judith/bedrock/telemetry.jsonl.part"
OID=11111111-1111-4111-8111-111111111111; mkdir -p "$MT/judith/commerce/orgs/$OID/ingests/i1" "$MT/judith/commerce/orgs/$OID/tmp/half"
echo 'CLIENTLOGPLAINTEXT' >"$MT/judith/commerce/orgs/$OID/ingests/i1/upload.csv"; echo half >"$MT/judith/commerce/orgs/$OID/tmp/half/upload.csv"
before=$(cd "$MT/judith" && find . -type f -exec shasum {} + | LC_ALL=C sort)
JENV=(AUTH_DB_PATH="$AUTHDB" COMMERCE_DB_PATH="$MT/judith/commerce/commerce.db" MESH_STORE_PATH="$MT/judith/mesh/devices.json"
  MESH_BUNDLE_PATH="$MT/judith/mesh/bundles" GAUSS_BEDROCK_DIR="$MT/judith/bedrock" TMPDIR="$MT/tmp")
out=$(env "${JENV[@]}" GAUSS_MIGRATE_HEALTH_URL="http://127.0.0.1:$PORT/health" bash "$M" send "$REC" --to-dir "$MT/to" 2>&1); rc=$?
[ $rc = 1 ] && [[ "$out" == *"still answers"* ]] && [ -z "$(ls -A "$MT/to")" ] && [ -z "$(ls -A "$MT/tmp")" ]
expect "migrate send refuses while the backend answers /health, before reading anything" $?
# Round trip. Real age when installed; otherwise a pass-through stand-in (then the crypto itself is UNVERIFIED here).
SB="$MT/bin"; mkdir -p "$SB"
if command -v age >/dev/null && command -v age-keygen >/dev/null; then REAL_AGE=1; else REAL_AGE=0
  printf '#!/bin/bash\nif [ "$1" = -y ]; then echo %s; else while [ $# -gt 0 ]; do [ "$1" = -o ] && { echo AGE-SECRET-KEY-STUB >"$2"; shift; }; shift; done; fi\n' "$REC" >"$SB/age-keygen"
  cat >"$SB/age" <<'STUB'
#!/bin/bash
o=""; d=0; in=""; while [ $# -gt 0 ]; do case $1 in -o) o=$2; shift ;; -d) d=1 ;; -i|-r) shift ;; *) in=$1 ;; esac; shift; done
if [ $d = 1 ]; then tail -c +9 "$in" >"$o"; else { printf 'STUBAGE\n'; cat; } >"$o"; fi
STUB
fi
printf '#!/bin/bash\necho "$*" >>"%s/systemctl.log"; [ "$1" = is-active ] && exit 0; exit 0\n' "$MT" >"$SB/systemctl"
chmod +x "$SB"/*
R="$MT/root"; mkdir -p "$R/etc/gauss" "$R/var/lib/gauss/mesh" "$R/var/lib/gauss/auth"
REC_REAL=$(PATH="$SB:$PATH" GAUSS_MIGRATE_ROOT="$R" bash "$M" receive-key 2>/dev/null); rc=$?
[ $rc = 0 ] && { [[ "$REC_REAL" =~ ^age1[a-z0-9]{58}$ ]] || { [ "${#REC_REAL}" = 1959 ] && [[ "$REC_REAL" =~ ^age1pq1[a-z0-9]+$ ]]; }; } && [ "$(ls -l "$R/etc/gauss/migrate.key" | cut -c1-10)" = "-rw-------" ]
expect "migrate receive-key creates a 0600 key and prints only the age1 recipient" $?
{ for k in AUTH_DB_PATH=auth/auth.db COMMERCE_DB_PATH=commerce/commerce.db MESH_STORE_PATH=mesh/devices.json MESH_BUNDLE_PATH=mesh/bundles GAUSS_BEDROCK_DIR=bedrock; do
  echo "${k%%=*}=$R/var/lib/gauss/${k#*=}"; done; echo "BETTER_AUTH_SECRET=NOTPRINTEDSECRET"; } >"$R/etc/gauss/hub.env"
echo '[{"name":"vps","owner":"u9","tokenHash":"v","enrolledAt":"2026-12-01T00:00:00Z"},{"name":"old","owner":"u9","tokenHash":"o","enrolledAt":"2026-12-01T00:00:00Z"}]' >"$R/var/lib/gauss/mesh/devices.json"
echo old-auth >"$R/var/lib/gauss/auth/auth.db"
mkdir -p "$R/var/lib/gauss/commerce/orgs"; echo old-org >"$R/var/lib/gauss/commerce/orgs/old"
out=$(env "${JENV[@]}" PATH="$SB:$PATH" GAUSS_MIGRATE_HEALTH_URL="http://127.0.0.1:1/health" bash "$M" send "$REC_REAL" --to-dir "$MT/to" 2>&1); rc=$?
f=$(ls "$MT/to"); sum=$(printf '%s\n' "$out" | sed -n 's/^sha256: //p')
after=$(cd "$MT/judith" && find . -type f ! -name '*-wal' ! -name '*-shm' -exec shasum {} + | LC_ALL=C sort)
[ $rc = 0 ] && [[ "$f" =~ ^gauss-migrate-[0-9]{8}T[0-9]{6}Z\.tar\.age$ ]] && [ "$(sha256sum "$MT/to/$f" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$MT/to/$f" | cut -d' ' -f1)" = "$sum" ] \
  && [ -z "$(ls -A "$MT/tmp")" ] && [ "$before" = "$after" ]
expect "migrate send: one .age file and its sha256; temp dir gone; Judith's stores unchanged" $?
[[ "$out" == *"auth/auth.db table user rows 2"* && "$out" == *"commerce/commerce.db table orgs rows 3"* && "$out" == *"file mesh/devices.json bytes"* ]] \
  && [[ "$out" != *a@example.invalid* && "$out" != *SESSIONTOKENPLAINTEXT* && "$out" != *telemetry.jsonl.part* ]]
expect "migrate send manifest: names, sizes and row counts only, no contents, no *.part" $?
if [ $REAL_AGE = 1 ]; then ! grep -qa 'example.invalid\|bz_gsm_nT' "$MT/to/$f"; expect "migrate send: the file that leaves is ciphertext (real age)" $?; fi
cp "$R/var/lib/gauss/mesh/devices.json" "$MT/vps-before.json"
out=$(PATH="$SB:$PATH" GAUSS_MIGRATE_ROOT="$R" GAUSS_MIGRATE_HEALTH_URL="http://127.0.0.1:$PORT/health" bash "$M" restore "$MT/to/$f" "$(printf 'b%.0s' {1..64})" 2>&1); rc=$?
[ $rc = 1 ] && [[ "$out" == *"sha256 mismatch"* ]] && [ ! -e "$MT/systemctl.log" ] && cmp -s "$MT/vps-before.json" "$R/var/lib/gauss/mesh/devices.json" \
  && [ -z "$(ls -d "$R"/var/lib/gauss/*.before-migrate-* "$R"/var/lib/gauss/*/*.before-migrate-* 2>/dev/null)" ]
expect "migrate restore: a wrong sha256 leaves the hub untouched (not stopped, nothing moved)" $?
out=$(PATH="$SB:$PATH" GAUSS_MIGRATE_ROOT="$R" GAUSS_MIGRATE_HEALTH_URL="http://127.0.0.1:$PORT/health" bash "$M" restore "$MT/to/$f" "$sum" 2>&1); rc=$?
L="$R/var/lib/gauss"
[ $rc = 0 ] && [ "$(sqlite3 "$L/auth/auth.db" 'SELECT count(*) FROM user;')" = 2 ] && [ "$(sqlite3 "$L/auth/auth.db" 'SELECT count(*) FROM session;')" = 0 ] \
  && [ "$(sqlite3 "$L/commerce/commerce.db" 'SELECT count(*) FROM orgs;')" = 3 ] && [ -f "$L/mesh/bundles/judith/b1.bundle" ] \
  && [ -f "$L/bedrock/telemetry.jsonl" ] && [ ! -e "$L/bedrock/telemetry.jsonl.part" ]
expect "migrate round trip: auth (sessions removed), commerce, mesh bundles and bedrock arrive" $?
cmp -s "$MT/judith/commerce/orgs/$OID/ingests/i1/upload.csv" "$L/commerce/orgs/$OID/ingests/i1/upload.csv" && [ ! -e "$L/commerce/orgs/$OID/tmp" ] \
  && [ "$(cat "$L"/commerce/orgs.before-migrate-*/old)" = old-org ] && [[ "$out" != *CLIENTLOGPLAINTEXT* ]]
expect "[REQ-OPS-054] migrate round trip: client files arrive without half-written uploads, and what they replace is kept aside" $?
ls "$L"/auth/auth.db.before-migrate-* >/dev/null 2>&1 && ls "$L"/mesh/devices.json.before-migrate-* >/dev/null 2>&1 \
  && [ "$(cat "$L"/auth/auth.db.before-migrate-*)" = old-auth ]
expect "migrate restore moves what it replaces aside as .before-migrate-<UTC>, never deletes" $?
node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(a.map(d=>d.name).join(",")==="judith,vps"?0:1)' "$L/mesh/devices.json" \
  && [[ "$out" == *'kept this VPS'* ]]
expect "migrate restore keeps the VPS's own device vps (only that entry) when the incoming store lacks it" $?
[ "$(tr '\n' '|' <"$MT/systemctl.log")" = "is-active --quiet argo-relay|stop gauss-hub|start gauss-hub|start argo-relay|" ] && [ -z "$(find "$L" -mindepth 1 -maxdepth 1 -name '.migrate.*')" ] \
  && [ -z "$(find "$L" -mindepth 1 -type f -perm +077 2>/dev/null || find "$L" -mindepth 1 -type f -perm /077)" ] && [ -z "$(find "$L" -mindepth 1 -type d -perm +077 2>/dev/null || find "$L" -mindepth 1 -type d -perm /077)" ]
expect "migrate restore stops and starts the hub (and the relay it stopped), wipes scratch, files 0600 and dirs 0700" $?
[[ "$out" != *NOTPRINTEDSECRET* && "$out" != *a@example.invalid* ]]; expect "migrate restore never prints hub.env secrets or store contents" $?
[ "$(sqlite3 "$L/auth/auth.db" 'SELECT count(*) FROM passkey;')" = 2 ] && [[ "$out" == *"2 passkey(s) came across"* && "$out" == *"--drop-passkeys"* ]] \
  && [[ "$out" != *PASSKEYCREDID* && "$out" != *PASSKEYPUBLICKEY* ]]
expect "migrate restore without --drop-passkeys keeps passkeys and says when to use --drop-passkeys (counts only)" $?
R2="$MT/root2"; mkdir -p "$R2/etc/gauss" "$R2/var/lib/gauss"; cp -p "$R/etc/gauss/migrate.key" "$R2/etc/gauss/migrate.key"
sed "s#$R/#$R2/#" "$R/etc/gauss/hub.env" >"$R2/etc/gauss/hub.env"
out=$(PATH="$SB:$PATH" GAUSS_MIGRATE_ROOT="$R2" GAUSS_MIGRATE_HEALTH_URL="http://127.0.0.1:$PORT/health" bash "$M" restore "$MT/to/$f" "$sum" --drop-passkeys 2>&1); rc=$?
L2="$R2/var/lib/gauss"
[ $rc = 0 ] && [ "$(sqlite3 "$L2/auth/auth.db" 'SELECT count(*) FROM passkey;')" = 0 ] && [ "$(sqlite3 "$L2/auth/auth.db" 'SELECT count(*) FROM user;')" = 2 ] \
  && [ "$(sqlite3 "$L2/auth/auth.db" 'SELECT count(*) FROM session;')" = 0 ] && [[ "$out" == *"dropped 2 passkey(s)"* ]] \
  && ! grep -aq 'PASSKEYCREDID\|PASSKEYPUBLICKEY' "$L2/auth/auth.db" && [ -z "$(find "$L2" -mindepth 1 -maxdepth 1 -name '.migrate.*')" ]
expect "migrate restore --drop-passkeys deletes every passkey row from the restored sign-in db and keeps the accounts" $?
[ $REAL_AGE = 1 ] || echo "    (age not installed here: round trip used a pass-through stand-in; real encryption UNVERIFIED)"
{ kill "$HPID"; wait "$HPID"; } 2>/dev/null

# --- static checks ---
# --- read-only hub access (gauss-ro, GAU-295) ---
RA="$D/readonly-access.sh"; RC="$D/readonly/gauss-ro-cmd"; RL="$D/readonly/gauss-ro-logs"
rt=$(mktemp -d); ssh-keygen -q -t ed25519 -N '' -C hub-ro-test -f "$rt/k" >/dev/null 2>&1; pub=$(cat "$rt/k.pub")
out=$(bash "$RA" --dry-run install "$pub" 2>&1); rc=$?
[ "$rc" = 0 ] && grep -q 'restrict,from="100.64.0.0/10,fd7a:115c:a1e0::/48",command="/usr/local/sbin/gauss-ro-cmd" ssh-ed25519 ' <<<"$out"
expect "hub read-only key is restricted: tailnet sources only, forced command, no shell or forwarding" $?
grep -q 'gauss-ro ALL=(root) NOPASSWD: /usr/local/sbin/gauss-ro-logs$' <<<"$out" && ! grep -q -i -E 'sshd_config|ufw ' <<<"$out"
expect "hub read-only sudo rule allows only the log helper and the kit never edits sshd_config or the firewall" $?
bad=0
for k in "$(sed 's/ssh-ed25519/ssh-rsa/' "$rt/k.pub")" "command=\"/bin/sh\" $pub" "$pub
$pub" "$(head -1 "$rt/k")" "$pub; id"; do
  bash "$RA" --dry-run install "$k" >/dev/null 2>&1 && bad=1
done
[ "$bad" = 0 ]; expect "hub read-only install refuses non-ed25519 keys, key options, several lines and private key text" $?
rm -rf "$rt"
bad=0
for r in "status; id" "logs 5 && id" '$(id)' "logs 5 6" "health 3" "sh" "status
id" "logs -1" "../bin/sh"; do
  SSH_ORIGINAL_COMMAND="$r" bash "$RC" >/dev/null 2>&1; [ $? = 2 ] || bad=1
done
[ "$bad" = 0 ]; expect "hub read-only command refuses shell syntax, unknown verbs and extra arguments before running anything" $?
out=$(SSH_ORIGINAL_COMMAND=help bash "$RC" 2>/dev/null); grep -q 'status | logs' <<<"$out"; expect "hub read-only command lists its fixed checks" $?
bad=0
for a in "" abc 0 2001 "5 6" "-5"; do bash "$RL" $a >/dev/null 2>&1; [ $? = 2 ] || bad=1; done
[ "$bad" = 0 ]; expect "hub read-only log helper takes exactly one line count from 1 to 2000" $?

if command -v shellcheck >/dev/null; then shellcheck -S warning "$B" "$C" "$D/migrate-data.sh" "$RA" "$RC" "$RL" "$0"; expect "vps scripts are shellcheck-clean" $?
else bash -n "$B" && bash -n "$C" && bash -n "$D/migrate-data.sh" && bash -n "$RA" && bash -n "$RC" && bash -n "$RL" && bash -n "$0"; expect "vps scripts parse (shellcheck not installed here, UNVERIFIED lint)" $?; fi

[ -z "$JUNIT" ] || junit_write vps-kit "$JUNIT"
echo "vps-kit: $pass passed, $failed failed"
[ "$failed" = 0 ]
