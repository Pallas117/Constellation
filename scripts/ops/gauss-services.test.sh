#!/bin/bash
# Tests for the awake guard's phone alerts (battery, memory) and the
# `resilience` checklist. System tools are stubbed on PATH and HOME is a temp
# dir, so nothing touches real power settings or sends a real alert.
#   bash scripts/ops/gauss-services.test.sh      (npm run test:ops)
#   GAUSS_OPS_JUNIT=<file> also writes a JUnit report, one test case per expect, named
#   exactly as the expect: `npm run verify` matches REQ-OPS and FMEA evidence by name.
set -uo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/gauss-services.sh"
JUNIT="${GAUSS_OPS_JUNIT:-}"; [ -z "$JUNIT" ] || . "$(dirname "$SCRIPT")/junit.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/home/.config/argo" "$T/home/.claude" "$T/home/.local/share/mesh-heal"
pass=0; failed=0

stub() { printf '#!/bin/bash\n%s\n' "$2" >"$T/bin/$1"; chmod +x "$T/bin/$1"; }
stub pmset 'if [ "$1 $2" = "-g log" ]; then echo "2026-10-21 00:05:01 +0800 Shutdown Cause  	Shutdown Cause: ${CAUSE:--128}";
elif [ "$1 $2" = "-g ac" ]; then [ -z "${ACW:-}" ] || printf " Wattage = %sW\n" "$ACW";
elif [ "$1 $2" = "-g batt" ]; then printf "Now drawing from '"'"'%s'"'"'\n -InternalBattery-0 (id=1)\t%s\n" "$SRC" "$BATT"; else printf " SleepDisabled\t\t%s\n" "${SD:-0}"; fi'
stub memory_pressure 'echo "System-wide memory free percentage: ${FREE:-50}%"'
stub sysctl 'case "$*" in
  *pressure_level*) echo "${LEVEL:-1}" ;;
  *memorystatus_level*) echo "${AVAIL:-50}" ;;
  *boottime*) echo "{ sec = ${BOOT:-1000}, usec = 5 } Thu Oct 22 01:01:27 2026" ;;
  *waketime*) echo "{ sec = ${WAKE:-1000}, usec = 5 } Thu Oct 22 01:01:27 2026" ;;
  *) echo "total = 6144.00M  used = ${SWAPUSED:-1000}.00M  free = 0.00M  (encrypted)" ;;
esac'
stub ps 'case "$*" in *comm=*) echo "/opt/homebrew/bin/node" ;; *) echo "2097152 node" ;; esac'
stub top 'printf "Processes: 600 total\nPID    MEM\n${TOPPID:-1177}  ${TOPMEM:-2048M}\n"'
stub ioreg 'echo "\"AppleClamshellState\" = No"; [ -z "${FCC:-}" ] || echo "  \"BatteryData\" = {\"FullChargeCapacity\"=$FCC,\"NominalChargeCapacity\"=2424,\"DesignCapacity\"=4382}"'
# bootout/bootstrap flip a label in $KICKS.state (over $LOADED) and are logged in $KICKS; disable makes a
# later bootstrap fail with error 5 until enable, as launchctl does
stub launchctl 'S="$KICKS.state"; case "$1" in
  print) l=${2##*/}; grep -qx "in $l" "$S" 2>/dev/null && exit 0; grep -qx "out $l" "$S" 2>/dev/null && exit 1
         for x in $LOADED; do [ "$2" = "gui/$(id -u)/$x" ] && exit 0; done; exit 1 ;;
  kickstart) echo "${3##*/}" >>"$KICKS"; exit 0 ;;
  bootout) l=${2##*/}; { grep -vx "in $l" "$S" 2>/dev/null; echo "out $l"; } >"$S.t"; mv "$S.t" "$S"; echo "bootout $l" >>"$KICKS"; exit 0 ;;
  bootstrap) l=$(basename "$3" .plist); grep -qx "dis $l" "$S" 2>/dev/null && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }
             { grep -vx "out $l" "$S" 2>/dev/null; echo "in $l"; } >"$S.t"; mv "$S.t" "$S"; echo "bootstrap $l" >>"$KICKS"; exit 0 ;;
  disable) l=${2##*/}; { grep -vx "dis $l" "$S" 2>/dev/null; echo "dis $l"; } >"$S.t"; mv "$S.t" "$S"; echo "disable $l" >>"$KICKS"; exit 0 ;;
  enable) l=${2##*/}; { grep -vx "dis $l" "$S" 2>/dev/null || true; } >"$S.t"; mv "$S.t" "$S"; echo "enable $l" >>"$KICKS"; exit 0 ;;
esac; exit 1'
stub df 'printf "Filesystem 1G-blocks Used Available\n/dev/disk3s1s1 228 13 %s\n" "${DISKGB:-50}"'
stub curl 'case "$*" in
  *space-weather/latest*) [ -z "${SWLATEST:-}" ] || printf "%s" "$SWLATEST" ;;
  *rtsw_wind_1m*) [ -z "${RTSW:-}" ] || { echo "curl $*" >>"$ACTIONS"; printf "%s" "$RTSW"; } ;;
  *3001/health*) if [ -n "${HEALTHJSON:-}" ] && [[ "$*" != *http_code* ]]; then printf "%s" "$HEALTHJSON"; else printf "%s" "$(cat "$HEALTH_FILE" 2>/dev/null || echo "${HEALTH:-200}")"; fi ;;
  *) printf "%s" "$(cat "$HEALTH_FILE" 2>/dev/null || echo "${HEALTH:-200}")" ;; esac' # code() reads only the HTTP status
stub sudo 'exit 1'
stub argo 'case "$1" in
  notify) [ $# -gt 1 ] || { [ -n "${OLD_ARGO:-}" ] && echo "usage: argo [status|doctor]" >&2 || echo "usage: argo notify [-key K -every 30m] TITLE MESSAGE" >&2; exit 1; }
          shift; echo "$*" >>"$LOG" ;;
  status) echo "${ARGOSTATUS:-● OK MY ts:on}" ;;
  version) echo "argo 0.1.0 ${ARGOVER:-dev}" ;;
esac'

# balance stubs: the local model server is "running" when MLX=1; a helper named $LEAKY runs as
# pid 4242 with footprint $LEAKFP; actions land in $ACTIONS
stub pgrep 'if [ "$1" = -x ]; then [ -n "${LEAKY:-}" ] && [ "$2" = "$LEAKY" ] && echo 4242; exit; fi
[ "${MLX:-0}" = 1 ] && [[ "$*" == *mlx_lm.server* && "$*" == *"--port ${MLXPORT:-8089}"* ]]'
stub footprint '[ "$*" = "-p 4242" ] && printf "Gauss\n    phys_footprint: %s\n    phys_footprint_peak: 9 GB\n" "${LEAKFP:-12 MB}"'
stub pkill 'echo "pkill $*" >>"$ACTIONS"'
# Linux gatebox (GAU-270): Debian/Kali's /usr/bin/plutil is GNUstep's, not Apple's. Off macOS, an
# Apple-compatible subset (plistlib) stands in, both for the script (PATH) and for this file's own calls.
if [ "$(uname -s)" != Darwin ]; then
  printf '#!/bin/bash\nexec python3 %q "$@"\n' "$(dirname "$SCRIPT")/plutil-compat.py" >"$T/bin/plutil"; chmod +x "$T/bin/plutil"
  plutil() { "$T/bin/plutil" "$@"; }
fi
# Portable "N seconds ago" in a date(1) format: BSD date -v / -r and GNU date -d differ.
ago() { local e=$(( $(date +%s) - $1 )); shift; if date --version >/dev/null 2>&1; then date -d "@$e" "$@"; else date -r "$e" "$@"; fi; } # ago <secs> [-u] +FMT
mkdir -p "$T/home/.local/bin"
printf '#!/bin/bash\necho "local-coder $*" >>"$ACTIONS"\n' >"$T/home/.local/bin/local-coder"
printf '#!/bin/bash\necho "disk-cleanup $*" >>"$ACTIONS"\n' >"$T/home/.local/bin/disk-cleanup"
printf '#!/bin/bash\necho sample >>"$HOME/mem-samples"\n' >"$T/home/.local/bin/mem-guard"
chmod +x "$T/home/.local/bin/local-coder" "$T/home/.local/bin/disk-cleanup" "$T/home/.local/bin/mem-guard"
mkdir -p "$T/diag"

run() { # run <args...>: gauss-services.sh with the stubs; alerts land in $LOG
  : >"$T/log"; : >"$T/kicks"; : >"$T/actions"
  env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="${TRTMP:-/tmp}" ARGO="$T/bin/argo" LOG="$T/log" KICKS="$T/kicks" GAUSS_PUBLIC_URL=http://127.0.0.1:8080 \
    GAUSS_SUDOERS="$T/sudoers" MLX="${MLX:-0}" MLXPORT="${MLXPORT:-8089}" ACTIONS="$T/actions" GAUSS_BALANCE="${GAUSS_BALANCE:-1}" \
    LOADED="${LOADED:-}" HEALTH="${HEALTH:-200}" HEALTH_FILE="${HEALTH_FILE:-}" GAUSS_DEPLOY_WAIT=0 DISKGB="${DISKGB:-50}" \
    GATEORDER="${GATEORDER:-}" GAUSS_PW_CHROMIUM="${GAUSS_PW_CHROMIUM:-}" GATEFAIL="${GATEFAIL:-}" MOVEMAIN="${MOVEMAIN:-}" GAUSS_BY=test-user BOOT="${BOOT:-1000}" GAUSS_DIAG_DIRS="$T/diag" GAUSS_EVENTS_MAX_KB="${GAUSS_EVENTS_MAX_KB:-5120}" \
    WAKE="${WAKE:-1000}" GAUSS_GATEBOX_TRUST="${GAUSS_GATEBOX_TRUST:-}" GAUSS_DEV_DRY="${GAUSS_DEV_DRY:-0}" GAUSS_GATES_START=0 GATEHANG="${GATEHANG:-}" GAUSS_GATES_STEP_S="${GAUSS_GATES_STEP_S:-}" GAUSS_GATES_RETRY_S=0 GAUSS_GATES_DEFER_MAX="${GAUSS_GATES_DEFER_MAX:-3}" HEAVYGIVEUP="${HEAVYGIVEUP:-}" NPMNET="${NPMNET:-}" GAUSS_GATEBOX="${GAUSS_GATEBOX:-}" GBPING="${GBPING:-}" GBSTATUS="${GBSTATUS:-}" GBID="${GBID:-}" GBSEQ="${GBSEQ:-}" GAUSS_GATEBOX_RETRY_S="${GAUSS_GATEBOX_RETRY_S:-0}" GAUSS_GATEBOX_JOB_S="${GAUSS_GATEBOX_JOB_S:-}" GAUSS_TAILSCALE="${GAUSS_TAILSCALE:-$T/bin/tailscale}" TSVIA="${TSVIA:-}" GAUSS_GATEBOX_PROBE="${GAUSS_GATEBOX_PROBE:-true}" GAUSS_GATEBOX_WAIT_S="${GAUSS_GATEBOX_WAIT_S:-0}" GAUSS_GATEBOX_POLL_S="${GAUSS_GATEBOX_POLL_S:-1}" GAUSS_MESH_STORE="${GAUSS_MESH_STORE:-}" GAUSS_GATEBOX_TIMEOUT_S="${GAUSS_GATEBOX_TIMEOUT_S:-}" GAUSS_FLEET_MEMORY="${GAUSS_FLEET_MEMORY:-}" GAUSS_GATEBOX_KEY="$T/gatebox-key" GBRC="${GBRC:-}" GBOPS="${GBOPS:-}" GBFULL="${GBFULL:-}" GBTREE="${GBTREE:-}" GAUSS_OPS_MAC_FALLBACK="${GAUSS_OPS_MAC_FALLBACK:-}" GAUSS_GATEBOX_OPS="${GAUSS_GATEBOX_OPS:-}" GAUSS_GATES_EXPIRE_H="${GAUSS_GATES_EXPIRE_H:-72}" GAUSS_GATES_HOOK_S="${GAUSS_GATES_HOOK_S:-300}" GAUSS_DEV_API_PORT="${GAUSS_DEV_API_PORT:-3101}" GAUSS_GATES_PIN_FLOOR="${PINFLOOR:-}" GAUSS_BACKUP_CONF="${GAUSS_BACKUP_CONF:-$T/no-backup.conf}" GAUSS_BACKUP_DIR="$T/backups" GAUSS_BACKUP_ALL="${GAUSS_BACKUP_ALL:-}" GAUSS_APPROVALS="${GAUSS_APPROVALS:-$T/approvals.tsv}" GAUSS_REVIEWS_DIR="${GAUSS_REVIEWS_DIR:-$T/reviews}" \
    SRC="${SRC:-AC Power}" BATT="${BATT:-80%; charging; present: true}" SD="${SD:-0}" FCC="${FCC:-}" ACW="${ACW:-}" \
    LEAKY="${LEAKY:-}" LEAKFP="${LEAKFP:-12 MB}" AVAIL="${AVAIL:-50}" GAUSS_SWAP_LAST="${SWAPLAST:-/dev/null}" \
    GATEENV="${GATEENV:-}" GATES_PYTHON="${GATES_PYTHON:-}" ${GATELEAK:+ALLOWED_ORIGINS=https://live.example MESH_STORE_PATH=/live/data/mesh/devices.json COMMERCE_DB_PATH=/live/data/commerce/commerce.db GAUSS_BEDROCK_DIR=/live/data/bedrock NODE_ENV=production} \
    GAUSS_PROVENANCE="${GAUSS_PROVENANCE-warn}" GAUSS_PROVENANCE_CHECKER="${GAUSS_PROVENANCE_CHECKER:-}" GAUSS_PROVENANCE_NODE="${GAUSS_PROVENANCE_NODE:-}" \
    HEALTHJSON="${HEALTHJSON:-}" SWLATEST="${SWLATEST:-}" RTSW="${RTSW:-}" ARGOSTATUS="${ARGOSTATUS:-}" LEVEL="${LEVEL:-1}" FREE="${FREE:-50}" SWAPUSED="${SWAPUSED:-1000}" OLD_ARGO="${OLD_ARGO:-}" ARGOVER="${ARGOVER:-}" bash "$SCRIPT" "$@"
}
expect() { # expect <name> <condition-exit-code>
  if [ "$2" = 0 ]; then pass=$((pass + 1)); else failed=$((failed + 1)); echo "FAIL: $1"; sed 's/^/    alerts: /' "$T/log"; fi
  [ -z "$JUNIT" ] || junit_case "$1" "$2" "$(sed 's/^/alerts: /' "$T/log")"
}

# Deploy/check guard against a hardcoded tailnet API origin (2026-10-31: the bare 'ts.net' grep
# matched the Mesh page's ".ts.net" suffix check and rolled back every deploy of main).
eval "$(sed -n '/^tailnet_api_in()/p' "$SCRIPT")"
mkdir -p "$T/dist-suffix" "$T/dist-url" "$T/dist-plain"
printf 'function t(h){return h.endsWith(".ts.net")}' >"$T/dist-suffix/index.js"
printf 'const API="http://judith.tail4f9ebe.ts.net/api"' >"$T/dist-url/index.js"
printf 'const API=""' >"$T/dist-plain/index.js"
! tailnet_api_in "$T/dist-suffix"; expect "deploy guard: a build that only names the .ts.net suffix is same-origin" $?
tailnet_api_in "$T/dist-url"; expect "deploy guard: a build that hardcodes a tailnet API URL is caught" $?
! tailnet_api_in "$T/dist-plain"; expect "deploy guard: a plain same-origin build passes" $?
alerts() { cut -d' ' -f2 "$T/log" | tr '\n' ' ' | sed 's/ $//'; } # the -key of each alert sent
plain() { sed $'s/\033\\[[0-9;]*m//g'; }                          # drop the ✓/✗ colours

# Battery
SRC="AC Power" BATT="6%; AC attached; not charging present: true" SD=1 run awake guard
[ "$(alerts)" = "awake-unguarded charger-weak" ]; expect "6% on a weak charger with sleep disabled and no guard" $?
SRC="AC Power" BATT="80%; charging; 1:00 remaining present: true" run awake guard
[ -z "$(alerts)" ]; expect "80% charging: no alerts" $?
SRC="Battery Power" BATT="45%; discharging; 1:00 remaining present: true" run awake guard
[ "$(alerts)" = "battery-low" ]; expect "45% on battery: low warning" $?
# A worn battery lasts less per percent (4 Nov 2026: 52% health, 40 -> 28% in 16 min, then hibernate):
# under 70% health the floor and the warning rise 10 points.
SRC="Battery Power" BATT="55%; discharging; 1:00 remaining present: true" run awake guard
[ -z "$(alerts)" ]; expect "55% on a battery of unknown health: no warning" $?
FCC=4000 SRC="Battery Power" BATT="55%; discharging; 1:00 remaining present: true" run awake guard
[ -z "$(alerts)" ]; expect "55% on a healthy battery (91%): no warning" $?
FCC=2294 SRC="Battery Power" BATT="55%; discharging; 1:00 remaining present: true" run awake guard
[ "$(alerts)" = "battery-low" ] && grep -q "sleeps at 50%" "$T/log"; expect "55% on a worn battery (52% health): low warning, sleeps at 50%" $?
FCC=2294 SRC="Battery Power" BATT="48%; discharging; 1:00 remaining present: true" run awake guard
[ "$(alerts)" = "battery-critical" ]; expect "48% on a worn battery: at its 50% floor" $?
# Plug in ahead: on battery with gate runs queued (each ~5 % of battery, measured 3 Nov)
PQ="$T/home/Library/Application Support/Gauss/gates/queue"; mkdir -p "$PQ"
SRC="Battery Power" BATT="80%; discharging; 3:00 remaining present: true" run awake guard
[ -z "$(alerts)" ]; expect "plug ahead: on battery with nothing queued, no text" $?
touch "$PQ/1-a.req" "$PQ/2-b.req"
SRC="Battery Power" BATT="80%; discharging; 3:00 remaining present: true" run awake guard
[ -z "$(alerts)" ]; expect "plug ahead: 80% covers two queued gates (~10%), no text" $?
SRC="Battery Power" BATT="57%; discharging; 2:00 remaining present: true" run awake guard
[ "$(alerts)" = "plug-ahead" ] && grep -q "plug in soon" "$T/log"; expect "plug ahead: 57% with two gates queued would stop at 50%: text early" $?
SRC="Battery Power" BATT="45%; discharging; 1:00 remaining present: true" run awake guard
[[ " $(alerts) " == *" plug-ahead "* ]] && grep -q "plug in to keep merging" "$T/log"; expect "plug ahead: under 50% with gates queued, they wait: text" $?
SRC="AC Power" BATT="45%; charging; present: true" run awake guard
[ -z "$(alerts)" ]; expect "plug ahead: on AC, no text" $?
# 17 Nov: with claude-heavy's eclipse budget (a gate runs on battery at 38%, ~8% each) the texts use its numbers.
mkdir -p "$T/home/.local/bin"
printf '%s\n' '#!/bin/bash' '[ "$1 $2" = "--need gates" ] && echo "38 8"' >"$T/home/.local/bin/claude-heavy"; chmod +x "$T/home/.local/bin/claude-heavy"
SRC="Battery Power" BATT="45%; discharging; 1:00 remaining present: true" run awake guard
[[ " $(alerts) " == *" plug-ahead "* ]] && grep -q "need about 16% of battery; at 45% the queue stops at 38%" "$T/log"; expect "plug ahead: claude-heavy's budget (38%, 8%/gate): 45% with two gates queued, text early" $?
SRC="Battery Power" BATT="36%; discharging; 1:00 remaining present: true" run awake guard
[[ " $(alerts) " == *" plug-ahead "* ]] && grep -q "Under 38% on battery they wait" "$T/log"; expect "plug ahead: under claude-heavy's 38% line, they wait: text" $?
printf '%s\n' '#!/bin/bash' 'echo "not numbers"' >"$T/home/.local/bin/claude-heavy"
SRC="Battery Power" BATT="45%; discharging; 1:00 remaining present: true" run awake guard
grep -q "Under 50% on battery they wait" "$T/log"; expect "plug ahead: an older claude-heavy (no --need): the 50% line" $?
rm -f "$T/home/.local/bin/claude-heavy" "$PQ"/*.req
SRC="Battery Power" BATT="9%; discharging; 0:20 remaining present: true" run awake guard
[ "$(alerts)" = "battery-critical" ]; expect "9% on battery: at the floor" $?
SRC="Battery Power" BATT="55%; discharging; 4:00 remaining present: true" run awake guard
[ -z "$(alerts)" ]; expect "55% on battery: no alerts" $?

# Memory: the kernel's pressure level and swap GB decide, never "free %" or swap "% used"
LEVEL=4 run awake guard
[ "$(alerts)" = "memory-low" ] && grep -q "memory pressure critical" "$T/log" && grep -q "node 2.0 GB" "$T/log"
expect "critical pressure: alert names the biggest process" $?
LEVEL=2 run awake guard
[ -z "$(alerts)" ]; expect "warn pressure alone: no phone alert" $?
FREE=10 run awake guard
[ -z "$(alerts)" ]; expect "10% 'free' at normal pressure: no alert (free % is not the signal)" $?
SWAPUSED=4200 run awake guard
[ "$(alerts)" = "swap-high" ] && grep -q "swap 4.1 GB" "$T/log"; expect "4.1 GB swap: alert" $?
stub sysctl 'case "$*" in *pressure_level*) echo 2 ;; *) echo "total = 3072.00M  used = 2800.00M  free = 272.00M  (encrypted)" ;; esac'
run awake guard
[ -z "$(alerts)" ]; expect "2.8 of 3 GB swap (91%; macOS adds swap files on demand): no alert" $?
stub sysctl 'case "$*" in
  *pressure_level*) echo "${LEVEL:-1}" ;;
  *memorystatus_level*) echo "${AVAIL:-50}" ;;
  *boottime*) echo "{ sec = ${BOOT:-1000}, usec = 5 } Thu Oct 22 01:01:27 2026" ;;
  *waketime*) echo "{ sec = ${WAKE:-1000}, usec = 5 } Thu Oct 22 01:01:27 2026" ;;
  *) echo "total = 6144.00M  used = ${SWAPUSED:-1000}.00M  free = 0.00M  (encrypted)" ;;
esac'
LEVEL=1 SWAPUSED=3000 run awake guard
[ -z "$(alerts)" ]; expect "healthy memory: no alerts" $?
AVAIL=8 run awake guard
[ "$(alerts)" = "memory-low" ] && grep -q "memory almost out (8% left)" "$T/log"
expect "8% available at a 'normal' pressure level (the level lags swap death): alert" $?
AVAIL=12 run awake guard
[ -z "$(alerts)" ]; expect "12% available: no alert" $?
# Runaway: swap grows 1 GB+ between two readings at most 150 s apart
rm -f "$T/swaplast"
SWAPLAST="$T/swaplast" SWAPUSED=1000 run awake guard
[ -z "$(alerts)" ]; expect "first swap reading: nothing to compare, no alert" $?
SWAPLAST="$T/swaplast" SWAPUSED=2200 run awake guard
[ "$(alerts)" = "swap-fast" ] && grep -q "Biggest: node 2.0 GB" "$T/log"; expect "swap +1.2 GB in a minute: runaway alert naming the biggest process" $?
echo "$(( $(date +%s) - 600 )) 1000" >"$T/swaplast"
SWAPLAST="$T/swaplast" SWAPUSED=2200 run awake guard
[ -z "$(alerts)" ]; expect "the same rise over 10 minutes is not a runaway" $?

# mem-guard's samples: what to close (sustained warn and swap climbing are Argo's guard texts, GAU-165)
M="$T/home/Library/Logs/gauss/memory.tsv"; mkdir -p "${M%/*}"
sample() { printf '%s\t%s\t40\t1.3\t1.8\t1.1\t2.8\t6\t%s\t15\t9.4\t8\t40\t2.2\t1.3\t1.2\t0.4\t0.1\t0.4\t0.4\t4.7\t5.5\t0.1\n' "$(ago $(( $1 * 60 )) '+%F %T')" "$2" "$3"; }
{ printf 'ts\tlevel\tfree_pct\twired\tanon\tfile\tcmp_occ\tcmp_data\tswap\tdisk\tdemand\tram\tswapped_pct\tclaude_app\tcowork_vm\tclaude_code\tgauss_live\tdev\tvpn\twhatsapp\tbrowser\tmacos\tapps\n'
  sample 32 2 2.0; sample 21 2 2.4; sample 11 2 2.8; sample 1 2 3.2; } >"$M"
SWAPUSED=4300 run awake guard
grep -q "Gauss: swap 4.2 GB" "$T/log" && grep -q "Close: browser tabs 4.7 GB" "$T/log"; expect "high swap: the text says what to close" $?
touch -t "$(ago 7200 '+%Y%m%d%H%M')" "$M"
SWAPUSED=4300 run awake guard
grep -q "Close: node 2.0 GB" "$T/log"; expect "a stale sample (2 h old) is not used; falls back to the biggest process" $?
rm -f "$M"

# Disk (seen on the dev Mac: 5 GB free with 5 GB of swap)
DISKGB=5 run awake guard
[ "$(alerts)" = "disk-low" ]; expect "5 GB free disk: alert; a cleanup that frees nothing is not claimed" $?
DISKGB=20 run awake guard
[ -z "$(alerts)" ]; expect "20 GB free disk: no alert" $?
rm -f "$T/home/Library/Application Support/Gauss/balance-cleanup"
DISKGB=13 run awake guard
[ -z "$(alerts)" ] && grep -qx "disk-cleanup --apply --if-below 15" "$T/actions"
expect "13 GB free with little swap (54% of the dev Mac's samples): quiet cleanup, no text" $?
grep -q "balance: cleared\|disk-cleanup" "$T/actions"; expect "the quiet cleanup still runs" $?
rm -f "$T/home/Library/Application Support/Gauss/balance-cleanup"
DISKGB=13 SWAPUSED=4300 run awake guard
grep -q "disk 13 GB free, swap 4.2 GB" "$T/log" && grep -q "Swap is growing on a short disk" "$T/log"
expect "13 GB free with 4.2 GB swap (the 2026-10-22 panic's combination): a text that says why" $?
DISKGB=9 run awake guard
[ "$(alerts)" = "disk-low" ] && grep -q "below 12 GB" "$T/log"; expect "9 GB free: a text whatever the swap" $?
out=$(DISKGB=13 run resilience 2>&1 | plain)
[[ "$out" == *"✓ disk 13 GB free"* ]]; expect "resilience: 13 GB free with little swap passes" $?
out=$(DISKGB=13 SWAPUSED=4300 run resilience 2>&1 | plain)
[[ "$out" == *"✗ disk 13 GB free (need 12+, or 15+ while swap is over 4 GB)"* ]]; expect "resilience: 13 GB with high swap fails and says why" $?

# Replay: a real overnight drain from the dev Mac's pmset log (57% down to 2%,
# lid closed, on battery). Alert keys per reading; argo rate-limits repeats.
seq=""
for pct in 57 48 30 21 20 15 11 10 6 2; do
  SRC="Battery Power" BATT="${pct}%; discharging; present: true" run awake guard
  seq+="$pct:$(alerts) "
done
[ "$seq" = "57: 48:battery-low 30:battery-critical 21:battery-critical 20:battery-critical 15:battery-critical 11:battery-critical 10:battery-critical 6:battery-critical 2:battery-critical " ]
expect "replayed 57→2% drain: warn from 50%, critical from 40%" $?

EV="$T/home/Library/Logs/gauss/events.jsonl"
# ev <python expr over the list E of events>: true when it holds (python3 -I, so the check can't import from here)
ev() { python3 -Ic 'import json,sys; E=[json.loads(l) for l in open(sys.argv[1])]; sys.exit(0 if eval(sys.argv[2]) else 1)' "$EV" "$1" 2>/dev/null; }

# Watchdog: the guard keeps Argo, mesh-heal and the services alive, and leaves a heartbeat for Argo
kicked() { tr '\n' ' ' <"$T/kicks" | sed 's/ $//'; }
WD="$T/home/Library/Application Support/Gauss"
mkdir -p "$T/home/.local/state/argo"
touch "$T/home/.local/state/argo/state.json" "$T/home/.local/share/mesh-heal/state"
LOADED="uk.lightbound.argo uk.lightbound.mesh-heal" run awake guard
[ -z "$(kicked)" ] && [ -n "$(find "$WD/guard.heartbeat" -mmin -1)" ]; expect "fresh peers: no restarts, guard heartbeat written" $?
touch -t 202601010000 "$T/home/.local/state/argo/state.json" "$T/home/.local/share/mesh-heal/state"
LOADED="uk.lightbound.argo uk.lightbound.mesh-heal" run awake guard
[ "$(kicked)" = "uk.lightbound.argo uk.lightbound.mesh-heal" ]; expect "stale Argo and mesh-heal: both restarted" $?
touch -t 202601010000 "$T/home/.local/state/argo/state.json" "$T/home/.local/share/mesh-heal/state"
WAKE=$(( $(date +%s) - 120 )) LOADED="uk.lightbound.argo uk.lightbound.mesh-heal" run awake guard
[ -z "$(kicked)" ]; expect "stale peers 2 min after the Mac woke: sleep, not a stall; no restarts" $?
WAKE=$(( $(date +%s) - 20 * 60 )) LOADED="uk.lightbound.argo uk.lightbound.mesh-heal" run awake guard
[ "$(kicked)" = "uk.lightbound.argo uk.lightbound.mesh-heal" ]; expect "still stale 20 min after waking: restarted" $?
ev '[e["label"] for e in E if e["event"]=="watchdog_kick"][-2:]==["uk.lightbound.argo","uk.lightbound.mesh-heal"] and "no Argo check for" in E[-2]["reason"] and E[-1]["pressure"]==1 and E[-1]["swap_mb"]==1000 and E[-1]["battery"]==80 and E[-1]["on_ac"] is True'
expect "events: each watchdog restart is a JSON line with the memory and power state" $?
touch "$T/home/.local/state/argo/disabled"
LOADED="uk.lightbound.argo" run awake guard
[ -z "$(kicked)" ]; expect "argo off: not restarted" $?
rm -f "$T/home/.local/state/argo/disabled"
run awake guard
[ -z "$(kicked)" ]; expect "jobs not installed: nothing restarted" $?
for _ in 1 2; do LOADED="uk.lightbound.mesh-heal" run awake guard; done # 2 more kicks: 3 this hour
LOADED="uk.lightbound.mesh-heal" run awake guard
[ -z "$(kicked)" ] && grep -q "mesh-heal keeps failing" "$T/log"; expect "4th restart in an hour: alert instead of kicking" $?
rm -f "$WD/watch-kicks"; touch "$T/home/.local/share/mesh-heal/state" "$T/home/.local/state/argo/state.json"
HEALTH=000 LOADED="uk.lightbound.gauss-backend" run awake guard
[ -z "$(kicked)" ]; expect "backend down once: wait for a second failure" $?
HEALTH=000 LOADED="uk.lightbound.gauss-backend" run awake guard
[ "$(kicked)" = "uk.lightbound.gauss-backend" ]; expect "backend down twice: restarted" $?
HEALTH=000 LOADED="uk.lightbound.gauss-backend" run awake guard
HEALTH=200 LOADED="uk.lightbound.gauss-backend" run awake guard
HEALTH=000 LOADED="uk.lightbound.gauss-backend" run awake guard
[ -z "$(kicked)" ]; expect "a recovery resets the strike count" $?
old=$(( $(date +%s) - 3700 )); : >"$WD/watch-kicks"; rm -f "$WD"/*.strikes # 3 restarts, all over an hour ago
for _ in 1 2 3; do echo "uk.lightbound.gauss-backend $old" >>"$WD/watch-kicks"; done
for _ in 1 2; do HEALTH=000 LOADED="uk.lightbound.gauss-backend" run awake guard; done
[ "$(kicked)" = "uk.lightbound.gauss-backend" ] && [ -z "$(alerts)" ]; expect "restarts over an hour old don't count: restarted again, no alert" $?

# Fallback (GAU-158): when live is out of restarts and still down, swap in the cold standby
# A space in the fallback path, like the real "Gauss Aurora.worktrees/fallback": the ready
# record must keep the whole path (a plain `read -r sha dir _` cut it and broke failover).
FB="$WD/fallback"; FBDIR="$T/Gauss Aurora.worktrees/fallback"; LIVE="$T/live-checkout"; B=uk.lightbound.gauss-backend
mkdir -p "$FB" "$FBDIR/frontend/dist" "$FBDIR/backend" "$LIVE/backend" "$T/home/Library/LaunchAgents"
touch "$FBDIR/frontend/dist/index.html" "$FBDIR/backend/server.ts" "$LIVE/backend/server.ts"
plutil -create xml1 "$T/home/Library/LaunchAgents/$B.plist"
plutil -insert WorkingDirectory -string "$LIVE" "$T/home/Library/LaunchAgents/$B.plist"
exhaust() { local n; n=$(date +%s); : >"$WD/watch-kicks"; for _ in 1 2 3; do echo "$B $n" >>"$WD/watch-kicks"; done; }
rm -f "$T/kicks.state" "$WD"/*.strikes; exhaust
out=$(run fallback); [[ "$out" == *"none prepared (warning"* ]]; expect "fallback status: none prepared is a warning" $?
for _ in 1 2; do HEALTH=000 LOADED="$B" run awake guard; done
[ -z "$(kicked)" ] && grep -q "gauss-backend keeps failing" "$T/log"; expect "no fallback prepared: out of restarts only alerts" $?
echo "abc1234def $FBDIR $(date +%s)" >"$FB/ready"
touch "$FB/uk.lightbound.gauss-fallback-backend.plist" "$FB/uk.lightbound.gauss-fallback-frontend.plist"
out=$(run fallback); [[ "$out" == *"fallback ready: abc1234"* ]]; expect "fallback status: ready although its path has a space" $?
# A record that is corrupt, cut short, or names a checkout that is gone is no fallback: never a
# half failover (live booted out with nothing in its place), and the phone still hears.
good=$(cat "$FB/ready"); bad=0
for rec in "abc1234def" "not a ready record" "abc1234def $T/gone checkout $(date +%s)"; do
  echo "$rec" >"$FB/ready"
  [[ "$(run fallback)" == *"none prepared (warning"* ]] || bad=1
  for _ in 1 2; do HEALTH=000 LOADED="$B" run awake guard; done
  [ -z "$(kicked)" ] && [ ! -e "$T/kicks.state" ] && grep -q "gauss-backend keeps failing" "$T/log" || bad=1
done
echo "$good" >"$FB/ready"
[ $bad = 0 ]; expect "a corrupt, cut-short or orphaned fallback record reads as none prepared: no half failover, still alerts" $?
# FM-21: the standby going bad is texted when it happens, not only once a failover needs it.
fbsave="$T/fb-save"; mkdir -p "$fbsave"; cp "$T/log" "$WD/watch-kicks" "$fbsave/" 2>/dev/null || true # the failover tests below need them
fbbad() { : >"$T/log"; rm -f "$WD"/*.strikes "$WD/watch-kicks"; LOADED="$B" run awake guard >/dev/null 2>&1; grep "^[^ ]* fallback-bad " "$T/log"; }
[ -z "$(fbbad)" ]; expect "a usable standby: no standby text" $?
echo "abc1234def $T/gone checkout $(date +%s)" >"$FB/ready"; out=$(fbbad)
[[ "$out" == *"checkout, build or agents are gone"* ]]; expect "standby checkout gone: texted while live still runs" $?
echo "abc1234def" >"$FB/ready"; [[ "$(fbbad)" == *"corrupt or cut short"* ]]; expect "standby record corrupt: texted" $?
FBG="$T/fb-git"; mkdir -p "$FBG/frontend/dist"; touch "$FBG/frontend/dist/index.html"
git -C "$FBG" init -q && git -C "$FBG" add -A && git -C "$FBG" -c user.name=t -c user.email=t@t commit -qm one
echo "$(git -C "$FBG" rev-parse HEAD) $FBG $(date +%s)" >"$FB/ready"; ok1=$(fbbad)
git -C "$FBG" -c user.name=t -c user.email=t@t commit -q --allow-empty -m two
[ -z "$ok1" ] && [[ "$(fbbad)" == *"checkout moved to"* ]]; expect "standby checkout moved after it was prepared: texted" $?
rm -f "$FB/ready"; [ -z "$(fbbad)" ]; expect "nothing prepared: no standby text (status warns, deploy refuses)" $?
echo "$good" >"$FB/ready"; rm -f "$WD"/*.strikes; cp "$fbsave/log" "$T/log"; cp "$fbsave/watch-kicks" "$WD/" 2>/dev/null || true
out=$(run dev "$FBDIR" 2>&1); [[ "$out" == *"is the fallback checkout"* ]]; expect "dev refuses the fallback checkout (path with a space)" $?
for _ in 1 2; do HEALTH=000 LOADED="$B uk.lightbound.gauss-frontend" run awake guard; done
[ "$(kicked)" = "bootout $B bootout uk.lightbound.gauss-frontend bootout uk.lightbound.gauss-fallback-backend bootstrap uk.lightbound.gauss-fallback-backend bootout uk.lightbound.gauss-fallback-frontend bootstrap uk.lightbound.gauss-fallback-frontend" ] \
  && [ "$(alerts)" = "fallback" ] && [ -f "$FB/active" ]
expect "out of restarts and still down: fails over to the fallback and texts the phone" $?
out=$(LOADED="$B" run status); [[ "$out" == *"fallback serving from fallback since"* ]]; expect "status shows the fallback is serving" $?
for _ in 1 2; do HEALTH=000 LOADED="$B" run awake guard; done
[ "$(kicked)" = "uk.lightbound.gauss-fallback-backend uk.lightbound.gauss-fallback-frontend" ]; expect "on fallback: the guard restarts the fallback, never fails over again" $?
n=$(date +%s); for l in uk.lightbound.gauss-fallback-backend uk.lightbound.gauss-fallback-frontend; do printf '%s %s\n' "$l" "$n" "$l" "$n" >>"$WD/watch-kicks"; done # 3 each this hour
for _ in 1 2; do HEALTH=000 LOADED="$B" run awake guard; done
[ -z "$(kicked)" ] && [ "$(alerts)" = "watch-uk.lightbound.gauss-fallback-backend watch-uk.lightbound.gauss-fallback-frontend" ] && [ -f "$FB/active" ]
expect "on fallback and out of restarts: alerts only, no restart loop, no flip back to live" $?
LOADED="$B" run fallback off >/dev/null
[ "$(kicked)" = "bootout uk.lightbound.gauss-fallback-backend bootout uk.lightbound.gauss-fallback-frontend bootout $B bootstrap $B bootout uk.lightbound.gauss-frontend bootstrap uk.lightbound.gauss-frontend" ] \
  && [ ! -f "$FB/active" ] && ! grep -q "^$B " "$WD/watch-kicks"
expect "fallback off: live back, fresh restarts for it" $?
rm -f "$T/kicks.state" "$WD/watch-kicks"

# stop / start (GAU-282 cutover): only the backend and site go down, and stay down (reboot, guard, deploy)
F=uk.lightbound.gauss-frontend; ALL="$B $F uk.lightbound.gauss-awake uk.lightbound.gauss-learning uk.lightbound.argo uk.lightbound.mesh-heal"
plutil -create xml1 "$T/home/Library/LaunchAgents/$F.plist"
touch "$T/home/.local/state/argo/state.json" "$T/home/.local/share/mesh-heal/state"
nstop=$(python3 -Ic 'import json,sys; print(sum(json.loads(l)["event"]=="services_stop" for l in open(sys.argv[1])))' "$EV")
out=$(HEALTH=000 LOADED="$ALL" run stop 2>&1); rc=$?
[ $rc = 0 ] && [ "$(kicked)" = "disable $B bootout $B disable $F bootout $F" ] && [ -f "$WD/services-stopped" ] && [[ "$out" == *"stay stopped after a reboot"* ]]
expect "stop: disables and unloads only the backend and site; guard, nightly job, Argo and mesh-heal untouched" $?
ev 'sum(e["event"]=="services_stop" for e in E)=='"$((nstop + 1))"' and E[-1]["label"]=="services" and E[-1]["reason"]=="stopped by hand"'
expect "stop: logged as a services_stop event" $?
out=$(LOADED="$ALL" run status); [[ "$out" == *"stopped  on purpose since"* ]]; expect "status says the services are stopped on purpose" $?
for _ in 1 2; do HEALTH=000 LOADED="uk.lightbound.argo uk.lightbound.mesh-heal" run awake guard; done
[ -z "$(kicked)" ] && [ -z "$(alerts)" ]; expect "after stop: the guard neither restarts nor fails over the unloaded services" $?
rm -f "$WD/services-stopped"; for _ in 1 2; do HEALTH=000 LOADED="uk.lightbound.argo" run awake guard; done
[ -z "$(kicked)" ]; expect "the guard skips unloaded services even without the stop record" $?
HEALTH=000 LOADED="$ALL" run stop >/dev/null 2>&1
for _ in 1 2; do HEALTH=000 run awake guard; done
[ -z "$(kicked)" ]; expect "after stop: a service loaded by hand is still left to the person (stop record respected)" $?
bad=0
out=$(run deploy HEAD 2>&1) && bad=1; [[ "$out" == *"stopped on purpose"* ]] || bad=1
out=$(run fallback on 2>&1) && bad=1; [[ "$out" == *"stopped on purpose"* ]] || bad=1
out=$(run fallback off 2>&1) && bad=1; [[ "$out" == *"stopped on purpose"* ]] || bad=1
out=$(run install "$LIVE" 2>&1) && bad=1; [[ "$out" == *"stopped on purpose"* ]] || bad=1
[ $bad = 0 ] && ! grep -q bootstrap "$T/kicks"; expect "after stop: deploy, fallback on/off and install refuse until start" $?
HEALTH=200 LOADED="$ALL uk.lightbound.gauss-fallback-backend" run stop >/dev/null 2>&1; rc=$?
[ $rc = 1 ] && grep -qx "bootout uk.lightbound.gauss-fallback-backend" "$T/kicks"; expect "stop: also takes a serving fallback down, and fails if :3001 still answers" $?
echo "$B $(date +%s)" >"$WD/watch-kicks"
out=$(HEALTH=200 run start 2>&1); rc=$?
[ $rc = 0 ] && [ "$(kicked)" = "enable $B bootout $B bootstrap $B enable $F bootout $F bootstrap $F" ] && [ ! -f "$WD/services-stopped" ] \
  && ! grep -q "^$B " "$WD/watch-kicks" && [[ "$out" == *"backend  /health  -> 200"* ]]
expect "start: enables and loads the backend and site again, fresh restarts, health shown" $?
ev 'E[-1]["event"]=="services_start" and E[-1]["reason"]=="started by hand"'; expect "start: logged as a services_start event" $?
mv "$T/home/Library/LaunchAgents/$F.plist" "$T/F.plist"; out=$(run start 2>&1); rc=$?
[ $rc = 1 ] && [[ "$out" == *"run '"*"install <checkout-dir>'"* ]] && [ -z "$(kicked)" ]; expect "start without installed agents refuses and loads nothing" $?
rm -f "$T/F.plist" "$T/kicks.state" "$WD/watch-kicks" "$WD"/*.strikes

# Dev layer: never the live or fallback checkout, never under memory pressure, never live's ports
out=$(run dev "$LIVE" 2>&1); [[ "$out" == *"is the live checkout"* ]]; expect "dev refuses the live checkout" $?
out=$(run dev "$FBDIR" 2>&1); [[ "$out" == *"is the fallback checkout"* ]]; expect "dev refuses the fallback checkout" $?
DEV="$T/dev-checkout"; mkdir -p "$DEV/backend" "$DEV/node_modules"; touch "$DEV/backend/server.ts"
out=$(LEVEL=2 run dev "$DEV" 2>&1); [[ "$out" == *"Memory pressure is warn"* ]]; expect "dev refuses at memory pressure warn" $?
out=$(HEALTH=000 GAUSS_DEV_DRY=1 run dev "$DEV" 2>&1); [[ "$out" == *"dev ok: $DEV site http://127.0.0.1:5174 api :3101"* ]]; expect "dev runs on :5174 and :3101" $?
out=$(GAUSS_DEV_DRY=1 run dev "$DEV" 2>&1); [[ "$out" == *"Port 3101 is in use"* ]]; expect "dev refuses a busy dev port" $?
out=$(HEALTH=000 GAUSS_DEV_DRY=1 GAUSS_DEV_API_PORT=3001 run dev "$DEV" 2>&1); [[ "$out" == *"belong to live"* ]]; expect "dev refuses live's ports" $?
# A real start, node stubbed to record what each server is given. Unset, the backend takes
# :3001 and the dev site proxies /api to :3001 (frontend/vite.config.ts), so dev must set them;
# explicit env also beats a checkout's .env under node --env-file, so a .env copied from live
# can't point dev back at live.
stub node 'if [[ "$*" == *vite.js* ]]; then for _ in $(seq 1 50); do grep -q "^api" "$ACTIONS" && break; sleep 0.1; done
  echo "web|$(pwd -P)|$GAUSS_DEV_WEB_PORT|$GAUSS_API_TARGET" >>"$ACTIONS"
else echo "api|$(pwd -P)|$PROXY_PORT|$GAUSS_PUBLIC_URL|$BETTER_AUTH_URL|$GAUSS_BEDROCK_DIR|$MESH_STORE_PATH|$COMMERCE_DB_PATH|$*" >>"$ACTIONS"; fi'
HEALTH=000 run dev "$DEV" >/dev/null 2>&1; P=$(cd "$DEV" && pwd -P)
[ "$(sed -n 1p "$T/actions")" = "api|$P|3101|http://127.0.0.1:5174|http://127.0.0.1:5174|$DEV/data/bedrock|$DEV/data/mesh/devices.json|$DEV/data/commerce/commerce.db|--env-file-if-exists=.env --import tsx backend/server.ts" ] \
  && [ "$(sed -n 2p "$T/actions")" = "web|$P|5174|http://127.0.0.1:3101" ] && [ "$(wc -l <"$T/actions" | tr -d ' ')" = 2 ]
expect "dev start: its own ports, data and API target, set explicitly, never live's" $?
rm -f "$T/bin/node"

# fallback prepare: only a fresh path or the previous fallback dir, never under memory pressure
git -C "$LIVE" init -q && git -C "$LIVE" -c user.email=t@t -c user.name=t commit -q --allow-empty -m t
out=$(LEVEL=2 run fallback prepare "$T/new-fb" 2>&1); [[ "$out" == *"Memory pressure is warn"* ]] && [ ! -e "$T/new-fb" ]
expect "prepare refuses at memory pressure warn" $?
out=$(run fallback prepare "$DEV" 2>&1); [[ "$out" == *"is not the current fallback"* ]]; expect "prepare never re-points someone else's checkout" $?

# deploy: live is a real repo; curl answers with the checked-out commit's "health" file,
# so a bad commit really fails and a rollback really brings the good one back.
stub node 'if [[ " $* " == *" build "* ]]; then mkdir -p frontend/dist && touch frontend/dist/index.html; fi'
# npm run <gate> prints what the real gates print (counts parsed by `gates record`); GATEFAIL=<gate> fails one
stub npm 'if [ "$1" = run ]; then
  [ "$2" = verify ] && [ -n "$MOVEMAIN" ] && [ -f "$MOVEMAIN" ] && { sh "$MOVEMAIN"; rm -f "$MOVEMAIN"; } # main moves mid-run
  [ -n "$GATEENV" ] && { env | grep -E "^(ALLOWED_ORIGINS|MESH_STORE_PATH|COMMERCE_DB_PATH|GAUSS_BEDROCK_DIR|NODE_ENV)=" ; echo "PATH=$PATH"; } >>"$GATEENV"
  [ -n "$GATEORDER" ] && echo "$2" >>"$GATEORDER" # the order the gates ran in
  [ -n "$GATEHANG" ] && [ -f "$GATEHANG" ] && [ "$2" = verify ] && { rm -f "$GATEHANG"; sleep 60 & echo $! >"$GATEHANG.pid"; wait; } # hangs once
  case "$2" in
    test:ui:gate) echo "  4 passed" ;;
    test:ops) echo "gauss-services: 99 passed, 0 failed"; echo "ok  	argo	1.0s" ;;
    test|build) echo "$2 is not a gate: verify runs it" >&2; exit 9 ;;
    verify) echo "▶ Test suite"
      if [ "$GATEFAIL" = test ]; then printf "ℹ tests 5\nℹ pass 4\nℹ fail 1\n\n✖ failing tests:\n\ntest at backend/x.test.ts:1:1\n✖ the broken test (1.5ms)\n  AssertionError\n✖ Test suite (exit 1)\n"; else printf "ℹ tests 5\nℹ pass 5\nℹ fail 0\n✔ Test suite\n"; fi
      printf "▶ Production build\n✔ Production build\n"
      if [ "$GATEFAIL" = test ]; then echo "▶ VCRM: 39/40 requirements verified"; echo "  ✗ REQ-X-001: test failed: \"the broken test\""; else echo "▶ VCRM: 40/40 requirements verified"; fi
      echo "▶ FMEA: 12/14 failure modes mitigated"
      if [ "$GATEFAIL" = test ]; then echo "❌ VERIFY FAILED"; exit 1; fi
      echo "✅ VERIFY PASSED at $(git rev-parse --short HEAD)" ;;
  esac
  if [ "$GATEFAIL" = "quality:full" ] && [ "$2" = "quality:full" ]; then
    printf "/tmp/co/backend/replay/fetch-archive.ts\n  110:26  error  There is no cause attached to the symptom error being thrown  preserve-caught-error\n\nX 1 problem (1 error, 0 warnings)\n"
  fi
  [ "$GATEFAIL" != "$2" ]; exit
fi
[ -n "$NPMNET" ] && [ "$1" = ci ] && { echo "npm error network request to https://registry.npmjs.org/x.tgz failed, reason: read ETIMEDOUT" >&2; exit 1; }
echo "npm $*" >>"$ACTIONS"; mkdir -p node_modules'
g() { git -C "$LIVE" -c user.email=t@t -c user.name=t "$@"; }
head_is() { [ "$(g rev-parse HEAD)" = "$1" ]; }
mkdir -p "$LIVE/data/bedrock" "$LIVE/node_modules"
printf 'node_modules/\nfrontend/dist/\n' >"$LIVE/.gitignore"
echo 200 >"$LIVE/health"; echo a >"$LIVE/package-lock.json"; echo t0 >"$LIVE/data/bedrock/telemetry.jsonl"
mkdir -p "$LIVE/docs" "$LIVE/.claude"; echo doc >"$LIVE/docs/NOTE.md"; echo skill >"$LIVE/.claude/NOTE.md"
g add -A && g commit -qm good-a; A=$(g rev-parse HEAD)
echo v2 >"$LIVE/backend/server.ts"; g commit -qam good-b; Bc=$(g rev-parse HEAD)
echo 500 >"$LIVE/health"; g commit -qam bad; C=$(g rev-parse HEAD)
g checkout -q --detach "$Bc"; echo b >"$LIVE/package-lock.json"; g commit -qam new-lock; D=$(g rev-parse HEAD)
g checkout -q --detach "$A"; echo t1 >>"$LIVE/data/bedrock/telemetry.jsonl" # live data changed in place
# GAU-162: deploys need the commit on origin/main and a passing gate record for its tree
main_at() { g update-ref refs/remotes/origin/main "$1"; }
gated() { local t; t=$(g rev-parse "$1^{tree}"); mkdir -p "$WD/gates"
  printf '{"sha":"%s","tree":"%s","passed":true,"by":"test-user","at":"2026-10-22T00:00:00Z","test":{"pass":5}}\n' "$1" "$t" >"$WD/gates/$t.json"; }
main_at "$C"; for x in "$A" "$Bc" "$C" "$D"; do gated "$x"; done
FB2="$T/Gauss Aurora.worktrees/fb2"; rm -f "$FB/ready" "$T/kicks.state"; export HEALTH_FILE="$LIVE/health"
out=$(run deploy "$Bc" --dry-run 2>&1); rc=$?
[ $rc = 2 ] && head_is "$A" && [[ "$out" == *"unknown option --dry-run"* ]] && [ ! -d "$WD/deploying" ]
expect "deploy: an unknown flag stops before anything changes (not taken as the fallback dir)" $?
out=$(run deploy "$Bc" "$FB2" 2>&1); rc=$?
[ $rc = 0 ] && head_is "$Bc" && [[ "$out" == *"Deployed ${Bc:0:7}"* ]] && grep -q t1 "$LIVE/data/bedrock/telemetry.jsonl" && [ ! -d "$WD/deploying" ]
expect "deploy: live switched, its local data kept, lock released" $?
[[ "$out" == *"Argo is behind"*"not installed by deploy"* ]] && [ ! -e "$T/bin/argo.new" ]
expect "deploy: an Argo that can't say its commit gets a note; deploy never builds or installs it" $?
[[ "$(cat "$FB/ready")" == "$A $FB2 "* ]] && [ "$(grep -c '^npm ci' "$T/actions")" = 1 ]
expect "deploy: fallback refreshed to the previous version; npm ci only for the new fallback (live's lockfile unchanged)" $?
pl() { plutil -extract "$2" "${3:-raw}" -o - "$1" 2>/dev/null; } # pl <plist> <key path> [raw|json]
LA="$T/home/Library/LaunchAgents"; fbp="$FB/uk.lightbound.gauss-fallback-backend.plist"; fwp="$FB/uk.lightbound.gauss-fallback-frontend.plist"
[ "$(pl "$fwp" ProgramArguments json)" = "$(pl "$LA/uk.lightbound.gauss-frontend.plist" ProgramArguments json)" ] \
  && [[ "$(pl "$fwp" ProgramArguments json)" == *'"--port","8080","--strictPort"'* ]] \
  && [ "$(pl "$fbp" ProgramArguments.1)" = "--env-file-if-exists=$LIVE/.env" ] && ! pl "$fbp" EnvironmentVariables.PROXY_PORT >/dev/null \
  && [ "$(pl "$fbp" EnvironmentVariables.GAUSS_PUBLIC_URL)" = "$(pl "$LA/$B.plist" EnvironmentVariables.GAUSS_PUBLIC_URL)" ] \
  && [ "$(pl "$fbp" EnvironmentVariables.GAUSS_BEDROCK_DIR)" = "$LIVE/data/bedrock" ] \
  && [ "$(pl "$fbp" EnvironmentVariables.MESH_STORE_PATH)" = "$LIVE/data/mesh/devices.json" ] \
  && ! grep -q "bootstrap uk.lightbound.gauss-fallback" "$T/kicks"
expect "fallback plists: live's ports, URLs, data and .env; prepare never loads them" $?
out=$(run deploy "$C" 2>&1); rc=$?
[ $rc = 1 ] && head_is "$Bc" && [[ "$out" == *"Rolled back: live is on ${Bc:0:7}"* ]] && [ "$(alerts)" = "deploy" ] && [[ "$(cat "$FB/ready")" == "$Bc $FB2 "* ]]
expect "deploy of a bad commit: rolls back by itself and texts the phone; fallback is the last good one" $?
grep -q "${C:0:7} failed, rolled back to ${Bc:0:7}" "$T/home/Library/Logs/gauss/deploy.log"; expect "deploy log records the rollback" $?
# Service logs (4 Nov 2026: backend.log 12 MB, never rotated): over the cap, copied to .1 and emptied in place.
LG="$T/home/Library/Logs/gauss"; head -c 6000000 /dev/zero | tr '\0' 'x' >"$LG/backend.log"; echo small >"$LG/frontend.log"; echo keep >"$LG/memory.tsv.test"
run awake guard >/dev/null 2>&1
[ ! -s "$LG/backend.log" ] && [ "$(wc -c <"$LG/backend.log.1" | tr -d ' ')" = 6000000 ] && [ "$(cat "$LG/frontend.log")" = small ] && [ ! -e "$LG/frontend.log.1" ] && [ -s "$LG/memory.tsv.test" ]
expect "service logs over 5 MB are rotated to .1 and emptied; small ones and other tools' files are left" $?
rm -f "$LG/backend.log.1" "$LG/memory.tsv.test"
ev 'any(e["event"]=="deploy" and e["result"]=="ok" and e["live_sha"]=="'"$Bc"'" and e["from"]=="'"$A"'" and e["fallback_sha"]=="'"$A"'" for e in E)'
expect "events: a deploy line carries live_sha (the new commit), from and the fallback SHA" $?
ev '[(e["event"],e["result"],e["live_sha"]) for e in E if e["event"] in ("deploy","rollback")][-2:]==[("deploy","failed","'"$C"'"),("rollback","ok","'"$Bc"'")]'
expect "events: a failed deploy and its rollback, each with the SHA live was on" $?
ev 'any(e["event"]=="fallback_prepared" and e["fallback_sha"]=="'"$A"'" for e in E) and any(e["event"]=="alert" and e["label"]=="deploy" for e in E)'
expect "events: fallback prepared and the deploy alert are logged" $?
main_at "$D"; out=$(ARGOVER=0123456789ab run deploy "$D" 2>&1); rc=$?
[[ "$out" != *"Argo is behind"* ]]; expect "deploy: tools/argo unchanged and Argo knows its commit: no note" $?
[ $rc = 0 ] && head_is "$D" && [[ "$out" == *"Fallback already at ${Bc:0:7}"* ]] && [ "$(cat "$T/actions")" = "npm ci --no-audit --no-fund" ]
expect "deploy: lockfile changed, so npm ci runs in live; fallback not rebuilt needlessly" $?
main_at "$C"; out=$(HEALTH_FILE=/nonexistent HEALTH=500 run deploy "$C" 2>&1); rc=$?
[ $rc = 1 ] && head_is "$D" && [[ "$out" == *"fallback stays at ${Bc:0:7}"* ]] && [ -f "$FB/active" ] && [[ " $(alerts) " == *" fallback "* ]]
expect "deploy and rollback both fail: switches to the fallback (kept, not replaced by an unhealthy live)" $?
ev 'E[-1]["event"]=="failover" and E[-1]["to"]=="'"$Bc"'" and E[-1]["live_sha"]=="'"$D"'" and E[-2]["event"]=="rollback" and E[-2]["result"]=="failed"'
expect "events: rollback failed, then failover to the fallback with both SHAs" $?
out=$(run deploy "$Bc" 2>&1); [[ "$out" == *"The fallback is serving now"* ]]; expect "deploy refuses while the fallback serves" $?
run fallback off >/dev/null
out=$(run deploy deadbeef 2>&1); [[ "$out" == *"Unknown commit 'deadbeef'"* ]]; expect "deploy refuses an unknown commit" $?
out=$(run deploy "$D" 2>&1); [[ "$out" == *"already at ${D:0:7}"* ]]; expect "deploy: already there is a no-op" $?
# Review of #214: with no Argo binary, argo_follow must not abort a deploy that already
# succeeded (set -e turned the missing command's 127 into the script's exit, skipping check).
mv "$T/bin/argo" "$T/argo.saved"; out=$(run deploy "$Bc" 2>&1); rc=$?; mv "$T/argo.saved" "$T/bin/argo"
[ $rc = 0 ] && head_is "$Bc" && [[ "$out" == *"Argo is behind"* && "$out" == *"Deployed ${Bc:0:7}"* && "$out" == *"backend up (:3001)"* ]]
expect "deploy with no Argo binary: completes, notes Argo, prints Deployed and runs check" $?
main_at "$D"; run deploy "$D" >/dev/null 2>&1; main_at "$C"; head_is "$D"; expect "deploy back to the lockfile commit for the tests below" $?
# Re-pointing the fallback checks it out first. If its install then fails, the checkout has
# changed under the old ready record: the deploy stops and the record goes, so status says
# "none prepared" rather than vouching for a fallback that isn't what it describes.
cp "$T/bin/npm" "$T/npm.saved" # the gate-aware stub above: put back as it was, later tests read its counts
stub npm 'echo "npm $*" >>"$ACTIONS"; exit 1'
out=$(run deploy "$Bc" 2>&1); rc=$?
[ $rc = 1 ] && head_is "$D" && [[ "$out" == *"Couldn't refresh the fallback; not deploying."* ]] && [ ! -e "$FB/ready" ] \
  && [[ "$(run fallback)" == *"none prepared (warning"* ]] && [ ! -d "$WD/deploying" ]
expect "deploy: a fallback that fails to rebuild stops the deploy and is not left marked ready" $?
mv "$T/npm.saved" "$T/bin/npm"
out=$(LEVEL=2 run deploy "$Bc" 2>&1); [[ "$out" == *"Memory pressure is warn"* ]] && head_is "$D"; expect "deploy refuses at memory pressure warn" $?
echo local >>"$LIVE/backend/server.ts"
out=$(run deploy "$Bc" 2>&1); [[ "$out" == *"local code changes"*"backend/server.ts"* ]] && head_is "$D"; expect "deploy refuses over local code changes in live" $?
g checkout -q -- backend/server.ts
mkdir "$WD/deploying"
out=$(run deploy "$Bc" 2>&1); [[ "$out" == *"Another deploy is running"* ]] && head_is "$D"; expect "one deploy at a time" $?
rm -f "$T/kicks.state" "$WD/watch-kicks"; unset HEALTH_FILE # health from $HEALTH again: services down
HEALTH=000 LOADED="$B" run awake guard; HEALTH=000 LOADED="$B" run awake guard
[ -z "$(kicked)" ] && [ ! -f "$WD/$B.strikes" ]; expect "the guard leaves the services alone during a deploy" $?
touch -t 202001010000 "$WD/deploying"
HEALTH=000 LOADED="$B" run awake guard; HEALTH=000 LOADED="$B" run awake guard
[ "$(kicked)" = "$B" ]; expect "a deploy lock older than 30 min no longer silences the guard" $?
rmdir "$WD/deploying"; rm -f "$WD/watch-kicks" "$WD"/*.strikes "$T/kicks.state"
rm -f "$FB/ready" # nothing prepared and no path given (FM-24): refused unless a person says --no-fallback
out=$(run deploy "$Bc" 2>&1); rc=$?
[ $rc = 1 ] && ! head_is "$Bc" && [[ "$out" == *"No fallback to refresh"*"--no-fallback"* ]]
expect "deploy with no fallback prepared or given: refused, live unchanged" $?
out=$(run deploy "$Bc" --no-fallback 2>&1); rc=$?
[ $rc = 0 ] && head_is "$Bc" && [[ "$out" == *"warning: no fallback to refresh"* ]] && [ ! -e "$FB/ready" ]
expect "deploy --no-fallback: warns, deploys, leaves none" $?
main_at "$D"; run deploy "$D" --no-fallback >/dev/null 2>&1; head_is "$D"; expect "deploy back to D, the gated tree the GAU-162 checks below start from" $?
# GAU-211: a commit that stops tracking live's telemetry file (now in .gitignore). Live appends to it in
# place by path while the deploy runs, so the file itself must stay where it is (same inode, never moved):
# a plain checkout refuses going forward (changed file) and going back silently writes the committed copy
# over live's (git overwrites ignored files).
tel="$LIVE/data/bedrock/telemetry.jsonl"; ino() { ls -i "$1" | awk '{print $1}'; }
kept() { [ "$(cat "$tel")" = "$before" ] && [ "$(ino "$tel")" = "$inode" ] && [ ! -e "$tel.gauss-keep" ]; } # same data, same file, no link left
saved=$(cat "$tel"); g checkout -q --detach "$D"; g rm -q --cached data/bedrock/telemetry.jsonl; echo data/bedrock/telemetry.jsonl >>"$LIVE/.gitignore"
g add .gitignore; g commit -qm untrack; U=$(g rev-parse HEAD)
echo 500 >"$LIVE/health"; g commit -qam bad-untrack; Ubad=$(g rev-parse HEAD)
rm "$tel"; g checkout -q --detach "$D"; echo "$saved" >"$tel"; gated "$U"; gated "$Ubad"; main_at "$Ubad"
echo t2 >>"$tel"; before=$(cat "$tel"); inode=$(ino "$tel")
out=$(HEALTH_FILE="$LIVE/health" run deploy "$Ubad" --no-fallback 2>&1); rc=$?
[ $rc = 1 ] && head_is "$D" && kept && [[ "$out" == *"Rolled back"* ]] && [ "$(g status --porcelain data)" = " M data/bedrock/telemetry.jsonl" ]
expect "GAU-211: a failed deploy across the untracking commit rolls back with live telemetry intact" $?
# The backend keeps appending while git checks out: this git appends the line in $T/mark by path just
# before and just after every checkout (and, once, removes the file if $T/git-eats exists; used below).
stub git 'if [[ " $* " != *" checkout -q --detach "* ]]; then exec /usr/bin/git "$@"; fi
[ ! -s "'"$T"'/mark" ] || cat "'"$T"'/mark" >>"'"$tel"'"
/usr/bin/git "$@"; rc=$?
if [ -e "'"$T"'/git-eats" ]; then rm -f "'"$T"'/git-eats" "'"$tel"'"; fi
[ ! -s "'"$T"'/mark" ] || cat "'"$T"'/mark" >>"'"$tel"'"
exit $rc'
appended() { [ "$(grep -c "^$1\$" "$tel")" = 4 ] && [ "$(grep -v "^$1\$" "$tel")" = "$before" ] && [ "$(ino "$tel")" = "$inode" ] && [ ! -e "$tel.gauss-keep" ]; }
echo during-forward >"$T/mark"; out=$(HEALTH_FILE="$LIVE/health" run deploy "$U" --no-fallback 2>&1); rc=$?
[ $rc = 0 ] && head_is "$U" && appended during-forward && [ -z "$(g ls-files data/bedrock)" ] && [ -z "$(g status --porcelain data)" ]
expect "GAU-211: deploy across the untracking commit keeps live telemetry (untracked, ignored, the same file) and every line appended meanwhile" $?
echo t3 >>"$tel"; before=$(cat "$tel")
echo older >"$tel.gauss-keep"; out=$(HEALTH_FILE="$LIVE/health" run deploy "$D" --no-fallback 2>&1); rc=$?
[ $rc = 1 ] && head_is "$U" && [[ "$out" == *"gauss-keep is live data left by an earlier checkout"* ]] && [ "$(cat "$tel")" = "$before" ] \
  && [ "$(cat "$tel.gauss-keep")" = older ] && [ -z "$(g status --porcelain --untracked-files=no data)" ]
expect "GAU-211: a differing copy left by an interrupted checkout stops the next one (neither file touched)" $?
rm "$tel.gauss-keep"
echo during-back >"$T/mark"; out=$(HEALTH_FILE="$LIVE/health" run deploy "$D" --no-fallback 2>&1); rc=$?
[ $rc = 0 ] && head_is "$D" && appended during-back && [ "$(g status --porcelain data)" = " M data/bedrock/telemetry.jsonl" ]
expect "GAU-211: deploying back to a commit that still tracks the file keeps live's copy and every line appended meanwhile" $?
# Safety net: a git that removes the file all the same (once, in the checkout) still leaves live's data in place.
: >"$T/mark"; before=$(cat "$tel")
touch "$T/git-eats"; out=$(HEALTH_FILE="$LIVE/health" run deploy "$U" --no-fallback 2>&1); rc=$?
[ $rc = 0 ] && head_is "$U" && kept && [ ! -e "$T/git-eats" ] && [[ "$out" == *"git touched data/bedrock/telemetry.jsonl"*"live's copy is back in place"* ]]
expect "GAU-211: if git removes the file during the checkout, live's copy is put back from the hard link" $?
mv "$tel" "$tel.gauss-keep" # as left by a run that stopped between git removing the file and the restore
out=$(HEALTH_FILE="$LIVE/health" run deploy "$D" --no-fallback 2>&1); rc=$?
[ $rc = 0 ] && head_is "$D" && kept
expect "GAU-211: an interrupted restore is finished by the next checkout before anything else" $?
rm "$T/bin/git" "$T/mark"
# A checkout git refuses for another reason (here a local change to a file the target also changes) leaves
# the data file, and what the index says about it, exactly as they were.
eval "$(sed -n '/^carry_checkout()/,/^}/p' "$(dirname "$SCRIPT")/../release/protected-checkout.sh")"
CR="$T/carry-repo"; c() { git -C "$CR" -c user.email=t@t -c user.name=t "$@"; }
git init -q "$CR"; mkdir -p "$CR/data/bedrock"; echo r0 >"$CR/data/bedrock/telemetry.jsonl"; echo v1 >"$CR/code"
c add -A; c commit -qm tracked; c rm -q --cached data/bedrock/telemetry.jsonl; echo data/bedrock/telemetry.jsonl >"$CR/.gitignore"; echo v2 >"$CR/code"
c add -A; c commit -qm untracked; CU=$(c rev-parse HEAD); c checkout -q --detach HEAD~1; echo r0 >"$CR/data/bedrock/telemetry.jsonl"
echo r1 >>"$CR/data/bedrock/telemetry.jsonl"; echo local >"$CR/code"; was=$(c status --porcelain); cino=$(ino "$CR/data/bedrock/telemetry.jsonl")
out=$(carry_checkout "$CR" "$CU" 2>&1); rc=$?
[ $rc = 1 ] && [ "$(c rev-parse HEAD)" != "$CU" ] && [ "$(c status --porcelain)" = "$was" ] && [ "$(ino "$CR/data/bedrock/telemetry.jsonl")" = "$cino" ] \
  && [ "$(cat "$CR/data/bedrock/telemetry.jsonl")" = "r0
r1" ] && [ ! -e "$CR/data/bedrock/telemetry.jsonl.gauss-keep" ]
expect "GAU-211: a checkout git refuses for another reason leaves the data file and its index entry as they were" $?
main_at "$D"
# 17 Nov 2026: a live checkout whose only edit was a skill file blocked a deploy. Edits under .claude/ or docs/
# are saved as patches and restored; any other changed path still refuses.
main_at "$Bc"; echo "local skill text" >>"$LIVE/.claude/NOTE.md"; echo "local doc" >>"$LIVE/docs/NOTE.md"
out=$(run deploy "$Bc" --no-fallback 2>&1); rc=$?
SAVEDS=("$T/home/Library/Logs/gauss/live-local-changes/"*/); SAVED=${SAVEDS[0]}
[ $rc = 0 ] && head_is "$Bc" && [[ "$out" == *"local doc/agent-note change"* ]] && [ -z "$(g status --porcelain --untracked-files=no -- .claude docs)" ] \
  && grep -q "local skill text" "$SAVED/.claude_NOTE.md.patch" && grep -q "local doc" "$SAVED/docs_NOTE.md.patch"
expect "deploy: local edits under .claude/ and docs/ are saved as patches, restored, and the deploy proceeds" $?
ev 'any(e["event"]=="deploy-local-doc-changes" and "saved_to" in e for e in E)'; expect "events: the saved doc-only live changes are logged" $?
main_at "$D"; run deploy "$D" --no-fallback >/dev/null 2>&1; head_is "$D" || expect "deploy back to D after the doc-only test" 1
main_at "$Bc"; echo "local skill text" >>"$LIVE/.claude/NOTE.md"; echo local >>"$LIVE/backend/server.ts"
out=$(run deploy "$Bc" --no-fallback 2>&1); [[ "$out" == *"local code changes"*"backend/server.ts"* ]] && head_is "$D" && ! grep -q "NOTE.md" <<<"${out#*server.ts}"
expect "deploy: a code change next to a doc change still refuses, and the doc change is not touched" $?
g checkout -q -- backend/server.ts .claude/NOTE.md
# A deploy's install and build can run a low battery flat mid-switch (4 Nov 2026: one ran at 13% on 8 W).
main_at "$Bc"
out=$(SRC="Battery Power" BATT="13%; discharging; present: true" run deploy "$Bc" 2>&1); rc=$?
[ $rc = 1 ] && head_is "$D" && [[ "$out" == *"battery 13% on battery"* ]]; expect "deploy refused at 13% on battery" $?
out=$(ACW=8 BATT="13%; charging; present: true" run deploy "$Bc" 2>&1); rc=$?
[ $rc = 1 ] && head_is "$D" && [[ "$out" == *"13% on a 8 W charger"* ]]; expect "deploy refused at 13% on an 8 W charger" $?
out=$(BATT="40%; AC attached; not charging present: true" run deploy "$Bc" 2>&1); rc=$?
[ $rc = 1 ] && head_is "$D" && [[ "$out" == *"charger isn't keeping up"* ]]; expect "deploy refused at 40% on a charger that isn't keeping up" $?
main_at "$D"

# GAU-162: every deploy and rollback is recorded; only merged, gated trees go live without --emergency
H="$WD/deploy-history.jsonl"
hist() { python3 -Ic 'import json,sys; H=[json.loads(l) for l in open(sys.argv[1])]; sys.exit(0 if eval(sys.argv[2]) else 1)' "$H" "$1" 2>/dev/null; }
hist 'H[0]["action"]=="deploy" and H[0]["result"]=="ok" and H[0]["by"]=="test-user" and H[0]["from"]=="'"$A"'" and H[0]["to"]=="'"$Bc"'" and H[0]["tree"]=="'"$(g rev-parse "$Bc^{tree}")"'" and H[0]["gates"]["passed"] is True and H[0]["fallback"]=="'"$A"'" and H[0]["emergency"] is None'
expect "history: a deploy records by, from, to, tree, gates and the fallback SHA" $?
hist '[(h["action"],h["result"],h["to"]) for h in H[1:3]]==[("deploy","failed","'"$C"'"),("rollback","ok","'"$Bc"'")] and H[2]["gates"]["tree"]=="'"$(g rev-parse "$Bc^{tree}")"'"'
expect "history: a failed deploy and its rollback (with the gates of what it rolled back to)" $?
ev '(d:=[e for e in E if e["event"]=="deploy"][0])["by"]=="test-user" and d["tree"]=="'"$(g rev-parse "$Bc^{tree}")"'" and d["gates"]["passed"] is True'
expect "events: the deploy event carries by, tree and gates too" $?
main_at "$D"
out=$(run check | plain); [[ "$out" == *"✓ live = ${D:0:7}, deployed "*" by test-user, gates recorded"* ]]; expect "check: live is a recorded, gated deploy" $?
out=$(run status); [[ "$out" == *"deploy   live = ${D:0:7}, deployed"* ]]; expect "status shows the deploy record" $?
g checkout -q --detach "$A"
out=$(run check | plain); [[ "$out" == *"✗ live = ${A:0:7} has no deploy record"* ]]; expect "check: a checkout by hand has no deploy record" $?
g checkout -q --detach "$D"
echo e >"$LIVE/backend/server.ts"; g add backend/server.ts; g commit -qm ungated; E=$(g rev-parse HEAD); g checkout -q --detach "$D"
out=$(run deploy "$E" 2>&1); [[ "$out" == *"${E:0:7} is not on origin/main"* ]] && head_is "$D"; expect "deploy refuses a commit not on origin/main" $?
main_at "$E"
out=$(run deploy "$E" 2>&1); [[ "$out" == *"No passing gate record for ${E:0:7}"* ]] && head_is "$D"; expect "deploy refuses a tree with no passing gate record" $?
main_at "$D"
out=$(run deploy "$E" --emergency "hotfix for the outage" 2>&1); rc=$?
[ $rc = 0 ] && head_is "$E" && [[ "$out" == *"EMERGENCY deploy of ${E:0:7} by test-user"* && " $(alerts) " == *" emergency-deploy "* ]] \
  && hist 'H[-1]["emergency"]=="hotfix for the outage" and H[-1]["gates"] is None and H[-1]["to"]=="'"$E"'" and H[-1]["result"]=="ok"'
expect "--emergency deploys without the checks, texts the phone and is recorded" $?
out=$(run check | plain); [[ "$out" == *"✗ live = ${E:0:7}, deployed "*"EMERGENCY (hotfix for the outage)"* ]]; expect "check: an emergency deploy stays ✗" $?
out=$(run deploy "$D" --emergency 2>&1); [ $? = 2 ] && [[ "$out" == *"needs a reason"* ]]; expect "--emergency needs a reason" $?
# check: space-weather data. A stale point is upstream's fault when NOAA's active spacecraft has no plasma
# while a standby one is current; it stays ✗ when NOAA has newer active data than our ingest (GAU: 17 Nov 2026).
now_z() { local m=${1#-}; ago $(( ${m%M} * 60 )) -u +%Y-%m-%dT%H:%M:%S; } # now_z -<N>M: N minutes ago, UTC
rtsw() { # rtsw <active-plasma-age> <standby-age> <active-newest-age>: rows as NOAA lists them (newest first)
  printf '[{"time_tag":"%s","active":true,"source":"SOLAR1","proton_speed":null,"proton_density":null},{"time_tag":"%s","active":false,"source":"ACE","proton_speed":400,"proton_density":5},{"time_tag":"%s","active":true,"source":"SOLAR1","proton_speed":410,"proton_density":6}]' \
    "$(now_z "-${3}M")" "$(now_z "-${2}M")" "$(now_z "-${1}M")"
}
point() { printf '{"quality":{"tier":%s},"observedAt":"%sZ","spacecraft":"SOLAR1"}' "$1" "$(now_z "-$2M")"; }
sw() { run check | plain | grep "space-weather data"; }
out=$(SWLATEST="$(point 2 40)" RTSW="$(rtsw 40 1 1)" sw); [[ "$out" == *"✓ space-weather data: upstream gap (NOAA active spacecraft SOLAR1 has no plasma since "*"Z; standby current)"* ]]
expect "check: a stale point with NOAA's active spacecraft out of plasma is an upstream-gap warning, not ✗" $?
out=$(SWLATEST="$(point 2 40)" RTSW="$(rtsw 5 1 1)" sw); [[ "$out" == *"✗ space-weather data: stale"*"our ingest is behind NOAA"* ]]
expect "check: a stale point while NOAA has newer active plasma stays ✗ (our ingest is behind)" $?
out=$(SWLATEST="$(point 0 1)" sw); [[ "$out" == *"✓ space-weather data: live"* ]] && ! grep -q "^curl" "$T/actions"
expect "check: a live point does not ask NOAA anything" $?
out=$(SWLATEST="$(point 2 40)" RTSW="" sw); [[ "$out" == *"✗ space-weather data: stale"* ]]; expect "check: a stale point with NOAA unreachable stays ✗" $?

# gates record: the five gates on a clean checkout (path with a space), recorded by tree
GW="$T/gates checkout"; git clone -q "$LIVE" "$GW"; git -C "$GW" checkout -q --detach "$D"; mkdir -p "$GW/node_modules"
rec="$WD/gates/$(g rev-parse "$D^{tree}").json"; rm -f "$rec"
out=$(run gates record "$GW" 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"PASSED ${D:0:7}"*"npm test 5/5, test:ops 99 passed, build ok, quality ok, VCRM 40/40, FMEA 12/14"* ]] \
  && python3 -Ic 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r["passed"] and r["sha"]==sys.argv[2] and r["by"]=="test-user" and r["test_ops"]["go_ok"]==1 else 1)' "$rec" "$D"
expect "gates record: runs the gates (test and build inside verify) and records the counts by tree" $?
[ ! -d "$T/home/.local/state/gauss-gate.lock" ]; expect "gates record releases the shared gate lock" $?
# 11 Dec: a fresh worktree has no node_modules; refusing was the most repeated agent stall (14 lessons).
rm -rf "$GW/node_modules"; out=$(NPMNET=1 run gates record "$GW" 2>&1); rc=$?
[ $rc != 0 ] && [[ "$out" == *"npm ci failed in $GW"*"gates enqueue $GW"* ]] && [ ! -d "$GW/node_modules" ]
expect "gates record: a failed dependency install leaves no partial node_modules and names gates enqueue" $?
out=$(run gates record "$GW" 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"No node_modules in $GW: installing"* ]] && grep -qx "npm ci --prefer-offline --no-audit --no-fund" "$T/actions" && [ -d "$GW/node_modules" ]
expect "gates record: a checkout without node_modules is installed from the npm cache, then gated" $?
BOR="$T/borrowed"; mkdir -p "$BOR/node_modules"; echo other-lock >"$BOR/package-lock.json"; touch "$BOR/node_modules/keep"
rm -rf "$GW/node_modules"; ln -s "$BOR/node_modules" "$GW/node_modules"; out=$(run gates record "$GW" 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"borrowed from a checkout with another package-lock.json"* ]] && [ ! -L "$GW/node_modules" ] && [ -d "$GW/node_modules" ] && [ -f "$BOR/node_modules/keep" ]
expect "gates record: a borrowed node_modules with another lockfile is unlinked (source untouched) and installed here" $?
cp "$GW/package-lock.json" "$BOR/package-lock.json"; rm -rf "$GW/node_modules"; ln -s "$BOR/node_modules" "$GW/node_modules"
out=$(run gates record "$GW" 2>&1); [ -L "$GW/node_modules" ] && ! grep -q '^npm ci' "$T/actions"
expect "gates record: a borrowed node_modules with the same lockfile is kept" $?
rm -f "$GW/node_modules"; mkdir -p "$GW/node_modules"
# UI gate (hermetic Playwright subset): runs after quality:full and before verify (verify merges its JUnit
# report), installs Chromium once when the pinned build is missing, and a UI failure fails the record.
GATEORDER="$T/gate-order"; rm -f "$GATEORDER"; export GATEORDER
mkdir -p "$T/pw"; printf '#!/bin/sh\n' >"$T/pw/chromium"; chmod +x "$T/pw/chromium"
out=$(GAUSS_PW_CHROMIUM="$T/pw/chromium" run gates record "$GW" 2>&1)
[ "$(tr '\n' ' ' <"$GATEORDER")" = "test:ops quality:full test:ui:gate verify " ] && ! grep -q '^npm exec' "$T/actions" && python3 -Ic 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r["passed"] and r["ui"]["exit"]==0 else 1)' "$rec"
expect "gates record: the UI gate runs after quality:full and before verify, and is in the record; an installed Chromium is not reinstalled" $?
out=$(GAUSS_PW_CHROMIUM="$T/pw/missing" run gates record "$GW" 2>&1)
grep -qx "npm exec -- playwright install chromium" "$T/actions" && [ "$(grep -c '^npm exec' "$T/actions")" = 1 ]
expect "gates record: a missing Chromium is installed once, in the checkout, before the UI gate" $?
out=$(GAUSS_PW_CHROMIUM="$T/pw/chromium" GATEFAIL=test:ui:gate run gates record "$GW" 2>&1); rc=$?
[ $rc != 0 ] && [[ "$out" == *"FAILED (ui) ${D:0:7}"* ]]
expect "gates record: a failing UI gate is recorded as FAILED (ui)" $?
unset GATEORDER; GAUSS_PW_CHROMIUM="$T/pw/chromium" run gates record "$GW" >/dev/null 2>&1 # back to a passing record
out=$(run gates); [[ "$out" == *"PASSED ${D:0:7}"* ]]; expect "gates lists the records" $?
out=$(GATEFAIL=test run gates record "$GW" 2>&1); rc=$?
[ $rc != 0 ] && [[ "$out" == *"FAILED (test, verify) ${D:0:7}"* ]] && ! python3 -Ic 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["passed"] else 1)' "$rec"
expect "gates record: a failing gate is recorded as FAILED, so the tree can't be deployed" $?
[[ "$out" == *"VCRM 39/40, FMEA 12/14 | failing tests: the broken test; requirements: REQ-X-001"* ]] \
  && python3 -Ic 'import json,sys; f=json.load(open(sys.argv[1]))["failing"]; sys.exit(0 if f["tests"]==["the broken test"] and f["requirements"]==["REQ-X-001"] and f["quality"]==[] else 1)' "$rec"
expect "gates record: a FAILED line names the failing tests and requirements" $?
kept="$WD/gates/logs/$(basename "$rec" .json)"
[[ "$out" == *"Failed gate output: $kept"* ]] && grep -q "VERIFY FAILED" "$kept/verify.log" && [ ! -f "$kept/test:ops.log" ]
expect "gates record: a failed gate's output is kept beside the record, passing gates' is not" $?
out=$(GATEFAIL=quality:full run gates record "$GW" 2>&1)
[[ "$out" == *"FAILED (quality) ${D:0:7}"*"quality failed"*"| failing quality: replay/fetch-archive.ts:110 preserve-caught-error"* ]]
expect "gates record: a failed quality gate names the lint error (file, line, rule)" $?
touch "$GW/stray"; out=$(run gates record "$GW" 2>&1); [[ "$out" == *"uncommitted or untracked"* ]]; expect "gates record refuses a dirty checkout" $?
rm -f "$GW/stray"
# The runner inherits the LaunchAgent's env (live data paths, live origins, launchd PATH): gates must not.
mkdir -p "$T/py"; printf '#!/bin/sh\nexit 0\n' >"$T/py/python3"; chmod +x "$T/py/python3"   # "has numpy"
GATEENV="$T/gate-env"; rm -f "$GATEENV"
out=$(GATELEAK=1 GATEENV="$GATEENV" GATES_PYTHON="$T/py/python3" run gates record "$GW" 2>&1)
[ -s "$GATEENV" ] && ! grep -qE "^(ALLOWED_ORIGINS|MESH_STORE_PATH|COMMERCE_DB_PATH|GAUSS_BEDROCK_DIR|NODE_ENV)=" "$GATEENV" \
  && grep -qF ":$T/py:" "$GATEENV"
expect "gates record: gates run without the services' env (live data paths, origins) and with a python3 that has numpy" $?

# gates enqueue/run: a session hands its gate run to the queue and can be archived; one runner
# works through it oldest first under claude-heavy, skipping trees that already passed.
# claude-heavy stub: takes the shared gate lock like the real one (owner = its pid), then runs the command.
printf '%s\n' '#!/bin/bash' 'echo "heavy $*" >>"$ACTIONS"; { pwd -P 2>/dev/null || echo GONE; } >>"$ACTIONS.cwd"; [ -n "${HEAVYGIVEUP:-}" ] && { [ "$HEAVYGIVEUP" != full ] || [[ "$*" == *"--name gates "* ]]; } && exit 75' \
  'while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done; [ $# -gt 0 ] && shift' \
  'L="$HOME/.local/state/gauss-gate.lock"; mkdir -p "${L%/*}"; mkdir "$L" || exit 9; echo "$$ now test" >"$L/owner"' \
  '"$@"; rc=$?; rm -rf "$L"; exit $rc' >"$T/home/.local/bin/claude-heavy"
chmod +x "$T/home/.local/bin/claude-heavy"
GQ="$WD/gates/queue"; GR="$WD/gates/results.log"; GCO="$T/live-checkout.worktrees/gates"
tree_of() { g rev-parse "$1^{tree}"; }
rm -f "$WD/gates/$(tree_of "$D").json" "$WD/gates/$(tree_of "$E").json" "$WD/gates/$(tree_of "$C").json"
SW="$T/session worktree"; g worktree add -q --detach "$SW" "$D" # a session's worktree of the same repo
out=$(run gates enqueue "$SW" 2>&1); [[ "$out" == *"Queued ${D:0:7}"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ]
expect "gates enqueue: a clean checkout is queued by tree" $?
out=$(cd "$LIVE" && run gates enqueue "$D" 2>&1); [[ "$out" == *"Already queued: tree $(tree_of "$D" | cut -c1-7)"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ]
expect "gates enqueue: the same tree is queued once" $?
out=$(cd "$LIVE" && run gates enqueue "$A" 2>&1); [[ "$out" == *"Already passed: ${A:0:7}"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ] \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$A SKIPPED" ]
expect "gates enqueue: a tree with a passing record is skipped, with a result line" $?
(cd "$LIVE" && run gates enqueue "$E" >/dev/null 2>&1 && run gates enqueue "$C" >/dev/null 2>&1)
out=$(cd "$LIVE" && run gates result "$E"); [ $? = 3 ] && [[ "$out" == "QUEUED $(tree_of "$E" | cut -c1-7)"* ]]
expect "gates result: a queued request says QUEUED (exit 3)" $?
gated "$C" # C passes by hand while queued: the runner must not run it again
# Started from a folder that is then removed (4 Nov: a session's temporary worktree): the runner kept it as
# its working directory and every git call failed ("getcwd: cannot access parent directories").
gone="$T/gone-cwd"; mkdir -p "$gone"; rm -f "$T/actions.cwd"
out=$(cd "$gone" && rmdir "$gone" && run gates run 2>&1); rc=$?
[ $rc = 0 ] && [ "$(cut -d' ' -f2,4 "$GR" | tail -3 | tr '\n' ';')" = "$D PASSED;$E PASSED;$C SKIPPED;" ] && [ -z "$(ls "$GQ")" ]
expect "gates run: requests run oldest first, one at a time; a tree that passed meanwhile is skipped" $?
[ -s "$T/actions.cwd" ] && ! grep -q GONE "$T/actions.cwd"; expect "gates run: a removed starting folder doesn't break it (it works from the gates folder)" $?
[ "$(grep -c '^heavy --wait [0-9]* --name gates --label gate queue' "$T/actions")" = 2 ] && [ "$(grep -c '^npm ci' "$T/actions")" = 1 ]
expect "gates run: each run is admitted by claude-heavy; one install for runs sharing package-lock.json" $?
python3 -Ic 'import json,sys; sys.exit(0 if all(json.load(open(f))["passed"] and json.load(open(f))["by"]=="test-user" for f in sys.argv[1:]) else 1)' \
  "$WD/gates/$(tree_of "$D").json" "$WD/gates/$(tree_of "$E").json" && [ "$(git -C "$GCO" rev-parse HEAD)" = "$E" ]
expect "gates run: results are recorded by tree exactly as gates record does, in the queue's own checkout" $?
[ ! -d "$T/home/.local/state/gauss-gate.lock" ] && [ ! -d "$WD/gates/runner" ]
expect "gates run: no self-deadlock on claude-heavy's gate lock; runner and gate locks released" $?
out=$(cd "$LIVE" && run gates result "$E"); [ $? = 0 ] && [[ "$out" == *" $E $(tree_of "$E") PASSED ${E:0:7}"* ]]
expect "gates result: the one-line result for a commit (exit 0 passed)" $?
out=$(run gates result "${E:0:9}"); [ $? = 0 ]; expect "gates result: a SHA prefix works without the checkout" $?
g checkout -q --detach "$E"; echo f >"$LIVE/backend/server.ts"; g commit -qam queued-f; F=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$F" >/dev/null 2>&1)
out=$(HEAVYGIVEUP=1 run gates run --once 2>&1); [[ "$out" == *"still waiting"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ] \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$F DEFERRED" ] && grep -qx "deferred=1" "$GQ"/*.req
expect "gates run: when claude-heavy gives up, the request stays queued (DEFERRED, counted once)" $?
grep -q "^heavy --wait 30 --name gates " "$T/actions"; expect "gates run: one wait for admission is 30 min by default (GAUSS_GATES_WAIT_MIN), not 120" $?
GAUSS_GATES_EXPIRE_H=0 run gates run >/dev/null 2>&1
[ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$F EXPIRED" ] && [ -z "$(ls "$GQ")" ]; expect "gates run: a request waiting past GAUSS_GATES_EXPIRE_H expires" $?
# 26 Nov 02:03-08:15: a plain request for an old main commit could not be admitted (disk, then memory),
# was retried first in line four times and held every PR behind it for six hours.
sc() { g checkout -q --detach "$1"; echo "$2" >"$LIVE/backend/server.ts"; g commit -qam "$2"; g rev-parse HEAD; g checkout -q --detach "$E"; }
S1=$(sc "$D" stale1); S2=$(sc "$S1" stale2); main_at "$S2"
(cd "$LIVE" && run gates enqueue "$S1" >/dev/null 2>&1 && run gates enqueue "$S2" >/dev/null 2>&1); : >"$T/actions"
run gates run >/dev/null 2>&1
grep -q "^[^ ]* $S1 [^ ]* SKIPPED stale: main has moved past ${S1:0:7}\$" "$GR" && ! grep -q " gate queue ${S1:0:7}" "$T/actions" \
  && grep -q "^[^ ]* $S2 [^ ]* PASSED" "$GR" && [ -z "$(ls "$GQ")" ]
expect "gates run: a request with no PR for a commit main has moved past is skipped as stale; main's tip is gated" $?
main_at "$D"; X1=$(sc "$E" defer1); X2=$(sc "$E" defer2)
(cd "$LIVE" && run gates enqueue "$X1" >/dev/null 2>&1 && run gates enqueue "$X2" >/dev/null 2>&1)
HEAVYGIVEUP=1 run gates run --once >/dev/null 2>&1
first=$(ls "$GQ" | grep '\.req$' | sort | awk 'NR==1'); last=$(ls "$GQ" | grep '\.req$' | sort | tail -1)
grep -q "^[^ ]* $X1 [^ ]* DEFERRED not admitted: claude-heavy gave up after 30 min" "$GR" && grep -qx "sha=$X2" "$GQ/$first" && grep -qx "sha=$X1" "$GQ/$last"
expect "gates run: a request that is not admitted moves behind the others (DEFERRED), the next one runs" $?
HEAVYGIVEUP=1 run gates run >/dev/null 2>&1
[ "$(grep -c "^[^ ]* $X1 [^ ]* DEFERRED " "$GR")" = 2 ] && grep -q "^[^ ]* $X1 [^ ]* HELD not admitted 3 times" "$GR" && grep -q "^[^ ]* $X2 [^ ]* HELD not admitted 3 times" "$GR" \
  && [ -z "$(ls "$GQ")" ] && [ "$(grep -c -- "-key train-stalled-${X1:0:7} -every 6h" "$T/log")" = 1 ] && [ "$(grep -c -- "-key train-stalled-${X2:0:7} -every 6h" "$T/log")" = 1 ]
expect "gates run: the third deferral holds the request (HELD, out of the queue) with one text to Josh" $?
out=$(run gates result "${X1:0:9}"); [ $? = 1 ] && [[ "$out" == *" HELD not admitted"* ]]
expect "gates result: a request held for admission is not a pass (exit 1)" $?
# GAU-256: a pass held because its tree evidence was stale or mismatched is not a pass either.
g checkout -q --detach "$E"; echo st >"$LIVE/stale-evidence.txt"; g add stale-evidence.txt; g commit -qm stale-evidence; S=$(g rev-parse HEAD); g checkout -q --detach "$E"
printf '%s %s %s HELD passed, not merged: stale or mismatched tree evidence\n' "$(date -u +%FT%TZ)" "$S" "$(tree_of "$S")" >>"$GR"
out=$(run gates result "${S:0:9}"); [ $? = 1 ] && [[ "$out" == *"stale or mismatched tree evidence"* ]]
expect "gates result: a pass held for stale or mismatched tree evidence is not a pass (exit 1)" $?
# 5 Nov 2026: an install timed out on the phone hotspot and the request was dropped as ERROR.
g checkout -q --detach "$E"; echo net >>"$LIVE/package-lock.json"; g commit -qam lock-net; N=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$N" >/dev/null 2>&1)
out=$(NPMNET=1 run gates run --once 2>&1); [[ "$out" == *"lost the network"* ]] && grep -q "sha=$N" "$GQ"/*.req \
  && ! grep -q " $N " "$GR"; expect "gates run: an install that loses the network keeps the request queued, with no result line" $?
rm -f "$(grep -l "sha=$N" "$GQ"/*.req)"
# Gatebox (GAU-223): the Oracle VM screens each request first over the tailnet. GBRC is the stub's
# exit code; "say" adds the "gates rc=N in S s on <sha>" line gauss-gate-run prints after the gates ran
# ("anon" leaves the commit out of it, as an older gauss-gate-run would).
# With "ops" asked (GBOPS): pass, fail, skip (a tool missing), anon (no commit named), other (another commit); unset = an older gauss-gate-run.
stub tailscale 'echo "pong from talos (100.1.2.3) via ${TSVIA:-DERP(sin)} in 120ms"'
stub ssh 'echo "ssh $*" >>"$ACTIONS"; a=${@: -1}; read -r _ s o _ <<<"$a"
[ "$GBRC" = tscheck ] && { printf "# Tailscale SSH requires an additional check.\n# To authenticate, visit: https://login.tailscale.com/a/tsk0link9\n" >&2; exit 142; } # check mode: the alarm ends the hang
case "$a" in # v3 verbs; unset GBPING/GBSTATUS/GBID = a v2 runner, which refuses them
  ping) [ -n "$GBPING" ] || { echo "repo not allowed: ping"; exit 64; }; echo "$GBPING"; case "$GBPING" in ready*) exit 0 ;; *) exit 75 ;; esac ;;
  status*) [ -n "$GBSTATUS" ] || { echo "repo not allowed: status"; exit 64; }
    n=$(cat "$HOME/gbst.n" 2>/dev/null || echo 0); echo $((n + 1)) >"$HOME/gbst.n"; w=($GBSTATUS); [ "$n" -lt "${#w[@]}" ] || n=$((${#w[@]} - 1))
    [ "${w[$n]}" = down ] && exit 255; echo "job $s ${w[$n]} secs=1 log=1"; exit 0 ;;
  id) [ -n "$GBID" ] && { echo "$GBID"; exit 0; }; echo "repo not allowed: id"; exit 64 ;;
esac
if [ -n "$GBSEQ" ]; then n=$(cat "$HOME/gbseq.n" 2>/dev/null || echo 0); echo $((n + 1)) >"$HOME/gbseq.n"; w=($GBSEQ); [ "$n" -lt "${#w[@]}" ] || n=$((${#w[@]} - 1)); GBRC=${w[$n]}; fi
case "$GBRC" in hang) sleep 5; exit 0 ;; say*) r=${GBRC#say}; [ -f "$HOME/gatebox-out" ] && cat "$HOME/gatebox-out"; echo "gates rc=$r in 90 s on $s"
  if [ "$r" = 0 ] && { [ "$o" = ops ] || [ "$o" = full ]; }; then case "$GBOPS" in pass) echo "gauss-services: 7 passed, 0 failed"; echo "ops rc=0 in 60 s on $s" ;; fail) echo "gauss-services: 6 passed, 1 failed"; echo "ops rc=1 in 60 s on $s" ;;
    skip) echo "ops skipped: no plutil" ;; anon) echo "gauss-services: 7 passed, 0 failed"; echo "ops rc=0 in 60 s" ;; other) echo "gauss-services: 7 passed, 0 failed"; echo "ops rc=0 in 60 s on 0000000000000000000000000000000000000000" ;; esac; fi
  if [ "$r" = 0 ] && [ "$o" = full ] && [ "$GBOPS" = pass ]; then case "$GBFULL" in
    pass|tree) printf "%s\n" "▶ Test suite" "ℹ tests 12" "ℹ pass 12" "ℹ fail 0" "✔ Test suite" "gauss-services: 7 passed, 0 failed" "✔ Ops tests (bash)" "✔ Production build" "▶ VCRM: 9/9 requirements verified" "▶ FMEA: 3/4 failure modes mitigated with passing evidence" "✅ VERIFY PASSED at ${s:0:7}"
      [ "$GBFULL" = tree ] && echo "full rc=0 in 120 s on $s tree=0000000000000000000000000000000000000000" || echo "full rc=0 in 120 s on $s tree=$GBTREE" ;;
    vcrm) printf "%s\n" "✔ Test suite" "✔ Production build" "▶ VCRM: 8/9 requirements verified" "✅ VERIFY PASSED at ${s:0:7}" "full rc=0 in 120 s on $s tree=$GBTREE" ;;
    fail) printf "%s\n" "✖ UI tests (Playwright) (exit 1)"; echo "full rc=1 in 100 s on $s tree=$GBTREE" ;;
    skip) echo "full skipped: no read-only browser dir at /opt/ms-playwright" ;; esac; fi; exit "$r" ;; anon*) r=${GBRC#anon}; echo "gates rc=$r in 90 s"; exit "$r" ;; *) echo "ssh: connect to host gatebox port 22: Operation timed out" >&2; exit "${GBRC:-255}" ;; esac'
: >"$T/gatebox-key"
g checkout -q --detach "$E"; echo gb1 >"$LIVE/backend/server.ts"; g commit -qam gb1; GB1=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBRC=say1 run gates run 2>&1)
[ "$(tail -1 "$GR" | cut -d' ' -f2,4-7)" = "$GB1 FAILED on gatebox gatebox" ] && [ -z "$(ls "$GQ")" ] && ! grep -q '^heavy ' "$T/actions" \
  && grep -q "^ssh .*-o BatchMode=yes .*gate@gatebox Pallas117/Constellation $GB1 run=[0-9a-f]*\$" "$T/actions" && [ ! -f "$WD/gates/$(tree_of "$GB1").json" ]
expect "gates run: a commit the gatebox fails is FAILED without a local run, and no deploy record is written" $?
# gates why: a gatebox failure is named in the result line, and diagnosed with the known cause and its fix
printf '%s\n' 'ok 1' '✖ failing tests:' '' '✖ telemetry_descriptor.json is the current .proto (56.69ms)' >"$T/home/gatebox-out"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1); GAUSS_GATEBOX=gatebox GBRC=say1 run gates run >/dev/null 2>&1
[[ "$(tail -1 "$GR")" == *"; failing tests: telemetry_descriptor.json is the current .proto; log "* ]]; expect "gates run: a gatebox failure names the failing test in its result line" $?
out=$(run gates why "${GB1:0:9}"); rc=$?
[ $rc = 0 ] && [[ "$out" == "Why ${GB1:0:7} failed"* && "$out" == *"cause: telemetry.proto changed without its descriptor"* && "$out" == *"fix:   regenerate it"* \
  && "$out" != *"cause: a failing test"* && "$out" == *"Before re-queueing: npm run -s check:changed"* ]]
expect "gates why: a known failure gets its cause and fix, without the general advice" $?
printf '%s\n' '✖ failing tests:' '' '✖ something nobody has met (3ms)' >"$T/home/gatebox-out"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1); GAUSS_GATEBOX=gatebox GBRC=say1 run gates run >/dev/null 2>&1
out=$(run gates why "$GB1")
[[ "$out" == *"failing tests: something nobody has met"* && "$out" == *"cause: a failing test"* ]]; expect "gates why: an unknown failing test is named, with the general advice" $?
# 18 Nov, PR #321: a PASSING descriptor test in the log was blamed; and the lint errors were not named
printf '%s\n' '✔ telemetry_descriptor.json is the current .proto (9.1ms)' '' '/home/gate/work.x/frontend/src/components/scene/CameraTween.tsx' '  22:3  error  Error: Cannot access refs during render' '' '✖ 1 problem (1 error, 0 warnings)' >"$T/home/gatebox-out"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1); GAUSS_GATEBOX=gatebox GBRC=say1 run gates run >/dev/null 2>&1
out=$(run gates why "$GB1")
[[ "$out" == *"lint errors: scene/CameraTween.tsx:22"* && "$out" == *"cause: a lint error"* && "$out" != *"telemetry.proto changed"* ]]
expect "gates why: lint errors are named by file and line, and a passing test is not blamed" $?
# 18 Nov, PR #309: the device-auth timestamps test failed when two proofs shared a nonce in the same millisecond
printf '%s\n' '✖ failing tests:' '' "✖ timestamps: only computeProof's epoch-ms format, within the TTL (GAU-98) (4.2ms)" >"$T/home/gatebox-out"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1); GAUSS_GATEBOX=gatebox GBRC=say1 run gates run >/dev/null 2>&1
out=$(run gates why "$GB1")
[[ "$out" == *"cause: the device-auth timestamps test signs with a shared nonce"* && "$out" == *"PR #341"* && "$out" != *"cause: a failing test"* ]]
expect "gates why: the device-auth shared-nonce flake is named with its PR" $?
# 18 Nov, PR #315: Argo Go timing tests failed on a throttled battery run (fixed by PR #340)
printf '%s\n' '✖ Argo Go tests (exit 1)' >"$T/home/gatebox-out"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1); GAUSS_GATEBOX=gatebox GBRC=say1 run gates run >/dev/null 2>&1
out=$(run gates why "$GB1")
[[ "$out" == *"cause: an Argo Go test failed inside verify"* && "$out" == *"PR #340"* ]]; expect "gates why: the Argo timing flake names PR #340" $?
rm -f "$T/home/gatebox-out"
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1); GAUSS_GATEBOX=gatebox GBRC=say1 run gates run >/dev/null 2>&1
out=$(run gates why "$GB1")
[[ "$out" == *"cause: none of the known causes match"* && "$out" == *"add a row to GATES_CAUSES"* ]]; expect "gates why: no match says so and asks for a new row" $?
out=$(run gates why 0000000); rc=$?
[ $rc = 3 ] && [[ "$out" == "No failed gate on record for 0000000"* ]]; expect "gates why: a commit with no failure exits 3" $?
(cd "$LIVE" && run gates enqueue "$GB1" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBRC=say0 run gates run 2>&1)
[[ "$out" == *"gatebox passed ${GB1:0:7}"* ]] && grep -q '^heavy --wait' "$T/actions" && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB1 PASSED" ]
expect "gates run: a commit the gatebox passes still runs the full gates here for its record" $?
g checkout -q --detach "$E"; echo gb2 >"$LIVE/backend/server.ts"; g commit -qam gb2; GB2=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$GB2" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBRC=255 run gates run 2>&1)
[[ "$out" == *"gatebox could not screen ${GB2:0:7} (exit 255"* ]] && grep -q '^heavy --wait' "$T/actions" && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB2 PASSED" ]
expect "gates run: an unreachable gatebox falls back to the gates here" $?
g checkout -q --detach "$E"; echo gb3 >"$LIVE/backend/server.ts"; g commit -qam gb3; GB3=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$GB3" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBRC=1 run gates run 2>&1)
[ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB3 PASSED" ] && grep -q '^heavy --wait' "$T/actions"
expect "gates run: a gatebox exit without its result line is not a failure of the commit" $?
g checkout -q --detach "$E"; echo gb5 >"$LIVE/backend/server.ts"; g commit -qam gb5; GB5=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$GB5" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_TIMEOUT_S=1 GBRC=hang run gates run 2>&1)
[[ "$out" == *"gatebox could not screen ${GB5:0:7} (exit 142: no answer in 1 s)"* ]] && grep -q '^heavy --wait' "$T/actions" \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB5 PASSED" ]
expect "gates run: a gatebox screen that hangs past its time limit is cut off and gated here (18 Nov hang)" $?
g checkout -q --detach "$E"; echo gb4 >"$LIVE/backend/server.ts"; g commit -qam gb4; GB4=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$GB4" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX='-oProxyCommand=x' GBRC=say1 run gates run 2>&1)
[[ "$out" == *"gatebox: not a host name"* ]] && ! grep -q '^ssh ' "$T/actions" && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB4 PASSED" ]
expect "gates run: a gatebox setting that is not a host name is never passed to ssh" $?
out=$(GAUSS_GATEBOX=gatebox run gates result status 2>&1); [[ "$out" == *"gatebox: gatebox screens each request first"* ]]
expect "gates result status: names the gatebox when one is set" $?
# Several gatebox addresses (19 Nov: Talos dropped off its fixed LAN IP and every gate fell back to this Mac).
newgb() { g checkout -q --detach "$E"; echo "$1" >"$LIVE/backend/server.ts"; g commit -qam "$1"; g rev-parse HEAD; g checkout -q --detach "$E"; }
stub gbprobe 'echo "probe $1" >>"$ACTIONS"; [ "$1" = talos.local ]'
GB6=$(newgb gb6); (cd "$LIVE" && run gates enqueue "$GB6" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX="192.0.2.9 talos.local" GAUSS_GATEBOX_PROBE="$T/bin/gbprobe" GBRC=say1 run gates run 2>&1)
grep -q '^probe 192.0.2.9$' "$T/actions" && grep -q "^ssh .*-o HostKeyAlias=192.0.2.9 gate@talos.local Pallas117/Constellation $GB6 run=[0-9a-f]*\$" "$T/actions" \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4-7)" = "$GB6 FAILED on gatebox talos.local" ]
expect "gates run: the first gatebox address that answers is used, and its key is checked against the first address's" $?
GB7=$(newgb gb7); (cd "$LIVE" && run gates enqueue "$GB7" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX='talos.local -oProxyCommand=x' GBRC=say1 run gates run 2>&1)
[[ "$out" == *"gatebox: not a host name: -oProxyCommand=x"* ]] && ! grep -q '^ssh ' "$T/actions" && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB7 PASSED" ]
expect "gates run: one gatebox address that is not a host name keeps the whole list away from ssh" $?
# A gatebox that comes back within the wait is used instead of the local gates.
stub gbslow 'n=$(cat "$HOME/probes" 2>/dev/null || echo 0); echo $((n + 1)) >"$HOME/probes"; [ "$n" -ge 2 ]'
rm -f "$T/home/probes" "$WD/gates/gatebox.down"
GB8=$(newgb gb8); (cd "$LIVE" && run gates enqueue "$GB8" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_PROBE="$T/bin/gbslow" GAUSS_GATEBOX_WAIT_S=30 GAUSS_GATEBOX_POLL_S=1 GBRC=say1 run gates run 2>&1)
[[ "$out" == *"gatebox (gatebox) not answering; waiting up to 1 min"* ]] && [[ "$out" == *"gatebox answered at gatebox"* ]] \
  && grep -q "gate@gatebox Pallas117/Constellation $GB8 run=[0-9a-f]*\$" "$T/actions" && [ ! -f "$WD/gates/gatebox.down" ] \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB8 FAILED" ]
expect "gates run: a gatebox that answers again within the wait screens the commit (no local run)" $?
# One that stays off is waited for once; the next request gates here at once.
stub gbdown 'exit 1'
rm -f "$WD/gates/gatebox.down"
GB9=$(newgb gb9); (cd "$LIVE" && run gates enqueue "$GB9" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_PROBE="$T/bin/gbdown" GAUSS_GATEBOX_WAIT_S=2 GAUSS_GATEBOX_POLL_S=1 run gates run 2>&1)
[[ "$out" == *"did not answer in 1 min; gating here"* ]] && ! grep -q '^ssh ' "$T/actions" && [ -f "$WD/gates/gatebox.down" ] \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB9 PASSED" ]
expect "gates run: a gatebox that stays off is waited for once, then the gates run here" $?
GB10=$(newgb gb10); (cd "$LIVE" && run gates enqueue "$GB10" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_PROBE="$T/bin/gbdown" GAUSS_GATEBOX_WAIT_S=2 GAUSS_GATEBOX_POLL_S=1 run gates run 2>&1)
[[ "$out" == *"gatebox (gatebox) has not answered since"* ]] && [[ "$out" != *"waiting up to"* ]] && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$GB10 PASSED" ]
expect "gates run: during the same outage the next request does not wait again" $?
rm -f "$WD/gates/gatebox.down"
# Tailscale SSH "check" mode (8 Dec 2026): Talos answered on port 22 but every login asked for a browser approval;
# the gates fell back to the Mac, met its job guard, and the train stalled for hours. Now: WAITING, no Mac run, one text.
GB11=$(newgb gb11); (cd "$LIVE" && run gates enqueue "$GB11" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBRC=tscheck run gates run --once 2>&1)
grep -q "sha=$GB11" "$GQ"/*.req && [ "$(awk -v s="$GB11" '$2 == s' "$GR" | tail -1 | cut -d' ' -f4-9)" = "WAITING gatebox needs Tailscale SSH approval" ] \
  && ! grep -q '^heavy ' "$T/actions" && [ "$(grep -c 'Talos needs a Tailscale SSH approval' "$T/log")" = 1 ] && [[ "$out" == *"stays queued (no Mac run)"* ]]
expect "gates run: Tailscale SSH asking for an approval keeps the request queued as WAITING, with no Mac run and one text" $?
out=$(GAUSS_GATEBOX=gatebox GBRC=tscheck run gates run --once 2>&1)
[ "$(awk -v s="$GB11" '$2 == s && $4 == "WAITING"' "$GR" | wc -l | tr -d ' ')" = 1 ] && ! grep -q '^heavy ' "$T/actions" && grep -q "sha=$GB11" "$GQ"/*.req
expect "gates run: asking again while it still waits writes no second WAITING line" $?
! grep -rq tsk0link9 "$T/home" "$WD" "$T/log" && [[ "$out" != *tsk0link9* ]]
expect "gates run: the Tailscale check link is written nowhere (logs, results, events, texts)" $?
out=$(GAUSS_GATEBOX=gatebox GBRC=tscheck run gates box 2>&1); rc=$?
[ "$rc" = 3 ] && [[ "$out" == *"3 ssh     FAIL  Tailscale SSH on port 22 asks for an approval"* ]] && [[ "$out" != *tsk0link9* ]] && ! grep -q 'not restricted' "$T/log"
expect "gates box: names the Tailscale SSH approval at the ssh stage, without the link and without the urgent text" $?
# The link fixer, when installed, runs first (it may move the gatebox to :2222, or texts the approval link itself).
mkdir -p "$T/home/.local/bin"; printf '#!/bin/bash\necho "talos-link $*" >>"$ACTIONS"; echo "talos-link: no verified path"\n' >"$T/home/.local/bin/gauss-talos-link"
chmod +x "$T/home/.local/bin/gauss-talos-link"; GB12=$(newgb gb12); (cd "$LIVE" && run gates enqueue "$GB12" >/dev/null 2>&1)
GAUSS_GATEBOX=gatebox GBRC=tscheck run gates run --once >/dev/null 2>&1 # GB11 first in line: already WAITING
grep -q '^talos-link --apply --quiet$' "$T/actions" && ! grep -q '^heavy ' "$T/actions"
expect "gates run: on a Tailscale SSH approval the runner runs gauss-talos-link --apply --quiet first" $?
rm -f "$T/home/.local/bin/gauss-talos-link" "$(grep -l "sha=$GB12" "$GQ"/*.req)"
# gauss-talos-link then points the gatebox at Talos's own sshd on :2222: the same pin, under the first name.
out=$(GAUSS_GATEBOX=gatebox:2222 GBRC=say1 run gates run --once 2>&1)
grep -q "^ssh -i [^ ]* -p 2222 .*-o HostKeyAlias=gatebox gate@gatebox Pallas117/Constellation $GB11 run=[0-9a-f]*\$" "$T/actions" \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4-7)" = "$GB11 FAILED on gatebox gatebox:2222" ] && ! grep -q "sha=$GB11" "$GQ"/*.req 2>/dev/null
expect "gates run: a gatebox address with :2222 uses ssh -p 2222 and the first name's pinned key" $?
out=$(GAUSS_GATEBOX='gatebox:99999' GBRC=say1 run gates box 2>&1); [[ "$out" == *"not a host name: gatebox:99999"* ]]
expect "gates box: a port outside 1-65535 is refused before ssh" $?
g checkout -q --detach "$E"; echo h1 >"$LIVE/backend/server.ts"; g commit -qam h1; H1=$(g rev-parse HEAD)
echo h2 >"$LIVE/backend/server.ts"; g commit -qam h2; H2=$(g rev-parse HEAD); g checkout -q --detach "$E"
(cd "$LIVE" && run gates enqueue "$H1" >/dev/null 2>&1); out=$(cd "$LIVE" && run gates enqueue "$H2" 2>&1)
[[ "$out" == *"Superseded ${H1:0:7}"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ] && grep -q "sha=$H2" "$GQ"/*.req
expect "gates enqueue: a new head replaces its branch's older queued head" $?
rm -f "$GQ"/*.req
g update-ref refs/remotes/origin/main "$H1"
(cd "$LIVE" && run gates enqueue "$H1" >/dev/null 2>&1); (cd "$LIVE" && run gates enqueue "$H2" >/dev/null 2>&1)
[ "$(ls "$GQ" | grep -c '\.req$')" = 2 ]; expect "gates enqueue: a queued commit on origin/main is never superseded" $?
g update-ref -d refs/remotes/origin/main
rm -f "$GQ"/*.req
# Stacked PRs (2026-11-02, #210 on #158): the lower head is still its branch's head and must pass on its own.
g update-ref refs/heads/stack-low "$H1"; g update-ref refs/heads/stack-high "$H2"
(cd "$LIVE" && run gates enqueue "$H1" >/dev/null 2>&1); out=$(cd "$LIVE" && run gates enqueue "$H2" 2>&1)
[[ "$out" == *"Kept ${H1:0:7}: still the head of heads/stack-low"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 2 ]
expect "gates enqueue: a stacked PR's queued head stays queued when the PR above it is queued" $?
rm -f "$GQ"/*.req; g update-ref -d refs/heads/stack-low; g update-ref refs/remotes/origin/stack-low "$H1"
(cd "$LIVE" && run gates enqueue "$H1" >/dev/null 2>&1); (cd "$LIVE" && run gates enqueue "$H2" >/dev/null 2>&1)
[ "$(ls "$GQ" | grep -c '\.req$')" = 2 ]; expect "gates enqueue: a head only on origin (its worktree gone) still counts as a branch head" $?
rm -f "$GQ"/*.req; g update-ref -d refs/remotes/origin/stack-low; g update-ref -d refs/heads/stack-high
g update-ref refs/heads/topic "$H1"; g update-ref refs/remotes/origin/topic "$H1"
(cd "$LIVE" && run gates enqueue "$H1" >/dev/null 2>&1)
g update-ref refs/heads/topic "$H2" # the branch moved on here; origin still has the old head (not pushed yet)
out=$(cd "$LIVE" && run gates enqueue "$H2" 2>&1)
[[ "$out" == *"Superseded ${H1:0:7}"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ] && grep -q "sha=$H2" "$GQ"/*.req
expect "gates enqueue: a branch whose head moved still supersedes its old queued head, pushed or not" $?
g update-ref -d refs/heads/topic; g update-ref -d refs/remotes/origin/topic
rm -f "$GQ"/*.req
# The runner merges PRs, so it never runs a candidate's code (GAU-258, 2 Dec; before that 2026-11-03: an
# older branch's enqueue replaced the merge train's runner). A repo whose history carries the script: main M0
# then M1, a candidate N1 on top of M0 (not on main), C1 on top of N1, and an older branch O1; every commit's
# script differs. The runner's copy comes from git at the control revision: a pin on main, else origin/main.
RR="$T/runner-repo"; rr() { git -C "$RR" -c user.email=t@t -c user.name=t "$@"; }
rcommit() { cp "$SCRIPT" "$RR/scripts/ops/gauss-services.sh"; echo "# $1" >>"$RR/scripts/ops/gauss-services.sh"; rr add -A; rr commit -qm "$1"; rr rev-parse HEAD; }
git init -q "$RR"; mkdir -p "$RR/scripts/ops"
O1=$(rcommit o1); M0=$(rcommit m0); N1=$(rcommit n1); C1=$(rcommit c1); rr checkout -q --detach "$M0"; M1=$(rcommit m1)
rr update-ref refs/remotes/origin/main "$M0"
for x in M0 N1 C1 O1 M1; do rr worktree add -q --detach "$T/rr-$x" "${!x}"; done
runner_from() { (cd "$LIVE" && SCRIPT="$T/rr-$1/scripts/ops/gauss-services.sh" run gates enqueue "$H1" 2>&1); }
in_rr() { local at=$1; shift; (cd "$LIVE" && SCRIPT="$T/rr-$at/scripts/ops/gauss-services.sh" run "$@" 2>&1); }
runs() { [ "$(git -C "$RR" show "${!1}:scripts/ops/gauss-services.sh" | shasum)" = "$(shasum <"$WD/gates/runner.sh")" ] && grep -qx "sha=${!1}" "$WD/gates/runner.src"; }
sleep 30 & LIVE_RUNNER=$!; mkdir -p "$WD/gates/runner"; echo "$LIVE_RUNNER" >"$WD/gates/runner/pid"; echo old >"$WD/gates/runner.sh"; rm -f "$WD/gates/runner.src"
out=$(runner_from N1); kill "$LIVE_RUNNER" 2>/dev/null; wait "$LIVE_RUNNER" 2>/dev/null
[[ "$out" == *"working (pid $LIVE_RUNNER)"* ]] && runs M0
expect "gates runner: a candidate's enqueue installs origin/main's script from git, not its own (even while a runner works)" $?
rm -rf "$WD/gates/runner" "$GQ"/*.req
echo "# edited" >>"$T/rr-M0/scripts/ops/gauss-services.sh"; rm -f "$WD/gates/runner.src"; runner_from M0 >/dev/null; runs M0
expect "gates runner: uncommitted edits in the enqueuing checkout never reach the runner" $?
git -C "$T/rr-M0" checkout -q -- scripts/ops/gauss-services.sh
runner_from C1 >/dev/null; runs M0; expect "gates runner: a checkout that contains the runner's commit still can't install its own script" $?
git -C "$RR" show "$N1:scripts/ops/gauss-services.sh" >"$WD/gates/runner.sh"
printf 'sha=%s\nblob=%s\n' "$N1" "$(git -C "$RR" rev-parse "$N1:scripts/ops/gauss-services.sh")" >"$WD/gates/runner.src"
out=$(runner_from O1); runs M0 && [[ "$out" == *"now runs ${M0:0:7} (was ${N1:0:7})"* ]]
expect "gates runner: a runner from a commit not on main is replaced by main's" $?
rr update-ref refs/remotes/origin/main "$M1"; runner_from O1 >/dev/null; runs M1; expect "gates runner: follows origin/main forward" $?
rr update-ref refs/remotes/origin/main "$M0"; out=$(runner_from O1); runs M1 && [[ "$out" == *"Runner kept: it runs ${M1:0:7} (on main), newer than this checkout's origin/main ${M0:0:7}"* ]]
expect "gates runner: a stale origin/main never rolls the runner back" $?
rr update-ref refs/remotes/origin/main "$M1"
out=$(in_rr M1 gates pin "$N1"); [ ! -f "$WD/gates/control.pin" ] && [[ "$out" == *"Refused: ${N1:0:7} is not on origin/main"* ]]
expect "gates pin: refuses a commit that is not on origin/main" $?
out=$(in_rr M1 gates pin "$M0"); [[ "$out" == *"Pinned the gate runner to ${M0:0:7}"* ]] && runner_from C1 >/dev/null && runs M0
expect "gates pin: the runner runs the pinned reviewed commit, even behind origin/main" $?
out=$(run gates result status); [[ "$out" == *"runner code: ${M0:0:7} (from $T/rr-C1/scripts/ops)"* ]] && [[ "$out" == *"gate runner pinned to $M0"* ]]
expect "gates result status: names the runner's commit and its pin" $?
printf 'sha=%s\n' "$N1" >"$WD/gates/control.pin"; out=$(runner_from C1); runs M0 && [[ "$out" == *"pin ${N1:0:7} is not on origin/main here: not refreshing"* ]]
expect "gates runner: a pin edited by hand to a commit off main is not installed" $?
in_rr M1 gates pin --clear >/dev/null; runner_from O1 >/dev/null; runs M1; expect "gates pin --clear: the runner follows origin/main again" $?
echo "# by hand" >>"$WD/gates/runner.sh"; runner_from O1 >/dev/null; runs M1
expect "gates runner: a runner.sh changed by hand is replaced with the control revision's" $?
# Review of #386 (3 Dec): a pin may never name code older than the runner-pin change itself (the floor), and a
# repo that lacks the runner's commit keeps the runner rather than guessing which is newer.
out=$(PINFLOOR="$M1" in_rr M1 gates pin "$M0"); [ ! -f "$WD/gates/control.pin" ] && [[ "$out" == *"Refused: ${M0:0:7} is older than the runner-pin code"* ]]
expect "gates pin: refuses a commit on main that is older than the runner-pin code (floor)" $?
printf 'sha=%s\n' "$M0" >"$WD/gates/control.pin"; out=$(PINFLOOR="$M1" runner_from O1); runs M1 && [[ "$out" == *"pin ${M0:0:7} is older than the runner-pin code"* ]]
expect "gates runner: a pin edited by hand to a commit below the floor is not installed" $?
rm -f "$WD/gates/control.pin"
printf 'sha=%s\nblob=%s\nctl=1\n' "1111111111111111111111111111111111111111" "$(git hash-object --no-filters "$WD/gates/runner.sh")" >"$WD/gates/runner.src"
before=$(shasum <"$WD/gates/runner.sh"); out=$(runner_from O1)
[ "$(shasum <"$WD/gates/runner.sh")" = "$before" ] && [[ "$out" == *"Runner kept: it runs 1111111, which this checkout's repo doesn't have"* ]]
expect "gates runner: a repo without the runner's commit keeps the runner (no guessing backwards)" $?
rm -f "$WD/gates/runner.src"; runner_from O1 >/dev/null; runs M1; expect "gates runner: after that, a described copy is installed again" $?
rm -f "$GQ"/*.req
n=$(wc -l <"$GR"); out=$(run gates run-one "$GQ/withdrawn.req" 2>&1); [ $? = 0 ] && [[ "$out" == *"withdrawn"* ]] && [ "$(wc -l <"$GR")" = "$n" ]
expect "gates run-one: a request withdrawn while waiting is skipped, with no result line" $?
touch "$SW/stray"; out=$(run gates enqueue "$SW" 2>&1); [ $? != 0 ] && [[ "$out" == *"uncommitted or untracked"* ]]; expect "gates enqueue refuses a dirty checkout" $?
rm -f "$SW/stray"
out=$(run gates result status); [[ "$out" == *"runner: not running"*"queue: empty"* ]]; expect "gates result status: runner, queue and recent results" $?

# pipefail lint (2026-11-02): under `set -o pipefail` a reader that quits early (grep -q, head -1,
# awk ... exit) can kill the writer with SIGPIPE, making the pipeline fail at random: alive-beacon
# died hourly for 3 days this way. Use grep -c >/dev/null, grep -m1, sed '...;q' or awk without exit.
early=$(cd "$(dirname "$SCRIPT")/../.." && for f in $(grep -rl 'pipefail' scripts --include='*.sh'); do
  grep -nE '\|[[:space:]]*grep -q|\|[[:space:]]*head -(n[[:space:]]*)?1([^0-9]|$)|\|[[:space:]]*awk [^|]*[{;][[:space:]]*exit[[:space:]]*[;}]' "$f" | sed "s|^|$f:|"
done)
[ -z "$early" ]; expect "pipefail scripts have no early-quitting pipe readers${early:+: $early}" $?
# BSD-only command lint (2 Dec 2026, GAU-270): Talos (Kali, GNU tools) runs the same scripts as the Mac.
# `stat -f`, `date -r <epoch>`, `date -v`, `sed -i ''` and `mktemp -t` are BSD forms; GNU accepts some with
# another meaning (stat -f = filesystem info, date -r = a FILE's date) or fails (mktemp -t needs XXXXXX).
# A line passes when it is a comment, carries a GNU form or a --version probe (a guarded fallback), or says
# `# bsd-ok: <reason>`. Whole files that are Mac-only or probe once are allow-listed here, each with a reason.
bsd_allow='scripts/ops/gauss-services.sh|probes GNU vs BSD once at the top (f_size, epoch_date, sed_i)
scripts/ops/gauss-services.test.sh|holds this lint, and the ago helper probes date --version
tools/argo/install.sh|macOS LaunchAgent installer (Mac-only by design)'
bsd_pat='stat -f|date -r [^ ]|date -v|sed -i ?(""|'"''"')|mktemp (-d )?-t( |$)'
bsd=$(cd "$(dirname "$SCRIPT")/../.." && for f in $(find scripts tools/argo -maxdepth 4 -name '*.sh' | sort -u); do
  [[ "$f" == tools/argo/*/* ]] && continue
  [ "$(printf '%s\n' "$bsd_allow" | grep -c "^$f|")" != 0 ] && continue
  grep -nE "$bsd_pat" "$f" | grep -vE '^[0-9]+:[[:space:]]*#|stat -c|date -d|--version|bsd-ok:' | sed "s|^|$f:|"
done)
[ -z "$bsd" ]; expect "scripts use no unguarded BSD-only commands (stat -f, date -r/-v, sed -i '', mktemp -t)${bsd:+: $bsd}" $?
# The lint must see a violation (guards against a pattern that silently matches nothing).
[ "$(printf '%s\n' "x=\$(stat -f %z f)" "d=\$(mktemp -t foo)" | grep -cE "$bsd_pat")" = 2 ]
expect "BSD-only lint pattern matches stat -f and mktemp -t" $?
# Merge train: sync/gate behavior remains; automatic merges are held until server-side
# current-base and tested-tree enforcement is available. GitHub is always a local stub.
train_held() { # train_held <pr> <sha>: preserve the pass, never call the unsafe merge API
  grep -q "^[^ ]* $2 [^ ]* HELD passed, not merged: server-side current-base and tested-tree enforcement required" "$GR" \
    && ! grep -q "gh merge $1 " "$T/actions"
}
ORIGIN="$T/origin.git"; git init -q --bare "$ORIGIN"; g remote add origin "$ORIGIN"
git config --file "$T/home/.gitconfig" user.name train-test; git config --file "$T/home/.gitconfig" user.email t@t
GHD="$T/gh"; mkdir -p "$GHD"
echo '{"author":{"login":"Pallas117"},"isCrossRepository":false}' >"$GHD/who-default"
cat >"$T/bin/gh" <<GHSTUB
#!/bin/bash
# pr<N> holds "state branch base draft merge-state"; the head is whatever origin has for the branch
case "\$1 \$2" in
  "pr view") if [[ " \$* " == *" author,isCrossRepository "* ]]; then # VC-003: the caller's own -q runs on pr<N>.who (JSON), else an own non-fork PR
      q=; prev=; for x in "\$@"; do case "\$prev" in -q|--jq) q=\$x ;; esac; prev=\$x; done
      f="$GHD/pr\$3.who"; [ -f "\$f" ] || f="$GHD/who-default"; jq -r "\$q" "\$f"; exit; fi
    if [[ " \$* " == *" --json body "* ]]; then cat "$GHD/pr\$3.body" 2>/dev/null; exit 0; fi # GAU-370: the PR description
    if [[ " \$* " == *" --json headRefOid "* ]]; then read -r st br _ <"$GHD/pr\$3" || exit 1; git --git-dir="$ORIGIN" rev-parse "refs/heads/\$br"; exit; fi # 11 Dec: enqueue --pr N
    read -r st br base dr ms <"$GHD/pr\$3" || exit 1
    echo "\$st \$(git --git-dir="$ORIGIN" rev-parse "refs/heads/\$br") \$br \$base \$dr \$ms" ;;
  "pr merge") echo "gh merge \$3 \${@: -1}" >>"\$ACTIONS"; echo "gh merge-args \$*" >>"\$ACTIONS"
    [ ! -f "$GHD/merge-refused" ] || { echo "Required status check \"gauss/gates\" is expected." >&2; exit 1; }; exit \${GHMERGEFAIL:-0} ;;
  "pr list") base=\$(printf '%s\n' "\$@" | grep -A1 -x -- --base | tail -1)
    if [ -n "\$base" ]; then cat "$GHD/children-\$base" 2>/dev/null; else cat "$GHD/open" 2>/dev/null; fi ;;
  "pr edit") echo "gh retarget \$3" >>"\$ACTIONS" ;;
  "api -X") # GAU-256 commit statuses: "<sha> <state> <context> <description>" per post; api-down = no network
    [ ! -f "$GHD/api-down" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
    st=; ctx=; desc=; for x in "\$@"; do case "\$x" in state=*) st=\${x#state=} ;; context=*) ctx=\${x#context=} ;; description=*) desc=\${x#description=} ;; esac; done
    echo "\${4##*/} \$st \$ctx \$desc|\$4" >>"$GHD/statuses" ;;
  "api repos/"*/rules/branches/main|"api repos/"*/rulesets/*) # GAU-256: the caller's own --jq runs on a JSON fixture; none = offline
    q=; prev=; for x in "\$@"; do [ "\$prev" = --jq ] && q=\$x; prev=\$x; done
    case "\$2" in */rules/branches/main) f="$GHD/rules.json" ;; *) f="$GHD/ruleset.json" ;; esac
    [ -f "\$f" ] || { echo "error connecting to api.github.com" >&2; exit 1; }; jq -r "\$q" "\$f" ;;
  *) exit 1 ;;
esac
GHSTUB
chmod +x "$T/bin/gh"
prevhead=$(g rev-parse HEAD)
tc() { g checkout -q --detach "$1"; shift; while [ $# -gt 1 ]; do mkdir -p "$LIVE/$(dirname "$1")"; echo "$2" >"$LIVE/$1"; g add "$1"; shift 2; done; g commit -qm train; g rev-parse HEAD; }
M1=$(tc "$E" main.txt main-1)
P1=$(tc "$E" feature.txt f1)                       # behind main, merges cleanly
P2=$(tc "$M1" backend/auth-extra.ts x)             # contains main, touches auth
P3=$(tc "$E" main.txt mine)                        # conflicts with main
P4=$(tc "$M1" feature4.txt f4)                     # its PR has moved on to P4b
P4b=$(tc "$P4" feature4.txt f4b)
g push -q origin "$M1:refs/heads/main" "$P1:refs/heads/train" "$P2:refs/heads/auth-pr" "$P3:refs/heads/clash" "$P4b:refs/heads/moved" && g fetch -q origin
echo "OPEN train main false CLEAN" >"$GHD/pr7"; echo 8 >"$GHD/children-train"
echo "OPEN auth-pr main false CLEAN" >"$GHD/pr9"
echo "OPEN clash main false CLEAN" >"$GHD/pr11"
echo "OPEN moved main false CLEAN" >"$GHD/pr12"
out=$(cd "$LIVE" && run gates enqueue "$P1" --pr x 2>&1); [ $? = 2 ] && [[ "$out" == *"--pr <number>"* ]] && [ -z "$(ls "$GQ")" ]
expect "train: enqueue --pr needs a PR number" $?
for x in "$P1 7" "$P2 9" "$P3 11" "$P4 12"; do set -- $x; (cd "$LIVE" && run gates enqueue "$1" --pr "$2" >/dev/null 2>&1); done
grep -qx "pr=7" "$GQ"/*-"$(tree_of "$P1")".req; expect "train: enqueue --pr records the PR in the request" $?
mkdir -p "$T/trtmp"; out=$(TRTMP="$T/trtmp" run gates run 2>&1)
N1=$(git --git-dir="$ORIGIN" rev-parse refs/heads/train)
[ "$N1" != "$P1" ] && git --git-dir="$ORIGIN" merge-base --is-ancestor "$M1" "$N1" && [ "$(git --git-dir="$ORIGIN" rev-parse "$N1^1")" = "$P1" ] \
  && grep -q "^[^ ]* $P1 [^ ]* MOVED merged main into PR #7" "$GR" && grep -q "^[^ ]* $N1 [^ ]* PASSED" "$GR"
expect "train: a head behind main gets main merged in (pushed, no force) and the merge is what gets gated" $?
train_held 7 "$N1" && ! grep -q "gh retarget" "$T/actions"
expect "train: after a pass the exact head is held for server enforcement; children stay put" $?
grep -q "^[^ ]* $P2 [^ ]* PASSED" "$GR" && grep -q "^[^ ]* $P2 [^ ]* HELD passed, not merged: touches backend/auth-extra.ts" "$GR" && ! grep -q "gh merge 9" "$T/actions"
expect "train: a PR touching auth passes but waits for Josh" $?
grep -q "^[^ ]* $P3 [^ ]* CONFLICT PR #11" "$GR" && ! grep -q " $P3 [^ ]* PASSED" "$GR" && [ "$(git --git-dir="$ORIGIN" rev-parse refs/heads/clash)" = "$P3" ] \
  && [[ " $(alerts) " == *" train-11 "* ]]
expect "train: a conflict with main is left alone, not gated, and texted" $?
grep -q "^[^ ]* $P4 [^ ]* SKIPPED PR #12 moved on to ${P4b:0:7}" "$GR" && ! grep -q " $P4 [^ ]* PASSED" "$GR"
expect "train: a request whose PR moved on is dropped without a run" $?
out=$(cd "$LIVE" && run gates result "$N1"); [ $? = 0 ] && [[ "$out" == *HELD* ]]; expect "train: gates result keeps a held run as a gate pass" $?
[ -z "$(ls "$GQ")" ] && [ -z "$(g worktree list | grep gauss-train)" ]; expect "train: queue drained, scratch worktrees removed" $?
# 15 Dec: the scratch folder around each merge worktree was left behind (980 empty dirs on Talos, 349 on judith).
[ -z "$(ls -A "$T/trtmp")" ]; expect "train: no empty gauss-train scratch folders left behind" $?
# GAU-256: train requests carry a gauss/gates commit status on the exact sha; plain requests post nothing.
st_of() { grep "^$1 " "$GHD/statuses" 2>/dev/null | cut -d' ' -f2-3 | tr '\n' ' '; } # st_of <sha>: "state context ..." in order
[[ "$(st_of "$P1")" == "pending gauss/gates "* ]] && grep -q "^$P1 pending gauss/gates queued for the gates (tree $(tree_of "$P1" | cut -c1-7))|repos/Pallas117/Constellation/statuses/$P1$" "$GHD/statuses"
expect "train status: enqueue --pr posts pending (gauss/gates) on the queued sha" $?
grep -q "^$N1 success gauss/gates tree $(tree_of "$N1" | cut -c1-7) passed: npm test, quality:full, build, ops|repos/Pallas117/Constellation/statuses/$N1$" "$GHD/statuses"
expect "train status: a pass posts success on the gated head, naming its tree" $?
! grep -q "^$P3 \(success\|failure\)" "$GHD/statuses" && ! grep -q "^$P4 \(success\|failure\)" "$GHD/statuses"
expect "train status: requests that were never gated post no verdict" $?
echo "OPEN train main true CLEAN" >"$GHD/pr13"; git --git-dir="$ORIGIN" update-ref refs/heads/train "$N1"
# 25 Nov: a draft can't merge, so it is not gated: one SKIPPED line, no run, no note, no push; a plain sha enqueue still gates.
P5=$(tc "$N1" f5.txt x); g push -q origin "$P5:refs/heads/train"; echo "OPEN train main true CLEAN" >"$GHD/pr13"
n=$(grep -c "PASSED" "$GR"); (cd "$LIVE" && run gates enqueue "$P5" --pr 13 >/dev/null 2>&1); run gates run >/dev/null 2>&1
[ "$(grep -c "PASSED" "$GR")" = "$n" ] && [ -z "$(ls "$GQ")" ] && [ ! -e "$WD/gates/held/13" ] && [ "$(git --git-dir="$ORIGIN" rev-parse refs/heads/train)" = "$P5" ] \
  && [ "$(grep -c "^[^ ]* $P5 [^ ]* SKIPPED draft: mark the PR ready to gate it$" "$GR")" = 1 ]
expect "train: a draft is not gated: one SKIPPED line, nothing run or pushed" $?
(cd "$LIVE" && run gates enqueue "$P5" >/dev/null 2>&1); run gates run >/dev/null 2>&1
grep -q "^[^ ]* $P5 [^ ]* PASSED" "$GR"; expect "train: a plain sha enqueue (no PR) of the same commit is still gated" $?
! grep -q "^$P5 \(success\|failure\)" "$GHD/statuses"; expect "train status: a plain request (no --pr) posts no commit status" $?
echo "OPEN train main false BLOCKED" >"$GHD/pr13"
(cd "$LIVE" && run gates enqueue "$P5" --pr 13 >/dev/null 2>&1); run gates run >/dev/null 2>&1
grep -q "^[^ ]* $P5 [^ ]* HELD passed, not merged: GitHub says BLOCKED" "$GR"; expect "train: a ready PR that GitHub won't merge passes but is held" $?
P6=$(tc "$N1" f6.txt y); printf 'sha=%s\ntree=%s\nrepo=%s\nqueued=%s\nby=t\npr=7\n' "$P6" "$(tree_of "$P6")" "$(g rev-parse --absolute-git-dir)" "$(date +%s)" \
  >"$GQ/1.000000-$(tree_of "$P1").req" # what train_sync leaves: moved to P6, still named after P1's tree
out=$(cd "$LIVE" && run gates result "$P6" 2>&1); rc=$?
[ $rc = 3 ] && [[ "$out" == QUEUED* ]] && [[ "$(cd "$LIVE" && run gates enqueue "$P6" 2>&1)" == *"Already queued"* ]] && [ "$(ls "$GQ" | wc -l | tr -d ' ')" = 1 ]
expect "train: a request moved to the merged head is found by its tree (gates result says queued; no second request)" $?
rm -f "$GQ"/*.req
# 4 Nov: a train head that already passed (held as a draft) and is then marked ready merges without a
# second run when it still contains main; when main has moved past it, it is queued to sync and re-gate.
: >"$T/actions"; echo "OPEN train main false CLEAN" >"$GHD/pr13"; git --git-dir="$ORIGIN" update-ref refs/heads/train "$P5"
out=$(cd "$LIVE" && run gates enqueue "$P5" --pr 13 2>&1)
train_held 13 "$P5" && [[ "$out" == *"Not merged:"* ]] && [ -z "$(ls "$GQ")" ]
expect "train: an already-passed head is held on re-enqueue without a second run" $?
M2=$(tc "$M1" main.txt main-2); g push -q origin "$M2:refs/heads/main" && g fetch -q origin; : >"$T/actions"
out=$(cd "$LIVE" && run gates enqueue "$P5" --pr 13 2>&1)
[[ "$out" == *"main has moved past it: queueing"* ]] && [ "$(ls "$GQ" | grep -c '\.req$')" = 1 ] && ! grep -q "gh merge" "$T/actions"
expect "train: an already-passed head that main moved past is queued to sync, not merged" $?
# 18 Nov: gates result showed only QUEUED for a re-queued commit, hiding the verdict it already had.
out=$(cd "$LIVE" && run gates result "$P5" 2>&1); rc=$?
[ $rc = 3 ] && [[ "$(sed -n 1p <<<"$out")" =~ ^earlier:\ [^\ ]+\ $P5\ [^\ ]+\ (PASSED|HELD|MERGED|SKIPPED) ]] && [[ "$(tail -1 <<<"$out")" == QUEUED* ]]
expect "gates result: a re-queued commit shows its earlier verdict first, QUEUED last" $?
# 11 Dec: no hand-typed shas (five 'Unknown commit' stalls on 9-10 Dec, typed in the wrong directory or
# from memory): --pr N alone queues the PR's head from GitHub; a typed sha that isn't the head is warned
# about; a shell outside the repo still finds the commit; an unknown one says what to run instead.
qsave=$(mktemp -d); mv "$GQ"/*.req "$qsave"/ 2>/dev/null
out=$(cd "$LIVE" && run gates enqueue --pr 13 2>&1)
[[ "$out" == *"PR #13 head on GitHub: ${P5:0:12}"* ]] && grep -qx "sha=$P5" "$GQ"/*.req
expect "gates enqueue --pr N with no commit queues the PR's head from GitHub" $?
rm -f "$GQ"/*.req; out=$(cd "$LIVE" && run gates enqueue "$N1" --pr 13 2>&1)
[[ "$out" == *"warning: ${N1:0:7} is not PR #13's head on GitHub (${P5:0:7})"* ]]
expect "gates enqueue warns when the typed commit is not the PR's head" $?
rm -f "$GQ"/*.req; out=$(cd "$T/home" && run gates enqueue "${P5:0:9}" --pr 13 2>&1)
grep -qx "sha=$P5" "$GQ"/*.req; expect "gates enqueue finds a short sha from outside the repo (live checkout)" $?
out=$(cd "$LIVE" && run gates enqueue 0123456789abcdef --pr 13 2>&1); rc=$?
[ $rc != 0 ] && [[ "$out" == *"Unknown commit '0123456789abcdef'"* ]] && [[ "$out" == *"gates enqueue --pr N"* ]]
expect "gates enqueue: an unknown commit says to pass the checkout or --pr N" $?
rm -f "$GQ"/*.req; mv "$qsave"/*.req "$GQ"/ 2>/dev/null; rmdir "$qsave" 2>/dev/null
# 12 Nov: the runner dropped such a request as SKIPPED (its tree had passed) before the train step,
# so the PR never landed. It must merge main in, gate the new head and merge it.
: >"$T/actions"; run gates run >/dev/null 2>&1; N5=$(git --git-dir="$ORIGIN" rev-parse refs/heads/train)
[ "$N5" != "$P5" ] && grep -q "^[^ ]* $P5 [^ ]* MOVED merged main into PR #13" "$GR" && train_held 13 "$N5" \
  && ! grep -q "^[^ ]* $P5 [^ ]* SKIPPED already passed: PASSED" <(tail -3 "$GR") && [ -z "$(ls "$GQ")" ]
expect "train: the runner syncs and gates an already-passed head, then holds its merge" $?
rm -f "$GQ"/*.req
# Merge-only trust (GAU-239): with GAUSS_GATEBOX_TRUST=merge a train request the gatebox passed on its
# exact head runs only test:ops here, as a small job, and may merge; it never writes a deploy record.
gbt() { GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_TRUST=merge "$@"; }
mo() { g push -q origin "$1:refs/heads/$2" && g fetch -q origin; echo "OPEN $2 main false CLEAN" >"$GHD/pr$3"; (cd "$LIVE" && run gates enqueue "$1" --pr "$3" >/dev/null 2>&1); }
Q1=$(tc "$M2" q1.txt q1); mo "$Q1" gb-ok 21
out=$(GBRC=say0 gbt run gates run 2>&1)
grep -q "^[^ ]* $Q1 [^ ]* PASSED merge only, no deploy record: gatebox gatebox passed ${Q1:0:7} .*test:ops 99 passed, 0 failed" "$GR" \
  && train_held 21 "$Q1" && [ -z "$(ls "$GQ")" ]
expect "merge only: a train head the gatebox passed is held after the ops tests here" $?
grep -q "^heavy --wait [0-9]* --max-level 2 --name gates-ops .* gates run-one .* --gatebox-passed $Q1\$" "$T/actions" && ! grep -q -- "--name gates " "$T/actions"
expect "merge only: the ops tests run as a small job (may start on battery), not as the full gate" $?
[ ! -f "$WD/gates/$(tree_of "$Q1").json" ] && [ ! -f "$WD/gates/runs/$Q1.install.log" ] && [ -f "$WD/gates/runs/$Q1.ops.log" ]
expect "merge only: no deploy record is written and nothing is installed" $?
Q2=$(tc "$M1" q2.txt q2); mo "$Q2" gb-behind 22
out=$(GBRC=say0 gbt run gates run 2>&1); N2=$(git --git-dir="$ORIGIN" rev-parse refs/heads/gb-behind)
[ "$N2" != "$Q2" ] && git --git-dir="$ORIGIN" merge-base --is-ancestor "$M2" "$N2" && grep -q "^ssh .*gate@gatebox Pallas117/Constellation $N2 run=[0-9a-f]*\$" "$T/actions" \
  && ! grep -q "^ssh .* $Q2\$" "$T/actions" && grep -q "^[^ ]* $N2 [^ ]* PASSED merge only" "$GR" && train_held 22 "$N2"
expect "merge only: main is merged in first, and the gatebox screens the head that lands" $?
Q3=$(tc "$M2" q3.txt q3); mo "$Q3" gb-opsfail 23
out=$(GBRC=say0 GATEFAIL=test:ops gbt run gates run 2>&1)
grep -q "^[^ ]* $Q3 [^ ]* FAILED test:ops here (exit 1" "$GR" && ! grep -q "gh merge 23" "$T/actions" && [ -z "$(ls "$GQ")" ]
expect "merge only: failing ops tests here fail the request; nothing is merged" $?
Q4=$(tc "$M2" q4.txt q4); mo "$Q4" gb-anon 24
out=$(GBRC=anon0 gbt run gates run 2>&1)
[[ "$out" == *"without naming the commit"* ]] && grep -q "^heavy --wait [0-9]* --name gates " "$T/actions" && ! grep -q "merge only" <<<"$(grep " $Q4 " "$GR")" \
  && [ -f "$WD/gates/$(tree_of "$Q4").json" ] && train_held 24 "$Q4"
expect "merge only: a gatebox pass that does not name the commit gets the full gates here" $?
Q5=$(tc "$M2" q5.txt q5); mo "$Q5" gb-down 25
out=$(GBRC=255 gbt run gates run 2>&1)
grep -q "^heavy --wait [0-9]* --name gates " "$T/actions" && [ -f "$WD/gates/$(tree_of "$Q5").json" ] && train_held 25 "$Q5"
expect "merge only: an unreachable gatebox falls back to the full gates here" $?
Q6=$(tc "$M2" backend/auth-more.ts x); mo "$Q6" gb-auth 26
out=$(GBRC=say0 gbt run gates run 2>&1)
grep -q "^[^ ]* $Q6 [^ ]* HELD passed, not merged: touches backend/auth-more.ts" "$GR" && ! grep -q "gh merge 26" "$T/actions"
expect "merge only: the train's hold rules still apply (auth waits for Josh)" $?
Q7=$(tc "$M2" q7.txt q7); (cd "$LIVE" && run gates enqueue "$Q7" >/dev/null 2>&1)
out=$(GBRC=say0 gbt run gates run 2>&1)
grep -q "^heavy --wait [0-9]* --name gates " "$T/actions" && [ -f "$WD/gates/$(tree_of "$Q7").json" ] && ! grep -q " $Q7 [^ ]* PASSED merge only" "$GR"
expect "merge only: a request without --pr (a deploy record) always gets the full gates here" $?
Q8=$(tc "$M2" q8.txt q8); mo "$Q8" gb-moved 27; req=$(ls "$GQ"/*.req)
gbt run gates run-one "$req" --gatebox-passed "$Q7" >/dev/null 2>&1; rc=$?
[ $rc = 77 ] && [ -f "$req" ] && ! grep -q " $Q8 " "$GR"
expect "merge only: a pass for another commit is never used; the request stays queued to be screened again" $?
rm -f "$GQ"/*.req
Q9=$(tc "$M2" q9.txt q9); mo "$Q9" gb-off 28
out=$(GAUSS_GATEBOX=gatebox GBRC=say0 run gates run 2>&1)
grep -q "^heavy --wait [0-9]* --name gates " "$T/actions" && [ -f "$WD/gates/$(tree_of "$Q9").json" ] && ! grep -q " $Q9 [^ ]* PASSED merge only" "$GR"
expect "merge only: off by default; a gatebox pass alone still gets the full gates here" $?
out=$(gbt run gates result status 2>&1); [[ "$out" == *"a pass supplies merge-only evidence after the ops tests here (no deploy record)"* ]]
expect "gates result status: says when a gatebox pass is trusted for merging" $?
# Ops tests on the gatebox too (GAU-239, 25 Nov): with "ops" a merge-only request asks for them there; only a
# pass that names the commit with 0 failed skips the ops step here (and its wait for memory).
gbo() { GAUSS_GATEBOX_OPS=ops gbt "$@"; }
O1=$(tc "$M2" o1.txt o1); mo "$O1" gbo-ok 71
out=$(GBRC=say0 GBOPS=pass gbo run gates run 2>&1)
grep -q "^ssh .*gate@gatebox Pallas117/Constellation $O1 ops run=[0-9a-f]*\$" "$T/actions" && ! grep -q '^heavy ' "$T/actions" && [ ! -f "$WD/gates/runs/$O1.ops.log" ] \
  && grep -q "^[^ ]* $O1 [^ ]* PASSED merge only, no deploy record: gatebox gatebox passed ${O1:0:7} (npm ci, test, quality:full, build, test:ops 7 passed, 0 failed); nothing ran here" "$GR" \
  && train_held 71 "$O1" && [ ! -f "$WD/gates/$(tree_of "$O1").json" ] && [ -z "$(ls "$GQ")" ]
expect "gatebox ops: a gatebox pass is held with nothing run here (no deploy record)" $?
ok=0; for case in skip anon other none; do
  Ox=$(tc "$M2" "ox-$case.txt" "ox-$case"); mo "$Ox" "gbo-$case" 72
  out=$(GBRC=say0 GBOPS=$([ "$case" = none ] || echo "$case") gbo run gates run 2>&1)
  grep -q "^heavy --wait [0-9]* --max-level 2 --name gates-ops .* --gatebox-passed $Ox\$" "$T/actions" && [[ "$out" == *"gatebox ops tests: "*"; ops tests here"* ]] \
    && grep -q "^[^ ]* $Ox [^ ]* PASSED merge only, no deploy record: .*; here test:ops 99 passed, 0 failed" "$GR" || { echo "  case $case"; ok=1; }
done; [ $ok = 0 ]
expect "gatebox ops: a missing tool, no commit or another commit named, or an older gauss-gate-run: the ops tests run here" $?
# VS-001 (3 Dec 2026): a gatebox ops failure is the PR's own failure: FAILED with the gatebox log, never run here as josh.
Of=$(tc "$M2" ox-fail.txt ox-fail); mo "$Of" gbo-fail 72
out=$(GBRC=say0 GBOPS=fail gbo run gates run 2>&1)
grep -q "^[^ ]* $Of [^ ]* FAILED test:ops on gatebox gatebox: ops rc=1 in 60 s on $Of (6 passed, 1 failed).*; nothing ran here; log .*/gatebox-${Of:0:12}.log\$" "$GR" \
  && ! grep -q '^heavy ' "$T/actions" && [ ! -f "$WD/gates/runs/$Of.ops.log" ] && ! grep -q "run-one" "$T/actions" && ! grep -q "gh merge 72" "$T/actions" \
  && [ ! -f "$WD/gates/$(tree_of "$Of").json" ] && [ -z "$(ls "$GQ")" ] && [[ "$out" != *"; ops tests here"* ]]
expect "gatebox ops: a failure there is FAILED with the gatebox log, and the PR's code never runs here (VS-001)" $?
# The ops step is seven suites: a failure names the suite that failed, not only the first suite's count.
eval "$(sed -n '/^gatebox_ops_failed() {/,/^}/p' "$SCRIPT")"
sh40=$(printf 'a%.0s' {1..40})
printf '%s\n' "gauss-services: 465 passed, 0 failed" "auth-backup tests: 56 passed, 0 failed" "backup-all: 59 passed, 1 failed" "ops rc=1 in 265 s on $sh40" >"$T/ops-late.log"
[ "$(gatebox_ops_failed "$sh40" "$T/ops-late.log")" = "ops rc=1 in 265 s on $sh40 (backup-all: 59 passed, 1 failed)" ]; expect "gatebox ops: a later suite's failure is named" $?
printf '%s\n' "gauss-services: 465 passed, 0 failed" "auth-backup tests: 56 passed, 0 failed" "ops rc=1 in 265 s on $sh40" >"$T/ops-late.log"
[ "$(gatebox_ops_failed "$sh40" "$T/ops-late.log")" = "ops rc=1 in 265 s on $sh40 (failed after auth-backup tests: 56 passed, 0 failed)" ]; expect "gatebox ops: a suite that died without a count is placed after the last one that finished" $?
Ofb=$(tc "$M2" ox-fb.txt ox-fb); mo "$Ofb" gbo-fb 72
out=$(GAUSS_OPS_MAC_FALLBACK=1 GBRC=say0 GBOPS=fail gbo run gates run 2>&1)
grep -q "^heavy --wait [0-9]* --max-level 2 --name gates-ops .* --gatebox-passed $Ofb\$" "$T/actions" && [[ "$out" == *"GAUSS_OPS_MAC_FALLBACK=1: ops tests here"* ]] \
  && grep -q "^[^ ]* $Ofb [^ ]* PASSED merge only, no deploy record: .*; here test:ops 99 passed, 0 failed" "$GR"
expect "gatebox ops: GAUSS_OPS_MAC_FALLBACK=1 (emergency override) brings back the retry here" $?
Odn=$(tc "$M2" ox-dn.txt ox-dn); mo "$Odn" gbo-down 72
out=$(GBRC=255 GBOPS=fail gbo run gates run 2>&1)
grep -q "^heavy --wait [0-9]* --name gates " "$T/actions" && [[ "$out" == *"gatebox could not screen ${Odn:0:7} (exit 255"* ]] && grep -q "^[^ ]* $Odn [^ ]* PASSED" "$GR"
expect "gatebox ops: an unreachable gatebox still falls back to the gates here, as before" $?
O3=$(tc "$M2" o3.txt o3); (cd "$LIVE" && run gates enqueue "$O3" >/dev/null 2>&1)
out=$(GBRC=say0 GBOPS=pass gbo run gates run 2>&1)
grep -q "^ssh .* $O3 run=[0-9a-f]*\$" "$T/actions" && grep -q "^heavy --wait [0-9]* --name gates " "$T/actions" && [ -f "$WD/gates/$(tree_of "$O3").json" ]
expect "gatebox ops: a request without --pr never asks for them; the full gates run here for the deploy record" $?
O4=$(tc "$M2" o4.txt o4); (cd "$LIVE" && run gates enqueue "$O4" >/dev/null 2>&1)
out=$(GBRC=say0 GBOPS=pass GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_OPS=ops run gates run 2>&1)
grep -q "^ssh .* $O4 run=[0-9a-f]*\$" "$T/actions" && grep -q "^heavy --wait [0-9]* --name gates " "$T/actions"
expect "gatebox ops: needs merge trust; without it the gatebox is only asked to screen" $?
O5=$(tc "$M2" o5.txt o5); mo "$O5" gbo-nolog 73; req=$(ls "$GQ"/*.req)
gbo run gates run-one "$req" --gatebox-passed "$O5" ops >/dev/null 2>&1; rc=$?
[ $rc = 77 ] && [ -f "$req" ] && ! grep -q " $O5 " "$GR" && ! grep -q "gh merge 73" "$T/actions"
expect "gatebox ops: run-one checks the gatebox log itself; without its pass line the request stays queued" $?
rm -f "$GQ"/*.req
# 11 Dec 2026 (Josh, "Yes do both"): a merge-only pass never ran `npm run verify`, so a renamed test broke main at
# b67db2e (REQ-OPS-011 named a vps test that no longer existed; fixed by #414). The runner now checks every verifiedBy
# entry against the commit's own test files, read from git (no candidate code runs here), before a merge-only PASSED.
VB() { printf '{"version":"1.0.0","requirements":[{"id":"REQ-OPS-901","method":"T","verifiedBy":["%s"]}]}' "$1"; }
VF1=$(tc "$M2" requirements/requirements.json "$(VB 'ops: the renamed check still runs')" scripts/ops/vf.test.sh 'expect "ops: the check was renamed" $?')
mo "$VF1" gbo-vcrm 74
out=$(GBRC=say0 GBOPS=pass gbo run gates run 2>&1)
grep -q "^[^ ]* $VF1 [^ ]* FAILED verify (VCRM) on ${VF1:0:7}: REQ-OPS-901: test not found (renamed or removed?): \"ops: the renamed check still runs\"" "$GR" \
  && ! grep -q "^[^ ]* $VF1 [^ ]* PASSED" "$GR" && ! grep -q "gh merge 74" "$T/actions" && [ -z "$(ls "$GQ")" ]
expect "merge only: a verifiedBy name with no test at the commit fails the gatebox pass (VCRM, b67db2e)" $?
VF2=$(tc "$M2" requirements/requirements.json "$(VB 'ops: the renamed check still runs')" scripts/ops/vf2.test.sh 'expect "ops: the check was renamed" $?')
mo "$VF2" gb-vcrm 75
out=$(GBRC=say0 gbt run gates run 2>&1)
grep -q "^[^ ]* $VF2 [^ ]* FAILED verify (VCRM) on ${VF2:0:7}: REQ-OPS-901" "$GR" && ! grep -q "^[^ ]* $VF2 [^ ]* PASSED" "$GR" && ! grep -q "gh merge 75" "$T/actions"
expect "merge only: the VCRM check also fails a pass whose ops tests ran here" $?
VF3=$(tc "$M2" requirements/requirements.json "$(VB 'ops: the renamed check still runs')" scripts/ops/vf3.test.sh 'expect "ops: the renamed check still runs" $?')
mo "$VF3" gbo-vcrm-ok 76
out=$(GBRC=say0 GBOPS=pass gbo run gates run 2>&1)
grep -q "^[^ ]* $VF3 [^ ]* PASSED merge only, no deploy record: .*VCRM 1/1" "$GR" && train_held 76 "$VF3"
expect "merge only: a baseline whose every verifiedBy name has a test passes, and says VCRM n/n" $?
rm -f "$GQ"/*.req
printf 'gatebox\nmerge\nops\n' >"$WD/gatebox"; out=$(run gates result status 2>&1); rm -f "$WD/gatebox"
[[ "$out" == *"after the ops tests, there when it has the tools, else here (no deploy record)"* ]]
expect "gates result status: the third line of the gatebox file turns on the ops tests there" $?
# Deploy records from the gatebox (3 Dec 2026): `gates record --from-box <sha>` for a commit on origin/main; the
# runner asks for "full" and writes the record by tree from the log; nothing runs here. It needs the gatebox
# file's "merge" and "ops" trust lines (REQ-OPS-018), so gbf() sets both; the trust-off cases follow the loop.
OLDMAIN=$(git --git-dir="$ORIGIN" rev-parse refs/heads/main)
fb() { (cd "$LIVE" && run gates "$@" 2>&1); }
gbf() { GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_TRUST=merge GAUSS_GATEBOX_OPS=ops GBRC=${GBRC:-say0} GBOPS=${GBOPS:-pass} "$@"; }
F1=$(tc "$OLDMAIN" fb1.txt fb1); F2=$(tc "$OLDMAIN" fb2.txt fb2); g push -q origin "$F1:refs/heads/main" && g fetch -q origin
out=$(gbf fb record --from-box "$F1"); grep -q "^frombox=1\$" "$GQ"/*.req && grep -q "^sha=$F1\$" "$GQ"/*.req; expect "from box: gates record --from-box queues a commit on origin/main" $?
out=$(GBFULL=pass GBTREE=$(tree_of "$F1") gbf run gates run 2>&1)
grep -q "^ssh .*gate@gatebox Pallas117/Constellation $F1 full run=[0-9a-f]*\$" "$T/actions" && ! grep -q '^heavy ' "$T/actions" && ! grep -q '^npm ' "$T/actions" \
  && grep -q "^[^ ]* $F1 [^ ]* PASSED .*npm test 12/12, test:ops 7 passed, build ok, quality ok, VCRM 9/9.*deploy record from gatebox gatebox" "$GR" && [ -z "$(ls "$GQ")" ]
expect "from box: a full pass on the gatebox writes the deploy record; nothing runs here" $?
(cd "$LIVE" && run gates passed "$F1" >/dev/null 2>&1) && ! (cd "$LIVE" && run gates passed "$F2" >/dev/null 2>&1) \
  && python3 -Ic 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r["via"]=="gatebox" and r["tree"]==sys.argv[2] and r["sha"]==sys.argv[3] else 1)' "$WD/gates/$(tree_of "$F1").json" "$(tree_of "$F1")" "$F1"
expect "from box: gates passed succeeds for that commit's tree only" $?
n=$(wc -l <"$GR"); out=$(gbf fb record --from-box "$F2"); rc=$?
[ $rc = 1 ] && [[ "$out" == *"not on origin/main"* ]] && [ -z "$(ls "$GQ")" ] && [ "$(wc -l <"$GR")" = "$n" ]
expect "from box: a commit not on origin/main is refused at enqueue" $?
(cd "$LIVE" && run gates enqueue "$F2" >/dev/null 2>&1); echo frombox=1 >>"$(ls "$GQ"/*.req)"
out=$(GBFULL=pass GBTREE=$(tree_of "$F2") gbf run gates run 2>&1)
grep -q "^[^ ]* $F2 [^ ]* ERROR from box: ${F2:0:7} is not on origin/main" "$GR" && ! grep -q '^ssh ' "$T/actions" && ! grep -q '^heavy ' "$T/actions" \
  && [ ! -f "$WD/gates/$(tree_of "$F2").json" ] && ! (cd "$LIVE" && run gates passed "$F2" >/dev/null 2>&1)
expect "from box: the runner checks origin/main again; a request for another commit gets no record and nothing runs" $?
ok=0; for case in fail skip tree vcrm opsfail down; do
  Fx=$(tc "$(git --git-dir="$ORIGIN" rev-parse refs/heads/main)" "fb-$case.txt" "$case"); g push -q origin "$Fx:refs/heads/main" && g fetch -q origin
  (cd "$LIVE" && gbf run gates enqueue "$Fx" --from-box >/dev/null 2>&1)
  case $case in opsfail) out=$(GBOPS=fail GBFULL=pass GBTREE=$(tree_of "$Fx") gbf run gates run 2>&1) ;; down) out=$(GBRC=255 GBFULL=pass gbf run gates run 2>&1) ;;
    *) out=$(GBFULL=$case GBTREE=$(tree_of "$Fx") gbf run gates run 2>&1) ;; esac
  want=ERROR; { [ "$case" = fail ] || [ "$case" = opsfail ]; } && want=FAILED
  [ "$(grep " $Fx " "$GR" | tail -1 | cut -d' ' -f4)" = "$want" ] && [ ! -f "$WD/gates/$(tree_of "$Fx").json" ] && ! grep -q '^heavy ' "$T/actions" \
    && ! grep -q '^npm ' "$T/actions" && [ -z "$(ls "$GQ")" ] && ! grep -q -- "-key gatebox-fallback" "$T/log" || { echo "  case $case: $(grep " $Fx " "$GR" | tail -1 | cut -d' ' -f4-)"; ok=1; }
done; [ $ok = 0 ]
expect "from box: a failure there, a skipped or older full gate, another tree, a short VCRM or an unreachable box: no record, nothing here" $?
# B2 (#394 review): a deploy record is the strongest trust in the gatebox file, so a host-only (screen only) or
# merge-only file never gets one: refused at enqueue, and ERROR in the runner if trust went after it was queued.
Ft=$(tc "$(git --git-dir="$ORIGIN" rev-parse refs/heads/main)" fb-trust.txt trust); g push -q origin "$Ft:refs/heads/main" && g fetch -q origin
n=$(wc -l <"$GR"); ok=0
for tr in "" merge; do
  out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_TRUST=$tr GAUSS_GATEBOX_OPS= fb record --from-box "$Ft"); rc=$?
  [ $rc = 1 ] && [[ "$out" == *"Refused: --from-box needs the gatebox file's merge and ops trust lines"* ]] && [ -z "$(ls "$GQ")" ] || { echo "  trust '$tr': rc=$rc $out"; rm -f "$GQ"/*.req; ok=1; }
done; [ $ok = 0 ] && [ "$(wc -l <"$GR")" = "$n" ]
expect "from box: a host-only or merge-only gatebox file is refused at enqueue; nothing is queued" $?
ok=0
for tr in "" merge; do
  (cd "$LIVE" && gbf run gates enqueue "$Ft" --from-box >/dev/null 2>&1); [ -n "$(ls "$GQ")" ] || ok=1
  out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_TRUST=$tr GAUSS_GATEBOX_OPS= GBRC=say0 GBOPS=pass GBFULL=pass GBTREE=$(tree_of "$Ft") run gates run 2>&1)
  [[ "$(grep " $Ft " "$GR" | tail -1)" == *" ERROR from box: gatebox not trusted for deploy records"* ]] && [ ! -f "$WD/gates/$(tree_of "$Ft").json" ] \
    && ! grep -q '^ssh ' "$T/actions" && ! grep -q '^heavy ' "$T/actions" && ! grep -q '^npm ' "$T/actions" && [ -z "$(ls "$GQ")" ] \
    || { echo "  trust '$tr': $(grep " $Ft " "$GR" | tail -1 | cut -d' ' -f4-)"; rm -f "$GQ"/*.req; ok=1; }
done; [ $ok = 0 ]
expect "from box: trust removed after enqueue: the runner ends ERROR with no record and no ssh to the gatebox" $?
g push -q -f origin "$OLDMAIN:refs/heads/main" && g fetch -q origin
# The forced command on the gatebox: one copy in the repo, the same in cloud-init; it refuses unknown options.
GR_RUN="$(dirname "$SCRIPT")/gatebox/gauss-gate-run"
python3 -Ic 'import sys; y=open(sys.argv[1]).read(); f=open(sys.argv[2]).read()
emb="".join(l[6:] if l.strip() else "\n" for l in y.split("  - path: /usr/local/bin/gauss-gate-run\n", 1)[1].split("    content: |\n", 1)[1].split("\nruncmd:")[0].splitlines(True))
sys.exit(0 if emb.rstrip("\n") == f.rstrip("\n") else 1)' "$(dirname "$SCRIPT")/gatebox/cloud-init.yaml" "$GR_RUN" && bash -n "$GR_RUN"
expect "gatebox: cloud-init installs the same gauss-gate-run as scripts/ops/gatebox/gauss-gate-run" $?
# VC-012 (12 Dec 2026): the gate key is 'restrict'ed to the forced command and lives in a root-owned file the gate
# user (who runs PR code) cannot edit; sshd reads only that file for gate, and no ~/.ssh/rc runs for anyone.
python3 -Ic 'import re, sys; y = open(sys.argv[1]).read()
keys = [l for l in y.splitlines() if "gauss-gatebox@judith" in l]
blk = re.search(r"- path: /etc/ssh/authorized_keys/gate\n((?:    .*\n|\s*\n)+)", y)
conf = re.search(r"- path: /etc/ssh/sshd_config\.d/(\d\d)-gauss[^\n]*\n((?:    .*\n|\s*\n)+)", y)
match = re.search(r"- path: /etc/ssh/sshd_config\.d/(\d\d)-gauss-gate\.conf\n((?:    .*\n|\s*\n)+)", y)
ok = (len(keys) == 1 and keys[0].strip().startswith("restrict,command=\"/usr/local/bin/gauss-gate-run\" ssh-ed25519 ")
  and not re.search(r"^\s+ssh_authorized_keys:", y.split("write_files:")[0], re.M)
  and blk and "owner: root:root" in blk.group(1) and "permissions: \x270644\x27" in blk.group(1) and keys[0] in blk.group(1)
  and conf and re.search(r"^\s+PermitUserRC no$", conf.group(2), re.M)
  and match and int(match.group(1)) >= 99 and re.search(r"^\s+Match User gate\n\s+AuthorizedKeysFile /etc/ssh/authorized_keys/%u\n\s+PermitUserRC no\s*$", match.group(2), re.M)
  and "AuthorizedKeysFile" not in conf.group(2))
sys.exit(0 if ok else 1)' "$(dirname "$SCRIPT")/gatebox/cloud-init.yaml"
expect "gatebox (VC-012): cloud-init installs the gate key with restrict, root-owned under /etc/ssh/authorized_keys, PermitUserRC no" $?
out=$(SSH_ORIGINAL_COMMAND="Pallas117/Constellation $O1 rm" bash "$GR_RUN" 2>&1); rc=$?
out2=$(SSH_ORIGINAL_COMMAND="Other/repo $O1 ops" bash "$GR_RUN" 2>&1); rc2=$?
[ $rc = 64 ] && [[ "$out" == "option not allowed: rm" ]] && [ $rc2 = 64 ] && [[ "$out2" == "repo not allowed: Other/repo" ]]
expect "gauss-gate-run: an option other than ops, or another repo, is refused before anything runs" $?
# A copy whose target is a temp path: on a gatebox that already runs this version (Talos) the real
# target matches and the installer stops early ("already this version") before printing the install.
IGR="$T/igr"; mkdir -p "$IGR"; cp "$(dirname "$SCRIPT")"/gatebox/gauss-gate-run* "$(dirname "$SCRIPT")/gatebox/install-gate-run.sh" "$IGR/"
sed -i.bak "s#^dst=/usr/local/bin/gauss-gate-run\$#dst=$IGR/none/gauss-gate-run#" "$IGR/install-gate-run.sh"
out=$(bash "$IGR/install-gate-run.sh" --dry-run 2>&1); [[ "$out" == *"+ sudo install -m 0755 -o root -g root "*"$IGR/none/gauss-gate-run"* ]]
expect "install-gate-run.sh --dry-run: prints the sudo install for Josh and runs nothing" $?
# gauss-gate-run v3 (1 Dec 2026): 25 Nov a cut SSH session ended the run on Talos and the Mac ran the same
# gates again. Now the job outlives the session; the runner asks its status and reattaches instead.
gbreset() { rm -f "$T/home/gbseq.n" "$T/home/gbst.n" "$WD/gates/gatebox.down"; }
subs() { grep -c "gate@gatebox Pallas117/Constellation $1 " "$T/actions"; }
gbreset; V1=$(newgb v3a); (cd "$LIVE" && run gates enqueue "$V1" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBPING="ready v3 node=v26 disk_free=60G mem_avail=5G lock=free job=-" GBSEQ="255 say1" GBSTATUS="running" run gates run 2>&1)
lg="$WD/gates/logs/gatebox-${V1:0:12}.log"
[[ "$out" == *"connection lost (exit 255), the job is still running; reattaching"* ]] && [ "$(subs "$V1")" = 2 ] \
  && [ "$(grep -o "$V1 run=[0-9a-f]*" "$T/actions" | sort -u | wc -l | tr -d ' ')" = 1 ] && ! grep -q '^heavy ' "$T/actions" \
  && [ "$(tail -1 "$GR" | cut -d' ' -f2,4-7)" = "$V1 FAILED on gatebox gatebox" ]
expect "gatebox v3: a dropped connection reattaches with the same run token; nothing runs here" $?
grep -q '^=== attempt 1 ' "$lg" && grep -q '^=== attempt 2 ' "$lg" && grep -q "^gates rc=1 in 90 s on $V1" "$lg"
expect "gatebox v3: every attempt is appended to the commit's log (a retry no longer overwrites it)" $?
gbreset; V2=$(newgb v3b); (cd "$LIVE" && run gates enqueue "$V2" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_TIMEOUT_S=1 GBSEQ="hang hang say1" GBSTATUS="running done" run gates run 2>&1)
[ "$(subs "$V2")" = 3 ] && ! grep -q '^heavy ' "$T/actions" && [ "$(tail -1 "$GR" | cut -d' ' -f2,4)" = "$V2 FAILED" ] && [[ "$out" == *"the job is done; reattaching"* ]]
expect "gatebox v3: a quiet connection (142) while the job runs waits for it, then fetches its result" $?
gbreset; V3=$(newgb v3c); (cd "$LIVE" && run gates enqueue "$V3" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_WAIT_S=3 GAUSS_GATEBOX_RETRY_S=1 GBRC=255 GBSTATUS="down" run gates run 2>&1)
[ "$(subs "$V3")" -ge 2 ] && [[ "$out" == *"gatebox could not screen ${V3:0:7} (exit 255"* ]] && grep -q '^heavy --wait' "$T/actions" \
  && grep -q -- "-key gatebox-fallback -every 6h Gates on the Mac Talos could not check ${V3:0:7}" "$T/log"
expect "gatebox v3: unreachable past the wait: retried with backoff, then gated here with one deduplicated text" $?
gbreset; V4=$(newgb v3d); (cd "$LIVE" && run gates enqueue "$V4" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_JOB_S=0 GAUSS_GATEBOX_TIMEOUT_S=1 GBRC=hang GBSTATUS="running" run gates run 2>&1)
[ "$(subs "$V4")" = 1 ] && [[ "$out" == *"exit 142: no answer in 1 s"* ]] && grep -q '^heavy --wait' "$T/actions"
expect "gatebox v3: a job still running past GATEBOX_JOB_S is left there and gated here" $?
gbreset; V5=$(newgb v3e); (cd "$LIVE" && run gates enqueue "$V5" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBRC=say124 run gates run 2>&1)
[ "$(tail -1 "$GR" | cut -d' ' -f2,4-7)" = "$V5 FAILED on gatebox gatebox" ] && grep -q "time limit on the gatebox" "$GR" && ! grep -q '^heavy ' "$T/actions"
expect "gatebox v3: the gatebox's own time limit (rc 124) is a recorded failure, not a second run here" $?
gbreset; V6=$(newgb v3f); (cd "$LIVE" && run gates enqueue "$V6" >/dev/null 2>&1)
out=$(GAUSS_GATEBOX=gatebox GBPING="not-ready v3 low-disk node=v26 disk_free=2G mem_avail=5G lock=free job=-" GBRC=say1 run gates run 2>&1)
[ "$(subs "$V6")" = 0 ] && [[ "$out" == *"(not-ready v3 low-disk); gating here"* ]] && grep -q -- "-key gatebox-fallback" "$T/log" && grep -q '^heavy --wait' "$T/actions"
expect "gatebox v3: a box that says not-ready is not sent the commit" $?
# gates box: the one status command (reach, tunnel, restricted ssh, runner); exit = the first failed stage
RDY="ready v3 node=v26.0.0 disk_free=60G mem_avail=5G lock=free job=-"
out=$(GAUSS_GATEBOX=gatebox GBPING="$RDY" run gates box 2>&1); rc=$?
[ $rc = 0 ] && [[ "$out" == *"1 reach   ok    gatebox port 22"* && "$out" == *"2 tunnel  ok    relay DERP(sin)"* \
  && "$out" == *"3 ssh     ok    forced command only"* && "$out" == *"4 runner  ok    $RDY"* ]]; expect "gates box: four stages, all ok" $?
RDY4="ready v4 node=v26.0.0 disk_free=60G mem_avail=5G lock=free job=-"
out=$(GAUSS_GATEBOX=gatebox GBPING="$RDY4" run gates box 2>&1); rc=$?; [ $rc = 0 ] && [[ "$out" == *"4 runner  ok    $RDY4"* ]]
expect "gates box: a v4 runner (GAU-278 full request) is ok" $?
out=$(GAUSS_GATEBOX=gatebox GBPING="$RDY" TSVIA="192.168.88.59:41641" run gates box 2>&1); [[ "$out" == *"2 tunnel  ok    direct (192.168.88.59:41641)"* ]]
expect "gates box: a direct tailnet path is named" $?
out=$(GAUSS_GATEBOX=gatebox GAUSS_GATEBOX_PROBE="$T/bin/gbdown" run gates box 2>&1); rc=$?; [ $rc = 1 ] && [[ "$out" == *"1 reach   FAIL"* ]] && ! grep -q '^ssh ' "$T/actions"
expect "gates box: unreachable stops at stage 1 (exit 1), no ssh" $?
stub tsdown 'echo "timeout waiting for ping"; exit 1'
out=$(GAUSS_GATEBOX=gatebox GAUSS_TAILSCALE="$T/bin/tsdown" run gates box 2>&1); rc=$?; [ $rc = 2 ] && [[ "$out" == *"2 tunnel  FAIL"* ]]
expect "gates box: no tailscale reply stops at stage 2" $?
out=$(GAUSS_GATEBOX=gatebox GBPING="$RDY" GBID="uid=997(gate) gid=970(gate)" run gates box 2>&1); rc=$?
[ $rc = 3 ] && [[ "$out" == *"3 ssh     FAIL  a shell request was not refused"* ]] && grep -q -- "-level urgent -key gatebox-forced-command -every 6h" "$T/log"
expect "gates box: a gate login that runs a shell command fails stage 3 with an urgent text" $?
out=$(GAUSS_GATEBOX=gatebox run gates box 2>&1); rc=$?; [ $rc = 4 ] && [[ "$out" == *"4 runner  FAIL  old gauss-gate-run (v2)"* ]]
expect "gates box: a v2 runner passes stage 3 and fails stage 4 with the install hint" $?
out=$(GAUSS_GATEBOX=gatebox GBPING="not-ready v3 no-node node=none" run gates box 2>&1); rc=$?; [ $rc = 4 ] && [[ "$out" == *"4 runner  FAIL  not-ready v3 no-node"* ]]
expect "gates box: a runner that is not ready fails stage 4" $?
! grep -vE '^\s*#' "$GR_RUN" | grep -Ec '\b(reboot|shutdown|poweroff|halt|sudo|systemctl)\b' >/dev/null \
  && ! sed -n '/^gatebox_ssh()/,/^gates_box()/p;/^gates_box()/,/^}/p' "$SCRIPT" | grep -vE '^\s*#' | grep -Ec '\b(reboot|shutdown|poweroff|sudo|systemctl)\b' >/dev/null
expect "gatebox: the runner and the Mac's gatebox code never reboot, shut down, or call sudo/systemctl" $?
gbreset
rm -f "$GQ"/*.req
# 26 Nov: approved PRs the gatebox would pass waited six hours behind a full gate the Mac could not admit.
O1=$(tc "$M2" o1.txt o1); (cd "$LIVE" && run gates enqueue "$O1" >/dev/null 2>&1); O2=$(tc "$M2" o2.txt o2); mo "$O2" gb-overtake 29
: >"$T/actions"; out=$(HEAVYGIVEUP=full GBRC=say0 gbt run gates run 2>&1)
grep -q "^heavy --wait 5 --name gates --label gate queue ${O1:0:7}" "$T/actions" && train_held 29 "$O2" \
  && [ "$(grep -m1 -n " $O2 [^ ]* HELD passed, not merged" "$GR" | cut -d: -f1)" -lt "$(grep -n " $O1 [^ ]* HELD not admitted" "$GR" | cut -d: -f1)" ] \
  && grep -q "^[^ ]* $O1 [^ ]* DEFERRED not admitted: claude-heavy gave up after 5 min .*0 of 3" "$GR" && [ "$(grep -c " $O1 [^ ]* DEFERRED " "$GR")" = 3 ]
expect "gates run: a merge-only request the gatebox passed overtakes a full gate the Mac cannot admit (short wait, not counted)" $?
[ "$(grep -c "^ssh .* $O1 run=[0-9a-f]*\$" "$T/actions")" = 1 ] && [ -z "$(ls "$GQ")" ]
expect "gates run: a deferred request keeps the gatebox's pass of its exact commit (screened once)" $?
# 24 Nov: the runner read the gatebox file once, at its start. The file was pointed at a new address while
# it ran, and every later request was still gated here, on the old address's outage.
printf '#!/bin/bash\n[ "$1" = newbox ]\n' >"$T/bin/gbnew"; chmod +x "$T/bin/gbnew"
R1=$(tc "$M2" r1.txt r1); (cd "$LIVE" && run gates enqueue "$R1" >/dev/null 2>&1); R2=$(tc "$M2" r2.txt r2); mo "$R2" gb-fresh 61
echo oldbox >"$WD/gatebox"; rm -f "$WD/gates/gatebox.down"
printf 'printf "newbox\\nmerge\\n" >"%s"\n' "$WD/gatebox" >"$T/switch-gatebox" # run by the npm stub during the first request
out=$(MOVEMAIN="$T/switch-gatebox" GAUSS_GATEBOX_PROBE="$T/bin/gbnew" GBRC=say0 run gates run 2>&1)
[[ "$out" == *"gatebox (oldbox) "*"gating here"*"gatebox settings changed: newbox (trust: merge)"* ]] && grep -q "^[^ ]* $R1 [^ ]* PASSED ${R1:0:7}" "$GR" \
  && ! grep -q '^ssh .*gate@oldbox' "$T/actions" && grep -q '^ssh .*gate@newbox Pallas117/Constellation' "$T/actions" \
  && grep -q "PASSED merge only, no deploy record: gatebox newbox passed" "$GR" && train_held 61 "$R2" && [ -z "$(ls "$GQ")" ]
expect "gates run: the gatebox addresses and trust line are read again for every request, not once per runner" $?
rm -f "$WD/gatebox" "$WD/gates/gatebox.down"
# 25 Nov: a verify step sat at 0% CPU for 3.5 h with no limit and held 16 requests.
H1=$(tc "$M2" h1.txt h1); H2=$(tc "$M2" h2.txt h2)
(cd "$LIVE" && run gates enqueue "$H1" >/dev/null 2>&1; run gates enqueue "$H2" >/dev/null 2>&1)
: >"$T/hang"; t0=$SECONDS; out=$(GATEHANG="$T/hang" GAUSS_GATES_STEP_S=3 run gates run 2>&1)
[ $((SECONDS - t0)) -lt 40 ] && grep -q "^[^ ]* $H1 [^ ]* FAILED (.*verify timeout)" "$GR" && ! kill -0 "$(cat "$T/hang.pid")" 2>/dev/null \
  && grep -q "^[^ ]* $H2 [^ ]* PASSED" "$GR" && [ -z "$(ls "$GQ")" ] && [ ! -d "$T/home/.local/state/gauss-gate.lock" ]
expect "gates run: a gate step past its time limit is stopped (its children too) and recorded as a timeout, and the queue goes on" $?
out=$(run gates why "$H1" 2>&1); [[ "$out" == *"cause: timeout: a gate step ran past its time limit"* && "$out" == *"fix:   usually the machine, not the commit"* ]]
expect "gates why: a timeout is named as a known cause, with its fix" $?
# gates restart: a stuck runner is stopped with its run, and nothing it was doing gets a result.
K1=$(tc "$M2" k1.txt k1); (cd "$LIVE" && run gates enqueue "$K1" >/dev/null 2>&1)
rm -f "$T/stuck-kid"; bash -c 'sleep 300 & echo $! >"$1"; wait' _ "$T/stuck-kid" & stuck=$!; disown
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/stuck-kid" ] && break; sleep 0.2; done
mkdir -p "$WD/gates/runner"; echo "$stuck" >"$WD/gates/runner/pid"
GL="$T/home/.local/state/gauss-gate.lock"; mkdir -p "$GL"; echo "999999 now test" >"$GL/owner" # no such process
n=$(wc -l <"$GR"); out=$(cd "$LIVE" && run gates restart 2>&1); rc=$?; sleep 0.2
[ $rc = 0 ] && ! kill -0 "$stuck" 2>/dev/null && ! kill -0 "$(cat "$T/stuck-kid")" 2>/dev/null && [ "$(wc -l <"$GR")" = "$n" ] \
  && grep -q "sha=$K1" "$GQ"/*.req && [ ! -d "$GL" ] && [ ! -d "$WD/gates/runner" ] \
  && [[ "$out" == *"no result written"*"Cleared the gate lock"*"1 in the queue"* ]]
expect "gates restart: a stuck runner and its run are stopped with no result, requests stay queued, and a dead owner's gate lock is cleared" $?
mkdir -p "$GL"; echo "$$ now test" >"$GL/owner"; out=$(cd "$LIVE" && run gates restart 2>&1)
[ -d "$GL" ] && [[ "$out" == *"No gate runner was working"*"Gate lock kept: its owner (pid $$) is alive"* ]] && grep -q "sha=$K1" "$GQ"/*.req
expect "gates restart: a gate lock whose owner is alive is kept" $?
rm -rf "$GL"; run gates run >/dev/null 2>&1 # K1 runs now, so the queue is empty for the tests below
# 12 Nov: merging one PR moved main under the next one's run; it sat HELD until a person re-queued it.
M3=$(tc "$M2" main.txt main-3); g push -q origin "$M3:refs/heads/side"; g push -q origin "$M2:refs/heads/main"; g fetch -q origin
P7=$(tc "$M2" f7.txt f7); g push -q origin "$P7:refs/heads/req7" && g fetch -q origin; echo "OPEN req7 main false CLEAN" >"$GHD/pr21"
printf 'git --git-dir="%s" update-ref refs/heads/main %s\n' "$ORIGIN" "$M3" >"$T/movemain.sh"
(cd "$LIVE" && run gates enqueue "$P7" --pr 21 >/dev/null 2>&1); : >"$T/actions"
MOVEMAIN="$T/movemain.sh" run gates run >/dev/null 2>&1; N7=$(git --git-dir="$ORIGIN" rev-parse refs/heads/req7)
grep -q "^[^ ]* $P7 [^ ]* HELD passed, not merged: main moved during the run" "$GR" && grep -q "^[^ ]* $P7 [^ ]* REQUEUED PR #21 re-queued at the front" "$GR" \
  && ! grep -qx "gh merge 21 $P7" "$T/actions"
expect "train: a head main moved past during its run is re-queued at the front, not left HELD" $?
[ "$N7" != "$P7" ] && git --git-dir="$ORIGIN" merge-base --is-ancestor "$M3" "$N7" && grep -q "^[^ ]* $P7 [^ ]* MOVED merged main into PR #21" "$GR" \
  && train_held 21 "$N7" && [ -z "$(ls "$GQ")" ]
expect "train: the re-queued head gets main merged in, passes and is held" $?
# 18 Nov: a pass the train can't merge itself (held for Josh, or a draft) waited up to 30 min for the
# merge job; the train merged another PR meanwhile, main moved, and the pass was run again (9 of 37 runs).
# The after-pass hook runs right after each pass, before the next request can move main.
HOOKD="$WD/gates/hooks"; mkdir -p "$HOOKD"; : >"$T/hook.log"
printf '#!/bin/bash\necho "hook $*" >>"%s"\necho "merge job says hi"\n' "$T/hook.log" >"$HOOKD/after-pass"; chmod +x "$HOOKD/after-pass"
P10=$(tc "$M3" backend/auth-more.ts x); P11=$(tc "$M3" f11.txt f11); P12=$(tc "$M3" f12.txt f12)
g push -q origin "$P10:refs/heads/held10" "$P11:refs/heads/q11" "$P12:refs/heads/q12" && g fetch -q origin
echo "OPEN held10 main false CLEAN" >"$GHD/pr41"; echo "OPEN q11 main false CLEAN" >"$GHD/pr42"; echo "OPEN q12 main false CLEAN" >"$GHD/pr43"
(cd "$LIVE" && run gates enqueue "$P10" --pr 41 >/dev/null 2>&1; run gates enqueue "$P11" --pr 42 >/dev/null 2>&1)
out=$(run gates run 2>&1)
grep -qx "hook $P10 41" "$T/hook.log" && grep -qx "hook $P11 42" "$T/hook.log" && [[ "$out" == *"  hook: merge job says hi"* ]] \
  && [ "$(grep -n "after-pass hook for ${P10:0:7}" <<<"$out" | cut -d: -f1)" -lt "$(grep -n "gates ${P11:0:7} \.\.\." <<<"$out" | cut -d: -f1)" ]
expect "gates run: the after-pass hook runs after each pass (held or merged), before the next request starts" $?
: >"$T/hook.log"; (cd "$LIVE" && run gates enqueue "$P12" --pr 43 >/dev/null 2>&1); GATEFAIL=test run gates run >/dev/null 2>&1
grep -q "^[^ ]* $P12 [^ ]* FAILED" "$GR" && [ ! -s "$T/hook.log" ]; expect "gates run: no after-pass hook after a failed gate" $?
p12f=$(grep "^[^ ]* $P12 [^ ]* FAILED" "$GR" | tail -1 | cut -d' ' -f2)
grep -q "^$p12f failure gauss/gates tree $(tree_of "$p12f" | cut -c1-7) failed the gates (gates why ${p12f:0:7})|repos/Pallas117/Constellation/statuses/$p12f$" "$GHD/statuses" \
  && ! grep -q "^$p12f success" "$GHD/statuses" && ! grep -q "^$p12f [^|]*\(/Users\|/var/\|/tmp/\)" "$GHD/statuses"
expect "train status: a failed gate posts failure on the exact sha (no paths in the public description)" $?
P16=$(tc "$M3" f16.txt f16); g push -q origin "$P16:refs/heads/q16" && g fetch -q origin; echo "OPEN q16 main false CLEAN" >"$GHD/pr45"
touch "$GHD/api-down"; out=$( (cd "$LIVE" && run gates enqueue "$P16" --pr 45 2>&1); echo "enqueue rc=$?"; run gates run 2>&1; echo "run rc=$?"); rm -f "$GHD/api-down"
[[ "$out" == *"enqueue rc=0"* && "$out" == *"run rc=0"* && "$out" == *"gauss/gates pending for ${P16:0:7} not posted (exit 1): error connecting"* \
  && "$out" == *"gauss/gates success for ${P16:0:7} not posted"* ]] && grep -q "^[^ ]* $P16 [^ ]* PASSED" "$GR" && ! grep -q "^$P16 " "$GHD/statuses" \
  && grep -q '"gates_status".*"posted":"no"' "$EV" && [ -z "$(ls "$GQ")" ]
expect "train status: GitHub unreachable is logged and the gate result stands" $?
printf '#!/bin/bash\nsleep 60 &\necho $! >>"%s"\nsleep 60\n' "$T/hook-kids" >"$HOOKD/after-pass"; P13=$(tc "$M3" f13.txt f13); P14=$(tc "$M3" f14.txt f14)
(cd "$LIVE" && run gates enqueue "$P13" >/dev/null 2>&1; run gates enqueue "$P14" >/dev/null 2>&1)
t0=$SECONDS; out=$(GAUSS_GATES_HOOK_S=1 run gates run 2>&1); rc=$?
kids=0; while read -r k; do kill -0 "$k" 2>/dev/null && { kids=$((kids + 1)); kill "$k"; }; done <"$T/hook-kids"
[ $rc = 0 ] && [ $((SECONDS - t0)) -lt 45 ] && [ $kids = 0 ] && [ "$(grep -c "after-pass hook stopped after 1 s" <<<"$out")" = 2 ] \
  && grep -q "^[^ ]* $P14 [^ ]* PASSED" "$GR" && [ -z "$(ls "$GQ")" ]
expect "gates run: a hung after-pass hook is stopped (its children too) and the queue goes on" $?
rm -f "$HOOKD/after-pass"
# 18 Nov: a tree queued for gates only, then enqueued with --pr, dropped the PR (its pass never merged).
P15=$(tc "$M3" f15.txt f15); (cd "$LIVE" && run gates enqueue "$P15" >/dev/null 2>&1)
out=$(cd "$LIVE" && run gates enqueue "$P15" --pr 44 2>&1)
[ "$(ls "$GQ" | grep -c '\.req$')" = 1 ] && grep -qx "pr=44" "$GQ"/*.req && [ "$(grep -c '^pr=' "$GQ"/*.req)" = 1 ] \
  && grep -qx "sha=$P15" "$GQ"/*.req && [[ "$out" == *"on the merge train for PR #44"* ]] && [ -z "$(ls "$GQ" | grep -v '\.req$')" ]
expect "gates enqueue: a tree already queued for gates only joins the train when enqueued again with --pr" $?
rm -f "$GQ"/*.req
# The pass contract for scripts (merge-approved.sh): the record for the exact tree, not the last line's wording.
out=$(cd "$LIVE" && run gates passed "$P11"); rc1=$?; (cd "$LIVE" && run gates passed "$P12" >/dev/null); rc2=$?
(cd "$LIVE" && run gates passed 0000000 >/dev/null 2>&1); rc3=$?
[ $rc1 = 0 ] && [[ "$out" == "PASSED ${P11:0:7}"* ]] && [ $rc2 = 1 ] && [ $rc3 = 2 ]
expect "gates passed: exit 0 only for a commit whose exact tree passed (1 not passed, 2 unknown commit)" $?
(cd "$LIVE" && run gates enqueue "$P11" >/dev/null 2>&1); echo "sha=$P11" >"$GQ/9.000000-$(tree_of "$P11").req"; echo "tree=$(tree_of "$P11")" >>"$GQ/9.000000-$(tree_of "$P11").req"
(cd "$LIVE" && run gates result "$P11" >/dev/null); rcq=$?; (cd "$LIVE" && run gates passed "$P11" >/dev/null); rcp=$?
[ $rcq = 3 ] && [ $rcp = 0 ]; expect "gates passed: a passed commit queued again still counts as passed (gates result says QUEUED)" $?
rm -f "$GQ"/*.req
# 18 Nov: #160 was gated 7 times and #175 5 times in a day: each pass was held for a person, main moved,
# and the same change was gated again with nothing able to merge it. A held pass now waits without runs
# until its own change differs, it stops being a draft, or it is queued with --final.
runs_of() { grep -c "^[^ ]* [^ ]* [^ ]* PASSED" "$GR"; } # gate runs so far
W1=$(tc "$M3" backend/auth-wait.ts a); D1=$(tc "$M3" d52.txt d); g push -q origin "$W1:refs/heads/w51" "$D1:refs/heads/d52" && g fetch -q origin
echo "OPEN w51 main false CLEAN" >"$GHD/pr51"; echo "OPEN d52 main false CLEAN" >"$GHD/pr52"
(cd "$LIVE" && run gates enqueue "$W1" --pr 51 >/dev/null 2>&1); run gates run >/dev/null 2>&1
grep -q "^[^ ]* $W1 [^ ]* HELD passed, not merged: touches backend/auth-wait.ts" "$GR" \
  && grep -qx "kind=person" "$WD/gates/held/51" && grep -qx "sha=$W1" "$WD/gates/held/51"
expect "train: a pass held for a person leaves a note" $?
M4=$(tc "$M3" main.txt main-4); g push -q origin "$M4:refs/heads/main" && g fetch -q origin
n=$(runs_of); (cd "$LIVE" && run gates enqueue "$W1" --pr 51 >/dev/null 2>&1); out=$(run gates run 2>&1)
[ "$(runs_of)" = "$n" ] && [ -z "$(ls "$GQ")" ] && [ "$(git --git-dir="$ORIGIN" rev-parse refs/heads/w51)" = "$W1" ] \
  && grep -q "^[^ ]* $W1 [^ ]* HELD PR #51 passed on ${W1:0:7} and nothing of its own has changed: not gated again while it waits (Josh merges). When it can merge: gates enqueue ${W1:0:7} --pr 51 --final" "$GR"
expect "train: after main moves, a PR that only waits is not gated or merged into again" $?
out=$(cd "$LIVE" && run gates enqueue "$W1" --final 2>&1); [ $? = 2 ] && [[ "$out" == *"--final needs --pr"* ]]; expect "train: --final needs --pr" $?
n=$(runs_of); (cd "$LIVE" && run gates enqueue "$W1" --pr 51 --final >/dev/null 2>&1); grep -qx "final=1" "$GQ"/*.req; f1=$?
: >"$T/actions"; run gates run >/dev/null 2>&1; W2=$(git --git-dir="$ORIGIN" rev-parse refs/heads/w51)
[ $f1 = 0 ] && [ "$(runs_of)" = $((n + 1)) ] && [ "$W2" != "$W1" ] && git --git-dir="$ORIGIN" merge-base --is-ancestor "$M4" "$W2" \
  && grep -q "^[^ ]* $W1 [^ ]* MOVED merged main into PR #51" "$GR" && grep -q "^[^ ]* $W2 [^ ]* PASSED" "$GR" && ! grep -q "gh merge 51" "$T/actions" \
  && grep -qx "sha=$W2" "$WD/gates/held/51"
expect "train: --final gates a waiting PR against main as it is now (still merged by Josh, not the train)" $?
g fetch -q origin; W3=$(tc "$W2" backend/auth-wait.ts b); g push -q origin "$W3:refs/heads/w51" && g fetch -q origin
n=$(runs_of); (cd "$LIVE" && run gates enqueue "$W3" --pr 51 >/dev/null 2>&1); run gates run >/dev/null 2>&1
[ "$(runs_of)" = $((n + 1)) ] && grep -q "^[^ ]* $W3 [^ ]* PASSED" "$GR"; expect "train: a waiting PR whose own change differs is gated again" $?
echo "OPEN d52 main true CLEAN" >"$GHD/pr52"; (cd "$LIVE" && run gates enqueue "$D1" --pr 52 >/dev/null 2>&1); run gates run >/dev/null 2>&1
[ ! -e "$WD/gates/held/52" ] && [ "$(git --git-dir="$ORIGIN" rev-parse refs/heads/d52)" = "$D1" ] && grep -q "^[^ ]* $D1 [^ ]* SKIPPED draft: mark the PR ready" "$GR"
expect "train: a draft that main moved past is skipped, not synced or gated" $?
echo "OPEN d52 main false CLEAN" >"$GHD/pr52"; : >"$T/actions"; (cd "$LIVE" && run gates enqueue "$D1" --pr 52 >/dev/null 2>&1); run gates run >/dev/null 2>&1
D2=$(git --git-dir="$ORIGIN" rev-parse refs/heads/d52)
[ "$D2" != "$D1" ] && train_held 52 "$D2"
expect "train: a draft marked ready is synced, gated and held for server enforcement" $?
K1=$(tc "$M3" main.txt clash-53); g push -q origin "$K1:refs/heads/k53" && g fetch -q origin; echo "OPEN k53 main false CLEAN" >"$GHD/pr53"
: >"$T/log"; (cd "$LIVE" && run gates enqueue "$K1" --pr 53 >/dev/null 2>&1); run gates run >/dev/null 2>&1
(cd "$LIVE" && run gates enqueue "$K1" --pr 53 >/dev/null 2>&1); run gates run >/dev/null 2>&1
[ "$(grep -c "^[^ ]* $K1 [^ ]* CONFLICT PR #53 can't take main" "$GR")" = 1 ] && [ "$(grep -c "^[^ ]* $K1 [^ ]* CONFLICT PR #53 still can't take main" "$GR")" = 1 ] \
  && [ "$(alerts | tr ' ' '\n' | grep -cx train-53)" -le 1 ] && [ -z "$(ls "$GQ")" ]
expect "train: a conflict is tried and texted once per head, not on every enqueue" $?
K2=$(tc "$M4" k53.txt resolved); g push -q -f origin "$K2:refs/heads/k53" && g fetch -q origin; : >"$T/actions"
(cd "$LIVE" && run gates enqueue "$K2" --pr 53 >/dev/null 2>&1); run gates run >/dev/null 2>&1
train_held 53 "$K2"; expect "train: once the conflicting branch moves, it is gated and held" $?
rm -f "$GQ"/*.req; git --git-dir="$ORIGIN" update-ref refs/heads/main "$M3"; g fetch -q origin # main back where the tests below expect it
# Queue tooling: reorder by PR, list the queue by PR, list passes that wait for a person.
P8=$(tc "$M3" f8.txt f8); P9=$(tc "$M3" f9.txt f9); g push -q origin "$P8:refs/heads/q8" "$P9:refs/heads/q9" && g fetch -q origin
(cd "$LIVE" && run gates enqueue "$P8" --pr 31 >/dev/null 2>&1; run gates enqueue "$P9" --pr 32 >/dev/null 2>&1)
out=$(run gates priority 32 front 2>&1); first=$(ls "$GQ" | sort | sed -n 1p)
grep -qx "pr=32" "$GQ/$first" && [[ "$out" == *"Moved 1 request(s) for 32 to the front"* ]] && [[ "$(sed -n 1p <<<"$(run gates queue)")" == *"#32"* ]]
expect "gates priority: a PR moves to the front, and gates queue lists requests in run order by PR" $?
out=$(run gates priority 31 back 2>&1); last=$(ls "$GQ" | sort | tail -1); grep -qx "pr=31" "$GQ/$last"
expect "gates priority: a PR moves to the back" $?
out=$(run gates priority 99 front 2>&1); [ $? = 1 ] && [[ "$out" == *"Nothing queued for 99"* ]]; expect "gates priority: an unknown PR is refused" $?
# 17 Nov: keys matched as prefixes, so "99" hit any sha starting 99 (the test above failed ~1 run in
# 128, failing PR #259's gates) and PR 3 would have moved PR 31.
out=$(run gates priority 3 front 2>&1); [ $? = 1 ] && [[ "$out" == *"Nothing queued for 3"* ]]
expect "gates priority: a PR number never matches a longer PR number" $?
before=$(ls "$GQ" | sort); out=$(run gates priority "${P8:0:5}" front 2>&1); rc=$?
[ "$rc" != 0 ] && [ "$(ls "$GQ" | sort)" = "$before" ]
expect "gates priority: a short sha prefix moves nothing" $?
out=$(run gates priority "${P8:0:7}" front 2>&1); first=$(ls "$GQ" | sort | sed -n 1p); grep -qx "pr=31" "$GQ/$first"
expect "gates priority: a 7-character sha moves its request" $?
out=$(run gates priority 'pr=.*' front 2>&1); [ $? = 2 ]; expect "gates priority: a key that is not a PR or sha is a usage error" $?
rm -f "$GQ"/*.req
# 18 Nov: requirements PRs each bump the baseline "version" and conflicted with each other (#284, #286).
# A conflict on that line alone is settled as main's version plus one patch step and gated; any other
# conflict, even in the same file, still waits for a person.
RJ() { printf '{\n  "version": "%s",\n  "requirements": [\n    {"id": "%s"},\n    {"id": "M"},\n    {"id": "%s"}\n  ]\n}' "$@"; }
R0=$(tc "$M3" requirements/requirements.json "$(RJ 1.0.0 A Z)")
RM=$(tc "$R0" requirements/requirements.json "$(RJ 1.1.0 A Y)")   # main: 1.1.0, Z -> Y
RP=$(tc "$R0" requirements/requirements.json "$(RJ 1.0.1 B Z)")   # PR: 1.0.1, A -> B (version line only clashes)
RX=$(tc "$R0" requirements/requirements.json "$(RJ 1.0.1 A X)")   # PR: 1.0.1, Z -> X (clashes with main's Y too)
g push -q origin "$RM:refs/heads/main" "$RP:refs/heads/reqs" "$RX:refs/heads/reqclash" && g fetch -q origin
echo "OPEN reqs main false CLEAN" >"$GHD/pr41"; echo "OPEN reqclash main false CLEAN" >"$GHD/pr42"; : >"$T/actions"
(cd "$LIVE" && run gates enqueue "$RP" --pr 41 >/dev/null 2>&1; run gates enqueue "$RX" --pr 42 >/dev/null 2>&1); run gates run >/dev/null 2>&1
NR=$(git --git-dir="$ORIGIN" rev-parse refs/heads/reqs); rj=$(git --git-dir="$ORIGIN" show "$NR:requirements/requirements.json")
[ "$NR" != "$RP" ] && git --git-dir="$ORIGIN" merge-base --is-ancestor "$RM" "$NR" && [ "$(git --git-dir="$ORIGIN" rev-parse "$NR^1")" = "$RP" ] \
  && [ "$rj" = "$(RJ 1.1.1 B Y)" ] && grep -q "^[^ ]* $RP [^ ]* MOVED merged main into PR #41" "$GR" && train_held 41 "$NR"
expect "train: a conflict on the requirements baseline version alone is settled (main's version + 1 patch), gated and held" $?
grep -q "^[^ ]* $RX [^ ]* CONFLICT PR #42" "$GR" && [ "$(git --git-dir="$ORIGIN" rev-parse refs/heads/reqclash)" = "$RX" ] && ! grep -q "gh merge 42" "$T/actions"
expect "train: a requirements conflict beyond the version line still waits for a person" $?
rm -f "$GQ"/*.req
printf '%s 13 true CLEAN Brand refresh\n%s 21 false CLEAN Already merged head\n' "$N5" "$P8" >"$GHD/open"
out=$(cd "$LIVE" && run gates waiting 2>&1)
[[ "$out" == *"#13 ${N5:0:7} draft, CLEAN: Brand refresh"* ]] && [[ "$out" == *"next: mark it ready (gh pr ready 13)"* ]] && [[ "$out" != *"#21 "* ]]
expect "gates waiting: lists open PRs whose head passed (with the next step), and nothing that hasn't" $?
rm -f "$GHD/open"
# GAU-256 (3 Dec): the train merges again, but only while GitHub itself reports gauss/gates as a
# required check with strict current-base, and never while Josh's train-hold marker exists.
rules() { # rules <context> <strict true|false>: GitHub's effective-rules JSON for main (ruleset 7)
  printf '[{"type":"pull_request","ruleset_id":7},{"type":"required_status_checks","ruleset_id":7,"parameters":{"strict_required_status_checks_policy":%s,"required_status_checks":[{"context":"%s"}]}}]\n' "$2" "$1" >"$GHD/rules.json"
}
bypass() { printf '{"id":7,"current_user_can_bypass":"%s"}\n' "$1" >"$GHD/ruleset.json"; }
EN1=$(tc "$RM" enforced-1.txt e1); EN2=$(tc "$RM" enforced-2.txt e2); EN3=$(tc "$RM" enforced-3.txt e3); EN4=$(tc "$RM" enforced-4.txt e4)
EN5=$(tc "$RM" enforced-5.txt e5); EN6=$(tc "$RM" enforced-6.txt e6); EN7=$(tc "$RM" enforced-7.txt e7)
g push -q origin "$EN1:refs/heads/enf1" "$EN2:refs/heads/enf2" "$EN3:refs/heads/enf3" "$EN4:refs/heads/enf4" \
  "$EN5:refs/heads/enf5" "$EN6:refs/heads/enf6" "$EN7:refs/heads/enf7" && g fetch -q origin
for n in 1 2 3 4 5 6 7; do echo "OPEN enf$n main false CLEAN" >"$GHD/pr5$n"; done
rules gauss/gates true; bypass never; mkdir -p "$T/home/.claude"; : >"$GHD/statuses"
printf '%s\t%s\t%s\tJosh: train test\n' 51 "$(date +%F)" "$(ago -604800 +%F)" 54 "$(date +%F)" "$(ago -604800 +%F)" 65 "$(date +%F)" "$(ago -604800 +%F)" >>"$T/approvals.tsv"
(cd "$LIVE" && run gates enqueue "$EN1" --pr 51 >/dev/null 2>&1); run gates run >/dev/null 2>&1; acts=$(cat "$T/actions")
grep -q "^[^ ]* $EN1 [^ ]* MERGED PR #51 merged by the train" "$GR" && [[ "$acts" == *"gh merge 51 $EN1"* ]] \
  && [[ "$acts" == *"--match-head-commit $EN1"* ]] && grep -q "^$EN1 success gauss/gates " "$GHD/statuses"
expect "train: with gauss/gates required (strict) on main, a passed head is merged at that exact sha" $?
: >"$T/home/.claude/train-hold"
(cd "$LIVE" && run gates enqueue "$EN2" --pr 52 >/dev/null 2>&1); run gates run >/dev/null 2>&1; acts=$(cat "$T/actions")
grep -q "^[^ ]* $EN2 [^ ]* HELD passed, not merged: train hold (Josh lifts it)" "$GR" && [[ "$acts" != *"gh merge 52"* ]] \
  && [[ "$(run gates result status 2>&1)" == *"automatic merging: HELD by the train hold"* ]]
expect "train: Josh's train-hold marker stops the merge even when GitHub enforces the check" $?
rm -f "$T/home/.claude/train-hold"; rules some/other-check true
(cd "$LIVE" && run gates enqueue "$EN3" --pr 53 >/dev/null 2>&1); run gates run >/dev/null 2>&1
train_held 53 "$EN3"; expect "train: a ruleset without gauss/gates keeps merges held" $?
rules gauss/gates false
(cd "$LIVE" && run gates enqueue "$EN5" --pr 55 >/dev/null 2>&1); run gates run >/dev/null 2>&1
train_held 55 "$EN5"; expect "train: gauss/gates without strict current-base keeps merges held" $?
rules gauss/gates true; bypass always
(cd "$LIVE" && run gates enqueue "$EN6" --pr 56 >/dev/null 2>&1); run gates run >/dev/null 2>&1
train_held 56 "$EN6"; expect "train: a ruleset the runner's login can bypass keeps merges held" $?
bypass never; rm -f "$GHD/rules.json"
(cd "$LIVE" && run gates enqueue "$EN7" --pr 57 >/dev/null 2>&1); run gates run >/dev/null 2>&1
train_held 57 "$EN7"; expect "train: GitHub unreachable for the rules fails closed (held)" $?
rules gauss/gates true; : >"$GHD/merge-refused"
(cd "$LIVE" && run gates enqueue "$EN4" --pr 54 >/dev/null 2>&1); run gates run >/dev/null 2>&1
grep -q "^[^ ]* $EN4 [^ ]* HELD passed, but GitHub refused the merge (exit 1: Required status check \"gauss/gates\" is expected.)" "$GR" \
  && ! grep -q "^[^ ]* $EN4 [^ ]* MERGED" "$GR"
expect "train: a merge GitHub refuses is recorded HELD with GitHub's reason, not merged" $?
# VC-002/VC-003 (3 Dec catalogue): Argo crypto, CI workflows, forks and strangers' PRs pass but wait for Josh;
# an own ops PR still merges. GitHub enforces the check here, so only the new rules can hold these.
rm -f "$GHD/merge-refused"; rules gauss/gates true; bypass never
VC1=$(tc "$RM" tools/argo/relay.go 'package main'); VC2=$(tc "$RM" .github/workflows/x.yml 'on: push')
VC3=$(tc "$RM" vc-fork.txt f); VC4=$(tc "$RM" vc-stranger.txt s); VC5=$(tc "$RM" scripts/ops/ops-note.sh 'echo ok')
g push -q origin "$VC1:refs/heads/vc1" "$VC2:refs/heads/vc2" "$VC3:refs/heads/vc3" "$VC4:refs/heads/vc4" "$VC5:refs/heads/vc5" && g fetch -q origin
for n in 1 2 3 4 5; do echo "OPEN vc$n main false CLEAN" >"$GHD/pr6$n"; done
echo '{"author":{"login":"Pallas117"},"isCrossRepository":true}' >"$GHD/pr63.who"
echo '{"author":{"login":"stranger"},"isCrossRepository":false}' >"$GHD/pr64.who"
vc_run() { (cd "$LIVE" && run gates enqueue "$1" --pr "$2" >/dev/null 2>&1); run gates run >/dev/null 2>&1; }
vc_held() { # vc_held <pr> <sha> <why>: passed, HELD with that reason, and the merge API never called
  grep -q "^[^ ]* $2 [^ ]* PASSED" "$GR" && grep -q "^[^ ]* $2 [^ ]* HELD passed, not merged: $3" "$GR" && ! grep -q "gh merge $1 " "$T/actions"
}
vc_run "$VC1" 61; vc_held 61 "$VC1" "touches tools/argo/relay.go: Josh merges"; expect "train (VC-002): a PR touching tools/argo/relay.go waits for Josh" $?
vc_run "$VC2" 62; vc_held 62 "$VC2" "touches .github/workflows/x.yml: Josh merges"; expect "train (VC-002): a PR touching .github/workflows waits for Josh" $?
# VC-003 (12 Dec 2026): a fork's or a stranger's PR is not gated at all (its code would run on the gate box):
# 'gates enqueue --pr' refuses it, by sha or by number, and writes no queue row.
vc_refused() { # vc_refused <pr> <sha>: enqueue --pr exits 1 with the reason, nothing queued, nothing run
  local o1 o2 r1 r2
  o1=$(cd "$LIVE" && run gates enqueue "$2" --pr "$1" 2>&1); r1=$?
  o2=$(cd "$LIVE" && run gates enqueue --pr "$1" 2>&1); r2=$?
  [ $r1 = 1 ] && [ $r2 = 1 ] && [[ "$o1" == *"Refused: PR #$1 is from a fork or an author outside the train list"* ]] \
    && [[ "$o2" == *"Refused: PR #$1 is from a fork"* ]] && [ -z "$(ls "$GQ")" ] && ! grep -q " $2 " "$GR" \
    || { echo "  PR #$1: rc=$r1/$r2 $o1 | $o2 | queue: $(ls "$GQ")"; rm -f "$GQ"/*.req; return 1; }
}
vc_refused 63 "$VC3"; expect "train (VC-003): gates enqueue --pr refuses a fork PR (isCrossRepository) and queues nothing" $?
vc_refused 64 "$VC4"; expect "train (VC-003): gates enqueue --pr refuses an author outside GAUSS_TRAIN_AUTHORS and queues nothing" $?
# Defence in depth: a row queued while the PR still looked trusted passes but never merges.
cp "$GHD/who-default" "$GHD/pr64.who"; (cd "$LIVE" && run gates enqueue "$VC4" --pr 64 >/dev/null 2>&1)
echo '{"author":{"login":"stranger"},"isCrossRepository":false}' >"$GHD/pr64.who"; run gates run >/dev/null 2>&1
vc_held 64 "$VC4" "author/fork not trusted: Josh merges"; expect "train (VC-003): a PR whose author is no longer trusted at merge time waits for Josh" $?
vc_run "$VC5" 65; grep -q "^[^ ]* $VC5 [^ ]* MERGED PR #65 merged by the train" "$GR" && grep -q "gh merge 65 $VC5" "$T/actions"
expect "train (VC-002/003): an own, non-fork ops PR outside the held paths still merges" $?
# 11 Dec 2026 (Josh, "Yes do both"): an automatic merge also needs Josh's approval row (gauss-approve's
# merge-approvals.tsv, live and unexpired) and no newest review of the PR saying hold. Fail closed.
fut=$(ago -604800 +%F); past=$(ago 172800 +%F); today=$(date +%F); RV="$T/reviews"; mkdir -p "$RV"
AP1=$(tc "$RM" ap-1.txt a1); AP2=$(tc "$RM" ap-2.txt a2); AP3=$(tc "$RM" ap-3.txt a3); AP4=$(tc "$RM" ap-4.txt a4)
g push -q origin "$AP1:refs/heads/ap1" "$AP2:refs/heads/ap2" "$AP3:refs/heads/ap3" "$AP4:refs/heads/ap4" && g fetch -q origin
for n in 1 2 3 4; do echo "OPEN ap$n main false CLEAN" >"$GHD/pr8$n"; done
{ printf '81\t%s\t%s\tJosh: merge 81 (expired)\n' "$past" "$past"; printf '#HOLD-why 81\t%s\t%s\tJosh: merge 81\n' "$today" "$fut"
  printf '82\t%s\t%s\tJosh: merge 82\n83\t%s\t%s\tJosh: merge 83\n' "$today" "$fut" "$today" "$fut"; } >>"$T/approvals.tsv"
vc_run "$AP1" 81; vc_held 81 "$AP1" "no approval"; expect "train: a pass with no live approval row (expired or held) is HELD, not merged" $?
printf '# Review\nRecommendation: approve\n' >"$RV/pr-review-82-2026-12-09.md"; touch -t 202612090000 "$RV/pr-review-82-2026-12-09.md"
printf '# Review\n## Recommendation\n**HOLD for Josh.** B1 first.\n' >"$RV/pr-review-81-82-2026-12-10.md"
vc_run "$AP2" 82; vc_held 82 "$AP2" "review says hold (pr-review-81-82-2026-12-10.md)"
expect "train: a pass whose newest review recommends hold is HELD, not merged, even with an approval" $?
printf 'Recommendation: **hold**\n' >"$RV/pr-review-83-2026-12-09.md"; touch -t 202612090000 "$RV/pr-review-83-2026-12-09.md"
printf 'Verdict: fixed. Recommendation: hold was lifted.\n\nRecommendation: approve (B1 fixed)\n' >"$RV/pr-review-83-2026-12-10.md"
vc_run "$AP3" 83; grep -q "^[^ ]* $AP3 [^ ]* MERGED PR #83 merged by the train" "$GR" && grep -q "gh merge 83 $AP3" "$T/actions"
expect "train: an approved pass whose newest review approves still merges" $?
GAUSS_APPROVALS="$T/no-such-approvals.tsv" vc_run "$AP4" 84; vc_held 84 "$AP4" "no approval (approvals file unreadable"
expect "train: a missing approvals file fails closed (HELD, not merged)" $?
# 15 Dec 2026 (Josh, "Yes"; review of #439): a PR on a protected path merges on the train once Josh's approval row is
# live AND the newest review of it is a single-PR file that recommends approve AND names the exact head it read
# ("Head: <40-hex sha>"), whose change against main is the same patch as the head being merged (a clean merge of
# main keeps it; a later commit or code added in a merge does not). The train's own code still waits for Josh.
PA1=$(tc "$RM" backend/auth-pa1.ts a); PA2o=$(tc "$RM" backend/auth-pa2.ts b); PA2=$(tc "$PA2o" backend/auth-pa2.ts 'b; later')
PA3=$(tc "$RM" backend/auth-pa3.ts c); PA4=$(tc "$RM" .github/workflows/pa4.yml 'on: push')
PA5=$(tc "$RM" backend/auth-pa5.ts e); PA6=$(tc "$RM" backend/auth-pa6.ts f)
PA7r=$(tc "$RM" backend/auth-pa7.ts g); PA7x=$(tc "$PA7r" backend/auth-pa7.ts 'g; sneaked in')
PA7=$(g commit-tree "$(g rev-parse "$PA7x^{tree}")" -p "$PA7r" -p "$RM" -m "Merge main")   # a merge that adds code
PA8r=$(tc "$RM" backend/auth-pa8.ts h)
PA9r=$(tc "$RM" backend/auth-pa9.py $'if u.admin:\n    return True\nreturn False')
PA9=$(tc "$PA9r" backend/auth-pa9.py $'if u.admin:\nreturn True\nreturn False')   # only the indent differs: anyone passes
PA10r=$(tc "$RM" backend/auth-pa10.yml $'roles:\n  operator: [/admin]')
PA10=$(g commit-tree "$(g rev-parse "$PA10r^{tree}")" -p "$RM" -m "same change, another commit")
PA8=$(g commit-tree "$(g rev-parse "$PA8r^{tree}")" -p "$PA8r" -p "$RM" -m "Merge main")   # a clean merge of main
g push -q origin "$PA1:refs/heads/pa1" "$PA2:refs/heads/pa2" "$PA3:refs/heads/pa3" "$PA4:refs/heads/pa4" \
  "$PA5:refs/heads/pa5" "$PA6:refs/heads/pa6" "$PA7:refs/heads/pa7" "$PA8:refs/heads/pa8" "$PA9:refs/heads/pa9" "$PA10:refs/heads/pa10" && g fetch -q origin
for n in 1 2 3 4 5 6 7 8 9; do echo "OPEN pa$n main false CLEAN" >"$GHD/pr9$n"; done; echo "OPEN pa10 main false CLEAN" >"$GHD/pr910"
for n in 1 2 3 4 5 6 7 8 9 10; do printf '9%s\t%s\t%s\tJosh: merge 9%s\n' "$n" "$today" "$fut" "$n"; done >>"$T/approvals.tsv"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PA1" >"$RV/pr-review-91-2026-12-15.md"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PA2o" >"$RV/pr-review-92-2026-12-15.md"
printf '# Review\n**Reviewed head:** `%s`\nRecommendation: approve\n' "$PA4" >"$RV/pr-review-94-2026-12-15.md"
printf '# Review\nRecommendation: approve\n' >"$RV/pr-review-95-2026-12-15.md"
printf '# Review\nHead: %s\n#95: hold\nRecommendation: approve\n' "$PA6" >"$RV/pr-review-95-96-2026-12-16.md"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PA7r" >"$RV/pr-review-97-2026-12-15.md"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PA8r" >"$RV/pr-review-98-2026-12-15.md"
printf '# Review\n> Head: %s (quoted from the PR body)\nHead: %s\nRecommendation: approve\n' "$PA9" "$PA9r" >"$RV/pr-review-99-2026-12-15.md"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PA10r" >"$RV/pr-review-910-2026-12-15.md"
vc_run "$PA1" 91; grep -q "^[^ ]* $PA1 [^ ]* MERGED PR #91 merged by the train" "$GR" && grep -q "gh merge 91 $PA1" "$T/actions"
expect "train: a protected-path PR with Josh's live approval and an approving review of its exact head merges" $?
vc_run "$PA2" 92; vc_held 92 "$PA2" "touches backend/auth-pa2.ts: Josh merges"
expect "train: an approving review of an older head does not count, whatever its file time (HELD)" $?
vc_run "$PA3" 93; vc_held 93 "$PA3" "touches backend/auth-pa3.ts: Josh merges"
expect "train: a protected-path PR with an approval but no review is HELD" $?
vc_run "$PA4" 94; vc_held 94 "$PA4" "touches .github/workflows/pa4.yml: Josh merges (the train's own code)"
expect "train: the train's own code waits for Josh even with an approval and an approving review" $?
vc_run "$PA5" 95; vc_held 95 "$PA5" "touches backend/auth-pa5.ts: Josh merges"
expect "train: an approving review that names no head does not count (HELD)" $?
vc_run "$PA6" 96; vc_held 96 "$PA6" "touches backend/auth-pa6.ts: Josh merges"
expect "train: a review file covering several PRs never approves a protected merge (HELD)" $?
vc_run "$PA7" 97; vc_held 97 "$PA7" "touches backend/auth-pa7.ts: Josh merges"
expect "train: code added in a merge after the reviewed head is not covered by the review (HELD)" $?
vc_run "$PA8" 98; grep -q "^[^ ]* $PA8 [^ ]* MERGED PR #98 merged by the train" "$GR" && grep -q "gh merge 98 $PA8" "$T/actions"
expect "train: a clean merge of main after the reviewed head still counts as reviewed (merges)" $?
vc_run "$PA9" 99; vc_held 99 "$PA9" "touches backend/auth-pa9.py: Josh merges"
expect "train: a whitespace-only change after the reviewed head is not covered (indent changes Python logic); a quoted Head line is ignored (HELD)" $?
vc_run "$PA10" 910; vc_held 910 "$PA10" "touches backend/auth-pa10.yml: Josh merges"
expect "train: a review covers only its own commit and clean merges of main after it, never another commit with an equal-looking diff (HELD)" $?
grep -q 'diff --no-renames --name-only "refs/remotes/origin/main...$sha"' "$SCRIPT"
expect "train: the protected-path check lists both sides of a rename (--no-renames)" $?
# Fourth review of #439 (16 Dec): only a plain "approve" counts; quoted or fenced lines never decide; a hold on the same
# head in any review file of the PR wins, whatever the file times say.
PB1=$(tc "$RM" backend/auth-pb1.ts p); PB2=$(tc "$RM" backend/auth-pb2.ts q); PB3=$(tc "$RM" backend/auth-pb3.ts r)
g push -q origin "$PB1:refs/heads/pb1" "$PB2:refs/heads/pb2" "$PB3:refs/heads/pb3" && g fetch -q origin
for n in 1 2 3; do echo "OPEN pb$n main false CLEAN" >"$GHD/pr92$n"; printf '92%s\t%s\t%s\tJosh: merge 92%s\n' "$n" "$today" "$fut" "$n" >>"$T/approvals.tsv"; done
printf '# Review\nHead: %s\nRecommendation: approve once the missing role check is fixed\n' "$PB1" >"$RV/pr-review-921-2026-12-16.md"
printf '# Review\nHead: %s\nRecommendation: hold\n\n> Recommendation: approve\n```\nRecommendation: approve\n```\n' "$PB2" >"$RV/pr-review-922-2026-12-16.md"
printf '# Review\nHead: %s\nRecommendation: hold\n' "$PB3" >"$RV/pr-review-923-2026-12-16.md"; touch -t 202612160000 "$RV/pr-review-923-2026-12-16.md"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PB3" >"$RV/pr-review-923-2026-12-15.md"   # edited later: newer mtime
vc_run "$PB1" 921; vc_held 921 "$PB1" "touches backend/auth-pb1.ts: Josh merges"
expect "train: a conditional 'approve once …' is not an approval (HELD)" $?
vc_run "$PB2" 922; ! grep -q "gh merge 922 " "$T/actions"
expect "train: a quoted or fenced 'Recommendation: approve' never overrides the reviewer's hold" $?
vc_run "$PB3" 923; vc_held 923 "$PB3" "touches backend/auth-pb3.ts: Josh merges"
expect "train: a hold on the same head in any review of the PR wins over an approval with a newer file time (HELD)" $?
# Fifth review of #439: a hold on any commit from the approved head up to the merged sha wins; a fence still open at
# the end of a review leaves no verdict (an unclosed fence can't hide a final hold).
PB4r=$(tc "$RM" backend/auth-pb4.ts s)
PB4=$(g commit-tree "$(g rev-parse "$PB4r^{tree}")" -p "$PB4r" -p "$RM" -m "Merge main")
PB5=$(tc "$RM" backend/auth-pb5.ts t)
g push -q origin "$PB4:refs/heads/pb4" "$PB5:refs/heads/pb5" && g fetch -q origin
for n in 4 5; do echo "OPEN pb$n main false CLEAN" >"$GHD/pr92$n"; printf '92%s\t%s\t%s\tJosh: merge 92%s\n' "$n" "$today" "$fut" "$n" >>"$T/approvals.tsv"; done
printf '# Review\nHead: %s\nRecommendation: hold\n' "$PB4" >"$RV/pr-review-924-2026-12-16.md"; touch -t 202612160000 "$RV/pr-review-924-2026-12-16.md"
printf '# Review\nHead: %s\nRecommendation: approve\n' "$PB4r" >"$RV/pr-review-924-2026-12-15.md"
printf '# Review\nHead: %s\nRecommendation: approve\n\n```\nnotes\nRecommendation: hold\n' "$PB5" >"$RV/pr-review-925-2026-12-16.md"
vc_run "$PB4" 924; vc_held 924 "$PB4" "touches backend/auth-pb4.ts: Josh merges"
expect "train: a hold on the merged sha (after the approved head) wins over the older approval (HELD)" $?
vc_run "$PB5" 925; vc_held 925 "$PB5" "touches backend/auth-pb5.ts: Josh merges"
expect "train: a review whose code fence is never closed has no verdict, so it can't approve (HELD)" $?
hold=$(sed -n 's/^TRAIN_HOLD="\${GAUSS_TRAIN_HOLD:-\(.*\)}"$/\1/p' "$SCRIPT"); bad=0; [ -n "$hold" ] || bad=1
for f in scripts/ops/gauss-services.sh scripts/ops/gatebox/gauss-gate-run scripts/ops/fleet/sudoers.gauss-fleet tools/argo/aeskw.go tools/argo/update.go tools/argo/hub.go tools/argo/relay_cmd.go; do
  grep -qiE -- "$hold" <<<"$f" || { echo "not held: $f"; bad=1; }
done; [ "$bad" = 0 ]; expect "train (VC-002): the default hold covers the train, gatebox, sudoers and Argo crypto files" $?
bad=0; for f in scripts/ops/vps/bootstrap.sh scripts/ops/vps/migrate-data.sh website/wrangler.jsonc backend/funding/router.ts; do
  grep -qiE -- "$hold" <<<"$f" || { echo "not held: $f"; bad=1; }
done; grep -qiE -- "$hold" <<<"website/src/pages/index.html" && bad=1; [ "$bad" = 0 ]
expect "train (11 Dec sweep): the default hold covers the VPS kit, website routes and funding data, not website pages" $?
rm -f "$GHD/rules.json" "$GHD/ruleset.json" "$GHD/merge-refused" "$GQ"/*.req
# GAU-370 (REQ-OPS-055, 19 Dec 2026, Josh: "Ok do both"): the train checks a PR's Change Provenance record before
# gating it, with the checker from the runner's control revision. enforce (the default) skips a missing or invalid
# record, so no gauss/gates success is posted; warn gates as before; a pass on an older commit is only noted.
PCHK="$(cd "$(dirname "$SCRIPT")/../ci" && pwd)/change-provenance.ts"; PNODE=$(command -v node || true)
prov() { GAUSS_PROVENANCE="$1" GAUSS_PROVENANCE_CHECKER="${2-$PCHK}" GAUSS_PROVENANCE_NODE="${3-$PNODE}" run gates run 2>&1; }
precord() { # precord <result> [sha]: a PR description with a valid record of one validation result
  printf '## Summary\n\nx\n\n## Change Provenance\n\n```json\n{"schemaVersion":1,"issues":["GAU-370"],"contributors":[{"role":"generator","kind":"unknown","attribution":"unknown"}],"validation":[{"check":"npm run verify","result":"%s"%s}]}\n```\n' "$1" "${2:+,\"sha\":\"$2\"}"
}
g fetch -q origin; rm -f "$GQ"/*.req; PM=$(git --git-dir="$ORIGIN" rev-parse refs/heads/main)
V1=$(tc "$PM" prov1.txt a); mo "$V1" prov-none 71; out=$(prov enforce)
grep -q "^[^ ]* $V1 [^ ]* SKIPPED provenance record: missing \"## Change Provenance\" section; fix the PR description, then enqueue it again$" "$GR" \
  && ! grep -q " $V1 [^ ]* PASSED" "$GR" && ! grep -q "^$V1 success" "$GHD/statuses" && [ -z "$(ls "$GQ")" ]
expect "[REQ-OPS-055] train: enforce skips a PR without a provenance record before any run and posts no success" $?
grep -q '"event":"train_provenance","label":"#71","reason":"not gated: missing' "$EV" && grep -q '"result":"problems"' "$EV"
expect "[REQ-OPS-055] train: a skipped record writes a train_provenance event with its result" $?
V2=$(tc "$PM" prov2.txt b); precord not-run >"$GHD/pr72.body"; mo "$V2" prov-ok 72; out=$(prov enforce)
grep -q "^[^ ]* $V2 [^ ]* PASSED" "$GR" && grep -q '"label":"#72","reason":"record OK".*"metrics":{' "$EV"
expect "[REQ-OPS-055] train: a PR with a valid record is gated, and its metrics are recorded" $?
V3=$(tc "$PM" prov3.txt c); precord pass "$PM" >"$GHD/pr73.body"; mo "$V3" prov-stale 73; out=$(prov enforce)
grep -q "^[^ ]* $V3 [^ ]* PASSED" "$GR" && grep -q '"label":"#73","reason":"record OK".*"stale":1' "$EV"
expect "[REQ-OPS-055] train: a pass recorded on an older commit is counted stale but does not stop the run on the head" $?
CTL=$(tc "$PM" scripts/ci/change-provenance.ts "$(cat "$PCHK")")
V4=$(tc "$PM" scripts/ci/change-provenance.ts 'console.log("provenance record OK")' prov4.txt d); mo "$V4" prov-own 74
printf 'sha=%s\nctl=1\n' "$CTL" >"$WD/gates/runner.src"; out=$(prov enforce "")
grep -q "^[^ ]* $V4 [^ ]* SKIPPED provenance record: missing" "$GR" && ! grep -q " $V4 [^ ]* PASSED" "$GR"
expect "[REQ-OPS-055] train: the checker comes from the control revision, never the candidate's own copy" $?
V5=$(tc "$PM" prov5.txt e); mo "$V5" prov-warn 75; out=$(prov warn)
grep -q "^[^ ]* $V5 [^ ]* PASSED" "$GR" && [[ "$out" == *"PR #75 provenance, warning only: missing"* ]]
expect "[REQ-OPS-055] train: warn gates a PR without a record and says why in the runner log" $?
V6=$(tc "$PM" prov6.txt f); precord not-run >"$GHD/pr76.body"; mo "$V6" prov-nonode 76; out=$(prov "" "$PCHK" /nonexistent/node)
grep -q "^[^ ]* $V6 [^ ]* SKIPPED provenance record: no Node to run the provenance checker" "$GR" && ! grep -q " $V6 [^ ]* PASSED" "$GR"
expect "[REQ-OPS-055] train: enforce is the default and fails closed when the check can't run" $?
rm -f "$GQ"/*.req "$WD/gates/runner.src"

g checkout -q --detach "$prevhead"; g remote remove origin; rm -f "$T/bin/gh" "$T/home/.gitconfig"

# Fleet memory watch (GAU-240): the guard texts when another mesh device's memory is at risk or
# critical, from the file the hub keeps; stale states, this Mac and junk are ignored.
FM="$T/fleet-memory.json"; fmnow=$(date -u +%Y-%m-%dT%H:%M:%SZ); fmold=$(ago 3600 -u +%Y-%m-%dT%H:%M:%SZ); fmme=$(hostname -s | tr '[:upper:]' '[:lower:]')
printf '{"at":"%s","staleAfterMs":900000,"devices":[{"name":"devbox","state":"critical","why":["memory pressure critical"],"reportedAt":"%s"},{"name":"labbox","state":"risk","why":["swap climbing at warn","<b>x</b>"],"reportedAt":"%s"},{"name":"oldbox","state":"critical","why":["memory pressure critical"],"reportedAt":"%s"},{"name":"%s","state":"critical","why":["memory pressure critical"],"reportedAt":"%s"},{"name":"calm","state":"ok","why":[],"reportedAt":"%s"},{"name":"Bad Name;x","state":"critical","why":[],"reportedAt":"%s"}]}' \
  "$fmnow" "$fmnow" "$fmnow" "$fmold" "$fmme" "$fmnow" "$fmnow" "$fmnow" >"$FM"
GAUSS_FLEET_MEMORY="$FM" run awake guard
[[ " $(alerts) " == *" mesh-mem-devbox "* ]] && [[ " $(alerts) " == *" mesh-mem-labbox "* ]] && grep -q "devbox is out of memory" "$T/log" && grep -q "labbox is short of memory" "$T/log"
expect "fleet memory: a device at risk or critical is texted, once per device" $?
[[ " $(alerts) " != *"mesh-mem-oldbox"* ]] && [[ " $(alerts) " != *"mesh-mem-$fmme "* ]] && [[ " $(alerts) " != *"mesh-mem-calm"* ]] && ! grep -q "Bad Name" "$T/log" && ! grep -q "<b>" "$T/log"
expect "fleet memory: a stale state, this Mac, an ok device and unchecked text are never texted" $?
ev 'any(e["event"] == "fleet-memory" and e["label"] == "devbox" and e.get("state") == "critical" for e in E)'
expect "fleet memory: each finding is an ops event" $?
fmev() { python3 -Ic 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if json.loads(l).get("event") == "fleet-memory"))' "$EV" 2>/dev/null || echo 0; }
n1=$(fmev); GAUSS_FLEET_MEMORY="$FM" run awake guard
[ "$(fmev)" = "$n1" ] && [[ " $(alerts) " != *"mesh-mem-"* ]]; expect "fleet memory: within 2 h a device still at risk adds no event and no text" $?
echo '{not json' >"$FM"; GAUSS_FLEET_MEMORY="$FM" run awake guard; rc=$?
[ $rc = 0 ] && [[ " $(alerts) " != *"mesh-mem-"* ]]; expect "fleet memory: an unreadable file is ignored and the guard carries on" $?
GAUSS_FLEET_MEMORY="$T/none.json" run awake guard; [ $? = 0 ] && [[ " $(alerts) " != *"mesh-mem-"* ]]; expect "fleet memory: no file, no alert" $?

# balance (GAU-126): shed optional load, undo it when conditions recover
acts() { tr '\n' ';' <"$T/actions" | sed 's/;$//'; }
PAUSED="$T/home/Library/Application Support/Gauss/learning-paused"
MLX=1 LEVEL=4 run awake guard
[ "$(acts)" = "pkill -f mlx_lm.server.*--port 8089" ] && [ "$(alerts)" = "memory-low balance" ]; expect "critical pressure with the local model running: stopped, one balance alert" $?
MLX=1 LEVEL=2 run awake guard
[ "$(acts)" = "pkill -f mlx_lm.server.*--port 8089" ] && [ "$(alerts)" = "balance" ]; expect "warn pressure: the local model is shed before it gets critical" $?
MLX=1 SWAPUSED=4200 run awake guard
[ "$(acts)" = "pkill -f mlx_lm.server.*--port 8089" ]; expect "4.1 GB swap: the local model is shed" $?
MLX=1 MLXPORT=3032 LEVEL=4 run awake guard
[ -z "$(acts)" ]; expect "Gauss's memory answer model (:3032) is never shed" $?
MLX=1 FREE=10 run awake guard
[ -z "$(acts)" ]; expect "10% 'free' at normal pressure: nothing shed" $?
LEVEL=4 run awake guard
[ -z "$(acts)" ] && [ "$(alerts)" = "memory-low" ]; expect "memory short, nothing optional running: no action" $?
SRC="Battery Power" BATT="45%; discharging; present: true" run awake guard
[ -f "$PAUSED" ] && [ "$(alerts)" = "battery-low" ]; expect "battery 45%: learning paused quietly (log only)" $?
grep -q "paused nightly learning" "$T/home/Library/Logs/gauss/balance.log"; expect "balance logs what it did" $?
SRC="Battery Power" BATT="55%; discharging; present: true" run awake guard
[ -f "$PAUSED" ]; expect "battery 55%: still paused (hysteresis to warn+10)" $?
SRC="AC Power" BATT="14%; AC attached; not charging present: true" run awake guard
[ -f "$PAUSED" ]; expect "14% on a charger that isn't keeping up: still paused" $?
SRC="AC Power" BATT="26%; charging; present: true" run awake guard
[ ! -f "$PAUSED" ]; expect "back on AC: learning resumed" $?
# The suite can outlast an hour of wall clock if the Mac sleeps mid-run: re-date the existing stamp
STAMP="$T/home/Library/Application Support/Gauss/balance-cleanup"; [ -f "$STAMP" ] && touch "$STAMP"
DISKGB=5 run awake guard
[ -z "$(acts)" ] && [ "$(alerts)" = "disk-low" ]; expect "disk 5 GB again within the hour: no second cleanup" $?
rm -f "$T/home/Library/Application Support/Gauss/balance-cleanup"
DISKGB=5 run awake guard
[ "$(acts)" = "disk-cleanup --apply --if-below 15" ]; expect "disk 5 GB, an hour later: allowlisted cleanup runs" $?
MLX=1 LEVEL=4 GAUSS_BALANCE=0 run awake guard
[ -z "$(acts)" ]; expect "GAUSS_BALANCE=0: balance does nothing" $?
out=$(MLX=1 LEVEL=4 run balance --dry-run)
[ -z "$(acts)" ] && [[ "$out" == *"would: pkill -f mlx_lm.server.*--port 8089"* ]]; expect "balance --dry-run only reports" $?
out=$(run balance --dry-run)
[[ "$out" == "balanced: nothing to do"* ]]; expect "healthy machine: nothing to do" $?

# Leaking macOS helpers (GAU-183): restarted by name once past GAUSS_LEAK_MB (1024), whatever the pressure
LEAKY=CursorUIViewService LEAKFP="3.7 GB" run awake guard
[ "$(acts)" = "pkill -x CursorUIViewService" ] && [ "$(alerts)" = "balance" ]
expect "a 3.7 GB CursorUIViewService is restarted at normal pressure, with one balance text" $?
grep -q "restarted CursorUIViewService (3788 MB" "$T/home/Library/Logs/gauss/balance.log"; expect "the restart is logged with its size" $?
LEAKY=CursorUIViewService LEAKFP="400 MB" run awake guard
[ -z "$(acts)" ]; expect "a 400 MB helper is left alone (limit 512 MB)" $?
LEAKY=CursorUIViewService LEAKFP="512 KB" run awake guard
[ -z "$(acts)" ]; expect "footprint in KB parses (left alone)" $?
LEAKY=Safari LEAKFP="6 GB" run awake guard
[ -z "$(acts)" ]; expect "an app that isn't on the leaky-helper list is never touched" $?
out=$(LEAKY=CursorUIViewService LEAKFP="2 GB" run balance --dry-run)
[ -z "$(acts)" ] && [[ "$out" == *"would: pkill -x CursorUIViewService"* ]]; expect "--dry-run only reports the restart" $?

# resilience checklist
echo '{"phone_to":"+60123456789"}' >"$T/home/.config/argo/config.json"
echo '{"hooks":{"Notification":[{"hooks":[{"type":"command","command":"~/.local/bin/claude-phone-hook"}]}]}}' >"$T/home/.claude/settings.json"
touch "$T/home/.local/share/mesh-heal/state"
out=$(run resilience | plain)
for want in "✓ battery 80% on AC" "✓ memory pressure normal, swap 1.0 GB" "✓ disk 50 GB free" "✓ network: ● OK MY" "✓ tailnet self-heal" \
  "✓ phone alerts: iMessage via argo notify" "✓ Claude Code prompts forwarded"; do
  [[ "$out" == *"$want"* ]]; expect "resilience shows '$want'" $?
done
out=$(OLD_ARGO=1 LEVEL=4 SRC="AC Power" BATT="6%; AC attached; not charging present: true" run resilience | plain); rc=$? # pipefail: resilience's own exit code
[ $rc = 1 ] && [[ "$out" == *"✗ phone alerts: argo is too old"* && "$out" == *"✗ memory pressure critical"* && "$out" == *"✗ battery 6% on AC, not gaining"* ]]
expect "resilience fails on an old argo, low memory and a weak charger" $?
[ -z "$(alerts)" ]; expect "resilience only reports; it sends no alerts" $?
out=$(SRC="AC Power" BATT="7%; charging; 2:00 remaining present: true" run resilience | plain)
[[ "$out" == *"✗ battery 7% on AC, charging but too low to unplug yet"* ]]; expect "resilience: low battery still fails while charging" $?

# phone battery line: percentage, charging and age only; the device name never appears
[[ "$out" == *"– phone battery: no phone has reported"* ]]; expect "resilience: no phone report is a note" $?
phone_store() { # phone_store <level> <charging true|false> <minutes ago> [platform]
  python3 -Ic 'import json,sys
from datetime import datetime,timedelta,timezone
at=(datetime.now(timezone.utc)-timedelta(minutes=float(sys.argv[3]))).isoformat().replace("+00:00","Z")
old=(datetime.now(timezone.utc)-timedelta(minutes=1)).isoformat().replace("+00:00","Z")
json.dump([{"name":"secret-phone","last":{"platform":sys.argv[4],"receivedAt":at,"battery":{"level":float(sys.argv[1]),"charging":sys.argv[2]=="true","lowPower":False}}},
 {"name":"a-mac","last":{"platform":"macos","receivedAt":old,"battery":{"level":3,"charging":False,"lowPower":False}}},{"name":"never-reported"}],open(sys.argv[5],"w"))' "$1" "$2" "$3" "${4:-ios}" "$T/devices.json"
}
phone_store 15 false 4
out=$(GAUSS_MESH_STORE="$T/devices.json" run resilience | plain); rc=$?
[ $rc = 1 ] && [[ "$out" == *"✗ phone battery 15%, not charging (reported 4 min ago): plug it in"* ]]; expect "resilience: a phone at 15% and not charging fails" $?
[[ "$out" != *secret-phone* ]]; expect "resilience: the phone's name is not printed" $?
phone_store 15 true 4 android
out=$(GAUSS_MESH_STORE="$T/devices.json" run resilience | plain); rc=$?
[[ "$out" != *"✗ phone battery"* && "$out" == *"✓ phone battery 15%, charging (reported 4 min ago)"* ]]; expect "resilience: a low phone that is charging passes" $?
phone_store 62 false 4
out=$(GAUSS_MESH_STORE="$T/devices.json" run resilience | plain)
[[ "$out" == *"✓ phone battery 62%, not charging (reported 4 min ago)"* ]]; expect "resilience: a phone at 62% passes (the Mac's 3% is not the phone)" $?
phone_store 5 false 600
out=$(GAUSS_MESH_STORE="$T/devices.json" run resilience | plain); rc=$?
[[ "$out" != *"✗ phone battery"* && "$out" == *"– phone battery: 5% as of 10 h ago, too old to judge"* ]]; expect "resilience: a 10 h old phone report is a note, not a verdict" $?
echo 'not json' >"$T/devices.json"
out=$(GAUSS_MESH_STORE="$T/devices.json" run resilience | plain); rc=$?
[[ "$out" != *"✗ phone battery"* && "$out" == *"– phone battery: no phone has reported"* ]]; expect "resilience: an unreadable store is a note" $?

out=$(ARGOSTATUS="● WIFI_RISK MY ts:on" run resilience | plain)
[[ "$out" == *"✓ network: ● WIFI_RISK MY ts:on (warning:"* ]]; expect "WIFI_RISK is a warning, not a failure" $?
out=$(ARGOSTATUS="● REGION HK ts:on" run resilience | plain)
[[ "$out" == *"✗ network: ● REGION HK"* ]]; expect "REGION still fails the network item" $?
# Boot breadcrumb (GAU-164): the first guard run after kern.boottime changes says when the Mac went
# away and what it looked like; a panic report since the previous boot is named.
rm -f "$WD/watch-kicks" "$WD"/*.strikes "$T/kicks.state"
printf 'ts\tlevel\tfree_pct\twired\tanon\tfile\tcmp_occ\tcmp_data\tswap\n2026-10-21 23:56:00\t2\t40\t1\t1\t1\t1\t1\t5.30\n' >"$T/home/Library/Logs/gauss/memory.tsv"
boots() { python3 -Ic 'import json,sys; print(sum(json.loads(l)["event"]=="boot" for l in open(sys.argv[1])))' "$EV"; }
n0=$(boots); BOOT=1000 run awake guard
[ "$(boots)" = "$n0" ]; expect "boot: same boottime, no boot event" $?
touch -t 202001010000 "$WD/guard.heartbeat"; touch "$T/diag/Kernel-2026-10-21.panic" "$T/diag/JetsamEvent-2026-10-21.ips"
touch -t 202501010000 "$T/diag/old.panic" # before the previous boot: not this crash
echo 1760000000 >"$WD/boottime" # previous boot 2025-10-09
BOOT=1761000000 run awake guard
[ "$(boots)" = $((n0 + 1)) ] && [[ "$(alerts)" == *boot* ]] && grep -q "last seen 00:00, pressure warn, swap 5.30 GB" "$T/log"
expect "boot: simulated reboot gives one boot event and a phone text with the last-seen window" $?
ev '(b:=[e for e in E if e["event"]=="boot"][-1])["prev_boot"]=="2025-10-09T08:53:20Z" and "2019-12-31" <= b["last_seen"] < "2020-01-02" and b["last_memory"].startswith("2026-10-21 23:56:00 pressure warn") and b["shutdown_cause"]=="-128" and sorted(b["reports"].split())==["JetsamEvent-2026-10-21.ips","Kernel-2026-10-21.panic"]'
r=$?; [ $r = 0 ] || grep '"event":"boot"' "$EV" | tail -1 | sed 's/^/    boot event: /'; (exit $r)
expect "boot: the event has the previous boot, last seen, last memory row, reports since then and the shutdown cause" $?
BOOT=1761000000 run awake guard
[ "$(boots)" = $((n0 + 1)) ]; expect "boot: only the first run after a boot writes it" $?
echo 1000 >"$WD/boottime" # back to the default boot for the rest of the suite

# memory.tsv every minute while memory is short (mem-guard lives outside the repo; stubbed here)
rm -f "$T/home/mem-samples" "$T/home/Library/Logs/gauss/memory.tsv"
run awake guard; [ ! -f "$T/home/mem-samples" ]; expect "memory normal: no extra memory.tsv sample" $?
LEVEL=2 run awake guard; [ "$(cat "$T/home/mem-samples")" = sample ]; expect "pressure warn: memory.tsv sampled by the guard" $?
SWAPUSED=4200 run awake guard; [ "$(wc -l <"$T/home/mem-samples" | tr -d ' ')" = 2 ]; expect "swap high: memory.tsv sampled by the guard" $?

# Alerts are events once per key per interval, not every minute
rm -rf "$WD/alerts"
n=$(python3 -Ic 'import json,sys; print(sum(json.loads(l)["event"]=="alert" for l in open(sys.argv[1])))' "$EV")
LEVEL=4 run awake guard; LEVEL=4 run awake guard
ev 'sum(e["event"]=="alert" for e in E)=='"$((n + 1))"' and E[-1]["label"]=="memory-low"'; expect "alerts: a repeated alert is one event per interval" $?

# Escaping and redaction: helpers sourced on their own (the script's case would run otherwise)
lit=$(bash -c 'eval "$(sed -n "/^redact() {/,/^json_opt()/p" "$1")"; json_str "$2"' _ "$SCRIPT" $'say "hi"\\ 	 https://u:pw@h.example/p?token=abc api_key=s3cr3t')
python3 -Ic 'import json,sys; v=json.loads(sys.argv[1]); sys.exit(0 if v=="say \"hi\"\\ \t https://h.example/p?<redacted> api_key=<redacted>" else 1)' "$lit"
expect "events: quotes, backslashes and control characters escaped; credentials, query strings and key= values redacted" $?

# Every line is valid JSON with the required fields
python3 -Ic '
import json, sys
keys = {"ts","host","event","label","reason","live_sha","fallback_sha","pressure","swap_mb","battery","on_ac"}
rows = [json.loads(l) for l in open(sys.argv[1])]
sys.exit(0 if rows and all(keys <= set(r) for r in rows) else 1)' "$EV"
expect "events.jsonl: every line is valid JSON with all fields" $?
# A window of a day, not 2 h: these events are stamped with the real clock, and a mid-run sleep outlasts 2 h
out=$(run events --since 1d); [[ "$out" == *"watchdog_kick"*"uk.lightbound.argo"*"[live"* && "$out" == *"boot"* ]]; expect "events --since 1d: readable timeline" $?
out=$(run events --json --since 1d); [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = "$(wc -l <"$EV" | tr -d ' ')" ]; expect "events --json: raw lines" $?
out=$(run events --since 2x 2>&1); [ $? = 2 ] && [[ "$out" == *"30m, 2h or 1d"* ]]; expect "events: bad --since is refused" $?

# Rotation by size: one old file kept
lines=$(wc -l <"$EV" | tr -d ' ')
GAUSS_EVENTS_MAX_KB=1 run awake guard >/dev/null; LEVEL=4 GAUSS_EVENTS_MAX_KB=1 run fallback off >/dev/null
[ "$(wc -l <"$EV.1" | tr -d ' ')" -ge "$lines" ] && [ "$(wc -l <"$EV" | tr -d ' ')" = 1 ]; expect "events.jsonl rotates by size into events.jsonl.1" $?
out=$(run events --json --since 1d); [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" -gt 1 ]; expect "events reads the rotated file too" $?

# Backups (GAU-301 L4): check and the guard read backup-all.sh age (the real script, on a test config).
bk() { run check | plain | grep -E 'backup'; }
out=$(bk); [[ "$out" == *"! off-host backups not set up yet"* && "$out" != *"✓ off-host"* ]]; expect "backup check: not set up yet is a warning, never a ✓" $?
eval "$(sed -n '/^item() {/,/^}/p' "$SCRIPT")"; fail=0; warns=0
out=$(item warn "x" | plain); item warn "x" >/dev/null; [ "$out" = "  ! x" ] && [ "$fail" = 0 ] && [ "$warns" = 1 ]; expect "check: a warning is counted and does not fail the check" $?
mkdir -p "$T/backups/.state" "$T/bkconf"
printf 'recipient=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\nship_target=backup@talos.example\n' >"$T/bkconf/backup.conf"
now=$(date +%s); echo "$now" >"$T/backups/.state/last-run"; echo "$now" >"$T/backups/.state/last-ship"; echo 0 >"$T/backups/.state/ship-failures"
export GAUSS_BACKUP_CONF="$T/bkconf/backup.conf"
out=$(bk); [[ "$out" == *"✓ encrypted backup 0 h ago, shipped off-host 0 h ago"* ]]; expect "backup check: a fresh run and ship pass" $?
run awake guard; ! grep -q -- '-key backup' "$T/log"; expect "backup guard: no text while backups are fresh" $?
echo $((now - 31 * 3600)) >"$T/backups/.state/last-run"
out=$(bk); [[ "$out" == *"✗ backup overdue: last backup 31 h ago (limit 30 h"* ]]; expect "backup check: a backup older than 30 h fails the check" $?
run awake guard; grep -q -- '-key backup -every 6h Gauss: backup needs you backup overdue: last backup 31 h ago' "$T/log"; expect "backup guard: texts when the last backup is over 30 h old" $?
echo "$now" >"$T/backups/.state/last-run"; echo 2 >"$T/backups/.state/ship-failures"
out=$(bk); run awake guard
[[ "$out" == *"✗ backup overdue: shipping failed 2 times in a row"* ]] && grep -q -- '-key backup .*shipping failed 2 times in a row' "$T/log"; expect "backup guard: texts when shipping off-host failed twice in a row" $?
echo 'AGE-SECRET-KEY-1QQQQ' >"$T/bkconf/oops.txt"
out=$(bk); [[ "$out" == *"✗ backup refuses to run: an age private key is in"* ]]; expect "backup check: a private key beside the config fails the check" $?
rm -f "$T/bkconf/oops.txt"; echo 0 >"$T/backups/.state/ship-failures"
# B2 / FM-32: another backup host (the hub after GAU-282), seen through Talos's watch key; cached hourly.
: >"$T/bkconf/watch_key"
printf 'recipient=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\nship_target=backup@talos.example\nwatch=hub\nwatch_key=%s\n' "$T/bkconf/watch_key" >"$T/bkconf/backup.conf"
echo "$now gauss-20261209T023000Z-full.tar.age $((now - 31 * 3600)) $now" >"$T/backups/.state/watch-hub"
out=$(bk); run awake guard
[[ "$out" == *"✗ backup overdue: hub newest off-host backup 31 h ago"* ]] && grep -q -- '-key backup .*hub newest off-host backup 31 h ago' "$T/log"
expect "[REQ-OPS-022] backup check: a stale hub backup fails the check and the guard texts" $?
echo "$now gauss-20261210T023000Z-full.tar.age $((now - 3600)) $now" >"$T/backups/.state/watch-hub"
out=$(bk); [[ "$out" == *"✓ encrypted backup 0 h ago, shipped off-host 0 h ago; hub newest off-host 1 h ago"* ]]
expect "[REQ-OPS-022] backup check: fresh backups on this host and the hub pass, each with its age" $?
echo 1 >"$T/backups/.state/evicted"
out=$(bk); [[ "$out" == *"✗ backup overdue: 1 archive(s) evicted from the off-host copy"* ]]; expect "[REQ-OPS-022] backup check: an archive evicted from the off-host copy fails the check" $?
echo 0 >"$T/backups/.state/evicted"
printf 'recipient=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\n' >"$T/bkconf/backup.conf.t"; cp "$T/bkconf/backup.conf" "$T/bkconf/keep.conf"; mv "$T/bkconf/backup.conf.t" "$T/bkconf/backup.conf"
out=$(bk); [[ "$out" == *"✗ backup overdue: no off-host target set"* ]]; expect "backup check: no off-host target is a failure, not a tick" $?
mv "$T/bkconf/keep.conf" "$T/bkconf/backup.conf"
touch "$WD/services-stopped"; echo $((now - 50 * 3600)) >"$T/backups/.state/last-run"
out=$(run status | plain | grep '^backup'); [[ "$out" == *"live stopped here: final backup kept, last run 50 h ago; hub newest off-host 1 h ago"* ]]
expect "backup status: with live stopped here, status shows the hub's freshness instead of this host's" $?
rm -f "$WD/services-stopped"; echo "$now" >"$T/backups/.state/last-run"
# backup nightly: claude-heavy admission, events, a text at once on failure
printf '#!/bin/bash\necho "$*" >>"%s/bk-args"; [ -f "%s/bk-fail" ] && { echo "backup-all: FAILED: no sign-in database at /x"; exit 1; }; echo "backup-all: ok gauss-x-full.tar.age (9 bytes)"\n' "$T" "$T" >"$T/bk-stub"
printf '#!/bin/bash\necho "heavy $*" >>"%s/heavy.log"; while [ "$1" != -- ]; do shift; done; shift; exec "$@"\n' "$T" >"$T/home/.local/bin/claude-heavy"; chmod +x "$T/home/.local/bin/claude-heavy"
: >"$EV"; : >"$T/bk-args"; GAUSS_BACKUP_ALL="$T/bk-stub" run backup nightly; rc=$?
[ $rc = 0 ] && grep -q -- '--name backup' "$T/heavy.log" && grep -q '"event":"backup_run".*ok gauss-x-full.tar.age' "$EV" && [ "$(cat "$T/bk-args")" = nightly ]
expect "backup nightly: runs backup-all.sh under claude-heavy and records a backup_run event" $?
printf '#!/bin/bash\nexit 75\n' >"$T/home/.local/bin/claude-heavy"
: >"$EV"; GAUSS_BACKUP_ALL="$T/bk-stub" run backup nightly; rc=$?
[ $rc = 0 ] && grep -q 'ran without claude-heavy admission' "$EV" && grep -q '"event":"backup_run".*ok gauss-x' "$EV"
expect "backup nightly: when claude-heavy gives up it runs anyway and says so" $?
rm -f "$T/home/.local/bin/claude-heavy"
: >"$EV"; touch "$T/bk-fail"; GAUSS_BACKUP_ALL="$T/bk-stub" run backup nightly; rc=$?; rm -f "$T/bk-fail"
[ $rc = 1 ] && grep -q '"event":"backup_failed".*no sign-in database' "$EV" && grep -q -- '-key backup-fail -every 6h Gauss: backup failed no sign-in database' "$T/log"
expect "[REQ-OPS-022] backup nightly: a failure is an event and texts at once" $?
touch "$WD/services-stopped"; : >"$T/bk-args"; GAUSS_BACKUP_ALL="$T/bk-stub" run backup nightly; rm -f "$WD/services-stopped"
[ "$(cat "$T/bk-args")" = "nightly --final" ]; expect "backup nightly: with live stopped here it asks for the final archive" $?
unset GAUSS_BACKUP_CONF
# GAU-301 L2: the guard reads /health `data`. Our own stall on 2 checks in a row texts the phone; an upstream
# gap is logged (event, once per 30 min) and never texted, restarted or failed over.
rm -f "$T/kicks.state" "$WD/watch-kicks" "$WD"/*.strikes "$WD/alerts/data-ours" "$WD/alerts/data-upstream"
hj() { printf '{"ok":true,"data":{"verdict":"%s","cause":%s,"ageMs":{"l1":1000,"xray":null,"particles":null,"kp":null,"dst":null}}}' "$1" "$2"; }
BK=uk.lightbound.gauss-backend
HEALTHJSON="$(hj stalled '"ours"')" LOADED="$BK" run awake guard >/dev/null
[[ " $(alerts) " != *" data-ours "* ]]; expect "guard: one check with cause=ours does not text yet" $?
HEALTHJSON="$(hj stalled '"ours"')" LOADED="$BK" run awake guard >/dev/null
[[ " $(alerts) " == *" data-ours "* ]] && [ -z "$(kicked)" ] && grep -q '"event":"alert","label":"data-ours"' "$EV"
expect "guard: cause=ours on 2 consecutive checks texts the phone (rate-limited key, events line) and restarts nothing (REQ-OPS-019)" $?
HEALTHJSON="$(hj fresh null)" LOADED="$BK" run awake guard >/dev/null
HEALTHJSON="$(hj stalled '"ours"')" LOADED="$BK" run awake guard >/dev/null
[[ " $(alerts) " != *" data-ours "* ]]; expect "guard: a recovery in between resets the count of our-stall checks" $?
up_before=$(grep -c '"event":"data_upstream_gap"' "$EV" || true)
for _ in 1 2 3; do HEALTHJSON="$(hj stale '"upstream"')" LOADED="$BK" run awake guard >/dev/null; done
[[ " $(alerts) " != *" data-"* ]] && [ -z "$(kicked)" ] && [ ! -e "$FB/active" ] \
  && [ "$(grep -c '"event":"data_upstream_gap"' "$EV")" = $((up_before + 1)) ]
expect "guard: an upstream gap is logged once, never texted, restarted or failed over (REQ-OPS-020)" $?
HEALTHJSON='{"ok":true,"data":{"verdict":"stalled","cause":"rm -rf"}}' LOADED="$BK" run awake guard >/dev/null
HEALTHJSON='{"ok":true,"data":{"verdict":"stalled","cause":"rm -rf"}}' LOADED="$BK" run awake guard >/dev/null
[ -z "$(kicked)" ] && [[ " $(alerts) " != *" data-"* ]]; expect "guard: a /health data cause outside the enum is ignored" $?
df_line() { HEALTHJSON="$1" run check | plain | grep "data flow"; }
out=$(df_line "$(hj stalled '"ours"')"); [[ "$out" == *"✗ data flow: our ingest stalled (pipeline stalled"* ]]; expect "check: data flow ✗ when our ingest stalled" $?
out=$(df_line "$(hj stale '"upstream"')"); [[ "$out" == *"✓ data flow: upstream gap (pipeline stale; notice only, no restart)"* ]]; expect "check: data flow upstream gap is a ✓ notice" $?
out=$(df_line "$(hj fresh null)"); [[ "$out" == *"✓ data flow: fresh"* ]]; expect "check: data flow fresh" $?
out=$(HEALTHJSON="" run check | plain | grep "data flow"); [[ "$out" == *"✗ data flow: /health has no data section"* ]]; expect "check: data flow ✗ when /health has no data section" $?

# GAU-302: check's learning line reads the untracked candidate registry, falling back to ml/models/
eval "$(sed -n '/^learning_line() {/,/^}/p' "$SCRIPT")"
LC="$T/learn-co"; mkdir -p "$LC/ml/models" "$LC/data/ml"
printf '{"models":[{"version":"kp-old","trained_at":"2026-10-12T04:41:00+00:00","status":"promoted","gate":{"passed":true}}]}' >"$LC/ml/models/registry.json"
out=$(learning_line "$LC"); [[ "$out" == "ok last learning run 2026-10-12 04:41 UTC (kp-old, gate passed, promoted)" ]]
expect "check: learning line falls back to ml/models/registry.json before the first run under data/ml (GAU-302)" $?
printf '{"models":[{"version":"kp-new","trained_at":"2026-12-03T19:00:22+00:00","checked_at":"2026-12-10T19:00:05+00:00","status":"candidate","gate":{"passed":true}}]}' >"$LC/data/ml/registry.json"
out=$(learning_line "$LC"); [[ "$out" == "ok last learning run 2026-12-10 19:00 UTC (kp-new, gate passed, candidate, trained 2026-12-03 19:00 UTC)" ]]
expect "check: learning line reads data/ml and shows the last run, not only the last retrain (GAU-302)" $?
mkdir -p "$T/learn-env"; printf '{"models":[{"version":"kp-env","trained_at":"2026-12-11T01:00:00+00:00","gate":{"passed":false}}]}' >"$T/learn-env/registry.json"
out=$(GAUSS_ML_MODELS_DIR="$T/learn-env" learning_line "$LC"); [[ "$out" == "ok last learning run 2026-12-11 01:00 UTC (kp-env, gate FAILED, ?)" ]]
expect "check: learning line follows GAUSS_ML_MODELS_DIR (GAU-302)" $?
# A failed night must not hide behind the last good one (16 Dec 2026: 8 of 20 nights failed, check showed ✓).
LOGS="$T/learn-logs"; mkdir -p "$LOGS"
printf '%s\n' 'not json' '{"run": "2026-12-11T19:00:05+00:00", "status": "failed", "error": "Traceback\n  File x\nModuleNotFoundError: No module named numpy"}' >"$LOGS/learning.log"
out=$(learning_line "$LC"); [[ "$out" == "warn last nightly learning run FAILED 2026-12-11 19:00 UTC (ModuleNotFoundError: No module named numpy); last good run 2026-12-10 19:00 UTC (kp-new,"* ]]
expect "check: a nightly learning failure after the last good run is a warning" $?
printf '%s\n' '{"run": "2026-12-09T19:00:05+00:00", "status": "failed", "error": "old"}' '{"run": "2026-12-10T19:00:05+00:00", "status": "unchanged"}' >"$LOGS/learning.log"
out=$(learning_line "$LC"); [[ "$out" == "ok last learning run 2026-12-10 19:00 UTC"* ]]; expect "check: an older learning failure followed by a good run is fine" $?
unset LOGS
# The trainer's Python must have numpy, whatever python3 is first on the deployer's PATH.
eval "$(sed -n '/^gates_python_dir() {/,/^}/p; /^learning_python() {/,/^}/p' "$SCRIPT")"
mkdir -p "$T/pynp"; printf '#!/bin/sh\nexit 0\n' >"$T/pynp/python3"; chmod +x "$T/pynp/python3"
[ "$(GATES_PYTHON="$T/pynp/python3" learning_python)" = "$T/pynp/python3" ]; expect "nightly learning runs a python3 that has numpy" $?
out=$(gates_python_dir() { return 1; }; learning_python 2>&1); [[ "$out" == *"no python3 with numpy"*"$(command -v python3)" ]]; expect "nightly learning: no numpy anywhere is said at install" $?
grep -q '^    "$learnpy" -I ml/train/nightly.py' "$SCRIPT"; expect "the learning agent is written with that python3" $?
out=$(learning_line "$T/learn-none"); [[ "$out" == "no no learning run recorded yet"* ]]; expect "check: learning line says no run when no registry exists" $?

# GAU-309 (REQ-OPS-050): check shows one line per device from the device-needs records
eval "$(sed -n '/^devices_lines() {/,/^}/p' "$SCRIPT")"
DV="$T/devices"; rm -rf "$DV"
out=$(GAUSS_DEVICES_DIR="$DV" devices_lines); [ -z "$out" ]; expect "check: devices line is silent until the needs records exist" $?
mkdir -p "$DV"; DNOW=1796900000
drec() { python3 -I - "$DV/$1.json" "$1" "$2" "$3" "$4" <<'PY'
import json, sys, datetime
f, dev, at, src, needs = sys.argv[1:]
json.dump({"v": 1, "device": dev, "source": src, "at": datetime.datetime.fromtimestamp(int(at), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "headroom": {"room_gb": 0.8, "swap_gb": 6.1, "swap_state": "cold", "swap_eta_h": 9}, "power": {"on_ac": True, "battery_pct": 47, "charger_w": 8},
           "link": {"class": "OK", "path": "relay"}, "admission": "limited", "needs": json.loads(needs), "policy": {"stale_min": 15}}, open(f, "w"))
PY
}
drec judith $((DNOW - 60)) local '[{"code":"defer-until-ac","auto_safe":true,"action":"hold-heavy","level":"risk"},{"code":"charge-now","auto_safe":false,"action":"josh","level":"warn"},{"code":"evil","auto_safe":false,"action":"sudo","level":"warn"}]'
drec talos $((DNOW - 120)) hub '[]'
drec vps $((DNOW - 7200)) hub '[]'
echo '{"set_by":"gauss-triage"}' >"$DV/hold-heavy.json"
out=$(GAUSS_DEVICES_DIR="$DV" GAUSS_DEVICES_NOW=$DNOW devices_lines)
[ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = 3 ]; expect "check: devices line, one per device record (flags skipped)" $?
[[ "$out" == *"ok judith ✗ RAM room 0.8 GB, swap 6.1 GB cold (ceiling ~9 h), battery 47%, charger 8 W, link OK relay, admission limited → defer-until-ac, charge-now (Josh)"* ]]
expect "check: devices line names headroom, swap state, charger watts, link and needs" $?
[[ "$out" != *evil* ]]; expect "check: devices line drops codes outside the allowlist" $?
[[ "$out" == *"ok talos (hub) ✓"* && "$out" == *"ok vps (hub) ? unknown (record 120 min old)"* ]]; expect "check: devices line marks hub records and says unknown when stale" $?

[ -z "$JUNIT" ] || junit_write gauss-services "$JUNIT"
echo "gauss-services: $pass passed, $failed failed"
[ "$failed" = 0 ]
