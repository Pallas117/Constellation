#!/bin/bash
# Tests for scripts/ops/talos/staging.sh (the Talos staging server). Runs on macOS or Linux with no network,
# no sudo, no Talos and no real systemd: STAGING_HOME, the bare repo and the unit dir are temp dirs, and
# systemctl, loginctl and uname are stubs. Uses --dry-run for setup/update/deploy, so nothing is built.
#   bash scripts/ops/talos/staging.test.sh
#   GAUSS_OPS_JUNIT=<file> also writes a JUnit report.
set -uo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
JUNIT="${GAUSS_OPS_JUNIT:-}"; [ -z "$JUNIT" ] || . "$D/../junit.sh"
S="$D/staging.sh"
T=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/staging-test.XXXXXX")" && pwd -P); trap 'rm -rf "$T"' EXIT
pass=0; failed=0
expect() { # expect <name> <condition-exit-code>
  if [ "$2" = 0 ]; then pass=$((pass + 1)); echo "  ✓ $1"; else failed=$((failed + 1)); echo "  ✗ $1"; printf '%s\n' "rc=${rc:-?}" "${out:-}" | head -25 | sed 's/^/      | /'; fi
  [ -z "$JUNIT" ] || junit_case "$1" "$2"
}
has() { grep -q -- "$1" <<<"$out"; }

mkdir -p "$T/bin" "$T/home"
stub() { printf '#!/bin/bash\n%s\n' "$2" >"$T/bin/$1"; chmod +x "$T/bin/$1"; }
stub systemctl 'echo "systemctl $*" >>"$T_LOG"; case "$*" in *is-active*) echo inactive; exit 3 ;; *MemoryCurrent*) echo "[not set]" ;; esac'
stub loginctl 'echo "${FAKE_LINGER:-yes}"'
stub uname 'echo Linux'
stub fake-ssh 'if [ "$1" = --opts ]; then echo "-o BatchMode=yes"; exit 0; fi; echo "ssh $*" >>"$T_LOG"; exit 1'
export T_LOG="$T/log" PATH="$T/bin:$PATH" HOME="$T/home"
export STAGING_HOME="$T/home/staging" STAGING_REPO="$T/repo.git" STAGING_UNIT_DIR="$T/units" STAGING_NODE_DIR="$T/node/bin" STAGING_SSH=fake-ssh

# A source repo with two commits on main and one on a side branch.
git init -q -b main "$T/src"; g() { git -C "$T/src" -c user.name=t -c user.email=t@example.invalid "$@"; }
echo a >"$T/src/a"; g add a; g commit -qm one; C1=$(g rev-parse HEAD)
echo b >"$T/src/b"; g add b; g commit -qm two; C2=$(g rev-parse HEAD)
g checkout -qb side; echo c >"$T/src/c"; g add c; g commit -qm side; SIDE=$(g rev-parse HEAD); g checkout -q main
git clone -q --bare "$T/src" "$T/repo.git"

echo "staging.sh: units"
out=$(bash "$S" units 2>&1); rc=$?
expect "units prints both units" "$([ $rc = 0 ] && has 'gauss-staging-backend' && has 'vite.js preview'; echo $?)"
expect "backend binds loopback on 3101" "$(has 'PROXY_HOST=127.0.0.1' && has 'PROXY_PORT=3101'; echo $?)"
expect "frontend binds loopback on 8180 and proxies to 3101" "$(has -- '--host 127.0.0.1 --port 8180 --strictPort' && has 'GAUSS_API_TARGET=http://127.0.0.1:3101'; echo $?)"
expect "memory caps 1536M and 512M" "$(has 'MemoryMax=1536M' && has 'MemoryMax=512M'; echo $?)"
expect "Restart=on-failure on both" "$([ "$(grep -c 'Restart=on-failure' <<<"$out")" = 2 ]; echo $?)"
expect "memory replica is off" "$(has 'GAUSS_MEMORY_URL=off'; echo $?)"
expect "no unit binds 0.0.0.0" "$(! has '0.0.0.0'; echo $?)"
expect "secrets come from the 0600 env file, never inline" "$(has "EnvironmentFile=$STAGING_HOME/staging.env" && ! has 'BETTER_AUTH_SECRET'; echo $?)"
expect "staging data dir, not the checkout's .auth.db" "$(has "AUTH_DB_PATH=$STAGING_HOME/data/auth.db"; echo $?)"
out=$(STAGING_BACKEND_PORT=3201 STAGING_WEB_PORT=8280 bash "$S" units 2>&1)
expect "ports can be overridden" "$(has 'PROXY_PORT=3201' && has -- '--port 8280' && has 'GAUSS_API_TARGET=http://127.0.0.1:3201'; echo $?)"

echo "staging.sh: setup --dry-run"
: >"$T_LOG"
out=$(bash "$S" setup "$C2" --dry-run 2>&1); rc=$?
expect "setup dry run succeeds" "$([ $rc = 0 ]; echo $?)"
expect "setup dry run plans clone, env, npm ci, build, migrate, admin, units" "$(has 'git clone' && has 'would create .*staging.env' && has 'npm ci' && has 'vite build' && has 'auth:migrate' && has 'synthetic admin admin@staging.invalid' && has 'would write .*gauss-staging-backend.service'; echo $?)"
expect "setup dry run changes nothing" "$([ ! -e "$STAGING_HOME" ] && [ ! -e "$T/units" ] && ! grep -q . "$T_LOG"; echo $?)"
out=$(FAKE_LINGER=no bash "$S" setup "$C2" --dry-run 2>&1)
expect "missing lingering is reported for the sudo kit" "$(has 'enable-linger'; echo $?)"

echo "staging.sh: update refusals"
out=$(bash "$S" update abc --dry-run 2>&1); rc=$?
expect "short sha refused" "$([ $rc != 0 ] && has 'full 40-character sha'; echo $?)"
out=$(bash "$S" update "$SIDE" --dry-run 2>&1); rc=$?
expect "a commit off main is refused" "$([ $rc != 0 ] && has 'not on main'; echo $?)"
out=$(bash "$S" update 0123456789012345678901234567890123456789 --dry-run 2>&1); rc=$?
expect "an unknown commit is refused" "$([ $rc != 0 ] && has 'is not in'; echo $?)"
out=$(STAGING_REPO="$T/nope.git" bash "$S" update "$C1" --dry-run 2>&1); rc=$?
expect "a missing bare repo is refused" "$([ $rc != 0 ] && has 'no bare repo'; echo $?)"

echo "staging.sh: update --dry-run"
mkdir -p "$STAGING_HOME/state" "$STAGING_HOME/constellation/node_modules" "$T/units"
rmdir "$STAGING_HOME/constellation/node_modules" "$STAGING_HOME/constellation"
git clone -q "$T/repo.git" "$STAGING_HOME/constellation"; mkdir -p "$STAGING_HOME/constellation/node_modules"
echo lockv1 >"$STAGING_HOME/constellation/package-lock.json"
if command -v sha256sum >/dev/null; then h=$(sha256sum "$STAGING_HOME/constellation/package-lock.json" | cut -d' ' -f1); else
  stub sha256sum 'shasum -a 256 "$@"'; h=$(shasum -a 256 "$STAGING_HOME/constellation/package-lock.json" | cut -d' ' -f1); fi
echo "$h" >"$STAGING_HOME/state/lock.sha256"
out=$(bash "$S" update "$C1" --dry-run 2>&1); rc=$?
expect "unchanged package-lock.json skips npm ci" "$([ $rc = 0 ] && has 'npm ci skipped'; echo $?)"
expect "update restarts both units" "$(has 'systemctl --user restart gauss-staging-backend.service gauss-staging-frontend.service'; echo $?)"
echo lockv2 >"$STAGING_HOME/constellation/package-lock.json"
out=$(bash "$S" update "$C1" --dry-run 2>&1)
expect "changed package-lock.json runs npm ci" "$(has 'would run: npm ci'; echo $?)"
# Units already in place and identical (as write_units leaves them): no rewrite, no daemon-reload.
out=$(bash "$S" units)
awk '/^# Gauss STAGING backend/{f="b"} /^# Gauss STAGING frontend/{f="f"} f=="b"{print >"'"$T/units/gauss-staging-backend.service"'"} f=="f"{print >"'"$T/units/gauss-staging-frontend.service"'"}' <<<"$out"
sed -i.bak -e '$d' "$T/units/gauss-staging-backend.service" && rm -f "$T/units/gauss-staging-backend.service.bak" # drop the blank separator line
out=$(bash "$S" update "$C1" --dry-run 2>&1)
expect "identical units: no rewrite, no daemon-reload" "$(! has 'would write' && ! has 'daemon-reload'; echo $?)"
expect "dry run never writes state" "$([ ! -e "$STAGING_HOME/state/deployed" ] && [ ! -e "$STAGING_HOME/staging.env" ]; echo $?)"

echo "staging.sh: status"
echo "$C1 1764700000" >"$STAGING_HOME/state/deployed"
out=$(STAGING_BACKEND_PORT=1 STAGING_WEB_PORT=2 bash "$S" status 2>&1); rc=$?
expect "status is one line with sha, units and codes" "$([ $rc = 0 ] && [ "$(wc -l <<<"$out" | tr -d ' ')" = 1 ] && has "staging ${C1:0:7}" && has 'backend :1 inactive /health down'; echo $?)"

echo "staging.sh: deploy --dry-run (Mac side)"
: >"$T_LOG"
out=$(cd "$T/src" && git update-ref refs/remotes/origin/main "$C2" && bash "$S" deploy "$C2" --dry-run 2>&1); rc=$?
expect "deploy dry run plans push as main and a detached update" "$([ $rc = 0 ] && has "git push .*$C2:refs/heads/main" && has 'setsid nohup'; echo $?)"
out=$(cd "$T/src" && bash "$S" deploy "$SIDE" --dry-run 2>&1); rc=$?
expect "deploy refuses a commit not on origin/main" "$([ $rc != 0 ] && has 'not on origin/main'; echo $?)"

echo "staging.sh: secrets never printed"
mkdir -p "$STAGING_HOME"; printf 'BETTER_AUTH_SECRET=SENTINELSECRET\nSTAGING_ADMIN_PASSWORD=SENTINELPASS\n' >"$STAGING_HOME/staging.env"
out=$(bash "$S" setup "$C2" --dry-run 2>&1; bash "$S" status 2>&1; bash "$S" units 2>&1)
expect "no secret value in any output" "$(! has SENTINEL; echo $?)"
out=$(bash "$S" setup "$C2" --dry-run 2>&1)
expect "an existing env file is kept" "$(has 'already there (kept)'; echo $?)"

echo
echo "staging.sh: $pass passed, $failed failed"
[ -z "$JUNIT" ] || junit_write "$JUNIT" "talos-staging"
[ "$failed" = 0 ]
