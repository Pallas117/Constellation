#!/bin/bash
# gauss-component-install.test.sh: tests for the fleet installer (GAU-265 phase 1). Linux (runuser path is not
# exercised: tests run as an ordinary user with GAUSS_FLEET_TEST_ROOT, so nothing outside a temp dir is touched).
#   bash scripts/ops/fleet/gauss-component-install.test.sh
set -uo pipefail
[ "$(uname -s)" = Linux ] || { echo "gauss-component-install.test.sh: Linux only (skipped)"; exit 0; }
[ "$(id -u)" != 0 ] || { echo "run as an ordinary user"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd); W=$here/gauss-component-install
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0; fail=0
expect() { if [ "$2" = 0 ]; then pass=$((pass + 1)); echo "ok   $1"; else fail=$((fail + 1)); echo "FAIL $1"; fi; }
# Origin: a stand-in runner and a test script that passes unless the commit says FAILTEST.
git init -q --bare "$T/origin.git"; git init -q "$T/src"; mkdir -p "$T/src/scripts/ops/gatebox"
commit() { # commit <runner text> <pass|fail>
  echo "#!/bin/bash
echo $1" >"$T/src/scripts/ops/gatebox/gauss-gate-run"
  if [ "$2" = fail ]; then echo 'exit 1' >"$T/src/scripts/ops/gatebox/gauss-gate-run.test.sh"; else echo 'exit 0' >"$T/src/scripts/ops/gatebox/gauss-gate-run.test.sh"; fi
  (cd "$T/src" && git add -A && git -c user.email=t@t -c user.name=t commit -qm "$1" && git push -q "$T/origin.git" HEAD:refs/heads/main)
}
R=$T/root; mkdir -p "$R"
w() { GAUSS_FLEET_TEST_ROOT=$R GAUSS_FLEET_TEST_ORIGIN=$T/origin.git bash "$W" "$@"; }
D=$R/usr/local/bin/gauss-gate-run
commit v1 pass

# F1-F3: refusals before any work.
out=$(w shell 2>&1); [ $? = 64 ] && [[ "$out" == "component not allowed: shell"* ]] && [ ! -e "$D" ]; expect "F1 unknown component refused (64), nothing installed" $?
out=$(w gate-runner --force 2>&1); [ $? = 64 ] && [[ "$out" == "option not allowed: --force" ]]; expect "F2 unknown option refused (64)" $?
out=$(env -u GAUSS_FLEET_TEST_ROOT bash "$W" gate-runner 2>&1); [ $? = 77 ]; expect "F3 not root and no test root: refused (77)" $?
out=$(w gate-runner --check extra 2>&1); [ $? = 64 ]; expect "F3b extra arguments refused (64)" $?

# F4: --check on a device with nothing installed reports an update and changes nothing.
w gate-runner --check >/dev/null 2>&1; rc=$?; [ $rc = 10 ] && [ ! -e "$D" ]; expect "F4 --check: update waiting (10), nothing written" $?

# F5: first install = origin/main's file, no backup, one log line.
w gate-runner >/dev/null 2>&1 && grep -qx 'echo v1' "$D" && [ -x "$D" ] && ! ls "$D".bak-* >/dev/null 2>&1 && grep -q 'gate-runner installed main' "$R/gauss-fleet.log"
expect "F5 first install: main's file installed, executable, logged" $?
w gate-runner --check >/dev/null 2>&1; [ $? = 0 ]; expect "F6 --check after install: up to date (0)" $?

# F7: update keeps a dated backup of the old file.
commit v2 pass; sleep 1
w gate-runner >/dev/null 2>&1 && grep -qx 'echo v2' "$D" && grep -qx 'echo v1' "$(ls "$R"/var/lib/gauss-fleet/backups/gauss-gate-run.* | sed -n 1p)" && ! ls "$D".bak-* >/dev/null 2>&1
expect "F7 update: new file installed, old one kept in the root-only backups dir (not on PATH)" $?

# F8: a commit whose tests fail installs nothing.
commit v3 fail; w gate-runner >/dev/null 2>&1; rc=$?
[ $rc = 1 ] && grep -qx 'echo v2' "$D" && grep -q 'tests FAILED' "$R/gauss-fleet.log"; expect "F8 failing tests: exit 1, installed file unchanged" $?

# F9: only main counts: a branch with other content is ignored.
(cd "$T/src" && git checkout -q -b evil && echo 'echo EVIL' >scripts/ops/gatebox/gauss-gate-run && echo 'exit 0' >scripts/ops/gatebox/gauss-gate-run.test.sh && git add -A && git -c user.email=t@t -c user.name=t commit -qm evil && git push -q "$T/origin.git" evil && git checkout -q -)
commit v4 pass; w gate-runner >/dev/null 2>&1; grep -qx 'echo v4' "$D" && ! grep -q EVIL "$D"; expect "F9 only origin/main is installed, never another branch" $?

# F10: the installer never reads the caller's checkout: a tampered local copy has no effect.
mkdir -p "$T/fake/scripts/ops/gatebox"; echo 'echo TAMPERED' >"$T/fake/scripts/ops/gatebox/gauss-gate-run"
(cd "$T/fake" && w gate-runner >/dev/null 2>&1); grep -qx 'echo v4' "$D"; expect "F10 a tampered local checkout is never installed" $?

# F11: no reboot, service restart, package change or network beyond git in the installer.
! grep -vE '^\s*#' "$W" | grep -Ec '\b(reboot|shutdown|systemctl|apt|apt-get|dpkg|curl|wget)\b' >/dev/null; expect "F11 no reboot/systemctl/apt/curl in the installer" $?

# F12: a symlink on main is refused before anything is extracted or installed (review of #379).
(cd "$T/src" && rm scripts/ops/gatebox/gauss-gate-run && ln -s /etc/passwd scripts/ops/gatebox/gauss-gate-run && git add -A && git -c user.email=t@t -c user.name=t commit -qm link && git push -q "$T/origin.git" HEAD:refs/heads/main)
w gate-runner >/dev/null 2>&1; rc=$?; [ $rc = 65 ] && grep -qx 'echo v4' "$D" && grep -q 'not a regular file' "$R/gauss-fleet.log"; expect "F12 a symlink on main is refused (65), installed file unchanged" $?
# F13: the caller must not be root (here: SUDO_USER=root is refused before any work).
out=$(SUDO_USER=root w gate-runner 2>&1); [ $? = 64 ]; expect "F13 a root caller is refused (64)" $?

echo "gauss-component-install: $pass passed, $fail failed"
[ "$fail" = 0 ]
