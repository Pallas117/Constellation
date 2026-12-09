#!/bin/bash
# Tests for the VPS kit (scripts/ops/vps). Nothing here installs, enrols or touches a network:
# bootstrap.sh and confirm-peer.sh are run with --dry-run or with bad input, and the unit files
# and scripts are checked as text.
#   bash scripts/ops/vps/vps-kit.test.sh      (part of the ops tests)
#   GAUSS_OPS_JUNIT=<file> also writes a JUnit report, one case per expect, named as the expect.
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
! printf '%s\n' "$out" | grep -E 'tailscale (serve|funnel)' | grep -qE 'funnel|0\.0\.0\.0'; expect "vps never uses Funnel or a public bind" $?

# --- Tailscale with no key (recommended path) ---
out_nokey=$(env -u TS_AUTHKEY bash "$B" --dry-run 2>&1); rc=$?
[ "$rc" = 0 ] && [[ "$out_nokey" == *"timeout 600 tailscale up --hostname=gauss-hub --accept-dns=false"* ]]; expect "vps bootstrap with no key logs in by URL and waits up to 10 min" $?
[[ "$out_nokey" != *"--auth-key"* ]]; expect "vps bootstrap with no key passes no auth key at all" $?
has 'tailscale ip -4 >/dev/null 2>&1 \\' "$B" && has 'login was not approved' "$B"; expect "vps bootstrap checks the tailnet answers after the login and says clearly when it did not" $?

# --- Node pinned, clone ownership, hub.env ---
[ "$(tr -d '[:space:]' < "$D/node-version")" = 26.13.0 ]; expect "vps Node version is pinned to 26.13.0 (Judith's) in node-version" $?
[[ "$out" == *"node-v26.13.0-linux-"*"https://nodejs.org/dist/v26.13.0/"* ]] && ! has 'latest-v' "$B"; expect "vps bootstrap fetches exactly the pinned Node from nodejs.org/dist/v<version>" $?
has 'TODO(GAU-282 follow-up): also verify SHASUMS256.txt.sig' "$B"; expect "vps Node signature check is a named follow-up until a keyring is pinned" $?
has 'chown -R "$SVC_USER:$SVC_USER" "$SRC"' "$B" && has 'fetch --unshallow' "$B"; expect "vps bootstrap hands a root-owned clone to gauss and deepens a shallow one" $?
[[ "$out" == *"chown -R gauss:gauss /opt/gauss/src"* ]]; expect "vps bootstrap --dry-run says what it does with a cloud-init clone" $?
! sed -n '/^\*\*C\./,/^\*\*D\./p' "$D/README.md" | grep -q 'git clone'; expect "vps README step C has no manual git clone" $?
for k in PASSKEY_RP_ID=gauss-hub.TAILNET.ts.net PASSKEY_ORIGINS=https://gauss-hub.TAILNET.ts.net AUTH_DB_PATH=/var/lib/gauss/auth/auth.db \
  COMMERCE_DB_PATH=/var/lib/gauss/commerce/commerce.db GAUSS_BEDROCK_DIR=/var/lib/gauss/bedrock NODE_ENV=production; do
  [[ "$out" == *"$k"* ]] || { echo "    missing $k"; false; }
done; expect "vps hub.env sets production, passkeys for the tailnet name and data paths under /var/lib/gauss" $?
[[ "$out" == *"install -d -m 0700 -o gauss -g gauss /var/lib/gauss"* ]]; expect "vps data folders are 0700 and owned by gauss" $?
[[ "$out" == *" sqlite3 age "* ]]; expect "vps bootstrap installs sqlite3 and age for the data move" $?
! grep -v '^ *#' "$B" | grep -q 'auth:migrate'; expect "vps bootstrap never creates an auth database inside the checkout" $?
[[ "$out" == *"ufw default deny incoming"* && "$out" == *"ufw allow in on tailscale0"* ]]; expect "vps firewall denies incoming except on tailscale0" $?
fw=$(printf '%s\n' "$out" | grep -n 'ufw --force enable' | cut -d: -f1); sv=$(printf '%s\n' "$out" | grep -n 'tailscale serve' | tail -n1 | cut -d: -f1)
[ -n "$fw" ] && [ -n "$sv" ] && [ "$fw" -gt "$sv" ]; expect "vps firewall is enabled last, after the tailnet exposure works" $?
[[ "$out" == *"unattended-upgrades"* && "$out" == *"20auto-upgrades"* ]]; expect "vps unattended security upgrades are installed and switched on" $?
[[ "$out" == *"useradd --system"*"/usr/sbin/nologin gauss"* ]]; expect "vps services run as a non-login system user" $?
[[ "$out" != *"enable --now argo-relay"* ]]; expect "vps bootstrap leaves the Argo relay stopped until fingerprints are confirmed" $?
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
! { grep -hEv '^ *#' "$B" "$C" | grep -v 'sudo bash' | grep -E 'curl[^|]*\| *(ba)?sh|sudo '; } >/dev/null; expect "vps scripts never pipe a download into a shell or call sudo themselves" $?

# --- static checks ---
if command -v shellcheck >/dev/null; then shellcheck -S warning "$B" "$C" "$0"; expect "vps scripts are shellcheck-clean" $?
else bash -n "$B" && bash -n "$C" && bash -n "$0"; expect "vps scripts parse (shellcheck not installed here, UNVERIFIED lint)" $?; fi

[ -z "$JUNIT" ] || junit_write vps-kit "$JUNIT"
echo "vps-kit: $pass passed, $failed failed"
[ "$failed" = 0 ]
