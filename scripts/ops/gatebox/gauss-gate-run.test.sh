#!/bin/bash
# gauss-gate-run.test.sh: tests for the gate user's forced command (gauss-gate-run v4). Linux only: it needs
# /proc, flock, setsid and GNU coreutils, so it runs on the gate box (install-gate-run.sh runs it before it
# installs) or any Linux host, as an ordinary user, in a temp dir. Elsewhere it says "skipped" and exits 0.
# npm and node are stubs; the "GitHub" mirror is a local bare repo. Nothing leaves the machine.
#   bash scripts/ops/gatebox/gauss-gate-run.test.sh
set -uo pipefail
[ "$(uname -s)" = Linux ] || { echo "gauss-gate-run.test.sh: Linux only (skipped)"; exit 0; }
for t in flock setsid timeout git awk; do command -v "$t" >/dev/null || { echo "gauss-gate-run.test.sh: no $t (skipped)"; exit 0; }; done
here=$(cd "$(dirname "$0")" && pwd); RUN=$here/gauss-gate-run
T=$(mktemp -d); H=$T/home; mkdir -p "$H" "$T/bin"
cleanup() { local p; for p in "$H"/jobs/*/pid; do [ -f "$p" ] && pkill -9 -s "$(cat "$p")" 2>/dev/null; done; pkill -9 -f "$T/bin/npm" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
pass=0; fail=0
expect() { if [ "$2" = 0 ]; then pass=$((pass + 1)); echo "ok   $1"; else fail=$((fail + 1)); echo "FAIL $1"; fi; }

# Origin with two commits.
git init -q --bare "$T/origin.git"; git init -q "$T/src"
(cd "$T/src" && git config user.email t@t && git config user.name t && echo a >f && git add f && git commit -qm a && git push -q "$T/origin.git" HEAD:refs/heads/main)
A=$(git -C "$T/src" rev-parse HEAD)
(cd "$T/src" && echo b >f && git commit -qam b && git push -q "$T/origin.git" HEAD:refs/heads/main)
B=$(git -C "$T/src" rev-parse HEAD)
export STUBLOG=$T/npm.log MODEFILE=$T/mode OPSSLEEP=$T/opssleep; : >"$STUBLOG"
cat >"$T/bin/npm" <<'EOF'
#!/bin/bash
id=$(basename "$(dirname "$PWD")")
echo "$(date +%s%N) $id start $* @$PWD" >>"$STUBLOG"
echo "tmpmode $(stat -c %a "$TMPDIR" 2>/dev/null) $(stat -c %a "$PWD" 2>/dev/null)" >>"$STUBLOG"
mode=$(cat "$MODEFILE" 2>/dev/null || echo pass); rc=0
if [ "$1" = test ]; then
  case "$mode" in
    fail) echo "✖ failing tests:"; rc=1 ;;
    hang) sleep 1000 ;;
    stray) setsid sleep 3001 & ;;
    slow*) sleep "${mode#slow }" ;;
    big) awk 'BEGIN { for (i = 1; i <= 50000; i++) printf "line %d xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n", i }' ;;
  esac
fi
[ "$1 $2" = "run test:ops" ] && [ "$mode" = opsfail ] && rc=1
[ "$1 $2" = "run test:ops" ] && [ -s "$OPSSLEEP" ] && sleep "$(cat "$OPSSLEEP")"
[ "$1 $2" = "run test:ui:gate" ] && [ "$mode" = uifail ] && rc=1
# 16 Dec (review of #437): the UI gate and the VCRM need the packages npm ci installed; Node finds node_modules in the
# folder or a parent, so a checkout with neither can't run them (playwright: not found, rc 127).
[ "$1" = ci ] && mkdir -p node_modules
if [ "$1 $2" = "run test:ui:gate" ] || [ "$1 $2" = "run verify" ]; then
  p=$PWD; while [ ! -d "$p/node_modules" ] && [ "$p" != / ]; do p=$(dirname "$p"); done
  [ -d "$p/node_modules" ] || { echo "sh: 1: playwright: not found"; echo "$(date +%s%N) $id end $* (127)" >>"$STUBLOG"; exit 127; }
fi
echo "$(date +%s%N) $id end $*" >>"$STUBLOG"
exit $rc
EOF
printf '#!/bin/bash\necho v26.0.0-test\n' >"$T/bin/node"; chmod +x "$T/bin/npm" "$T/bin/node"
# go and plutil stubs, so the ops step (and v4 full) can run on any Linux host.
printf '#!/bin/bash\nexit 0\n' >"$T/bin/go"; cp "$T/bin/go" "$T/bin/plutil"; chmod +x "$T/bin/go" "$T/bin/plutil"
# v4 full: the browser dir must exist and be read-only for the gate user (here: this user).
mkdir -p "$T/pw" "$T/pw-rw"; chmod 555 "$T/pw"
mode() { echo "$1" >"$MODEFILE"; }

# gr <request words>: one request as sshd would pass it (SSH_ORIGINAL_COMMAND), outside SSH so overrides apply.
gr() {
  env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY GAUSS_GATE_TEST_HOME="$H" GAUSS_GATE_TEST_ORIGIN="${ORIGIN:-$T/origin.git}" \
    GAUSS_GATE_TEST_PATH="$T/bin" GAUSS_GATE_TEST_NAP=0 GAUSS_GATE_TEST_JOB_S="${JOB_S:-60}" GAUSS_GATE_TEST_MIN_DISK_G="${MIN_DISK:-0}" \
    GAUSS_GATE_TEST_KEEP_N="${KEEP_N:-100}" GAUSS_GATE_TEST_LOG_HEAD="${LOG_HEAD:-6291456}" GAUSS_GATE_TEST_PW_DIR="${PW:-$T/pw}" SSH_ORIGINAL_COMMAND="$*" bash "$RUN"
}
R=Pallas117/Constellation
st() { gr status "$@" | awk '{print $3}'; }
wait_state() { # wait_state <want> <sha> [ops]: up to 30 s
  local i; for i in $(seq 1 60); do [ "$(st "${@:2}")" = "$1" ] && return 0; sleep 0.5; done; return 1
}
starts() { grep -c " $1 start ci" "$STUBLOG"; }
drop() { kill -9 "$1" 2>/dev/null; wait "$1" 2>/dev/null; } # drop <client pid>: the SSH connection drops

# T1/T2: a cut connection does not end the job; reconnecting attaches; it runs once.
mode "slow 4"
gr $R "$A" >"$T/o1" 2>&1 & c=$!
wait_state running "$A"; sleep 0.5; drop "$c"
[ "$(st "$A")" = running ]; expect "T1 job keeps running after its SSH client is killed" $?
gr $R "$A" >"$T/o2" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "^gates rc=0 in .* s on $A\$" "$T/o2" && grep -q "^gates on $R@$A" "$T/o2" && [ "$(starts "$A")" = 1 ]
expect "T2 reconnect attaches, prints the whole log and the pass line, npm ran once" $?
gr status "$A" | grep -Ec "^job $A done rc=0 secs=[0-9]+ log=[0-9]+\$" >/dev/null; expect "T2 status says done rc=0" $?

# T3: a finished job is not run again (same or no token); a new token reruns it and keeps the old run.
gr $R "$A" >"$T/o3" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "^gates rc=0 " "$T/o3" && [ "$(starts "$A")" = 1 ]; expect "T3 resubmit after done: stored result, no rerun" $?
mode pass; gr $R "$A" run=aaaaaaaa >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && [ "$(starts "$A")" = 2 ] && ls -d "$H/jobs/$A".[0-9]* >/dev/null 2>&1; expect "T3 new run token reruns, old run kept beside it" $?
gr $R "$A" run=aaaaaaaa >/dev/null 2>&1; [ "$(starts "$A")" = 2 ]; expect "T3 same token again: no rerun" $?

# T4: one heavy job at a time.
mode "slow 2"
gr $R "$A" run=bbbbbbbb >/dev/null 2>&1 & p1=$!; sleep 0.3
gr $R "$B" >/dev/null 2>&1 & p2=$!
wait "$p1" "$p2"
awk -v a="$A" -v b="$B" '$2==a{if(!as)as=$1; ae=$1} $2==b{if(!bs)bs=$1; be=$1} END{exit !(be<as || ae<bs)}' <(grep -E " ($A|$B) " "$STUBLOG" | tail -n 16)
expect "T4 two commits never run at the same time" $?

# T5: a lost job is restarted twice, then given up (rc 75), and its log stays.
mode hang
kill_job() { local p; p=$(cat "$H/jobs/$B-ops/pid"); pkill -9 -s "$p" 2>/dev/null; sleep 0.5; }
gr $R "$B" ops >/dev/null 2>&1 & c=$!; wait_state running "$B" ops; drop "$c"; kill_job
[ "$(st "$B" ops)" = lost ]; expect "T5 a killed job shows as lost" $?
for n in 1 2; do
  gr $R "$B" ops >/dev/null 2>&1 & c=$!; wait_state running "$B" ops; drop "$c"; kill_job
  grep -q "restart $n of 2" "$H/jobs/$B-ops/log"; expect "T5 restart $n of 2 logged" $?
done
gr $R "$B" ops >"$T/o5" 2>&1; rc=$?
[ "$rc" = 75 ] && [ "$(st "$B" ops)" = gaveup ] && grep -q "giving up" "$H/jobs/$B-ops/log" && grep -q "^gates on $R@$B" "$H/jobs/$B-ops/log"
expect "T5 third loss: gave up with rc 75, log kept" $?

# T6: a hung test hits the time limit: rc 124, recorded, nothing left running.
mode hang; JOB_S=3 gr $R "$A" run=cccccccc >"$T/o6" 2>&1; rc=$?
sleep 1
[ "$rc" = 124 ] && grep -q "^gates rc=124 in .* s on $A (time limit 3 s)" "$T/o6" && gr status "$A" | grep -c "done rc=124" >/dev/null \
  && ! pgrep -f "sleep 1000" -s "$(cat "$H/jobs/$A/pid")" >/dev/null && [ ! -d "$H/jobs/$A/work" ]
expect "T6 time limit: rc 124 recorded, processes stopped, work tree removed, log kept" $?

# T7: a huge log is capped, keeping its end and the result line.
mode big; LOG_HEAD=100000 gr $R "$A" run=dddddddd >/dev/null 2>&1; rc=$?
sz=$(stat -c %s "$H/jobs/$A/log")
[ "$rc" = 0 ] && [ "$sz" -lt 400000 ] && grep -q "log capped at 100000 bytes" "$H/jobs/$A/log" && grep -q "^line 50000 " "$H/jobs/$A/log" \
  && tail -3 "$H/jobs/$A/log" | grep -c "^gates rc=0 " >/dev/null
expect "T7 log capped ($sz bytes): head, last lines and result kept" $?

# T8: retention removes only old finished jobs beyond the newest N, and v2's leftover trees.
old() { mkdir -p "$H/jobs/$1"; echo "$2" >"$H/jobs/$1/state"; echo 999999 >"$H/jobs/$1/pid"; touch -d '20 days ago' "$H/jobs/$1/state"; }
o1=$(printf '1%.0s' {1..40}); o2=$(printf '2%.0s' {1..40}); o3=$(printf '3%.0s' {1..40}); o4=$(printf '4%.0s' {1..40})
old "$o1" done; old "$o2" running; old "$o3" queued; old "$o4" gaveup; mkdir -p "$H/work.ABCDEF"
mode pass; KEEP_N=1 gr $R "$B" run=eeeeeeee >/dev/null 2>&1
[ ! -d "$H/jobs/$o1" ] && [ ! -d "$H/jobs/$o4" ] && [ -d "$H/jobs/$o2" ] && [ -d "$H/jobs/$o3" ] && [ -d "$H/jobs/$B" ] && [ ! -d "$H/work.ABCDEF" ]
expect "T8 retention: old done/gaveup removed; running, queued (lost) and new kept; v2 trees removed" $?

# T9: only the allowlisted requests run; nothing else creates a job.
n0=$(ls "$H/jobs" | wc -l)
bad() { local out rc; out=$(gr "$1" 2>&1); rc=$?; [ "$rc" = 64 ] && [[ "$out" == *"$2"* ]]; expect "T9 refused: $1" $?; }
bad 'id; echo SHELL' 'repo not allowed: id;'
bad "__job $A $A -" 'repo not allowed: __job'
bad "Other/Repo $A" 'repo not allowed: Other/Repo'
bad "$R abc" 'need a full 40-char sha'
bad "$R $A bogus" 'option not allowed: bogus'
bad "$R $A ops run=zz" 'option not allowed: run=zz'
bad "$R $A ops run=abcdef12 extra" 'too many words'
bad "status $A;rm" 'need a full 40-char sha'
bad "status $A ops x" 'too many words'
bad "$R $A full run=zz" 'option not allowed: run=zz'
bad "status $A full x" 'too many words'
bad "$R $A ops full" 'option not allowed: full'
bad 'log ../../etc/passwd' 'need a full 40-char sha'
bad "log $A 1234567" 'line count must be a number'
bad "log $A *" 'line count must be a number'
bad 'ping now' 'ping takes no arguments'
bad '' 'repo not allowed: '
out=$(env -u SSH_CONNECTION GAUSS_GATE_TEST_HOME="$H" SSH_ORIGINAL_COMMAND="" bash "$RUN" __job "$A" "$A" - 2>&1); rc=$?
[ "$rc" = 64 ]; expect "T9 __job via argv is refused while SSH_ORIGINAL_COMMAND is set (even empty)" $?
[ "$(ls "$H/jobs" | wc -l)" = "$n0" ]; expect "T9 no refused request created a job" $?
[ "$(gr log "$A" 5000 | wc -l)" -le 2000 ] && [ "$(gr log "$A" 3 | wc -l)" = 3 ]; expect "T9 log line count is clamped to 2000" $?

# T10: readiness (T8 left a "running" state file whose runner is gone: not reported as the current job).
out=$(gr ping); rc=$?; [ "$rc" = 0 ] && [[ "$out" == "ready v4 node=v26.0.0-test disk_free="*" lock=free job=-" ]]; expect "T10 ping: ready ($out)" $?
out=$(MIN_DISK=999999 gr ping); rc=$?; [ "$rc" = 75 ] && [[ "$out" == "not-ready v4 low-disk "* ]]; expect "T10 ping: not ready on low disk" $?

# T11: infrastructure failures are kept but retried on the next request.
mode pass; ORIGIN=$T/missing.git
Hs=$H; H=$T/home2; mkdir -p "$H"
gr $R "$A" >/dev/null 2>&1; rc=$?
[ "$rc" = 69 ] && [ "$(st "$A")" = error ] && grep -q "fetch failed after 3 tries" "$H/jobs/$A/log"; expect "T11 fetch fails 3 times: rc 69, state error, logged" $?
ORIGIN=$T/origin.git gr $R "$A" >/dev/null 2>&1; rc=$?; [ "$rc" = 0 ] && ls -d "$H/jobs/$A".[0-9]* >/dev/null; expect "T11 the next request reruns it, keeping the failed run" $?
gr $R "$(printf 'f%.0s' {1..40})" >/dev/null 2>&1; [ "$?" = 65 ]; expect "T11 a commit not in the mirror: rc 65" $?
H=$Hs; ORIGIN=$T/origin.git

# T13: a failing commit: nonzero exit recorded, returned again on reconnect without a rerun.
mode fail; gr $R "$B" run=ffffffff >"$T/o13" 2>&1; rc=$?
n13=$(starts "$B"); gr $R "$B" run=ffffffff >/dev/null 2>&1; rc2=$?
[ "$rc" = 1 ] && [ "$rc2" = 1 ] && [ "$(starts "$B")" = "$n13" ] && grep -q "^gates rc=1 in .* s on $B\$" "$T/o13" && gr status "$B" | grep -c "done rc=1" >/dev/null
expect "T13 nonzero exit: rc 1 recorded and returned again on reconnect, no rerun" $?

# T14: after a lost connection, status and log are read back without attaching.
mode "slow 3"; gr $R "$A" run=abababab >/dev/null 2>&1 & c=$!
wait_state running "$A"; drop "$c"; wait_state done "$A"
gr status "$A" | grep -Ec "^job $A done rc=0 secs=[0-9]+ log=[0-9]+\$" >/dev/null && gr log "$A" 3 | grep -c "^gates rc=0 in .* s on $A\$" >/dev/null && gr log "$A" 3 | grep -c "job $A ended rc=0" >/dev/null
expect "T14 status and log read back after the connection was cut" $?
du=$(du -sk "$H/jobs" | cut -f1); [ "$du" -lt 2048 ]; expect "T14 disk use of all job records after these runs: ${du} KB (< 2 MB; work trees removed)" $?

# T12: nothing here reboots, shuts down, or calls sudo/systemctl (code lines, not comments).
! grep -vE '^\s*#' "$RUN" | grep -Ec '\b(reboot|shutdown|poweroff|halt|sudo|systemctl)\b' >/dev/null; expect "T12 no reboot/shutdown/sudo/systemctl" $?

# T15: a process the tests leave behind (setsid, holding the log pipe and the lock) does not keep the job
# running or stall the next one: the job ends it and finishes (review of 017dcf8, 2 Dec 2026).
(cd "$T/src" && echo c >f && git commit -qam c && git push -q "$T/origin.git" HEAD:refs/heads/main)
C=$(git -C "$T/src" rev-parse HEAD); mode stray
gr $R "$C" >/dev/null 2>&1 & c=$!
wait_state done "$C" && ! pgrep -u "$(id -u)" -f "sleep 3001" >/dev/null; expect "T15 a leftover test process is ended and the job finishes" $?
drop "$c"; pkill -9 -f "sleep 3001" 2>/dev/null; mode pass

# T16 (v4 full, GAU-278): ops, then the UI tests, then the VCRM, in that order, with a read-only browser dir;
# skipped (never installs) without one; a UI failure stops it before the VCRM; an ops failure skips it.
newc() { (cd "$T/src" && echo "$1" >f && git commit -qam "$1" && git push -q "$T/origin.git" HEAD:refs/heads/main); git -C "$T/src" rev-parse HEAD; }
D=$(newc d); Dt=$(git -C "$T/src" rev-parse "$D^{tree}"); mode pass; : >"$STUBLOG"
gr $R "$D" full >"$T/o16" 2>&1; rc=$?
order=$(grep -oE 'start run (test:ops|test:ui:gate|verify)' "$STUBLOG" | awk '{print $3}' | tr '\n' ' ')
[ "$rc" = 0 ] && grep -q "^ops rc=0 in .* s on $D\$" "$T/o16" && grep -q "^full rc=0 in .* s on $D tree=$Dt\$" "$T/o16" && [ "$order" = "test:ops test:ui:gate verify " ]
expect "T16 full: ops, UI, VCRM in order; 'full rc=0 ... tree=' names the exact tree ($order)" $?
gr status "$D" full | grep -Ec "^job $D-full done rc=0 " >/dev/null && grep -q "^full rc=0 " "$H/jobs/$D-full/result"
expect "T16 full has its own durable job record and result line" $?
E=$(newc e); : >"$STUBLOG"; PW=$T/pw-rw gr $R "$E" full >"$T/o16b" 2>&1
grep -q "^full skipped: no read-only browser dir at $T/pw-rw\$" "$T/o16b" && ! grep -q "test:ui:gate" "$STUBLOG"
expect "T16 a writable (or missing) browser dir: full skipped, no UI run, nothing installed" $?
F=$(newc f); : >"$STUBLOG"; mode uifail; gr $R "$F" full >"$T/o16c" 2>&1
grep -q "^full rc=1 in .* s on $F tree=" "$T/o16c" && ! grep -q "start run verify" "$STUBLOG"
expect "T16 a UI failure: full rc=1 and the VCRM step is not run" $?
G=$(newc g); : >"$STUBLOG"; mode opsfail; gr $R "$G" full >"$T/o16d" 2>&1
grep -q "^ops rc=1 " "$T/o16d" && grep -q "^full skipped: ops did not pass\$" "$T/o16d" && ! grep -q "test:ui:gate" "$STUBLOG"
expect "T16 an ops failure: full skipped" $?
mode pass
! grep -vE '^\s*#' "$RUN" | grep -Ec 'playwright install|npx playwright' >/dev/null; expect "T16 the runner never installs browsers" $?

# T17 (GAU-270 hardening): the job's TMPDIR is private (0700) even when the caller's umask is 002.
H2=$(newc h); : >"$STUBLOG"; (umask 002; gr $R "$H2" >/dev/null 2>&1)
modes=$(grep -m1 '^tmpmode ' "$STUBLOG")
[ "${modes%% *}" = tmpmode ] && [ "$(echo "$modes" | awk '{print $2}')" = 700 ]; expect "T17 the job's TMPDIR is mode 0700 under umask 002 ($modes)" $?

# T18 (VC-003, 12 Dec 2026): only commits on a branch of the repo are gated. A commit reachable only from
# refs/pull/N/head (a fork's PR) is "not on GitHub" (65), even when an older mirror already holds that ref;
# a same-repo PR head (a branch) still runs.
side() { # side <word> <ref>: a commit on top of the source's HEAD, pushed only to <ref>; the source goes back
  local base c; base=$(git -C "$T/src" rev-parse HEAD)
  c=$(cd "$T/src" && echo "$1" >f && git commit -qam "$1" && git rev-parse HEAD) && git -C "$T/src" push -q "$T/origin.git" "$c:$2"
  git -C "$T/src" reset -q --hard "$base"; echo "$c"
}
P=$(side fork-only refs/pull/7/head)
: >"$STUBLOG"; gr $R "$P" >"$T/o18" 2>&1; rc=$?
[ "$rc" = 65 ] && grep -q "^sha not on GitHub: $P\$" "$T/o18" && ! grep -q " start ci" "$STUBLOG"; expect "T18 a commit only on refs/pull/7/head: rc 65, nothing run (rc=$rc)" $?
M=$H/mirror/Pallas117_Constellation.git; git -C "$M" fetch -q origin "+refs/pull/7/head:refs/pull/7/head" 2>/dev/null
: >"$STUBLOG"; gr $R "$P" run=18181818 >"$T/o18b" 2>&1; rc=$?
[ "$rc" = 65 ] && ! grep -q " start ci" "$STUBLOG"; expect "T18 an old mirror that already holds refs/pull/7/head: still rc 65 (rc=$rc)" $?
S=$(side samerepo refs/heads/samerepo)
gr $R "$S" >"$T/o18c" 2>&1; rc=$?; [ "$rc" = 0 ] && grep -q "^gates rc=0 in .* s on $S\$" "$T/o18c"; expect "T18 a same-repo PR branch head still runs (rc=$rc)" $?

# T19 (15 Dec 2026, train speed): the ops tests run WHILE the gates do, in their own checkout beside the work
# tree (never inside it, where the linter would read it); the result lines are unchanged; a gate failure stops them.
I=$(newc i); : >"$STUBLOG"; mode "slow 3"; echo 2 >"$OPSSLEEP"; t0=$SECONDS
gr $R "$I" ops >"$T/o19" 2>&1; rc=$?; el=$((SECONDS - t0))
ops_start=$(awk '/ start run test:ops /{print $1; exit}' "$STUBLOG"); test_end=$(awk '/ end test/{print $1; exit}' "$STUBLOG")
[ "$rc" = 0 ] && grep -q "^gates rc=0 " "$T/o19" && grep -q "^ops rc=0 in .* s on $I\$" "$T/o19" \
  && [ -n "$ops_start" ] && [ -n "$test_end" ] && [ "$ops_start" -lt "$test_end" ]
# No wall-clock bound: on a busy gatebox (16 Dec, load 5) the job took 6 s and failed "< 5 s"; the start order proves it.
expect "T19 ops runs alongside the gates: it starts before npm test ends (${el} s)" $?
opsdir=$(grep -m1 ' start run test:ops ' "$STUBLOG" | sed 's/.* @//')
[ -n "$opsdir" ] && [[ "$opsdir" != */work/* ]] && [[ "$opsdir" != */work ]]
expect "T19 the ops checkout is not inside the gates' work tree ($opsdir)" $?
# A sleep length no other process uses (16 Dec: a bare "sleep 20" matched other commands of the same user, and on a
# busy box a killed sleep can take a moment to be reaped, so allow up to 3 s for it to go).
J=$(newc j); : >"$STUBLOG"; mode fail; OPSS=20.$((RANDOM % 900 + 100)); echo "$OPSS" >"$OPSSLEEP"; t0=$SECONDS
gr $R "$J" ops >"$T/o19b" 2>&1; rc=$?; el=$((SECONDS - t0))
left=1; for _ in 1 2 3 4 5 6; do pgrep -u "$(id -u)" -fx "sleep $OPSS" >/dev/null || { left=0; break; }; sleep 0.5; done
[ "$rc" = 1 ] && grep -q "^gates rc=1 " "$T/o19b" && ! grep -q "^ops rc=" "$T/o19b" && [ "$el" -lt 15 ] && [ "$left" = 0 ]
expect "T19 a gate failure stops the ops run: no ops line, nothing left running, no wait for it (${el} s)" $?
: >"$OPSSLEEP"; mode pass

echo "gauss-gate-run: $pass passed, $fail failed"
[ "$fail" = 0 ]
