#!/bin/bash
# staging.sh: a staging/dev copy of Gauss on Talos (the Kali gate box), always on, for the team and for
# real-browser testing. It holds NO real secrets and NO real user data: a fresh auth database with one
# synthetic admin, random secrets made on Talos, and empty data. Never copy judith's .env, .auth.db,
# data/ or keys here: the `gate` user runs untrusted PR code on Talos and can reach every loopback port.
#
# On Talos (as pallas117, never root, never sudo):
#   staging.sh setup <sha> [--dry-run]    first install: checkout, env file, units, build, admin, start
#   staging.sh update <sha> [--dry-run]   fetch <sha> from the bare repo, npm ci only if package-lock.json
#                                         changed, build, migrate, restart both units, check health
#   staging.sh status                     one line: sha, units, HTTP codes, memory
#   staging.sh units                      print the two systemd --user units (what setup writes)
# From the Mac:
#   staging.sh deploy <sha> [--dry-run]   push <sha> as main to Talos ~/git/constellation.git, then run
#                                         update there detached (survives a dropped link) and wait for it
#
# What runs (all 127.0.0.1 only, systemd --user units with Restart=on-failure and memory caps):
#   gauss-staging-backend.service   node backend (prebuilt, else tsx)   127.0.0.1:3101  MemoryMax=1536M
#   gauss-staging-frontend.service  vite preview of the built site      127.0.0.1:8180  MemoryMax=512M
# Reach it from the Mac: talos-ssh -N -L 8180:127.0.0.1:8180 -L 3101:127.0.0.1:3101, then http://localhost:8180
#
# Only commits on the bare repo's main are deployed: staging runs as pallas117, whose home holds the
# memory replica and the garden, so unreviewed PR code must never run here (that is the gate user's job).
#
# Layout (STAGING_HOME, default ~/staging, mode 700):
#   constellation/   the checkout (detached at the deployed sha)
#   data/            auth.db, mesh/, commerce/, bedrock/ (synthetic only)
#   staging.env      0600: BETTER_AUTH_SECRET, DEVICE_AUTH_SECRET, STAGING_ADMIN_EMAIL/PASSWORD (made here)
#   state/           deployed sha, lock hash, admin marker, last update log and rc
#   bin/staging.sh   a copy of this script (update.sh runs it, so an update never runs a file it rewrites)
#   update.sh        wrapper: update.sh <sha>
set -euo pipefail

SH="${STAGING_HOME:-$HOME/staging}"
REPO="${STAGING_REPO:-$HOME/git/constellation.git}"
NODE_DIR="${STAGING_NODE_DIR:-/opt/node26/bin}"
API_PORT="${STAGING_BACKEND_PORT:-3101}"
WEB_PORT="${STAGING_WEB_PORT:-8180}"
UNIT_DIR="${STAGING_UNIT_DIR:-$HOME/.config/systemd/user}"
ADMIN_EMAIL="${STAGING_ADMIN_EMAIL:-admin@staging.invalid}"
BACKEND_MAX="${STAGING_BACKEND_MAX:-1536M}"
FRONTEND_MAX="${STAGING_FRONTEND_MAX:-512M}"
HEALTH_S="${STAGING_HEALTH_S:-90}"
SSH_CMD="${STAGING_SSH:-talos-ssh}"           # Mac side: the pinned wrapper (never plain ssh)
REMOTE_REPO="${STAGING_REMOTE_REPO:-git/constellation.git}"
CO="$SH/constellation"; DATA="$SH/data"; ENVF="$SH/staging.env"; ST="$SH/state"
UNITS=(gauss-staging-backend.service gauss-staging-frontend.service)
DRY=0

say() { printf '==> %s\n' "$*"; }
die() { printf 'staging: %s\n' "$*" >&2; exit "${RC:-1}"; }
run() { if [ "$DRY" = 1 ]; then printf '    would run: %s\n' "$*"; else "$@"; fi; }
code() { local c; c=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" 2>/dev/null) || true; [ -n "$c" ] && [ "$c" != 000 ] && echo "$c" || echo down; }
valid_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
refuse_root() { [ "$(id -u)" != 0 ] || die "do not run this as root"; }
npath() { printf '%s:/usr/local/bin:/usr/bin:/bin' "$NODE_DIR"; }

unit_backend() {
  cat <<EOF
# Gauss STAGING backend (synthetic data only). Written by scripts/ops/talos/staging.sh; edits are overwritten.
[Unit]
Description=Gauss staging backend (127.0.0.1:$API_PORT, synthetic data, no real secrets)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$CO
Environment=PATH=$(npath)
Environment=PROXY_HOST=127.0.0.1
Environment=PROXY_PORT=$API_PORT
Environment=GAUSS_PUBLIC_URL=http://localhost:$WEB_PORT
Environment=BETTER_AUTH_URL=http://localhost:$WEB_PORT
Environment=ALLOWED_ORIGINS=http://localhost:$WEB_PORT,http://127.0.0.1:$WEB_PORT
Environment=AUTH_DB_PATH=$DATA/auth.db
Environment=MESH_STORE_PATH=$DATA/mesh/devices.json
Environment=MESH_BUNDLE_PATH=$DATA/mesh/bundles
Environment=COMMERCE_DB_PATH=$DATA/commerce/commerce.db
Environment=GAUSS_BEDROCK_DIR=$DATA/bedrock
# Never the memory replica on this box (127.0.0.1:3022 holds operator notes).
Environment=GAUSS_MEMORY_URL=off
EnvironmentFile=$ENVF
# Prebuilt by staging.sh update (like the Mac's live agent); tsx when the prebuild failed.
ExecStart=/bin/sh -c 'if [ -f backend/server.js ]; then exec node backend/server.js; else exec node --import tsx backend/server.ts; fi'
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
UMask=0077
MemoryMax=$BACKEND_MAX
TasksMax=256

[Install]
WantedBy=default.target
EOF
}

unit_frontend() {
  cat <<EOF
# Gauss STAGING frontend: vite preview of the built site; /api and /ws go to the staging backend.
# Written by scripts/ops/talos/staging.sh; edits are overwritten.
[Unit]
Description=Gauss staging frontend (127.0.0.1:$WEB_PORT, built site)
After=gauss-staging-backend.service

[Service]
Type=simple
WorkingDirectory=$CO
Environment=PATH=$(npath)
Environment=GAUSS_API_TARGET=http://127.0.0.1:$API_PORT
ExecStart=$NODE_DIR/node node_modules/vite/bin/vite.js preview --config frontend/vite.config.ts --host 127.0.0.1 --port $WEB_PORT --strictPort
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
UMask=0077
MemoryMax=$FRONTEND_MAX
TasksMax=128

[Install]
WantedBy=default.target
EOF
}

write_units() { # write_units: 0 when nothing changed, 10 when a unit was (or would be) written
  local changed=0 u body
  run mkdir -p "$UNIT_DIR"
  for u in "${UNITS[@]}"; do
    if [ "$u" = "${UNITS[0]}" ]; then body=$(unit_backend); else body=$(unit_frontend); fi
    if [ -f "$UNIT_DIR/$u" ] && printf '%s\n' "$body" | cmp -s - "$UNIT_DIR/$u"; then continue; fi
    changed=1
    if [ "$DRY" = 1 ]; then echo "    would write $UNIT_DIR/$u"; else printf '%s\n' "$body" >"$UNIT_DIR/$u"; echo "    wrote $UNIT_DIR/$u"; fi
  done
  [ "$changed" = 0 ] || return 10
}

rand_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
rand_pw() { head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'; }

make_env() { # the 0600 env file, made once on this machine; never printed
  if [ -f "$ENVF" ]; then echo "    $ENVF: already there (kept)"; return 0; fi
  if [ "$DRY" = 1 ]; then echo "    would create $ENVF (0600: random BETTER_AUTH_SECRET, DEVICE_AUTH_SECRET, admin password)"; return 0; fi
  ( umask 077
    { echo "# Gauss STAGING only. Synthetic; never copy real values here or this file elsewhere."
      echo "BETTER_AUTH_SECRET=$(rand_hex 32)"
      echo "DEVICE_AUTH_SECRET=$(rand_hex 32)"
      echo "STAGING_ADMIN_EMAIL=$ADMIN_EMAIL"
      echo "STAGING_ADMIN_PASSWORD=$(rand_pw)"
    } >"$ENVF.tmp" && mv "$ENVF.tmp" "$ENVF" )
  chmod 600 "$ENVF"
  echo "    created $ENVF (0600)"
}

lock_hash() { { sha256sum "$CO/package-lock.json" 2>/dev/null || shasum -a 256 "$CO/package-lock.json" 2>/dev/null; } | cut -d' ' -f1; }

prebuild_backend() { # like gauss-services.sh prebuild_backend: .js beside the .ts; tsx if it fails
  local esb="$CO/node_modules/esbuild/bin/esbuild" run=()
  (cd "$CO" && find backend shared -name '*.js' ! -path '*/node_modules/*' -print0 | git check-ignore -z --stdin 2>/dev/null | xargs -0 rm -f) || true
  [ -f "$esb" ] || { echo "    no esbuild: the backend runs through tsx"; return 0; }
  run=("$NODE_DIR/node" "$esb"); [ "$(head -c 2 "$esb")" != "#!" ] && [ -x "$esb" ] && run=("$esb")
  if (cd "$CO" && find backend shared -name '*.ts' ! -name '*.test.ts' ! -name '*.d.ts' ! -path '*/node_modules/*' -print0 \
      | xargs -0 "${run[@]}" --outdir=. --outbase=. --format=esm --platform=node --target=node26 --log-level=error) \
    && (cd "$CO" && "$NODE_DIR/node" --check backend/server.js); then
    echo "    backend prebuilt"
  else
    rm -f "$CO/backend/server.js"; echo "    prebuild failed: the backend runs through tsx" >&2
  fi
}

ensure_admin() { # one synthetic admin, created once, straight into the staging auth.db
  [ ! -f "$ST/admin-created" ] || { echo "    admin: already created"; return 0; }
  if [ "$DRY" = 1 ]; then echo "    would create the synthetic admin $ADMIN_EMAIL and give it the admin role"; return 0; fi
  # The password reaches node through --env-file only: never argv, never the log.
  # Sign-up is invite-only (SIGNUP_ALLOWED_EMAILS, backend/sso-policy.ts): allow just this address, just here.
  (cd "$CO" && AUTH_DB_PATH="$DATA/auth.db" SIGNUP_ALLOWED_EMAILS="$ADMIN_EMAIL" "$NODE_DIR/node" --env-file="$ENVF" --import tsx --input-type=module -e '
    const { auth } = await import("./backend/better-auth.ts");
    try {
      await auth.api.signUpEmail({ body: { email: process.env.STAGING_ADMIN_EMAIL, password: process.env.STAGING_ADMIN_PASSWORD, name: "Staging Admin" } });
      console.log("    admin account created");
    } catch (e) {
      if (!/exist/i.test(String(e?.message ?? e))) throw e;
      console.log("    admin account already exists");
    }')
  (cd "$CO" && AUTH_DB_PATH="$DATA/auth.db" "$NODE_DIR/node" --env-file="$ENVF" --import tsx backend/scripts/set-role.ts "$ADMIN_EMAIL" admin) | sed 's/^/    /'
  date -u +%FT%TZ >"$ST/admin-created"
}

health() { # health [seconds]: frontend / 200, backend /health 200, a staff route 401 without a session
  local until=$(( $(date +%s) + ${1:-$HEALTH_S} )) f b u
  while :; do
    f=$(code "http://127.0.0.1:$WEB_PORT/"); b=$(code "http://127.0.0.1:$API_PORT/health"); u=$(code "http://127.0.0.1:$API_PORT/api/mesh/devices")
    [ "$f" = 200 ] && [ "$b" = 200 ] && [ "$u" = 401 ] && { echo "    healthy: frontend / $f, backend /health $b, /api/mesh/devices (no session) $u"; return 0; }
    [ "$(date +%s)" -lt "$until" ] || { echo "    NOT healthy: frontend / $f, backend /health $b, /api/mesh/devices $u (journalctl --user -u gauss-staging-backend -n 50)" >&2; return 1; }
    sleep 3
  done
}

cmd_update() { # cmd_update <sha>
  local sha=${1:-} old prev_lock new_lock rc=0
  valid_sha "$sha" || die "update needs a full 40-character sha"
  refuse_root
  [ -d "$REPO" ] || die "no bare repo at $REPO (push to it from the Mac first: staging.sh deploy <sha>)"
  [ -d "$CO/.git" ] || [ "$DRY" = 1 ] || die "no checkout at $CO: run setup first"
  git --git-dir="$REPO" cat-file -e "$sha^{commit}" 2>/dev/null || die "$sha is not in $REPO: push it first"
  git --git-dir="$REPO" merge-base --is-ancestor "$sha" refs/heads/main 2>/dev/null \
    || die "$sha is not on main in $REPO: staging runs reviewed main commits only (it runs as pallas117)"
  if [ "$DRY" = 0 ]; then mkdir -p "$ST"; mkdir "$ST/lock" 2>/dev/null || die "another update holds $ST/lock (remove it if no update is running)"; trap 'rmdir "$ST/lock" 2>/dev/null || true' EXIT; fi
  say "checkout $sha"
  run git -C "$CO" fetch -q origin '+refs/heads/main:refs/remotes/origin/main'
  run git -C "$CO" -c advice.detachedHead=false checkout -q --detach "$sha"
  export PATH; PATH="$(npath)"
  say "dependencies"
  prev_lock=$(cat "$ST/lock.sha256" 2>/dev/null || true); new_lock=$(lock_hash || true)
  if [ -d "$CO/node_modules" ] && [ -n "$new_lock" ] && [ "$prev_lock" = "$new_lock" ]; then echo "    package-lock.json unchanged: npm ci skipped"
  else
    if [ "$DRY" = 1 ]; then echo "    would run: npm ci (package-lock.json changed or no node_modules)"
    else (cd "$CO" && nice -n 10 "$NODE_DIR/npm" ci --no-audit --no-fund >/dev/null) && echo "$new_lock" >"$ST/lock.sha256"; fi
  fi
  say "build"
  if [ "$DRY" = 1 ]; then echo "    would run: vite build (VITE_HELIO_PROXY_URL=same-origin) and prebuild the backend"
  else
    (cd "$CO" && VITE_HELIO_PROXY_URL=same-origin nice -n 10 "$NODE_DIR/node" node_modules/vite/bin/vite.js build --config frontend/vite.config.ts >/dev/null)
    prebuild_backend
  fi
  say "auth database (synthetic)"
  run mkdir -p "$DATA/mesh" "$DATA/commerce" "$DATA/bedrock"
  if [ "$DRY" = 1 ]; then echo "    would run: auth:migrate with AUTH_DB_PATH=$DATA/auth.db"
  else (cd "$CO" && AUTH_DB_PATH="$DATA/auth.db" "$NODE_DIR/node" --env-file="$ENVF" --import tsx backend/scripts/auth-migrate.ts) | sed 's/^/    /'; fi
  ensure_admin
  say "units"
  write_units || rc=$?
  [ "$rc" = 0 ] || [ "$rc" = 10 ] || return "$rc"
  if [ "$rc" = 10 ]; then run systemctl --user daemon-reload; run systemctl --user enable "${UNITS[@]}"; fi
  run systemctl --user restart "${UNITS[@]}"
  [ "$DRY" = 1 ] && { echo "    dry run: nothing changed"; return 0; }
  say "health"
  health || return 1
  echo "$sha $(date +%s)" >"$ST/deployed"
  # Keep the runner copy current, written beside and renamed (never in place while bash reads it).
  if [ -f "$CO/scripts/ops/talos/staging.sh" ]; then
    install -m 700 "$CO/scripts/ops/talos/staging.sh" "$SH/bin/staging.sh.new" && mv -f "$SH/bin/staging.sh.new" "$SH/bin/staging.sh"
  fi
  cmd_status
}

cmd_setup() { # cmd_setup <sha>
  local sha=${1:-}
  valid_sha "$sha" || die "setup needs a full 40-character sha"
  refuse_root
  [ "$DRY" = 1 ] || [ "$(uname -s)" = Linux ] || die "setup runs on Talos (Linux); use --dry-run elsewhere"
  say "layout under $SH (700)"
  run mkdir -p "$SH/bin" "$ST" "$DATA"
  run chmod 700 "$SH" "$DATA"
  [ -d "$REPO" ] || die "no bare repo at $REPO: push to it from the Mac first (staging.sh deploy <sha> creates it)"
  if [ -d "$CO/.git" ]; then echo "    checkout: already at $CO"; else run git clone -q --no-checkout "$REPO" "$CO"; fi
  say "staging env file"
  make_env
  say "runner copy and update.sh"
  local self; self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  if [ "$DRY" = 1 ]; then echo "    would copy $self to $SH/bin/staging.sh and write $SH/update.sh"
  else
    [ "$self" = "$SH/bin/staging.sh" ] || install -m 700 "$self" "$SH/bin/staging.sh"
    printf '#!/bin/bash\n# update.sh <sha>: deploy a main commit already pushed to %s (see scripts/ops/talos/staging.sh)\nexec bash "%s/bin/staging.sh" update "$@"\n' "$REPO" "$SH" >"$SH/update.sh"
    chmod 700 "$SH/update.sh"
  fi
  [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo unknown)" = yes ] \
    || echo "    WARNING: user lingering is off: the units stop at logout. Josh: add 'loginctl enable-linger $(id -un)' to ~/talos-kit/talos-sudo-once.sh"
  cmd_update "$sha"
}

cmd_status() {
  local sha=- when=- b f mb mf
  [ -f "$ST/deployed" ] && read -r sha when <"$ST/deployed"
  [ "$when" = - ] || when=$(date -d "@$when" '+%F %H:%M' 2>/dev/null || echo "$when")
  b=$(systemctl --user is-active "${UNITS[0]}" 2>/dev/null || true); f=$(systemctl --user is-active "${UNITS[1]}" 2>/dev/null || true)
  mb=$(systemctl --user show -p MemoryCurrent --value "${UNITS[0]}" 2>/dev/null || true); mf=$(systemctl --user show -p MemoryCurrent --value "${UNITS[1]}" 2>/dev/null || true)
  [[ "$mb" =~ ^[0-9]+$ ]] && mb="$((mb / 1048576))M" || mb=-; [[ "$mf" =~ ^[0-9]+$ ]] && mf="$((mf / 1048576))M" || mf=-
  printf 'staging %s (deployed %s) | backend :%s %s /health %s mem %s/%s | frontend :%s %s / %s mem %s/%s\n' \
    "${sha:0:7}" "$when" "$API_PORT" "${b:-unknown}" "$(code "http://127.0.0.1:$API_PORT/health")" "$mb" "$BACKEND_MAX" \
    "$WEB_PORT" "${f:-unknown}" "$(code "http://127.0.0.1:$WEB_PORT/")" "$mf" "$FRONTEND_MAX"
}

cmd_deploy() { # Mac side: push <sha> to Talos main, run update there detached, wait for its rc
  local sha=${1:-} opts remote_host i rc
  valid_sha "$sha" || die "deploy needs a full 40-character sha"
  git cat-file -e "$sha^{commit}" 2>/dev/null || die "$sha is not in this checkout"
  git merge-base --is-ancestor "$sha" origin/main 2>/dev/null || die "$sha is not on origin/main"
  opts=$("$SSH_CMD" --opts) || die "$SSH_CMD --opts failed"
  remote_host="pallas117@${TALOS_HOST:-talos.tail4f9ebe.ts.net}"
  say "bare repo on Talos (created if missing)"
  run "$SSH_CMD" "test -d ~/$REMOTE_REPO || { git init -q --bare ~/$REMOTE_REPO && git -C ~/$REMOTE_REPO config receive.shallowUpdate true && echo created; }" </dev/null
  say "push $sha as main"
  if [ "$DRY" = 1 ]; then echo "    would run: git push $remote_host:$REMOTE_REPO $sha:refs/heads/main"
  else GIT_SSH_COMMAND="ssh $opts" git push -q "$remote_host:$REMOTE_REPO" "$sha:refs/heads/main"; fi
  say "update on Talos (detached; log ~/staging/state/update.log)"
  local first=update; "$SSH_CMD" 'test -x ~/staging/update.sh' </dev/null 2>/dev/null || first=setup
  if [ "$first" = setup ]; then
    # First time: ship this script from the pushed commit (not from this working tree) and run setup.
    run "$SSH_CMD" "mkdir -p ~/staging/bin ~/staging/state && chmod 700 ~/staging && git --git-dir=\$HOME/$REMOTE_REPO show $sha:scripts/ops/talos/staging.sh >~/staging/bin/staging.sh && chmod 700 ~/staging/bin/staging.sh" </dev/null
  fi
  run "$SSH_CMD" "cd ~/staging && rm -f state/update.rc && setsid nohup bash -c 'bash ~/staging/bin/staging.sh $first $sha >state/update.log 2>&1; echo \$? >state/update.rc' </dev/null >/dev/null 2>&1 &" </dev/null
  [ "$DRY" = 1 ] && return 0
  for i in $(seq 1 120); do
    sleep 10
    rc=$("$SSH_CMD" 'cat ~/staging/state/update.rc 2>/dev/null' </dev/null 2>/dev/null || true)
    [ -n "$rc" ] && break
  done
  "$SSH_CMD" 'tail -n 15 ~/staging/state/update.log' </dev/null || true
  [ "${rc:-}" = 0 ] || die "update on Talos did not pass (rc=${rc:-still running after 20 min})"
}

main() {
  local verb=${1:-}; shift || true
  local args=() a
  for a in "$@"; do case "$a" in --dry-run) DRY=1 ;; *) args+=("$a") ;; esac; done
  case "$verb" in
    setup) cmd_setup "${args[@]:-}" ;;
    update) cmd_update "${args[@]:-}" ;;
    status) cmd_status ;;
    units) unit_backend; echo; unit_frontend ;;
    deploy) cmd_deploy "${args[@]:-}" ;;
    *) sed -n '2,24p' "$0"; exit 2 ;;
  esac
}
main "$@"
