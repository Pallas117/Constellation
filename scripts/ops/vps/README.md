# Always-on VPS: Gauss hub + Argo relay peer (tailnet only)

Status: **kit only, not yet run anywhere.** Target (GAU-282, Josh 8 Dec 2026): DigitalOcean LON1 Ubuntu LTS droplet
`gauss-hub`, tailnet only. Ashwin runs the kit; Josh approves the tailnet login. The cutover from Judith is in
[§9](#9-cutover-from-judith-gau-282). Josh creates the account and the VM, then runs one command. Nothing
here creates an account, a token or a webhook, and no secret is in this folder (the Tailscale key is pasted at run
time). Plan source: Linear GAU-223 ("Gates + always-on hub"); design of the relay: [`docs/ARGO_DTN.md`](../../../docs/ARGO_DTN.md).

What you get: the Gauss web app and backend on one tailnet origin, `https://gauss-hub.<tailnet>.ts.net` (`tailscale serve`
serves the built app at `/` and proxies `/api`, `/ws` and `/health` to the backend on `127.0.0.1:3001`), plus Argo as
device `vps`, a store-and-forward peer. The laptop (a Mac) sends it files; the hub keeps ciphertext while either end is away.
This is the one place a drop-out is survivable even when the Mac's own hub is asleep.

## 1. Is there a free VM? (Oracle Cloud Always Free, checked 18 Nov 2026)

| Item | What Oracle says | Source |
|---|---|---|
| Arm (Ampere A1) compute | first 1,500 OCPU-hours and 9,000 GB-hours a month free; "for Always Free tenancies, this is equivalent to 2 OCPUs and 12 GB of memory" (one VM, or two of 1 OCPU) | [Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) |
| Storage | 200 GB total of boot + block volume, five backups | same page |
| Outbound data | 10 TB a month | same page |
| Idle reclamation | an instance is "idle" if, over 7 days, CPU 95th percentile < 20%, network < 20% **and** memory < 20% (A1); "idle Always Free compute instances may be reclaimed" | same page |
| Account | "most users need a mobile phone number and a credit card to create an account. Your credit card will not be charged unless you upgrade your account"; the 30-day / $300 trial ends and the account stays active with Always Free resources | [Free Tier](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier.htm) |
| Region | Always Free compute only in your **home region**: choose it carefully at sign-up | Free Tier page |

Honest reading, for Josh's rule "Always Free with no card charges, or not at all":

- **It fits the size** (the hub + Argo need well under 2 GB RAM). Never go above 2 OCPUs / 12 GB total A1 in the tenancy: over the limit, instances are disabled and deleted after 30 days (Free Tier page).
- **A card is needed for sign-up** (verification, not charged unless you upgrade). If you will not enter a card, stop here: this option is closed. Do not click "Upgrade to Pay As You Go".
- **Idle reclamation is a real risk for this workload.** A hub that mostly waits will sit below 20% on all three measures, which is the definition of idle. Oracle says reclaimed "may"; it gives no grace period (UNVERIFIED beyond that page). Plan for losing the VM: the hub holds only ciphertext and Argo senders keep every bundle until a signed receipt arrives, so a lost VM delays files, it does not lose them. Rebuild takes one run of `bootstrap.sh`.
- **A1 capacity ("out of capacity" when creating) is a known complaint** in community reports, not mentioned by Oracle's page: UNVERIFIED. If it happens, the same kit runs on any Ubuntu LTS host with a free tier you trust.
- I could not load oracle.com's marketing page (HTTP 403 to my fetch), so nothing here relies on it. Prices outside Always Free: UNVERIFIED, not needed.

## 2. Licences of everything the kit installs (open source first)

| Piece | Licence / terms | Checked |
|---|---|---|
| Ubuntu, ufw, unattended-upgrades, OpenSSH | free software (GPL/BSD families) | UNVERIFIED per package |
| Node.js | MIT | UNVERIFIED (from memory) |
| Go toolchain | BSD-3-Clause | UNVERIFIED (from memory) |
| Tailscale client | BSD-3-Clause; the coordination service is a hosted product with a free Personal plan: [pricing](https://tailscale.com/pricing) (UNVERIFIED today). Headscale is the open-source control server if that ever matters | UNVERIFIED |
| Gauss, Argo | this repo | n/a |

## 3. Josh's steps

**A. Create the VM.** GAU-282: DigitalOcean, region LON1, Ubuntu 24.04 LTS (or newest LTS), Basic 2 vCPU / 4 GB, the runner's SSH public key, name `gauss-hub`. (Oracle, as in §1, also works.) Optional: paste [`cloud-init.yaml`](cloud-init.yaml) as user-data (it installs git and clones this public repo as root; no secrets; `bootstrap.sh` hands that clone to the `gauss` user).

**B. Joining the tailnet: no key (recommended).** At the bootstrap's hidden key prompt just press Enter. `tailscale up` prints a login URL; the runner sends that URL to Josh, who opens it signed in to the Tailscale admin console and approves the machine. The script waits up to 10 minutes (`TS_LOGIN_WAIT`), checks `tailscale ip -4` answers, and stops with a clear message if the login was not approved (run it again for a fresh URL). No key is handed to anyone.
Alternative: Josh makes a **one-use, not reusable, 1-day** auth key (Settings > Keys) and types it himself at the hidden prompt. Never paste it into chat, a ticket or a file; the script never prints, logs or keeps it.
Either way, Tailscale admin > DNS > **HTTPS Certificates** must be enabled (needed for `tailscale serve --https`).

**C. Run one command, once, on the VM** (SSH to its public IP this one time). The repo must already be at `/opt/gauss/src` from cloud-init (step A); without cloud-init, fetch just the script to a temp folder and let it clone (it clones as `gauss`):

```bash
sudo bash /opt/gauss/src/scripts/ops/vps/bootstrap.sh --dry-run     # read what it will do; changes nothing
sudo bash /opt/gauss/src/scripts/ops/vps/bootstrap.sh               # Enter at the key prompt, send Josh the login URL
```

It joins the tailnet as `gauss-hub`, installs Node 26.15.0 (pinned in [`node-version`](node-version); Judith should run the same version) and Go (checked against nodejs.org's `SHASUMS256.txt` and go.dev's sha256), hands a root-owned clone to `gauss` and deepens a shallow one, builds the web app (same-origin) and Argo, writes `/etc/gauss/hub.env` (secrets generated there, data paths under `/var/lib/gauss`, passkeys for the tailnet name), starts the hub on 127.0.0.1, runs `tailscale serve`, enrols Argo as device `vps`, and **last** turns the firewall on (deny incoming except `tailscale0`). It prints the VPS's own key fingerprint; write it down. It is safe to re-run (for example after enabling HTTPS certificates); a re-run adds any setting an older `hub.env` lacks and never changes a line it has.

**D. Close the public door at Oracle too.** From now on SSH over the tailnet (`ssh <user>@gauss-hub`). Once that works, delete the public port 22 ingress rule from the VCN security list (defence in depth: `ufw` is not the only wall). Check from a machine **outside** your tailnet: `nc -vz -w 3 <public-ip> 22 443 3001` must time out on all three. (Oracle's Ubuntu images ship their own iptables rules; how they combine with `ufw` is UNVERIFIED, which is why this outside check matters.)

**E. Confirm fingerprints, then trust (step 5 below).** The Argo relay service stays **stopped** until you do: Argo pins any key it sees first, so trust must come from a check you made.

## 4. The laptop enrols (at the Mac, with Josh)

Do **not** rebuild or reinstall `~/.local/bin/argo` for this (it resets the Messages permission). Build a test copy in /tmp and use a throwaway HOME so the laptop's real Argo keeps reporting to the live hub:

```bash
cd tools/argo && go build -o /tmp/argo-vps .            # test binary, not installed
export HOME_T=/tmp/argo-vps-test; mkdir -p "$HOME_T"
```

On the **VPS**, make a one-time device token (shown once, on your terminal only; never paste it elsewhere):

```bash
sudo -u gauss env MESH_STORE_PATH=/var/lib/gauss/mesh/devices.json sh -c 'cd /opt/gauss/src && npm run -s mesh:enroll -- laptop-test'
```

On **the laptop**, enrol with that token (it asks for it):

```bash
HOME=$HOME_T ARGO_NO_DESKTOP=1 /tmp/argo-vps enroll https://gauss-hub.<your-tailnet>.ts.net laptop-test
# prints: this device's key fingerprint: XXXX XXXX XXXX XXXX XXXX
```

(Production alternative, only with Josh's go-ahead: enrol the real `argo` the same way. That re-points the laptop's reports from the live hub to the VPS hub, and keeps her existing key. Read its fingerprint fresh with `argo keys` on the laptop.)

## 5. Confirm fingerprints (both directions)

1. **VPS trusts laptop.** Read the laptop's fingerprint on the laptop (`HOME=$HOME_T /tmp/argo-vps keys`), then on the VPS:
   ```bash
   sudo bash /opt/gauss/src/scripts/ops/vps/confirm-peer.sh laptop-test "XXXX XXXX XXXX XXXX XXXX"
   ```
   It compares what the hub holds for that device to the code you typed, refuses on any difference, asks you to type `yes`, runs `argo keys trust`, re-checks the pin, and only then starts `argo-relay`.
2. **The laptop trusts the VPS.** On laptop: `HOME=$HOME_T /tmp/argo-vps sync` (pins the VPS key on first sight), then `HOME=$HOME_T /tmp/argo-vps keys list`: the `vps` line must equal the fingerprint the bootstrap printed. If it differs, stop and do not send anything.

## 6. Test store-and-forward end to end (VPS unreachable, then back)

Same idea as `scripts/argo-relay-e2e.ts` steps 2 to 4 (queue while the hub is down, drain when it returns, byte-for-byte check), but with the real VPS and the real tailnet.

```bash
# laptop
printf 'aos,los\n09:41,09:52\n' > /tmp/pass-plan.csv
sha256sum /tmp/pass-plan.csv 2>/dev/null || shasum -a 256 /tmp/pass-plan.csv

# VPS: take it away
sudo systemctl stop argo-relay gauss-hub

# laptop: the send must queue, not fail
HOME=$HOME_T /tmp/argo-vps send vps /tmp/pass-plan.csv     # "queued", hub unreachable
HOME=$HOME_T /tmp/argo-vps outbox                          # 0/1 confirmed

# VPS: bring it back
sudo systemctl start gauss-hub argo-relay

# laptop: the first upload failed, so the retry is backed off about 30 s (as in the e2e script)
sleep 35; HOME=$HOME_T /tmp/argo-vps sync                  # "sent 1"
# VPS: Argo ticks every 60 s and collects it
sleep 70; sudo -u gauss sh -c 'sha256sum /var/lib/gauss/Downloads/Argo/laptop-test/pass-plan.csv'
# laptop: the signed receipt
HOME=$HOME_T /tmp/argo-vps sync; HOME=$HOME_T /tmp/argo-vps outbox     # 1/1 confirmed
```

Pass = the two checksums are equal and `outbox` shows `1/1 confirmed`. Also try a drop-out the other way: stop `argo-relay` only, send, and check the hub keeps the bundle (ciphertext) and the VPS collects it after restart.
Expected from the code (UNVERIFIED on a live VPS until you run it): if the tailnet answers with an HTTP error instead of refusing the connection, Argo still queues and retries.

## 7. Where things live

| What | Where |
|---|---|
| Hub code, built web app | `/opt/gauss/src`, `/opt/gauss/src/frontend/dist` (owned by `gauss`; the hub unit may write only here and in `/var/lib/gauss`) |
| Sign-in, commerce, telemetry | `/var/lib/gauss/auth/auth.db`, `commerce/commerce.db`, `bedrock/` (dirs 0700, files 0600; paths in `hub.env`) |
| Hub data (device store, ciphertext bundles) | `/var/lib/gauss/mesh` |
| Argo state, keys (0600), inbox | `/var/lib/gauss/.config/argo`, `.local/state/argo`, `Downloads/Argo/<device>` |
| Secrets for the hub | `/etc/gauss/hub.env` (root, 0600, generated on the VM, never printed) |
| Units | `/etc/systemd/system/gauss-hub.service`, `argo-relay.service` (sandboxed: no new privileges, read-only system, memory caps) |
| Logs | `journalctl -u gauss-hub -u argo-relay` |

Update later: `sudo bash bootstrap.sh --ref <tag-or-sha>` re-pulls, rebuilds Argo, restarts the hub. A new Argo binary on the VPS has no macOS permission problem (no Messages there).

## 8. Known limits and open risks

- Until the data move (§9) the hub has no sign-in accounts. Passkeys are tied to the host name (WebAuthn RP ID): Judith's `localhost` passkeys can't sign in on `gauss-hub.<tailnet>.ts.net`, and an account that still holds one is refused every passkey add or delete (428, the passkey step-up). So restore with `--drop-passkeys` (§9 step 7) and every admin registers a new passkey on the hub. If a restore ran without it, per account on the hub: `sudo -u gauss env AUTH_DB_PATH=/var/lib/gauss/auth/auth.db npm --prefix /opt/gauss/src run auth:reset-passkeys -- <email>` (the `AUTH_DB_PATH` from `hub.env`; set only that one value, never source `hub.env`) (GAU-305).
- The web app is a single-page app with browser-history routes. `tailscale serve` serving a folder may not fall back to `index.html` for a deep link such as `/mesh` on reload (UNVERIFIED): check it in A1–A10. If it 404s, run `vite preview` on 127.0.0.1:8080 as Judith does and point `/` at it.
- `BETTER_AUTH_SECRET`: the plan says COPY Judith's value (GAU-282 plan, prerequisite 5); `hub.env` is generated with a new one. Before `restore`, Josh replaces that line, and `DEVICE_AUTH_SECRET` (device proofs are an HMAC of it, so it must match Judith's), with `sudoedit /etc/gauss/hub.env` (never pasted anywhere else).
- The Linux path of `bootstrap.sh` could not be run on this Mac: it was checked with `--dry-run`, text checks and `bash -n` (shellcheck was not installed here, so lint is UNVERIFIED until it runs on CI-less review or your machine: `shellcheck scripts/ops/vps/*.sh`). First real run is the real test: expect to iterate.
- `tailscale up --auth-key=file:PATH` is documented by Tailscale ([`tailscale up`](https://tailscale.com/docs/reference/tailscale-cli/up)); the minimum Tailscale version that supports it was not checked.
- Node and Go checksums come from the same HTTPS site as the files: they catch corruption and a bad mirror, not a compromised publisher. Signature checks (nodejs.org release keys) are a named follow-up (TODO in `bootstrap.sh`): they need the keys pinned in this repo.
- The service user owns the checkout, so a hub compromise could change code until the next `bootstrap.sh --ref`. The data no longer lives there (`AUTH_DB_PATH` etc. point to `/var/lib/gauss`); dropping `/opt/gauss/src` from the unit's `ReadWritePaths` is a follow-up once nothing else writes there.
- Unattended upgrades use Ubuntu's default security origin and do not reboot automatically; kernel updates need a manual reboot now and then.
- Tests: `bash scripts/ops/vps/vps-kit.test.sh` (dry runs, text checks, and a `migrate-data.sh` send/restore round trip in temp dirs with a stubbed `systemctl`; it uses real `age` when installed, else a pass-through stand-in; part of the ops tests).

## 9. Cutover from Judith (GAU-282)

Order and owners. Nothing here runs from an agent. Judith's data is never changed or deleted, so rollback is always
"start Judith again". Josh's gates: the tailnet login (or key), the pen test, and Leo Ong's data terms **before `send`**.

| # | Step | Who | Needs Josh |
|---|---|---|---|
| 1 | `sudo bash /opt/gauss/src/scripts/ops/vps/bootstrap.sh` on the droplet (§3) | Ashwin | approves the tailnet login URL (or types a one-use key) |
| 2 | A1–A10 baseline from the [test plan](https://linear.app/gausstalos/document/gau-282-test-plan-after-the-pen-test-vps-baseline-repo-and-data-dd70afb129d5), including the outside port check (§3D) and a deep link (`/mesh`) reload | Ashwin | no |
| 3 | Pen test | Josh | yes |
| 4 | `sudo bash /opt/gauss/src/scripts/ops/vps/migrate-data.sh receive-key` on the VPS: prints the age recipient (`age1...`, public) | Ashwin | no |
| 5 | Leo Ong confirms the data terms; Josh sets `BETTER_AUTH_SECRET` **and** `DEVICE_AUTH_SECRET` to Judith's values (COPY; the second keys the device-proof HMAC in `backend/services/device-auth.ts`, so a new value breaks every registered device) with `sudoedit /etc/gauss/hub.env`, typed there and nowhere else | Josh | yes |
| 6 | On Judith: stop the live backend and site (`scripts/ops/gauss-services.sh stop`), then `scripts/ops/vps/migrate-data.sh send age1... <user>@gauss-hub` from the live checkout. Prints the file name and sha256 | Josh (it reads live data on Judith) | yes |
| 7 | `sudo bash /opt/gauss/src/scripts/ops/vps/migrate-data.sh restore /var/tmp/gauss-migrate/<file>.age <sha256> --drop-passkeys` on the VPS: verifies, counts, drops the incoming passkeys, moves stores in, starts the hub, checks `/health`. Use `--drop-passkeys` whenever the hub's host name differs from the source's (Judith to `gauss-hub` always does); without it restore says how many passkeys came across | Ashwin | no |
| 8 | Users open `https://gauss-hub.<tailnet>.ts.net`, sign in with their password (or SSO) and register a new passkey there, then a second on another device; check `npm run org -- list` on the VPS. Anyone refused with "Confirm with one of your passkeys first" still holds an old passkey: on the VPS, `sudo -u gauss env AUTH_DB_PATH=/var/lib/gauss/auth/auth.db npm --prefix /opt/gauss/src run auth:reset-passkeys -- <email>` (prints counts only; see §8) | everyone | no |
| 9 | Argo on Judith points at the new hub. Judith's device record moved with the mesh store, so its token still works and no new enrolment is needed (`mesh:enroll` refuses an existing name). On Judith: `argo enroll https://gauss-hub.<tailnet>.ts.net judith < ~/.config/argo/token` (sets `gauss_url` in `~/.config/argo/config.json`; keeps the device key; do not reinstall the binary). Check with `argo status` | Josh | yes |
| 10 | Judith stays stopped (`gauss-services.sh stop` keeps the memory service, Argo, the guard and the nightly job; only the backend and site agents are unloaded, and the guard ignores unloaded agents) | Josh | no |

`send` refuses while anything answers on Judith's `:3001/health`. It reads the store paths (`AUTH_DB_PATH`, `COMMERCE_DB_PATH`,
`GAUSS_BEDROCK_DIR`, `MESH_STORE_PATH`, `MESH_BUNDLE_PATH`, `ORG_DATA_ROOT`) from the shell's environment only, never from `.env`, else the
backend's defaults in the checkout; it prints the paths it used, so if Judith's `.env` sets any of them, export the same value
in that shell first. Sign-in sessions are removed from the copy (auth-backup.sh), so everyone signs in again. `stop` uses
`launchctl disable`, so the backend and site stay down after a reboot until `start`; while stopped, `deploy`, `install` and
`fallback on|off` refuse. `restore` also starts `argo-relay` again if it was running (stopping the hub stops it).
All three `migrate-data.sh` subcommands take `--dry-run`. Optional after step 8: `scripts/ops/gauss-services.sh tailnet off`
on Judith stops Judith's own tailnet share.

**Rollback** (any time): on Judith `scripts/ops/gauss-services.sh start` (its data was never touched), and `argo enroll` back to
Judith's URL if step 9 ran. Accounts created on the hub after cutover are not on Judith: say so before rolling back. On the hub,
`restore` moved anything it replaced aside as `<name>.before-migrate-<time>` and never deleted it.

## 10. Read-only access for diagnosis (gauss-ro, GAU-295)

One SSH key that can only read the hub's state, so a check doesn't need its administrator at the keyboard.

- **What it can run** (`readonly/gauss-ro-cmd`, a forced command): `status`, `logs [1-2000]` (the hub's and the relay's own units), `health`, `connectivity`, `version`, `disk`, `mem`, `egress` (ICMP and HTTPS from the droplet itself). Anything else is refused before a program runs. Each request is logged with the tag `gauss-ro`.
- **Limits:** the key is accepted only from tailnet addresses (`from=`), with `restrict` (no terminal, forwarding or agent). The account is locked. Its `authorized_keys` belongs to root, so the account can't change it. Its only sudo rule is the bounded log reader `gauss-ro-logs`. The kit never edits `sshd_config` or the firewall.
- **Install** (an administrator, on the hub, after `git pull`): `sudo bash /opt/gauss/src/scripts/ops/vps/readonly-access.sh install '<ssh-ed25519 public key line>'`. It prints the host key fingerprint: send it to Josh, so the client's pinned key can be checked against it. If sshd has an `AllowUsers` line, the script says so; add `gauss-ro` there by hand.
- **Check / undo:** `sudo bash .../readonly-access.sh check`, or `... remove` (deletes the account, the helpers and the sudoers rule).
- **Try it first:** `bash .../readonly-access.sh --dry-run install '<key>'` prints the plan without root.
