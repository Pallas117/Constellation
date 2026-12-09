# Gatebox: the cloud gate server (GAU-223)

This is the outside compute that the GAU-207 sizing recommends: an Oracle Always Free VM (VM.Standard.A1.Flex, 1 OCPU, 6 GB, Ubuntu 24.04 aarch64, home region Singapore) on the tailnet. It runs the Linux-portable gates (`npm ci`, `npm test`, `quality:full`, `build`) on one exact commit of the public repo. It has no GitHub runner, no tokens and no inbound service other than SSH. Once it joins the tailnet, SSH is closed to the internet.

- `cloud-init.yaml`: paste it unchanged when you create the instance. It installs Node 26 (`.nvmrc`, checked against nodejs.org's SHASUMS256), Tailscale, zram and earlyoom, plus `gauss-gate-run`. The `gate` user's key (`~/.ssh/gauss-gate` on judith) can only run that command.
- **DigitalOcean instead:** the same cloud-init works as a droplet's user data (Ubuntu 24.04 x64; it picks the x64 Node build). Size it at least 4 GiB / 2 vCPU. Use a DigitalOcean Cloud Firewall in place of Oracle's security list to close port 22 once the droplet is on the tailnet. Unlike Oracle Always Free it costs money, and a powered-off droplet still bills, unless startup credits cover it.
- **Join with `sudo tailscale up`, not `--ssh`.** Tailscale SSH ignores `authorized_keys`, which drops the forced command and lets the `gate` user run anything the ACL allows. The step-by-step guide in GAU-223 still says `--ssh`; correct it there before anyone follows it.

## Durable jobs (gauss-gate-run v3, 1 Dec 2026)

On 25 Nov a cut SSH session ended the run on Talos (the job was the session's own process tree), Talos kept no log or exit status, and the Mac then ran the same gates again. v3 keeps the forced command and its allowlist, and makes each run a job that outlives the session:

| Request (the whole SSH command) | What it does |
|---|---|
| `Pallas117/Constellation <sha40> [ops] [run=<hex>]` | Submit or attach. A queued or running job is attached, never started twice. A finished job with the same run token (or none) prints its log and exits with its stored status; a new token reruns it and keeps the old run beside it. Same output lines as before. |
| `status <sha40> [ops]` | `job <id> none\|queued\|running\|done\|error\|lost\|gaveup [rc=N] secs=S log=B` |
| `log <sha40> [ops] [n]` | the last n lines (at most 2000) |
| `ping` | `ready v4 node=… disk_free=…G mem_avail=…G lock=free\|held job=<id>\|-`, or `not-ready v4 <why> …` (exit 75) |

- Record per job: `/home/gate/jobs/<sha>[-ops]/` (`state`, `pid`, `rc`, `run`, `result`, `log`). The work tree is removed when the job ends; the log and status stay. Logs are capped (first 6 MB, then the last 2000 lines). Finished jobs stay 14 days and at least the newest 100; queued, running and lost jobs are never removed.
- One heavy job at a time (the detached job takes `/home/gate/.lock`). A time limit of 30 min on the box itself: `gates rc=124 … (time limit 1800 s)` is a recorded failure.
- A job whose runner died (power, lid, OOM) shows as `lost`; the next request restarts it, at most twice, then `gaveup` (exit 75: the Mac gates it).
- It never reboots, shuts down, or uses sudo or systemctl. `cloud-init.yaml` now sets `Automatic-Reboot "false"`.

On the Mac, a screen whose connection drops (255) or goes quiet (142) asks `status` and reattaches with the same request (backoff 30, 60, 120, 240 s within `GAUSS_GATEBOX_WAIT_S`; while the job is queued or running, up to `GAUSS_GATEBOX_JOB_S`, 2400 s). Only then does the commit run here, with one text per 6 h (`gatebox-fallback`). Every attempt is appended to `gates/logs/gatebox-<sha12>.log`. A v2 runner (it answers `repo not allowed: status`) keeps the old behaviour.

### One status command

```bash
scripts/ops/gauss-services.sh gates box
#   1 reach   ok    talos.tail4f9ebe.ts.net port 22
#   2 tunnel  ok    direct (192.168.88.59:41641)        (or: relay DERP(sin); both pass)
#   3 ssh     ok    forced command only (shell request refused)
#   4 runner  ok    ready v3 node=v26.13.1 disk_free=65G mem_avail=5G lock=free job=-
```

Exit = the first stage that failed (0 = all fine). Stage 3 sends `id` and needs `repo not allowed: id` (exit 64); anything else is an urgent text (`gatebox-forced-command`). Plain checks only: no shell, no model.

### Install and rollback (Josh, at the box)

```bash
bash scripts/ops/gatebox/install-gate-run.sh --dry-run   # what it would do
bash scripts/ops/gatebox/install-gate-run.sh             # runs gauss-gate-run.test.sh first, then the sudo install
```

It keeps the old copy as `/usr/local/bin/gauss-gate-run.bak-<date>` and prints the undo line (`sudo cp -p <bak> /usr/local/bin/gauss-gate-run`). `/home/gate/jobs` is inert after a rollback. Either side may be updated first: v3 answers the old request with the old lines, and the Mac detects a v2 runner.

## Full request (gauss-gate-run v4, GAU-278, 2 Dec 2026)

`Pallas117/Constellation <sha40> full [run=<hex>]` runs `ops`, then `npm run test:ui:gate` and the VCRM step in the same checkout. It prints `full rc=N in S s on <sha> tree=<tree>`, or `full skipped: <why>`.

- **Browser:** Playwright uses `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`. The runner requires that directory to exist and to be read-only for the gate user (root-owned), and it never installs browsers. Josh installs the directory with the root kit's `--gate-browser` section, which checks the files against pinned sha256 hashes.
- **Order and skips:** a UI failure stops it before the VCRM. An ops failure, or a missing or writable browser dir, skips it.
- **Deploy record from the box (3 Dec 2026):** this runner still writes no record. On the Mac, `gauss-services.sh gates record --from-box <sha>` (or `gates enqueue <sha> --from-box`) queues a commit that is on origin/main; the gate runner sends it as a `full` request and writes the record by tree, as `gates record` does, only when the last attempt's log shows `gates rc=0`, `ops rc=0` with 0 failed, verify's `✔ Test suite` and `✔ Production build`, a full VCRM, `VERIFY PASSED at <sha prefix>` and `full rc=0 ... on <sha> tree=<tree>` with the tree the Mac computes. The record says `"via": "gatebox"` and names the runner's control commit. Nothing runs on the Mac. The commit is checked against origin/main at enqueue, again before the record is written, and again by `deploy`. A failure on the box is FAILED; a skipped or older full gate, another tree, a short VCRM or an unreachable box is ERROR with no record (then `gates enqueue <sha>` gates it on the Mac).
- **Compatibility:** v4 answers v3 requests unchanged, and `gates box` accepts `ready v3` and `ready v4`.

## Wiring on the Mac

```bash
echo gatebox > "$HOME/Library/Application Support/Gauss/gatebox"   # its tailnet name; delete the file to turn it off
scripts/ops/gauss-services.sh gates result status                   # "gatebox: gatebox screens each request first"
```

The gate runner (`gates run`) then sends each queued commit to the gatebox before it asks `claude-heavy` for this Mac's memory:

| Gatebox result | What the runner does |
|---|---|
| `gates rc=0` | runs the full gates here, as before. The ops tests and the VCRM need macOS (`npm run verify` runs the bash ops tests, which use `plutil` and macOS `date`/`stat`, and needs Go, Chromium and a git checkout; the gatebox works from an archive with none of these), so the deploy record still comes from this Mac. |
| `gates rc=N` (1–63) | records the request as `FAILED on gatebox …` with the log under `gates/logs/`. Nothing runs here and no deploy record is written. |
| `gates rc=124` (v3: the box's own time limit) | records FAILED (time limit on the gatebox); nothing runs here |
| connection lost (255) or quiet (142) | v3: asks `status` and reattaches (see Durable jobs); v2: runs the gates here |
| anything else: busy (75), commit not on GitHub (65), fetch failed (69), not ready, lost three times | runs the gates here, as before |
| Tailscale SSH asks for an approval ("Tailscale SSH requires an additional check", 8 Dec 2026) | the box is up, so nothing runs here: one `WAITING gatebox needs Tailscale SSH approval` line, the request stays queued and is asked again every 5 min (`GAUSS_GATEBOX_TSCHECK_RETRY_S`), and one text per 2 h (key `talos-ts-check`). If `~/.local/bin/gauss-talos-link` is installed it runs first and may move the gatebox to the box's own sshd (below). |

## Merge-only trust (GAU-239, off by default)

On battery the full gates never start, so nothing merges, although the only checks that need this Mac are small. To let a gatebox pass count for **merging** (never for deploying), add a second line to the gatebox file:

```bash
printf 'gatebox\nmerge\n' > "$HOME/Library/Application Support/Gauss/gatebox"   # host, then "merge"
scripts/ops/gauss-services.sh gates result status   # "... a pass supplies merge-only evidence after the ops tests here (no deploy record)"
```

For a merge-train request (`gates enqueue <sha> --pr N`) the runner then:

1. merges `origin/main` into the PR head first, so the gatebox screens the head that would land;
2. sends that commit to the gatebox. Its pass line must name the commit (`gates rc=0 in S s on <sha>`);
3. on a pass, runs only `npm run test:ops` here (bash ops tests and the Argo Go short suite) as a small job: no install, and it may start on battery and at memory warn;
4. writes `PASSED merge only, no deploy record: ...` and retains the usual hold rules (CLEAN, contains main, not a draft, nothing under auth, crypto, secrets, CyberTiger or keys). Automatic merging is held until server-side current-base and tested-tree enforcement, including mandatory Mac gates, is verified; a local lock or head-only merge request is insufficient.

What does not change:

- **Deploys.** No gate record is written, so `deploy <sha>` still needs the full gates on this Mac (`gates enqueue <sha>` without `--pr`, on AC power). The VCRM is checked only there.
- A request without `--pr`, an unreachable or busy gatebox, a pass line without the commit, or a head that moved after screening: the full gates run here, or the new head is screened again.

What you are trusting: with this on, main can receive a commit whose test suite, type check, lint and build ran only on the gatebox (Linux arm64, Node 26), not on this Mac. Someone who controls the gatebox, or its pinned host key and the tailnet path to it, could pass a commit that fails those checks. It cannot reach live: that still needs the full gates here. Delete the second line to turn it off.

### Ops tests there too (off by default)

After a gatebox pass the ops step above still waits on this Mac for memory. A third line lets the gatebox run it:

```bash
printf 'gatebox\nmerge\nops\n' > "$HOME/Library/Application Support/Gauss/gatebox"
```

A merge-only request then sends `<repo> <sha> ops`. `gauss-gate-run` (this folder; cloud-init carries the same copy) runs `npm run test:ops` in a git checkout of the commit after its gates pass, if `bash git go plutil timeout npm` are all there, and prints `ops rc=N in S s on <sha>` (else `ops skipped: no <tools>`). Only `ops rc=0 ... on <exact sha>` with `0 failed` skips the ops step here. A failure there (`ops rc=N ... on <exact sha>`, N > 0, or a count with failures) is FAILED with the gatebox log, and the PR's code is not run again on this Mac (VS-001, 3 Dec 2026); `GAUSS_OPS_MAC_FALLBACK=1` in the runner's environment is the emergency override, off by default. A missing tool, a line naming no or another commit, or an older `gauss-gate-run` (which ignores the word) runs the ops tests here as before, as does an unreachable gatebox. The runner checks the gatebox log again before it merges.

**Today this falls back every time on a Linux gatebox:** the ops tests use macOS tools (`plutil`, BSD `stat`/`date`), so a Linux box prints `ops skipped: no plutil`. It saves the Mac's wait only once those tests are made portable (and `plutil` checked for), or on a macOS gatebox.

What you additionally trust with it on: the ops tests (the merge train's own tests, the VPS kit tests, the Argo Go short suite) may pass on the gatebox alone before the train merges. Deploys are unchanged.

Installing the new `gauss-gate-run` on a box that already runs (Josh, at the box): `bash scripts/ops/gatebox/install-gate-run.sh --dry-run`, then without `--dry-run` (sudo for the install only; it keeps a `.bak-<date>` copy and lists the tools it finds).

On first contact the host key is pinned in `gatebox.known_hosts` (the tailnet has already authenticated the machine). If the key changes, the connection is refused and the gates run here.

### A second port (8 Dec 2026)

An address may end in `:<port>`, e.g. `gatebox:2222`. Tailscale SSH in "check" mode intercepts port 22 on the tailnet address and asks for a browser approval on every login, so the box's own sshd also listens on 2222 (Talos: `sudo bash ~/talos-kit/talos-sudo-once.sh --sshd-alt-port`; keys only, `AllowUsers pallas117 gate`). The host key is still checked under the first address's name without its port, so the pin does not change. Only sshd enforces the gate user's forced command; Tailscale SSH does not read `authorized_keys`, which `gates box` step 3 would report. On the Mac, `gauss-talos-link --apply` (every 10 min) writes `host:2222` once that port shows the pinned key and accepts a login. The approval link is Josh's own sign-in: no script opens, fetches or approves it, and it is never written to a log.

Oracle reclaims an Always Free VM whose CPU, network and memory all stay under 20% for 7 days. Gate traffic alone may not prevent that. Watch for reclamation notices; any keepalive is still to be decided (GAU-223, "Josh does afterwards").
