#!/bin/bash
# Run Gauss (backend :3001, built frontend :8080) as user LaunchAgents that
# start at login and restart if they crash. Runs from a dedicated checkout so
# day-to-day development can't break the running services.
#
#   scripts/ops/gauss-services.sh install <checkout-dir>   build + write + load agents
#   scripts/ops/gauss-services.sh status                   agent state + health checks
#   scripts/ops/gauss-services.sh check                    pre-demo checklist (exit 1 if anything is off)
#   scripts/ops/gauss-services.sh resilience               battery, memory, network, phone alerts and phone battery before closing the lid (exit 1 if not)
#   scripts/ops/gauss-services.sh balance [--dry-run]      shed optional load now when memory, battery or disk run short (the guard runs it every minute)
#   scripts/ops/gauss-services.sh tailnet on|off           share Gauss on your tailnet only (tailscale serve)
#   scripts/ops/gauss-services.sh awake setup|on|off       keep running with the lid closed (setup: once, asks for sudo)
#   scripts/ops/gauss-services.sh restart                  restart services
#   scripts/ops/gauss-services.sh stop                     stop the backend and site and keep them stopped (also after a reboot); the guard, memory service, Argo and nightly job keep running
#   scripts/ops/gauss-services.sh start                    undo stop: load the backend and site again and wait for /health
#   scripts/ops/gauss-services.sh uninstall                unload + remove agents
#   scripts/ops/gauss-services.sh dev <checkout-dir>        run a dev/R&D checkout beside live (:3101 API, :5174 site)
#   scripts/ops/gauss-services.sh fallback prepare <dir> [sha]|on|off|status   cold-standby last-known-good build
#   scripts/ops/gauss-services.sh deploy <commit> [fallback-dir] [--emergency <reason>] [--no-fallback]   switch live to <commit>; rolls back by itself if it doesn't come up
#   scripts/ops/gauss-services.sh gates record <checkout-dir>|list   run the five gates on a clean checkout; deploy needs a passing record
#   scripts/ops/gauss-services.sh gates record --from-box <commit>   queue a deploy record from the gatebox's full gate (a commit on origin/main; nothing heavy runs here)
#   scripts/ops/gauss-services.sh gates enqueue <checkout-dir>|<commit>|--pr N [--from-box]   hand a gate run to the queue; the session can then be archived
#   scripts/ops/gauss-services.sh gates queue | priority <pr|sha> front|back | waiting   see/reorder the train, list passes waiting for a person
#   scripts/ops/gauss-services.sh gates result <checkout-dir>|<commit>|status   the queue's one-line result (exit 0 passed, 1 failed, 3 queued)
#   scripts/ops/gauss-services.sh gates why <commit>       why that commit's gate failed: what failed by name, the known cause and its fix
#     When a gate fails: 1. `gates why <commit>` (never start in the raw log). 2. Apply the fix it names, or find
#     the cause. 3. `npm run -s check:changed` before re-queueing with --pr. 4. If the cause was new, add a row to
#     GATES_CAUSES with its date, so the same failure is named next time. That list is how failures go down.
#   scripts/ops/gauss-services.sh gates passed <commit>    exit 0 only if that commit's exact tree has a passing record (for scripts)
#   scripts/ops/gauss-services.sh gates restart            stop a stuck runner and its run without a result (requests stay queued), clear a dead owner's gate lock, start a fresh runner
#   scripts/ops/gauss-services.sh gates pin <sha>|--clear|status   run the gate runner from that reviewed commit on origin/main (default: origin/main; never a candidate checkout's script)
#   scripts/ops/gauss-services.sh gates box                the remote gate path: reach, tunnel, restricted ssh, runner (exit = first failed stage)
#   scripts/ops/gauss-services.sh events [--since 2h] [--json]     timeline: watchdog, failover, deploys, alerts, boots (events.jsonl)
#   scripts/ops/gauss-services.sh backup nightly             the nightly backup agent: backup-all.sh under claude-heavy, an event, a text on failure
#
# Three layers (GAU-158): dev (any other checkout, foreground, own ports and data,
# never the live API), production (this install), and fallback: a built, not running,
# checkout of the last known-good commit. When the guard has used all its restarts on
# a service this hour and it is still down, it swaps the live agents for the fallback's
# on the same ports and URLs (live data, live .env) and texts the phone. Back with
# `fallback off`. `deploy` refreshes the fallback from what is running before it
# switches, so the standby is always the previous version (by hand:
# `fallback prepare <dir>`, default sha: the live checkout's HEAD).
#
# deploy (GAU-162) refuses a commit that isn't on origin/main or whose exact tree has no
# passing gate record (`gates record`), unless `--emergency <reason>`, which texts the phone.
# Each deploy and rollback is a line in deploy-history.jsonl (by, from, to, tree, gates,
# fallback, result) and an event; `check` says whether live is a recorded deploy.
# It also refuses under memory pressure or over
# local code changes in live (live's data files are kept), refreshes the fallback,
# checks out the commit, runs npm ci only if package-lock.json changed, reinstalls and
# waits for what a deploy can break (backend, site, site -> API, same-origin build).
# If that doesn't come up it puts the previous commit back; if that fails too it
# switches to the fallback. Either way it texts the phone. The guard leaves the
# services alone while a deploy runs.
#
# Backups (GAU-301 L4): a nightly agent (02:00) runs `gauss-services.sh backup nightly` -> backup-all.sh nightly:
# every store, encrypted with age to public recipients, kept here and shipped to Talos; a failure texts at once
# and is an event; `check` and the guard flag one over 30 h old, an archive evicted on Talos, no off-host target,
# or a watched host (watch=hub in backup.conf) whose newest off-host archive is over 30 h old. While live is
# stopped here (GAU-282 cutover) it takes one final archive and then leaves the backups to the hub.
# Agents: backend (:3001) and frontend (:8080) restart if they crash; a nightly
# learning job (03:00, or on next wake) rebuilds the nowcast dataset from the
# data collected so far and records a new model version; an awake guard keeps
# the Mac awake with the lid closed, except on battery at or below
# GAUSS_AWAKE_MIN_BATTERY% (default 40), where it lets the Mac sleep again. It texts
# the phone (via `argo notify`) at GAUSS_AWAKE_WARN_BATTERY% (default 50), at the floor,
# and when the charger can't keep up.
# The site is shared at GAUSS_PUBLIC_URL (default: this Mac's tailnet name over
# HTTP, encrypted by Tailscale; never exposed to the internet). It is built with a
# same-origin API (/api, /ws), so the one build works at http://127.0.0.1:8080 on
# this Mac and at the tailnet name: vite preview and tailscale serve both forward
# /api and /ws to the backend.
# Logs: ~/Library/Logs/gauss/. User scope only; the one sudo step is `awake setup`,
# which allows exactly `pmset -a disablesleep 0|1` and `pmset sleepnow` without a password.
set -euo pipefail

# Portability (GAU-270): macOS ships BSD stat/date/sed/mktemp; a Linux gatebox (Talos, Kali) ships GNU ones,
# which accept some of the same flags with a different meaning (GNU `stat -f` = filesystem info, GNU
# `date -r X` = the date of FILE X). Pick each form once by probing the tool, never by trusting the flags.
if stat --version >/dev/null 2>&1; then # GNU coreutils
  f_size() { stat -c %s "$1"; }; f_mtime() { stat -c %Y "$1"; }; f_inode() { stat -c %i "$1"; }
else
  f_size() { stat -f %z "$1"; }; f_mtime() { stat -f %m "$1"; }; f_inode() { stat -f %i "$1"; }
fi
if date --version >/dev/null 2>&1; then epoch_date() { local e=$1; shift; date -d "@$e" "$@"; } # epoch_date <epoch> [-u] [+FMT]
else epoch_date() { local e=$1; shift; date -r "$e" "$@"; }; fi
if sed --version >/dev/null 2>&1; then sed_i() { sed -i "$@"; }; else sed_i() { sed -i '' "$@"; }; fi
tmp_file() { mktemp "${TMPDIR:-/tmp}/$1.XXXXXX"; } # BSD `mktemp [-d] -t name` fails on GNU ("too few X's")

AGENTS="$HOME/Library/LaunchAgents"
LOGS="$HOME/Library/Logs/gauss"
UID_DOMAIN="gui/$(id -u)"
NODE="${NODE:-$(command -v node || true)}" # only install needs it; the guard must run without it
LABELS=(uk.lightbound.gauss-backend uk.lightbound.gauss-frontend uk.lightbound.gauss-learning uk.lightbound.gauss-awake uk.lightbound.gauss-backup)
# Nightly encrypted, off-host backups (GAU-301 L4): backup-all.sh beside this script. `check` fails and the guard texts
# when the last run or ship is older than BACKUP_MAX_H hours or shipping failed twice in a row.
BACKUP_ALL="${GAUSS_BACKUP_ALL:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/backup-all.sh}"
BACKUP_MAX_H="${GAUSS_BACKUP_MAX_H:-30}"
SERVICES=(uk.lightbound.gauss-backend uk.lightbound.gauss-frontend)
SUDOERS="${GAUSS_SUDOERS:-/etc/sudoers.d/gauss-awake}" # override only in tests
AWAKE_OFF="$HOME/Library/Application Support/Gauss/awake-off"
# 40%, not the mesh's 10% critical level: heavy jobs never run on battery anyway, and an
# awake Mac drained a worn battery to 10% overnight (2026-10-28), leaving nothing for the
# day. Staying awake on battery only covers short trips away from the charger.
AWAKE_MIN_BATTERY="${GAUSS_AWAKE_MIN_BATTERY:-40}"
AWAKE_WARN_BATTERY="${GAUSS_AWAKE_WARN_BATTERY:-50}" # phone warning (and load shedding) before the floor
# A worn battery holds a fraction of its design capacity, so each percent lasts that much less. At
# 52% health (4 Nov 2026, 365 cycles) 40 -> 28% took 16 min under ordinary load, then the gauge fell
# 28 -> 10% in 8 min of sleep and macOS hibernated with live down. Under BATTERY_WORN_PCT health the
# floor and the warning each rise by BATTERY_WORN_EXTRA points, unless set explicitly.
BATTERY_WORN_PCT="${GAUSS_BATTERY_WORN_PCT:-70}"
BATTERY_WORN_EXTRA="${GAUSS_BATTERY_WORN_EXTRA:-10}"
battery_health() { # full-charge capacity as a % of design, or nothing on a desktop
  ioreg -rn AppleSmartBattery 2>/dev/null \
    | sed -n 's/.*"FullChargeCapacity"=\([0-9]*\).*"DesignCapacity"=\([0-9]*\).*/\1 \2/p' \
    | awk 'NR==1 && $2>0 {printf "%d", $1*100/$2}'
}
BATTERY_HEALTH=$(battery_health || true)
if [ -n "$BATTERY_HEALTH" ] && [ "$BATTERY_HEALTH" -lt "$BATTERY_WORN_PCT" ]; then
  [ -n "${GAUSS_AWAKE_MIN_BATTERY:-}" ] || AWAKE_MIN_BATTERY=$((AWAKE_MIN_BATTERY + BATTERY_WORN_EXTRA))
  [ -n "${GAUSS_AWAKE_WARN_BATTERY:-}" ] || AWAKE_WARN_BATTERY=$((AWAKE_WARN_BATTERY + BATTERY_WORN_EXTRA))
fi
ARGO="${ARGO:-$HOME/.local/bin/argo}"
# Memory uses the kernel's pressure level (kern.memorystatus_vm_pressure_level: 1 normal, 2 warn,
# 4 critical) and swap in GB; see memory_stats for why not "free %" or swap "% used".
MEM_ALERT_LEVEL="${GAUSS_MEM_ALERT_LEVEL:-4}" # phone alert at or above this pressure level
MEM_SHED_LEVEL="${GAUSS_MEM_SHED_LEVEL:-2}"   # balance sheds optional load at or above this level
SWAP_MAX_GB="${GAUSS_SWAP_MAX_GB:-4}"         # ... or at or above this many GB of swap in use
# ... or below this many GB free on the boot volume. Swap files grow on this disk: the 2026-10-22
# 01:00 kernel panic logged "LOW swap space" with 12-13 GB free, so clean up well before that.
# Below DISK_MIN_GB balance clears rebuildable caches quietly: the dev Mac sat under 15 GB in 54% of
# the 2026-10-17..25 samples, so a text there would arrive all day. The text (and a failing check)
# comes below DISK_ALERT_GB, or below DISK_MIN_GB while swap is high: the panic's combination.
DISK_MIN_GB="${GAUSS_DISK_MIN_GB:-15}"
DISK_ALERT_GB="${GAUSS_DISK_ALERT_GB:-12}"   # 8% of samples were under 12 GB; 4% under 8
# mem-guard writes one sample every 10 min (gauss-tpm-watch): footprint GB per owner, which the
# alerts use to say what to close. Sustained warn and swap climbing over an hour are Argo's guard
# texts (GAU-165: guard-memory, guard-swap), so this script doesn't repeat them.
MEM_LOG="${GAUSS_MEM_LOG:-$HOME/Library/Logs/gauss/memory.tsv}"
# macOS's pressure level can still say normal while swap runs away (fl4p/macos-oom-guard, 2026), so
# two faster signals: kern.memorystatus_level (% of memory available) under AVAIL_MIN, and swap
# growing SWAP_FAST_GB within 2.5 min (the 2026-10-17..25 log's biggest rise was 2.7 GB in 10 min).
AVAIL_MIN="${GAUSS_MEM_AVAIL_MIN:-10}"
SWAP_FAST_GB="${GAUSS_SWAP_FAST_GB:-1}"
SWAP_LAST="${GAUSS_SWAP_LAST:-$HOME/Library/Application Support/Gauss/swap-last}" # "<epoch> <swap MB>"
WATCH_DIR="$HOME/Library/Application Support/Gauss"
GUARD_HEARTBEAT="$WATCH_DIR/guard.heartbeat" # Argo restarts the guard if this goes stale
WATCH_KICKS="$WATCH_DIR/watch-kicks"         # "<label> <epoch>" per watchdog restart
WATCH_MAX_KICKS=3
DEPLOY_LOCK="$WATCH_DIR/deploying" # held by deploy; the guard leaves the services alone meanwhile
DEPLOY_WAIT="${GAUSS_DEPLOY_WAIT:-90}" # seconds a deploy waits for the services to come up
STOPPED="$WATCH_DIR/services-stopped" # written by `stop` (GAU-282 cutover): the guard, deploy and failover leave the services down
DEPLOY_HISTORY="$WATCH_DIR/deploy-history.jsonl" # every deploy and rollback; never rotated (a line per deploy)
DEPLOY_EMERGENCY="" # set by `deploy --emergency <reason>`
CARRY_CHECKOUT_SCRIPT="" # private snapshot retained across activation and rollback
DEPLOY_NO_FALLBACK="" # set by `deploy --no-fallback`: go ahead with no standby to refresh (FM-24)
# Gate records (GAU-162), keyed by tree hash: what was tested is exactly what is deployed, even
# after a merge commit or a rebase that leaves the tree unchanged (GAU-161 finding 4).
GATES_DIR="$WATCH_DIR/gates"
GATE_LOCK="${GAUSS_GATE_LOCK:-$HOME/.local/state/gauss-gate.lock}" # shared with agents running gates by hand
# `verify` already runs the full test suite, the ops tests and the production build
# (scripts/verify/verify.ts), so `test` and `build` are not run again as gates of
# their own; their record fields come from verify's log. Halves a gate run.
# test:ui:gate (hermetic Playwright subset, own port 8094, never :8080) runs before verify so verify
# merges its JUnit report (test-results/verification/ui-junit.xml) into the VCRM; ~2-4 min extra.
GATES=(test:ops quality:full test:ui:gate verify)
# Gate queue (2026-10-29): sessions held a `claude-heavy --wait 720 ... gates record` each for hours
# (~1 GB of idle sessions on an 8 GB Mac), each with its own npm ci. Now a session enqueues and
# can be archived; one detached runner works through the requests one at a time under claude-heavy
# (memory, power, Argo's guard) in one checkout of its own, reinstalling only when the lockfile changes.
GATES_QUEUE="$GATES_DIR/queue"         # <time>-<tree queued>.req, oldest first; one per tree (its tree= line)
GATES_RESULTS="$GATES_DIR/results.log" # <utc> <sha> <tree> PASSED|FAILED|SKIPPED|ERROR|EXPIRED <detail>, one line per request
GATES_RUNNER="$GATES_DIR/runner"       # held by the one runner (its pid inside)
GATES_SRC="$GATES_DIR/runner.src"      # sha= blob= from= at=: the commit the runner's copy (runner.sh) came from
HEAVY="${GAUSS_HEAVY:-$HOME/.local/bin/claude-heavy}"
# Admission (26 Nov, 02:03-08:15: an old main commit with no PR passed the gatebox, then waited 2 h for
# claude-heavy (disk under Argo's floor, then memory), gave up, and was retried first in line four times:
# six hours with every approved PR behind it). Now one wait is GATES_WAIT_MIN (30 min); a request that
# is not admitted is DEFERRED behind the others, and the GATES_DEFER_MAX-th time it is HELD (it leaves
# the queue) with one text. A full gate with train requests behind it waits only GATES_YIELD_MIN, so
# merge-only work the gatebox passes is not stuck behind it (those short waits are not counted).
GATES_WAIT_MIN="${GAUSS_GATES_WAIT_MIN:-30}"   # one claude-heavy wait; then the request is deferred
GATES_YIELD_MIN="${GAUSS_GATES_YIELD_MIN:-5}"  # the wait for a full gate while train requests queue behind it
GATES_DEFER_MAX="${GAUSS_GATES_DEFER_MAX:-3}"  # counted deferrals before a request is held
GATES_EXPIRE_H="${GAUSS_GATES_EXPIRE_H:-72}"   # a request still waiting after this is dropped (EXPIRED)
# After-pass hook (18 Nov): a pass the train can't merge itself (a draft, or a PR touching held paths that
# Josh approved in ~/.claude/merge-approvals.tsv) waited up to 30 min for the merge job; meanwhile the
# train merged another PR, main moved, and the pass had to be re-run (9 of 37 PR runs on 17-18 Nov).
# The runner now runs this executable, if present, right after each pass and before the next request:
# `<hook> <sha> [<pr>]`, capped at GAUSS_GATES_HOOK_S seconds. It decides nothing here; the merge
# rules stay in the hook (and each merge there still needs the pass on the exact head, main in it, CLEAN).
GATES_HOOK="${GAUSS_GATES_HOOK:-$GATES_DIR/hooks/after-pass}"
GATES_HOOK_S="${GAUSS_GATES_HOOK_S:-300}"
# Step limits (25 Nov: one verify sat at 0% CPU for 3.5 h with no limit and held 16 requests). Every local
# gate step runs in its own process group and is stopped, children too, when it passes its limit: exit 142,
# "timeout" in the result, and the queue moves on. Defaults from the 73 runs in the run logs on 25 Nov:
# test:ops median 271 s (90% within 310), verify 311 s (460), quality:full 21 s (longest 60): about three
# times the usual, rounded up. The install and the UI gate have no timings yet, so theirs are loose.
# GAUSS_GATES_STEP_S sets one limit for every step (a throttled day on battery, or the tests).
GATES_STEP_S="${GAUSS_GATES_STEP_S:-}"
gates_step_s() { # gates_step_s <step>: its time limit in seconds
  if [ -n "$GATES_STEP_S" ]; then echo "$GATES_STEP_S"; return; fi
  case $1 in
    install) echo 1800 ;; native) echo 600 ;; test:ops) echo 900 ;; quality:full) echo 300 ;;
    test:ui:gate) echo 900 ;; verify) echo 1500 ;; *) echo 1800 ;;
  esac
}
limited() { # limited <seconds> <command...>: run it in its own process group; past the limit the whole group is killed (exit 142)
  # macOS has no timeout(1). No stdin (a background group must not read the terminal). A signal to this
  # process (Ctrl-C on a run by hand) ends the group too, so nothing is left running.
  perl -e '$t = shift; $p = fork; die "fork: $!" unless defined $p;
    if (!$p) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{ALRM} = sub { kill "TERM", -$p; sleep 1; kill "KILL", -$p; exit 142 }; alarm $t;
    $SIG{INT} = $SIG{TERM} = $SIG{HUP} = sub { kill "TERM", -$p; sleep 1; kill "KILL", -$p; exit 143 };
    waitpid($p, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@" </dev/null
}
# Gatebox (GAU-207 sizing, GAU-223): an Oracle Always Free VM on the tailnet runs the Linux-portable
# gates (npm ci, npm test, quality:full, build) on the exact commit, fetched from public GitHub, through
# the gate user's forced command (scripts/ops/gatebox/cloud-init.yaml). The ops tests and the VCRM need
# macOS, so a deploy record comes from this Mac, or from the gatebox's full gate with merge and ops trust
# (`--from-box`, below); the gatebox screens first, so a commit that fails
# there is FAILED without taking this Mac's memory (16 of 70 guarded gate runs failed, 29 Oct-5 Nov,
# `argo scale`). Off unless a host is set: GAUSS_GATEBOX or one line in $WATCH_DIR/gatebox (a tailnet name).
# gatebox_load reads both lines; the runner calls it again for every request (24 Nov: a runner started
# with the old address kept gating on this Mac for hours after the file named the new one).
GATEBOX_KEY="${GAUSS_GATEBOX_KEY:-$HOME/.ssh/gauss-gate}"
GATEBOX_HOSTS="$WATCH_DIR/gatebox.known_hosts" # the gatebox's host key, pinned on first contact over the tailnet
GATEBOX_REPO="Pallas117/Constellation"         # the only repo gauss-gate-run accepts
# A screen that never ends held the whole train (18 Nov: #319 hung mid test suite on Talos for 25+ min, 20
# requests behind it). Past this many seconds the ssh is killed (exit 142) and the commit is gated here.
GATEBOX_TIMEOUT_S="${GAUSS_GATEBOX_TIMEOUT_S:-1200}"
# gauss-gate-run v3 (1 Dec 2026): the gatebox runs each commit as a durable job that outlives the SSH session
# (25 Nov: a cut session ended the run on Talos and this Mac then ran the same gates again). A screen whose
# connection drops (ssh 255) or goes quiet (142) asks the job's status and reattaches with the same request:
# the gatebox attaches to the run already going, or prints the stored result; it never starts it twice.
# Reconnects back off 30, 60, 120, 240 s (GATEBOX_RETRY_S base) while the box is unreachable, up to
# GATEBOX_WAIT_S; while the job is queued or running, up to GATEBOX_JOB_S from the first attempt. Only then
# does the commit fall back to this Mac, with one text per 6 h (key gatebox-fallback). A v2 runner (answers
# "repo not allowed: status") keeps the old behaviour: fall back at once.
GATEBOX_JOB_S="${GAUSS_GATEBOX_JOB_S:-2400}"
GATEBOX_RETRY_S="${GAUSS_GATEBOX_RETRY_S:-30}"
TAILSCALE="${GAUSS_TAILSCALE:-tailscale}"
# Merge-only trust (GAU-239, Josh 2026-11-10: on battery nothing merged for hours although the checks
# that need this Mac are small). With "merge" (GAUSS_GATEBOX_TRUST, or the second line of
# $WATCH_DIR/gatebox), a merge-train request (--pr) the gatebox passed on its exact head runs only
# test:ops here, as a small job that may start on battery and at memory warn, and the train may then
# merge it under its usual rules. It writes NO deploy record: `deploy` needs the full gates on this Mac,
# or a `--from-box` record from the gatebox's full gate (which also needs "ops" below; REQ-OPS-018). Anything else (no --pr, gatebox unreachable, a pass line that
# does not name the commit) runs the full gates here, as before. Off by default.
# Ops tests on the gatebox too (GAU-239, 25 Nov: after a gatebox pass the ops step here still waited for
# memory, swap > 4 GB). With "ops" as well (GAUSS_GATEBOX_OPS, or the third line of $WATCH_DIR/gatebox), a
# merge-only request asks the gatebox for "<repo> <sha> ops": after its gates it runs test:ops in a git
# checkout of the commit when it has every tool, and prints "ops rc=N in S s on <sha>". Only rc=0 naming
# this commit, with "0 failed", skips the ops step here; anything else (an older gauss-gate-run, "ops
# skipped: no <tool>") runs the ops tests here as before. Needs "merge"; off by default.
# A failure there is FAILED (VS-001, 3 Dec 2026): "ops rc=N ... on <sha>" with N > 0, or "0 failed" missing
# from a pass, is the PR's own failure, so its code is never run again here as josh (and Argo's swap guard
# deferred those runs anyway). The Mac runs the ops tests only when the gatebox can't say: unreachable, an
# older gauss-gate-run, a tool missing, or a line naming no or another commit. GAUSS_OPS_MAC_FALLBACK=1 (an
# emergency override, off by default) brings back the old retry here after a gatebox ops failure.
GATES_OPS_MAC_FALLBACK="${GAUSS_OPS_MAC_FALLBACK:-0}"
# Deploy records from the gatebox (3 Dec 2026, Josh): `gates record --from-box <sha>` (or `gates enqueue <sha>
# --from-box`) queues a commit on origin/main for gauss-gate-run v4's "full" request: gates, test:ops,
# test:ui:gate and npm run verify (the VCRM) on the box, as the gate user, from public GitHub. The runner
# writes the record by tree, exactly like `gates record`, only when the log's last attempt says all of it for
# this commit: "gates rc=0 ... on <sha>", "ops rc=0 ... on <sha>" with 0 failed, verify's "✔ Test suite",
# "✔ Production build", a full VCRM and "VERIFY PASSED at <sha prefix>", then "full rc=0 ... on <sha>
# tree=<tree>" naming the tree this repo computes for the commit. Nothing runs here (no npm, no checkout),
# so a candidate's code never runs on this Mac (GAU-258). The commit must be on origin/main when queued and
# again when the record is written; deploy checks that a third time. Anything less (unreachable, v3 box, no
# browser dir, a line that names another commit or tree) is ERROR with no record: then gate it here.
# Needs both trust lines, "merge" and "ops" (gatebox_ops), checked at enqueue and again by the runner before
# the gatebox is asked (#394 review B2, 9 Dec 2026): a host-only file is screening only, never a deploy record.
gatebox_load() { # gatebox_load: set GATEBOX (addresses), GATEBOX_TRUST and GATEBOX_OPS from the environment or $WATCH_DIR/gatebox, as they are now
  GATEBOX="${GAUSS_GATEBOX:-$(head -1 "$WATCH_DIR/gatebox" 2>/dev/null || true)}"
  GATEBOX_TRUST="${GAUSS_GATEBOX_TRUST:-$(sed -n 2p "$WATCH_DIR/gatebox" 2>/dev/null || true)}"
  GATEBOX_OPS="${GAUSS_GATEBOX_OPS:-$(sed -n 3p "$WATCH_DIR/gatebox" 2>/dev/null || true)}"
}
gatebox_load
gatebox_trusted() { [ -n "$GATEBOX" ] && [ "$GATEBOX_TRUST" = merge ]; }
gatebox_ops() { gatebox_trusted && [ "$GATEBOX_OPS" = ops ]; }
gatebox_ops_ok() { # gatebox_ops_ok <sha> <log>: 0 when the gatebox's ops tests passed on that exact commit; prints their count
  local last counts
  last=$(grep -E '^ops (rc=|skipped)' "$2" 2>/dev/null | tail -1)
  counts=$(grep -Eo 'gauss-services: [0-9]+ passed, [0-9]+ failed' "$2" 2>/dev/null | tail -1)
  [[ "$last" == "ops rc=0 "*" on $1" && "$counts" == *", 0 failed" ]] || return 1
  echo "${counts#gauss-services: }"
}
gatebox_ops_failed() { # gatebox_ops_failed <sha> <log>: 0 when the gatebox's ops tests failed on that exact commit; prints what it said
  local last counts
  last=$(grep -E '^ops rc=' "$2" 2>/dev/null | tail -1)
  counts=$(grep -Eo 'gauss-services: [0-9]+ passed, [0-9]+ failed' "$2" 2>/dev/null | tail -1)
  [[ "$last" =~ ^ops\ rc=([0-9]+)\ in\ [0-9]+\ s\ on\ ([0-9a-f]{40})$ ]] && [ "${BASH_REMATCH[2]}" = "$1" ] || return 1
  if [ "${BASH_REMATCH[1]}" != 0 ] || { [ -n "$counts" ] && [[ "$counts" != *", 0 failed" ]]; }; then
    # test:ops chains its suites with &&, so the last count belongs to the suite that failed, or to the one before it.
    if [[ "$counts" == *", 0 failed" ]]; then
      counts=$(grep -Eo '^[a-z][a-z -]*: [0-9]+ passed, [0-9]+ failed' "$2" | tail -1)
      [[ "$counts" != *", 0 failed" ]] || counts="failed after $counts"
    fi
    echo "$last${counts:+ (${counts#gauss-services: })}"; return 0
  fi
  return 1
}
gatebox_record() { # gatebox_record <sha> <tree> <log> <by>: write the deploy record from a gatebox full pass; prints its summary
  local json
  json=$(python3 -Ic '
import json, re, sys
sha, tree, path, by, at, host, runner = sys.argv[1:8]
text = open(path, encoding="utf-8", errors="replace").read()
lines = text.splitlines()
def idx(pat):
    hits = [i for i, l in enumerate(lines) if re.match(pat, l)]
    return hits[-1] if hits else None
g, o, f = idx(r"^gates rc="), idx(r"^ops rc="), idx(r"^full rc=")
why = []
if g is None or not re.fullmatch(r"gates rc=0 in \d+ s on " + sha, lines[g]): why.append("no gates pass on this commit")
if o is None or not re.fullmatch(r"ops rc=0 in \d+ s on " + sha, lines[o]): why.append("no ops pass on this commit")
if f is None or not re.fullmatch(r"full rc=0 in \d+ s on " + sha + " tree=" + tree, lines[f]): why.append("no full pass naming this commit and tree")
if why or not (g < o < f): sys.exit("gatebox log does not vouch: " + ("; ".join(why) or "lines out of order"))
ops = "\n".join(lines[g + 1:o]); v = "\n".join(lines[o + 1:f])
def last(pat, t, conv=int):
    m = re.findall(pat, t, re.M)
    return conv(m[-1]) if m else None
ok = lambda name: re.search(r"^✔ " + re.escape(name) + r"$", v, re.M) is not None
vcrm, passed_at = last(r"VCRM: (\d+/\d+)", v, str), last(r"VERIFY PASSED at (\w+)", v, str)
r = {"sha": sha, "tree": tree, "by": by, "at": at, "platform": "linux", "via": "gatebox", "host": host, "runner": runner, "log": path,
     "test_ops": {"exit": 0, "pass": last(r"gauss-services: (\d+) passed", ops), "fail": last(r"gauss-services: \d+ passed, (\d+) failed", ops), "go_ok": len(re.findall(r"^ok\s", ops, re.M))},
     "test": {"exit": 0 if ok("Test suite") else 1, "tests": last(r"^\S* ?tests (\d+)$", v), "pass": last(r"^\S* ?pass (\d+)$", v), "fail": last(r"^\S* ?fail (\d+)$", v), "via": "verify"},
     "build": {"exit": 0 if ok("Production build") else 1, "via": "verify"},
     "quality": {"exit": 0, "via": "gatebox gates"}, "ui": {"exit": 0, "via": "gatebox full"},
     "verify": {"exit": 0, "vcrm": vcrm, "fmea": last(r"FMEA: (\d+/\d+)", v, str), "passed_at": passed_at},
     "failing": {"tests": [], "requirements": [], "quality": []}}
full_vcrm = bool(vcrm) and vcrm.split("/")[0] == vcrm.split("/")[1] and vcrm.split("/")[1] != "0"
r["passed"] = r["test"]["exit"] == 0 and r["build"]["exit"] == 0 and r["test"]["fail"] == 0 and r["test_ops"]["fail"] == 0 \
    and r["test_ops"]["pass"] is not None and full_vcrm and bool(passed_at) and len(passed_at) >= 7 and sha.startswith(passed_at)
if not r["passed"]: sys.exit("gatebox log does not vouch: verify output incomplete (test suite, build, VCRM %s, VERIFY PASSED at %s)" % (vcrm, passed_at))
print(json.dumps(r, ensure_ascii=False))
' "$1" "$2" "$3" "$4" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${GATEBOX%% *}" "$(gates_runner_src 2>/dev/null || true)" 2>&1) || { echo "$json"; return 1; }
  mkdir -p "$GATES_DIR"; printf '%s\n' "$json" >"$GATES_DIR/$2.json.$$" && mv -f "$GATES_DIR/$2.json.$$" "$GATES_DIR/$2.json" || return 1
  gate_record "$2" >/dev/null || { echo "the record did not read back as passing"; return 1; }
  gates_summary "$GATES_DIR/$2.json"
}
# Several addresses (19 Nov: Talos on a fixed LAN IP dropped off when it changed network, and every gate
# fell back to this Mac: 85 min on battery, paused by Argo on an 8 W charger, against ~3 min on Talos).
# The first line may list the same machine's addresses, space separated, e.g. its LAN IP, its .local
# name and its tailnet name: the first whose ssh port answers within GATEBOX_PROBE_S is used. Every
# address must show the host key pinned for the FIRST one (HostKeyAlias), so a name added later is
# checked against the key already trusted, never accepted on its own first contact.
GATEBOX_PROBE_S="${GAUSS_GATEBOX_PROBE_S:-3}"
# A port (8 Dec 2026): an address may end in :<port>, e.g. talos.example.ts.net:2222. Tailscale SSH in "check"
# mode took over port 22 on Talos's tailnet address and asked for a browser approval on every login, so
# gauss-talos-link points the gatebox at Talos's own sshd on 2222 (Tailscale SSH intercepts only 22). The
# host key is still checked under the FIRST address's name, without its port, so the pin does not change.
gb_host() { echo "${1%%:*}"; }
gb_port() { case $1 in *:*) echo "${1##*:}" ;; *) echo 22 ;; esac; }
# Tailscale SSH "check" mode prints this and then waits for a person to approve a login link. The link is
# Josh's own sign-in: it is never opened, fetched or approved here, and never written to a log.
GATEBOX_TSCHECK_TEXT='Tailscale SSH requires an additional check'
GATEBOX_TSCHECK_RETRY_S="${GAUSS_GATEBOX_TSCHECK_RETRY_S:-300}" # while it waits: ask again this often (the gatebox file is re-read each time)
TALOS_LINK="${GAUSS_TALOS_LINK:-$HOME/.local/bin/gauss-talos-link}" # the link fixer on this Mac (optional; also run every 10 min by gauss-tpm-watch)
# A gatebox that drops off is waited for, once per outage, before the full gates run here: probed every
# GATEBOX_POLL_S for up to GATEBOX_WAIT_S. A machine coming back on the Wi-Fi saves a 30-90 min local
# run; one that stays off costs this wait once, then requests gate here at once until it answers again.
GATEBOX_WAIT_S="${GAUSS_GATEBOX_WAIT_S:-900}"
GATEBOX_POLL_S="${GAUSS_GATEBOX_POLL_S:-30}"
gatebox_probe() { # gatebox_probe <host>: 0 when its ssh port accepts a TCP connection within GATEBOX_PROBE_S
  if [ -n "${GAUSS_GATEBOX_PROBE:-}" ]; then "$GAUSS_GATEBOX_PROBE" "$1"; return; fi # tests
  perl -MIO::Socket::INET -e 'exit(IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => $ARGV[2], Proto => "tcp", Timeout => $ARGV[1]) ? 0 : 1)' "$(gb_host "$1")" "$GATEBOX_PROBE_S" "$(gb_port "$1")" 2>/dev/null
}
gatebox_pick() { # gatebox_pick: print the first configured address that answers; 1 when none does
  local h
  for h in $GATEBOX; do gatebox_probe "$h" && { echo "$h"; return 0; }; done
  return 1
}
gatebox_reach() { # gatebox_reach: print an address that answers, waiting for it once per outage (see GATEBOX_WAIT_S)
  local h down="$GATES_DIR/gatebox.down" since now end
  if h=$(gatebox_pick); then rm -f "$down"; echo "$h"; return 0; fi
  now=$(date +%s); since=$(cat "$down" 2>/dev/null || true)
  if [[ "$since" =~ ^[0-9]+$ ]] && [ $((now - since)) -ge "$GATEBOX_WAIT_S" ]; then
    echo "$(date '+%F %T') gatebox ($GATEBOX) has not answered since $(epoch_date "$since" '+%H:%M'); gating here" >&2
    return 1
  fi
  [[ "$since" =~ ^[0-9]+$ ]] || { since=$now; mkdir -p "$GATES_DIR"; echo "$since" >"$down"; }
  end=$((since + GATEBOX_WAIT_S))
  echo "$(date '+%F %T') gatebox ($GATEBOX) not answering; waiting up to $(( (end - now + 59) / 60 )) min for it before gating here" >&2
  while [ "$(date +%s)" -lt "$end" ]; do
    sleep "$GATEBOX_POLL_S"
    if h=$(gatebox_pick); then rm -f "$down"; echo "$(date '+%F %T') gatebox answered at $h" >&2; echo "$h"; return 0; fi
  done
  echo "$(date '+%F %T') gatebox ($GATEBOX) did not answer in $(( (GATEBOX_WAIT_S + 59) / 60 )) min; gating here" >&2
  return 1
}
# balance: safe, reversible load shedding (GAU-126). GAUSS_BALANCE=0 turns it off.
BALANCE="${GAUSS_BALANCE:-1}"
LOCAL_CODER="${GAUSS_LOCAL_CODER:-$HOME/.local/bin/local-coder}"   # optional on-device model server
LOCAL_CODER_PORT="${LOCAL_CODER_PORT:-8089}"   # local-coder's server; Gauss's memory answer model (:3032, opt-in since GAU-184) is never shed
# macOS helpers that leak and that macOS relaunches on demand, holding no user data: balance
# restarts one once its footprint passes LEAK_MB. CursorUIViewService (the text-cursor helper) had
# grown to 3.7 GB before the 2026-10-22 01:00 kernel panic (GAU-183). Never apps or Claude sessions.
LEAKY_HELPERS="${GAUSS_LEAKY_HELPERS-CursorUIViewService}"
LEAK_MB="${GAUSS_LEAK_MB:-512}"   # it idles at 12-170 MB; reported leaks reach 3.7-4.9 GB
CLEANUP_STAMP="$WATCH_DIR/balance-cleanup"     # balance runs disk-cleanup at most hourly
DISK_CLEANUP="${GAUSS_DISK_CLEANUP:-$HOME/.local/bin/disk-cleanup}" # allowlisted cache cleanup
LEARNING_PAUSED="$WATCH_DIR/learning-paused"      # ml/train/nightly.py skips while this exists
LOWPOWER_BY_BALANCE="$WATCH_DIR/lowpower-by-balance" # only undo Low Power Mode that balance set

tailnet_url() {
  local name
  name=$(tailscale status --json 2>/dev/null | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)
  [ -n "$name" ] && echo "http://$name" || echo "http://127.0.0.1:8080"
}
PUBLIC_URL="${GAUSS_PUBLIC_URL:-$(tailnet_url)}"
# Where sign-in providers send the browser back to (<AUTH_URL>/api/auth/callback/...).
# Must be reachable from the browser doing the sign-in: http://localhost:8080 for
# demos on this Mac (this Mac can't open its own tailnet name, and Google only
# allows http:// for localhost). Defaults to the tailnet URL.
AUTH_URL="${GAUSS_AUTH_URL:-$PUBLIC_URL}"

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

plist() { # plist <label> <dir> <log> <keepalive|nightly|minutely> <arg>...; PLIST_DATA=<dir> overrides <dir>/data; PLIST_HOUR the nightly hour (3)
  local label=$1 dir=$2 log=$3 mode=$4; shift 4
  local schedule="  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>"
  [ "$mode" = nightly ] && schedule="  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${PLIST_HOUR:-3}</integer><key>Minute</key><integer>0</integer></dict>"
  [ "$mode" = minutely ] && schedule="  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>"
  local args="" a
  for a in "$@"; do args+="    <string>$(xml "$a")</string>"$'\n'; done
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
$args  </array>
  <key>WorkingDirectory</key><string>$(xml "$dir")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml "$(dirname "$NODE")"):/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>GAUSS_PUBLIC_URL</key><string>$(xml "$PUBLIC_URL")</string>
    <key>BETTER_AUTH_URL</key><string>$(xml "$AUTH_URL")</string>
    <key>MESH_STORE_PATH</key><string>$(xml "${PLIST_DATA:-$dir/data}/mesh/devices.json")</string>
    <key>COMMERCE_DB_PATH</key><string>$(xml "${PLIST_DATA:-$dir/data}/commerce/commerce.db")</string>
${PLIST_DATA:+    <key>GAUSS_BEDROCK_DIR</key><string>$(xml "$PLIST_DATA/bedrock")</string>
}    <key>ALLOWED_ORIGINS</key><string>$(xml "$PUBLIC_URL,$AUTH_URL,http://127.0.0.1:8080,http://localhost:8080")</string>
  </dict>
$schedule
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$(xml "$log")</string>
  <key>StandardErrorPath</key><string>$(xml "$log")</string>
</dict>
</plist>
EOF
}

code() { local c; c=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" 2>/dev/null); [ "$c" = 000 ] || [ -z "$c" ] && echo down || echo "$c"; }

# Lid-closed awake. A closed lid sleeps a Mac whatever apps assert; only
# `pmset disablesleep` (root) stops it, so `awake setup` allows that one command.
sleep_disabled() { pmset -g | awk '$1=="SleepDisabled"{v=$2} END{print v+0}'; }
lid_closed() { [[ "$(ioreg -r -k AppleClamshellState -d 1)" == *'"AppleClamshellState" = Yes'* ]]; }

awake_set() { # awake_set 0|1 <reason>
  [ "$(sleep_disabled)" = "$1" ] && return 0
  if ! { [ -f "$SUDOERS" ] && sudo -n /usr/bin/pmset -a disablesleep "$1"; }; then
    echo "Can't change sleep: run '$0 awake setup' once." >&2; return 1
  fi
  echo "$(date '+%F %T') lid-closed awake $([ "$1" = 1 ] && echo on || echo off): $2"
}

# Phone alerts go through Argo's iMessage channel (masked, queued while
# offline, rate-limited per key); silently skipped if Argo isn't installed.
# Every call is `phone -key K -every N <title> <message>`; a new alert is also an event.
phone() {
  [ "${1:-}" = -key ] && alert_event "${2:-}" "${4:-1h}" "${5:-}" "${6:-}"
  [ -x "$ARGO" ] && "$ARGO" notify "$@" >/dev/null 2>&1 || true
}

# Events (GAU-164): one JSON object per line in events.jsonl, so the timeline before a crash
# is one file instead of four free-text logs. Every line carries the SHAs live and the
# fallback were on and the memory and power state at that moment. deploy.ts writes the same
# format. Rotated by size, one old file kept.
EVENTS="${GAUSS_EVENTS_LOG:-$LOGS/events.jsonl}"
EVENTS_MAX_KB="${GAUSS_EVENTS_MAX_KB:-5120}"
# The services' own logs. launchd keeps them open, so a rename would leave it writing to the moved file:
# copy to .1 and empty in place instead (a line written in between can be lost). backend.log had reached
# 12 MB in a month, never rotated, on a Mac held for disk (4 Nov 2026).
LOG_MAX_KB="${GAUSS_LOG_MAX_KB:-5120}"
ROTATED_LOGS="backend frontend fallback-backend fallback-frontend learning awake gates-runner deploy balance backup"
rotate_logs() {
  local n f
  for n in $ROTATED_LOGS; do
    f="$LOGS/$n.log"
    [ -f "$f" ] && [ $(( $(f_size "$f" 2>/dev/null || echo 0) / 1024 )) -ge "$LOG_MAX_KB" ] || continue
    cp -p "$f" "$f.1" 2>/dev/null && : >"$f"
  done
  return 0
}
BOOT_STATE="$WATCH_DIR/boottime"
MEMORY_TSV="${MEM_GUARD_LOG:-$LOGS/memory.tsv}"       # written by ~/.local/bin/mem-guard, not this repo
MEM_GUARD="${GAUSS_MEM_GUARD:-$HOME/.local/bin/mem-guard}"
DIAG_DIRS="${GAUSS_DIAG_DIRS:-/Library/Logs/DiagnosticReports:$HOME/Library/Logs/DiagnosticReports}"

# Reasons are free text (alert bodies, paths, git output): drop credentials in URLs, query
# strings and token=/secret=/password=/key= values before they reach a log.
redact() {
  sed -E -e 's#(://)[^/@ ]+@#\1#g' -e 's#(https?://[^ ?"]*)\?[^ "]*#\1?<redacted>#g' \
    -e 's#([A-Za-z_]*([Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Kk][Ee][Yy]))=[^ &"]+#\1=<redacted>#g'
}
json_str() { # json_str <text>: a JSON string literal (redacted; control characters other than \t \n \r dropped)
  local s; s=$(printf '%s' "$1" | redact | LC_ALL=C tr -d '\000-\010\013\014\016-\037')
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\t'/\\t}; s=${s//$'\r'/\\r}; s=${s//$'\n'/\\n}
  printf '"%s"' "$s"
}
json_num() { [[ "${1:-}" =~ ^-?[0-9]+$ ]] && printf '%s' "$1" || printf null; }
json_opt() { [ -n "${1:-}" ] && json_str "$1" || printf null; }

event() { # event <event> <label> <reason> [key=text | key:=json]...: append one line; never fails the caller
  local name=$1 label=$2 reason=$3; shift 3
  local live sha="" fb="" level swap _ batt pct ac=false kv key extra=""
  live=$(live_dir 2>/dev/null) && [ -d "$live" ] && sha=$(git -C "$live" rev-parse HEAD 2>/dev/null) || true
  ready_record && fb=$READY_SHA || true
  read -r level swap _ < <(memory_stats)
  batt=$(pmset -g batt 2>/dev/null || true); pct=$(grep -Eo -m1 '[0-9]+%' <<<"$batt" | tr -d % || true)
  [[ "$batt" == *"'AC Power'"* ]] && ac=true
  for kv in "$@"; do
    key=${kv%%=*}
    if [[ "$key" == *: ]]; then extra+=",$(json_str "${key%:}"):${kv#*=}"; else extra+=",$(json_str "$key"):$(json_str "${kv#*=}")"; fi
  done
  local line; line=$(printf '{"ts":"%s","host":%s,"event":%s,"label":%s,"reason":%s,"live_sha":%s,"fallback_sha":%s,"pressure":%s,"swap_mb":%s,"battery":%s,"on_ac":%s%s}' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(json_str "$(hostname -s 2>/dev/null || true)")" "$(json_str "$name")" "$(json_str "$label")" \
    "$(json_str "$reason")" "$(json_opt "$sha")" "$(json_opt "$fb")" "$(json_num "$level")" "$(json_num "$swap")" "$(json_num "$pct")" "$ac" "$extra")
  mkdir -p "$(dirname "$EVENTS")" 2>/dev/null || return 0
  if [ $(( $(f_size "$EVENTS" 2>/dev/null || echo 0) / 1024 )) -ge "$EVENTS_MAX_KB" ]; then mv -f "$EVENTS" "$EVENTS.1" 2>/dev/null || true; fi
  printf '%s\n' "$line" >>"$EVENTS" 2>/dev/null || true
  return 0
}

# The guard re-sends an alert every minute while it holds and argo rate-limits the texts;
# log it as an event once per key per its own interval, not every minute.
alert_event() { # alert_event <key> <every: 30m|1h> <title> <message>
  local stamp="$WATCH_DIR/alerts/$1" mins
  case "$2" in *m) mins=${2%m} ;; *h) mins=$(( ${2%h} * 60 )) ;; *) mins=60 ;; esac
  [[ "$mins" =~ ^[0-9]+$ ]] || mins=60
  [ -n "$(find "$stamp" -mmin -"$mins" 2>/dev/null)" ] && return 0
  mkdir -p "$WATCH_DIR/alerts" 2>/dev/null && touch "$stamp" 2>/dev/null || true
  event alert "$1" "$3: $4"
}

boot_epoch() { sysctl -n kern.boottime 2>/dev/null | sed -nE 's/^[{] sec = ([0-9]+),.*/\1/p'; }
# Minutes since the Mac last woke (kern.waketime); a huge number when unknown. Peers can't have
# checked in while the Mac slept, so the watchdog gives them that long again before restarting.
awake_min() { local w; w=$(sysctl -n kern.waketime 2>/dev/null | sed -nE 's/^[{] sec = ([0-9]+),.*/\1/p'); [ -n "$w" ] || { echo 99999; return; }; echo $(( ($(date +%s) - w) / 60 )); }
iso_utc() { epoch_date "$1" -u +%Y-%m-%dT%H:%M:%SZ; }

# Boot breadcrumb. The 2026-10-21 reset left no panic report, an empty unified log and nothing
# in `last`. So on the first guard run after kern.boottime changes, record what we still know:
# the last signs of life (the guard's minutely heartbeat, the last event, the last memory.tsv
# row), any panic or JetsamEvent report since the previous boot, and pmset's shutdown cause.
boot_check() {
  local now prev; now=$(boot_epoch); [ -n "$now" ] || return 0
  prev=$(cat "$BOOT_STATE" 2>/dev/null || true)
  [ "$now" = "$prev" ] && return 0
  mkdir -p "$WATCH_DIR" && echo "$now" >"$BOOT_STATE"
  [[ "$prev" =~ ^[0-9]+$ ]] || return 0 # first run ever: nothing to compare with
  # Runs before watch_peers touches the heartbeat, so its mtime is the last minute the old boot was alive.
  local seen="" seen_hm="?" last_ev="" mem="" mem_level="" mem_swap="" reports="" cause="" ref d f
  if [ -e "$GUARD_HEARTBEAT" ]; then seen=$(iso_utc "$(f_mtime "$GUARD_HEARTBEAT")"); seen_hm=$(epoch_date "$(f_mtime "$GUARD_HEARTBEAT")" +%H:%M); fi
  last_ev=$(tail -1 "$EVENTS" 2>/dev/null | sed -nE 's/^[{]"ts":"([^"]+)".*/\1/p' || true)
  mem=$(tail -1 "$MEMORY_TSV" 2>/dev/null | grep -v '^ts' || true)
  if [ -n "$mem" ]; then
    mem_level=$(cut -f2 <<<"$mem"); mem_swap=$(cut -f9 <<<"$mem")
    mem="$(cut -f1 <<<"$mem") pressure $(pressure_name "$mem_level"), swap ${mem_swap} GB"
  fi
  ref=$(mktemp) && touch -t "$(epoch_date "$prev" +%Y%m%d%H%M.%S)" "$ref"
  local IFS=:
  for d in $DIAG_DIRS; do
    for f in $(find "$d" -maxdepth 1 \( -name '*.panic' -o -name 'JetsamEvent*' \) -newer "$ref" 2>/dev/null | tr '\n' ':'); do
      reports+="${reports:+ }${f##*/}"
    done
  done
  unset IFS; rm -f "$ref"
  cause=$(pmset -g log 2>/dev/null | grep 'Shutdown Cause' | tail -1 | sed -nE 's/.*Cause: *(-?[0-9]+).*/\1/p' || true)
  local summary="restarted at ~$(epoch_date "$now" +%H:%M) (last seen ${seen_hm}"
  [ -n "$mem_level" ] && summary+=", pressure $(pressure_name "$mem_level"), swap ${mem_swap} GB"
  summary+="; reports: ${reports:-none}; shutdown cause: ${cause:-unknown})"
  event boot "" "$summary" prev_boot="$(iso_utc "$prev")" boot="$(iso_utc "$now")" last_seen="$seen" \
    last_event="$last_ev" last_memory="$mem" reports="$reports" shutdown_cause="$cause"
  phone -key boot -every 10m "Gauss: $(hostname -s 2>/dev/null || echo Mac) $summary" \
    "If nobody restarted it, the timeline is in: gauss-services.sh events --since 6h"
}

# memory.tsv is sampled every 10 min by gauss-tpm-watch. While memory is short, sample it every
# minute as well, so the minutes before a crash are on record. mem-guard lives outside this repo.
memory_sample() { # memory_sample <pressure level> <swap MB>
  { [ "$1" -ge "$MEM_SHED_LEVEL" ] || swap_high "$2"; } || return 0
  [ -x "$MEM_GUARD" ] && [ -z "$(find "$MEMORY_TSV" -mmin -1 2>/dev/null)" ] || return 0
  "$MEM_GUARD" sample >/dev/null 2>&1 || true
}

events_show() { # events [--since 30m|2h|1d] [--json]: timeline from events.jsonl (and its rotated file)
  local since=24h json=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --since) since=${2:-24h}; shift ;;
      --json) json=1 ;;
      "") ;;
      *) echo "usage: $0 events [--since 30m|2h|1d] [--json]" >&2; return 2 ;;
    esac
    shift
  done
  [[ "$since" =~ ^[0-9]+[mhd]$ ]] || { echo "--since takes e.g. 30m, 2h or 1d" >&2; return 2; }
  python3 -Ic '
import json, sys
from datetime import datetime, timedelta, timezone
n, unit = int(sys.argv[1][:-1]), sys.argv[1][-1]
cut = datetime.now(timezone.utc) - timedelta(minutes=n * {"m": 1, "h": 60, "d": 1440}[unit])
raw, bad, shown = sys.argv[2] == "1", 0, 0
for path in sys.argv[3:]:
    try:
        lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        continue
    for line in lines:
        try:
            e = json.loads(line)
            ts = datetime.strptime(e["ts"][:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
        except Exception:
            bad += 1
            continue
        if ts < cut:
            continue
        shown += 1
        if raw:
            print(line)
            continue
        sha = lambda k: (e.get(k) or "-")[:7]
        lvl = {1: "normal", 2: "warn", 4: "critical"}.get(e.get("pressure"), "?")
        swap = "%.1f GB" % (e["swap_mb"] / 1024) if isinstance(e.get("swap_mb"), (int, float)) else "?"
        power = "%s%% %s" % (e.get("battery", "?"), "AC" if e.get("on_ac") else "battery") if e.get("battery") is not None else ("AC" if e.get("on_ac") else "?")
        print("%s  %-17s %-28s %s  [live %s, fallback %s | %s, swap %s | %s]" % (
            ts.astimezone().strftime("%m-%d %H:%M:%S"), e.get("event", "?"), e.get("label") or "-",
            e.get("reason", ""), sha("live_sha"), sha("fallback_sha"), lvl, swap, power))
if not raw and not shown:
    print("no events in the last %s" % sys.argv[1])
if bad:
    print("(%d unreadable lines skipped)" % bad, file=sys.stderr)
' "$since" "$json" "$EVENTS.1" "$EVENTS"
}

# Plug in ahead (Josh 2026-11-03: "you don't need to be plugged in all the time - just warn so I can
# plug in ahead of time"). Measured from Argo's guard log that day: a gate drains ~20 %/h on battery
# (6.8 %/h idle) and takes 5-30 min, so about PLUG_GATE_PCT a gate. Work runs on battery down to
# WORK_BATTERY (Argo's batteryWorkPct, claude-heavy's HEAVY_BATTERY_MIN), then waits for the charger.
PLUG_GATE_PCT="${GAUSS_PLUG_GATE_PCT:-5}"
WORK_BATTERY="${GAUSS_WORK_BATTERY:-50}"
# 17 Nov (Josh: "a better system for the power use when we don't have power outlets"): claude-heavy
# now decides when a gate runs on battery from an eclipse budget (a 30% reserve for the worn battery,
# plus a gate's measured cost, plus `claude-heavy --unplugged <h>` x the base drain), not a flat 50%.
# The texts take its numbers (`claude-heavy --need gates` prints "<line %> <% per gate>") so they say
# what the queue will really do; the GAUSS_* variables above still win when set. Deploys keep
# WORK_BATTERY: a half-finished deploy is worse than a late one.
plug_numbers() { # prints "<battery % the queue stops at> <% per gate>"
  local need=""
  if [ -z "${GAUSS_WORK_BATTERY:-}${GAUSS_PLUG_GATE_PCT:-}" ] && [ -x "$HEAVY" ]; then
    need=$(perl -e 'alarm 5; exec @ARGV' "$HEAVY" --need gates 2>/dev/null) || need=""
  fi
  [[ "$need" =~ ^[0-9]+\ [0-9]+$ ]] && echo "$need" || echo "$WORK_BATTERY $PLUG_GATE_PCT"
}
plug_ahead() { # plug_ahead <pct>: on battery with gate runs queued, say when to plug in
  local pct=$1 n need line per
  [ -d "$GATES_QUEUE" ] || return 0 # find on a missing folder fails, and pipefail would end the caller
  n=$(find "$GATES_QUEUE" -name '*.req' | wc -l | tr -d ' ') || return 0
  [ "${n:-0}" -gt 0 ] || return 0
  read -r line per <<<"$(plug_numbers)"
  need=$(( n * per ))
  if [ "$pct" -lt "$line" ]; then
    phone -key plug-ahead -every 1h "Gauss: plug in to keep merging" \
      "$n PR(s) wait to be tested and merged. Under ${line}% on battery they wait for the charger (${pct}% now)."
  elif [ $(( pct - need )) -lt "$line" ]; then
    phone -key plug-ahead -every 1h "Gauss: plug in soon" \
      "$n PR(s) queued need about ${need}% of battery; at ${pct}% the queue stops at ${line}%. Plug in within the hour to keep it moving."
  fi
}

battery_alerts() { # battery_alerts <pmset batt output> <pct>
  local batt=$1 pct=$2
  [ -n "$pct" ] || return 0
  [[ "$batt" == *"'AC Power'"* ]] || plug_ahead "$pct"
  if [ "$(sleep_disabled)" = 1 ] && [ ! -f "$SUDOERS" ]; then
    phone -key awake-unguarded -every 6h "Gauss: no battery cutoff" \
      "Sleep is disabled but the awake guard isn't set up, so nothing stops the battery running flat (${pct}%). Run: gauss-services.sh awake setup"
  fi
  if [[ "$batt" == *"'AC Power'"* ]]; then
    if [ "$pct" -le "$AWAKE_WARN_BATTERY" ] && [[ "$batt" == *"discharging"* || "$batt" == *"not charging"* ]]; then
      phone -key charger-weak -every 1h "Gauss: charger can't keep up" \
        "Battery ${pct}% and not gaining on AC. Use a 30W+ USB-C charger or ease the load."
    fi
  elif [ "$pct" -le "$AWAKE_MIN_BATTERY" ]; then
    phone -key battery-critical -every 30m "Gauss: battery ${pct}%" \
      "At the ${AWAKE_MIN_BATTERY}% floor: letting the Mac sleep. Plug in to keep background work running."
  elif [ "$pct" -le "$AWAKE_WARN_BATTERY" ]; then
    phone -key battery-low -every 30m "Gauss: battery ${pct}%" \
      "On battery. The Mac sleeps at ${AWAKE_MIN_BATTERY}% and background work pauses; plug in soon."
  fi
}

# Memory: an 8 GB Mac running Gauss, Claude sessions and builds can run out
# and macOS then kills or freezes background work. "free" is macOS's own
# system-wide free percentage; swap is how much of the swap file is in use.
memory_stats() { # prints "<kernel pressure level> <swap used MB> <free%>"
  # Decide on the kernel's level, never on memory_pressure's "free percentage": it counts
  # compressible memory as free and read 40-56% on the dev Mac while the kernel said warn. Swap
  # "% used" is no better: macOS adds swap files on demand, so 2.7 of 3 GB (89%) was a steady state.
  # free% is only shown.
  local level swap free
  level=$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null || true)
  swap=$(sysctl -n vm.swapusage 2>/dev/null | awk '{u=$6; gsub(/M/,"",u); print int(u)}' || true)
  free=$(memory_pressure -Q 2>/dev/null | awk -F': ' '/free percentage/{gsub(/%/,"",$2); print $2+0}' || true)
  echo "${level:-1} ${swap:-0} ${free:-100}"
}
pressure_name() { case "$1" in 1) echo normal ;; 2) echo warn ;; 4) echo critical ;; *) echo "level $1" ;; esac; }
gb() { awk -v m="$1" 'BEGIN{printf "%.1f", m/1024}'; } # MB -> "x.y"
swap_high() { [ "$1" -ge $((SWAP_MAX_GB * 1024)) ]; }  # swap_high <swap MB>
# Disk: swap files live on the boot volume, so a near-full disk turns memory
# pressure into killed apps and failed builds (seen: 5 GB free with 5 GB swap).
disk_free_gb() { df -g / 2>/dev/null | awk 'NR==2{print $4+0}'; }
disk_short() { # disk_short <free GB> <swap MB>: too little room for swap to keep growing
  [ "${1:-999}" -lt "$DISK_ALERT_GB" ] || { [ "${1:-999}" -lt "$DISK_MIN_GB" ] && swap_high "${2:-0}"; }
}
disk_alerts() { # disk_alerts <free GB> <swap MB>
  disk_short "$1" "${2:-0}" || return 0
  if [ "${1:-999}" -lt "$DISK_ALERT_GB" ]; then
    phone -key disk-low -every 6h "Gauss: disk ${1} GB free" \
      "Swap needs room; below ${DISK_ALERT_GB} GB macOS may kill apps. Caches are cleared for you; delete old builds or downloads."
  else
    phone -key disk-low -every 6h "Gauss: disk ${1} GB free, swap $(gb "$2") GB" \
      "Swap is growing on a short disk, as before the 22 Oct crash. Close: $(memory_hint)."
  fi
  return 0
}
# Biggest process by footprint (top's MEM is phys_footprint, as Activity Monitor shows). RSS leaves
# out compressed pages, which held 7.5 GB on 2026-10-25, so it named the wrong process.
top_memory() {
  local pid mem name
  read -r pid mem < <(top -l 1 -o mem -n 1 -stats pid,mem 2>/dev/null | tail -1)
  name=$(ps -o comm= -p "${pid:-0}" 2>/dev/null); name=${name##*/}
  awk -v n="${name:-?}" -v m="${mem:-0}" 'BEGIN{v=m+0; u=substr(m,length(m)); if (u=="+"||u=="-") u=substr(m,length(m)-1,1)
    if (u=="G") v*=1024; else if (u=="K") v/=1024; else if (u=="B") v/=1048576; printf "%s %.1f GB", n, v/1024}'
}
# memory_hint: what Josh can close, biggest first, from mem-guard's newest sample (owners of 0.5 GB+
# that are his to close; never macOS, Gauss or the Claude app). Falls back to the biggest process.
memory_hint() {
  local hint=""
  if [ -r "$MEM_LOG" ] && [ -n "$(find "$MEM_LOG" -mmin -30 2>/dev/null)" ]; then
    hint=$(awk -F'\t' 'NR == 1 {for (i = 1; i <= NF; i++) col[$i] = i; next} {last = $0}
      END {
        split("browser cowork_vm claude_code whatsapp apps", k, " ")
        lab["browser"] = "browser tabs"; lab["cowork_vm"] = "Cowork"; lab["claude_code"] = "idle Claude sessions"
        lab["whatsapp"] = "WhatsApp"; lab["apps"] = "unused apps"
        n = split(last, v, "\t")
        for (i = 1; i <= 5; i++) if (col[k[i]] && v[col[k[i]]] + 0 >= 0.5) printf "%.1f\t%s %.1f GB\n", v[col[k[i]]], lab[k[i]], v[col[k[i]]]
      }' "$MEM_LOG" | sort -rn | head -3 | cut -f2 | paste -sd ',' - | sed 's/,/, /g')
  fi
  echo "${hint:-$(top_memory)}"
}
# phys_footprint in MB, as Activity Monitor shows it. RSS leaves out compressed pages, which is
# where a leaking helper's memory ends up (CursorUIViewService: RSS 4 MB vs footprint 12 MB idle).
footprint_mb() { # footprint_mb <pid>
  footprint -p "$1" 2>/dev/null | awk '$1 == "phys_footprint:" {v = $2; u = $3
    if (u == "GB") v *= 1024; else if (u == "KB") v /= 1024; else if (u == "B" || u == "bytes") v /= 1048576
    printf "%d", v; exit}'
}

mem_available() { # kern.memorystatus_level: % of memory available (100 when unreadable)
  local a; a=$(sysctl -n kern.memorystatus_level 2>/dev/null)
  case "$a" in ''|*[!0-9]*) echo 100 ;; *) echo "$a" ;; esac
}
swap_fast() { # swap_fast <swap MB>: swap grew SWAP_FAST_GB+ since a reading <= 150 s ago; records this one
  local now prev_t="" prev_s=""; now=$(date +%s)
  read -r prev_t prev_s 2>/dev/null <"$SWAP_LAST" || true
  mkdir -p "$(dirname "$SWAP_LAST")" 2>/dev/null; echo "$now $1" >"$SWAP_LAST" 2>/dev/null || true
  [ -n "$prev_t" ] && [ $((now - prev_t)) -le 150 ] && [ $(($1 - ${prev_s:-0})) -ge $((SWAP_FAST_GB * 1024)) ]
}

# Fleet memory watch (GAU-240): the hub classifies each mesh device's memory from what its Argo
# reports and keeps the result in fleet-memory.json beside the device store (backend/mesh/store.ts).
# This reads that file each minute, no API session and no tokens, and texts when ANOTHER device is at
# risk or critical: once per device per 2 h. This Mac has its own memory alerts below. A state older
# than the file's staleAfterMs says nothing about now and is ignored.
FLEET_MEMORY="${GAUSS_FLEET_MEMORY:-}" # default: beside the live backend's MESH_STORE_PATH
fleet_memory_watch() {
  local f=$FLEET_MEMORY store me name state why
  if [ -z "$f" ]; then
    store=$(plutil -extract EnvironmentVariables.MESH_STORE_PATH raw -o - "$AGENTS/uk.lightbound.gauss-backend.plist" 2>/dev/null) || return 0
    [ -n "$store" ] || return 0
    f="$(dirname "$store")/fleet-memory.json"
  fi
  [ -f "$f" ] || return 0
  me=$(hostname -s 2>/dev/null | tr '[:upper:]' '[:lower:]' || true)
  while IFS=$'\t' read -r name state why; do
    [ -n "$name" ] && [ "$name" != "$me" ] || continue
    # Same 2 h window as the text (alert_event's stamp): one event and one text per device, not one a minute.
    [ -n "$(find "$WATCH_DIR/alerts/mesh-mem-$name" -mmin -120 2>/dev/null)" ] && continue
    event fleet-memory "$name" "memory $state: $why" device="$name" state="$state"
    if [ "$state" = critical ]; then
      phone -key "mesh-mem-$name" -every 2h "Gauss: $name is out of memory" \
        "$name reports: $why. It may freeze or stop programs. Close apps or sessions on it now."
    else
      phone -key "mesh-mem-$name" -every 2h "Gauss: $name is short of memory" \
        "$name reports: $why. It is not recovering by itself yet. Close unused apps or sessions on it when you can."
    fi
  done < <(python3 -Ic '
import datetime, json, re, sys
try:
    d = json.load(open(sys.argv[1]))
    stale = float(d.get("staleAfterMs", 900000)) / 1000
    now = datetime.datetime.now(datetime.timezone.utc)
    for e in d.get("devices", []):
        name, state, at = e.get("name"), e.get("state"), e.get("reportedAt")
        if state not in ("risk", "critical") or not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", name) or not isinstance(at, str):
            continue
        age = (now - datetime.datetime.fromisoformat(at.replace("Z", "+00:00"))).total_seconds()
        if not -120 <= age <= stale:
            continue
        why = "; ".join(w for w in e.get("why", []) if isinstance(w, str) and re.fullmatch(r"[A-Za-z0-9 ()/,.:+-]{1,80}", w))[:200]
        print("%s\t%s\t%s" % (name, state, why or "memory " + state))
except Exception:
    pass
' "$f" 2>/dev/null || true)
  return 0
}

memory_alerts() { # memory_alerts <pressure level> <swap used MB>
  local level=$1 swap=$2 avail; avail=$(mem_available)
  if [ "$level" -ge "$MEM_ALERT_LEVEL" ] || [ "$avail" -lt "$AVAIL_MIN" ]; then
    phone -key memory-low -every 30m "Gauss: memory $([ "$level" -ge "$MEM_ALERT_LEVEL" ] && echo "pressure $(pressure_name "$level")" || echo "almost out (${avail}% left)")" \
      "Background work may be killed. Biggest: $(top_memory). Close: $(memory_hint)."
  fi
  if swap_fast "$swap"; then
    phone -key swap-fast -every 30m "Gauss: swap growing fast" \
      "Swap jumped ${SWAP_FAST_GB}+ GB in a minute or two (now $(gb "$swap") GB): something is running away. Biggest: $(top_memory). Quit it if you can."
  fi
  # Swap stays until the work holding it ends, so this won't clear by itself; every 3 h, not hourly.
  if swap_high "$swap"; then
    phone -key swap-high -every 3h "Gauss: swap $(gb "$swap") GB" \
      "The Mac is short of memory and won't recover by itself. Close: $(memory_hint)."
  fi
}

# Redundancy: this guard and Argo watch each other. The guard touches a
# heartbeat Argo checks (tools/argo/watch.go); the guard restarts Argo and
# mesh-heal when theirs go stale, and the services after two failed health
# checks in a row. At most WATCH_MAX_KICKS restarts per job per hour, then
# it only alerts: something that dies on start needs a human.
mtime_age_min() { local m; m=$(f_mtime "$1" 2>/dev/null) || { echo 99999; return; }; echo $(( ($(date +%s) - m) / 60 )); }
loaded() { launchctl print "$UID_DOMAIN/$1" >/dev/null 2>&1; }

recent_kicks() { { awk -v l="$1" -v n="$(date +%s)" '$1==l && n-$2<3600' "$WATCH_KICKS" 2>/dev/null || true; } | wc -l | tr -d ' '; }

kick() { # kick <label> <reason>: rate-limited launchctl kickstart, logged and alerted
  local label=$1 reason=$2 now; now=$(date +%s)
  local recent; recent=$(recent_kicks "$label")
  if [ "$recent" -ge "$WATCH_MAX_KICKS" ]; then
    phone -key "watch-$label" -every 1h "Gauss: $label keeps failing" "$reason after $recent restarts this hour. Check its log."
    return 0
  fi
  echo "$label $now" >>"$WATCH_KICKS"
  awk -v n="$now" 'n-$2<86400' "$WATCH_KICKS" >"$WATCH_KICKS.tmp" 2>/dev/null && mv "$WATCH_KICKS.tmp" "$WATCH_KICKS"
  if launchctl kickstart -k "$UID_DOMAIN/$label" >/dev/null 2>&1; then
    echo "$(date '+%F %T') watchdog restarted $label: $reason"
    event watchdog_kick "$label" "$reason"
  else
    phone -key "watch-$label" -every 1h "Gauss: can't restart $label" "$reason; launchctl kickstart failed."
  fi
}

# GAU-301 L2: /health `data` says whether data flows and whose fault a gap is. Prints "<verdict> <cause>"
# (cause: ours|upstream|none), or nothing when the answer is missing or not in the documented enums.
health_data() {
  curl -s -m 5 http://127.0.0.1:3001/health 2>/dev/null | python3 -Ic '
import json, sys
try:
    d = json.load(sys.stdin)["data"]
    v, c = d["verdict"], d["cause"]
    if v in ("fresh", "degraded", "stale", "stalled") and c in ("ours", "upstream", None):
        print(v, c or "none")
except Exception:
    pass
' 2>/dev/null || true
}
# Our stall (backend says cause=ours on 2 checks in a row) texts the phone; the backend already resets its
# own ingestion (at most 3 an hour). An upstream gap is logged once per 30 min and never texted, restarted
# or failed over: a NOAA outage is not ours to fix.
data_flow_watch() {
  local verdict cause strikes="$WATCH_DIR/data-ours.strikes" stamp="$WATCH_DIR/alerts/data-upstream"
  read -r verdict cause < <(health_data) || true
  if [ "${cause:-}" != ours ]; then rm -f "$strikes"; fi
  case "${cause:-}" in
    ours)
      echo x >>"$strikes"
      [ "$(wc -l <"$strikes" | tr -d ' ')" -ge 2 ] || return 0
      phone -key data-ours -every 30m "Gauss: data flow stalled" \
        "The backend reports its own ingest stalled (pipeline $verdict) on 2 checks in a row. It resets ingestion itself, at most 3 times an hour. Check backend.log." ;;
    upstream)
      [ -n "$(find "$stamp" -mmin -30 2>/dev/null)" ] && return 0
      mkdir -p "$WATCH_DIR/alerts" 2>/dev/null && touch "$stamp" 2>/dev/null || true
      echo "$(date '+%F %T') data flow: upstream gap (pipeline $verdict); no restart"
      event data_upstream_gap backend "upstream gap (pipeline $verdict); notice only, no restart" verdict="$verdict" ;;
  esac
  return 0
}

watch_peers() {
  mkdir -p "$(dirname "$GUARD_HEARTBEAT")"; touch "$GUARD_HEARTBEAT"
  local age awake; awake=$(awake_min)
  # Argo only rewrites state.json on a full probe (~5 min), so allow 15. A stale file right after
  # the Mac wakes is sleep, not a stall (5 Nov 2026: 4 needless restarts after a 3 h lid-closed sleep).
  if loaded uk.lightbound.argo && [ ! -e "$HOME/.local/state/argo/disabled" ]; then
    age=$(mtime_age_min "$HOME/.local/state/argo/state.json")
    if [ "$age" -gt 15 ]; then
      if [ "$awake" -gt 15 ]; then kick uk.lightbound.argo "no Argo check for ${age} min"
      else echo "$(date '+%F %T') watchdog: Argo stale ${age} min but the Mac woke ${awake} min ago; waiting"; fi
    fi
  fi
  if loaded uk.lightbound.mesh-heal; then
    age=$(mtime_age_min "$HOME/.local/share/mesh-heal/state")
    if [ "$age" -gt 10 ]; then
      if [ "$awake" -gt 10 ]; then kick uk.lightbound.mesh-heal "no mesh-heal check for ${age} min"
      else echo "$(date '+%F %T') watchdog: mesh-heal stale ${age} min but the Mac woke ${awake} min ago; waiting"; fi
    fi
  fi
  # A deploy restarts them on purpose and rolls back by itself. A lock left by a
  # deploy that died stops counting after 30 min.
  if [ -d "$DEPLOY_LOCK" ] && [ "$(mtime_age_min "$DEPLOY_LOCK")" -lt 30 ]; then return 0; fi
  # Stopped on purpose (`stop`): never restart or fail over. Unloaded agents are skipped below anyway;
  # this also covers one loaded by hand while the stop is meant to hold.
  [ -f "$STOPPED" ] && return 0
  local svc url strikes prefix=uk.lightbound.gauss
  fallback_active && prefix=uk.lightbound.gauss-fallback
  for svc in backend:http://127.0.0.1:3001/health frontend:http://127.0.0.1:8080/; do
    url=${svc#*:}; svc=$prefix-${svc%%:*}
    loaded "$svc" || continue
    strikes="$WATCH_DIR/$svc.strikes"
    if [ "$(code "$url")" = 200 ]; then rm -f "$strikes"; [ "${svc##*-}" = backend ] && data_flow_watch; continue; fi
    echo x >>"$strikes"
    [ "$(wc -l <"$strikes" | tr -d ' ')" -ge 2 ] || continue
    rm -f "$strikes"
    # Out of restarts and still down: serve the last known-good build instead of nothing.
    if [ "$prefix" = uk.lightbound.gauss ] && [ "$(recent_kicks "$svc")" -ge "$WATCH_MAX_KICKS" ] && fallback_ready; then
      fallback_on "${svc#uk.lightbound.gauss-} still down after $WATCH_MAX_KICKS restarts this hour" || true
      break
    fi
    kick "$svc" "health check failed twice"
  done
  return 0
}

# Agents are swapped with bootout + bootstrap. bootout returns before the job is
# gone, and bootstrapping too early fails with error 5, so wait for it.
unload() { launchctl bootout "$UID_DOMAIN/$1" 2>/dev/null || true; local _; for _ in $(seq 1 20); do loaded "$1" || break; sleep 0.5; done; }
reload() { unload "$1"; launchctl bootstrap "$UID_DOMAIN" "$2"; } # reload <label> <plist>

# stop / start (GAU-282 cutover): take only the backend and site down, and keep them down. launchctl disable
# survives logout and reboot (an agent in LaunchAgents would otherwise load again at login); the STOPPED file
# tells the guard, deploy and failover to leave them alone. The guard, memory service, Argo and the nightly
# job are not touched. A fallback serving on the same ports is taken down too, so nothing answers :3001.
services_stop() {
  local l i
  mkdir -p "$WATCH_DIR"
  echo "$(date '+%F %T') by $(deployer)" >"$STOPPED"
  for l in "${SERVICES[@]}"; do launchctl disable "$UID_DOMAIN/$l" 2>/dev/null || true; unload "$l"; rm -f "$WATCH_DIR/$l.strikes"; done
  for l in "${FALLBACK_LABELS[@]}"; do loaded "$l" && unload "$l"; done
  rm -f "$FALLBACK_STATE/active"
  for l in "${SERVICES[@]}"; do loaded "$l" && { echo "stop: $l is still loaded (launchctl bootout failed)" >&2; event services_stop services "stop failed: $l still loaded"; return 1; }; done
  # Nothing of ours is loaded; wait (up to 20 s) for the ports to close.
  for ((i = 0; i < (DEPLOY_WAIT < 20 ? DEPLOY_WAIT : 20); i++)); do [ "$(code http://127.0.0.1:3001/health)" = down ] && break; sleep 1; done
  if [ "$(code http://127.0.0.1:3001/health)" != down ]; then
    echo "stop: the agents are unloaded but something still answers http://127.0.0.1:3001/health (a dev run?)." >&2
    event services_stop services "stopped by hand; :3001 still answers"
    return 1
  fi
  event services_stop services "stopped by hand"
  echo "Backend and site stopped; they stay stopped after a reboot until: $0 start"
  echo "Still running: the guard, memory service, Argo and the nightly job."
}

services_start() {
  local l i
  for l in "${SERVICES[@]}"; do
    [ -f "$AGENTS/$l.plist" ] || { echo "start: no $AGENTS/$l.plist: run '$0 install <checkout-dir>'" >&2; return 1; }
  done
  rm -f "$STOPPED"
  for l in "${SERVICES[@]}"; do
    launchctl enable "$UID_DOMAIN/$l" 2>/dev/null || true
    rm -f "$WATCH_DIR/$l.strikes"
    reload "$l" "$AGENTS/$l.plist" || { echo "start: couldn't load $l" >&2; event services_start services "start failed: $l"; return 1; }
  done
  # A fresh set of restarts for the guard, as after `fallback off`.
  [ -f "$WATCH_KICKS" ] && { grep -Ev '^uk\.lightbound\.gauss-(backend|frontend) ' "$WATCH_KICKS" >"$WATCH_KICKS.tmp" || true; mv "$WATCH_KICKS.tmp" "$WATCH_KICKS"; }
  for ((i = 0; i < DEPLOY_WAIT; i++)); do [ "$(code http://127.0.0.1:3001/health)" = 200 ] && break; sleep 1; done
  event services_start services "started by hand"
  health
}

# Fallback: a cold standby (built, not loaded, so it costs disk, not memory). Its
# plists live in FALLBACK_STATE, not LaunchAgents, so a reboot always brings up live.
FALLBACK_STATE="$WATCH_DIR/fallback"
FALLBACK_LABELS=(uk.lightbound.gauss-fallback-backend uk.lightbound.gauss-fallback-frontend)
live_dir() { plutil -extract WorkingDirectory raw -o - "$AGENTS/uk.lightbound.gauss-backend.plist" 2>/dev/null; }
# ready holds "<sha> <dir> <epoch>". The dir may contain spaces (this repo lives in
# "Gauss Aurora.worktrees"), so sha is the first word, epoch the last, dir the rest:
# `read -r sha dir _` would cut it at the first space.
ready_record() { # sets READY_SHA READY_DIR READY_AT; 1 if there is no valid record
  local line; IFS= read -r line 2>/dev/null <"$FALLBACK_STATE/ready" || return 1
  READY_SHA=${line%% *}; READY_AT=${line##* }; READY_DIR=${line#* }; READY_DIR=${READY_DIR% *}
  [[ "$READY_SHA" =~ ^[0-9a-f]{7,40}$ && "$READY_AT" =~ ^[0-9]+$ && -n "$READY_DIR" && "$READY_DIR" != "$line" ]]
}
fallback_ready() { # a valid record, both plists and a built site
  ready_record || return 1
  [ -f "$FALLBACK_STATE/${FALLBACK_LABELS[0]}.plist" ] && [ -f "$FALLBACK_STATE/${FALLBACK_LABELS[1]}.plist" ] && [ -f "$READY_DIR/frontend/dist/index.html" ]
}
fallback_active() { loaded "${FALLBACK_LABELS[0]}"; }
# FM-21: a standby that was prepared but can no longer serve, in words; nothing when it is fine
# or was never prepared ("none prepared" is a status warning, and deploy refuses it: FM-24).
fallback_problem() {
  [ -e "$FALLBACK_STATE/ready" ] || return 0
  if ! ready_record; then echo "its ready record is corrupt or cut short"; return 0; fi
  if ! fallback_ready; then echo "its checkout, build or agents are gone (${READY_DIR})"; return 0; fi
  local head; head=$(git -C "$READY_DIR" rev-parse -q --verify HEAD 2>/dev/null) || return 0 # not a git checkout: nothing to compare
  [[ "$head" == "$READY_SHA"* ]] || echo "its checkout moved to ${head:0:7} after it was prepared at ${READY_SHA:0:7}"
}
fallback_watch() { # awake guard: text when the standby goes bad, not only once a failover needs it
  fallback_active && return 0
  local why; why=$(fallback_problem)
  [ -n "$why" ] || return 0
  phone -key fallback-bad -every 6h "Gauss: no usable standby" \
    "The fallback can't take over: $why. Live still runs; if it fails there is nothing to switch to. Fix: gauss-services.sh fallback prepare <dir>"
}

fallback_on() { # fallback_on <reason>: swap live for the fallback on the same ports
  [ -f "$STOPPED" ] && { echo "The services were stopped on purpose ($(cat "$STOPPED" 2>/dev/null)): '$0 start' first." >&2; return 1; }
  fallback_ready || { echo "No fallback prepared: $0 fallback prepare <dir>" >&2; return 1; }
  local sha=$READY_SHA dir=$READY_DIR l
  for l in "${SERVICES[@]}"; do unload "$l"; done
  for l in "${FALLBACK_LABELS[@]}"; do reload "$l" "$FALLBACK_STATE/$l.plist"; done
  echo "$(date '+%F %T') $1" >"$FALLBACK_STATE/active"
  echo "$(date '+%F %T') failover to fallback ${sha:0:7} ($dir): $1"
  event failover fallback "$1" to="$sha"
  phone -key fallback -every 1h "Gauss: on fallback" \
    "$1. Serving last known-good ${sha:0:7} on the same URLs. Fix live, then: gauss-services.sh fallback off"
}

fallback_off() { # back to live; the guard gets a fresh set of restarts for it
  [ -f "$STOPPED" ] && { echo "The services were stopped on purpose ($(cat "$STOPPED" 2>/dev/null)): '$0 start' brings live back." >&2; return 1; }
  local l; for l in "${FALLBACK_LABELS[@]}"; do unload "$l"; done
  for l in "${SERVICES[@]}"; do
    rm -f "$WATCH_DIR/$l.strikes"
    reload "$l" "$AGENTS/$l.plist"
  done
  [ -f "$WATCH_KICKS" ] && { grep -Ev '^uk\.lightbound\.gauss-(backend|frontend) ' "$WATCH_KICKS" >"$WATCH_KICKS.tmp" || true; mv "$WATCH_KICKS.tmp" "$WATCH_KICKS"; }
  rm -f "$FALLBACK_STATE/active"
  event failback fallback "back on live"
  echo "Back on live. If it fails again, the guard fails over again after $WATCH_MAX_KICKS restarts."
}

fallback_state() { # "ok|no <description>" for status and check
  if fallback_active; then echo "no serving from fallback since $(cut -d' ' -f1-2 "$FALLBACK_STATE/active" 2>/dev/null): fix live, then '$0 fallback off'"
  elif fallback_ready; then echo "ok fallback ready: ${READY_SHA:0:7}, prepared $(epoch_date "$READY_AT" '+%F %H:%M') (cold standby)"
  else echo "ok fallback: none prepared (warning: '$0 fallback prepare <dir>' before the next deploy)"
  fi
}

fallback_prepare() { # fallback_prepare <dir> [sha]: check out, install, build, write plists; never loads them
  local live dir sha level _
  live=$(live_dir) && [ -d "$live" ] || { echo "No live install ($AGENTS/uk.lightbound.gauss-backend.plist): run install first" >&2; return 1; }
  fallback_active && { echo "The fallback is serving now; '$0 fallback off' before preparing a new one." >&2; return 1; }
  dir=${1:?usage: $0 fallback prepare <dir> [sha]}
  sha=$(git -C "$live" rev-parse --verify "${2:-HEAD}^{commit}") || return 1
  read -r level _ < <(memory_stats)
  if [ "$level" -ge "$MEM_SHED_LEVEL" ]; then
    echo "Memory pressure is $(pressure_name "$level"): not installing now (npm ci was killed under pressure on 2026-10-19). Retry when normal." >&2; return 1
  fi
  if [ -e "$dir" ]; then
    dir=$(cd "$dir" && pwd)
    local prev=""; ready_record && prev=$READY_DIR
    # Only ever re-point a directory this command made: never someone's working checkout.
    [ "$dir" = "$prev" ] || { echo "$dir exists and is not the current fallback; pick a new path." >&2; return 1; }
    # The checkout changes under the old record from here: drop it, so a failed install or
    # build leaves "none prepared", never a ready record describing a different checkout.
    rm -f "$FALLBACK_STATE/ready"
    carry_checkout "$dir" "$sha" || return 1
  else
    git -C "$live" worktree add -q --detach "$dir" "$sha" || return 1; dir=$(cd "$dir" && pwd)
  fi
  # Explicit returns throughout: deploy calls this in a condition, where set -e is off.
  [ "$dir" != "$live" ] || { echo "The fallback must not be the live checkout." >&2; return 1; }
  local lock; lock=$(install_key "$dir") || return 1
  if [ "$(cat "$dir/node_modules/.gauss-lock" 2>/dev/null)" != "$lock" ]; then
    echo "Installing dependencies in $dir ..."
    (cd "$dir" && PATH="$(dirname "$NODE"):$PATH" npm ci --no-audit --no-fund >/dev/null) || return 1
    echo "$lock" >"$dir/node_modules/.gauss-lock"
  fi
  echo "Building the fallback site (same-origin API) ..."
  (cd "$dir" && VITE_HELIO_PROXY_URL=same-origin "$NODE" node_modules/vite/bin/vite.js build --config frontend/vite.config.ts >/dev/null) || return 1
  mkdir -p "$FALLBACK_STATE" "$LOGS"
  # Same ports, live data and live .env (read in place, never copied): only one of the
  # two ever runs, and devices, accounts and telemetry carry over in both directions.
  prebuild_backend "$dir"
  PLIST_DATA="$live/data" plist "${FALLBACK_LABELS[0]}" "$dir" "$LOGS/fallback-backend.log" keepalive \
    "$NODE" --env-file-if-exists="$live/.env" "${BACKEND_ARGS[@]}" >"$FALLBACK_STATE/${FALLBACK_LABELS[0]}.plist"
  PLIST_DATA="$live/data" plist "${FALLBACK_LABELS[1]}" "$dir" "$LOGS/fallback-frontend.log" keepalive \
    "$NODE" node_modules/vite/bin/vite.js preview --config frontend/vite.config.ts --host 127.0.0.1 --port 8080 --strictPort \
    >"$FALLBACK_STATE/${FALLBACK_LABELS[1]}.plist"
  plutil -lint -s "$FALLBACK_STATE/${FALLBACK_LABELS[0]}.plist" "$FALLBACK_STATE/${FALLBACK_LABELS[1]}.plist" || return 1
  echo "$sha $dir $(date +%s)" >"$FALLBACK_STATE/ready"
  event fallback_prepared "${sha:0:7}" "fallback prepared at $dir"
  echo "Fallback ready: ${sha:0:7} at $dir (cold: not running, no memory used)."
}

# Prebuilt backend (2 Nov): running TypeScript through tsx at runtime kept the loader, source maps and
# an esbuild helper resident: 207 MB RSS + 16 MB helper vs 91 MB prebuilt (same code, empty data,
# 90 s). Compile backend/ and shared/ to .js beside the .ts, so every relative path (../../build,
# ../../shared/proto, *.json) resolves as before. Only the live and fallback checkouts do this; dev
# keeps tsx. BACKEND_ARGS is what the backend agent runs; tsx if prebuilding is not possible.
prebuild_backend() { # prebuild_backend <checkout-dir>: sets BACKEND_ARGS
  local dir=$1 esb="$1/node_modules/esbuild/bin/esbuild"
  BACKEND_ARGS=(--import tsx backend/server.ts)
  [ -f "$esb" ] && [ -n "$NODE" ] || return 0
  # esbuild's install usually swaps its JS launcher for the native binary: run that directly.
  local run=("$NODE" "$esb"); [ "$(head -c 2 "$esb")" != "#!" ] && [ -x "$esb" ] && run=("$esb")
  # Drop .js left by an earlier build (only git-ignored ones, never node_modules), so a removed module can't linger.
  (cd "$dir" && find backend shared -name '*.js' ! -path '*/node_modules/*' -print0 | git check-ignore -z --stdin 2>/dev/null | xargs -0 rm -f) || true
  if (cd "$dir" && find backend shared -name '*.ts' ! -name '*.test.ts' ! -name '*.d.ts' ! -path '*/node_modules/*' -print0 \
      | xargs -0 "${run[@]}" --outdir=. --outbase=. --format=esm --platform=node --target=node26 --log-level=error) \
    && (cd "$dir" && "$NODE" --check backend/server.js); then
    BACKEND_ARGS=(backend/server.js)
  else
    echo "Prebuilding the backend failed in $dir; it keeps running through tsx." >&2
  fi
}

# The first python3 on the deployer's PATH may be /usr/bin's, which has no numpy: training then failed on 8 of 20
# nights (25 Nov to 15 Dec 2026), depending on who deployed last.
learning_python() { # the python3 the nightly learning agent runs: one with numpy, else the PATH's with a warning
  local d
  if d=$(gates_python_dir); then echo "$d/python3"; return 0; fi
  echo "warning: no python3 with numpy found; nightly learning will fail" >&2
  command -v python3
}

install_agents() { # install_agents <checkout-dir>: build the site, write and (re)load the agents
  local dir=$1 l
  [ -f "$dir/backend/server.ts" ] || { echo "$dir is not a Gauss checkout" >&2; return 1; }
  mkdir -p "$LOGS" "$dir/data/mesh" "$dir/data/commerce"
  echo "Building the frontend in $dir (same-origin API) ..."
  (cd "$dir" && VITE_HELIO_PROXY_URL=same-origin "$NODE" node_modules/vite/bin/vite.js build --config frontend/vite.config.ts >/dev/null) || return 1
  prebuild_backend "$dir"
  plist uk.lightbound.gauss-backend "$dir" "$LOGS/backend.log" keepalive \
    "$NODE" --env-file-if-exists=.env "${BACKEND_ARGS[@]}" >"$AGENTS/uk.lightbound.gauss-backend.plist"
  local learnpy; learnpy=$(learning_python)
  plist uk.lightbound.gauss-learning "$dir" "$LOGS/learning.log" nightly \
    "$learnpy" -I ml/train/nightly.py --telemetry data/bedrock/telemetry.jsonl >"$AGENTS/uk.lightbound.gauss-learning.plist"
  plist uk.lightbound.gauss-frontend "$dir" "$LOGS/frontend.log" keepalive \
    "$NODE" node_modules/vite/bin/vite.js preview --config frontend/vite.config.ts --host 127.0.0.1 --port 8080 --strictPort \
    >"$AGENTS/uk.lightbound.gauss-frontend.plist"
  plist uk.lightbound.gauss-awake "$dir" "$LOGS/awake.log" minutely \
    /bin/bash "$dir/scripts/ops/gauss-services.sh" awake guard >"$AGENTS/uk.lightbound.gauss-awake.plist"
  # 02:00, before learning at 03:00. Without a backup config it exits 0 and says so (docs/INSTALL.md §8).
  PLIST_HOUR=2 plist uk.lightbound.gauss-backup "$dir" "$LOGS/backup.log" nightly \
    /bin/bash "$dir/scripts/ops/gauss-services.sh" backup nightly >"$AGENTS/uk.lightbound.gauss-backup.plist"
  for l in "${LABELS[@]}"; do
    plutil -lint -s "$AGENTS/$l.plist" || return 1
    reload "$l" "$AGENTS/$l.plist" || return 1
  done
}

# Who ran it: GAUSS_BY if set, else the user, marked when it ran inside a Claude Code session.
deployer() { if [ -n "${GAUSS_BY:-}" ]; then echo "$GAUSS_BY"; elif [ -n "${CLAUDECODE:-}" ]; then echo "claude-code ($(id -un))"; else id -un; fi; }

# The gates are heavy for an 8 GB Mac (a hard reset on 2026-10-21 under memory pressure), so
# each waits for normal pressure and takes the lock other agents use for the same gates.
# GATES_HOLD=1 when this run took the lock (and so must free it).
gate_lock() {
  local level _; mkdir -p "$(dirname "$GATE_LOCK")"; GATES_HOLD=0
  until read -r level _ < <(memory_stats) && [ "$level" = 1 ] \
    && { gate_lock_ours || { mkdir "$GATE_LOCK" 2>/dev/null && GATES_HOLD=1; }; }; do sleep 20; done
}
# claude-heavy takes the same lock before it runs its command, so `claude-heavy -- gates record`
# (and the queue) would wait for itself forever: a lock owned by one of our callers is ours.
gate_lock_ours() {
  local owner p; owner=$(awk '{print $1}' "$GATE_LOCK/owner" 2>/dev/null) && [ -n "$owner" ] || return 1
  p=$$
  while [ -n "$p" ] && [ "$p" -gt 1 ]; do
    [ "$p" = "$owner" ] && return 0
    p=$(/bin/ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
  return 1
}

# The detached runner is started by the awake LaunchAgent, so it inherits the services' environment:
# live data paths (a test must never write live mesh/commerce data), the live ALLOWED_ORIGINS
# (server.access.test.ts expects the defaults) and launchd's PATH, whose /usr/bin/python3 has no
# numpy (5 ml tests). 2026-11-11: gates 8aa759a and 5294132 failed on exactly that, not on code.
GATES_SCRUB_ENV=(ALLOWED_ORIGINS GAUSS_PUBLIC_URL BETTER_AUTH_URL MESH_STORE_PATH COMMERCE_DB_PATH GAUSS_BEDROCK_DIR NODE_ENV)
gates_python_dir() { # the directory of the first python3 that can import numpy (GATES_PYTHON first), or nothing
  local p
  for p in "${GATES_PYTHON:-}" /Library/Frameworks/Python.framework/Versions/Current/bin/python3 \
    /opt/homebrew/bin/python3 /usr/local/bin/python3 "$(command -v python3 2>/dev/null)"; do
    [ -n "$p" ] && [ -x "$p" ] && "$p" -Ic 'import numpy' >/dev/null 2>&1 && { dirname "$p"; return 0; }
  done
  return 1
}

# Chromium for the UI gate lives in Playwright's shared cache, so installing it once serves every
# checkout and touches none of them. GAUSS_PW_CHROMIUM overrides the executable path (tests).
gates_browser() { # gates_browser <checkout-dir>: install Chromium once if the pinned build is missing
  local exe
  exe=${GAUSS_PW_CHROMIUM:-$(cd "$1" && "$NODE" -e 'console.log(require("@playwright/test").chromium.executablePath())' 2>/dev/null || true)}
  [ -n "$exe" ] && [ -x "$exe" ] && return 0
  echo "Chromium for the UI gate is missing: installing it once (playwright install chromium)"
  (cd "$1" && limited "$(gates_step_s install)" npm exec -- playwright install chromium)
}

gates_timeout_line() { echo "gate step $1: timeout after $(gates_step_s "$1") s (stopped, with everything it started)"; }

gates_record() { # gates_record <checkout-dir>: run the gates on a clean checkout and record the result by tree
  local dir sha tree g rc
  dir=$(cd "${1:?usage: $0 gates record <checkout-dir>}" && pwd) || return 1
  [ -f "$dir/backend/server.ts" ] || { echo "$dir is not a Gauss checkout" >&2; return 1; }
  # A fresh worktree has no node_modules: refusing here was the most repeated agent stall (14 lessons,
  # Nov-Dec 2026). Install from the local npm cache instead, as switch_live does; say what else works.
  # A node_modules borrowed (symlinked) from another checkout lacks deps the branch added when the two
  # lockfiles differ (12 fixer lessons): drop only the link, never install through it, and install here.
  if [ -L "$dir/node_modules" ] && ! cmp -s "$dir/package-lock.json" "$(cd -P "$dir/node_modules/.." 2>/dev/null && pwd)/package-lock.json"; then
    echo "node_modules in $dir is borrowed from a checkout with another package-lock.json: removing the link" >&2
    rm -f "$dir/node_modules"
  fi
  if [ ! -d "$dir/node_modules" ]; then
    echo "No node_modules in $dir: installing (npm ci --prefer-offline) before the gates ..." >&2
    (cd "$dir" && PATH="$(dirname "$NODE"):$PATH" npm ci --prefer-offline --no-audit --no-fund >/dev/null) \
      || { rm -rf "$dir/node_modules"; echo "npm ci failed in $dir. Or let the runner gate it in its own checkout: $0 gates enqueue $dir" >&2; return 1; }
    { "$NODE" -v 2>/dev/null || echo none; } >"$dir/node_modules/.gauss-node"
  fi
  # A record vouches for a tree, so nothing uncommitted may be in it.
  [ -z "$(git -C "$dir" status --porcelain)" ] || { echo "$dir has uncommitted or untracked files: commit or stash them first." >&2; return 1; }
  sha=$(git -C "$dir" rev-parse HEAD) && tree=$(git -C "$dir" rev-parse 'HEAD^{tree}') || return 1
  GATES_TMP=$(mktemp -d); local tmp=$GATES_TMP # global: the EXIT trap runs after this function's locals are gone
  # Release the lock on exit only while holding it: an interrupted wait must not free another agent's lock.
  trap '[ "${GATES_HOLD:-0}" = 1 ] && rmdir "$GATE_LOCK" 2>/dev/null; rm -rf "$GATES_TMP"' EXIT
  local pydir scrub=() v
  pydir=$(gates_python_dir) || { pydir=""; echo "warning: no python3 with numpy found; the ml tests will fail" >&2; }
  for v in "${GATES_SCRUB_ENV[@]}"; do scrub+=(-u "$v"); done
  for g in "${GATES[@]}"; do
    gate_lock
    echo "gate $g ..."
    local t0=$SECONDS
    rc=0; [ "$g" = test:ui:gate ] && { (PATH="$(dirname "$NODE"):$PATH"; gates_browser "$dir") >"$tmp/$g.log" 2>&1 || rc=$?; }
    [ $rc = 0 ] && { (cd "$dir" && limited "$(gates_step_s "$g")" env "${scrub[@]}" PATH="$(dirname "$NODE")${pydir:+:$pydir}:$PATH" npm run "$g" >>"$tmp/$g.log" 2>&1) || rc=$?; }
    # Past its limit (the step's or the Chromium install's): named in the kept log, so `gates why` says so.
    if [ $rc = 142 ]; then gates_timeout_line "$g" | tee -a "$tmp/$g.log"; fi
    if [ "$GATES_HOLD" = 1 ]; then rmdir "$GATE_LOCK" 2>/dev/null || true; fi; GATES_HOLD=0
    echo "$rc" >"$tmp/$g.rc"
    # Per-gate time in the run log (runs/<sha>.log), so the slow gate can be measured, not guessed.
    echo "gate $g: exit $rc in $((SECONDS - t0)) s"
  done
  [ "$(git -C "$dir" rev-parse HEAD)" = "$sha" ] && [ -z "$(git -C "$dir" status --porcelain)" ] \
    || { echo "$dir changed while the gates ran; not recording." >&2; return 1; }
  local json; json=$(python3 -Ic '
import json, os, re, sys
d, sha, tree, by, at = sys.argv[1:6]
log = lambda g: open(os.path.join(d, g + ".log"), encoding="utf-8", errors="replace").read()
rc = lambda g: int(open(os.path.join(d, g + ".rc")).read())
def last(pat, text, conv=int):
    m = re.findall(pat, text, re.M)
    return conv(m[-1]) if m else None
ops, v = log("test:ops"), log("verify")
def step(name): # verify prints "✔ <step>" or "✖ <step> (exit N)"; no line: verify died first
    if re.search(r"^✔ " + name + r"$", v, re.M): return 0
    m = re.search(r"^✖ " + name + r" \(exit (-?\d+|null)\)", v, re.M)
    return (int(m.group(1)) if m and m.group(1) != "null" else 1) if m else max(rc("verify"), 1)
r = {"sha": sha, "tree": tree, "by": by, "at": at, "platform": sys.platform,
     "test_ops": {"exit": rc("test:ops"), "pass": last(r"gauss-services: (\d+) passed", ops), "fail": last(r"gauss-services: \d+ passed, (\d+) failed", ops), "go_ok": len(re.findall(r"^ok\s", ops, re.M))},
     "test": {"exit": step("Test suite"), "tests": last(r"^\S* ?tests (\d+)$", v), "pass": last(r"^\S* ?pass (\d+)$", v), "fail": last(r"^\S* ?fail (\d+)$", v), "via": "verify"},
     "build": {"exit": step("Production build"), "via": "verify"},
     "quality": {"exit": rc("quality:full")},
     "ui": {"exit": rc("test:ui:gate")},
     "verify": {"exit": rc("verify"), "vcrm": last(r"VCRM: (\d+/\d+)", v, str), "fmea": last(r"FMEA: (\d+/\d+)", v, str), "passed_at": last(r"VERIFY PASSED at (\w+)", v, str)}}
# What failed, by name (18 Nov: a line saying 654/655 and VCRM 83/84 sent a session to the kept log to
# learn which test; the result line now says it).
def names(pat, text, n=3):
    seen = []
    for m in re.findall(pat, text, re.M):
        m = m.strip()
        if m and m not in seen: seen.append(m)
    return seen[:n] + (["+%d more" % (len(seen) - n)] if len(seen) > n else [])
def lint_errors(text, n=3): # the linter prints a file path, then "  line:col  error  message  rule"
    seen, cur = [], ""
    for line in text.splitlines():
        if line.startswith("/") and " " not in line.strip()[:1]: cur = "/".join(line.strip().split("/")[-2:])
        m = re.match(r"^\s+(\d+):\d+\s+error\s+.*?\s{2,}(\S+)\s*$", line)
        if m and cur and "%s:%s %s" % (cur, m.group(1), m.group(2)) not in seen: seen.append("%s:%s %s" % (cur, m.group(1), m.group(2)))
    return seen[:n] + (["+%d more" % (len(seen) - n)] if len(seen) > n else [])
tail = v.split("failing tests:", 1)[1] if "failing tests:" in v else ""
q = log("quality:full") if rc("quality:full") != 0 else ""
r["failing"] = {"tests": names(r"^✖ (.+?) \(\d[\d.]*ms\)$", tail),
                "requirements": names(r"^\s*✗ (REQ-[A-Z]+-\d+)", v),
                "quality": names(r"^(\S+\(\d+,\d+\): error TS\d+)", q) or lint_errors(q)}
r["passed"] = all(r[k]["exit"] == 0 for k in ("test_ops", "test", "build", "quality", "ui", "verify")) \
    and r["test"]["fail"] == 0 and r["test_ops"]["fail"] == 0 and sha.startswith(r["verify"]["passed_at"] or "-")
print(json.dumps(r, ensure_ascii=False))
' "$tmp" "$sha" "$tree" "$(deployer)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)") || return 1
  mkdir -p "$GATES_DIR"; printf '%s\n' "$json" >"$GATES_DIR/$tree.json"
  # Keep the end of each failed gate's output (2026-10-31: "npm test 486/487" with nothing to read).
  local g kept="$GATES_DIR/logs/$tree"
  rm -rf "$kept"
  for g in "${GATES[@]}"; do
    [ "$(cat "$tmp/$g.rc" 2>/dev/null)" = 0 ] && continue
    mkdir -p "$kept" && tail -400 "$tmp/$g.log" >"$kept/$g.log" 2>/dev/null
  done
  [ -d "$kept" ] && echo "Failed gate output: $kept"
  if [ -d "$GATES_DIR/logs" ]; then # keep the last 20 (ls fails on an empty dir: pipefail + set -e)
    ls -dt "$GATES_DIR"/logs/*/ 2>/dev/null | tail -n +21 | while IFS= read -r old; do rm -rf "$old"; done || true
  fi
  gates_summary "$GATES_DIR/$tree.json"
  gate_record "$tree" >/dev/null
}

gates_summary() { # gates_summary <record file>: one line
  python3 -Ic '
import json, sys
r = json.load(open(sys.argv[1]))
t, o, v = r.get("test") or {}, r.get("test_ops") or {}, r.get("verify") or {}
fails = [k + (" timeout" if (r.get(k) or {}).get("exit") == 142 and k not in ("test", "build") else "")
         for k in ("test_ops", "test", "build", "quality", "ui", "verify") if (r.get(k) or {}).get("exit") not in (0, None)]
f = r.get("failing") or {}
what = "; ".join("%s: %s" % (k, ", ".join(f[k])) for k in ("tests", "requirements", "quality") if f.get(k))
print("%s %s (tree %s) by %s at %s: npm test %s/%s, test:ops %s passed, build %s, quality %s, VCRM %s, FMEA %s%s" % (
    "PASSED" if r.get("passed") else "FAILED (" + ", ".join(fails or ["counts"]) + ")", r["sha"][:7], r["tree"][:7], r.get("by"), r.get("at"),
    t.get("pass"), t.get("tests"), o.get("pass"), "ok" if (r.get("build") or {}).get("exit") == 0 else "failed",
    "ok" if (r.get("quality") or {}).get("exit") == 0 else "failed", v.get("vcrm"), v.get("fmea"),
    " | failing " + what if what and not r.get("passed") else ""))
' "$1"
}

gate_record() { # gate_record <tree>: print the passing record for this exact tree as one JSON line, or fail
  [ -f "$GATES_DIR/$1.json" ] || return 1
  python3 -Ic '
import json, sys
r = json.load(open(sys.argv[1]))
if r.get("passed") is not True or r.get("tree") != sys.argv[2]:
    sys.exit(1)
print(json.dumps(r, ensure_ascii=False))
' "$GATES_DIR/$1.json" "$1"
}

req_get() { sed -n "/^$2=/{s///p;q;}" "$1"; } # req_get <request file> <key>: the first value (sed quits itself, no SIGPIPE)
req_set() { # req_set <request file> <key> <value>: atomic rewrite (the runner only reads *.req)
  { grep -v "^$2=" "$1"; echo "$2=$3"; } >"$1.tmp" && [ -f "$1" ] && mv -f "$1.tmp" "$1" || rm -f "$1.tmp"
}

gates_stale() { # gates_stale <request> <sha> <tree>: 0 when origin/main has moved past <sha> (an ancestor, not the tip, other tree)
  local repo tip; repo=$(req_get "$1" repo)
  tip=$(git --git-dir="$repo" rev-parse -q --verify refs/remotes/origin/main 2>/dev/null) || return 1
  [ -n "$tip" ] && [ "$tip" != "$2" ] || return 1
  [ "$(git --git-dir="$repo" rev-parse -q --verify "$tip^{tree}" 2>/dev/null)" != "$3" ] || return 1
  git --git-dir="$repo" merge-base --is-ancestor "$2" "$tip" 2>/dev/null
}

gates_defer() { # gates_defer <request> <sha> <tree> <reason> <counted 0|1>: move it behind the others; held at GATES_DEFER_MAX
  local req=$1 sha=$2 tree=$3 why=$4 n b
  n=$(req_get "$req" deferred); n=${n:-0}; [ "$5" = 1 ] && n=$((n + 1))
  if [ "$n" -ge "$GATES_DEFER_MAX" ]; then
    # Not "HELD passed": readers (gates result, claude-check-claims) must not take this for a pass.
    gates_result "$sha" "$tree" HELD "not admitted $n times ($why): taken out of the queue so the rest can run; enqueue it again when the Mac has room"
    rm -f "$req"
    phone -key "train-stalled-${sha:0:7}" -every 6h "Gauss: merge train request set aside" \
      "Gate run ${sha:0:7} could not start $n times ($why). The train goes on without it. Fixes itself: no. To do: nothing, unless you still need that run; then queue it again."
    return 0
  fi
  [ "$5" = 1 ] && req_set "$req" deferred "$n"
  # "9<epoch>" sorts after every usual request ("17...") and after earlier moves to the back.
  b=$(basename "$req"); mv -f "$req" "$GATES_QUEUE/9$(date +%s).$(printf '%06d' $((RANDOM)))-${b#*-}"
  gates_result "$sha" "$tree" DEFERRED "not admitted: $why (moved behind the other requests; $n of $GATES_DEFER_MAX)"
}

gates_result() { # gates_result <sha> <tree> <STATUS> <detail>: the one line a session or the ledger reads later
  mkdir -p "$GATES_DIR"
  printf '%s %s %s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" >>"$GATES_RESULTS"
  event gates_result "${1:0:7}" "$3 ${1:0:7}: $4" sha="$1" tree="$2" status="$3"
  # GAU-256: merge-train requests (GATES_STATUS_PR, set per request by the runner) carry a gauss/gates
  # commit status, so a GitHub ruleset can require a tested tree. Plain requests post nothing.
  if [ -n "${GATES_STATUS_PR:-}" ]; then
    case $3 in
      PASSED) gates_status_post "$1" success "$(gates_status_passed "$2")" ;;
      SKIPPED) [[ "$4" != "already passed"* ]] || gates_status_post "$1" success "$(gates_status_passed "$2")" ;;
      FAILED) gates_status_post "$1" failure "tree ${2:0:7} failed the gates (gates why ${1:0:7})" ;;
    esac
  fi
  return 0
}

gates_status_passed() { echo "tree ${1:0:7} passed: npm test, quality:full, build, ops"; } # the success text

gates_status_post() { # gates_status_post <sha> <pending|success|failure|error> <description>: never fails the caller
  # POST repos/<TRAIN_REPO>/statuses/<sha>, context gauss/gates, with the runner's own gh login. The repo is
  # public, so the description is fixed text plus short hashes: no paths, hosts or log lines. GitHub
  # unreachable (hotspot) is logged and the gate result stands; a missing status only blocks a merge.
  local sha=$1 state=$2 desc=${3:0:140} out rc=0
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "gauss/gates status not posted: bad sha '${sha:0:40}'" >&2; return 0; }
  case $state in pending|success|failure|error) ;; *) echo "gauss/gates status not posted: bad state '$state'" >&2; return 0 ;; esac
  command -v gh >/dev/null 2>&1 || { echo "gauss/gates status not posted for ${sha:0:7}: no gh" >&2; event gates_status "${sha:0:7}" "no gh: $state not posted" sha="$sha" state="$state" posted=no; return 0; }
  out=$(limited "${GAUSS_GATES_STATUS_S:-30}" gh api -X POST "repos/$TRAIN_REPO/statuses/$sha" \
    -f state="$state" -f context=gauss/gates -f description="$desc" 2>&1 >/dev/null) || rc=$?
  if [ "$rc" = 0 ]; then
    event gates_status "${sha:0:7}" "$state posted" sha="$sha" state="$state" posted=yes
  else
    out=${out%%$'\n'*}; out=${out:0:160}
    echo "$(date '+%F %T') gauss/gates $state for ${sha:0:7} not posted (exit $rc): $out" >&2
    event gates_status "${sha:0:7}" "$state not posted (exit $rc)" sha="$sha" state="$state" posted=no rc:="$rc"
  fi
  return 0
}

gates_queued() { # gates_queued <tree>: the queued request for that tree, by its tree= line: train_sync moves a request
  # to the merged head in place, so the file name keeps the tree it was queued with (2026-11-03: "gates result 0db616f"
  # said no request while #212's moved request was running it, and a re-enqueue would have queued it twice).
  local f; for f in "$GATES_QUEUE"/*.req; do [ -f "$f" ] && [ "$(req_get "$f" tree)" = "$1" ] && { echo "$f"; return 0; }; done; return 1
}

gates_resolve() { # gates_resolve <checkout-dir>|<commit>: sets G_SRC G_SHA G_TREE G_REPO
  if [ -d "$1" ]; then
    G_SRC=$(cd "$1" && pwd) || return 1
    [ -z "$(git -C "$G_SRC" status --porcelain)" ] \
      || { echo "$G_SRC has uncommitted or untracked files: commit them first (the queue gates commits)." >&2; return 1; }
    G_SHA=$(git -C "$G_SRC" rev-parse --verify HEAD) || return 1
  else
    # A commit is looked up in the current repo, then in this script's own repo (a fresh shell starts in
    # $HOME), then once more after a fetch (another session just pushed it). 9-10 Dec 2026: five
    # 'Unknown commit' stalls from shas typed in the wrong directory or from memory.
    local c tried="" fetched=""
    G_SHA=""
    for c in "$(git rev-parse --show-toplevel 2>/dev/null)" "$(live_dir 2>/dev/null)" "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"; do
      [ -n "$c" ] && [ -d "$c" ] && git -C "$c" rev-parse -q --git-dir >/dev/null 2>&1 || continue
      tried="$tried $c"
      G_SHA=$(git -C "$c" rev-parse -q --verify "$1^{commit}" 2>/dev/null) && { G_SRC=$c; break; }
      if [ -z "$fetched" ]; then # once: another session may have just pushed it (30 s cap: hotspot)
        fetched=1; limited 30 git -C "$c" fetch -q origin >/dev/null 2>&1
        G_SHA=$(git -C "$c" rev-parse -q --verify "$1^{commit}" 2>/dev/null) && { G_SRC=$c; break; }
      fi
    done
    [ -n "$G_SHA" ] || { echo "Unknown commit '$1' (looked in${tried:- no repo} and origin). Don't type shas: pass the checkout dir, or 'gates enqueue --pr N' to queue the PR's head." >&2; return 1; }
  fi
  G_TREE=$(git -C "$G_SRC" rev-parse "$G_SHA^{tree}") && G_REPO=$(git -C "$G_SRC" rev-parse --path-format=absolute --git-common-dir)
}

# A new head replaces the older heads of its branch still waiting (2026-10-31: three hand prunes of
# stale requests in one day, each costing a full gate slot). Never a commit already on origin/main:
# a queued main (for a deploy) is an ancestor of every branch that merged it. Never a commit that is
# still a branch's head (2026-11-02: queuing #210's head dropped the head of #158 under it, which has
# to pass on its own before #158 merges): only a branch whose head moved on supersedes.
gates_supersede() { # gates_supersede <new-sha> <new-request>
  local new=$1 keep=$2 r old tips fetched=
  for r in "$GATES_QUEUE"/*.req; do
    [ -f "$r" ] && [ "$r" != "$keep" ] || continue
    old=$(req_get "$r" sha)
    [ -n "$old" ] && [ "$old" != "$new" ] || continue
    git --git-dir="$G_REPO" merge-base --is-ancestor "$old" "$new" 2>/dev/null || continue
    if [ -z "$fetched" ]; then # once, and only with a candidate: origin's heads as they are now (30 s cap: hotspot)
      fetched=1
      GIT_TERMINAL_PROMPT=0 perl -e 'alarm shift; exec @ARGV' 30 git --git-dir="$G_REPO" fetch -q origin 2>/dev/null \
        || echo "(git fetch failed; judging branch heads by the refs already here)"
    fi
    git --git-dir="$G_REPO" merge-base --is-ancestor "$old" refs/remotes/origin/main 2>/dev/null && continue
    tips=$(gates_branch_tips "$old")
    [ -z "$tips" ] || { echo "Kept ${old:0:7}: still the head of $tips."; continue; }
    rm -f "$r" && echo "Superseded ${old:0:7}: ${new:0:7} contains it."
  done
}

gates_branch_tips() { # gates_branch_tips <sha>: the branches, here or on origin, whose head is <sha> (comma-separated)
  local ref h
  git --git-dir="$G_REPO" for-each-ref --points-at "$1" --format='%(refname)' refs/heads refs/remotes/origin \
    | while IFS= read -r ref; do
      case $ref in # not origin's copy of a branch that has moved on here: that newer head just isn't pushed yet
        refs/remotes/origin/*) h=$(git --git-dir="$G_REPO" rev-parse -q --verify "refs/heads/${ref#refs/remotes/origin/}") \
          && [ "$h" != "$1" ] && git --git-dir="$G_REPO" merge-base --is-ancestor "$1" "$h" && continue ;;
      esac
      echo "${ref#refs/}"
    done | paste -sd, -
}

gates_enqueue() { # gates_enqueue <checkout-dir>|<commit> [--pr N [--final]]: queue a gate run for that commit's tree, start the runner
  # --pr N puts it on the merge train (train_sync, train_merge): main is merged in before the run
  # and the PR is merged after a pass, when the standing approval's conditions hold.
  # --final: the PR can merge now (Josh approved it, or its conflict was resolved), so gate it even if
  # it already passed and was held for a person with nothing of its own changed since (train_waits).
  # 'gates enqueue --pr N [--final]' with no commit queues the PR's head as GitHub has it, so no sha
  # is ever typed by hand (9-10 Dec 2026: five stalls from mistyped or guessed shas).
  local prhead=""
  if [ "${1:-}" = --pr ]; then
    [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "usage: $0 gates enqueue --pr <number> [--final]" >&2; return 2; }
    prhead=$(gh pr view "$2" --repo "$TRAIN_REPO" --json headRefOid -q .headRefOid 2>/dev/null) && [[ "$prhead" =~ ^[0-9a-f]{40}$ ]] \
      || { echo "Could not read PR #$2's head from GitHub (gh auth or network)." >&2; return 1; }
    echo "PR #$2 head on GitHub: ${prhead:0:12}"
    set -- "$prhead" "$@"
  fi
  gates_resolve "${1:?usage: $0 gates enqueue <checkout-dir>|<commit>|--pr N [--pr N [--final]]}" || return 1
  local sha=$G_SHA tree=$G_TREE f pr="" final="" frombox=""
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --pr) pr=${2:-}; [[ "$pr" =~ ^[0-9]+$ ]] || { echo "usage: $0 gates enqueue <checkout-dir>|<commit> --pr <number> [--final]" >&2; return 2; }; shift 2 ;;
      --final) final=1; shift ;;
      --from-box) frombox=1; shift ;;
      "") shift ;;
      *) echo "unknown option $1 (expected --pr N [--final], or --from-box)" >&2; return 2 ;;
    esac
  done
  [ -z "$final" ] || [ -n "$pr" ] || { echo "--final needs --pr N" >&2; return 2; }
  if [ -n "$pr" ]; then # VC-003 (12 Dec 2026): a fork's or a stranger's PR is not gated (its code would run on the gate box)
    local trc=0; train_trusted "$pr" || trc=$?
    case $trc in
      0) ;;
      2) echo "Refused: GitHub didn't say who opened PR #$pr (gh auth or network); nothing queued." >&2; return 1 ;;
      *) echo "Refused: PR #$pr is from a fork or an author outside the train list ($TRAIN_AUTHORS); nothing queued. Josh gates and merges it by hand." >&2; return 1 ;;
    esac
  fi
  if [ -n "$pr" ] && [ -z "$prhead" ] && [ "${GAUSS_GATES_OFFLINE:-0}" != 1 ]; then # a typed sha that isn't the PR's head gates the wrong code
    prhead=$(gh pr view "$pr" --repo "$TRAIN_REPO" --json headRefOid -q .headRefOid 2>/dev/null) || prhead=""
    [ -z "$prhead" ] || [ "$prhead" = "$sha" ] \
      || echo "warning: ${sha:0:7} is not PR #$pr's head on GitHub (${prhead:0:7}); 'gates enqueue --pr $pr' queues the head." >&2
  fi
  if [ -n "$frombox" ]; then # a deploy record from the gatebox: merged code only (checked again before the record is written)
    [ -z "$pr" ] || { echo "--from-box is for deploy records of commits on origin/main, not for PRs (--pr)" >&2; return 2; }
    gatebox_ops || { echo "Refused: --from-box needs the gatebox file's merge and ops trust lines (lines 2 and 3 of $WATCH_DIR/gatebox, or GAUSS_GATEBOX_TRUST=merge and GAUSS_GATEBOX_OPS=ops); a deploy record is more trust than a merge. To gate it on this Mac: gates enqueue ${sha:0:7}" >&2; return 1; }
    gates_on_main "$G_REPO" "$sha" || { echo "Refused: ${sha:0:7} is not on origin/main; a gatebox deploy record is for merged code only." >&2; return 1; }
  fi
  [ -z "$final" ] || rm -f "$GATES_DIR/held/$pr" # the wait is over: this run is the one before the merge
  if gate_record "$tree" >/dev/null; then
    if [ -z "$pr" ]; then
      gates_result "$sha" "$tree" SKIPPED "already passed: $(gates_summary "$GATES_DIR/$tree.json")"
      echo "Already passed: ${sha:0:7} (tree ${tree:0:7}) has a passing gate record; nothing queued."; return 0
    fi
    # On the train a pass is not the end (4 Nov: #209 passed as a draft and was HELD; marked ready and
    # re-queued, it got "already passed" and nothing merged it, while main moved on). A head that still
    # contains main goes straight to train_merge; one main has moved past is queued, so train_sync merges
    # main in and the merged tree is gated.
    git --git-dir="$G_REPO" fetch -q origin 2>/dev/null || { echo "Fetch failed: not reusing cached main or merge evidence." >&2; return 1; }
    if git --git-dir="$G_REPO" merge-base --is-ancestor refs/remotes/origin/main "$sha" 2>/dev/null; then
      echo "Already passed: ${sha:0:7} (tree ${tree:0:7}); merging PR #$pr if the train's rules hold."
      gates_status_post "$sha" success "$(gates_status_passed "$tree")" # GAU-256: the head GitHub would merge
      if train_merge "$pr" "$sha" "$tree" "$G_REPO"; then echo "Merged PR #$pr."
      else echo "Not merged: $(tail -1 "$GATES_RESULTS" | cut -d' ' -f4-)"; fi
      return 0
    fi
    echo "Already passed: ${sha:0:7}, but main has moved past it: queueing it so the train merges main in and gates that."
  fi
  mkdir -p "$GATES_QUEUE"
  if f=$(gates_queued "$tree"); then
    echo "Already queued: tree ${tree:0:7} ($(req_get "$f" sha | cut -c1-7), by $(req_get "$f" by))."
    # 18 Nov: a tree queued for gates only and then enqueued with --pr kept no PR, so its pass never
    # merged. Put the request on the train (atomic rewrite; the runner only reads *.req).
    if [ -n "$pr" ] && { [ "$(req_get "$f" pr)" != "$pr" ] || { [ -n "$final" ] && [ -z "$(req_get "$f" final)" ]; }; }; then
      { grep -v -e '^pr=' -e '^final=' "$f"; echo "pr=$pr"; [ -z "$final" ] || echo "final=1"; } >"$f.tmp" && [ -f "$f" ] && mv -f "$f.tmp" "$f" \
        && echo "It is on the merge train for PR #$pr now." || rm -f "$f.tmp"
    fi
    if [ -n "$frombox" ] && [ -z "$(req_get "$f" pr)" ] && [ "$(req_get "$f" frombox)" != 1 ]; then
      req_set "$f" frombox 1 && echo "Its record will come from the gatebox's full gate now."
    fi
  else
    f="$GATES_QUEUE/$(python3 -Ic 'import time; print("%.6f" % time.time())')-$tree.req"
    printf 'sha=%s\ntree=%s\nrepo=%s\nnode=%s\nby=%s\nqueued=%s\npr=%s\n' "$sha" "$tree" "$G_REPO" "$NODE" "$(deployer)" "$(date +%s)" "$pr" >"$f.tmp"
    [ -z "$final" ] || echo "final=1" >>"$f.tmp"
    [ -z "$frombox" ] || echo "frombox=1" >>"$f.tmp"
    mv "$f.tmp" "$f"
    event gates_queued "${sha:0:7}" "gate run queued for ${sha:0:7}" sha="$sha" tree="$tree" by="$(deployer)"
    gates_supersede "$sha" "$f"
    echo "Queued ${sha:0:7} (tree ${tree:0:7}); $(ls "$GATES_QUEUE" | grep -c '\.req$') in the queue."
  fi
  # GAU-256: a train request is pending on GitHub until the runner posts its verdict.
  [ -z "$pr" ] || gates_status_post "$(req_get "$f" sha)" pending "queued for the gates (tree ${tree:0:7})"
  echo "Result later (any session, or the ledger): $0 gates result ${sha:0:7}   (or: tail -1 \"$GATES_RESULTS\")"
  gates_start
}

gates_runner_pid() { local p; p=$(cat "$GATES_RUNNER/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo "$p"; }

gates_runner_src() { # the commit the runner's copy came from, while runner.src still describes that copy
  local blob
  [ -f "$GATES_SRC" ] && blob=$(git hash-object --no-filters "$GATES_DIR/runner.sh" 2>/dev/null) \
    && [ "$(req_get "$GATES_SRC" blob)" = "$blob" ] && req_get "$GATES_SRC" sha
}

# The runner outlives the checkout that queued it (sessions' worktrees get removed): it runs a copy,
# renamed into place so a runner still reading the old copy keeps it. Refreshed on enqueue, even with
# a runner alive (2026-10-31: a runner that never idles kept running old queue code for days); the
# runner re-runs itself when it sees the new copy. Only forward (2026-11-03: an enqueue from an older
# branch replaced the merge-train runner of PR #218 with its own script): runner.src names the commit
# the copy came from. GAU-258 (2 Dec): the runner merges PRs, so it must never run a candidate's
# code. The copy is taken from git's object store at the control revision, never from the enqueuing
# checkout's file: the pinned commit (`gates pin <sha>`, which must be on origin/main) or else origin/main.
# Code from a commit that is not on origin/main is always replaced; along main it only moves forward,
# so a checkout with a stale origin/main can't roll it back.
GATES_PIN="$GATES_DIR/control.pin" # sha=<commit on origin/main>: the reviewed revision the runner runs
# The oldest commit a pin may name: the runner-pin code itself (GAU-258), so a pin can never reinstall the
# older runner that took its script from the enqueuing checkout. Empty turns the floor off (tests only).
GATES_PIN_FLOOR="${GAUSS_GATES_PIN_FLOOR-db5314ce6e387232f15c93dfa40c09914bf9357b}"

gates_pin_floor_ok() { # gates_pin_floor_ok <dir> <sha>: the pin contains the floor commit (a missing floor fails closed)
  [ -z "$GATES_PIN_FLOOR" ] || git -C "$1" merge-base --is-ancestor "$GATES_PIN_FLOOR" "$2" 2>/dev/null
}

gates_control_rev() { # gates_control_rev <dir>: the control commit for checkouts of <dir>'s repo (pin, else origin/main)
  local dir=$1 pin main
  main=$(git -C "$dir" rev-parse -q --verify 'refs/remotes/origin/main^{commit}') || return 1
  if [ -f "$GATES_PIN" ]; then
    pin=$(req_get "$GATES_PIN" sha)
    [[ "$pin" =~ ^[0-9a-f]{40}$ ]] && git -C "$dir" merge-base --is-ancestor "$pin" "$main" 2>/dev/null || return 2
    gates_pin_floor_ok "$dir" "$pin" || return 3
    echo "$pin"
  else
    echo "$main"
  fi
}

gates_refresh_runner() {
  local run="$GATES_DIR/runner.sh" dir pre path want blob was rc=0 main
  dir=$(cd "$(dirname "$0")" && pwd) && pre=$(git -C "$dir" rev-parse --show-prefix 2>/dev/null) || {
    [ -f "$run" ] && { echo "Runner kept: $0 is not in a git checkout, so it can't name the control revision."; return 0; }
    echo "No gate runner installed: $0 is not in a git checkout." >&2; return 1; }
  path="$pre${0##*/}"
  want=$(gates_control_rev "$dir") || rc=$?
  if [ "$rc" != 0 ]; then
    if [ "$rc" = 2 ]; then echo "Gate runner pin $(req_get "$GATES_PIN" sha | cut -c1-7) is not on origin/main here: not refreshing." >&2
    elif [ "$rc" = 3 ]; then echo "Gate runner pin $(req_get "$GATES_PIN" sha | cut -c1-7) is older than the runner-pin code (GAU-258): not refreshing." >&2
    else echo "No origin/main in $dir: not refreshing the gate runner." >&2; fi
    [ -f "$run" ] && return 0 || return 1
  fi
  blob=$(git -C "$dir" rev-parse -q --verify "$want:$path") || { echo "No $path at ${want:0:7}: gate runner not refreshed." >&2; [ -f "$run" ]; return; }
  was=$(gates_runner_src) || was="" # none or stale (runner.sh changed without it): replace
  [ "$was" = "$want" ] && return 0 # already the control revision
  # Only forward along main without a pin: a copy this code installed (ctl=1: it came from a control revision,
  # so it was on origin/main when installed) that is newer than this checkout's origin/main stays. A copy
  # without ctl=1 (an older script's, or written by hand) is never trusted to be reviewed, so it is replaced.
  # A repo without the runner's commit (a separate clone) can't tell which is newer: keep the runner.
  if [ -n "$was" ] && [ ! -f "$GATES_PIN" ] && [ "$(req_get "$GATES_SRC" ctl)" = 1 ] \
    && ! git -C "$dir" cat-file -e "$was^{commit}" 2>/dev/null; then
    echo "Runner kept: it runs ${was:0:7}, which this checkout's repo doesn't have, so it can't tell which is newer. Fetch to update it."
    return 0
  fi
  if [ -n "$was" ] && [ ! -f "$GATES_PIN" ] && [ "$(req_get "$GATES_SRC" ctl)" = 1 ] \
    && git -C "$dir" merge-base --is-ancestor "$want" "$was" 2>/dev/null; then
    echo "Runner kept: it runs ${was:0:7} (on main), newer than this checkout's origin/main ${want:0:7}. Fetch to update it."
    return 0
  fi
  git -C "$dir" cat-file blob "$blob" >"$run.$$" && chmod +x "$run.$$" && mv -f "$run.$$" "$run" || { rm -f "$run.$$"; return 1; }
  printf 'sha=%s\nblob=%s\nfrom=%s\nat=%s\nctl=1\n' "$want" "$blob" "$dir" "$(date +%s)" >"$GATES_SRC.$$" && mv -f "$GATES_SRC.$$" "$GATES_SRC"
  [ -z "$was" ] || echo "Gate runner now runs ${want:0:7} (was ${was:0:7})$([ -f "$GATES_PIN" ] && echo ', pinned')."
}

gates_pin() { # gates_pin <sha>|--clear|status: set the reviewed control revision the runner runs (a person's step)
  local arg=${1:-status} dir sha
  dir=$(cd "$(dirname "$0")" && pwd)
  case $arg in
    status) if [ -f "$GATES_PIN" ]; then echo "gate runner pinned to $(req_get "$GATES_PIN" sha) (by $(req_get "$GATES_PIN" by) at $(req_get "$GATES_PIN" at))"
            else echo "gate runner follows origin/main (no pin)"; fi ;;
    --clear) rm -f "$GATES_PIN"; echo "Pin cleared: the runner follows origin/main from the next enqueue." ;;
    *) git -C "$dir" fetch -q origin main 2>/dev/null || echo "warning: fetch failed; checking against this checkout's origin/main (main is never rewritten)." >&2
       sha=$(git -C "$dir" rev-parse -q --verify "$arg^{commit}") || { echo "Unknown commit: $arg" >&2; return 1; }
       git -C "$dir" merge-base --is-ancestor "$sha" refs/remotes/origin/main || { echo "Refused: ${sha:0:7} is not on origin/main (only reviewed, merged code may run the train)." >&2; return 1; }
       gates_pin_floor_ok "$dir" "$sha" || { echo "Refused: ${sha:0:7} is older than the runner-pin code (GAU-258, ${GATES_PIN_FLOOR:0:7}): it would reinstall the old runner." >&2; return 1; }
       mkdir -p "$GATES_DIR"
       printf 'sha=%s\nby=%s\nat=%s\n' "$sha" "$(id -un)" "$(date -u +%FT%TZ)" >"$GATES_PIN.$$" && mv -f "$GATES_PIN.$$" "$GATES_PIN"
       echo "Pinned the gate runner to ${sha:0:7}; the next enqueue or 'gates restart' installs it." ;;
  esac
}

gates_start() { # start the one runner, detached from this session (own session id, no terminal), if none runs
  local p
  mkdir -p "$GATES_DIR" "$LOGS"
  gates_refresh_runner || return 1
  if p=$(gates_runner_pid); then echo "The gate runner is working (pid $p)."; return 0; fi
  [ "${GAUSS_GATES_START:-1}" = 1 ] || return 0 # tests
  (cd "$GATES_DIR" && nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' /bin/bash "$GATES_DIR/runner.sh" gates run \
    </dev/null >>"$LOGS/gates-runner.log" 2>&1 &)
  echo "Gate runner started (log: $LOGS/gates-runner.log)."
}

proc_tree() { # proc_tree <pid>: that process and everything it started, parents first (the real ps: tests stub ps)
  /bin/ps -axo pid=,ppid= | awk -v root="$1" '{ pp[$1] = $2; id[NR] = $1 }
    END { want[root] = 1; print root
      do { more = 0; for (i = 1; i <= NR; i++) if (!want[id[i]] && want[pp[id[i]]]) { want[id[i]] = 1; print id[i]; more = 1 } } while (more) }'
}

# gates restart (25 Nov): a runner stuck in a hung step was stopped by hand, and stopping its step first made
# it write a result and drop the request. This stops the runner and its whole run without a result, so every
# request stays queued; clears the shared gate lock when the process that owns it is gone; starts a runner.
gates_restart() {
  local p pids="" k owner n
  if p=$(gates_runner_pid); then
    for k in $(proc_tree "$p"); do [ "$k" = "$$" ] && { echo "gates restart can't run from inside the runner's own run." >&2; return 1; }; done
    # Frozen first, parents before children, so nothing in the run sees a child die and writes a result
    # for it; then killed. The second look catches a process started in between.
    for k in $(proc_tree "$p"); do kill -STOP "$k" 2>/dev/null || true; done
    pids=$(proc_tree "$p")
    for k in $pids; do kill -STOP "$k" 2>/dev/null || true; done
    for k in $pids; do kill -KILL "$k" 2>/dev/null || true; done
    echo "Stopped the gate runner (pid $p) and its run ($(wc -w <<<"$pids" | tr -d ' ') processes); no result written."
    event gates-restart gates "runner $p and its run stopped by hand; requests stay queued" pid:="$p"
  else
    echo "No gate runner was working."
  fi
  rm -rf "$GATES_RUNNER"
  if [ -d "$GATE_LOCK" ]; then
    owner=$(awk '{print $1}' "$GATE_LOCK/owner" 2>/dev/null || true)
    if [[ "$owner" =~ ^[0-9]+$ ]] && ! kill -0 "$owner" 2>/dev/null; then
      rm -rf "$GATE_LOCK"; echo "Cleared the gate lock: its owner (pid $owner) is gone."
    elif [ -n "$owner" ]; then echo "Gate lock kept: its owner (pid $owner) is alive."
    else echo "Gate lock kept: it names no owner (a gate run by hand?). If nothing is gating: rmdir \"$GATE_LOCK\""; fi
  fi
  n=$(ls "$GATES_QUEUE" 2>/dev/null | grep -c '\.req$' || true)
  echo "$n in the queue."
  gates_start
}

gatebox_ssh() { # gatebox_ssh <host> <limit s> <request words...>: one request to the gate user's forced command
  # BatchMode: never a prompt. The host key is pinned in its own file on first contact (the tailnet has
  # already authenticated the machine); a changed key is refused, and the run falls back to this Mac.
  # macOS has no timeout(1): perl sets the alarm and execs ssh, which SIGALRM then ends (exit 142).
  local host=$1 lim=$2 alias=${GATEBOX%% *}; shift 2
  perl -e 'alarm shift; exec @ARGV' "$lim" ssh -i "$GATEBOX_KEY" -p "$(gb_port "$host")" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=4 -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=\"$GATEBOX_HOSTS\"" -o HostKeyAlias="$(gb_host "$alias")" \
    "gate@$(gb_host "$host")" "$*" </dev/null
}
gatebox_hosts_ok() { # gatebox_hosts_ok: every configured address is a plain host name or IP (before any reaches ssh), and the key is there
  local h
  for h in $GATEBOX; do
    [[ "$h" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*(:[1-9][0-9]{0,4})?$ ]] && [ "$(gb_port "$h")" -le 65535 ] || { echo "gatebox: not a host name: $h"; return 1; }
  done
  [ -r "$GATEBOX_KEY" ] || { echo "gatebox: no key at $GATEBOX_KEY"; return 1; }
}
gatebox_fallback() { # gatebox_fallback <sha> <why>: say it, and text once per 6 h that gates run on this Mac
  # A from-box request never falls back to this Mac: it ends ERROR with no record (gates_from_box).
  [ -z "${GATES_FROM_BOX:-}" ] || { echo "$(date '+%F %T') gatebox could not run the full gate on ${1:0:7} ($2); from box: nothing runs here"; return 0; }
  echo "$(date '+%F %T') gatebox could not screen ${1:0:7} ($2); gating here"
  phone -key gatebox-fallback -every 6h "Gates on the Mac" "Talos could not check ${1:0:7} ($2), so the Mac runs it. Check: gauss-services.sh gates box"
}
gatebox_tscheck() { # gatebox_tscheck <sha> <tree> <host>: the box is up but Tailscale SSH wants a person's approval: WAITING, no Mac run
  # 8 Dec 2026: the box answered, so this is not an outage; running the whole gates on the Mac instead only met
  # the job guard and stalled the train for hours. The request stays queued; one WAITING line per commit and
  # outage, and one text per 2 h under the key gauss-talos-link uses too (so the two never text twice).
  local last out
  echo "$(date '+%F %T') gatebox $3 needs a Tailscale SSH approval: ${1:0:7} stays queued (no Mac run)"
  last=$(awk -v s="$1" '$2 == s' "$GATES_RESULTS" 2>/dev/null | tail -1 | cut -d' ' -f4)
  [ "$last" = WAITING ] || gates_result "$1" "$2" WAITING "gatebox needs Tailscale SSH approval ($3): the request stays queued; gauss-talos-link --apply moves the gatebox to sshd on :2222 once Talos has it"
  # The link fixer, if installed on this Mac, first: it moves the gatebox to Talos's own sshd (:2222) when that
  # verifies, or texts Josh his own approval link under the same key, so the text below is then rate-limited away.
  if [ -x "$TALOS_LINK" ]; then
    out=$("$TALOS_LINK" --apply --quiet </dev/null 2>&1) || true
    echo "$(date '+%F %T') gauss-talos-link: ${out##*$'\n'}"
  fi
  # No link here: the gate user's check link is never kept or sent (gauss-talos-link texts Josh his own).
  local t="Talos needs a Tailscale SSH approval" m="Gates are waiting for Talos. To do: approve the link in the Tailscale app, or run the kit mode --sshd-alt-port at Talos."
  alert_event talos-ts-check 2h "$t" "$m"
  [ -x "$ARGO" ] && "$ARGO" notify -level warn -key talos-ts-check -every 2h "$t" "$m" >/dev/null 2>&1
  return 0
}
gatebox_tscheck_seen() { # gatebox_tscheck_seen <file>: 0 when the file holds the Tailscale SSH check text; the link in it is removed either way
  local f=$1 hit=1
  [ -f "$f" ] || return 1
  grep -qF "$GATEBOX_TSCHECK_TEXT" "$f" && hit=0
  sed_i -E 's#https://login\.tailscale\.com/[^[:space:]]*#<Tailscale check link removed>#g' "$f"
  return "$hit"
}
gates_prescreen() { # gates_prescreen <sha> <tree> [ops] [run token]: 0 the gatebox failed the commit (result written); 2 it passed that exact commit; 1 it said nothing: gate it here; 3 Tailscale SSH wants an approval: keep it queued
  local sha=$1 tree=$2 ops=${3:-} tok=${4:-} log att rc=0 last host n try=0 t0 now st stw delay ping err
  GATEBOX_OPS_PASSED="" # set to the commit when the gatebox also passed its ops tests ("ops" or "full")
  GATEBOX_FULL_PASSED="" # set to the commit when the gatebox's full gate (UI, verify) passed it on its tree ("full")
  [ -n "$GATEBOX" ] || return 1
  n=$(gatebox_hosts_ok) || { echo "$n; gating here"; return 1; }
  host=$(gatebox_reach) || return 1
  mkdir -p "$GATES_DIR/logs"; log="$GATES_DIR/logs/gatebox-${sha:0:12}.log"; att="$log.attempt"
  # Readiness first (v3 "ping"): a box that says not-ready (no Node, low disk) is not sent the commit.
  err="$GATES_DIR/logs/gatebox-ping.err"
  ping=$(gatebox_ssh "$host" 30 ping 2>"$err") || true; ping=${ping%%$'\n'*}
  if gatebox_tscheck_seen "$err"; then rm -f "$err"; gatebox_tscheck "$sha" "$tree" "$host"; return 3; fi
  rm -f "$err"
  if [[ "$ping" == not-ready* ]]; then
    event gates-gatebox gates "gatebox not ready" sha="$sha" host="$host" why="$ping"
    gatebox_fallback "$sha" "${ping%% node=*}"; return 1
  fi
  echo "$(date '+%F %T') gatebox $host: screening ${sha:0:7} ..."
  t0=$(date +%s)
  while :; do
    try=$((try + 1)); rc=0
    # Every attempt is appended (a retry used to overwrite the first attempt's log); the last is parsed.
    printf '=== attempt %s %s %s\n' "$try" "$(date '+%F %T')" "$host" >>"$log"
    gatebox_ssh "$host" "$GATEBOX_TIMEOUT_S" "$GATEBOX_REPO" "$sha" ${ops:+"$ops"} ${tok:+"run=$tok"} >"$att" 2>&1 || rc=$?
    if gatebox_tscheck_seen "$att"; then cat "$att" >>"$log"; gatebox_tscheck "$sha" "$tree" "$host"; return 3; fi # switched on mid-run
    cat "$att" >>"$log"
    case "$rc" in 255 | 142) ;; *) break ;; esac
    now=$(date +%s)
    st=$(gatebox_ssh "$host" 30 status "$sha" ${ops:+"$ops"} 2>/dev/null) || true; st=${st%%$'\n'*}
    read -r _ _ stw _ <<<"$st"
    case "$st" in
      "repo not allowed: status"*) break ;; # a v2 runner: its job ended with the session
      "job "*" queued "* | "job "*" running "*)
        [ $((now - t0)) -lt "$GATEBOX_JOB_S" ] || break
        echo "$(date '+%F %T') gatebox: connection lost (exit $rc), the job is still $stw; reattaching" ;;
      "job "*) echo "$(date '+%F %T') gatebox: connection lost (exit $rc), the job is $stw; reattaching" ;;
      *)
        [ $((now - t0)) -lt "$GATEBOX_WAIT_S" ] || break
        echo "$(date '+%F %T') gatebox: connection lost (exit $rc) and no answer now; trying again" ;;
    esac
    [ "$try" -lt 12 ] || break
    case "$st" in "job "*" done "* | "job "*" error "* | "job "*" gaveup "* | "job "*" lost "* | "job "*" none"*) delay=0 ;;
      *) delay=$((GATEBOX_RETRY_S << (try > 4 ? 3 : try - 1))) ;; esac
    sleep "$delay"
    host=$(gatebox_pick) || host=${host}
  done
  last=$(grep -E '^gates rc=' "$att" | tail -1)
  # gauss-gate-run prints "gates rc=N in S s on <sha>" after the gates ran; without that line (ssh 255, busy 75,
  # sha not on GitHub 65, fetch 69, a lost job) the gatebox said nothing about the commit.
  if [ "$rc" = 0 ] && [[ "$last" == "gates rc=0 "* ]]; then
    # A pass counts for merging only when the line names this commit (gauss-gate-run prints "... on <sha>").
    if [[ "$last" == *" on $sha" ]]; then
      echo "$(date '+%F %T') gatebox passed ${sha:0:7} ($last)"
      if [ "$ops" = ops ] || [ "$ops" = full ]; then
        if n=$(gatebox_ops_ok "$sha" "$att"); then GATEBOX_OPS_PASSED=$sha; echo "$(date '+%F %T') gatebox ops tests passed ${sha:0:7} ($n)"
        elif n=$(gatebox_ops_failed "$sha" "$att"); then
          if [ "$GATES_OPS_MAC_FALLBACK" = 1 ] && [ "$ops" = ops ]; then
            echo "$(date '+%F %T') gatebox ops tests: $n; GAUSS_OPS_MAC_FALLBACK=1: ops tests here"
          else # VS-001: the PR's own failure; its code is not run again here
            event gates-gatebox gates "ops tests failed on the gatebox" sha="$sha" host="$host"
            local what; what=$(gates_log_findings brief "$att")
            gates_result "$sha" "$tree" FAILED "test:ops on gatebox $host: $n${what:+; $what}; nothing ran here; log $log"
            return 0
          fi
        else n=$(grep -E '^ops (rc=|skipped)' "$att" | tail -1)
          if [ "$ops" = ops ]; then echo "$(date '+%F %T') gatebox ops tests: ${n:-no ops line (an older gauss-gate-run?)}; ops tests here"
          else echo "$(date '+%F %T') gatebox ops tests: ${n:-no ops line (an older gauss-gate-run?)}"; fi
        fi
      fi
      if [ "$ops" = full ] && [ "$GATEBOX_OPS_PASSED" = "$sha" ]; then
        n=$(grep -E '^full (rc=|skipped)' "$att" | tail -1)
        if [ "$n" = "${n%% tree=*} tree=$tree" ] && [[ "$n" =~ ^full\ rc=0\ in\ [0-9]+\ s\ on\ $sha\ tree= ]]; then
          GATEBOX_FULL_PASSED=$sha; echo "$(date '+%F %T') gatebox full gate passed ${sha:0:7} ($n)"
        elif [[ "$n" =~ ^full\ rc=([0-9]+)\ in\ [0-9]+\ s\ on\ ([0-9a-f]{40})\  ]] && [ "${BASH_REMATCH[1]}" != 0 ] && [ "${BASH_REMATCH[2]}" = "$sha" ]; then
          event gates-gatebox gates "full gate failed on the gatebox" sha="$sha" host="$host"
          local what; what=$(gates_log_findings brief "$att")
          gates_result "$sha" "$tree" FAILED "full gate on gatebox $host (test:ui:gate, verify): ${n%% tree=*}${what:+; $what}; nothing ran here; log $log"
          return 0
        else echo "$(date '+%F %T') gatebox full gate: ${n:-no full line (an older gauss-gate-run?)}"; fi
      fi
      return 2
    fi
    echo "$(date '+%F %T') gatebox passed ${sha:0:7} ($last), without naming the commit; full gates here next"; return 1
  fi
  if { [ "$rc" -ge 1 ] && [ "$rc" -le 63 ]; } || [ "$rc" = 124 ]; then
    if [[ "$last" == "gates rc=$rc "* ]]; then
      event gates-gatebox gates "failed on the gatebox" sha="$sha" rc:="$rc" host="$host"
      local what; what=$(gates_log_findings brief "$att") # by name, so the result line says which test (see gates why)
      [ "$rc" = 124 ] && what="time limit on the gatebox${what:+; $what}"
      gates_result "$sha" "$tree" FAILED "on gatebox $host (npm ci, test, quality:full, build): $last${what:+; $what}; log $log"
      return 0
    fi
  fi
  if [ "$rc" = 142 ]; then
    event gates-gatebox gates "gatebox screen timed out" sha="$sha" host="$host" seconds:="$GATEBOX_TIMEOUT_S"
    gatebox_fallback "$sha" "exit 142: no answer in ${GATEBOX_TIMEOUT_S} s"; return 1
  fi
  gatebox_fallback "$sha" "exit $rc: $(grep -v '^$' "$att" 2>/dev/null | tail -1)"
  return 1
}

# gates box (1 Dec 2026): the one status command for the remote gate path, in the order things depend on
# each other. One line per stage; exit = the first stage that failed (0 = all fine). Plain checks only:
# a TCP connect, `tailscale ping`, two requests to the gate user's forced command. No shell, no model.
#   1 reach   ssh port of a configured address answers
#   2 tunnel  tailscale ping: direct or relay (DERP) both pass; no reply fails; a LAN address is skipped
#   3 ssh     the forced command answers "ping", and a shell request ("id") is refused (rc 64): urgent text if not
#   4 runner  gauss-gate-run v3 says ready (Node, disk, lock, current job)
gates_box() {
  local host out rc ping
  [ -n "$GATEBOX" ] || { echo "gatebox: off (no address in $WATCH_DIR/gatebox)"; return 1; }
  out=$(gatebox_hosts_ok) || { echo "gatebox: $out"; return 1; }
  echo "gatebox ${GATEBOX}${GATEBOX_TRUST:+ (trust: $GATEBOX_TRUST${GATEBOX_OPS:+, $GATEBOX_OPS})}"
  if ! host=$(gatebox_pick); then printf '1 reach   FAIL  no address answers on its ssh port (%s)\n' "$GATEBOX"; return 1; fi
  printf '1 reach   ok    %s port %s\n' "$(gb_host "$host")" "$(gb_port "$host")"
  if [[ "$host" =~ ^(10|172|192)\. ]] && [[ ! "$host" =~ ^100\. ]]; then printf '2 tunnel  skip  %s is a LAN address\n' "$host"
  elif ! command -v "$TAILSCALE" >/dev/null 2>&1; then printf '2 tunnel  skip  no tailscale CLI\n'
  else
    rc=0; out=$("$TAILSCALE" ping -c 1 --timeout 5s "$(gb_host "$host")" 2>&1 | grep '^pong') || rc=$?; out=${out%%$'\n'*}
    if [ "$rc" != 0 ]; then printf '2 tunnel  FAIL  tailscale ping: no reply\n'; return 2; fi
    case "$out" in *"via DERP("*) printf '2 tunnel  ok    relay %s\n' "$(grep -o 'DERP([^)]*)' <<<"$out")" ;;
      *) printf '2 tunnel  ok    direct (%s)\n' "$(sed -E 's/.* via ([^ ]+) .*/\1/' <<<"$out")" ;; esac
  fi
  ping=$(gatebox_ssh "$host" 30 ping 2>/dev/null) || true; ping=${ping%%$'\n'*}
  local err="${TMPDIR:-/tmp}/gatebox-id.$$.err"
  rc=0; out=$(gatebox_ssh "$host" 30 id 2>"$err") || rc=$?; out=${out%%$'\n'*}
  if gatebox_tscheck_seen "$err"; then
    rm -f "$err"; printf '3 ssh     FAIL  Tailscale SSH on port %s asks for an approval (never opened here): approve it in the Tailscale app, or the kit --sshd-alt-port at Talos, then gauss-talos-link --apply\n' "$(gb_port "$host")"; return 3
  fi
  [ -n "$out" ] || out=$(awk 'NF { print; exit }' "$err" 2>/dev/null); rm -f "$err"
  if [ "$rc" != 64 ] || [[ "$out" != "repo not allowed: id"* ]]; then
    printf '3 ssh     FAIL  a shell request was not refused (exit %s: %s)\n' "$rc" "${out:-no answer}"
    if [ "$rc" != 255 ] && [ "$rc" != 142 ]; then
      event gates-gatebox gates "gatebox forced command not enforced" host="$host" rc:="$rc"
      [ -x "$ARGO" ] && "$ARGO" notify -level urgent -key gatebox-forced-command -every 6h "Talos gate login not restricted" \
        "The gate login on Talos answered a command it should refuse. Gates stay on the Mac until it is checked." >/dev/null 2>&1
    fi
    return 3
  fi
  printf '3 ssh     ok    forced command only (shell request refused)\n'
  case "$ping" in
    "ready v3 "* | "ready v4 "*) printf '4 runner  ok    %s\n' "$ping" ;; # v4 (GAU-278): adds the "full" request
    "not-ready "*) printf '4 runner  FAIL  %s\n' "$ping"; return 4 ;;
    "repo not allowed: ping"*) printf '4 runner  FAIL  old gauss-gate-run (v2): no durable jobs; install v3 (scripts/ops/gatebox/install-gate-run.sh)\n'; return 4 ;;
    *) printf '4 runner  FAIL  no answer to ping (%s)\n' "${ping:-empty}"; return 4 ;;
  esac
}

# Diagnosing a failed gate (`gates why <commit>`), 18 Nov: a gatebox failure said only "gates rc=1 ... log <path>",
# and a session had to grep 1,391 lines to learn that one test failed for a known reason.
# GATES_CAUSES is the list of causes we have actually met: <pattern (Python regex)> TAB <cause> TAB <fix>.
# Add a row only after a real failure was fixed, with its date; the first rows that match are shown.
IFS= read -r -d '' GATES_CAUSES <<'CAUSES' || true # read ends at EOF with status 1: expected
^gate step \S+: timeout after	timeout: a gate step ran past its time limit and was stopped (25 Nov, PR #347: verify sat at 0% CPU for 3.5 h with no limit and held 16 requests)	usually the machine, not the commit: re-queue it once; if the same step times out again, run that step alone in a checkout of the commit to find what waits (a test that never ends, a prompt, the network); on a slow day on battery set GAUSS_GATES_STEP_S=<seconds> for the runner
^✖ timestamps: only computeProof's epoch-ms format	the device-auth timestamps test signs with a shared nonce, and two runs in the same millisecond collide on the default timestamp, so the single-use nonce rejects the second (18 Nov, PR #309; fixed by PR #341)	if the commit has PR #341's change, re-queue (it is a flake); otherwise give each proof in the test its own nonce, never relax the nonce check
^✖ telemetry_descriptor\.json is the current \.proto	telemetry.proto changed without its descriptor (18 Nov, PR #309)	regenerate it with the one-liner at the top of shared/proto/telemetry.proto, commit, re-queue
ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|network request to	the install could not reach the package registry	nothing is wrong with the commit: re-queue it when the link is up (argo doctor)
error TS2307: Cannot find module	a package is missing where the check ran (18 Nov: a worktree using an older checkout's modules)	if main's package.json has it, the modules there are stale (reinstall in that checkout); otherwise add the dependency
^✖ Argo Go tests \(exit	an Argo Go test failed inside verify, which does not name it (18 Nov, PRs #315 and #331: timing tests that waited 5 s for a resume and failed on a throttled battery run; fixed by PR #340)	the test name is in test-results/verification/argo-go-test.json of the gates checkout (Action "fail"); run the Argo short suite in tools/argo to see if it is the commit or the machine
^\s*✗ (REQ-[A-Z]+-\d+)	a requirement has no passing test (VCRM)	npm run verify names it: fix the failing test, or map a passing test to the requirement in requirements/requirements.json
error TS\d+	a type error	npm run -s check:changed reproduces it in seconds; fix the type (never silence the rule)
^\s+\d+:\d+\s+error\s	a lint error	fix the code the linter names (never disable or downgrade the rule)
^✖ .+ \(\d[\d.]*ms\)$	a failing test	run its file alone: node --import tsx --test <file>; fix the cause, not the assertion
CAUSES
gates_log_findings() { # gates_log_findings <mode: brief|full> <log>...: what failed, by name, and the known causes that match
  python3 -Ic '
import re, sys
mode, causes, files = sys.argv[1], sys.argv[2], sys.argv[3:]
text = ""
for f in files:
    try: t = open(f, encoding="utf-8", errors="replace").read()
    except OSError: continue
    # A gatebox log keeps every attempt (=== attempt N ...): only the last one says why this run failed.
    i = t.rfind("\n=== attempt ")
    if i >= 0: t = t[i + 1:]
    elif t.startswith("=== attempt "): pass
    text += t + "\n"
def names(pat, t, n=3):
    seen = []
    for m in re.findall(pat, t, re.M):
        m = m.strip()
        if m and m not in seen: seen.append(m)
    return seen[:n] + (["+%d more" % (len(seen) - n)] if len(seen) > n else [])
tail = text.split("failing tests:", 1)[1] if "failing tests:" in text else text
def lint(t, n=3): # the linter prints a file path, then "  line:col  error  message"; the rule ends the block
    seen, cur = [], ""
    for line in t.splitlines():
        if line.startswith("/") and ":" not in line: cur = "/".join(line.strip().split("/")[-2:])
        m = re.match(r"^\s+(\d+):\d+\s+error\s", line)
        if m and cur and "%s:%s" % (cur, m.group(1)) not in seen: seen.append("%s:%s" % (cur, m.group(1)))
    return seen[:n] + (["+%d more" % (len(seen) - n)] if len(seen) > n else [])
found = [("failing tests", names(r"^✖ (.+?) \(\d[\d.]*ms\)$", tail)),
         ("requirements", names(r"^\s*✗ (REQ-[A-Z]+-\d+)", text)),
         ("type errors", names(r"^(\S+\(\d+,\d+\): error TS\d+)", text)),
         ("lint errors", lint(text))]
found = [(k, v) for k, v in found if v]
if mode == "brief":
    print("; ".join("%s: %s" % (k, ", ".join(v)) for k, v in found))
    sys.exit(0)
for k, v in found: print("  %s: %s" % (k, "; ".join(v)))
hits = 0
for row in causes.splitlines():
    parts = row.split("\t")
    if len(parts) != 3: continue
    try: ok = re.search(parts[0], text, re.M)
    except re.error: ok = None
    if ok and hits and parts[1] == "a failing test": continue # the general advice, only when nothing specific matched
    if ok and hits < 3:
        hits += 1
        print("  cause: %s\n  fix:   %s" % (parts[1], parts[2]))
if not hits:
    print("  cause: none of the known causes match" + ("" if text else " (no log to read)"))
    print("  after the fix, add a row to GATES_CAUSES in scripts/ops/gauss-services.sh so the next one is named")
' "$1" "$GATES_CAUSES" "${@:2}" 2>/dev/null || true
}
gates_why() { # gates_why <commit>: the last failure of that commit, what failed by name, the known cause and its fix
  local want=${1:?usage: gates why <commit>} line sha tree detail logs=() f pr
  line=$(awk -v s="$want" '$4 == "FAILED" && index($2, s) == 1' "$GATES_RESULTS" 2>/dev/null | tail -1)
  if [ -z "$line" ]; then echo "No failed gate on record for $want (see: gates result $want)."; return 3; fi
  read -r _ sha tree _ detail <<<"$line"
  f=$(grep -o "log $GATES_DIR/logs/[^ ;)]*" <<<"$detail" | cut -d' ' -f2- || true); [ -n "$f" ] && [ -f "$f" ] && logs+=("$f")
  for f in "$GATES_DIR/logs/$tree"/*.log "$GATES_DIR/runs/$sha.install.log" "$GATES_DIR/runs/$sha.ops.log"; do [ -f "$f" ] && logs+=("$f"); done
  pr=$(awk -v s="$sha" '$4 == "MOVED" && index($0, "gating " substr(s, 1, 7)) { for (i = 5; i <= NF; i++) if ($i ~ /^#[0-9]+:?$/) p = $i } END { gsub(/[#:]/, "", p); print p }' "$GATES_RESULTS" 2>/dev/null || true)
  echo "Why ${sha:0:7} failed${pr:+ (PR #$pr)}:"
  echo "  result: ${detail%%; log *}"
  gates_log_findings full ${logs[@]+"${logs[@]}"}
  for f in ${logs[@]+"${logs[@]}"}; do echo "  log: $f"; done
  echo "Before re-queueing: npm run -s check:changed (the changed projects and their tests), then gates enqueue <new commit> --pr ${pr:-N}."
}

gates_after_pass() { # gates_after_pass <sha> [<pr>]: run the after-pass hook (GATES_HOOK) if there is one; never fails the runner
  [ -x "$GATES_HOOK" ] || return 0
  local rc=0 out
  echo "$(date '+%F %T') after-pass hook for ${1:0:7}${2:+ (PR #$2)} ..."
  out=$(tmp_file gauss-hook) || return 0
  # Its own process group, killed whole after GATES_HOOK_S (limited); output to a file, not a pipe, so a
  # child that outlives it (a hung gh) can't hold the queue.
  limited "$GATES_HOOK_S" "$GATES_HOOK" "$1" ${2:+"$2"} >"$out" 2>&1 || rc=$?
  sed 's/^/  hook: /' "$out"; rm -f "$out"
  if [ "$rc" = 142 ]; then echo "$(date '+%F %T') after-pass hook stopped after ${GATES_HOOK_S} s"
  elif [ "$rc" != 0 ]; then echo "$(date '+%F %T') after-pass hook exited $rc"; fi
  return 0
}

gates_passed() { # gates_passed <checkout-dir>|<commit>: exit 0 only if that commit's exact tree has a passing record
  # The contract for scripts such as merge-approved.sh: the record, not the wording of the latest result
  # line (18 Nov: "SKIPPED already passed" didn't match its pattern and left #172 unmerged; a commit
  # re-queued after a pass shows QUEUED). Exit 0 passed, 1 no passing record, 2 unknown commit.
  gates_resolve "${1:?usage: $0 gates passed <checkout-dir>|<commit>}" >/dev/null 2>&1 || { echo "Unknown commit '$1'."; return 2; }
  if gate_record "$G_TREE" >/dev/null; then gates_summary "$GATES_DIR/$G_TREE.json"; return 0; fi
  echo "NOT PASSED ${G_SHA:0:7} (tree ${G_TREE:0:7}): no passing gate record"; return 1
}

gates_train_behind() { # gates_train_behind <request>: 0 when another queued request is on the train (has a PR)
  local f; for f in "$GATES_QUEUE"/*.req; do [ -f "$f" ] && [ "$f" != "$1" ] && [ -n "$(req_get "$f" pr)" ] && return 0; done; return 1
}

gates_run() { # gates_run [--once]: work through the queue, oldest first, then exit; --once: stop after one wait that gave up
  local once=${1:-} self req sha tree queued rc pid me pr repo line merge_only screened was wait_min counted
  self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  # Never the folder it was started from: that is a session's checkout, often a temporary worktree removed
  # while the runner lives on (4 Nov: every git call then failed with getcwd errors).
  cd "$GATES_DIR" 2>/dev/null || cd /
  me=$(shasum "$self" | cut -d' ' -f1)
  mkdir -p "$GATES_QUEUE"
  until mkdir "$GATES_RUNNER" 2>/dev/null; do
    pid=$(cat "$GATES_RUNNER/pid" 2>/dev/null || true)
    [ "$pid" = "$$" ] && break # this runner, re-run on a newer copy of itself: the lock is still ours
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "The gate runner is already working (pid $pid)."; return 0; fi
    # No pid yet: another runner is starting, unless that was long ago.
    [ -z "$pid" ] && [ "$(mtime_age_min "$GATES_RUNNER")" -lt 1 ] && { echo "Another gate runner is starting."; return 0; }
    rm -rf "$GATES_RUNNER"
  done
  echo $$ >"$GATES_RUNNER/pid"
  trap 'rm -rf "$GATES_RUNNER"' EXIT
  while req=$(ls "$GATES_QUEUE"/*.req 2>/dev/null | sort | awk 'NR==1') && [ -n "$req" ]; do
    if [ "$(shasum "$self" | cut -d' ' -f1)" != "$me" ]; then
      echo "$(date '+%F %T') runner code changed: re-running the new copy"
      exec /bin/bash "$self" gates run $once
    fi
    sha=$(req_get "$req" sha); tree=$(req_get "$req" tree); queued=$(req_get "$req" queued)
    GATES_STATUS_PR=$(req_get "$req" pr) # GAU-256: a gatebox FAILED for a train request posts its status
    # The gatebox addresses and trust line as they are now, not as they were when this runner started.
    # A new address list is a new machine as far as the outage wait goes.
    was="$GATEBOX|$GATEBOX_TRUST"; gatebox_load
    if [ "$GATEBOX|$GATEBOX_TRUST" != "$was" ]; then
      echo "$(date '+%F %T') gatebox settings changed: ${GATEBOX:-off}${GATEBOX_TRUST:+ (trust: $GATEBOX_TRUST)}"
      rm -f "$GATES_DIR/gatebox.down"
    fi
    if [ $(( $(date +%s) - ${queued:-0} )) -ge $(( GATES_EXPIRE_H * 3600 )) ]; then
      gates_result "$sha" "$tree" EXPIRED "waited over ${GATES_EXPIRE_H} h for memory or power; enqueue it again"
      rm -f "$req"; continue
    fi
    if gate_record "$tree" >/dev/null; then # passed meanwhile (another request, or by hand)
      pr=$(req_get "$req" pr)
      if [ -z "$pr" ]; then
        gates_result "$sha" "$tree" SKIPPED "already passed: $(gates_summary "$GATES_DIR/$tree.json")"
        rm -f "$req"; gates_after_pass "$sha"; continue
      fi
      # A train request whose head already passed still has to land (12 Nov: #265 passed, main moved,
      # the re-queue was dropped here as SKIPPED and never merged). Merge main in first; if that left
      # the tree unchanged, merge without a second run, else gate the new head as usual below.
      train_sync "$req" || { tail -1 "$GATES_RESULTS"; continue; }
      sha=$(req_get "$req" sha); tree=$(req_get "$req" tree)
      if gate_record "$tree" >/dev/null; then
        repo=$(req_get "$req" repo)
        gates_result "$sha" "$tree" SKIPPED "already passed: going straight to the merge"
        rm -f "$req"
        train_merge "$pr" "$sha" "$tree" "$repo" || true
        tail -1 "$GATES_RESULTS"; gates_after_pass "$sha" "$pr"; continue
      fi
    fi
    # A plain request (no PR) for a commit main has already moved past gates nothing anyone will deploy
    # or merge (26 Nov: an old main commit held the train for six hours): drop it with one line.
    if [ -z "$(req_get "$req" pr)" ] && gates_stale "$req" "$sha" "$tree"; then
      gates_result "$sha" "$tree" SKIPPED "stale: main has moved past ${sha:0:7}"
      rm -f "$req"; tail -1 "$GATES_RESULTS"; continue
    fi
    # A deploy record from the gatebox's full gate (--from-box): nothing runs here, so no claude-heavy wait.
    if [ "$(req_get "$req" frombox)" = 1 ] && [ -z "$(req_get "$req" pr)" ]; then
      echo "$(date '+%F %T') ${sha:0:7}: deploy record from the gatebox's full gate (nothing runs here) ..."
      tok=$(printf '%s|%s' "${req##*/}" "$queued" | shasum | cut -c1-16)
      gates_from_box "$req" "$sha" "$tree" "$tok" || true
      line=$(tail -1 "$GATES_RESULTS"); echo "$line"
      [ "$(cut -d' ' -f4 <<<"$line")" != PASSED ] || gates_after_pass "$sha"
      continue
    fi
    merge_only=0
    if gatebox_trusted && [ -n "$(req_get "$req" pr)" ]; then
      # Merge main in first, so the gatebox screens the head that would land (run-one checks it again).
      if ! train_sync "$req"; then tail -1 "$GATES_RESULTS"; continue; fi
      sha=$(req_get "$req" sha); tree=$(req_get "$req" tree); merge_only=1
    fi
    # A deferred request keeps the gatebox's pass of this exact commit: no second screen when it comes back.
    # Its ops pass is read again from the gatebox log (only a pass on this commit counts); without one, a deferred
    # merge-only request runs the ops tests here (an older or tool-less gatebox: more, never less).
    # One run token per request: a reconnect attaches to the gatebox's job, a new request may rerun it.
    tok=$(printf '%s|%s' "${req##*/}" "$queued" | shasum | cut -c1-16)
    if [ "$(req_get "$req" screened)" = "$sha" ]; then screened=2; GATEBOX_OPS_PASSED=""
      if [ "$merge_only" = 1 ] && gatebox_ops && gatebox_ops_ok "$sha" "$GATES_DIR/logs/gatebox-${sha:0:12}.log" >/dev/null; then GATEBOX_OPS_PASSED=$sha; fi
    else
      screened=0; gates_prescreen "$sha" "$tree" "$([ "$merge_only" = 1 ] && gatebox_ops && echo ops)" "$tok" || screened=$?
      if [ "$screened" = 0 ]; then rm -f "$req"; tail -1 "$GATES_RESULTS"; continue; fi
      if [ "$screened" = 3 ]; then # Talos is up but Tailscale SSH wants an approval: wait, never gate on the Mac
        [ "$once" = --once ] && return 0
        # The link fixer moved the gatebox (e.g. to :2222): try it now; otherwise ask again later.
        if [ -n "${GAUSS_GATEBOX:-}" ] || [ "$(head -1 "$WATCH_DIR/gatebox" 2>/dev/null)" = "$GATEBOX" ]; then sleep "$GATEBOX_TSCHECK_RETRY_S"; fi
        continue
      fi
      [ "$screened" = 2 ] && req_set "$req" screened "$sha"
    fi
    rc=0; pr=$(req_get "$req" pr); wait_min=$GATES_WAIT_MIN; counted=1
    if [ "$merge_only" = 1 ] && [ "$screened" = 2 ] && [ "${GATEBOX_OPS_PASSED:-}" = "$sha" ]; then
      # Nothing to run here, so no claude-heavy wait: run-one checks the gatebox log again and merges.
      echo "$(date '+%F %T') ${sha:0:7}: merge only, the gatebox ran the ops tests too; nothing runs here"
      /bin/bash "$self" gates run-one "$req" --gatebox-passed "$sha" ops || rc=$?
    elif [ "$merge_only" = 1 ] && [ "$screened" = 2 ]; then
      echo "$(date '+%F %T') ops tests ${sha:0:7} (merge only: the gatebox passed the rest) ..."
      if [ -x "$HEAVY" ]; then
        "$HEAVY" --wait "$GATES_WAIT_MIN" --max-level 2 --name gates-ops --label "ops gate ${sha:0:7}" -- /bin/bash "$self" gates run-one "$req" --gatebox-passed "$sha" || rc=$?
      else
        /bin/bash "$self" gates run-one "$req" --gatebox-passed "$sha" || rc=$?
      fi
    else
      echo "$(date '+%F %T') gates ${sha:0:7} ..."
      # Train requests behind a full gate (the gatebox may pass them for a merge-only run): wait briefly,
      # and on a give-up let them go first; this short wait is not counted towards holding it.
      if gatebox_trusted && gates_train_behind "$req"; then wait_min=$GATES_YIELD_MIN; counted=0; fi
      if [ -x "$HEAVY" ]; then
        "$HEAVY" --wait "$wait_min" --name gates --label "gate queue ${sha:0:7}" -- /bin/bash "$self" gates run-one "$req" || rc=$?
      else
        /bin/bash "$self" gates run-one "$req" || rc=$?
      fi
    fi
    if [ "$rc" = 77 ] && [ -f "$req" ]; then # main moved after the gatebox screened the head: screen the new one
      echo "$(date '+%F %T') ${sha:0:7} moved on after the gatebox screened it; screening the new head."
      [ "$once" = --once ] && return 0
      continue
    fi
    if [ "$rc" = 75 ] && [ -f "$req" ]; then # claude-heavy gave up waiting: the others go first (never the same one again at once)
      echo "$(date '+%F %T') ${sha:0:7} still waiting for memory or power; deferring it behind the other requests."
      gates_defer "$req" "$sha" "$tree" "claude-heavy gave up after ${wait_min} min (memory, power, disk or Argo's guard)" "$counted"
      tail -1 "$GATES_RESULTS"
      [ "$once" = --once ] && return 0
      # Alone in the queue: pause before asking again (claude-heavy's own wait already spaced the tries).
      [ "$(ls "$GATES_QUEUE" 2>/dev/null | grep -c '\.req$')" -ne 1 ] || sleep "${GAUSS_GATES_RETRY_S:-60}"
      continue
    fi
    if [ "$rc" = 76 ] && [ -f "$req" ]; then # the install lost the network: same request, after a pause
      echo "$(date '+%F %T') ${sha:0:7} install lost the network; trying again in ${GAUSS_GATES_NET_RETRY_S:-600} s."
      [ "$once" = --once ] && return 0
      sleep "${GAUSS_GATES_NET_RETRY_S:-600}"; continue
    fi
    if [ -f "$req" ]; then # run-one died before it could say why
      gates_result "$sha" "$tree" ERROR "gate run exited $rc without a result (log: $LOGS/gates-runner.log)"; rm -f "$req"
    fi
    line=$(tail -1 "$GATES_RESULTS"); echo "$line"
    # A pass (merged, held, or gates only) runs the hook before the next request can move main. Not after a
    # REQUEUED line: main already moved past that head, and the train re-gates it next.
    case $(cut -d' ' -f4 <<<"$line") in
      PASSED|MERGED|HELD) gates_after_pass "$(cut -d' ' -f2 <<<"$line")" "$pr" ;;
      SKIPPED) [[ "$line" == *" already passed: "* ]] && gates_after_pass "$(cut -d' ' -f2 <<<"$line")" "$pr" ;;
    esac
  done
  echo "$(date '+%F %T') gate queue empty."
}

gates_run_one() { # gates_run_one <request>: check out, install if the lockfile changed, gates_record, write the result
  local req=$1 passed=${3:-} box=${4:-} sha tree repo node by co lock out rc=0 line status
  [ "${2:-}" = --gatebox-passed ] || { passed=""; box=""; }
  # Withdrawn while claude-heavy waited (a session re-queued a new head): nothing to run.
  [ -f "$req" ] || { echo "Request $(basename "$req") was withdrawn; skipping."; return 0; }
  local pr; pr=$(req_get "$req" pr)
  GATES_STATUS_PR=$pr # GAU-256: this run's PASSED/FAILED goes to GitHub as gauss/gates (train requests only)
  if [ -n "$pr" ]; then # merge train: test what would land, not a head main has moved past
    train_sync "$req" || return 0 # withdrawn: closed PR, moved head or a conflict (result written)
    # Already gated (passed, then held as a draft or for GitHub's state): no second 5-30 min run.
    if gate_record "$(req_get "$req" tree)" >/dev/null; then
      sha=$(req_get "$req" sha); tree=$(req_get "$req" tree); repo=$(req_get "$req" repo); rm -f "$req"
      gates_result "$sha" "$tree" SKIPPED "already passed: going straight to the merge"
      train_merge "$pr" "$sha" "$tree" "$repo" || true
      return 0
    fi
  fi
  sha=$(req_get "$req" sha); tree=$(req_get "$req" tree); repo=$(req_get "$req" repo); node=$(req_get "$req" node); by=$(req_get "$req" by)
  # Merge only: the gatebox vouched for one commit. If main moved since, that is no longer the head.
  if [ -n "$passed" ] && [ "$sha" != "$passed" ]; then return 77; fi
  if [ -n "$passed" ] && [ "$box" = ops ]; then gates_ops_only "$req" "" "$sha" "$tree" "$pr" "$repo" box; return; fi
  [ -n "$node" ] && [ -x "$node" ] && NODE=$node # the Node the session queued with (.nvmrc: Node 26)
  co=${GAUSS_GATES_CHECKOUT:-$(dirname "$repo").worktrees/gates}
  gates_fail() { gates_result "$sha" "$tree" ERROR "$1"; rm -f "$req"; return 1; }
  mkdir -p "$GATES_DIR/runs"
  if [ -e "$co" ]; then
    # Only ever reset a checkout the queue made: never someone's working checkout.
    grep -Fqx "$co" "$GATES_DIR/checkouts" 2>/dev/null || { gates_fail "$co exists and was not made by the gate queue (set GAUSS_GATES_CHECKOUT)"; return 1; }
    { git -C "$co" checkout -q --detach -f "$sha" && git -C "$co" clean -fdq; } || { gates_fail "could not check out ${sha:0:7} in $co"; return 1; }
  else
    git --git-dir="$repo" -c advice.detachedHead=false worktree add -q --detach "$co" "$sha" || { gates_fail "could not add the gate checkout $co at ${sha:0:7}"; return 1; }
    echo "$co" >>"$GATES_DIR/checkouts" # one per repository
  fi
  if [ -n "$passed" ]; then gates_ops_only "$req" "$co" "$sha" "$tree" "$pr" "$repo"; return; fi
  # One install for consecutive requests with the same package-lock.json.
  [ -f "$co/package-lock.json" ] && lock=$(install_key "$co") || { gates_fail "no package-lock.json at ${sha:0:7}"; return 1; }
  if [ "$(cat "$co/node_modules/.gauss-lock" 2>/dev/null)" != "$lock" ]; then
    echo "Installing dependencies in $co ..."
    local irc=0
    (cd "$co" && PATH="$(dirname "$NODE"):$PATH" limited "$(gates_step_s install)" npm ci --no-audit --no-fund >"$GATES_DIR/runs/$sha.install.log" 2>&1) || irc=$?
    if [ "$irc" = 142 ]; then
      gates_timeout_line install >>"$GATES_DIR/runs/$sha.install.log"
      gates_fail "npm ci: timeout after $(gates_step_s install) s (log: $GATES_DIR/runs/$sha.install.log)"; return 1
    fi
    if [ "$irc" != 0 ]; then
      # A dropped download (5 Nov 2026: read ETIMEDOUT on the phone hotspot) isn't the commit's fault:
      # the request stays first in line and the runner tries again later.
      if grep -Eq 'ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|network request to' "$GATES_DIR/runs/$sha.install.log"; then
        echo "npm ci lost the network for ${sha:0:7} (log: $GATES_DIR/runs/$sha.install.log): it stays queued."; return 76
      fi
      gates_fail "npm ci failed (log: $GATES_DIR/runs/$sha.install.log)"; return 1
    fi
    echo "$lock" >"$co/node_modules/.gauss-lock"
  fi
  # The native MHD kernel: npm ci no longer builds it (package.json "gypfile": false, GAU-228) and the
  # backend loads it only with GAUSS_NATIVE_MHD=1, but the gate still builds it so the GAU-133 test
  # (kernel vs TypeScript) keeps running. Rebuild only when its sources differ: a stale build/ once
  # tested a commit against another commit's C++ (2026-10-31).
  if [ -f "$co/binding.gyp" ]; then
    local native; native=$(cat "$co/binding.gyp" "$co"/backend/cpp/* 2>/dev/null | shasum | cut -d' ' -f1)
    if [ "$(cat "$co/build/.gauss-native" 2>/dev/null)" != "$native" ]; then
      echo "Rebuilding the native kernel in $co ..."
      # npm's own bundled node-gyp (what the install uses), run by this Node so the addon matches its ABI.
      local gyp; gyp=$(PATH="$(dirname "$NODE"):$PATH"; p=$(command -v npm) && echo "$(dirname "$(readlink -f "$p")")/../node_modules/node-gyp/bin/node-gyp.js")
      local nrc=0
      (cd "$co" && PATH="$(dirname "$NODE"):$PATH" limited "$(gates_step_s native)" "$NODE" "$gyp" rebuild >"$GATES_DIR/runs/$sha.native.log" 2>&1) || nrc=$?
      [ "$nrc" != 142 ] || { gates_fail "native build: timeout after $(gates_step_s native) s (log: $GATES_DIR/runs/$sha.native.log)"; return 1; }
      [ "$nrc" = 0 ] || { gates_fail "native build failed (log: $GATES_DIR/runs/$sha.native.log)"; return 1; }
      echo "$native" >"$co/build/.gauss-native"
    fi
  fi
  out=$(GAUSS_BY=$by; gates_record "$co" 2>&1) || rc=$?
  printf '%s\n' "$out" >"$GATES_DIR/runs/$sha.log"
  line=$(printf '%s\n' "$out" | grep -E '^(PASSED|FAILED)' | tail -1 || true)
  if [ -n "$line" ]; then status=${line%% *}; line=${line#* }
  else status=ERROR; line="$(printf '%s\n' "$out" | tail -1) (log: $GATES_DIR/runs/$sha.log)"; fi
  gates_result "$sha" "$tree" "$status" "$line"
  rm -f "$req"
  [ "$status" = PASSED ] || return 1
  [ -z "$pr" ] || train_merge "$pr" "$sha" "$tree" "$repo" || true # a pass stands whether or not it merged
}

# Merge-only passes and the VCRM (11 Dec 2026, Josh: "Yes do both"). A merge-only pass never ran `npm run verify`, so a
# renamed test broke main at b67db2e: REQ-OPS-011 named a vps test that no longer existed (fixed by #414). verify itself is
# the whole suite, the build and Playwright, and a candidate's code never runs here (GAU-258), so the runner checks the part
# merge-only evidence lacks: every verifiedBy entry in requirements/requirements.json and requirements/fmea.json must name a
# test in the commit's own test files (or a "[REQ-ID]" tag they carry), read from git as data. Test outcomes are the gatebox's
# npm test and the ops tests. A name built at run time matches its template (`${x} lost pings`, "... $var ..."); Go names
# match "func TestX("; Playwright's "describe › test" matches each part. On the last 60 main commits it flagged exactly
# 27fcb45e and b67db2e. A head without the baseline fails only when main has one (a test repo has none).
gates_vcrm() { # gates_vcrm <git dir> <sha>: 0 and "VCRM n/n" when every verifiedBy entry names a test at <sha>; else prints what is missing
  if ! git --git-dir="$1" cat-file -e "$2:requirements/requirements.json" 2>/dev/null; then
    git --git-dir="$1" cat-file -e "refs/remotes/origin/main:requirements/requirements.json" 2>/dev/null \
      && { echo "requirements/requirements.json is missing at ${2:0:7}"; return 1; }
    echo "VCRM n/a (no requirements baseline)"; return 0
  fi
  python3 -Ic '
import json, re, subprocess, sys
gd, sha = sys.argv[1:3]
def show(path, need=True):
    p = subprocess.run(["git", "--git-dir=" + gd, "show", sha + ":" + path], capture_output=True)
    if p.returncode and need: sys.exit(path + " is unreadable at " + sha[:7])
    return p.stdout if not p.returncode else None
try:
    reqs = json.loads(show("requirements/requirements.json"))["requirements"]
    fm = show("requirements/fmea.json", False); fmea = json.loads(fm)["rows"] if fm else []
except (ValueError, KeyError, TypeError) as e:
    sys.exit("requirements baseline does not parse at %s (%s)" % (sha[:7], e))
names = subprocess.run(["git", "--git-dir=" + gd, "ls-tree", "-r", "--name-only", sha], capture_output=True, check=True).stdout.decode().splitlines()
files = [f for f in names if re.search(r"(\.test\.(ts|tsx|mjs|js|sh)|_test\.go|\.spec\.ts)$", f)]
text = subprocess.run(["git", "--git-dir=" + gd, "cat-file", "--batch"], input="".join("%s:%s\n" % (sha, f) for f in files).encode(),
                      capture_output=True, check=True).stdout.decode("utf-8", "replace")
text += "\n" + re.sub(r"\\(.)", r"\1", text) # escaped quotes in the source
pats = []
for a, b in re.findall(r"`([^`\n]*\$\{[^`\n]*)`|\"([^\"\n]*\$[{A-Za-z_][^\"\n]*)\"", text):
    parts = re.split(r"\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*", a or b)
    if sum(len(p) for p in parts) >= 8: pats.append(re.compile(".+".join(map(re.escape, parts)), re.S))
def found(n):
    if n in text: return True
    if re.fullmatch(r"Test\w+(/.*)?", n) and ("func " + n.split("/")[0] + "(") in text: return True
    if " \u203a " in n: return all(found(p) for p in n.split(" \u203a "))
    return any(p.fullmatch(n) for p in pats)
rows = [(r.get("id", "?"), r.get("verifiedBy") or []) for r in reqs if r.get("method") == "T"] + [(r.get("id", "?"), r.get("verifiedBy") or []) for r in fmea]
miss = [(i, n) for i, ns in rows for n in ns if not found(n)]
if miss:
    i, n = miss[0]
    sys.exit("%s: test not found (renamed or removed?): \"%s\"%s" % (i, n, " (and %d more)" % (len(miss) - 1) if len(miss) > 1 else ""))
t = sum(1 for r in reqs if r.get("method") == "T")
print("VCRM %d/%d" % (t, t))
' "$1" "$2" 2>&1 | tail -1
  return "${PIPESTATUS[0]}"
}

gates_ops_only() { # gates_ops_only <request> <checkout> <sha> <tree> <pr> <repo>: the part of a gate only this Mac can run
  # After a gatebox pass on this exact commit (GAU-239). No install: the ops tests are bash and Go.
  # The result is for merging only; no deploy record ($GATES_DIR/<tree>.json) is written.
  local req=$1 co=$2 sha=$3 tree=$4 pr=$5 repo=$6 rc=0 hold=0 log counts vcrm
  if [ "${7:-}" = box ]; then # the gatebox ran test:ops too: use it only if its log still says so for this commit
    log="$GATES_DIR/logs/gatebox-${sha:0:12}.log"
    if counts=$(gatebox_ops_ok "$sha" "$log"); then
      rm -f "$req"
      vcrm=$(gates_vcrm "$repo" "$sha") || { gates_result "$sha" "$tree" FAILED "verify (VCRM) on ${sha:0:7}: $vcrm; the gatebox and its ops tests passed"; return 1; }
      gates_result "$sha" "$tree" PASSED "merge only, no deploy record: gatebox $GATEBOX passed ${sha:0:7} (npm ci, test, quality:full, build, test:ops $counts); nothing ran here; $vcrm"
      [ -z "$pr" ] || train_merge "$pr" "$sha" "$tree" "$repo" || true
      return
    fi
    return 77 # the log no longer vouches for it: the request stays queued and is screened again
  fi
  log="$GATES_DIR/runs/$sha.ops.log"
  # Under claude-heavy the gate lock is already ours; gate_lock would also wait for normal memory
  # pressure, which a small job does not need.
  if ! gate_lock_ours; then gate_lock; hold=$GATES_HOLD; fi
  (cd "$co" && PATH="$(dirname "$NODE"):$PATH" limited "$(gates_step_s test:ops)" npm run test:ops >"$log" 2>&1) || rc=$?
  if [ "$hold" = 1 ]; then rmdir "$GATE_LOCK" 2>/dev/null || true; fi
  counts=$(grep -Eo 'gauss-services: [0-9]+ passed, [0-9]+ failed' "$log" | tail -1 || true)
  rm -f "$req"
  if [ "$rc" = 142 ]; then
    gates_timeout_line test:ops >>"$log"
    gates_result "$sha" "$tree" FAILED "test:ops here: timeout after $(gates_step_s test:ops) s, after a gatebox pass; log $log"
    return 1
  fi
  if [ "$rc" != 0 ] || [[ "$counts" != *", 0 failed" ]]; then
    gates_result "$sha" "$tree" FAILED "test:ops here (exit $rc${counts:+; $counts}) after a gatebox pass; log $log"
    return 1
  fi
  vcrm=$(gates_vcrm "$repo" "$sha") || { gates_result "$sha" "$tree" FAILED "verify (VCRM) on ${sha:0:7}: $vcrm; the gatebox and test:ops here passed"; return 1; }
  gates_result "$sha" "$tree" PASSED "merge only, no deploy record: gatebox $GATEBOX passed ${sha:0:7} (npm ci, test, quality:full, build); here test:ops ${counts#gauss-services: }, $vcrm"
  [ -z "$pr" ] || train_merge "$pr" "$sha" "$tree" "$repo" || true
}

gates_on_main() { # gates_on_main <git dir> <sha>: 0 when <sha> is on origin/main (fetched first; main is never rewritten, so
  # a stale origin/main can only say no to a commit that is on main, never yes to one that is not)
  GIT_TERMINAL_PROMPT=0 perl -e 'alarm shift; exec @ARGV' 30 git --git-dir="$1" fetch -q origin 2>/dev/null \
    || echo "(git fetch failed; checking against the origin/main already here)" >&2
  git --git-dir="$1" merge-base --is-ancestor "$2" refs/remotes/origin/main 2>/dev/null
}

gates_from_box() { # gates_from_box <request> <sha> <tree> <run token>: the deploy record from the gatebox's full gate; nothing runs here
  local req=$1 sha=$2 tree=$3 tok=$4 repo by rc=0 out why att GATES_FROM_BOX=1
  repo=$(req_get "$req" repo); by=$(req_get "$req" by)
  # Trust may have gone since the request was queued (#394 review B2): no record, and the gatebox is not asked.
  if ! gatebox_ops; then
    rm -f "$req"; gates_result "$sha" "$tree" ERROR "from box: gatebox not trusted for deploy records (needs the merge and ops lines of the gatebox file); nothing ran. To gate it on this Mac: gates enqueue ${sha:0:7}"
    return 1
  fi
  if ! gates_on_main "$repo" "$sha" || [ "$(git --git-dir="$repo" rev-parse -q --verify "$sha^{tree}" 2>/dev/null)" != "$tree" ]; then
    rm -f "$req"; gates_result "$sha" "$tree" ERROR "from box: ${sha:0:7} is not on origin/main (a gatebox deploy record is for merged code only); nothing ran"
    return 1
  fi
  gates_prescreen "$sha" "$tree" full "$tok" || rc=$?
  rm -f "$req"
  [ "$rc" != 0 ] || return 1 # FAILED on the gatebox: result written
  att="$GATES_DIR/logs/gatebox-${sha:0:12}.log.attempt"
  if [ "$rc" = 2 ] && [ "${GATEBOX_FULL_PASSED:-}" = "$sha" ]; then
    if out=$(gatebox_record "$sha" "$tree" "$att" "${by:-$(deployer)} via gatebox"); then
      gates_result "$sha" "$tree" PASSED "${out#PASSED }; deploy record from gatebox ${GATEBOX%% *} (gates, test:ops, test:ui:gate, verify); nothing ran here"
      return 0
    fi
    why=$out
  elif [ "$rc" = 2 ]; then why=$(grep -E '^(full (rc=|skipped)|ops (rc=|skipped))' "$att" 2>/dev/null | tail -1); why=${why:-no full line (an older gauss-gate-run?)}
  else why="the gatebox did not run it (off, unreachable or not ready)"; fi
  gates_result "$sha" "$tree" ERROR "from box: no deploy record for ${sha:0:7}: ${why%% tree=*}; nothing ran here. To gate it on this Mac: gates enqueue ${sha:0:7}"
  return 1
}

# The merge train (Josh 2026-11-03, "make fixes to merge train always"): overnight, main moved
# twice (#197, #213) and every queued gate tested a head that could no longer merge; each PR then
# needed a session awake to merge main in, re-queue, wait and merge. A request queued with --pr
# now does that itself. Same rules as the standing approval (CLAUDE.md): passed on the exact head,
# head contains origin/main, GitHub says CLEAN, not a draft, and nothing it changes matches
# TRAIN_HOLD (auth, RBAC, crypto/TLS, secrets, CyberTiger, keys, Argo crypto, gatebox, sudoers, CI, the
# train), and it was opened by a TRAIN_AUTHORS login from this repo, not a fork; others pass and wait for Josh.
# Only fast-forward pushes of a merge commit to the PR's own branch; never a force push.
TRAIN_REPO="${GAUSS_TRAIN_REPO:-Pallas117/Constellation}"
TRAIN_HOLD_FILE="${GAUSS_TRAIN_HOLD_FILE:-$HOME/.claude/train-hold}" # Josh's merge hold: while it exists the train never merges
# VC-002 (3 Dec 2026 catalogue): also Argo's crypto and trust code (relay*, aeskw, update, hub, linkkeys),
# the gatebox forced command, sudoers rules, authorized_keys, the fleet installer, CI workflows and this
# script (the train itself), so an agent can never auto-merge a change to what decides merges. 11 Dec 2026
# sweep: also the VPS kit (bootstrap, auth-DB migration), the website routes (public exposure) and funding data.
TRAIN_HOLD="${GAUSS_TRAIN_HOLD:-auth|rbac|crypto|tls|secret|cybertiger|passkey|bpsec|signing|trust/|\.env|keys?\.|tools/argo/(relay|aeskw|update|hub|hpke|ed25519|linkkeys)[^/]*\.go|gatebox|sudoers|authorized_keys|scripts/ops/fleet/|scripts/ops/vps/|website/wrangler\.jsonc|backend/funding/|scripts/ops/gauss-services\.sh|\.github/workflows/}"
# 15 Dec 2026 (Josh, "Yes"): a PR on a TRAIN_HOLD path may still merge on the train with Josh's live approval row
# AND a newest review recommending approve that is newer than the PR's own last commit, except for the train's own
# code below (what decides merges): that always waits for Josh's own merge (VC-002).
TRAIN_SELF="${GAUSS_TRAIN_SELF:-gatebox|sudoers|authorized_keys|scripts/ops/fleet/|scripts/ops/gauss-services\.sh|\.github/workflows/}"
# VC-003: only PRs opened by one of these logins from this repo (not a fork) may merge on the train.
TRAIN_AUTHORS="${GAUSS_TRAIN_AUTHORS:-Pallas117 app/dependabot}"
# Approvals and reviews (11 Dec 2026, Josh: "Yes do both"): an automatic merge also needs Josh's approval row and no
# newest review saying hold, the same two rules a session meets by hand. Rows are gauss-approve's (~/gauss/bin/gauss-approve,
# the one writer; GAUSS_APPROVALS is its own override): "<pr>\t<date>\t<expiry>\t<Josh's words>", held rows start
# "#HOLD"; a live row is today <= expiry. Reviews are the train reviewer's pr-review-<n>[-<n>...]-YYYY-MM-DD*.md, the
# files claude-guard-hook's review guard reads; the newest naming the PR decides (mtime, then name). Neither tool has a
# reusable check (gauss-approve's list creates a missing file; the guard is a hook), so the formats are read here.
TRAIN_APPROVALS="${GAUSS_APPROVALS:-$HOME/.claude/merge-approvals.tsv}"
TRAIN_REVIEWS="${GAUSS_REVIEWS_DIR:-$HOME/Documents/Claude outputs}"
train_approved() { # train_approved <pr>: 0 with a live approval row; else prints why not. An unreadable file is no approval.
  [ -r "$TRAIN_APPROVALS" ] && [ -f "$TRAIN_APPROVALS" ] || { echo "no approval (approvals file unreadable: $TRAIN_APPROVALS)"; return 1; }
  local t; t=$(date +%F)
  awk -F'\t' -v n="$1" -v t="$t" 'BEGIN { d = "^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$" }
    $1 == n && $2 ~ d && $3 ~ d && $2 <= t && $3 >= t && $4 ~ /[^[:space:]]/ { f = 1 } END { exit !f }' "$TRAIN_APPROVALS" 2>/dev/null \
    || { echo "no approval for PR #$1 (gauss-approve add $1 -- \"<Josh's words>\")"; return 1; }
}
train_review_newest() { # train_review_newest <pr>: prints the PR's newest review file; 1 when there is none
  local f name best=""
  for f in "$TRAIN_REVIEWS"/pr-review-*.md; do
    [ -f "$f" ] || continue
    name=${f##*/}
    [[ "$name" =~ ^pr-review-([0-9-]+)-[0-9]{4}-[0-9]{2}-[0-9]{2} ]] && [[ "-${BASH_REMATCH[1]}-" == *"-$1-"* ]] || continue
    if [ -z "$best" ] || ! [ "$best" -nt "$f" ]; then best=$f; fi # the glob is sorted: on equal mtimes the later name wins
  done
  [ -n "$best" ] || return 1
  echo "$best"
}
train_review_rec() { # train_review_rec <file>: prints its recommendation, lower case; 1 when unreadable
  [ -r "$1" ] || return 1
  # The last "Recommendation:" line decides (a "## Recommendation" heading: its next non-blank line).
  awk 'match($0, /^[ \t]*(```+|~~~+)/) { m = substr($0, RSTART, RLENGTH); sub(/^[ \t]*/, "", m)
      if (fence == "") { fence = m; next } # a fence closes only with the same character, at least as long
      if (substr(m, 1, 1) == substr(fence, 1, 1) && length(m) >= length(fence)) { fence = ""; next } }
    fence != "" || /^[ \t]*>/ { next } # quoted or fenced text never decides
    { l = tolower($0) } want && l ~ /[a-z]/ { rec = l; want = 0; next }
    match(l, /recommendation[*]*[ \t]*(:|$)/) { r = substr(l, RSTART + RLENGTH); if (r ~ /[a-z]/) rec = r; else want = 1 }
    END { if (fence != "") rec = ""; sub(/^[^a-z]*/, "", rec); print rec }' "$1" 2>/dev/null # a fence left open: no verdict
}
train_review_hold() { # train_review_hold <pr>: 0 (prints the file) when the PR's newest review recommends hold
  local best rec
  best=$(train_review_newest "$1") || return 1
  rec=$(train_review_rec "$best") || { echo "${best##*/}, unreadable"; return 0; } # fail closed
  [[ "$rec" == hold* ]] || return 1
  echo "${best##*/}"
}
train_review_head() { # train_review_head <file>: prints the 40-hex head a review names ("Head: <sha>"); 1 when none
  [ -r "$1" ] || return 1
  local h; h=$(awk '{ l = tolower($0) } l ~ /^[ \t]*>/ { next } # a quoted line is not the reviewer'"'"'s own
    match(l, /^[^a-z0-9]*(reviewed )?head( sha| commit)?[*]*[ \t]*:[ \t`*]*[0-9a-f]+/) && !s {
      t = substr(l, RSTART, RLENGTH); sub(/.*[^0-9a-f]/, "", t); s = t }
    END { print s }' "$1" 2>/dev/null)
  [[ "$h" =~ ^[0-9a-f]{40}$ ]] || return 1
  echo "$h"
}
train_reviewed_lineage() { # train_reviewed_lineage <repo> <reviewed> <sha>: 0 when sha IS the reviewed commit, or the
  # reviewed commit plus only clean merges of main: every commit after it that main doesn't hold is a two-parent merge
  # whose first parent is the reviewed commit (or an earlier such merge), whose second parent is on main, and whose
  # tree is exactly what `git merge-tree` makes of the two. Commits and trees, never diff text (reviews of #439).
  local g=(git --git-dir="$1") c p1 p2 extra t ok
  [ "$2" = "$3" ] && return 0
  "${g[@]}" merge-base --is-ancestor "$2" "$3" 2>/dev/null || return 1
  ok=" $2 "
  while read -r c; do
    [ -n "$c" ] || continue
    read -r p1 p2 extra < <("${g[@]}" rev-list --parents -n 1 "$c" | cut -d' ' -f2-) || return 1
    [ -n "$p2" ] && [ -z "$extra" ] || return 1
    [[ "$ok" == *" $p1 "* ]] || return 1
    "${g[@]}" merge-base --is-ancestor "$p2" refs/remotes/origin/main 2>/dev/null || return 1
    # No attribute sources (a merge=union attribute would make a conflict "clean"): empty cwd, no attributes file.
    [ ! -s "$1/info/attributes" ] || return 1 # attributes in the mirror itself: never trust a merge they shape
    local e; e=$(mktemp -d "${TMPDIR:-/tmp}/gauss-mt.XXXXXX") || return 1
    t=$(cd "$e" && env -u GIT_ATTR_SOURCE GIT_ATTR_NOSYSTEM=1 git -c core.attributesFile=/dev/null -c attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904 --git-dir="$1" merge-tree --write-tree "$p1" "$p2" 2>/dev/null) || { rmdir "$e"; return 1; }
    rmdir "$e"
    [ "${t%%$'\n'*}" = "$("${g[@]}" rev-parse "$c^{tree}")" ] || return 1
    ok="$ok$c "
  done < <("${g[@]}" rev-list --reverse --topo-order "$3" "^$2" ^refs/remotes/origin/main)
  [[ "$ok" == *" $3 "* ]]
}
train_review_approves() { # train_review_approves <pr> <sha> <repo>: 0 when the PR's newest review approves this exact change
  # Review of #439 (15 Dec 2026): file times and commit dates prove nothing. The newest review must be a single-PR file
  # (pr-review-<pr>-<date>…), recommend approve and name the head it read; the sha must be that commit, or it plus only
  # clean merges of main (train_reviewed_lineage). Any other commit, re-indent or code added in a merge holds.
  local best rec head
  best=$(train_review_newest "$1") || return 1
  [[ "${best##*/}" =~ ^pr-review-([0-9]+)-[0-9]{4}-[0-9]{2}-[0-9]{2} ]] && [ "${BASH_REMATCH[1]}" = "$1" ] || return 1
  rec=$(train_review_rec "$best") || return 1
  [[ "$rec" =~ ^approve[^a-z0-9]*$ ]] || return 1 # "approve once X is fixed" is not an approval
  head=$(train_review_head "$best") || return 1
  local f n r h # a hold (or an unreadable verdict) on this head in any review of the PR wins, whatever the file times
  for f in "$TRAIN_REVIEWS"/pr-review-*.md; do
    [ -f "$f" ] && [ "$f" != "$best" ] || continue
    n=${f##*/}; [[ "$n" =~ ^pr-review-([0-9-]+)-[0-9]{4}-[0-9]{2}-[0-9]{2} ]] && [[ "-${BASH_REMATCH[1]}-" == *"-$1-"* ]] || continue
    h=$(train_review_head "$f") || continue
    # it counts when it names the approved head, the merged sha, or any commit between them
    [ "$h" = "$head" ] || { git --git-dir="$3" merge-base --is-ancestor "$head" "$h" 2>/dev/null \
      && git --git-dir="$3" merge-base --is-ancestor "$h" "$2" 2>/dev/null; } || continue
    r=$(train_review_rec "$f") || return 1
    [[ "$r" =~ ^approve[^a-z0-9]*$ ]] || return 1
  done
  git --git-dir="$3" cat-file -e "$head^{commit}" 2>/dev/null || return 1
  train_reviewed_lineage "$3" "$head" "$2"
}
train_may_merge() { # train_may_merge <pr>: 0 when Josh's approval is live and no newest review says hold; else prints the HELD reason
  local why
  why=$(train_approved "$1") || { echo "$why"; return 1; }
  if why=$(train_review_hold "$1"); then echo "review says hold ($why)"; return 1; fi
}

# GAU-370 (19 Dec 2026, Josh: "Ok do both"): a train PR's description carries a Change Provenance record
# (docs/CHANGE_PROVENANCE.md). The runner checks it before gating, with the checker read from git at the runner's
# control revision (runner.src), never from the candidate. enforce, the default: a missing or invalid record is
# SKIPPED before any run, so that head never gets a gauss/gates success and GitHub (ruleset 25709236) refuses its
# merge, by the train or by hand. What the runner can't settle (no Node, no checker, GitHub silent) also skips:
# fail closed. warn: problems go to the runner log and events and the PR is gated as before. off: no check.
# A pass recorded on an earlier commit is only noted here (--stale-ok): this run on the exact head is the evidence.
# One train_provenance event per check, with the record's metrics, so stale evidence and unverified claims are counted.
TRAIN_PROVENANCE="${GAUSS_PROVENANCE:-enforce}"
train_provenance() { # train_provenance <pr> <sha> <repo> <node>: 0 to gate; 1 not gated (prints why)
  local pr=$1 sha=$2 repo=$3 node=${GAUSS_PROVENANCE_NODE:-${4:-$NODE}} chk=${GAUSS_PROVENANCE_CHECKER:-} ctl d out="" rc=0 why="" kind=unchecked metrics="" n
  case $TRAIN_PROVENANCE in
    off) return 0 ;;
    warn|enforce) ;;
    *) echo "provenance mode '$TRAIN_PROVENANCE' is not warn, enforce or off"; return 1 ;;
  esac
  d=$(mktemp -d "${TMPDIR:-/tmp}/gauss-prov.XXXXXX") || { echo "no scratch folder for the provenance check"; return 1; }
  if [ -z "$node" ] || [ ! -x "$node" ]; then why="no Node to run the provenance checker"
  elif [ -z "$chk" ]; then
    ctl=$(req_get "$GATES_SRC" sha 2>/dev/null) || ctl=""
    if [[ "$ctl" =~ ^[0-9a-f]{40}$ ]] && git --git-dir="$repo" show "$ctl:scripts/ci/change-provenance.ts" >"$d/check.ts" 2>/dev/null; then chk="$d/check.ts"
    else why="no provenance checker at the runner's control revision ${ctl:0:7}"; fi
  elif [ ! -f "$chk" ]; then why="provenance checker $chk is missing"
  fi
  if [ -z "$why" ] && ! limited "${GAUSS_GATES_STATUS_S:-30}" gh pr view "$pr" --repo "$TRAIN_REPO" --json body -q .body >"$d/body.md" 2>/dev/null; then
    why="GitHub didn't return PR #$pr's description"
  fi
  if [ -z "$why" ]; then
    out=$("$node" "$chk" --body-file "$d/body.md" --head "$sha" --stale-ok --enforce 2>&1) || rc=$?
    metrics=$(sed -n 's/^provenance metrics //p' <<<"$out" | sed -n 1p) || metrics=""
    case $rc in
      0) rm -rf "$d"
         event train_provenance "#$pr" "record OK" pr="$pr" sha="$sha" mode="$TRAIN_PROVENANCE" result=ok ${metrics:+"metrics:=$metrics"}
         return 0 ;;
      1) kind=problems
         why=$(sed -n 's/^FAIL //p' <<<"$out" | sed -n 1p) || why=""
         n=$(grep -c '^FAIL ' <<<"$out") || n=0
         [ "$n" -le 1 ] || why="$why (+$((n - 1)) more)"
         [ -n "$why" ] || why="invalid record" ;;
      *) why="provenance checker exited $rc" ;;
    esac
  fi
  rm -rf "$d"
  if [ "$TRAIN_PROVENANCE" = warn ]; then
    event train_provenance "#$pr" "warning: $why" pr="$pr" sha="$sha" mode=warn result="$kind" ${metrics:+"metrics:=$metrics"}
    echo "PR #$pr provenance, warning only: $why" >&2
    return 0
  fi
  event train_provenance "#$pr" "not gated: $why" pr="$pr" sha="$sha" mode=enforce result="$kind" ${metrics:+"metrics:=$metrics"}
  echo "$why"
  return 1
}

train_pr() { # train_pr <pr>: "state head branch base draft merge-state" on one line, or fail
  gh pr view "$1" --repo "$TRAIN_REPO" --json state,headRefOid,headRefName,baseRefName,isDraft,mergeStateStatus \
    -q '[.state, .headRefOid, .headRefName, .baseRefName, (.isDraft|tostring), .mergeStateStatus] | join(" ")' 2>/dev/null
}
train_trusted() { # train_trusted <pr>: 0 opened by a TRAIN_AUTHORS login from this repo; 1 not (or a fork); 2 GitHub didn't say
  local who login cross a
  who=$(gh pr view "$1" --repo "$TRAIN_REPO" --json author,isCrossRepository \
    -q '[.author.login, (.isCrossRepository|tostring)] | join(" ")' 2>/dev/null) || return 2
  read -r login cross <<<"$who"
  [ -n "$login" ] && [ "$cross" = false ] || return 1 # a fork, or an answer without both fields, is never trusted
  for a in $TRAIN_AUTHORS; do [ "$login" = "$a" ] && return 0; done
  return 1
}

# Waiting PRs are not gated again (18 Nov, Josh: "make a better merge train process"). That day #160 was
# gated 7 times and #175 5 times: each pass was held for a person, main moved, and the same change was
# gated again (about 7.5 min and 3% of the battery a run) with nothing able to merge it. A pass that is
# held as a draft or for Josh leaves a note with a fingerprint of the PR's own change; while that is
# unchanged the train answers at once instead of running. The run that matters is the one right before
# the merge: `gates enqueue <sha> --pr N --final` (or the draft being marked ready) gates it against
# main as it is then. A head that conflicts with main is likewise not retried until its branch moves.
train_change() { # train_change <repo> <sha>: fingerprint of what the PR changes relative to main (stable while only main moves)
  local base; base=$(git --git-dir="$1" merge-base refs/remotes/origin/main "$2" 2>/dev/null) || return 1
  git --git-dir="$1" diff "$base" "$2" | git patch-id --stable | cut -d' ' -f1
}
train_note() { # train_note <pr> <kind: person|draft|conflict> <sha> <change> <why>
  mkdir -p "$GATES_DIR/held"
  printf 'kind=%s\nsha=%s\nchange=%s\nwhy=%s\nat=%s\n' "$2" "$3" "$4" "$5" "$(date +%s)" >"$GATES_DIR/held/$1.tmp" && mv -f "$GATES_DIR/held/$1.tmp" "$GATES_DIR/held/$1"
}
train_waits() { # train_waits <request> <head> <draft> <repo>: 0 (result written, request removed) when this PR only waits
  local req=$1 head=$2 draft=$3 repo=$4 pr note kind was why tree
  pr=$(req_get "$req" pr); note="$GATES_DIR/held/$pr"; tree=$(req_get "$req" tree)
  [ -f "$note" ] && [ -z "$(req_get "$req" final)" ] || return 1
  kind=$(req_get "$note" kind); was=$(req_get "$note" sha); why=$(req_get "$note" why)
  case "$kind" in
    conflict) [ "$was" = "$head" ] || return 1
      gates_result "$head" "$tree" CONFLICT "PR #$pr still can't take main (its branch hasn't moved since ${was:0:7}): not tried again until it does" ;;
    draft|person)
      [ "$kind" = draft ] && [ "$draft" != true ] && return 1 # marked ready: it can merge now
      [ "$(req_get "$note" change)" = "$(train_change "$repo" "$head")" ] || return 1
      gates_result "$head" "$tree" HELD "PR #$pr passed on ${was:0:7} and nothing of its own has changed: not gated again while it waits ($why). When it can merge: gates enqueue ${head:0:7} --pr $pr --final" ;;
    *) return 1 ;;
  esac
  rm -f "$req"
}

train_versions() { # train_versions <worktree>: settle a merge whose only conflicts are baseline "version" lines
  # 18 Nov (Josh: "yes, add it"): every requirements PR bumps requirements.json/fmea.json "version", so
  # each one conflicted with the next on the train (#284, #286) and needed a person. Take main's version
  # plus one patch step; anything else in conflict (another line, another file, invalid JSON) still fails.
  local w=$1 files f
  files=$(git -C "$w" diff --name-only --diff-filter=U) || return 1
  [ -n "$files" ] || return 1
  while IFS= read -r f; do
    case "$f" in requirements/requirements.json|requirements/fmea.json) ;; *) return 1 ;; esac
    python3 -I - "$w/$f" <<'PY' || return 1
import json, re, sys
p = sys.argv[1]; s = open(p).read()
hunk = re.compile(r'<<<<<<< [^\n]*\n(  "version": "[^"\n]*",\n)=======\n  "version": "(\d+)\.(\d+)\.(\d+)",\n>>>>>>> [^\n]*\n')
out = hunk.sub(lambda m: '  "version": "%s.%s.%d",\n' % (m.group(2), m.group(3), int(m.group(4)) + 1), s)
if out == s or re.search(r'^(<<<<<<<|=======|>>>>>>>)', out, re.M): sys.exit(1)
json.loads(out); open(p, "w").write(out)
PY
    git -C "$w" add -- "$f" || return 1
  done <<<"$files"
  git -C "$w" commit -q --no-edit >/dev/null
}

train_sync() { # train_sync <request>: merge origin/main into a train PR's head before its run; 1 = withdrawn
  local req=$1 pr sha tree repo info state head branch base draft _ w new
  pr=$(req_get "$req" pr); sha=$(req_get "$req" sha); tree=$(req_get "$req" tree); repo=$(req_get "$req" repo)
  git --git-dir="$repo" fetch -q origin 2>/dev/null || { echo "fetch failed: gating ${sha:0:7} as queued"; return 0; }
  info=$(train_pr "$pr") || { echo "GitHub unreachable: gating ${sha:0:7} as queued"; return 0; }
  read -r state head branch base draft _ <<<"$info"
  if [ "$state" != OPEN ]; then gates_result "$sha" "$tree" SKIPPED "PR #$pr is ${state:-gone}"; rm -f "$req" "$GATES_DIR/held/$pr"; return 1; fi
  if [ "$head" != "$sha" ]; then
    gates_result "$sha" "$tree" SKIPPED "PR #$pr moved on to ${head:0:7}; queue that head"; rm -f "$req"; return 1
  fi
  # 25 Nov: 39 runs ended "HELD passed, not merged: draft": a draft can't merge, so its gate run is wasted.
  # Not gated while it is a draft; enqueue it again (or the next train pass) once it is ready.
  if [ "$draft" = true ]; then
    gates_result "$sha" "$tree" SKIPPED "draft: mark the PR ready to gate it"; rm -f "$req"; return 1
  fi
  local pwhy # GAU-370: no valid Change Provenance record, no run (and so no gauss/gates success)
  if ! pwhy=$(train_provenance "$pr" "$sha" "$repo" "$(req_get "$req" node)"); then
    gates_result "$sha" "$tree" SKIPPED "provenance record: $pwhy; fix the PR description, then enqueue it again"; rm -f "$req"; return 1
  fi
  [ "$base" = main ] || return 0 # stacked: gated as it is; it syncs once its base has merged
  train_waits "$req" "$head" "$draft" "$repo" && return 1
  git --git-dir="$repo" merge-base --is-ancestor refs/remotes/origin/main "$sha" && return 0
  w=$(mktemp -d "${TMPDIR:-/tmp}/gauss-train.XXXXXX")/w
  git --git-dir="$repo" worktree add -q --detach "$w" "$sha" 2>/dev/null || { rm -rf "${w%/w}"; echo "could not prepare a merge of main; gating as queued"; return 0; }
  if { git -C "$w" merge -q --no-edit -m "Merge origin/main into $branch (merge train)" refs/remotes/origin/main >/dev/null 2>&1 \
       || train_versions "$w"; } \
     && new=$(git -C "$w" rev-parse HEAD) && git -C "$w" push -q origin "$new:refs/heads/$branch" 2>/dev/null; then
    sed_i -e "s/^sha=.*/sha=$new/" -e "s/^tree=.*/tree=$(git -C "$w" rev-parse "$new^{tree}")/" "$req"
    gates_result "$sha" "$tree" MOVED "merged main into PR #$pr: gating ${new:0:7} instead"
    echo "Merged main into PR #$pr: ${sha:0:7} -> ${new:0:7}"
  else
    git -C "$w" merge --abort 2>/dev/null || true
    gates_result "$sha" "$tree" CONFLICT "PR #$pr can't take main without a person (conflict, or its branch moved)"
    phone -key "train-$pr" -every 6h "Gauss: PR #$pr needs a hand" "Main has moved and #$pr doesn't merge with it cleanly. A session needs to merge main into it."
    train_note "$pr" conflict "$sha" "" "conflicts with main"
    rm -f "$req"
  fi
  git --git-dir="$repo" worktree remove --force "$w" 2>/dev/null || true
  rmdir "${w%/w}" 2>/dev/null || true # the mktemp folder around the worktree (15 Dec: 980 left on Talos, 349 on judith)
  [ -f "$req" ]
}

train_merge() { # train_merge <pr> <sha> <tree> <repo>: validate a pass; hold until server-side tree enforcement exists
  local pr=$1 sha=$2 tree=$3 repo=$4 info state head branch base draft merge i files held self why
  git --git-dir="$repo" fetch -q origin 2>/dev/null || {
    gates_result "$sha" "$tree" HELD "passed, not merged: fetch failed; current main is unknown"
    return 1
  }
  [ "$(git --git-dir="$repo" rev-parse "$sha^{tree}")" = "$tree" ] || {
    gates_result "$sha" "$tree" HELD "passed, not merged: stale or mismatched tree evidence"
    return 1
  }
  for i in 1 2 3; do # GitHub computes mergeability lazily: UNKNOWN right after a push
    info=$(train_pr "$pr") || return 1
    read -r state head branch base draft merge <<<"$info"
    [ "$merge" != UNKNOWN ] && break
    sleep "${GAUSS_TRAIN_WAIT_S:-10}"
  done
  why=""
  [ "$state" = OPEN ] || why="PR is $state"
  [ -z "$why" ] && [ "$head" != "$sha" ] && why="PR moved on to ${head:0:7}"
  [ -z "$why" ] && [ "$base" != main ] && why="stacked on $base: merges after it"
  [ -z "$why" ] && [ "$draft" = true ] && why="draft"
  [ -z "$why" ] && ! git --git-dir="$repo" merge-base --is-ancestor refs/remotes/origin/main "$sha" && why="main moved during the run: re-queue it"
  [ -z "$why" ] && [ "$merge" != CLEAN ] && why="GitHub says $merge"
  if [ -z "$why" ]; then # VC-003: a stranger's or a fork's PR passes but never merges here
    local trc=0; train_trusted "$pr" || trc=$?
    case $trc in 0) ;; 2) why="GitHub didn't say who opened PR #$pr" ;; *) why="author/fork not trusted: Josh merges" ;; esac
  fi
  if [ -z "$why" ]; then
    files=$(git --git-dir="$repo" diff --no-renames --name-only "refs/remotes/origin/main...$sha") || why="couldn't list the PR's files: Josh merges"
    held=$(printf '%s\n' "$files" | { grep -Ei -- "$TRAIN_HOLD" || true; } | sed -n 1,3p | tr '\n' ' ') # sed reads it all: no SIGPIPE
    if [ -n "$held" ]; then
      self=$(printf '%s\n' "$files" | { grep -Ei -- "$TRAIN_SELF" || true; } | sed -n 1,3p | tr '\n' ' ')
      if [ -n "$self" ]; then why="touches ${self% }: Josh merges (the train's own code)"
      elif ! train_approved "$pr" >/dev/null || ! train_review_approves "$pr" "$sha" "$repo"; then why="touches ${held% }: Josh merges"
      fi
    fi
  fi
  if [ -n "$why" ]; then
    gates_result "$sha" "$tree" HELD "passed, not merged: $why"
    case "$why" in # waits for a person: no more runs for the same change until it can merge (train_waits)
      draft) train_note "$pr" draft "$sha" "$(train_change "$repo" "$sha")" "draft" ;;
      touches*|author/fork*) train_note "$pr" person "$sha" "$(train_change "$repo" "$sha")" "Josh merges" ;;
    esac
    # 12 Nov: merging one PR moved main under the next one's run, which then sat HELD until a person
    # re-queued it. Re-queue it at the front instead (train_sync merges main in), at most 3 times a day.
    [[ "$why" == "main moved during the run"* ]] && train_requeue "$pr" "$sha" "$tree" "$repo"
    return 1
  fi
  # The PR merge API's expected head does not pin main, and a local lock or a second fetch cannot
  # stop an untested tree landing. Only GitHub can: ruleset 25709236 requires gauss/gates (posted for
  # this exact head by this runner) with strict current-base (GAU-256, 3 Dec 2026). The train merges
  # only while GitHub reports that rule, read fresh for every merge, and never while Josh's
  # train-hold marker exists. A refused merge is HELD, never retried.
  if [ -e "$TRAIN_HOLD_FILE" ]; then
    gates_result "$sha" "$tree" HELD "passed, not merged: train hold (Josh lifts it)"
    return 1
  fi
  if ! train_enforced; then
    gates_result "$sha" "$tree" HELD "passed, not merged: server-side current-base and tested-tree enforcement required"
    return 1
  fi
  if ! why=$(train_may_merge "$pr"); then # waits for Josh (approval) or for a review that approves
    gates_result "$sha" "$tree" HELD "passed, not merged: $why"
    train_note "$pr" person "$sha" "$(train_change "$repo" "$sha")" "${why%% (*}"
    return 1
  fi
  local mout mrc=0 # a hung call over the hotspot must not stall the runner; keep GitHub's reason
  mout=$(limited "${GAUSS_TRAIN_MERGE_S:-60}" gh pr merge "$pr" --repo "$TRAIN_REPO" --merge --match-head-commit "$sha" 2>&1 >/dev/null) || mrc=$?
  if [ "$mrc" = 0 ]; then
    gates_result "$sha" "$tree" MERGED "PR #$pr merged by the train after its gate passed on ${sha:0:7} (GitHub enforced gauss/gates, strict)"
    rm -f "$GATES_DIR/held/$pr"
    # PRs stacked on this one now belong on main (their next queued run merges main in).
    for child in $(gh pr list --repo "$TRAIN_REPO" --base "$branch" --state open --json number -q '.[].number' 2>/dev/null); do
      gh pr edit "$child" --repo "$TRAIN_REPO" --base main >/dev/null 2>&1 && echo "Retargeted PR #$child to main."
    done
    phone -key "train-merged" -every 1m "Gauss: merged #$pr" "PR #$pr passed its checks and is merged into main."
    return 0
  fi
  mout=${mout%%$'\n'*}; mout=${mout:0:140}
  # A timeout (142) may come after GitHub merged: the PR state, not the exit code, says what happened.
  if [ "$mrc" = 142 ] && [ "$(gh pr view "$pr" --repo "$TRAIN_REPO" --json state -q .state 2>/dev/null)" = MERGED ]; then
    gates_result "$sha" "$tree" MERGED "PR #$pr merged by the train after its gate passed on ${sha:0:7} (confirmed after a slow reply)"
    rm -f "$GATES_DIR/held/$pr"
    return 0
  fi
  gates_result "$sha" "$tree" HELD "passed, but GitHub refused the merge (exit $mrc${mout:+: $mout})"
  # Strict current-base: main moved after the run. Same as the client-side check above: re-queue it.
  if git --git-dir="$repo" fetch -q origin 2>/dev/null && ! git --git-dir="$repo" merge-base --is-ancestor refs/remotes/origin/main "$sha"; then
    train_requeue "$pr" "$sha" "$tree" "$repo"
  fi
  return 1
}

train_enforced() { # exit 0 only if GitHub's effective rules on main require gauss/gates with strict current-base,
  # from a ruleset the runner's own login can never bypass. Any failure (offline, timeout, junk) fails closed.
  local out id
  out=$(limited "${GAUSS_GATES_STATUS_S:-30}" gh api "repos/$TRAIN_REPO/rules/branches/main" \
    --jq '.[] | select(.type == "required_status_checks") | select(.parameters.strict_required_status_checks_policy == true) | "\(.ruleset_id) \(.parameters.required_status_checks[].context)"' 2>/dev/null) || return 1
  id=$(printf '%s\n' "$out" | sed -n 's/^\([0-9][0-9]*\) gauss\/gates$/\1/p' | sed -n 1p)
  [ -n "$id" ] || return 1
  [ "$(limited "${GAUSS_GATES_STATUS_S:-30}" gh api "repos/$TRAIN_REPO/rulesets/$id" --jq .current_user_can_bypass 2>/dev/null)" = never ]
}

gates_show_result() { # gates_show_result <checkout-dir>|<commit>: the latest line for that tree; exit 0 passed, 1 failed/none, 3 queued
  local arg=${1:?usage: $0 gates result <checkout-dir>|<commit>|status} tree="" line f
  if gates_resolve "$arg" 2>/dev/null; then tree=$G_TREE; else tree=$arg; fi # a session's worktree may be gone: match a prefix
  if [ ${#tree} = 40 ] && f=$(gates_queued "$tree"); then
    # 18 Nov: a re-queued commit showed only this line, hiding the verdict it already had (17 Nov lesson).
    # The earlier verdict goes first; the QUEUED line stays last, where scripts read it.
    line=$(awk -v t="$tree" '(index($2, t) == 1 || index($3, t) == 1) && $4 != "REQUEUED"' "$GATES_RESULTS" 2>/dev/null | tail -1)
    [ -n "$line" ] && echo "earlier: $line"
    echo "QUEUED ${tree:0:7} since $(epoch_date "$(req_get "$f" queued)" '+%F %H:%M') by $(req_get "$f" by); runner: $(gates_runner_pid >/dev/null && echo working || echo 'not running (the awake guard restarts it within a minute)')"
    return 3
  fi
  line=$(awk -v t="$tree" 'index($2, t) == 1 || index($3, t) == 1' "$GATES_RESULTS" 2>/dev/null | tail -1)
  [ -n "$line" ] || { echo "No gate result or request for $arg."; return 1; }
  echo "$line"
  # A HELD line is a pass waiting for a person, except "HELD not admitted": that run never started.
  [[ "$line" == *" HELD not admitted "* ]] && return 1
  [[ "$line" == *" HELD passed, not merged: stale or mismatched tree evidence"* ]] && return 1 # GAU-256: never trusted
  case $(echo "$line" | cut -d' ' -f4) in PASSED|MERGED|HELD) return 0 ;; SKIPPED) [[ "$line" == *" already passed: "* ]] ;; *) return 1 ;; esac
}

train_requeue() { # train_requeue <pr> <sha> <tree> <repo>: put a passed head main moved past back at the front
  local pr=$1 sha=$2 tree=$3 repo=$4 n f
  n=$(awk -v since="$(date -u -v-24H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)" -v k="REQUEUED PR #$pr " \
    '$1 >= since && index($0, k)' "$GATES_RESULTS" 2>/dev/null | wc -l | tr -d ' ')
  if [ "${n:-0}" -ge 3 ]; then
    gates_result "$sha" "$tree" HELD "PR #$pr was re-queued 3 times today as main kept moving: a person decides"
    return 1
  fi
  gates_queued "$tree" >/dev/null && return 0
  mkdir -p "$GATES_QUEUE"
  # "1" + time sorts before every request queued the usual way (they start with the 10-digit epoch
  # 17...), so it runs next; the queued= line keeps the real time for expiry.
  f="$GATES_QUEUE/1$(python3 -Ic 'import time; print("%.6f" % time.time())')-$tree.req"
  printf 'sha=%s\ntree=%s\nrepo=%s\nnode=%s\nby=%s\nqueued=%s\npr=%s\n' "$sha" "$tree" "$repo" "$NODE" "merge-train" "$(date +%s)" "$pr" >"$f.tmp" && mv "$f.tmp" "$f"
  gates_result "$sha" "$tree" REQUEUED "PR #$pr re-queued at the front: main moved during its run"
}

# Queue tooling (Josh 12 Nov, "make some tooling to improve this process"): see the queue by PR,
# move a PR to the front or back, and list the passes that wait for a person.
gates_pr_heads() { # one line per open PR: "<head sha> <number> <draft true|false> <merge state> <title>"
  gh pr list --repo "$TRAIN_REPO" --state open --limit 100 --json number,headRefOid,isDraft,mergeStateStatus,title \
    -q '.[] | "\(.headRefOid) \(.number) \(.isDraft) \(.mergeStateStatus) \(.title)"' 2>/dev/null
}

gates_queue() { # gates queue: the queue in run order, with each request's PR
  local f i=0 sha pr heads line
  heads=$(gates_pr_heads || true) # GitHub unreachable: list without PR details
  [ -n "$(ls "$GATES_QUEUE" 2>/dev/null | grep '\.req$')" ] || { echo "queue: empty"; return 0; }
  while IFS= read -r f; do
    i=$((i + 1)); sha=$(req_get "$GATES_QUEUE/$f" sha); pr=$(req_get "$GATES_QUEUE/$f" pr)
    line=""; [ -n "$pr" ] && line=$(awk -v n="$pr" '$2 == n' <<<"$heads")
    printf '%2d  %s  %-6s %s\n' "$i" "${sha:0:7}" "${pr:+#$pr}" \
      "$(if [ -z "$pr" ]; then echo "(gates only: a person merges)"; elif [ -z "$line" ]; then echo "(PR not open)"
         else read -r _h _n dr ms title <<<"$line"; printf '%s%s %s' "$([ "$dr" = true ] && echo 'draft, ')" "$ms" "$title" | cut -c1-80; fi)"
  done < <(ls "$GATES_QUEUE" | grep '\.req$' | sort)
}

gates_priority() { # gates priority <pr number|sha> front|back: move that request in the queue
  local key=${1:?usage: $0 gates priority <pr|sha> front|back} where=${2:-front} f b n=0 head
  # front: "0" + a countdown, so the newest front move sorts first (before re-queues at "1<time>" and
  # plain requests at "<time>"); "1<time>" put a later front move behind an earlier one (17 Nov).
  case "$where" in front) head=0$(python3 -Ic 'import time; print("%016d" % (10**16 - int(time.time() * 1e6)))') ;; back) head=9$(date +%s) ;; *) echo "usage: $0 gates priority <pr|sha> front|back" >&2; return 2 ;; esac
  # A PR number matches exactly; a sha matches by prefix only from 7 hex characters. (17 Nov: "99"
  # matched any sha starting 99, so the unknown-PR test failed about 1 run in 128 and PR #259's
  # gates with it; "27" would also have moved PR #278.)
  local pat
  case "$key" in
    *[!0-9a-f]*|"") echo "usage: $0 gates priority <pr|sha> front|back" >&2; return 2 ;;
    *[!0-9]*) [ ${#key} -ge 7 ] || { echo "A sha needs at least 7 characters: $key" >&2; return 2; }; pat="^sha=$key" ;;
    *) pat="^pr=$key\$"; [ ${#key} -ge 7 ] && pat="$pat|^sha=$key" ;;
  esac
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    b=$(basename "$f")
    mv "$f" "$GATES_QUEUE/$head.$(printf '%06d' "$n")-${b#*-}"; n=$((n + 1))
  done < <(grep -l -E "$pat" "$GATES_QUEUE"/*.req 2>/dev/null)
  [ $n -gt 0 ] || { echo "Nothing queued for $key." >&2; return 1; }
  echo "Moved $n request(s) for $key to the $where."
  gates_queue
}

gates_waiting() { # gates waiting: open PRs whose head passed its gates and that wait for a person
  local repo heads sha num draft ms title tree last n=0 contains
  repo=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || { echo "Run this from a checkout of the repository." >&2; return 1; }
  git --git-dir="$repo" fetch -q origin 2>/dev/null || true
  heads=$(gates_pr_heads || true) # GitHub unreachable: list without PR details
  while read -r sha num draft ms title; do
    [ -n "$sha" ] || continue
    tree=$(git --git-dir="$repo" rev-parse "$sha^{tree}" 2>/dev/null) || continue
    gate_record "$tree" >/dev/null || continue
    gates_queued "$tree" >/dev/null && continue
    n=$((n + 1))
    last=$(awk -v s="$sha" '$2 == s' "$GATES_RESULTS" 2>/dev/null | tail -1 | cut -d' ' -f4-)
    contains=no; git --git-dir="$repo" merge-base --is-ancestor refs/remotes/origin/main "$sha" 2>/dev/null && contains=yes
    printf '#%s %s %s%s: %s\n' "$num" "${sha:0:7}" "$([ "$draft" = true ] && echo 'draft, ')" "$ms" "$(echo "$title" | cut -c1-70)"
    printf '    %s\n' "${last:-passed}"
    if [ "$draft" = true ]; then echo "    next: mark it ready (gh pr ready $num), then: $0 gates enqueue $sha --pr $num"
    elif [ "$ms" = DIRTY ]; then echo "    next: it conflicts with main: merge main into it by hand, then enqueue the new head with --pr $num"
    elif [ "$contains" = no ]; then echo "    next: main moved past it: $0 gates enqueue $sha --pr $num"
    elif [ "$ms" = CLEAN ]; then echo "    next: server-side current-base and tested-tree enforcement must be verified before merging"
    else echo "    next: GitHub says $ms; fix that first"; fi
  done <<<"$heads"
  [ $n -gt 0 ] || echo "Nothing passed and waiting."
}

gates_status() {
  local f n=0 p
  if p=$(gates_runner_pid); then echo "runner: working (pid $p)"; else echo "runner: not running"; fi
  if p=$(gates_runner_src) && [ -n "$p" ]; then echo "runner code: ${p:0:7} (from $(req_get "$GATES_SRC" from))"; else echo "runner code: not recorded"; fi
  gates_pin status
  for f in "$GATES_QUEUE"/*.req; do
    [ -f "$f" ] || continue; n=$((n + 1))
    echo "queued: $(req_get "$f" sha | cut -c1-7) by $(req_get "$f" by) since $(epoch_date "$(req_get "$f" queued)" '+%F %H:%M')"
  done
  [ $n -gt 0 ] || echo "queue: empty"
  if [ -e "$TRAIN_HOLD_FILE" ]; then echo "automatic merging: HELD by the train hold ($TRAIN_HOLD_FILE; Josh lifts it)"
  elif train_enforced; then echo "automatic merging: on; GitHub requires gauss/gates with strict current-base on main"
  else echo "automatic merging: HELD until server-side current-base and tested-tree enforcement is verified"; fi
  if gatebox_ops; then echo "gatebox: $GATEBOX screens each request first; a pass supplies merge-only evidence after the ops tests, there when it has the tools, else here (no deploy record)"
  elif gatebox_trusted; then echo "gatebox: $GATEBOX screens each request first; a pass supplies merge-only evidence after the ops tests here (no deploy record)"
  elif [ -n "$GATEBOX" ]; then echo "gatebox: $GATEBOX screens each request first"; else echo "gatebox: off (all gates run here)"; fi
  tail -5 "$GATES_RESULTS" 2>/dev/null || true
}

record_deploy() { # record_deploy <deploy|rollback> <ok|failed> <from> <to> <tree> <gates json|""> <reason>
  local ev=$1 result=$2 from=$3 to=$4 tree=$5 gates=${6:-null} reason=$7 fb="" by; by=$(deployer)
  ready_record && fb=$READY_SHA || true
  mkdir -p "$WATCH_DIR"
  printf '{"ts":"%s","action":%s,"by":%s,"from":%s,"to":%s,"tree":%s,"gates":%s,"fallback":%s,"result":%s,"emergency":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(json_str "$ev")" "$(json_str "$by")" "$(json_str "$from")" "$(json_str "$to")" \
    "$(json_str "$tree")" "$gates" "$(json_opt "$fb")" "$(json_str "$result")" "$(json_opt "$DEPLOY_EMERGENCY")" >>"$DEPLOY_HISTORY"
  event "$ev" "${to:0:7}" "$reason" by="$by" from="$from" to="$to" tree="$tree" gates:="$gates" \
    fallback="$fb" result="$result" emergency="$DEPLOY_EMERGENCY"
}

deploy_state() { # "ok|no <description>" for status and check: is what runs in live a recorded deploy?
  local live head; live=$(live_dir) && [ -d "$live" ] && head=$(git -C "$live" rev-parse HEAD 2>/dev/null) \
    || { echo "no live: not installed"; return 0; }
  python3 -Ic '
import json, sys
from datetime import datetime, timezone
head, rows = sys.argv[2], []
try:
    rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
except (OSError, ValueError):
    pass
ok = [r for r in rows if r.get("to") == head and r.get("result") == "ok"]
if not ok:
    print("no live = %s has no deploy record (switched by hand?): deploy it with gauss-services.sh deploy" % head[:7]); sys.exit()
r = ok[-1]
when = datetime.strptime(r["ts"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M")
what = "rolled back to" if r.get("action") == "rollback" else "deployed"
if r.get("emergency"):
    print("no live = %s, %s %s by %s in an EMERGENCY (%s): no gate record" % (head[:7], what, when, r.get("by"), r["emergency"]))
elif r.get("gates"):
    g = r["gates"]
    print("ok live = %s, %s %s by %s, gates recorded (npm test %s, test:ops %s, VCRM %s)" % (head[:7], what, when, r.get("by"),
          (g.get("test") or {}).get("pass"), (g.get("test_ops") or {}).get("pass"), (g.get("verify") or {}).get("vcrm")))
else:
    print("no live = %s, %s %s by %s, no gate record" % (head[:7], what, when, r.get("by")))
' "$DEPLOY_HISTORY" "$head"
}

# What a deploy can break, and so what decides a rollback. The rest of `check`
# (network, space weather, memory service, Argo) can be off for reasons a rollback
# wouldn't fix, so it is reported after a deploy, never acted on.
# tailnet_api_in <dist-assets-dir>: true if the build hardcodes a tailnet URL (an absolute
# http(s)://<host>.ts.net API origin breaks every browser on this Mac: macOS Tailscale doesn't loop
# its own share back). Only a URL counts: the Mesh page's code names the ".ts.net" suffix itself
# (lib/mesh-onboarding.ts), and a bare 'ts.net' match failed every deploy of main on 2026-10-31.
tailnet_api_in() { grep -rEqs 'https?://[A-Za-z0-9.-]+\.ts\.net' "$1"; }
# learning_line <checkout>: "ok|no|warn <text>" for check; warn when the newest run in learning.log failed. The nightly run records candidates in
# $GAUSS_ML_MODELS_DIR or <checkout>/data/ml (untracked, GAU-302); the git-tracked ml/models/registry.json
# holds promoted models only and is read as a fallback before the first run under this layout.
# checked_at = the last run (an unchanged night skips retraining); trained_at = the last retrain.
learning_line() {
  local reg="${GAUSS_ML_MODELS_DIR:-$1/data/ml}/registry.json"
  [ -f "$reg" ] || reg="$1/ml/models/registry.json"
  python3 -Ic '
import json, sys
try:
    m = json.load(open(sys.argv[1]))["models"][-1]
    gate = "gate passed" if (m.get("gate") or {}).get("passed") else "gate FAILED" if m.get("gate") else "no gate"
    when = lambda t: t[:16].replace("T", " ")
    ran, trained = m.get("checked_at") or m["trained_at"], m["trained_at"]
    extra = "" if ran == trained else ", trained %s UTC" % when(trained)
    good = "%s UTC (%s, %s, %s%s)" % (when(ran), m["version"], gate, m.get("status", "?"), extra)
    last = {}
    try:
        for line in open(sys.argv[2], encoding="utf-8", errors="replace"):
            try: row = json.loads(line)
            except ValueError: continue
            if isinstance(row, dict) and row.get("run"): last = row
    except OSError: pass
    if last.get("status") == "failed" and last["run"][:19] > ran[:19]:
        why = (str(last.get("error") or "").strip().splitlines() or ["no reason logged"])[-1][:120]
        print("warn last nightly learning run FAILED %s UTC (%s); last good run %s" % (when(last["run"]), why, good))
    else:
        print("ok last learning run " + good)
except Exception:
    print("no no learning run recorded yet (runs nightly at 03:00)")
' "$reg" "${LOGS:-}/learning.log" 2>/dev/null || echo "no no learning run recorded yet"
}

# devices_lines (GAU-309, REQ-OPS-050): one line per device from the device-needs records Argo writes
# (~/.local/state/gauss-devices/<device>.json, `argo tick`) and gauss-triage mirrors from the hub for Talos, the
# VPS and the phone (source "hub"). Reads files only. Informational: every line is "ok" (needs never fail the
# demo check); the mark says ✓ fine, ▲ handled automatically, ✗ needs Josh, ? unknown (record stale).
# Prints nothing until the records exist. Codes outside the allowlist are not shown.
devices_lines() {
  local dir="${GAUSS_DEVICES_DIR:-$HOME/.local/state/gauss-devices}"
  [ -d "$dir" ] || return 0
  python3 -Ic '
import json, os, re, sys, time
from datetime import datetime
CODES = {"hold-heavy-memory", "reap-idle", "swap-full-soon", "defer-until-ac", "charge-now", "battery-service",
         "hot", "disk-low", "link-down", "link-down-alt", "link-relay"}
d, now = sys.argv[1], float(os.environ.get("GAUSS_DEVICES_NOW") or time.time())
def num(v): return isinstance(v, (int, float)) and not isinstance(v, bool)
for n in sorted(os.listdir(d)):
    if not re.match(r"^[a-z0-9][a-z0-9-]{0,31}\.json$", n) or n in ("hold-heavy.json", "prefer-talos.json"):
        continue
    try:
        r = json.load(open(os.path.join(d, n)))
        dev = r["device"]
        assert dev == n[:-5]
        age = (now - datetime.fromisoformat(r["at"].replace("Z", "+00:00")).timestamp()) / 60
    except Exception:
        print("ok %s ? unknown (record unreadable)" % n[:-5]); continue
    stale = (r.get("policy") or {}).get("stale_min") or 15
    src = " (hub)" if r.get("source") == "hub" else ""
    if age > stale:
        print("ok %s%s ? unknown (record %.0f min old)" % (dev, src, age)); continue
    h, p, l = r.get("headroom") or {}, r.get("power") or {}, r.get("link") or {}
    parts = []
    if num(h.get("room_gb")): parts.append("RAM room %.1f GB" % h["room_gb"])
    if num(h.get("swap_gb")):
        s = "swap %.1f GB" % h["swap_gb"]
        if h.get("swap_state") in ("cold", "active"): s += " " + h["swap_state"]
        if num(h.get("swap_eta_h")) and h["swap_eta_h"] > 0: s += " (ceiling ~%.0f h)" % h["swap_eta_h"]
        parts.append(s)
    if num(p.get("battery_pct")) and p["battery_pct"] >= 0:
        w = p.get("charger_w")
        parts.append("battery %d%%, %s" % (p["battery_pct"], ("charger %.0f W" % w if num(w) and w else "on AC") if p.get("on_ac") else "no charger"))
    if re.match(r"^[A-Z_-]{1,16}$", str(l.get("class", ""))):
        parts.append("link %s%s" % (l["class"], " " + l["path"] if l.get("path") in ("direct", "relay") else ""))
    if r.get("admission") in ("open", "full", "limited", "closed"): parts.append("admission " + r["admission"])
    ns = [x for x in r.get("needs") or [] if x.get("code") in CODES]
    mark = "✗" if any(not x.get("auto_safe") and x.get("level") != "info" for x in ns) else "▲" if any(x.get("action") != "none" for x in ns) else "✓"
    tail = (" → " + ", ".join(x["code"] + ("" if x.get("auto_safe") else " (Josh)") for x in ns[:3])) if ns else ""
    print("ok %s%s %s %s%s" % (dev, src, mark, ", ".join(parts) or "no data", tail))
' "$dir" 2>/dev/null || true
}

deploy_ready() { # deploy_ready <dir> <seconds>: poll until the services answer, or give up
  local dir=$1 waited=0
  until [ "$(code http://127.0.0.1:3001/health)" = 200 ] && [ "$(code http://127.0.0.1:8080/)" = 200 ] \
    && [ "$(code http://127.0.0.1:8080/api/system/connectivity)" = 200 ] \
    && ! tailnet_api_in "$dir/frontend/dist/assets"; do
    [ "$waited" -ge "$2" ] && return 1
    sleep 3; waited=$((waited + 3)); touch "$DEPLOY_LOCK" 2>/dev/null || true
  done
}

# install_key <dir>: what node_modules was built for. Native modules (better-sqlite3, the MHD kernel)
# are built for one Node ABI, so a Node upgrade needs a reinstall even with the same lockfile (2 Nov: 25 -> 26).
install_key() { echo "$(shasum "$1/package-lock.json" | cut -d' ' -f1) node-$("$NODE" -v 2>/dev/null || echo none)"; }
node_changed() { # node_changed <dir>: node_modules was installed by another Node (unknown counts as unchanged)
  local was; was=$(cat "$1/node_modules/.gauss-node" 2>/dev/null) || return 1
  [ -n "$was" ] && [ "$was" != "$("$NODE" -v 2>/dev/null || echo none)" ]
}

deploy_power_short() { # prints why the power can't carry a deploy, or nothing
  local batt pct watts
  batt=$(pmset -g batt 2>/dev/null); pct=$(grep -Eo -m1 '[0-9]+%' <<<"$batt" | tr -d % || true)
  [ -n "$pct" ] && [ "$pct" -lt "$WORK_BATTERY" ] || return 0
  if [[ "$batt" != *"'AC Power'"* ]]; then echo "battery ${pct}% on battery"; return 0; fi
  if [[ "$batt" == *discharging* || "$batt" == *"not charging"* ]]; then echo "battery ${pct}% and the charger isn't keeping up"; return 0; fi
  watts=$(pmset -g ac 2>/dev/null | sed -n 's/^ *Wattage = \([0-9]*\)W.*/\1/p')
  [ -z "$watts" ] || [ "$watts" -ge 20 ] || echo "battery ${pct}% on a ${watts} W charger"
}
carry_checkout() { # shared runtime-data preservation, including npm deploy and rollback
  # Keep a snapshot across activation/rollback even if the target predates the helper.
  if [ -z "${CARRY_CHECKOUT_SCRIPT:-}" ]; then
    CARRY_CHECKOUT_SCRIPT=$(cat "$(dirname "${BASH_SOURCE[0]}")/../release/protected-checkout.sh") || return 1
  fi
  bash -s -- "$@" <<<"$CARRY_CHECKOUT_SCRIPT"
}

switch_live() { # switch_live <dir> <from sha> <to sha>: check out, npm ci if the lockfile or Node changed, reinstall
  carry_checkout "$1" "$3" || return 1
  if [ ! -d "$1/node_modules" ] || ! git -C "$1" diff --quiet "$2" "$3" -- package-lock.json || node_changed "$1"; then
    echo "package-lock.json or Node changed: installing dependencies in $1 ..."
    (cd "$1" && PATH="$(dirname "$NODE"):$PATH" npm ci --no-audit --no-fund >/dev/null) || return 1
  fi
  [ -d "$1/node_modules" ] && { "$NODE" -v 2>/dev/null || echo none; } >"$1/node_modules/.gauss-node"
  install_agents "$1"
}

# argo_follow <live> <prev> <sha>: after a deploy, say when the installed Argo is behind main
# (tools/argo changed, or it can't say which commit it is). It NEVER builds or installs it: a
# rebuild of ~/.local/bin/argo resets macOS Messages/Full Disk Access grants (agent rule, #252),
# so Josh runs tools/argo/install.sh by hand. Never fails the deploy: Gauss is up either way, so
# every step is non-fatal under set -e (a missing or broken Argo binary only gets the note) and
# deploy calls it with `|| true`.
argo_follow() {
  local live=$1 prev=$2 sha=$3 have=""
  if [ -x "$ARGO" ]; then have=$("$ARGO" version 2>/dev/null | awk '{print $3}') || have=""; fi
  if [ -n "$have" ] && [ "$have" != dev ] && git -C "$live" diff --quiet "$prev" "$sha" -- tools/argo; then
    return 0
  fi
  echo "note: Argo is behind ${sha:0:7} (not installed by deploy; Josh runs tools/argo/install.sh, then 'argo phone test')."
}

deploy() { # deploy <commit> [fallback-dir]
  local live sha prev level fbdir=${2:-} _
  live=$(live_dir) && [ -d "$live" ] || { echo "No live install ($AGENTS/uk.lightbound.gauss-backend.plist): run install first" >&2; return 1; }
  fallback_active && { echo "The fallback is serving now: fix live and '$0 fallback off' before deploying." >&2; return 1; }
  [ -f "$STOPPED" ] && { echo "The services were stopped on purpose ($(cat "$STOPPED" 2>/dev/null)): '$0 start' before deploying." >&2; return 1; }
  git -C "$live" fetch -q origin 2>/dev/null || echo "(git fetch failed; using the commits already in $live)"
  sha=$(git -C "$live" rev-parse -q --verify "${1:?usage: $0 deploy <commit> [fallback-dir]}^{commit}") \
    || { echo "Unknown commit '$1' in $live." >&2; return 1; }
  prev=$(git -C "$live" rev-parse HEAD) || return 1
  [ "$sha" != "$prev" ] || { echo "Live is already at ${sha:0:7}."; return 0; }
  # Only merged code with gates recorded for its exact tree, unless a person says why not.
  local tree gates="" prev_tree prev_gates=""
  tree=$(git -C "$live" rev-parse "$sha^{tree}") && prev_tree=$(git -C "$live" rev-parse "$prev^{tree}") || return 1
  gates=$(gate_record "$tree") || gates=""
  prev_gates=$(gate_record "$prev_tree") || prev_gates=""
  if [ -z "$DEPLOY_EMERGENCY" ]; then
    git -C "$live" merge-base --is-ancestor "$sha" origin/main 2>/dev/null \
      || { echo "${sha:0:7} is not on origin/main: merge it first (or --emergency <reason>)." >&2; return 1; }
    [ -n "$gates" ] || { echo "No passing gate record for ${sha:0:7} (tree ${tree:0:7}): run '$0 gates record <checkout at ${sha:0:7}>' first (or --emergency <reason>)." >&2; return 1; }
  fi
  read -r level _ < <(memory_stats)
  if [ "$level" -ge "$MEM_SHED_LEVEL" ]; then
    echo "Memory pressure is $(pressure_name "$level"): not deploying now (npm ci and the build need headroom). Retry when normal." >&2; return 1
  fi
  # The install and the build draw ~10 W: a battery under WORK_BATTERY without a charger that keeps
  # up can die mid-switch and leave live half-deployed (4 Nov 2026: a deploy ran at 13% on 8 W).
  local why_power; why_power=$(deploy_power_short) || true
  if [ -n "$why_power" ] && [ -z "$DEPLOY_EMERGENCY" ]; then
    echo "Not deploying now: $why_power. Plug into a 20 W+ charger (or --emergency <reason>)." >&2; return 1
  fi
  # Live's data files (telemetry, models) change in place and carry over; code must not.
  local dirty; dirty=$(git -C "$live" status --porcelain --untracked-files=no | cut -c4- | grep -Ev '^(data|ml/models)/' || true)
  # Edits under .claude/ or docs/ (agent notes, docs) are saved as patches and restored, not a reason to stop.
  # Anything else, or a rename or delete, still refuses.
  if [ -n "$dirty" ] && ! printf '%s\n' "$dirty" | grep -Evc '^(\.claude|docs)/' >/dev/null; then
    local saved="$LOGS/live-local-changes/$(date +%Y%m%d-%H%M%S)" f n=0
    mkdir -p "$saved" && while IFS= read -r f; do
      git -C "$live" diff HEAD -- "$f" >"$saved/$(printf '%s' "$f" | tr '/' '_').patch" \
        && git -C "$live" checkout -q HEAD -- "$f" || { echo "Couldn't save and restore $f; not deploying." >&2; return 1; }
      n=$((n + 1))
    done <<<"$dirty"
    echo "Live had $n local doc/agent-note change(s); saved as patches in $saved and restored."
    event deploy-local-doc-changes live "saved and restored $n file(s) under .claude/ or docs/ before deploying" "saved_to=$saved"
    dirty=""
  fi
  [ -z "$dirty" ] || { printf 'Live has local code changes; not deploying over them:\n%s\n' "$dirty" >&2; return 1; }
  mkdir -p "$WATCH_DIR" "$LOGS"
  if ! mkdir "$DEPLOY_LOCK" 2>/dev/null; then
    [ "$(mtime_age_min "$DEPLOY_LOCK")" -ge 30 ] || { echo "Another deploy is running ($DEPLOY_LOCK)." >&2; return 1; }
    touch "$DEPLOY_LOCK" # left by a deploy that died
  fi
  trap 'rmdir "$DEPLOY_LOCK" 2>/dev/null || true' EXIT
  if [ -n "$DEPLOY_EMERGENCY" ]; then
    echo "EMERGENCY deploy of ${sha:0:7} by $(deployer): $DEPLOY_EMERGENCY (origin/main and gate checks skipped)"
    phone -key emergency-deploy -every 10m "Gauss: emergency deploy" \
      "${sha:0:7} by $(deployer) without the usual checks: $DEPLOY_EMERGENCY"
  fi

  # The standby becomes what runs now, if it is healthy: never swap a good fallback for a broken live.
  [ -z "$fbdir" ] && ready_record && fbdir=$READY_DIR
  if [ -z "$fbdir" ] && [ -z "$DEPLOY_NO_FALLBACK$DEPLOY_EMERGENCY" ]; then
    # FM-24: a deploy used to go ahead and leave no standby; the next live failure then had nothing to fail over to.
    echo "No fallback to refresh: pass a path ($0 deploy <commit> <fallback-dir>), or --no-fallback to deploy without one." >&2; return 1
  elif [ -z "$fbdir" ]; then
    echo "warning: no fallback to refresh (pass a path: $0 deploy <commit> <fallback-dir>); rollback to ${prev:0:7} still works."
  elif ready_record && [ "$READY_SHA" = "$prev" ] && [ "$READY_DIR" = "$(cd "$fbdir" 2>/dev/null && pwd)" ]; then
    echo "Fallback already at ${prev:0:7}."
  elif deploy_ready "$live" 0; then
    fallback_prepare "$fbdir" "$prev" || { echo "Couldn't refresh the fallback; not deploying." >&2; return 1; }
  else
    local kept=${READY_SHA:-none}
    echo "Live isn't healthy now, so the fallback stays at ${kept:0:7} rather than becoming ${prev:0:7}."
  fi

  echo "Deploying ${prev:0:7} -> ${sha:0:7} in $live ..."
  carry_checkout "$live" "$sha" \
    || { echo "Checkout refused (a local data file conflicts with ${sha:0:7}?): nothing changed." >&2; return 1; }
  if switch_live "$live" "$prev" "$sha" && deploy_ready "$live" "$DEPLOY_WAIT"; then
    echo "$(date '+%F %T') deployed ${sha:0:7} (was ${prev:0:7})" >>"$LOGS/deploy.log"
    record_deploy deploy ok "$prev" "$sha" "$tree" "$gates" "deployed ${sha:0:7} (was ${prev:0:7})"
    argo_follow "$live" "$prev" "$sha" || true
    echo "Deployed ${sha:0:7}. Full checklist (for information; only the services decide a rollback):"
    check || true
    return 0
  fi
  echo "${sha:0:7} didn't come up within ${DEPLOY_WAIT}s: rolling back to ${prev:0:7} ..." >&2
  record_deploy deploy failed "$prev" "$sha" "$tree" "$gates" "${sha:0:7} didn't come up within ${DEPLOY_WAIT}s"
  if switch_live "$live" "$sha" "$prev" && deploy_ready "$live" "$DEPLOY_WAIT"; then
    echo "$(date '+%F %T') ${sha:0:7} failed, rolled back to ${prev:0:7}" >>"$LOGS/deploy.log"
    record_deploy rollback ok "$sha" "$prev" "$prev_tree" "$prev_gates" "${sha:0:7} failed, rolled back to ${prev:0:7}"
    phone -key deploy -every 10m "Gauss: deploy rolled back" \
      "${sha:0:7} didn't come up; live is back on ${prev:0:7}. Logs: ~/Library/Logs/gauss/backend.log"
    echo "Rolled back: live is on ${prev:0:7} again." >&2
    return 1
  fi
  echo "$(date '+%F %T') ${sha:0:7} failed and rollback to ${prev:0:7} failed" >>"$LOGS/deploy.log"
  record_deploy rollback failed "$sha" "$prev" "$prev_tree" "$prev_gates" "${sha:0:7} failed and rollback to ${prev:0:7} failed"
  fallback_on "deploy of ${sha:0:7} failed and rolling back to ${prev:0:7} failed too" \
    || phone -key deploy -every 10m "Gauss: down after a deploy" "${sha:0:7} failed, rollback failed and there is no fallback. Needs a person."
  return 1
}

# Dev / R&D: any checkout but live or fallback, in the foreground, on its own ports
# and its own data/, with its site's /api pointed at its own backend. Explicit env
# beats the checkout's .env (node --env-file never overrides), so a copied .env with
# live paths or PROXY_PORT=3001 can't reach production.
dev_run() { # dev_run <checkout-dir>
  local dir live fdir level _
  dir=$(cd "${1:?usage: $0 dev <checkout-dir>}" && pwd)
  [ -f "$dir/backend/server.ts" ] || { echo "$dir is not a Gauss checkout" >&2; return 1; }
  live=$(live_dir || true); fdir=""; ready_record && fdir=$READY_DIR
  if [ "$dir" = "${live:-}" ] || [ "$dir" = "${fdir:-}" ]; then
    echo "$dir is the $([ "$dir" = "${live:-}" ] && echo live || echo fallback) checkout; develop in another worktree." >&2; return 1
  fi
  read -r level _ < <(memory_stats)
  if [ "$level" -ge "$MEM_SHED_LEVEL" ]; then
    echo "Memory pressure is $(pressure_name "$level"): a dev server now risks the live services. Close something first." >&2; return 1
  fi
  local api="${GAUSS_DEV_API_PORT:-3101}" web="${GAUSS_DEV_WEB_PORT:-5174}"
  [ "$api" != 3001 ] && [ "$web" != 8080 ] || { echo "Ports 3001 and 8080 belong to live." >&2; return 1; }
  [ "$(code "http://127.0.0.1:$api/health")" = down ] || { echo "Port $api is in use (another dev server?)." >&2; return 1; }
  [ -d "$dir/node_modules" ] || { echo "No node_modules in $dir: run npm ci there first." >&2; return 1; }
  [ "${GAUSS_DEV_DRY:-0}" = 1 ] && { echo "dev ok: $dir site http://127.0.0.1:$web api :$api"; return 0; }
  local origin="http://127.0.0.1:$web"; mkdir -p "$dir/data/mesh" "$dir/data/commerce"
  cd "$dir"
  env PROXY_PORT="$api" GAUSS_PUBLIC_URL="$origin" BETTER_AUTH_URL="$origin" ALLOWED_ORIGINS="$origin,http://localhost:$web" \
    GAUSS_BEDROCK_DIR="$dir/data/bedrock" MESH_STORE_PATH="$dir/data/mesh/devices.json" COMMERCE_DB_PATH="$dir/data/commerce/commerce.db" \
    "$NODE" --env-file-if-exists=.env --import tsx backend/server.ts &
  local pid=$!; trap "kill $pid 2>/dev/null || true" EXIT INT TERM
  echo "Dev: site $origin, API http://127.0.0.1:$api (live stays on :8080/:3001). Ctrl-C stops both."
  GAUSS_DEV_WEB_PORT="$web" GAUSS_API_TARGET="http://127.0.0.1:$api" VITE_HELIO_PROXY_URL=same-origin \
    "$NODE" node_modules/vite/bin/vite.js --config frontend/vite.config.ts
}

awake_guard() { # run every minute by the awake agent
  boot_check || true # first, before watch_peers refreshes the heartbeat it reads
  watch_peers
  fallback_watch || true
  backup_watch || true
  local batt pct
  batt=$(pmset -g batt); pct=$(grep -Eo -m1 '[0-9]+%' <<<"$batt" | tr -d % || true)
  battery_alerts "$batt" "$pct"
  local level swap free; read -r level swap free < <(memory_stats)
  memory_alerts "$level" "$swap"
  memory_sample "$level" "$swap"
  fleet_memory_watch || true
  disk_alerts "$(disk_free_gb)" "$swap"
  rotate_logs
  balance || true
  # A queued gate run outlives a reboot or a killed runner: start one again.
  if ls "$GATES_QUEUE" 2>/dev/null | grep -c '\.req$' >/dev/null && ! gates_runner_pid >/dev/null; then gates_start >/dev/null || true; fi
  [ -f "$SUDOERS" ] || return 0 # not set up; status and check say so
  if [ -f "$AWAKE_OFF" ]; then
    awake_set 0 "turned off"
  elif [[ "$batt" == *"'AC Power'"* ]] || [ -z "$pct" ]; then
    awake_set 1 "on AC power"
  elif [ "$pct" -gt "$AWAKE_MIN_BATTERY" ]; then
    awake_set 1 "battery ${pct}%"
  elif [ "$(sleep_disabled)" = 1 ]; then
    awake_set 0 "battery ${pct}% <= ${AWAKE_MIN_BATTERY}%"
    # Already shut in a bag: sleep now rather than run the battery flat.
    lid_closed && sudo -n /usr/bin/pmset sleepnow >/dev/null || true
  fi
  return 0
}

lowpower_on() { pmset -g 2>/dev/null | awk '$1=="lowpowermode"{v=$2} END{print v+0}'; }

# balance: when memory, battery or disk run short, shed *optional* load. Every action is safe to
# repeat and is undone automatically when conditions recover. It never touches the live
# backend/frontend, other people's processes or user files:
#   memory short or battery low  -> stop the local model server (local-coder; restarts on demand)
#   battery low on battery power  -> pause nightly learning; Low Power Mode if `awake setup` allowed it
#   back on AC (or battery > warn+10%) -> resume learning; undo Low Power Mode that balance set
#   disk below DISK_MIN_GB        -> allowlisted disk-cleanup (rebuildable caches only)
cleanup_due() { [ ! -f "$CLEANUP_STAMP" ] || [ -n "$(find "$CLEANUP_STAMP" -mmin +59 2>/dev/null)" ]; }

balance() { # balance [--dry-run]
  local dry=0; [ "${1:-}" = --dry-run ] && dry=1
  if [ "$BALANCE" = 0 ]; then [ $dry = 1 ] && echo "balance is off (GAUSS_BALANCE=0)"; return 0; fi
  local batt pct on_battery=0 level swap free disk mem_short=0 batt_low=0 recovered=0
  batt=$(pmset -g batt); pct=$(grep -Eo -m1 '[0-9]+%' <<<"$batt" | tr -d % || true)
  [[ "$batt" != *"'AC Power'"* ]] && [ -n "$pct" ] && on_battery=1
  read -r level swap free < <(memory_stats); disk=$(disk_free_gb)
  { [ "$level" -ge "$MEM_SHED_LEVEL" ] || swap_high "$swap"; } && mem_short=1
  [ $on_battery = 1 ] && [ "$pct" -le "$AWAKE_WARN_BATTERY" ] && batt_low=1
  # On AC only counts when it is gaining: a weak charger losing ground flapped learning and Low Power
  # Mode on and off at 10-14% (balance.log 27-28 Oct).
  local gaining=0; [ $on_battery = 0 ] && [[ "$batt" != *"discharging"* && "$batt" != *"not charging"* ]] && gaining=1
  { [ $gaining = 1 ] || [ "${pct:-0}" -gt $((AWAKE_WARN_BATTERY + 10)) ]; } && recovered=1
  local notify=() quiet=()
  act() { if [ $dry = 1 ]; then echo "would: $*"; else "$@" >/dev/null 2>&1 || true; fi; }

  # Only local-coder's own server, by its port. Gauss's memory answer model is also an
  # mlx_lm.server (same model, :3032, kept alive by launchd); matching it by name restarted it
  # every minute on 2026-10-19.
  local coder="mlx_lm.server.*--port $LOCAL_CODER_PORT"
  if { [ $mem_short = 1 ] || [ $batt_low = 1 ]; } && pgrep -f "$coder" >/dev/null 2>&1; then
    act pkill -f "$coder"; notify+=("stopped the local model server")
  fi
  # A leak grows whatever the pressure, so this one doesn't wait for memory to run short.
  local h p mb
  for h in $LEAKY_HELPERS; do
    for p in $(pgrep -x "$h" 2>/dev/null); do
      mb=$(footprint_mb "$p")
      if [ "${mb:-0}" -ge "$LEAK_MB" ]; then
        act pkill -x "$h"; notify+=("restarted $h (${mb} MB; a macOS helper that leaks, macOS starts it again)"); break
      fi
    done
  done
  if [ $batt_low = 1 ]; then
    if [ ! -f "$LEARNING_PAUSED" ]; then act mkdir -p "$WATCH_DIR"; act touch "$LEARNING_PAUSED"; quiet+=("paused nightly learning"); fi
    if [ "$(lowpower_on)" = 0 ] && sudo -n -l /usr/bin/pmset -a lowpowermode 1 >/dev/null 2>&1; then
      act sudo -n /usr/bin/pmset -a lowpowermode 1; act touch "$LOWPOWER_BY_BALANCE"; notify+=("Low Power Mode on")
    fi
  elif [ $recovered = 1 ]; then
    if [ -f "$LEARNING_PAUSED" ]; then act rm -f "$LEARNING_PAUSED"; quiet+=("resumed nightly learning"); fi
    if [ -f "$LOWPOWER_BY_BALANCE" ]; then
      act sudo -n /usr/bin/pmset -a lowpowermode 0; act rm -f "$LOWPOWER_BY_BALANCE"; notify+=("Low Power Mode off")
    fi
  fi
  # At most hourly, and claimed only when it freed space: with nothing left to clear it ran,
  # and reported "cleared", every minute.
  if [ "$disk" -lt "$DISK_MIN_GB" ] && [ -x "$DISK_CLEANUP" ] && cleanup_due; then
    act mkdir -p "$WATCH_DIR"; act touch "$CLEANUP_STAMP"
    act "$DISK_CLEANUP" --apply --if-below "$DISK_MIN_GB"
    if [ $dry = 0 ]; then
      local after; after=$(disk_free_gb)
      # A text only when the disk was short; routine clearing between 10 and 15 GB is logged quietly.
      if [ "${after:-0}" -gt "$disk" ]; then
        if disk_short "$disk" "$swap"; then notify+=("cleared rebuildable caches (${disk} to ${after} GB free)")
        else quiet+=("cleared rebuildable caches (${disk} to ${after} GB free)"); fi
      fi
    fi
  fi

  # ${a[@]+"${a[@]}"}: empty arrays are "unbound" under set -u in macOS's bash 3.2
  local all=(${notify[@]+"${notify[@]}"} ${quiet[@]+"${quiet[@]}"}) state="battery ${pct:-?}%$([ $on_battery = 1 ] && echo ' on battery'), memory $(pressure_name "$level") (${free}% free), swap $(gb "$swap") GB, disk ${disk} GB"
  [ ${#all[@]} = 0 ] && { [ $dry = 1 ] && echo "balanced: nothing to do ($state)"; return 0; }
  local summary; summary=$(IFS=';'; echo "${all[*]}" | sed 's/;/; /g')
  if [ $dry = 1 ]; then echo "would report: $summary ($state)"; return 0; fi
  mkdir -p "$LOGS"; echo "$(date '+%F %T') balance: $summary ($state)" >>"$LOGS/balance.log"
  event balance "" "$summary ($state)"
  if [ ${#notify[@]} -gt 0 ]; then
    local extra=""; [ $mem_short = 1 ] && extra=" Biggest: $(top_memory)."
    phone -key balance -every 1h "Gauss: rebalanced" "$(IFS=';'; echo "${notify[*]}" | sed 's/;/; /g') ($state).$extra"
  fi
  return 0
}

awake_state() { # "ok|no <description>" for status and check
  if [ -f "$AWAKE_OFF" ]; then echo "no lid-closed awake turned off ('$0 awake on' to resume)"
  elif [ ! -f "$SUDOERS" ]; then echo "no lid-closed awake not set up ('$0 awake setup', once)"
  elif ! launchctl print "$UID_DOMAIN/uk.lightbound.gauss-awake" >/dev/null 2>&1; then echo "no lid-closed awake guard not installed ('$0 install <checkout-dir>')"
  elif [ "$(sleep_disabled)" = 1 ]; then echo "ok stays awake with the lid closed (sleeps on battery at ${AWAKE_MIN_BATTERY}%${BATTERY_HEALTH:+; battery health ${BATTERY_HEALTH}%})"
  else echo "no battery at or below ${AWAKE_MIN_BATTERY}%: the Mac sleeps when the lid closes; plug in"
  fi
}

awake_setup() { # one-time sudo: allow exactly the pmset commands the guard and balance use
  local tmp; tmp=$(mktemp)
  printf '%s ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset sleepnow, /usr/bin/pmset -a lowpowermode 0, /usr/bin/pmset -a lowpowermode 1\n' "$(id -un)" >"$tmp"
  echo "Installing $SUDOERS (sudo asks for your password once):"; cat "$tmp"
  if sudo /usr/sbin/visudo -cqf "$tmp" && sudo /usr/bin/install -m 0440 -o root -g wheel "$tmp" "$SUDOERS"; then
    rm -f "$tmp"; awake_guard; awake_state | cut -d' ' -f2-
  else
    rm -f "$tmp"; echo "Not installed." >&2; return 1
  fi
}

health() {
  printf 'backend  /health  -> %s\n' "$(code http://127.0.0.1:3001/health)"
  printf 'frontend /        -> %s\n' "$(code http://127.0.0.1:8080/)"
  [ "$PUBLIC_URL" != "http://127.0.0.1:8080" ] && printf 'tailnet  %s -> %s\n' "$PUBLIC_URL" "$(code "$PUBLIC_URL/")"
  return 0
}

backup_state() { # "ok|no|warn <description>" for status, check and the guard (GAU-301 L4)
  local out rc=0 kv run_h="" ship_h="" fails=0 target=no evicted=0 watch="" w hosts="" frozen=()
  [ ! -f "$STOPPED" ] || frozen=(--frozen)
  out=$(bash "$BACKUP_ALL" age --max-h "$BACKUP_MAX_H" ${frozen[@]+"${frozen[@]}"} 2>&1) || rc=$?
  for kv in $(sed -n 1p <<<"$out"); do
    case $kv in run_h=*) run_h=${kv#*=} ;; ship_h=*) ship_h=${kv#*=} ;; ship_failures=*) fails=${kv#*=} ;; ship_target=*) target=${kv#*=} ;;
      evicted=*) evicted=${kv#*=} ;; watch=*) watch=${kv#*=} ;; esac
  done
  for w in ${watch//,/ }; do hosts+="; ${w%%:*} newest off-host ${w#*:} h ago"; done
  case $rc in
    3) echo "warn off-host backups not set up yet (one-time steps: docs/INSTALL.md §8)" ;;
    0)
      if [ ${#frozen[@]} -gt 0 ]; then echo "ok live stopped here: final backup kept, last run ${run_h} h ago${hosts}"
      else echo "ok encrypted backup ${run_h} h ago, shipped off-host ${ship_h} h ago${hosts}"; fi ;;
    1)
      local why=()
      if [ ${#frozen[@]} = 0 ]; then
        [ "$run_h" != never ] && [ "$run_h" -le "$BACKUP_MAX_H" ] 2>/dev/null || why+=("last backup ${run_h} h ago")
        if [ "$target" = no ]; then why+=("no off-host target set (ship_target in backup.conf)")
        else { [ "$ship_h" != never ] && [ "$ship_h" -le "$BACKUP_MAX_H" ] 2>/dev/null; } || why+=("last off-host copy ${ship_h} h ago"); fi
      fi
      [ "${fails:-0}" -lt 2 ] 2>/dev/null || why+=("shipping failed ${fails} times in a row")
      [ "${evicted:-0}" = 0 ] || why+=("${evicted} archive(s) evicted from the off-host copy")
      for w in ${watch//,/ }; do
        { [ "${w#*:}" != never ] && [ "${w#*:}" -le "$BACKUP_MAX_H" ] 2>/dev/null; } || why+=("${w%%:*} newest off-host backup ${w#*:} h ago")
      done
      local list; list=$(printf '%s; ' "${why[@]:-check backup-all.sh age}"); list=${list%; }
      echo "no backup overdue: $list (limit ${BACKUP_MAX_H} h; log ~/Library/Logs/gauss/backup.log)" ;;
    *) echo "no backup refuses to run: $(sed -n 1p <<<"$out" | sed 's/^backup-all: FAILED: //')" ;;
  esac
}

backup_watch() { # awake guard: text when backups are overdue, failing to ship, evicted, refused, or a watched host is stale
  local b; b=$(backup_state)
  [ "${b%% *}" = no ] || return 0
  phone -key backup -every 6h "Gauss: backup needs you" "${b#no }. Then: scripts/ops/backup-all.sh nightly"
}

# backup nightly (the uk.lightbound.gauss-backup agent): backup-all.sh nightly under claude-heavy (a busy night
# never skips it: if admission gives up, it runs anyway and says so), one event, and a text at once on failure.
# While live is stopped here (GAU-282) it passes --final: one last full archive, then nothing.
backup_nightly() {
  local args=(nightly) out rc=0 reason
  [ ! -f "$STOPPED" ] || args+=(--final)
  out=$(mktemp "${TMPDIR:-/tmp}/gauss-backup-run.XXXXXX")
  if [ -x "$HEAVY" ]; then
    "$HEAVY" --wait 120 --max-level 2 --mem 0.5 --name backup --label "nightly backup" -- /bin/bash "$BACKUP_ALL" "${args[@]}" >"$out" 2>&1 || rc=$?
    if [ "$rc" = 75 ]; then
      event backup_run backup "ran without claude-heavy admission"
      rc=0; /bin/bash "$BACKUP_ALL" "${args[@]}" >"$out" 2>&1 || rc=$?
    fi
  else
    /bin/bash "$BACKUP_ALL" "${args[@]}" >"$out" 2>&1 || rc=$?
  fi
  cat "$out"
  if [ "$rc" = 0 ]; then
    event backup_run backup "$(grep -E '^backup-all: (ok|shipped|live is on|not set up)' "$out" | sed 's/^backup-all: //' | tr '\n' ' ' | sed 's/ $//')"
  else
    reason=$(grep 'FAILED:' "$out" | tail -n 1 | sed 's/^backup-all: FAILED: //'); reason=${reason:-"backup-all.sh exited $rc"}
    event backup_failed backup "$reason"
    phone -key backup-fail -every 6h "Gauss: backup failed" "$reason. Log: ~/Library/Logs/gauss/backup.log"
  fi
  rm -f "$out"
  return "$rc"
}

# item ok|no|warn <text>: one checklist line. A "no" sets the caller's $fail; a "warn" (something missing or failed
# that a deploy or rollback can't fix) only adds to its $warns, so it never looks like a ✓.
item() {
  case $1 in
    ok) printf '  \033[32m✓\033[0m %s\n' "$2" ;;
    warn) printf '  \033[33m!\033[0m %s\n' "$2"; warns=$((${warns:-0} + 1)) ;;
    *) printf '  \033[31m✗\033[0m %s\n' "$2"; fail=1 ;;
  esac
}

network_item() {
  local argo ok; argo=$("$ARGO" status 2>/dev/null || echo "argo missing")
  # WPAD_RISK and WIFI_RISK are Argo's warnings: the network works, so they don't fail the check,
  # but the line says what to look at.
  local note=""
  case "$argo" in
    "● OK MY"*|"● OK SG"*) ok=ok ;;
    "● WPAD_RISK MY"*|"● WPAD_RISK SG"*|"● WIFI_RISK MY"*|"● WIFI_RISK SG"*) ok=ok; note=" (warning: \`argo doctor\` says what to change)" ;;
    *) ok=no ;;
  esac
  [[ "$argo" == *stale* ]] && ok=no
  item $ok "network: $argo$note"
}

# The phone's own battery, from its last mesh report (the iOS Shortcut / Android post in tools/argo/README.md).
# Prints the percentage, charging or not, and the report's age: never the device name or anything else from
# the store. A phone at or under PHONE_WARN_BATTERY% and not charging fails the check: when it is the hotspot,
# the uplink dies with it. No report, or one older than PHONE_STALE_MIN, says nothing about now: it is shown
# as a note and does not fail the check.
PHONE_WARN_BATTERY="${GAUSS_PHONE_WARN_BATTERY:-20}"
PHONE_STALE_MIN="${GAUSS_PHONE_STALE_MIN:-60}"
phone_battery_item() {
  local store=${GAUSS_MESH_STORE:-} line
  if [ -z "$store" ]; then
    store=$(plutil -extract EnvironmentVariables.MESH_STORE_PATH raw -o - "$AGENTS/uk.lightbound.gauss-backend.plist" 2>/dev/null || true)
  fi
  line=$(python3 -Ic '
import json, sys
from datetime import datetime, timezone
warn, stale = float(sys.argv[2]), float(sys.argv[3])
best = None
try:
    for d in json.load(open(sys.argv[1])):
        l = d.get("last") or {}
        b = l.get("battery") or {}
        if l.get("platform") not in ("ios", "android") or not isinstance(b.get("level"), (int, float)) or isinstance(b.get("level"), bool):
            continue
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(l["receivedAt"].replace("Z", "+00:00"))).total_seconds() / 60
        if best is None or age < best[0]:
            best = (age, b["level"], bool(b.get("charging")))
except Exception:
    best = None
if best is None:
    print("note phone battery: no phone has reported (mesh Shortcut: tools/argo/README.md)")
else:
    age, level, charging = best
    ago = "%.0f min ago" % age if age < 120 else "%.0f h ago" % (age / 60)
    if age > stale:
        print("note phone battery: %.0f%% as of %s, too old to judge (run the mesh Shortcut on the phone)" % (level, ago))
    elif level <= warn and not charging:
        print("no phone battery %.0f%%, not charging (reported %s): plug it in; if it is the hotspot, the uplink goes with it" % (level, ago))
    else:
        print("ok phone battery %.0f%%, %s (reported %s)" % (level, "charging" if charging else "not charging", ago))
' "${store:-/nonexistent}" "$PHONE_WARN_BATTERY" "$PHONE_STALE_MIN" 2>/dev/null || echo "note phone battery: no phone has reported (mesh Shortcut: tools/argo/README.md)")
  if [ "${line%% *}" = note ]; then printf '  – %s\n' "${line#* }"; else item "${line%% *}" "${line#* }"; fi
}

resilience() { # can background work survive the lid closed, the battery, memory and the network?
  local fail=0 ok batt pct level swap free
  batt=$(pmset -g batt); pct=$(grep -Eo -m1 '[0-9]+%' <<<"$batt" | tr -d % || true)
  if [[ "$batt" == *"'AC Power'"* ]]; then
    local note=""
    if [ "${pct:-100}" -gt "$AWAKE_WARN_BATTERY" ]; then ok=ok
    elif [[ "$batt" == *discharging* || "$batt" == *"not charging"* ]]; then ok=no note=", not gaining: use a 30W+ charger"
    else ok=no note=", charging but too low to unplug yet"
    fi
    item $ok "battery ${pct:-?}% on AC$note"
  else
    [ "${pct:-0}" -gt "$AWAKE_WARN_BATTERY" ] && ok=ok || ok=no
    item $ok "battery ${pct:-?}% on battery (sleeps at ${AWAKE_MIN_BATTERY}%)"
  fi
  local awake; awake=$(awake_state); item "${awake%% *}" "lid closed: ${awake#* }"
  read -r level swap free < <(memory_stats)
  [ "$level" -lt "$MEM_ALERT_LEVEL" ] && ! swap_high "$swap" && ok=ok || ok=no
  item $ok "memory pressure $(pressure_name "$level"), swap $(gb "$swap") GB$([ $ok = no ] && echo "; biggest: $(top_memory)")"
  local disk; disk=$(disk_free_gb)
  disk_short "${disk:-0}" "$swap" && ok=no || ok=ok
  item $ok "disk ${disk:-?} GB free$([ $ok = no ] && echo " (need ${DISK_ALERT_GB}+, or ${DISK_MIN_GB}+ while swap is over ${SWAP_MAX_GB} GB)")"
  network_item
  local heal="$HOME/.local/share/mesh-heal/state"
  [ -n "$(find "$heal" -mmin -5 2>/dev/null)" ] && ok=ok || ok=no
  item $ok "tailnet self-heal (mesh-heal) $([ $ok = ok ] && echo "checked in the last 5 min" || echo "not running: launchctl kickstart $UID_DOMAIN/uk.lightbound.mesh-heal")"
  local usage; usage=$("$ARGO" notify 2>&1 || true) # no args: a new argo prints notify's own usage
  if [[ "$usage" != *"argo notify ["* ]]; then
    item no "phone alerts: argo is too old for 'argo notify' (rebuild: cd tools/argo && go build -trimpath -o ~/.local/bin/argo .)"
  elif ! python3 -Ic 'import json,os,sys; sys.exit(not json.load(open(os.path.expanduser("~/.config/argo/config.json"))).get("phone_to"))' 2>/dev/null; then
    item no "phone alerts: no phone set (argo phone <+60... or Apple ID email>)"
  else
    item ok "phone alerts: iMessage via argo notify"
  fi
  phone_battery_item
  grep -q claude-phone-hook "$HOME/.claude/settings.json" 2>/dev/null && ok=ok || ok=no
  item $ok "Claude Code prompts forwarded to the phone$([ $ok = no ] && echo " (Notification hook missing)")"
  [ $fail = 0 ] && echo "Resilient: safe to close the lid and go." || echo "Not resilient yet: fix the ✗ items above."
  return $fail
}

# space-weather data: our latest point's quality tier. When it is ageing/stale, say whether the cause is
# upstream (NOAA's ACTIVE RTSW spacecraft has no plasma while a standby one is current: 17 Nov 2026,
# SOLAR1 null from 10:07Z) or our own ingest (NOAA has newer active-spacecraft plasma than our point).
# Read-only: the backend's own response plus NOAA's public file; never changes what the backend serves.
RTSW_URL="${GAUSS_RTSW_URL:-https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json}"
space_weather_item() {
  local latest fresh upstream=""
  latest=$(curl -s -m 5 http://127.0.0.1:3001/api/feed/space-weather/latest || true)
  if [ "$(printf '%s' "$latest" | python3 -Ic 'import json,sys; print((json.load(sys.stdin).get("quality") or {}).get("tier", 3))' 2>/dev/null || echo 3)" != 0 ]; then
    upstream=$(curl -s -m 10 --compressed "$RTSW_URL" 2>/dev/null || true)
  fi
  fresh=$(printf '%s\n%s' "$latest" "$upstream" | python3 -Ic '
import json, sys
from datetime import datetime, timezone
def ts(t):
    d = datetime.fromisoformat(str(t).replace("Z", "+00:00"))
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
try:
    first, _, rest = sys.stdin.read().partition("\n")
    point = json.loads(first)
    q = point.get("quality") or {}
    tier = q.get("tier", 3)
    label = {0: "live", 1: "ageing (last measurement 10-15 min old)"}.get(tier, "stale (no measurement in 15 min; just restarted?)")
    if tier == 0:
        print("ok space-weather data: " + label); sys.exit()
    try:
        rows = json.loads(rest)
        active = sorted((r for r in rows if r.get("active") and r.get("time_tag")), key=lambda r: ts(r["time_tag"]))
        plasma = [r for r in active if r.get("proton_speed") is not None]
        std = [r for r in rows if not r.get("active") and r.get("proton_speed") is not None and r.get("time_tag")]
        newest = max(ts(r["time_tag"]) for r in rows)
        ours = ts(point["observedAt"])
        behind = bool(plasma) and (ts(plasma[-1]["time_tag"]) - ours).total_seconds() > 600
        gap = active and active[-1].get("proton_speed") is None and std and (datetime.now(timezone.utc) - max(ts(r["time_tag"]) for r in std)).total_seconds() <= 900
        if gap and not behind:
            name = active[-1].get("source", "?")
            since = ts(plasma[-1]["time_tag"]).strftime("%H:%MZ") if plasma else "the start of the file"
            print("ok space-weather data: upstream gap (NOAA active spacecraft %s has no plasma since %s; standby current)" % (name, since)); sys.exit()
        if behind:
            label += "; our ingest is behind NOAA (active data newer than ours)"
    except Exception:
        pass
    print("no space-weather data: " + label)
except Exception:
    print("no space-weather data unavailable")
' 2>/dev/null || echo "no space-weather data unavailable")
  item "${fresh%% *}" "${fresh#* }"
}

data_flow_item() { # GAU-301: /health data; an upstream gap is a ✓ notice, only our own stall is ✗
  local verdict cause
  read -r verdict cause < <(health_data) || true
  case "${cause:-}" in
    ours) item no "data flow: our ingest stalled (pipeline $verdict; the backend resets it, at most 3 an hour)" ;;
    upstream) item ok "data flow: upstream gap (pipeline $verdict; notice only, no restart)" ;;
    none) item ok "data flow: $verdict" ;;
    *) item no "data flow: /health has no data section" ;;
  esac
}

check() { # pre-demo checklist
  local fail=0 warns=0 ok
  network_item
  [ "$(code http://127.0.0.1:3001/health)" = 200 ] && ok=ok || ok=no; item $ok "backend up (:3001)"
  [ "$(code http://127.0.0.1:8080/)" = 200 ] && ok=ok || ok=no; item $ok "website up (:8080)"
  # The path a browser on this Mac takes: page origin -> preview proxy -> backend.
  [ "$(code http://127.0.0.1:8080/api/system/connectivity)" = 200 ] && ok=ok || ok=no
  item $ok "website reaches the API through its own origin (:8080/api)"
  # A build that hardcodes another API origin breaks on this Mac (no tailnet loopback).
  if tailnet_api_in "$(launchctl print "$UID_DOMAIN/uk.lightbound.gauss-frontend" 2>/dev/null | awk -F'= ' '/working directory =/ && !d {print $2; d=1}')/frontend/dist/assets" 2>/dev/null; then
    item no "frontend build is same-origin (it hardcodes an API host: reinstall)"
  else
    item ok "frontend build is same-origin"
  fi
  if [ "$PUBLIC_URL" != "http://127.0.0.1:8080" ]; then
    # This Mac can't open its own tailnet share (macOS Tailscale doesn't loop it
    # back), so verify the parts it can: sharing configured, and the website and
    # API accept the tailnet hostname. Open the URL on a phone to confirm the last hop.
    local host="${PUBLIC_URL#http://}"
    if tailscale serve status 2>/dev/null | grep -c "/api proxy http://127.0.0.1:3001/api" >/dev/null \
      && [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H "Host: $host" http://127.0.0.1:8080/)" = 200 ] \
      && [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H "Host: $host" http://127.0.0.1:3001/api/system/connectivity)" = 200 ]; then
      ok=ok
    else
      ok=no
    fi
    item $ok "shared on your tailnet: $PUBLIC_URL (open it on your phone to confirm)"
  fi
  space_weather_item
  data_flow_item
  # || true: with the backend not loaded, launchctl fails and pipefail + set -e would end the checklist here.
  local dir; dir=$(launchctl print "$UID_DOMAIN/uk.lightbound.gauss-backend" 2>/dev/null | awk -F'= ' '/working directory =/ && !d {print $2; d=1}' || true)
  local report; report=$(python3 -Ic '
import json, sys
from datetime import datetime, timezone
try:
    ds = json.load(open(sys.argv[1]))
    ages = [(datetime.now(timezone.utc) - datetime.fromisoformat(d["last"]["receivedAt"].replace("Z", "+00:00"))).total_seconds() / 60 for d in ds if d.get("last")]
    m = min(ages)
    print(("ok" if m <= 15 else "no") + " Argo reporting to Gauss (last %.0f min ago)" % m)
except Exception:
    print("no Argo has not reported to Gauss")
' "$dir/data/mesh/devices.json" 2>/dev/null || echo "no Argo has not reported to Gauss")
  item "${report%% *}" "${report#* }"
  local dl; while IFS= read -r dl; do [ -n "$dl" ] && item "${dl%% *}" "${dl#* }"; done < <(devices_lines)
  local learned; learned=$(learning_line "$dir")
  item "${learned%% *}" "${learned#* }"
  # Memory service (gauss-brain, LaunchAgents from its scripts/memory-services.sh).
  # The backend reads GAUSS_MEMORY_URL from its checkout's .env (e.g. :3022 for the operator instance);
  # probe the same address. Only that one key is read from .env, never the rest of the file.
  local memory_url="${GAUSS_MEMORY_URL:-}"
  [ -z "$memory_url" ] && [ -f "$dir/.env" ] && memory_url=$(sed -n 's/^GAUSS_MEMORY_URL=//p' "$dir/.env" | tail -1)
  memory_url="${memory_url:-http://127.0.0.1:3002}"
  local memory; memory=$({ curl -s -m 5 "$memory_url/api/memory/status" || true; } | python3 -Ic '
import json, sys
try:
    s = json.load(sys.stdin)
    print(("ok" if s.get("ok") and s.get("documents", 0) > 0 else "no") + " memory service (%s): %s documents, %s passages" % (sys.argv[1], s.get("documents", 0), s.get("chunks", 0)))
except Exception:
    print("no memory service not running at %s (gauss-brain: scripts/memory-services.sh install)" % sys.argv[1])
' "$memory_url")
  item "${memory%% *}" "${memory#* }"
  # The chatbot answer model was retired on 2026-10-22 (gauss-brain GAU-184; memory search returns
  # sources). It is opt-in for experiments, so it is reported but never fails the check.
  if [ "$(code "${GAUSS_BRAIN_URL:-http://127.0.0.1:3032}/v1/models")" = 200 ]; then
    item ok "answer model up (${GAUSS_BRAIN_URL:-http://127.0.0.1:3032}; opt-in)"
  else
    item ok "answer model off (retired 2026-10-22, GAU-184; opt-in with GAUSS_BRAIN_MODEL_SERVICE=1)"
  fi
  local fb; fb=$(fallback_state); item "${fb%% *}" "${fb#* }"
  local dep; dep=$(deploy_state); item "${dep%% *}" "${dep#* }"
  local bk; bk=$(backup_state); item "${bk%% *}" "${bk#* }"
  local note=""; [ "$warns" = 0 ] || note=" $warns warning(s): see the ! items above."
  [ $fail = 0 ] && echo "Ready to demo.$note" || echo "Not ready: fix the ✗ items above.$note"
  return $fail
}

case "${1:-}" in
  install)
    [ ! -f "$STOPPED" ] || { echo "The services were stopped on purpose ($(cat "$STOPPED")): '$0 start' first." >&2; exit 1; }
    dir="$(cd "${2:?usage: $0 install <checkout-dir>}" && pwd)"
    install_agents "$dir"
    sleep 8
    health
    [ -f "$SUDOERS" ] || echo "To keep Gauss running with the lid closed, run once: $0 awake setup"
    ;;
  check)
    check
    ;;
  resilience)
    resilience
    ;;
  balance)
    balance "${2:-}"
    ;;
  awake)
    case "${2:-}" in
      setup) awake_setup ;;
      guard) awake_guard ;;
      on) rm -f "$AWAKE_OFF"; awake_guard; awake_state | cut -d' ' -f2- ;;
      off) mkdir -p "$(dirname "$AWAKE_OFF")"; touch "$AWAKE_OFF"; awake_set 0 "turned off" || true; awake_state | cut -d' ' -f2- ;;
      *) awake_state | cut -d' ' -f2- ;;
    esac
    ;;
  tailnet)
    case "${2:-}" in
      on)
        # Tailnet only (never Funnel). The site and its API share one origin.
        tailscale serve --bg --http 80 --set-path / http://127.0.0.1:8080
        tailscale serve --bg --http 80 --set-path /api http://127.0.0.1:3001/api
        tailscale serve --bg --http 80 --set-path /ws http://127.0.0.1:3001/ws
        tailscale serve status
        ;;
      off) tailscale serve reset && echo "Gauss is no longer shared on the tailnet." ;;
      *) tailscale serve status ;;
    esac
    ;;
  status)
    for l in "${LABELS[@]}"; do
      printf '%-30s %s\n' "$l" "$(launchctl print "$UID_DOMAIN/$l" 2>/dev/null | awk -F'= ' '/^\tstate =/{s=$2} /last exit code/{e=$2} END{print (s?s:"not loaded") (e?", last exit "e:"")}')"
    done
    health
    printf 'awake    %s\n' "$(awake_state | cut -d' ' -f2-)"
    printf 'fallback %s\n' "$(fallback_state | cut -d' ' -f2-)"
    printf 'deploy   %s\n' "$(deploy_state | cut -d' ' -f2-)"
    printf 'backup   %s\n' "$(backup_state | cut -d' ' -f2-)"
    [ ! -f "$STOPPED" ] || printf 'stopped  on purpose since %s (%s start)\n' "$(cat "$STOPPED")" "$0"
    ;;
  stop)
    services_stop
    ;;
  start)
    services_start
    ;;
  restart)
    # Live runs prebuilt JS (#194): after a checkout, restarting alone would run the old .js. Rebuild first.
    if live=$(live_dir) && [ -n "$live" ] && plutil -extract ProgramArguments json -o - "$AGENTS/uk.lightbound.gauss-backend.plist" 2>/dev/null | grep -c 'backend/server.js' >/dev/null; then
      prebuild_backend "$live"
      [ "${BACKEND_ARGS[0]}" = backend/server.js ] || echo "Warning: could not rebuild $live; the backend restarts on its previous build. Run deploy to fix." >&2
    fi
    for l in "${SERVICES[@]}"; do launchctl kickstart -k "$UID_DOMAIN/$l"; done
    sleep 8
    health
    ;;
  dev)
    dev_run "${2:-}"
    ;;
  prebuild) # prebuild <checkout-dir>: what deploy does before writing the backend agent
    prebuild_backend "${2:?usage: $0 prebuild <checkout-dir>}"; echo "backend runs: node ${BACKEND_ARGS[*]}"
    ;;
  deploy)
    shift; args=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --emergency) DEPLOY_EMERGENCY=${2:-}; [ -n "$DEPLOY_EMERGENCY" ] || { echo "--emergency needs a reason" >&2; exit 2; }; shift ;;
        --no-fallback) DEPLOY_NO_FALLBACK=1 ;;
        -*) echo "deploy: unknown option $1 (usage: deploy <sha> [fallback dir] [--emergency <reason>] [--no-fallback])" >&2; exit 2 ;;
        *) args+=("$1") ;;
      esac
      shift
    done
    deploy "${args[0]:-}" "${args[1]:-}"
    ;;
  gates)
    case "${2:-}" in
      record) if [ "${3:-}" = --from-box ]; then gates_enqueue "${4:?usage: $0 gates record --from-box <commit on origin/main>}" --from-box; else gates_record "${3:-}"; fi ;;
      enqueue) gates_enqueue "${@:3}" ;;
      run) gates_run "${3:-}" ;;
      run-one) gates_run_one "${3:?}" "${4:-}" "${5:-}" "${6:-}" ;;
      result) if [ "${3:-}" = status ]; then gates_status; else gates_show_result "${3:-}"; fi ;;
      passed) gates_passed "${3:-}" ;;
      may-merge) [[ "${3:-}" =~ ^[0-9]+$ ]] || { echo "usage: $0 gates may-merge <pr>" >&2; exit 2; } # for merge hooks: exit 0 = approved, no review hold
        train_may_merge "$3" && echo "PR #$3 may merge: live approval, no review says hold" ;;
      why) gates_why "${3:-}" ;;
      restart) gates_restart ;;
      pin) gates_pin "${3:-status}" ;;
      box) gates_box ;;
      queue) gates_queue ;;
      priority) gates_priority "${3:-}" "${4:-front}" ;;
      waiting) gates_waiting ;;
      evidence) gates_resolve "${3:?usage: gates evidence <commit|checkout>}" && gate_record "$G_TREE" ;;
      *) for f in "$GATES_DIR"/*.json; do [ -f "$f" ] && gates_summary "$f"; done; true ;;
    esac
    ;;
  events)
    events_show "${2:-}" "${3:-}" "${4:-}"
    ;;
  backup)
    case "${2:-}" in
      nightly) backup_nightly ;;
      *) backup_state | cut -d' ' -f2- ;;
    esac
    ;;
  fallback)
    case "${2:-}" in
      prepare) fallback_prepare "${3:-}" "${4:-}" ;;
      on) fallback_on "switched by hand" ;;
      off) fallback_off ;;
      *) fallback_state | cut -d' ' -f2- ;;
    esac
    ;;
  uninstall)
    for l in "${FALLBACK_LABELS[@]}"; do launchctl bootout "$UID_DOMAIN/$l" 2>/dev/null || true; done
    for l in "${LABELS[@]}"; do
      launchctl bootout "$UID_DOMAIN/$l" 2>/dev/null || true
      rm -f "$AGENTS/$l.plist"
    done
    [ -f "$SUDOERS" ] && { awake_set 0 "uninstalled" || true; echo "To drop the sleep rule too: sudo rm $SUDOERS"; }
    echo "Gauss services removed. Logs kept in $LOGS."
    ;;
  *)
    sed -n '2,34p' "$0"
    exit 2
    ;;
esac
