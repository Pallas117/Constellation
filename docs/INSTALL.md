# Gauss pilot: install and runbook (Fleet Integration v0.1)

For the engineer running a single-tenant Gauss pilot on their own machine or VM. The API
reference is [`docs/api/openapi.json`](api/openapi.json) (OpenAPI 3.1). Anything marked
**UNVERIFIED** has not been tested by us on that setup; ask Lightbound before relying on it.

## 1. What runs

- **Backend** (`backend/server.ts`), on 127.0.0.1:3001. Every 5 s it builds a refined
  space-weather point from public feeds and stores it. It serves the data API, trust records and
  sign-in.
- **Web app**, built once and served by `vite preview` on 127.0.0.1:8080. It forwards `/api` and
  `/ws` to the backend (`frontend/vite.config.ts`).
- **State** lives in two SQLite files and local directories (section 8). No external database
  or cloud service is needed.
- **Network**: outbound HTTPS only, to the public data providers: `services.swpc.noaa.gov`
  (NOAA SWPC: L1 solar wind, GOES, Kp, Kyoto Dst), `kp.gfz.de` (GFZ Potsdam Kp, fallback and
  cross-check), `vires.services` (ESA), `cdaweb.gsfc.nasa.gov`
  and `lasp.colorado.edu` (NASA MMS), `darts.isas.jaxa.jp` (JAXA ERG). No inbound port is needed;
  you choose who can reach the web app.

**Where it runs.** Today the live copy runs on a Mac (Judith) through `scripts/ops/gauss-services.sh`. The always-on hub is a
Linux VPS on the tailnet, set up by `scripts/ops/vps/bootstrap.sh`; moving the live data there is the cutover in
[`scripts/ops/vps/README.md` §9](../scripts/ops/vps/README.md) (GAU-282). On the VPS the stores live under `/var/lib/gauss`
and the settings in `/etc/gauss/hub.env`, not in the checkout.

## 2. Prerequisites

| Need | Detail |
|---|---|
| Node.js 22 | Pinned in `.nvmrc`. Install and run with the same Node: `better-sqlite3` is a native module built for the Node that installs it. |
| git | To fetch releases. |
| OS | macOS is the reference install. Linux (x86-64 or arm64) is expected to work, as the stack is Node and SQLite only: **UNVERIFIED**. Windows is not supported. |
| RAM | The running stack peaks at about 0.65 GB (measured on the reference install). Allow 2 GB: the backend-memory measure turns amber at 1 GB and red at 2 GB (`backend/lib/tpm.ts`), and `npm ci` and the build need more than running does. |
| Disk | Telemetry grows about 14-23 GB a year (measured). Keep at least 10 GB free on the data volume at all times (the disk measure turns amber at 10 GB free, red at 3 GB). For a one-year pilot, plan on 40 GB or more for data, plus the code and dependencies (a few GB, **UNVERIFIED**). |
| Optional | `sqlite3` command-line tool for online backups; `python3` only for the nightly model retraining in `ml/`, which the API does not need. |

Run everything as an ordinary user. No step needs root.

## 3. Get the code at a release

```sh
git clone <repository URL from Lightbound> gauss
cd gauss
git checkout <release tag>     # vX.Y.Z (scripts/release/create-tag.sh); the first tag is still pending
nvm use                        # or select Node 26 another way
npm ci
```

## 4. Configure

Settings go in `.env` in the checkout root; `npm run dev:proxy`, `npm run org` and the
`npm run auth:*` scripts read it (`--env-file-if-exists=.env` in `package.json`).
`.env.example` lists the names. `npm run env:check` lists names missing from your `.env`
without printing values; `npm run check:backend-env` shows backend settings with secrets
masked. Run `chmod 600 .env`. Never commit `.env` (it is git-ignored), never paste it into a
ticket, and never put a key or secret in a URL.

**Keep data outside the checkout.** By default telemetry goes to `data/bedrock/telemetry.jsonl`
inside the checkout. It is git-ignored now; older releases tracked a sample file there, and moving
between the two with a backend writing to it makes `git checkout` refuse or overwrite the file
(see Troubleshooting). Point the four storage variables below at a data directory of your choice.

| Variable | Default | Secret | Purpose |
|---|---|---|---|
| `NODE_ENV` | unset | no | Set `production`: the sign-in bypass can never apply and (origins are exact-match whatever NODE_ENV is; see `ALLOWED_ORIGINS`) (`backend/auth.ts`, `backend/server.ts`). The reference install does not set it, so production mode end to end is **UNVERIFIED**. |
| `PROXY_HOST` / `PROXY_PORT` | `127.0.0.1` / `3001` | no | Backend address. Keep loopback; the server warns on `0.0.0.0`. |
| `ALLOWED_ORIGINS` | `http://localhost:8080,http://127.0.0.1:8080,http://localhost:5173,http://127.0.0.1:5173,http://localhost:3001,http://127.0.0.1:3001` | no | Comma-separated origins allowed by CORS, the WebSocket check and sign-in. Exact match only (`backend/lib/allowed-origins.ts`): include the exact URL people open; `*`, `null` and non-http(s) entries are ignored with a warning. |
| `BETTER_AUTH_URL` | unset | no | The URL people open. Read by the better-auth library, which warns when it is unset. |
| `BETTER_AUTH_SECRET` | unset | **yes** | Long random value that signs sessions. Read by better-auth itself, not by Gauss code; required in production per better-auth's documentation (**UNVERIFIED** here). |
| `AUTH_REQUIRED` | `true` | no | Never set `false` outside your own machine: that bypass makes every visitor an admin. It is honoured only when `NODE_ENV` is `development` or `test`; unset, `production` or anything else keeps sign-in required. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | unset | **secret: the `_SECRET`** | Google sign-in, on only when both are set. Callback: `<BETTER_AUTH_URL>/api/auth/callback/google`. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | unset | **secret: the `_SECRET`** | GitHub sign-in, as above, callback `.../github`. |
| `SSO_ALLOWED_DOMAIN` | Lightbound's own domain | no | Single sign-on may create accounts only for this email domain: set yours if SSO is on (`backend/sso-policy.ts`). |
| `SSO_ALLOWED_EMAILS` | empty | no | Extra individual addresses allowed through SSO. |
| `SIGNUP_ALLOWED_EMAILS` | empty | no | Email and password sign-up is by invitation: only these exact addresses (comma list) may create an account, everyone else gets 403. Empty means sign-up is closed, so add your own address before the first sign-up (`backend/sso-policy.ts`). |
| `GAUSS_BEDROCK_DIR` | `data/bedrock` in the checkout | no | Telemetry: `telemetry.jsonl` and `archive/`. |
| `GAUSS_TELEMETRY_KEEP_LINES` | `40000` (minimum 25000) | no | Lines kept live, about 3 days; older lines move to `archive/` (`backend/lib/telemetry-retention.ts`). |
| `GAUSS_TELEMETRY_ARCHIVE_HOURS` | `24` | no | Hours between archive runs; `0` turns archiving off. |
| `COMMERCE_DB_PATH` | `data/commerce/commerce.db` (relative to the working directory) | file is sensitive | Organisations, API-key hashes, usage, trust-record log. |
| `MESH_STORE_PATH` / `MESH_BUNDLE_PATH` | `data/mesh/devices.json` / `data/mesh/bundles` | files are sensitive | Argo device registry and bundles; unused unless you enrol Argo devices. |
| `CYBERTIGER_ENABLED` | `true` | no | The intrusion guard on every `/api` request. Keep it on. |
| `CYBERTIGER_RATE_LIMIT_MAX` / `_WINDOW_MS` | `120` / `60000` | no | Requests per IP per window, across all of `/api`. |
| `CYBERTIGER_AUTH_FAILURE_THRESHOLD` / `_WINDOW_MS` | `8` / `300000` | no | This many 401/403 responses from one IP in the window block it... |
| `CYBERTIGER_AUTO_BLOCK_SECONDS` | `900` | no | ...for this long. |
| `CYBERTIGER_MAX_EVENTS` | `5000` | no | Security events kept in memory. |
| `DEVICE_AUTH_SECRET` | unset | **yes** | 32 or more random characters; device proofs are off while unset. `DEVICE_PROOF_TTL_MS` (default `60000`) sets their lifetime. |
| `LOCAL_INFER_URL` | unset | no | External ML inference service; unset uses the built-in heuristic nowcast. |
| `GAUSS_MEMORY_URL` | `http://127.0.0.1:3002` | no | Knowledge-memory sidecar for the operator console (loopback only). Set `off` if you don't run it; the console then hides its search panel. |
| `GAUSS_MMS` | on | no | MMS CDAWeb polling every 10 min, which feeds the reconnection vectors. `0` stops it and drops MMS from the source status. |
| `GAUSS_LASP` | on | no | MMS LASP SDC burst-window polling every 60 s. Only its reachability is used (source status); `0` stops it and drops it from the source status. |
| `GAUSS_SWAP_TIMER` | on | no | Device swap rebalance every `SWAP_BALANCE_INTERVAL_MS`; a tick does nothing while no device is registered. `0` stops it, and with it the automatic `needs_reauth` for devices whose health score falls below 45. |
| `GAUSS_NATIVE_MHD` | off | no | `1` loads the optional C++ MHD kernel. Build it first with `npm run build:native` (needs a C++ toolchain); installs no longer build it. The TypeScript formulas give the same numbers. |
| `GAUSS_BACKEND_URL` | `http://127.0.0.1:3001` | no | Backend address for `npm run tpm`. Set it in that command's environment: `npm run tpm` does not read `.env`. |
| `GAUSS_API_TARGET` | `http://127.0.0.1:3001` | no | Where the web app forwards `/api` and `/ws`. Set it in the environment of `npm run preview`, which does not read it from `.env`. |

Leave these unset for a data-API pilot: `OFFICIAL_SOURCES_ONLY` (`false`), `MESH_EXIT_NODES`,
`TRAINING_SCRIPT_PATH` (`ml/train/train_kp.py`), `CLOSED_LOOP_SCRIPT` (`scripts/closed-loop.sh`),
`SWAP_BALANCE_INTERVAL_MS` (`45000`), `DEVICE_SWAP_THERMAL_THRESHOLD_C` (`70`),
`DEVICE_SWAP_DEFAULT_COMPUTE_PERCENT` (`70`), `DEVICE_SWAP_DEFAULT_POWER_W` (`120`).

## 5. First start

```sh
npm run auth:migrate                        # creates the sign-in tables in .auth.db; safe to re-run
npm run check:backend-env
VITE_HELIO_PROXY_URL=same-origin npm run build
npm run dev:proxy                           # the backend entry point, despite the name
npm run preview                             # in a second terminal: web app on 127.0.0.1:8080
```

Sign-up is by invitation: put your address in `SIGNUP_ALLOWED_EMAILS` in `.env` and restart the
backend first (any other address gets 403). Then open http://127.0.0.1:8080 and create your account. Make yourself admin with
`npm run auth:set-role -- <email> admin`. Roles build on each other: `user` (live view, own API
keys) < `staff` < `operator` (operator console) < `admin`. New accounts start as `user`.

To keep it running, put both commands under your process supervisor (systemd, launchd) as an
ordinary user, working directory = the checkout, restart on failure, output to a log file.
`scripts/ops/gauss-services.sh` is our own macOS setup; read it as an example, don't run it as is.

To reach the web app from other machines, put your own TLS reverse proxy on the same host in
front of 127.0.0.1:8080 and have it set `X-Forwarded-For` (CyberTiger trusts that header only
from a loopback peer, so per-client limits keep working). Add the HTTPS URL to `ALLOWED_ORIGINS`
and `BETTER_AUTH_URL`. `vite preview` accepts only local and Tailscale host names
(`preview.allowedHosts` in `frontend/vite.config.ts`), so the proxy must send
`Host: 127.0.0.1:8080` or that list must be extended. Remote access this way is **UNVERIFIED**;
agree the setup with Lightbound.

## 6. Health checks

- `curl -s http://127.0.0.1:3001/health` returns `{"ok":true,"timestamp":"…","tpm":{"status":"green","red":[]}}`.
  It needs no credentials and shows no values. `ok` is true whenever the process answers; judge
  health by `tpm.status` (`green`, `amber`, `red`, `insufficient`) and the ids in `red`.
- `npm run tpm` (or `npm run tpm -- --url <backend URL>`) exits 0 for green or insufficient,
  1 amber, 2 red, 3 unreachable. Use it from your monitoring. `insufficient` is normal for a
  while after start, until every measure has a value (forecast skill needs resolved forecasts).
- Data is flowing (key in an environment variable, never on the command line or in a URL):
  `curl -s -H "Authorization: Bearer $GAUSS_API_KEY" http://127.0.0.1:3001/api/v1/data/sources/status`
  shows each upstream source's health; `/api/v1/data/space-weather/latest` returns the newest
  point. In a point, `quality.tier` 0 is live and 3 is stale: treat tier-3 values as unknown.
- Measure values (data age, tick latency, disk, memory and so on) are at `GET /api/system/tpm`
  for the `operator` role.

## 7. API keys and metering

Plans are in `backend/commerce/plans.ts`. `pilot`: 60 requests a minute per key, 50,000 a day per
organisation (UTC day), history up to 24 h. `free` has no API access. CyberTiger's per-IP limit
(120 a minute by default) applies on top, across all `/api` calls from one address.

1. Admin creates the organisation: `npm run org -- create "<organisation name>" pilot` (prints its
   id; `npm run org -- list` shows all).
   Then set its last day: `npm run org -- end-date <org-id> <YYYY-MM-DD>`. No customer log can be stored
   until this is set, and stored logs and results are deleted 30 days after it. The command prints the
   deletion day: check it. If that day has already come, the command needs the organisation's exact name too.
2. Each person signs in once, then the admin adds them: `npm run org -- add-member <org-id> <email>`.
3. A member creates a key in the web app at `/account/api`, or with `POST /api/orgs/{orgId}/keys`.
   Every key needs an expiry (`expiresInDays`, 1 to 365) and at least one scope: `data:read` (space
   weather) or `records:read` (trust records). Give each system its own key with only what it uses.
   `records:read` is not read-only: each call also writes the issued-record rows that are metered.
   `ingest:write` uploads a log file (`POST /api/v1/data/trust/ingest`, at most 1 MB and 1,000 rows), which is
   stored for the organisation and scored, and reads its results back. Rows older than the plan's 24 h come
   back unscored with that reason; older logs need a replay.
   The key is shown once; Gauss keeps only its SHA-256. Put it in your secret manager.
   Keys made before expiry existed keep working with both scopes; replace and revoke them when you can.
4. Calls send `Authorization: Bearer gk_…`. Revoke a key in the same page or with
   `DELETE /api/orgs/{orgId}/keys/{keyId}`; it stops working at once.
   An expired or revoked key gets 401; a key without the route's scope gets 403.

Stored customer logs and results sit in one private folder per organisation (`ORG_DATA_ROOT`, by default
`orgs/` beside the commerce database; at most 1 MB a file, 200 MB and 500 uploads an organisation).
`npm run org -- export-data <org-id> <new folder>` copies them out for the customer, and
`npm run org -- delete-data <org-id> "<name>"` deletes them at once. Both are recorded (counts only).
Billing records are kept. The nightly backup includes this folder (section 8): deleted files leave the
backups within 35 days, and a restore with `backup-all.sh unpack` does not bring them back.

Metering, as the code does it: every successful (`status < 400`) `/api/v1` call is counted per UTC
day, key and route (`GET /api/orgs/{orgId}/usage`, or `npm run org -- usage <org-id> [YYYY-MM]`).
Every trust record returned is logged once, by spacecraft and month, in a table the database
refuses to change or delete; export it with
`npm run org -- usage-csv <org-id> <from YYYY-MM> [to YYYY-MM] > usage.csv`. If that log can't be
written, the API returns 500 and issues no records, so a retry never double-counts.

Customer-log ingest and evidence packs (`npm run trust:ingest`, `npm run trust:verify`; usage in
the header of each script under `scripts/trust/`) run offline. They don't call the API and are
not metered.

## 8. Backup and restore

| State | Where | Holds |
|---|---|---|
| Sign-in database | `.auth.db` in the checkout root (fixed path, `backend/better-auth.ts`) | Accounts, emails, password hashes, sessions, roles |
| Commerce database | `COMMERCE_DB_PATH`, with `-wal` and `-shm` files beside it | Organisations, members, API-key hashes, usage, trust-record log |
| Customer files | `ORG_DATA_ROOT`, by default `orgs/` beside the commerce database | Uploaded logs and results, one private folder per organisation |
| Telemetry | `GAUSS_BEDROCK_DIR`: `telemetry.jsonl` and `archive/` (gzip files and their manifest) | Refined telemetry; on start the backend reloads the last 24 h from here |
| Mesh store | `MESH_STORE_PATH`, `MESH_BUNDLE_PATH` | Argo devices (hashed tokens) and bundles, if used |
| Configuration | `.env` | Secrets: keep them in your secret manager, not in the data backup |

Back up nightly and before every upgrade. `scripts/ops/auth-backup.sh backup` does the sign-in database for you (a checked, private copy; 14 kept), and `scripts/ops/auth-backup.sh verify` is the restore test. Recovery steps: [AUTH_RECOVERY.md](AUTH_RECOVERY.md).

### Nightly encrypted, off-host backups (`scripts/ops/backup-all.sh`)

`backup-all.sh nightly` backs up every store above except `.env`, encrypts it and copies it to a
second machine. It runs at 02:00 from the `uk.lightbound.gauss-backup` agent that
`gauss-services.sh install` writes (`gauss-services.sh backup nightly`: under claude-heavy, a
`backup_run` or `backup_failed` event, and a text at once on failure), and at 02:30 UTC on the hub
from `scripts/ops/vps/systemd/gauss-backup.timer` (a failure runs `gauss-backup-alert.service`).
Until it is configured it only prints "not set up". After the GAU-282 cutover the hub is the
primary: while live is stopped on Judith, its agent takes one final archive of the frozen stores
and then only reports the hub's freshness.

- `run`: consistent copies (sign-in via `auth-backup.sh`, commerce via `sqlite3 .backup`, the mesh
  store and bundles, and the bedrock and customer files changed since the last run; a full copy every
  7 runs),
  staged in a private temporary folder that is removed afterwards, then
  `tar | age -r <recipient>` into `gauss-<UTC>-full|incr.tar.age`. Its manifest beside it lists
  names, sizes, sha256 and row counts, never contents; a copy (`MANIFEST.txt`, naming the full
  archive an incremental builds on) is inside the archive. The newest 14 are kept, plus the archives
  back to the full one they build on. `keep` + `full_every` may not exceed 35, so with nightly runs a
  deleted customer file is gone from every archive within 35 days. If you set `ORG_DATA_ROOT`, set it for
  the backup too (hub: `/etc/gauss/backup/paths.env`); otherwise it looks beside the commerce database.
- `ship`: copies new archives (ciphertext only) over ssh with `StrictHostKeyChecking=yes` to Talos,
  whose key runs only `scripts/ops/backup-receive.sh`, then checks every archive it shipped is
  still there. The receiver refuses future-dated names and prunes by its own arrival order, never
  by the sender's names, so a stolen ship key cannot evict the last 14 days.
- `verify [--remote] [--identity <key file>]`: checks sha256 against the manifest (and the copy on
  Talos). With the private key, it also runs a full restore drill in a temporary folder.
- `unpack --identity <key file> --to <new folder>`: rebuilds every store as it was at the newest archive
  (or `--name`), from its full archive and the incrementals after it. Files deleted in between stay
  deleted, and it refuses a chain with an archive missing.
- `age`: hours since the last run and ship, and for each `watch=` host the age of its newest
  archive on Talos. `gauss-services.sh check` fails, and the guard texts, when any is over 30 h
  old, shipping failed twice in a row, an archive was evicted from Talos, or no `ship_target` is set.

The private age key is never on a backup host (Judith or the hub) or on Talos. Keep it offline,
two copies (for example a USB key in a safe and the password manager); a second recipient (a second
offline key) means losing one key loses nothing. `backup-all.sh` refuses to run while any file
beside its config holds one. `BETTER_AUTH_SECRET` and `DEVICE_AUTH_SECRET` are NOT in the backup
(it never reads `.env` or hub.env): keep both offline with the age key. A restore without the
original `DEVICE_AUTH_SECRET` breaks every registered device.

One-time setup:

1. On an offline machine (or in gauss-keys): `age-keygen -o gauss-backup.key`. Note the public
   recipient it prints (`age1...`). Keep the key file offline. Never copy it to Judith's config
   folder, the hub or Talos.
2. On Talos, as the user that will hold the backups: one folder per backup host
   (`install -d -m 0700 ~/gauss-backups/hub ~/gauss-backups/judith`), copy
   `scripts/ops/backup-receive.sh` to `~/bin/backup-receive.sh`, and add one line to
   `~/.ssh/authorized_keys` per backup host's own new key (`ssh-keygen -t ed25519 -f <config dir>/ship_key -N ''`
   on that host), plus Judith's watch key (`-f <config dir>/watch_key`), which can only ask for a
   host's newest arrival:
   `command="/home/<user>/bin/backup-receive.sh /home/<user>/gauss-backups/hub 14",restrict ssh-ed25519 AAAA... gauss-backup@hub`
   `command="/home/<user>/bin/backup-receive.sh /home/<user>/gauss-backups/judith 14",restrict ssh-ed25519 AAAA... gauss-backup@judith`
   `command="/home/<user>/bin/backup-receive.sh --watch /home/<user>/gauss-backups",restrict ssh-ed25519 AAAA... gauss-watch@judith`
   The receiver's keep (14) must be at least the host's `keep`.
3. On the backup host, write the config (macOS:
   `~/Library/Application Support/Gauss/backup/backup.conf`; hub: `/etc/gauss/backup/backup.conf`,
   readable by `gauss`):

   ```
   recipient=age1...                 # public only; add a second line for a second key
   ship_target=<user>@talos          # the tailnet name
   ship_key=<config dir>/ship_key
   known_hosts=<config dir>/known_hosts   # Talos's host key, checked by hand once
   watch=hub                         # Judith only: alert when the hub's nightly copy stops arriving
   watch_key=<config dir>/watch_key
   ```

4. Judith: `scripts/ops/gauss-services.sh install <live checkout>` (or the next deploy) loads the
   agent. Hub: `bootstrap.sh` installs `gauss-backup.service`, `gauss-backup.timer` and
   `gauss-backup-alert.service` without enabling them; enable the timer only after Judith's
   `watch=hub` line is in place (`gauss-services.sh check` then shows the hub's age):
   `systemctl enable --now gauss-backup.timer`. Whether the hub's own failure text (argo notify)
   reaches the phone is not yet tested end to end; Judith's watch is the tested alert.
5. Test it: `backup-all.sh nightly`, then `backup-all.sh verify --remote`, then once with the key
   brought in: `backup-all.sh verify --identity <key file>` (remove the key again afterwards).

Archives expire only while new ones arrive. When a host stops backing up for good (Judith after the
cutover), delete its archives there and in its folder on Talos within 35 days if they hold customer files.

Restore from an archive: with the offline key, run
`backup-all.sh unpack --identity <key> --to <new folder>` (for archives fetched from Talos, set
`GAUSS_BACKUP_DIR` to their folder). Don't extract the archives by hand: that brings back customer
files that had been deleted. Stop the services, put back `BETTER_AUTH_SECRET` and
`DEVICE_AUTH_SECRET` from their offline copies, use `auth-backup.sh restore auth/auth.db` and the
steps below, then remove the unpacked folder. Customer data deleted after the archive was made is in
it: delete it again with `npm run org -- delete-data`.

```sh
sqlite3 .auth.db ".backup '<backup dir>/auth.db'"                # consistent copy while running
sqlite3 "$COMMERCE_DB_PATH" ".backup '<backup dir>/commerce.db'"
```

Or stop the backend and copy the files, including `commerce.db-wal` and `commerce.db-shm`.
Archives can be copied at any time, skipping hidden `*.part` files: each archive is written to
one and renamed only when complete. Copy `telemetry.jsonl` and the mesh files while the backend
is stopped, or accept that the last line may be cut. Backups hold personal data and credential hashes: encrypt them and
limit who can read them.

Restore: stop both services; put each file back at the path its variable names; delete any old
`commerce.db-wal` and `commerce.db-shm` beside a restored `commerce.db`; start; check `/health`,
sign in, and run `npm run org -- list`.

Never run `git clean -x` in the checkout: it deletes `.auth.db` and `.env`.

## 9. Upgrade

1. Back up (section 8).
2. `git fetch --tags && git checkout <new tag>`, and read its release notes.
3. If `.nvmrc` changed, switch Node. Then `npm ci`.
4. `npm run env:check` for new variable names, then `npm run auth:migrate`.
5. `VITE_HELIO_PROXY_URL=same-origin npm run build`.
6. Restart the backend, then the web app, and run the health checks.

The commerce database adds missing tables itself at start (`backend/commerce/store.ts`); no other
migration step exists today. To roll back, check out the previous tag and repeat steps 3-6; if
the new version already wrote to the databases, restore the pre-upgrade backup (anything written
since is lost). While rolled back to a release from before key expiry (GAU-296), do not create API keys:
that release makes keys with no expiry and both read scopes. A release from before customer storage
(GAU-297) doesn't run the 30-day deletion either: while rolled back to one, delete due data by hand
(the `orgs/` folder of each organisation past its deletion day), or go forward again before that day.

## 10. Troubleshooting

- **`npm run tpm` says unreachable (exit 3):** the backend is not running or listens elsewhere.
  Check its log and `PROXY_PORT`.
- **Error mentioning `NODE_MODULE_VERSION` or "compiled against a different Node.js version":**
  dependencies were installed with another Node. Select Node 26 and run `npm ci` again.
- **Sign-in fails with "Invalid origin":** the URL in the browser is not in `ALLOWED_ORIGINS`.
- **401 from `/api/v1`:** key missing, mistyped or revoked, or the `Bearer ` prefix is missing.
  Stop retrying: by default 8 failures in 5 minutes block your IP for 15 minutes (requests made
  directly on the same machine are never blocked). Blocks are held
  in memory; they expire, end when the backend restarts, or an admin can lift one
  (`POST /api/security/cybertiger/unblock`, admin role).
- **403 "plan does not include API access":** the organisation is on `free`:
  `npm run org -- plan <org-id> pilot`.
- **429:** with `Retry-After`, the per-key minute limit; "Daily quota", resets at 00:00 UTC; with a
  `requestId`, CyberTiger's per-IP limit.
- **404 "No data yet" from `/latest`:** the first ingest has not finished. Check
  `/api/v1/data/sources/status` and outbound HTTPS to the providers in section 1.
- **TPM amber or red:** `data_age` or `official_sources_down` = upstream unreachable (firewall,
  provider outage); `disk_free` = free space or move old archives elsewhere; `persist_failures` =
  disk or permissions on `GAUSS_BEDROCK_DIR`; `rejected_points` = a feed delivered impossible values,
  fills or points with no measurement time (each is kept as `canonical-rejected` with its reasons); `dead_letter_lines` = telemetry lines failed their checksum or did not parse (each is kept with its reason in `telemetry.deadletter.jsonl`; look for disk faults); `loop_liveness` or `tick_p95` = CPU starved;
  `memory_rss` = restart and report it.
- **400 "invalid JSON" or 413 on a POST:** the body was not valid JSON, or was over 2 MB (send
  fewer items per request). These are answered before the key is checked.
- **500 on a POST:** "Could not record usage" means the commerce database is not writable (disk, permissions);
  nothing was issued, so retrying is safe.
- **`git checkout` refuses because of `data/bedrock/telemetry.jsonl`:** the backend is writing
  inside the checkout and you are moving from a release that tracked the file to one that ignores
  it. Stop it, copy the file into your data directory, set `GAUSS_BEDROCK_DIR`,
  then `git checkout -- data/bedrock/telemetry.jsonl` and continue. Going back to an older release
  is worse: git replaces the ignored file with the old sample without asking, so move it out first.
  `scripts/ops/gauss-services.sh deploy` keeps the file in place in both directions.

When reporting a problem, include the `x-request-id` response header and the TPM status. Never
send `.env`, database files, API keys or session cookies.
