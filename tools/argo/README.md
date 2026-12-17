# Argo

**Purpose.** Argo is for resilient remote working from anywhere. It names what is wrong with a network, applies only the least invasive automatic fix and never an administrator action, and carries work as store-and-forward bundles (Bundle Protocol v7, RFC 9171, with BPSec layouts from RFC 9172 and RFC 9173) so that a file sent during an outage is delivered later with a receipt. It is designed for delay- and disruption-tolerant operation: it does not depend on continuous connectivity, it uses only the Go standard library so it stays small and auditable, and its queues, retries and resource use are bounded. These are design properties only; they make no claim about any standard or approval. Its requirements are in `requirements/requirements.json` (REQ-ARG-001 to REQ-ARG-028).

Argo keeps Claude Code (terminal, desktop app, background agents) connected on phone hotspots and public Wi-Fi.
It runs as **your** LaunchAgent (never root). It works out what is wrong, applies the least invasive fix,
checks the fix worked, and remembers what worked on each network. It can also report a short status to the
Gauss **Mesh & Network** page (`/mesh`) so the team can see who is blocked.

## Install

```bash
tools/argo/install.sh   # full check, build (commit stamped in), swap in, roll back if it doesn't run
argo doctor          # read-only diagnosis; check class: OK and loc=MY/SG
argo install         # writes ~/Library/LaunchAgents/uk.lightbound.argo.plist and prints the next command
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/uk.lightbound.argo.plist
```

Optional extras:

- **Report to Gauss automatically (one command).** With the Gauss backend running from this repo, run
  `tools/argo/connect-gauss.sh [device-name] [gauss-url]` (defaults: this Mac's name, `http://127.0.0.1:3001`).
  It enrolls the device via `npm run mesh:enroll`, pipes the one-time token straight into `argo enroll`
  (never shown or stored in history), runs a check, and confirms Gauss received it. After that, every Argo check
  updates the Mesh page. Gauss on this Mac (loopback) or on the tailnet is accepted; nothing else is.
- **Report to a remote Gauss.** An admin creates a token on `/mesh`. Then run
  `argo enroll http://<gauss-tailnet-host>:3001 <device-name>` and paste the token when asked.
  Argo refuses any URL that isn't a tailnet address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48` or `*.ts.net`).
- **Alerts on your iPhone.** Run `argo phone +60XXXXXXXXX` (or your Apple ID email), then `argo phone test`.
  Argo sends an iMessage from this Mac's Messages app to your own handle, so no app or token is needed.
  macOS asks once to let Argo control Messages. Messages carry only the masked title and reason. Alerts
  raised while offline are queued (up to 20) and sent on the next tick with internet. `argo phone off`
  turns them off. An iMessage to your own number arrives without a banner; for alerts you'll notice, run
  `argo phone sms` (SMS first via Text Message Forwarding, then iMessage). SMS is carried by your mobile
  carrier unencrypted; `argo phone imessage` goes back to iMessage first, end-to-end encrypted by Apple.
  Messages accepts an SMS before the iPhone sends it, so Argo reads back that one message's
  status (error and sent flags only, never text) for up to 20 s and resends a "Not Delivered" SMS over
  iMessage. This needs Full Disk Access for `~/.local/bin/argo`; `argo phone test` says whether the check is
  on. Without it, alerts behave as before. The background agent needs its own Automation → Messages permission: after every rebuild of the
  ad-hoc-signed binary, macOS asks again on the first background send, and sends time out after 30 s until
  someone clicks Allow.
- **Alerts from other tools.** `argo notify [-key K -every 30m] TITLE MESSAGE` sends through the same
- **Attention policy.** Every text passes one gate, whichever watcher raised it. Urgent alerts (`-level urgent`, or
  "critical" in the title or key) text at once. Warnings text unless it is quiet hours (default 23:00-07:00; set
  `"quiet_hours": "23:00-07:00,09:00-12:30"` or `"off"` in config.json), the same topic texted in the last 30 min
  (2 h for power, memory and disk, which several watchers report), or 4 texts already went out this hour. Recoveries
  never text by themselves. Whatever is held is never dropped: it arrives as one "Argo digest" when quiet hours end,
  or 3 h after the first held alert. `argo attention replay` shows what the policy would have done with the texts
  already sent.
- **Fallback handle.** `argo phone fallback you@icloud.com` (best an Apple ID email) gets an alert by iMessage
  whenever sending to the main handle fails, for example while the SIM is expired; `argo phone fallback off`
  removes it. It catches failures Messages reports at once. An SMS that Messages accepts and the iPhone fails
  later is only caught by the delivery check (Full Disk Access for `~/.local/bin/argo`).
- **Charger diagnosis.** Argo reads what the charger negotiated (macOS: `ioreg` AdapterDetails; Linux: `/sys/class/power_supply`)
  and says why power is short: `no-pd` (5 V or less and at most 15 W: plain USB, no USB-C Power Delivery; use a USB-C to
  USB-C cable with a fast charger), `pd-low` (Power Delivery, but fewer watts than a heavy job needs) or `ok`. A host that
  reports no negotiation is unknown, never guessed. The state is in `argo status` (`charger:no-pd 5V/8W`), `argo guard`
  and the Gauss report (`battery.charger`, shown on /mesh).
- **Power-save mode** (`powersave.go`). On battery, on a charger that can't carry the load, or on plain 5 V USB, Argo
  enters power-save at once and leaves after 10 healthy minutes. While on it holds heavy work (guard reason
  `power-save`, with the charger advice), runs its probes, guard sampling and mesh reports 3x slower (a broken link still
  probes and reports at once; the full probe, which every report follows, is capped at 11 min so a report always lands
  inside Gauss's 15-min staleness line, and mesh-heal's `uplink_down_since` triggers a probe on the next tick), quits an allowlisted menu-bar app only when it is idle by its own state (Cloudflare WARP's
  app when `warp-cli status` says Disconnected; the daemon stays) and relaunches it afterwards, and texts once per 6 h.
  Settings that need admin rights are only suggested, with the exact command, in `argo doctor` and `argo power-save status`
  (`sudo pmset -b powernap 0`, `sudo pmset -b displaysleep 2`, `sudo pmset -a lowpowermode 1`; Linux: `powerprofilesctl`,
  `tlp`); Argo never runs them. `argo power-save on|off|auto|status` forces, releases or shows the mode. The state is in
  the Gauss report (`powerSave`, shown on /mesh for staff and above).
- **Texts that fail are not silent.** If Messages stops accepting texts (for example after a rebuild, until Allow is
  clicked), `argo status` says since when and how many are waiting or lost, a desktop banner appears after 10 min,
  and the first text after recovery says how many alerts were lost.
  channel, mask and offline queue, at most once per interval per key. The gauss-awake battery guard
  uses it (battery low, at the sleep floor, charger can't keep up, no cutoff configured), as do
  mesh-heal and Claude Code `Notification` hooks.
- **What left this Mac.** `argo egress` lists every text Argo sent in the last 7 days (time, masked
  recipient, size, the masked text, and who carries it) and how much went to your own network (the Gauss
  report, relay bundles to the hub; both refused unless the URL is this Mac or the tailnet). The log stays on
  this Mac (`egress.jsonl`, `0600`, rolls over at 512 KB; daily counters in `egress-own.json`, 14 days).
  `argo egress off` holds third-party sends: texts wait in the local queue (newest 20) until `argo egress on`.
- **Claude Code status line.** In `~/.claude/settings.json`:
  `"statusLine": {"type": "command", "command": "argo status"}`.
  It reads the cached state only, so it never probes the network and is instant.
- **Check before each `claude` launch.** In `~/.zshrc`:
  ```zsh
  claude() { command argo preflight; command argo run -- "$(whence -p claude)" "$@"; }
  ```
  `argo run` drops only proxy variables that refuse connections. Working proxies and CA settings
  (`NODE_EXTRA_CA_CERTS`) are left alone.

## Uninstall

```bash
launchctl bootout gui/$(id -u)/uk.lightbound.argo
argo uninstall       # removes the plist, ~/.local/state/argo and ~/.config/argo (incl. thirdparty.json)
rm ~/.local/bin/argo
```

Then remove the `statusLine` and `claude()` lines above if you added them, and revoke the device on `/mesh`.

## Commands

| Command | What it does |
|---|---|
| `argo status` | One line, e.g. `● OK MY ts:on` or `▲ REGION HK ts:on` |
| `argo doctor` | Full probe snapshot (secrets masked), the class, and what to do. Changes nothing. |
| `argo private-dns [status\|profile] [--provider quad9\|cloudflare\|google] [--out FILE]` | Is DNS private on this device, and which encrypted resolver is nearest from this network (DoH round trip, by address)? `profile` writes a DNS-over-HTTPS profile you approve once (Mac, iPhone; Linux gets systemd-resolved text). Never installs anything. |
| `argo reach [--json] [host[:port] ...]` | Can this network reach these hosts? Per host: `ok`, `dns`, `blocked` (resolves, no TCP answer), `tls_failed`, `tls_untrusted` or `uplink_down`, with what helps. Defaults: Claude's API, SWPC, NASA GSFC iSWA and CDAWeb (`ARGO_REACH_HOSTS` replaces them). Remembers blocked hosts per network; exit 2 when any host is unreachable. |
| `argo fix` | Runs the loop once in the foreground |
| `argo report` | Incident counts by class, how many needed a fix and were fixed, how many resolved on their own, last 10 events |
| `argo phone <handle>\|test\|off\|imessage\|sms` | Set up, test or turn off alerts to your iPhone; choose iMessage first (end-to-end encrypted) or SMS first (banner on your own number, carried by your carrier) |
| `argo egress [off\|on]` | What Argo sent off this Mac and where (log kept on this Mac); `off` holds third-party sends locally until `on` |
| `argo notify [-key K -every D] [-level urgent\|warn\|info] TITLE MSG` | Send an alert to your iPhone (masked, queued offline, rate-limited per key, then the attention policy) |
| `argo attention [replay]` | Show the attention policy and what is held for the digest; `replay` runs the sent-texts log through it |
| `argo watch` | Run the peer watchdog once (also every tick): restarts the gauss-awake guard or mesh-heal when their heartbeat is stale, max 3 restarts/hour each, then alerts. Override the list with `"watch"` in config.json |
| `argo devices` | Which watched tailnet devices are offline. Every tick, a phone of yours that has been off the tailnet for 30 min or more gets a text (SMS over its own cellular link) with the fix: open Tailscale, turn on Connect On Demand. At most every 6 h per device. Override the list with `"devices": ["hostname", ...]` in config.json |
| `argo guard` | Resource guard (below): memory, battery, disk and CPU now and over the last 24 h, who uses memory, what to do. `--json` for scripts |
| `argo guard admit [-mem GB] [-name JOB] [-wait 10m]` | Exit 0 if a job needing GB may start now, 75 (with the reason) if not. With `-name`, what that job measured replaces `-mem` (below) |
| `argo guard run [-mem GB] [-max GB] [-name JOB] [-wait 10m] -- cmd` | Runs `cmd` only when admitted, and stops its whole process group if the host reaches **block** or the job holds more than `-max` GB. Measures the job's peak and passes `ARGO_WORKERS` (below). A job that started on AC is paused (SIGSTOP) while the Mac runs on battery and resumed when power returns ("eclipse mode"); paused for 2 h, it is stopped with exit 75 so a queue retries it. Exit 75 when refused or stopped, otherwise `cmd`'s own code |
| `argo heal [--json]` | Self-healing log: blockers open now with the remedy the library chose for each (`live` = Argo does it, `shadow` = chosen and logged but not run, `person` = needs you), then how long each kind of blocker lasted over 7 days (below) |
| `argo scale [--json]` | Measured demand this host could not serve over 7 days: per job runs, failures, run and lost (waiting or paused) hours, p90 peak, GB·h, watts, and whether it is `local`, `burst` (a remote runner would return its lost time) or `remote` (needs more RAM than this host has). Sizes the smallest outside runner and lists what is not measured |
| `argo send [-ttl 72h] DEVICE FILE` | Queue a file for another enrolled device (below): signed, encrypted to that device, kept until it confirms. Works offline |
| `argo outbox` / `argo inbox` | What you sent and how far it got (queued, at hub, picked up, confirmed); what you received and where it was saved |
| `argo sync` | Forward and fetch now (every tick does this too) |
| `argo keys [list\|publish\|trust DEVICE [DIR CODE]]` | This device's key fingerprint; devices you trust and theirs; accept a device's new key after checking it (from Gauss, or with `DIR CODE` from a carried folder when the code matches) |
| `argo mule export\|import DIR` | Carry bundles on a drive to or from a device with no network. Import never trusts the key in the folder: it names the device and its code and holds its bundles until you run `argo keys trust DEVICE DIR CODE` |
| `argo link` | Link stability: availability, drops and recovery times over 24 h and 7 days |
| `argo thirdparty [list\|check\|accept] [-json]` | Third parties (below): every outside service as a node with what it can see, its scopes, where its credential lives and where to revoke it. `check` exits 3 when a node is new, changed, removed, unregistered or can see local-class data |
| `argo thirdparty seen [TOOL]` | Credits one use of a tool (or a Claude Code hook's JSON on stdin) to its node, or records the service as unregistered. Always exits 0 |
| `argo dns check\|plan [--zone Z] [--file F] [--json] [--alert]` | DNS guard (below): compares each zone's public records with `~/.config/argo/dns.json` (site, SPF, DKIM, DMARC, MTA-STS, TLS-RPT, CAA, DNSSEC, redirects), one line per record, exit 2 on drift; `plan` lists the Cloudflare API requests that would close it (no token, nothing sent); `apply` is a stub that refuses |
| `argo posture [--json]` | Read-only device security checks against the draft baseline (below): disk encryption, firewall, automatic updates, system integrity, tailnet key expiry, Argo version, sharing services. Each is `ok`, `warn`, `fail` or `unknown`, with a one-line fix. Changes nothing |
| `argo update [check\|apply]` | Signed Argo releases (below). `check` (default) says whether a newer signed release exists; `apply` installs it. Nothing updates by itself, and nothing works until a release key is pinned |
| `argo off` / `argo on` | Pauses or resumes the LaunchAgent ticks |
| `argo preflight` | Fast local check for dead proxies and stuck Claude daemons (exit 1 if found) |
| `argo run -- cmd` | Runs `cmd` with dead proxy variables removed |

## How it works

Wi-Fi security is checked on every probe: WIFI_RISK (a warning, like WPAD_RISK) when the network is open, WEP or WPA1, or when this Mac answers sharing services (Remote Login, File Sharing, Screen Sharing, Remote Management, AirPlay Receiver) on its LAN address. Argo only advises; it never changes System Settings.

**Network watch.** Passive only (the ARP table and this Mac's own TCP connections; nothing is scanned). If another device answers with the router's MAC, or the router's MAC changes while its address and the public IP stay the same, Argo texts "possible ARP spoofing" and treats the network as untrusted for an hour, so the Wi-Fi shield turns WARP on even on WPA2. A device on the local network connected to a sharing service (SSH, SMB, AFP, Screen Sharing, Remote Management, AirPlay) is texted once per device, with its IP and MAC; tailnet and loopback connections don't count. The device count per network is kept in state.

**App data watch.** Passive, every 5 minutes: which apps hold outbound connections (`lsof`) and how much each sent (`nettop`); about 0.1 s of CPU per sample. For the first week it only learns each app's usual destination networks (/24 or /48, never URLs or content), ports and 5-minute upload. Then it texts when an app it has never seen sends data out, a known app reaches 8+ networks it never used in one sample, a non-Apple app uses an unusual port, or an app uploads 50 MB+ and 10x its usual in 5 minutes (each app at most once a day). Kept in `leak.json` beside the state.

**Fixes from the phone.** Texts and Slack only send, so incident texts now end with "Fix from Termius: gauss-phone fix" when a step can run remotely. `argo fix --list` shows the current problem's steps, numbered and marked `run`, `needs sudo at the Mac` or `advice`; `argo fix <step>` runs one, then a tick verifies it. Only `open-portal`, `check-magicdns`, `restart-daemon` and `exit-node` (allow-listed nodes) run this way, each with its fixed command and no shell; the phone reaches the Mac over SSH, so no ports, tokens or services are added.

**Networks in range (GAU-234).** `ArgoWiFi.app` (`tools/argo/wifihelper`, build with `bash tools/argo/wifihelper/build.sh`) scans with CoreWLAN; it is an app bundle so macOS asks once for Location Services, which un-redacts network names. It never joins and never reads passwords. `argo networks` lists what is in range and which networks Argo would join: saved ones, plus open ones only if named in `~/.config/argo/public-wifi.txt` (the Wi-Fi shield then turns WARP on), with a signal of at least -80 dBm, best first. When offline, Argo alternates joining the best one (`networksetup -setairportnetwork <dev> <name>`, the name as its own argument) with a Wi-Fi restart. Names stay in memory: never in state, reports or texts.

**Offline alert through the iPhone (GAU-233).** After 5 minutes with no network, Argo texts once per outage: "Mac offline since HH:MM". It sends the SMS first, so Messages hands it to the iPhone over Continuity (Text Message Forwarding) and needs no internet on the Mac, only the phone's cellular. A send Messages refuses is queued as usual; the incident log records `relay` with whether it was accepted. Needs iPhone Settings > Messages > Text Message Forwarding on for this Mac.

**Dead uplink is not DNS (GAU-247).** When the system lookup and the direct 1.1.1.1 lookup both fail, Argo dials 1.1.1.1, 9.9.9.9 and 8.8.8.8 on port 443 by address (2 s, at once). If none answers, nothing gets out at all: the class is PORT_BLOCK "uplink stalled" and the advice is to switch to the iPhone hotspot, not to flush DNS or try an exit node (which rides the same uplink). On 2026-11-18 the dorm Wi-Fi was dead for 9.6 h and the old build called it DNS 22 times; mesh-heal's IP check failed 306 of 307 times over the same hours. "Usual blip, nothing to do yet" is capped at 30 minutes like the quiet window, so one long outage in a network's history can't silence advice for hours.

**One host unreachable (GAU-247).** Some networks reach the internet but not one host: on 2026-11-18 the dorm network resolved `iswa.gsfc.nasa.gov` and `cdaweb.gsfc.nasa.gov` but TCP 443 and 80 timed out (traceroute died at the exchange), while nasa.gov and SWPC worked. That is not a link class (Claude works), so `argo reach` checks named hosts: DNS, TCP to up to 4 addresses at once, and a TLS handshake with certificates verified. If anything fails it dials the IP anchors once, so a dead uplink is reported as `uplink_down` rather than as per-host blocks. Blocked hosts are kept per network in state (`blocked_hosts`, cleared when the host answers, 32 at most, 30 days). Nothing is changed and nothing is sent to the hub.

**Private DNS (GAU-248).** On judith (18 Nov 2026) every lookup outside the tailnet went in plain text to 1.1.1.1 and 8.8.8.8 over whatever Wi-Fi was joined, so each network could read or change it. `argo private-dns` says whether lookups leave encrypted (Argo's profile, or Tailscale answering everything with DoH-capable tailnet resolvers) and measures Quad9, Cloudflare and Google over DNS-over-HTTPS by address from the current network: three queries each, median, nearest first, Quad9 kept when within 15 ms (privacy tie-break). The pick is remembered per network. `argo private-dns profile` writes an unsigned configuration profile (`com.apple.dnsSettings.managed`, DoH) for it, keeping tailnet and local names on the normal resolver; you open it and approve it in System Settings, or AirDrop it to the iPhone, and remove it there to undo. For the whole tailnet, a tailnet admin adds the resolver as a global nameserver with Override local DNS (Tailscale then uses DoH). There is deliberately no central DNS server for the mesh: on a roaming laptop it would take every device's DNS down when it sleeps. When a network's own DNS fails but IP and encrypted DNS work, the DNS advice starts with the profile. `argo doctor` prints a `dns:` line.

**Leaves dead Wi-Fi by itself (GAU-350).** When Wi-Fi is joined but nothing gets through (Apple's check, Claude and the independent anchors all fail) for 45 s, Argo treats it like being offline: it works through the saved networks in range and restarts Wi-Fi, as below. It holds off for 5 minutes during a call. It never leaves a link that still carries traffic, so weak but working Wi-Fi is kept. Skipped ticks (power-save) still dial the anchors, so a dead link is noticed within about a minute on battery.

**Rejoin when offline.** With no route for 45 s, Argo turns Wi-Fi on if it is off, otherwise power-cycles it (`networksetup -setairportpower <dev> off`, then `on`) so macOS auto-join picks a known network or the hotspot. It follows the loop's backoff and breaker (4 tries, then every 10 minutes), waits 20 s and re-probes, and remembers per network what worked. While offline it records the radio's state (`wifi_device`, `wifi_power`) so an outage leaves evidence. No other command runs by itself.

**Trying the next network.** With saved networks in range, each join takes the best one not tried yet in this outage, then the one tried longest ago, and a Wi-Fi restart follows a join. A saved network that was not tried yet (your hotspot, just turned on) is joined at the next check instead of waiting for the back-off, at most 4 times per outage. The 45 s wait and the live-call rule still apply. `state.json` keeps short hashes of the networks tried, never their names.

**Wi-Fi shield (opt-in since 2026-11-05).** By default Argo never runs `warp-cli`. On open, WEP or WPA1 Wi-Fi (or a network with spoofing signs) it says once per network that Cloudflare WARP would also hide non-team traffic from that network, and that Tailscale already encrypts traffic to the team. Reason: the automatic `warp-cli --accept-tos connect` accepted Cloudflare's terms on your behalf and rerouted the Mac's egress by itself (security review finding 6; decision and evidence in `docs/argo/switching-2026-11-05.md`). With `"wifi_shield": "warp"` in `~/.config/argo/config.json` the automation runs as before: Argo switches WARP to its tunnel mode (`warp-cli mode warp`) if it is in another known mode, connects it, re-checks that the internet and Tailscale still work, and texts "tunnel on". Back on a protected network it puts WARP back exactly as it was: the same mode (e.g. proxy) and connected or not. If the tunnel breaks the connection or Tailscale, Argo puts WARP back and leaves it alone on that network; it does the same if you switch WARP off yourself there. A mode it doesn't know is never changed. It runs only `warp-cli mode`, `connect` and `disconnect`. A tunnel an earlier Argo opened is closed again when the setting is off.

Alerts stay quiet on purpose: an unresolved problem texts once when it escalates, then at most every 2 h, and OFFLINE never texts (a Mac with no network cannot send, and queued texts would arrive stale).

**Tick timing (2026-11-05).** One lock per tick. A tick that finds another run (a tick that outlived the minute, `argo fix`, the phone) leaves quietly, counts itself in `skipped.json`, and if the default gateway is not the one the running tick last saved it sends that run SIGUSR1: the probe in flight is dropped and run again, so a network change is classified within one probe budget. The network checks (captive, DNS, API, trace) run together under a 12 s budget with 4 s connect, 5 s TLS and 6 s header limits, and `tailscale status` runs beside them, so a stalled uplink costs one budget per probe instead of 50 s of serial timeouts. After a network change or a recovery Argo asks the tailnet once, read-only (`tailscale ping` of the hub, 3 s; `tailscale netcheck` when silent) and records the answer: `argo status` ends with "switch 1m30s ago (tailnet 87ms relay, 320 ms), this network 93% up over 7 d", or "hub silent: store-and-forward" when files must wait in the outbox. Measurements and the tool inventory: `docs/argo/switching-2026-11-05.md`; `argo report --outages` prints the incident log folded into outages.


```
LaunchAgent: network change (WatchPaths /Library/Preferences/SystemConfiguration), every 5 min, login
   │
   ▼
probe ──► classify ──► remediate ──► verify ──► remember
 │          │             │            │           │
 │          │             │            │           └─ ~/.local/state/argo/state.json (per-network fixes)
 │          │             │            │              ~/.local/state/argo/incidents.jsonl
 │          │             │            └─ re-probe after automatic fixes; fixes you run are checked next tick
 │          │             └─ ladder, least invasive first; only "open captive portal" runs by itself
 │          └─ first match wins: OFFLINE, CAPTIVE, DNS, DEAD_PROXY, STALE_DAEMON,
 │             TLS_INTERCEPT, PORT_BLOCK, REGION, WPAD_RISK, OK
 └─ default route and gateway MAC, scutil --proxy, proxy variables, `ps -E` for claude processes,
    tailscale status, DNS, api.anthropic.com (direct, TLS verified), Cloudflare trace (loc),
    captive.apple.com
```

- **Probes sit behind the `Prober` interface.** Tests replay recorded snapshots from `testdata/`, including
  the real HK eSIM 403 and the two ECONNREFUSED cases.
- **`STALE_DAEMON`** comes from the 2026-10-08/09 incident. The `claude daemon` had re-executed itself on an
  upgrade and kept `HTTPS_PROXY=127.0.0.1:4000` from an old shell, so every background agent got
  ECONNREFUSED even though new shells were clean. Argo finds any `claude` process carrying a loopback proxy
  that refuses connections and tells you to run `claude daemon stop --any`. It doesn't run that itself,
  because it ends background sessions.
- **Backoff and circuit breaker match mesh-heal.** At most 4 attempts, `60s·2^(n-1)` capped at 15 min,
  then the breaker stays open for 30 min with one "Argo needs you" notification.
- **Notifications fire only when the class changes**, so you won't get a ping every 5 minutes for the
  same problem.
- **Memory.** Each network is fingerprinted as `sha256(gateway MAC | public IP prefix)[:12]`, using the
  first 3 IPv4 octets or IPv6 hextets. The raw IP and MAC are never stored or reported. An incident that starts
  while the link is down belongs to the network the Mac was on, not to an empty fingerprint.
- **Learning, honestly.** A fix is remembered for a network only with evidence that it worked: it ran and the
  re-probe passed, the network changed (for "switch network"), an exit node is now in use, or it was a local
  setting (proxy, daemon) that never clears by itself. "Wait" and DNS advice nobody can confirm are never
  credited. Otherwise the incident cleared by itself, and Argo keeps how long that took (last 20 per network
  and class).
- **Usual blips stay quiet.** After 3 such recoveries, a new incident of that class on that network is announced
  only if it lasts longer than the network usually needs (its 90th percentile, at most 30 min). The advice says
  so, and the breaker waits as long. A recovery is announced only if its incident was, or lasted 15 min or
  more. On the 2026-10-23 hostel hotspot this would have cut about 20 alerts for blips of 0.3-5 min to the one
  75-minute outage, once each class had been seen three times.

### Tailscale: Argo defers to mesh-heal

Argo never runs `tailscale` commands that change anything. mesh-heal owns the tunnel. It heals with a bare
`tailscale up`, which refuses to run once non-default settings such as an exit node are set, so the two must
not fight over settings. For `REGION` and `PORT_BLOCK`, Argo *recommends*
`tailscale set --exit-node=<node>`, and only for nodes you have allow-listed as MY or SG in
`~/.config/argo/config.json`:

```json
{ "exit_nodes": { "exit-sg-1": "SG", "exit-my-1": "MY" } }
```

Any other country, Hong Kong included, is never offered. **Before deploying an exit node,** change
mesh-heal's heal step to `tailscale up --exit-node=…` (or use `tailscale set`), otherwise its heal attempts
will fail and its breaker will open.

### Security rules (enforced in code, covered by tests)

- **TLS verification is never disabled.** Probes use the system trust store, and no action touches
  `NODE_TLS_REJECT_UNAUTHORIZED` or CA settings.
- **No admin action runs automatically.** `sudo`/`networksetup` fixes are printed for you to run.
- **No secrets are written or sent.** Values whose names contain key/token/secret/password and URL
  `user:pass@` are masked. Recorded process commands stop before the environment that `ps -E` appends.
- **No code is fetched at runtime.** Argo has no dependencies beyond the Go standard library.
- **State files are `0600` under `~/.local/state/argo`.** The Gauss token lives in `~/.config/argo/token`
  (`0600`), is read from stdin and never put on the command line.

## Network scores (privacy, speed, signal)

Network texts (class changes, recoveries, the weekly summary) and `argo doctor` end with one line, e.g.
`Privacy 70/100 (Remote Login (SSH) reachable on this network -10, …) · Speed excellent (29 ms) · Signal fair (SNR 22 dB)`.
The same scores go to Gauss and show in the Network column on `/mesh`. Each one uses only what this check measured.
Anything Argo couldn't measure says `not measured` (signal says `n/a` off Wi-Fi), never a guessed number.

- **Privacy** starts at 100 and loses named points:
  - TLS interception −50
  - open Wi-Fi −40, or weak encryption (WEP/WPA1) −30; only −10 while a Tailscale exit node tunnels the traffic
  - each sharing service reachable on this network −10, up to −30 (turn it off in System Settings > General > Sharing)
  - auto-proxy (WPAD/PAC) −15
  - captive portal −10
- **Speed** is the TCP connect time to api.anthropic.com on the check Argo already makes: one round trip, no extra data.
  Bands: ≤60 ms excellent, ≤150 good, ≤300 fair, above that poor. It is latency, not a throughput test.
- **Signal** is Wi-Fi signal-to-noise from `system_profiler SPAirPortDataType` (no sudo).
  Bands: ≥40 dB excellent, ≥25 good, ≥15 fair, below that poor. Only the current network is read.
  The reading is cached for 5 minutes per network, because the command takes about 5 seconds.

## Resource guard (memory, battery, disk, CPU)

Every tick (once a minute) Argo takes one cheap reading of the host and keeps the last 24 h in
`~/.local/state/argo/guard.jsonl` (about 400 KB, never sent anywhere). Each resource is rated, and the worst
rating is the host's level:

| Level | Means | Examples |
|---|---|---|
| ok | takes work | |
| watch | light work only (jobs up to 1 GB, one mesh slot) | memory at warn, on battery, disk under 20 GB, load ≥ 1 per core, charger rated below the machine's draw |
| risk | no new work; running work continues | memory at warn for 30 of the last 60 min, swap +1 GB in an hour at warn, swap ≥ 4 GB, battery ≤ 20% (or ≤ 25% with memory at warn, or under an hour to the floor), plugged in but still losing charge, disk under 8 GB, CPU throttled by the OS |
| block | no work; guarded jobs are stopped | memory pressure critical, battery at the 10% floor on battery power, disk under 3 GB (swap lives on the boot volume) |

On battery, a job over 1 GB is not held to light work if it fits its **eclipse budget** (`eclipse.go`, the same numbers
as `claude-heavy`): battery % ≥ 30% reserve + the job's median battery-% drop over its last 5 runs on battery (8% until
3 runs) + the base drain (6%/h until measured) for each hour left on the unplugged plan (`claude-heavy --unplugged 4h`
writes the deadline to `~/.local/state/gauss-unplugged`). Each guarded run records battery % at its start and end in
`jobs.jsonl` (`batt0`, `batt1`, `on_batt`); the cost is learned from those, not from `avg_w`/`base_w`, which the
battery controller smooths over minutes. The 10% floor, low battery, battery-draining and brownout rules still act
first. `argo guard` on battery lists what each measured job needs.

**Energy autopilot** (`energy.go`, 24 Nov 2026): the hours and the drain no longer need typing in.
- *Outlet forecast.* Argo records every AC/battery change it sees and, on macOS, reads `pmset -g log` ("Using AC" /
  "Using Batt") once a day (about 6 s of CPU for 8 days of log). With no manual plan, on battery, the hours to the next
  outlet are the P80 (nearest rank) of what was left of each past battery span after as long as this one has lasted,
  over spans whose hour of day was within ±2 h of now (when there are 4+), else over all of them (3+). The plan the
  budget uses is that P80 **capped at 2 h** (Josh, 24 Nov: "Use a 2h plan instead of the 12h cap": judith's spans are
  heavy-tailed, mostly asleep, and a 12 h cap held every gate until AC). Under 3 spans: no forecast, the budget is as
  before. Longer on battery than all but 2 spans seen: the 2 h cap. AC or battery under 5 min is a loose cable, not an
  outlet. A manual `claude-heavy --unplugged` plan always wins, with its own hours (claude-heavy allows up to 24 h).
- *Scored, not trusted.* Each battery span's forecast (the uncapped P50 and P80, and the plan applied) and its outcome
  go to `energy.jsonl`; `argo energy` shows MAE (of the P50), how many spans ended within the P80 and within the 2 h
  plan. Replayed walk-forward on judith's log (17-24 Nov, 14 spans, `ARGO_REPLAY_PMSET=<dump> go test -run
  TestReplayPowerLog -v .`): 11 scored, 73% within the P80, MAE 9.7 h, as spans run from minutes to 55 h (median
  3.2 h); 36% ended within the 2 h plan. With the measured drain and gates' measured cost (2%/run) a gate starts on
  battery at 40% (30 + 2 + 2 h x 4 %/h). A learned model is worth trying only after 100 scored spans, and only if it
  beats this on held-out coverage and MAE.
- *Measured base drain.* The duration-weighted median %/h over closed battery stretches (30 min+) with no guarded job
  and no sleep gap, kept 14 days, replaces 6%/h once there are 3 h of them; rounded up, clamped to 2-20 %/h. On judith
  (20-24 Nov guard history, `TestReplayDrain`): 3.6 %/h over 7.8 h, so 4 %/h.
- *Hotspot phone battery.* On the iPhone hotspot (gateway 172.20.10.1) with a fresh phone reading (30 min) at or under
  20% and not charging, power-save enters with reason `hotspot-low` (left at 30%+ or charging): heavy work waits as in
  any power-save, and so do the relay's background sync and the update check. Readings come from
  `argo energy phone <pct> [charging]`; nothing on the Mac reads the phone's battery by itself yet (see `energy.go`).
- `argo energy` shows all of it; `argo energy plan` prints `<hours> <drain %/h> <manual|predicted|none>` for scripts;
  `argo energy import` reads the power log now. `argo doctor` prints the binary's VCS revision and warns if a newer
  energy code has written its state. claude-heavy can follow the plan with `docs/claude-heavy-energy.patch`.

The floors are the ones `gauss-services.sh` already uses (battery 10% / 20%, swap 4 GB, disk 8 GB); the trend rules are GAU-165's.
Memory pressure is the kernel's own level on macOS; on Linux it is PSI (`/proc/pressure/memory`, our thresholds:
some ≥ 10% of a minute = warn, full ≥ 10% or some ≥ 40% = critical) or, without PSI, available memory.

**Autoscaler.** Free RAM after a 1.5 GB reserve, divided by `guard_slot_gb` (config.json, default 2 GB), capped at
cores − 1, is how many agent slots the host offers. It scales down at once, and up one slot at a time, only after
10 minutes without risk and at most every 5 minutes, so a new or recovered host takes no work until it has been calm
for 10 minutes. The decision (level, admission open/full/limited/closed, slots, free GB, finding codes) and the
battery level go to Gauss with each report; Gauss lowers its "Can host" verdict to match and shows why on `/mesh`.

**Phone texts** (rate-limited per key) cover what the gauss-services guard doesn't: memory at warn for 30 of the last
60 min, swap climbing at warn (naming the three biggest memory users by group), and low battery with memory at warn.
Replaying the evening before the 2026-10-21 hard reset (`testdata/gau165-replay.tsv`), the first text would have come at 21:35,
90 minutes before swap crossed 5 GB.

**Guarded jobs.** Use `argo guard run` for anything heavy, e.g. `argo guard run -mem 2 -max 4 -wait 30m -- npm ci`.
The job runs in its own process group (Ctrl-C is passed on). Two bad readings in a row, 5 s apart, stop it with
SIGTERM, then SIGKILL after 15 s. `~/.local/state/argo/guard.log` records each run by command name only (never its
arguments).

**Learned job sizing (GAU-200).** A guess like `-mem 1` is wrong both ways: on 2026-10-24 a 0.3 GB check waited
10 minutes for 1 GB, while a build can need several. So `guard run` reads the job's process-group RSS 1 s after it
starts and at every check, and on exit appends `{at, name, peak_gb, secs, outcome}` to
`~/.local/state/argo/jobs.jsonl` (this device only; the name is `-name` or the command's base name, never its
arguments). Once a job has 3 successful (exit 0), measured runs, admission uses the p95 of its last 10 peaks × 1.25 instead
of `-mem`, rounded up to 0.1 GB and never under 0.2 GB. The margin is there because RSS leaves out compressed pages
and misses spikes between checks. Stopped, interrupted or failed runs don't count: they may have ended before their peak. `argo guard` lists
what each job has learned. Give gate jobs a stable `-name` (e.g. `gates`, `npm-test`): a label carrying a commit
hash never repeats, so it never learns.

**Coping at warn (2026-10-31).** This 8 GB Mac sits at the kernel's "warn" about half the time while
barely paging (24-31 Oct: swap 2.25 GB at warn vs 1.94 GB at normal; no critical sample all week), and a
full gate run takes 1.5-3 min, yet jobs waited 12 h for "normal". So the guard now also reads what the
kernel counts as available (`kern.memorystatus_level` × RAM, the "free percentage" `memory_pressure`
prints) and the swap-out rate (vm_stat `Swapouts` between readings). At warn the host is **coping** when
it swaps out under 64 MB/min, swap hasn't grown 1 GB in the hour, and available memory beats the 1.5 GB
reserve: a job then starts if available-after-reserve covers its need (×1.5 for a job whose runs take
15 min+), instead of the 1 GB light-job cap, and the sustained-warn alert stays quiet. Swapping out
64 MB/min or more is `mem-paging` (risk) whatever the flag says. Without a paging reading (no earlier
sample, an old history, a reboot) nothing changes. A running job is still stopped at block.
`claude-heavy` hands warn to Argo when `argo guard help` mentions coping, and runs `mem-guard trim`
once before it waits. Replayed on the week's `memory.tsv`: a 1 GB job could start in 95% of samples
(51% today); 9 of the 349 newly admitted samples were followed within 20 min by +1 GB swap, none by
critical pressure.

**Workers sized to the host.** The job gets `ARGO_WORKERS` and `ARGO_HEADROOM_GB` (a value the caller already set
wins). `ARGO_WORKERS` is 1 at watch, otherwise headroom ÷ `guard_worker_gb` (config.json, default 0.5 GB), capped at
cores − 1. The repo's `npm test` passes it to `--test-concurrency` and Playwright uses it for `workers`. Without it
both keep their defaults: about 7 test processes and 4 browsers on an 8-core Mac. Node refuses
`--test-concurrency` in `NODE_OPTIONS`, so the flag lives in the script.

**The owner first** (`foreground.go`). Work on this Mac (video calls, browser work) comes before Gauss's jobs:

| When | Jobs | Network |
|---|---|---|
| A call is live (a Chromium `WebRTC has active PeerConnections` assertion, or Zoom, Teams, FaceTime, Webex holding the display awake) | New jobs over 1 GB wait; running ones that big pause (SIGSTOP) until it ends, at most 2 h, then exit 75 so the queue retries | Offline, the Wi-Fi reset waits 5 min instead of 90 s |
| At the keyboard (input in the last 5 min) | A job must leave 0.5 GB more free | as usual |
| Away | no extra limit | as usual |

**Brownout** (`brownout.go`). On a charger too weak for the load (the Mac plugged in, the battery still
falling), a running job is shed (paused) at 35% and restored at 50%, or as soon as a 30 W+ charger is charging
it. While shed even an 8 W charger refills the battery, so jobs run in bursts the charger can pay for instead
of draining it to the floor. New jobs don't start at 35% or below on a charger that is behind.

Every guarded job runs at nice 10, so with nothing else running it loses nothing. The finding names the
app locally (`argo guard`); Gauss gets only the code `owner-busy` ("its owner is using it").

**Power budget (SWaP).** A spacecraft only switches loads on while its power budget has margin, and sheds them in
eclipse. Argo keeps the same budget for the machine: **source** = the charger's rating × 0.8 (conversion losses, a
warm charger), **load** = what the whole machine draws (the battery controller's `SystemLoad`), **margin** = source
− load. The mode is *positive*, *negative* (plugged in, but the battery still covers part of the load: an 8 W phone
charger under a build) or *eclipse* (on battery). `ARGO_WORKERS` never asks for more watts than the margin holds:
one worker in negative, otherwise margin ÷ watts per worker, where watts per worker is what the same job added per
worker over its last runs (median of at least 3 successful runs; 3 W until then; kept in `jobs.jsonl` as
`workers`, `base_w`, `avg_w`). A desktop or a host with no draw reading gets no power cap. `argo guard` prints the
budget on the `power` line, and each report to Gauss carries it in the battery block, so the Mesh page shows
"9.5 W spare" or "charger 2.8 W short" and a device in deficit or under 5 W of margin is offered light work only.

**Self-healing (slice 2: evidence, no new actions).** Every guard tick turns findings at watch or worse
into blocker episodes in `heal.jsonl` (this device only, newest 1000 kept): code, start, last seen, peak
level and the remedy the rules order chose. An episode closes after 3 min without the finding. Remedies
Argo already runs are `live` (eclipse pause, autoscaled admission, the power budget); the rest are `shadow`
until a replay of this log shows they would have cleared blockers sooner with no wrong actions. Nothing
is credited yet. Design: `argo-self-healing-design-2026-10-31.md` in claude-outputs.

**Sizing outside compute.** `argo guard run` now records how long each job waited for admission and sat
paused (`wait_s`, `pause_s` in `jobs.jsonl`). `argo scale` sums that: lost hours are the demand this host
turned away, and a job's p90 peak sets the RAM a runner needs. It only reports what ran under the guard;
GPU training and other unmeasured work are listed as MISSING, not estimated. Run it on each mesh host.

### Device needs (GAU-309)

Each guard tick also writes `~/.local/state/gauss-devices/<device>.json` (0600, atomic; `needs.go`): headroom
(demand, swap, **cold vs active** swap from the swap-out rate, the 6 h swap trend and hours to the ceiling), power
(AC, charger watts vs draw, battery %, health), thermal, disk, link (class, up, outages in 24 h, direct or relay),
the top memory owners by class, and `needs`: allowlisted codes, each with `auto_safe` and an action (`none`,
`mem-reap`, `hold-heavy`, `argo-fix`, `josh`). No secrets, network names, addresses or paths.
Thresholds and cooldowns live in `needs-policy.json` (embedded; `~/.config/argo/needs-policy.json` overrides key by
key; a broken or out-of-range file is ignored). Keys under `proposed` wait for Josh. Argo only writes the record:
`gauss-triage needs` (every 10 min) runs the auto-safe actions, and `claude-heavy` honours its hold flag.

## Store and forward (delay-tolerant delivery)

Files move between enrolled devices the way spacecraft send data home: held, forwarded when a path opens,
confirmed when they land. A hotspot drop, a sleeping laptop or a machine that is only reachable in short windows
delays a file; it doesn't lose it. Design, sources and threat model: [`docs/ARGO_DTN.md`](../../docs/ARGO_DTN.md).

```bash
argo send ground-1 pass-plan.csv     # queued even offline; prints the first sync
argo outbox                          # pass-plan.csv → ground-1: 1/1 confirmed (1 delivered)
argo inbox                           # on ground-1: 2026-10-23 09:41  judith  ~/Downloads/Argo/judith/pass-plan.csv
```

- **Format.** Each file is split into 1 MiB chunks; each chunk is one Bundle Protocol v7 bundle
  ([RFC 9171](https://www.rfc-editor.org/rfc/rfc9171)): CBOR, CRC-32C on every block, a lifetime (7 days by
  default, 30 at most), never fragmented. The sender asks for a "delivered" status report.
- **Security.** The sender signs the primary block and payload with Ed25519 and encrypts the payload and the
  signature to the destination's key with HPKE ([RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)): ML-KEM-768 +
  X25519 hybrid KEM, HKDF-SHA256, AES-256-GCM. The HPKE context binds the primary block, so a ciphertext can't be
  moved to another bundle. Both blocks follow BPSec's layout ([RFC 9172](https://www.rfc-editor.org/rfc/rfc9172))
  but use RFC 9171's private block types 192 and 193, because RFC 9172 has no private range for security
  context IDs and HPKE is not a standard BPSec context yet. Go standard library only (`crypto/hpke`,
  `crypto/ed25519`); no new cryptography.
- **Link keys (faster, smaller).** After the first bundle, each pair of devices switches to a key only the two of
  them hold, delivered once inside a bundle sealed as above (so it travels under ML-KEM-768 + X25519). Bundles
  then carry RFC 9173's standard blocks: HMAC-SHA-256 over the primary block and AES-256-GCM over the payload
  (receipts: HMAC only). On an Apple M1 a 1 MiB chunk takes 0.67 ms to protect instead of 3.6 ms and 0.50 ms to
  open instead of 2.3 ms, and carries 129 bytes of security instead of 1,302. Keys rotate weekly or every 65,536
  bundles. Authenticity becomes pairwise: the receiver knows its peer made the bundle, but no third party can
  check that, so anything a third party may need to check keeps the Ed25519 signature. Details:
  `docs/ARGO_DTN.md`, "Link keys".
- **Keys.** Link keys live in `~/.config/argo/links.key` (0600) and are never logged or shown.
  An enrolled device creates `~/.config/argo/node.key` (0600; never leaves the device) on the first tick
  its Gauss answers the bundle routes (or on the first relay command) and publishes the public half to Gauss,
  so devices enrolled before the relay existed join by themselves. Other devices pin a key the first time they see it; a different key later is reported and
  not used until someone runs `argo keys trust DEVICE`. Compare fingerprints (`argo keys`, the Key line on
  `/mesh`) with the other person before relying on a new device.
- **Paths.** The Gauss hub (`/api/mesh/bundles`, device token, tailnet only) holds ciphertext until the
  destination collects it, and keeps a tombstone so the sender can tell "picked up" from "lost". `argo mule`
  writes the queue plus this device's public key to a folder for someone to carry; the far side imports it.
  The carried key is only reported, never pinned: whoever carried the folder could have swapped it. Check the
  code with its owner, then `argo keys trust DEVICE DIR CODE`. Import reads only regular files (no symlinks),
  at most 2 MiB per bundle and 8 KiB for the key.
- **Reliability is end to end.** BPv7 has no custody transfer, so the sender keeps every bundle until the signed
  receipt arrives. It re-checks bundles the hub should hold every 10 min and uploads again any the hub lost. A
  receiver answers a duplicate with a fresh receipt, so a lost receipt never strands a sender. Every state change is
  written to disk (fsync, then rename) before the hub is told it can forget a bundle.
- **Proven in a simulation.** `sim_test.go` runs the real relay code for 5 days. Its links are calibrated on this
  Mac's own hotspot history (24 drops a day, typical outage 3 min, p95 about an hour). It includes a laptop asleep
  each night, an onboard computer reachable only in 8-12 minute passes, and a hub that loses its data every 36 h.
  Seed 20261023, 60 files:

  | Variant | Delivered | Receipts | p95 latency |
  |---|---|---|---|
  | Direct only (both ends online at once; optimistic) | 60/60 | n/a | 10 h 50 min |
  | Relay that trusts the hub | 59/60 | 57/60 | 7 h 24 min |
  | Relay, end to end (Argo) | 60/60 | 60/60 | 7 h 24 min |

  Seeds 7 and 424242 also give 60/60 and 60/60 with no duplicates.
- **Not yet.**
  - Direct device-to-device transfer (TCPCLv4, [RFC 9174](https://www.rfc-editor.org/rfc/rfc9174)).
  - Exchanging bundles with HDTN, dtn7-rs or ION. `bpsec9173.go` implements the RFC 9173 security contexts
    they speak (BIB-HMAC-SHA2, BCB-AES-GCM, AES key wrap) and reproduces all four RFC 9173 Appendix A examples
    byte for byte. Argo's link keys use them, but there is no way to load an operator's pre-placed keys yet, and
    live interoperability with those nodes is untested.
  - Resuming a chunk part-way.
  - Phones.

## Link stability

`argo link` and every report to Gauss carry availability over the last 24 h and 7 days, from Argo's own incident
log: A = MTBF / (MTBF + MTTR), computed as 1 − down/observed. They also carry the number of drops, the median and
95th-percentile outage, and the time between drops. Time asleep counts as observed and up unless an incident was
open. The 7-day figure is the stability score on `/mesh`. Example from this Mac on 2026-10-23:
`Link stability 83/100 · 24 h: 84.3% up over 24.0 h, 24 drops, typical outage 3 min (p95 63 min)`.

## Low signal, radio bearer, clock and wired link

- **Low-signal mode** turns on after 3 bad probes and off after 10 good ones (and 15 minutes). `argo status` shows ` low-signal (64 KiB chunks)`. The relay then sends smaller chunks, retries with exponential back-off and jitter, sends receipts and alerts before files, reports less often, and texts by SMS first while data probes fail. Design and honest limits: `docs/ARGO_DTN.md`, "Low signal and IoT bearers".
- **Meshtastic radio bearer** is off unless `ARGO_MESHTASTIC_URL=http://<node on this LAN>` is set in the environment that runs Argo. It carries only BPSec-protected receipts and small status, within 1% time on air, as 200-byte frames with parity. No hardware is bought or required.
- **Clock check** compares the system clock with four unrelated HTTPS `Date` headers and the hub every 30 minutes; "time source disagreement" shows in `argo status`. Argo never changes the clock.
- **Wired phone link:** with the iPhone on USB and traffic on Wi-Fi, `argo status` suggests the Service Order change (System Settings > Network). Argo never changes network settings; `via:` shows the link in use.
- **Signal map:** set `"place": "Hostel roof"` (letters, digits, space, - and _; at most 24) in `~/.config/argo/config.json` to label this device's network on `/mesh`. Never a location, never an SSID.

## Device security posture and updates

**`argo posture`** checks this device against `docs/DEVICE_SECURITY_BASELINE.md` (a DRAFT until Josh approves it).
It only reads settings: no admin rights, no changes, no Tailscale command that changes anything. A check that cannot
be read is `unknown`, never `ok`. The output has no serial numbers, addresses, host or user names. The tick re-runs
it about hourly and the mesh report carries one status per item (nothing else), which `/mesh` shows as a
"Security:" line under the device name. Linux checks are untested on a real Linux host so far.

```
$ argo posture
ok       Disk encryption             FileVault is on
fail     Firewall                    The macOS firewall is off
         fix: Turn it on in System Settings > Network > Firewall
```

**`argo update`** is described in `docs/ARGO_UPDATE.md` (design and threat model). In short: a release manifest
(JSON) with a detached Ed25519 signature is verified against the release public key compiled into Argo before
anything in it is trusted; expired manifests, versions that are not newer, other platforms, and downloads whose size
or SHA-256 differ are refused; fetching is https (or plain http on this machine or the tailnet only), with no
redirects and no proxies. `apply` downloads next to the binary, runs the new build once, keeps the old one as
`argo.prev`, replaces the binary with one rename and puts the old one back if the new one fails.

- **No release key is pinned yet**, so today `argo update` prints that and fetches nothing, and `apply` refuses.
- **Nothing applies by itself.** The tick only checks, at most daily, once a key is pinned.
- **macOS:** `apply` also needs `--reset-mac-permissions`, because replacing the binary resets Argo's Messages and
  Full Disk Access grants until Argo has a stable signing identity. Run `argo phone test` afterwards.

## Third parties

Every outside service the setup depends on (claude.ai connectors, GitHub apps, Cloudflare, Stripe, Tailscale,
CLIs that send code to their vendor) is a node, the way mesh peers are. Argo makes each one visible and revocable
in one place. It is not a credential store: sign-ins stay in your browser, passkeys and Keychain, and a node only
says **where** its credential lives.

The registry is your file, `~/.config/argo/thirdparty.json` (0600). It names your accounts, so it stays on this
Mac and never goes in this repo. One node:

```json
{"nodes": [{
  "id": "issue-tracker",
  "name": "Issue tracker (claude.ai connector)",
  "kind": "connector",
  "sees": ["internal"],
  "scopes": ["issues read/write", "comments"],
  "credential": "claude.ai, server side (OAuth); nothing on this Mac",
  "revoke": "claude.ai → Settings → Connectors → Issue tracker → Disconnect",
  "last_used": "2026-11-03",
  "match": ["mcp__<connector-id>__"],
  "notes": "scopes read from the tool list (UNVERIFIED against the vendor's grant)"
}]}
```

- `sees` uses the gauss-guard classes: `none`, `public`, `mesh`, `internal`, `local`. A node that can see `local`
  data is always flagged: local-class files must never leave this Mac.
- `check` refuses a node that looks like it holds a credential (token prefixes such as `ghp_`, `sk_live_`,
  `xoxb-`, private keys, JWTs, `user:pass@` URLs, long mixed-case strings) and never prints the value back.
- The first `check` (or tick) records the registry as the accepted baseline. After that, a new node, a changed
  `sees`/scope list, a moved credential or revoke place, a removed node, or a service seen in use with no node
  is flagged until you run `argo thirdparty accept`. A node unused for 90 days gets a revoke reminder (advice
  only; it does not change the exit code).
- Every tick compares the two files (no network). A new set of changes sends one text with the **count only**:
  SMS is not end-to-end encrypted and the list is internal. Review at the Mac with `argo thirdparty check`.
- Argo's own record (baseline, last use, unregistered sightings) is `~/.config/argo/thirdparty.state.json`.

**Last use and new connectors (optional).** A Claude Code hook credits each MCP tool call to its node by the
node's `match` prefixes (longest wins), at most one write per node per day, and records an unknown
`mcp__<server>` as unregistered, which `check` then flags. In `~/.claude/settings.json`:
`"hooks": {"PostToolUse": [{"matcher": "mcp__.*", "hooks": [{"type": "command", "command": "argo thirdparty seen"}]}]}`.
The hook only reads the tool name; it never fails or blocks the call.

## DNS guard

Argo keeps the DNS of the zones you own in line with a desired state (site, mail authentication, CAA, DNSSEC,
redirects). This is the read-only half. Argo holds a desired-state file for each zone and tells you when the
public DNS drifts from it; the write half is designed but gated (below).

**What it checks.** `argo dns check` reads `~/.config/argo/dns.json` (start from
[`examples/dns.json`](examples/dns.json), which covers lightbound.space and lightbound.uk) and resolves every
record twice, against Cloudflare's 1.1.1.1 and the system resolver (RFC 1035 wire queries with EDNS(0)/DO for
1.1.1.1, so CAA and DS work; `net.Resolver` for the system, which has no CAA or DS lookup and says so). One line
per record: `ok`, `missing`, `differs` (expected vs found), or `unverified` (a resolver error, an address outside
Cloudflare's published edge ranges, a TLS or connection error on an HTTP probe), then a summary line. Exit 0 when
nothing is missing or differs, 2 on drift, 1 on a bad file. `--json` for machines, `--zone` for one zone.

| In the file | Means ok when |
|---|---|
| `"proxied": true` on A/AAAA | every answer is in Cloudflare's published edge list (read 2026-11-05; the addresses are not pinned). A tailnet address (100.64/10) in a public answer is `differs`. `"proxied": false` is refused: give a DNS-only address as `value` |
| `"value"` / `"values"` | the record set equals these (MX, CAA, a fixed A). For TXT, the one record with the same prefix (`v=spf1`, `v=DMARC1`, `google-site-verification`) equals it; two SPF records is `differs` |
| `"stages": [...]` | any stage matches; the last is the target. `plan` prints the next stage under "Later" |
| `"match": "tags"`, `"require": ["rua"]` | `k=v;` lists compared tag by tag (DMARC, DKIM, TLS-RPT); required tags must be present with any value, so the existing DMARC `rua` is kept without copying its address into the file |
| `"present": true` (+ `"prefix"`) | any value will do: a DKIM key you generate at the mail provider, MTA-STS whose `id` changes on every edit. With `prefix`, only TXT records starting with it count |
| `"dnssec": true` | a DS exists at the parent (1.1.1.1 answers it). Argo does not validate the chain; that is UNVERIFIED by design |
| `"http": [...]` | the URL answers the status and `Location` prefix without following redirects, certificate verification on |

**The plan.** `argo dns plan` prints, for every missing or differing record, the Cloudflare API v4 request that
would fix it (method, path, JSON body; `{zone_id:…}` and `{record_id:…}` are placeholders), plus a manual line
for a redirect rule and a `PATCH …/dnssec` for DNSSEC. It holds no token and sends nothing. A TXT entry only ever
acts on the records with its own prefix: other TXT records at the same name (site verification, another
protocol) never appear in a DELETE or PATCH line, and with two SPF records the one that already matches is kept.

**The gate.** `argo dns apply` exists only as a stub: it answers `apply needs ARGO_CF_TOKEN_<ZONE> from the
Keychain and an explicit --yes; not enabled` and exits 1. The write half, when it comes, will read one scoped
token per zone from the Keychain (never from the environment, a file in the repo or a URL), resolve the record
ids, show the plan, and change nothing without `--yes`. Until then every change is made at the Cloudflare
dashboard by the zone owner.

**Drift alerts.** `argo dns check --alert` texts when a zone gains a drifting record it did not have on the
previous run: never on the first run (nothing to compare with), never again while the same records drift,
at most once per 24 h per zone (key `dns-<zone>`), nothing while `argo off` or `argo egress off` holds sends.
A run that verifies nothing (offline, port 53 blocked) leaves the state alone, and a record unverified on one
run keeps its earlier drift state, so a drop-out never makes the same drift text twice.
The text carries the count and the zone only, never record values. It is not wired into the one-minute tick:
a check is about 30 queries per zone and the tick's budget is spent on the link, so the awake guard or
tpm-watch calls `argo dns check --alert` twice a day. State: `~/.local/state/argo/dns-state.json`.

**A staged mail-authentication plan.** Put the target in `dns.json` as `stages` and move one step at a time;
check your own zone's current state with `argo dns check`, not from this page.

| Step | Record | Staged target | Move on when |
|---|---|---|---|
| SPF (RFC 7208) | `TXT @` | one `v=spf1` record listing your senders, `~all`, then `-all` | DMARC reports show every sender passing for 2-4 weeks |
| DKIM (RFC 6376) | `TXT <selector>._domainkey` | the key your mail provider generates (2048-bit) | the key resolves; then turn on signing at the provider |
| DMARC (RFC 7489) | `TXT _dmarc` | `p=none` with a `rua`, then `p=quarantine; pct=25`, then `p=reject` | each stage after a clean month of reports; keep `rua` throughout (`"require": ["rua"]`) |
| MTA-STS (RFC 8461) | `TXT _mta-sts` + policy file | `v=STSv1; id=…` and the policy at `https://mta-sts.<zone>/.well-known/mta-sts.txt` (testing, then enforce) | the policy host serves the file (Argo does not check the file yet, UNVERIFIED) |
| TLS-RPT (RFC 8460) | `TXT _smtp._tls` | `v=TLSRPTv1; rua=mailto:…` | the reporting mailbox exists |
| No-mail domain (RFC 7505) | `TXT @`, `_dmarc`, `MX` | `v=spf1 -all`, `v=DMARC1; p=reject; adkim=s; aspf=s`, null MX `0 .` | any time, for a zone that sends and receives no mail |
| CAA (RFC 8659) | `CAA @` | `issue`/`issuewild` for each CA you use, plus `iodef` | any time; include every CA your certificate provider may renew with |
| DNSSEC | DS at the parent | on for every zone | enable signing at the DNS host, then publish the DS at the registrar |

## Texting as a Gauss identity (`argo text`, GAU-306)

When Messages on this Mac is signed into a separate "Gauss" Apple ID, texts from it reach people as
"Gauss", and their replies land in this Mac's Messages database.

- `argo text inbox -from +60XXXXXXXXX[,team@example.com] [-since N]` prints new incoming **iMessages** from
  those handles as JSON lines (`id`, `from`, `at`, `text`), oldest first. It ends with a `{"next": N}` line:
  pass that `N` as `-since` next time.
  - Read-only. It needs Full Disk Access for `~/.local/bin/argo`.
  - SMS is never read: an SMS sender can be spoofed, while an iMessage is bound to an Apple ID.
- `argo text send -to <handle> <message>` sends one iMessage, never SMS.
  - Recipients: your alert handle (`argo phone`), or a handle listed in `~/.config/argo/text-allow`. That file
    holds one handle per line, `#` comments allowed, and must be mode 600 or nothing is sent.
  - The text is masked and recorded in `argo egress`. `argo egress off` holds it.
- `argo text pump -spool <dir>` is for a LaunchAgent whose program is `argo` itself. Each run does two things:
  - It writes new iMessages from your alert handle and the allow file to `<dir>/in/<rowid>.json`. The first
    run only records where it starts, so older messages are never acted on.
  - It sends each `<dir>/out/*.json` (`{"to","text"}`) to an allowed handle. A refused or broken file moves
    to `out/failed`.
- Why the split: macOS gives Full Disk Access and Messages automation to `argo`, and to any process `argo`
  starts. So the handler only touches the spool, and Claude never runs with those grants.
- Argo only reads and sends. Who may make Claude do what is decided by the caller (`gauss-text`, a local
  tool), and the people on the team list are never in this repo.

## Linux and containers

Argo also builds for Linux hosts (ground stations, GalacticOS, other edge Linux) as a 9.5 MB container: no shell, non-root, read-only.

```
podman build -t argo:dev -f Containerfile .        # runs go vet and the Linux tests first
podman run -d --name argo --network host --read-only --cap-drop ALL \
  --security-opt no-new-privileges -v argo-state:/home/nonroot/.local/state/argo \
  -v ./config.json:/home/nonroot/.config/argo/config.json:ro argo:dev
podman run --rm --network host argo:dev doctor     # one-off diagnosis
```

`argo loop` (the image's default) checks every `ARGO_INTERVAL` (default 60s; the full probe still runs at most every ~5 min on a stable network). On Linux, route and gateway come from `/proc`, proxies from the environment, alerts are log lines on stdout (no Messages app, so phone texts are off), and Claude Code stale-daemon checks are skipped. `--network host` is what lets it see the host's real network.

**Linux laptops on battery.** The guard's battery rules are the same code on Linux as on macOS: the 10% floor, the eclipse budget for heavy jobs on battery, and the brownout pause. They read `/sys/class/power_supply`. Two readings are Linux-only:

- *Plugged in but discharging.* When a charger is online and the kernel reports the battery as `Discharging` (with a non-zero `power_now`, or `current_now` x `voltage_now`), the guard raises `charger-weak` at once, without waiting for the history to show a drain: watch (light work), risk at 35% (no new jobs, where running ones are paused), block at the 10% floor. `argo status` and `argo guard` say "plugged in but the battery is still draining (12.3 W): use a stronger charger". A zero rate is not a drain (some firmware says `Discharging` when idle at full).
- *Charge limit.* Where the battery has `charge_control_end_threshold`, `argo guard` prints it ("charges to 80% (charge limit)") and a battery resting at its limit shows "held at its 80% charge limit" instead of looking like a weak charger. Where the file is absent it says the laptop offers none; Argo never sets it.

Both stay on the device (they are not in the Gauss report). They are tested against hand-written fixture directories (`testdata/power_supply/`), not a real laptop: UNVERIFIED on real hardware. Known limit: with two system batteries (some ThinkPads) Argo reads one of them, not the sum. A systemd unit for `argo loop` on a laptop is in `scripts/ops/talos/`.

## Tests

```bash
tools/argo/check.sh                             # what the gate runs: gofmt, vet (macOS+Linux), 3 builds, -race, coverage floor
ARGO_FUZZ=30s tools/argo/check.sh               # plus 30 s of fuzzing per target
ARGO_E2E=1 tools/argo/check.sh                  # plus two real Argos against the real Gauss mesh routers
go test -tags integration -v ./...              # runs the real probes on this machine (read-only)
```

What is covered, what isn't, and what runs automatically: [TESTING.md](TESTING.md).

## Migrating from netguard, netstatus and fixnet

| Old | New |
|---|---|
| `~/gauss-agent/bin/netstatus` (status line) | `argo status` |
| `~/gauss-agent/bin/fixnet` | `argo doctor` (read-only) or `argo fix` |
| `install-claude-netguard.sh` / `claude-netcheck` | `argo preflight` plus the LaunchAgent. netguard was never installed as a LaunchAgent on judith, so there is nothing to unload. |
| `.zshrc` `claude()` wrapper that strips every proxy | `argo run -- claude`, which strips only dead ones |
| `~/Library/Logs/claude-netguard.log` | `~/.local/state/argo/incidents.jsonl` and `argo report` |

Keep `netstatus` and `fixnet` until Argo has run cleanly for a week, then delete them. Suggested
`~/gauss-agent/index.tsv` rows:

```
AR	argo	~/.local/bin/argo	Network-integrity agent (replaces netstatus/fixnet/netguard)
AS	argo-state	~/.local/state/argo	Argo state.json + incidents.jsonl
AC	argo-config	~/.config/argo	Argo config (exit-node allowlist, Gauss URL, device token)
AL	argo-agent	~/Library/LaunchAgents/uk.lightbound.argo.plist	Argo LaunchAgent
```

## Phones: report to the mesh (iOS Shortcut, Android)

Phones can't run Argo, but they can post the same report so the Mesh page shows them with platform and
battery. Phones are always "status only": Gauss never places mesh work on them.

**Once per phone:** on Gauss → **Mesh**, an admin enrolls a device (e.g. `iphone-13`) and copies the
one-time token. Tailscale must be on (the report URL is tailnet-only).

**Report body** (`POST http://<gauss-tailnet-host>/api/mesh/report`, header `Authorization: Bearer <token>`,
`Content-Type: application/json`):

```json
{"class": "OK", "platform": "ios", "loc": "MY", "battery": {"level": 83, "charging": false, "lowPower": false},
 "reason": "phone shortcut", "checkedAt": "2026-10-21T09:00:00+08:00"}
```

`class` is `OK`, or `REGION` when `loc` isn't MY/SG. `level` may be a percent (83) or a fraction (0.83).
Unknown fields are dropped; reports more often than every 10 s get HTTP 429.

**iOS Shortcut** (*Mesh report*):
1. **Get Contents of URL** `https://www.cloudflare.com/cdn-cgi/trace` → **Match Text** `loc=([A-Z]{2})` →
   **Get Group at Index** 1 (as in *Exit check* below).
2. **If** *Group* is `MY` or `SG` → **Text** `OK`, otherwise **Text** `REGION`; set variable *Class*.
3. **Get Battery Level**; **Get Device Details** → *Is Charging* and *Low Power Mode* (where available).
4. **Format Date** *Current Date* as ISO 8601.
5. **Get Contents of URL** `http://<gauss-tailnet-host>/api/mesh/report`, Method **POST**, Headers
   `Authorization` = `Bearer <token>`, Request Body **JSON**: `class` = *Class*, `platform` = `ios`,
   `loc` = *Group*, `battery` (Dictionary: `level` = *Battery Level*, `charging` = *Is Charging*,
   `lowPower` = *Low Power Mode*), `reason` = `phone shortcut`, `checkedAt` = *Formatted Date*.
6. Automation → **Time of Day** (e.g. every 2 h: one automation per time), and **When joining any Wi-Fi**
   and **When Personal Hotspot turns on** → **Run** *Mesh report* → *Run Immediately*.

**Android:** the open-source **HTTP Shortcuts** app (or Tasker's *HTTP Request*) can send the same body;
use variables for battery level and charging, and schedule it every 2 h and on network change.

**Security:** the token can only post this phone's status (it reads nothing). The Shortcut keeps it in
your Shortcuts library (iCloud-synced if Shortcuts sync is on). If the phone is lost, revoke the device
on **Mesh**: its token stops working immediately.

## iPhone Shortcut: "Am I in MY/SG?"

Use this on the phone whose hotspot the Mac uses. It catches a Hong Kong eSIM before Claude does.

1. Shortcuts → **New Shortcut**, named *Exit check*.
2. **Get Contents of URL**: `https://www.cloudflare.com/cdn-cgi/trace`
3. **Match Text** with pattern `loc=([A-Z]{2})`, then **Get Group at Index** 1.
4. **If** *Group* **is not** `MY`, then **If** it **is not** `SG`, then **Show Notification**:
   "Exit is {Group}. Claude will fail. Switch to the Malaysian SIM or turn on the MY/SG exit node in
   Tailscale."
5. Otherwise, **Show Notification**: "Exit {Group} OK".
6. Automation → **When** *Personal Hotspot* turns on, or **When joining any Wi-Fi** → **Run** *Exit check*
   → *Run Immediately*.

If your Tailscale iOS version provides Shortcuts actions for exit nodes, you can add one to step 4 to switch
to the allow-listed node automatically.
