// Argo keeps Claude Code connected on hostile networks: it probes, classifies
// the failure, applies the least invasive fix, verifies, and remembers what
// worked per network. It runs as a user LaunchAgent and never as root.
package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const version = "0.1.0"

// commit is the source commit, stamped by install.sh (-X main.commit=<sha>) so `argo version`
// says which code runs and a deploy can tell whether the installed Argo is behind.
var commit = "dev"

const label = "uk.lightbound.argo"

//go:embed launchd/uk.lightbound.argo.plist
var plistTemplate string

// Config lives in ~/.config/argo/config.json; the Gauss token in a 0600 file next to it.
type Config struct {
	GaussURL  string            `json:"gauss_url,omitempty"`  // must be a tailnet address
	Device    string            `json:"device,omitempty"`     // display name in Gauss
	ExitNodes map[string]string `json:"exit_nodes,omitempty"` // tailscale hostname → country (MY/SG only)
	PhoneTo   string            `json:"phone_to,omitempty"`   // your own iMessage handle for phone alerts
	// "sms" sends SMS first: iMessages to your own number arrive silently, with no banner.
	PhoneService string `json:"phone_service,omitempty"`
	// A second handle (best an Apple ID email) that gets an alert by iMessage when the first
	// one fails, e.g. while the SIM is expired. Set with `argo phone fallback <email>`.
	PhoneFallback string   `json:"phone_fallback,omitempty"`
	Watch         []Peer   `json:"watch,omitempty"`           // LaunchAgents Argo keeps alive; default: awake guard + mesh-heal
	Devices       []string `json:"devices,omitempty"`         // tailnet hostnames to watch; default: this user's phones
	GuardSlotGB   float64  `json:"guard_slot_gb,omitempty"`   // RAM one mesh agent slot reserves (default 2)
	GuardWorkerGB float64  `json:"guard_worker_gb,omitempty"` // RAM one job worker (test file, browser) holds (default 0.5)
	InboxDir      string   `json:"inbox_dir,omitempty"`       // where received files land; default ~/Downloads/Argo
	// WiFiShield "warp": Argo may run warp-cli itself on open or weak Wi-Fi (shield.go). Default "": advice only.
	WiFiShield string `json:"wifi_shield,omitempty"`
	QuietHours string `json:"quiet_hours,omitempty"` // no non-urgent texts in these hours; default 23:00-07:00, "off" for none
	Place      string `json:"place,omitempty"`       // short label for the shared signal map (letters, digits, space, - and _); never a location
}

func (c Config) peers() []Peer {
	if c.Watch == nil {
		return defaultPeers()
	}
	return c.Watch
}

// saveConfig writes config.json atomically (temp file + rename), so a crash or a full disk
// mid-write never leaves a half file, and keeps the previous good copy as config.json.good.
func saveConfig(c Config) error {
	if err := os.MkdirAll(configDir(), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	p := filepath.Join(configDir(), "config.json")
	if old, err := os.ReadFile(p); err == nil && json.Valid(old) {
		_ = os.WriteFile(p+".good", old, 0o600)
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, p)
}

// loopInterval parses ARGO_INTERVAL ("60s", "2m"); default 60s, never under 15s.
func loopInterval(v string) time.Duration {
	d, err := time.ParseDuration(strings.TrimSpace(v))
	if err != nil || d <= 0 {
		return time.Minute
	}
	if d < 15*time.Second {
		return 15 * time.Second
	}
	return d
}

func configDir() string { return filepath.Join(home(), ".config/argo") }

// loadConfig never fails: a config.json that doesn't parse (a hand edit with a typo, a torn
// write) falls back to the last good copy, with a warning, rather than silently to defaults,
// which would drop the phone handle, the Gauss URL and the watch list.
func loadConfig() Config {
	c, err := readConfig(filepath.Join(configDir(), "config.json"))
	if err == nil {
		return c
	}
	if !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintln(os.Stderr, "argo: config.json unreadable ("+err.Error()+"); using the last good copy")
	}
	if good, gerr := readConfig(filepath.Join(configDir(), "config.json.good")); gerr == nil {
		return good
	}
	return Config{}
}

func readConfig(p string) (Config, error) {
	var c Config
	b, err := os.ReadFile(p)
	if err != nil {
		return c, err
	}
	return c, json.Unmarshal(b, &c)
}

func main() {
	cmd := "status"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	cfg, store := loadConfig(), DefaultStore()
	phone := newPhoneFor(cfg)
	preempt := make(chan os.Signal, 1)
	signal.Notify(preempt, syscall.SIGUSR1) // a newer tick saw the network change under this run (tick.go)
	loop := Loop{Prober: SystemProber{ExitNodes: cfg.ExitNodes, SignalCache: store.path("signal.json")}, Store: store, Fx: realEffects{phone: phone}, AppWatch: true, Preempt: preempt, Link: systemLink, Nearby: systemNearby}
	loop.Tailnet = tailnetKicker(cfg)          // read-only `tailscale ping`/`netcheck` after a switch (tailnet.go)
	loop.ShieldWARP = cfg.WiFiShield == "warp" // opt-in since 2026-11-05 (shield.go)
	if phone != nil {
		phone.PreferSMS = func() bool { return store.Load().Low.PreferSMS() }
	}
	flush := func() {
		if phone != nil {
			phone.Flush() // deliver alerts queued while offline
		}
	}
	if cfg.GaussURL != "" {
		loop.Pushers = append(loop.Pushers, func(st State) { pushToGauss(cfg, st) })
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	// One scheduled check: the peer watchdog every time (cheap file stats), the
	// network probe only when skipTick says it is due.
	tick := func(ctx context.Context) error {
		if store.Disabled() {
			return nil
		}
		// Each phase has its own deadline. With one shared 90 s budget, slow texts
		// (up to 2x30 s), the guard and the relay used it up, `route` then returned
		// nothing and a working link was logged as OFFLINE "no default route".
		phase := func(d time.Duration, f func(context.Context)) {
			c, cancel := context.WithTimeout(ctx, d)
			defer cancel()
			f(c)
		}
		// One lock for the whole tick. Another run (a tick that outlived the minute, `argo fix`,
		// the phone) means: leave quietly, and if the gateway moved tell it to re-probe (tick.go).
		unlock, err := store.Lock()
		if err != nil {
			phase(5*time.Second, func(c context.Context) {
				gw, _ := localGateway(c)
				tickBusy(store, gw, time.Now(), syscall.Kill)
			})
			return nil
		}
		defer unlock()
		watchPeers(cfg.peers(), store, realWatchFx(phone, store), time.Now())
		thirdpartyTick(tpFilesIn(configDir()), phone, time.Now()) // texts once per new third-party change; two small file reads
		phase(20*time.Second, func(c context.Context) { guardTick(c, store, cfg, phone, time.Now()) })
		if runtime.GOOS == "darwin" { // macOS's power log, once a day, for the outlet forecast (energy.go); the tick holds the lock
			phase(20*time.Second, func(c context.Context) { _ = energyImport(c, store, pmsetLog, time.Now(), false, heldLock) })
		}
		phase(30*time.Second, func(c context.Context) { relayTick(c, cfg, store, phone) }) // store-and-forward (relay.go); takes its own lock
		phase(15*time.Second, func(c context.Context) { clockTick(c, cfg, store, time.Now()) })
		// Read-only posture checks hourly and the update check daily (posture.go, update.go).
		phase(25*time.Second, func(c context.Context) { securityTick(c, cfg, store, time.Now()) })
		var skip bool
		phase(10*time.Second, func(c context.Context) {
			gw, mac := localGateway(c)
			now := time.Now()
			skip = skipTickUplink(store.Load(), gw, mac, now, onBattery(store.loadGuard()), store.loadPowerSave().On, readUplinkDownSince(now))
			skip = skipUnlessDead(c, skip, tcpDial) // GAU-350
		})
		if skip {
			return nil
		}
		flush()
		phase(60*time.Second, func(c context.Context) { loop.Tick(c) })
		watchDevices(ctx, cfg.Devices, store, phone, time.Now())
		maybeSendWeekly(store, phone, time.Now())
		return nil
	}

	var err error
	switch cmd {
	case "status":
		st := store.Load()
		fmt.Println(statusLine(st, time.Now()) + guardStatus(store.loadGuard(), time.Now()) + powerSaveStatus(store.loadPowerSave()) + gaussStatus(store, time.Now()) + phoneStatus(store.Dir, time.Now()) + switchLine(st, time.Now()))
	case "doctor":
		err = doctor(ctx, loop.Prober)
		if err == nil {
			doctorPowerSave(ctx, store, os.Stdout)
			bi, ok := readBuildInfo()
			fmt.Print(doctorBuild(bi, ok, store.loadEnergy()))
		}
	case "energy": // outlet forecast, measured drain, hotspot phone battery (energy.go)
		var open powerLogFn
		if runtime.GOOS == "darwin" {
			open = pmsetLog
		}
		err = energyCmd(ctx, os.Args[2:], store, sampleHost(ctx, false), unpluggedPath(), open, time.Now(), os.Stdout)
	case "power-save": // force or inspect power-save mode (powersave.go)
		sample := sampleHost(ctx, false)
		err = powerSaveCmd(ctx, os.Args[2:], store, realAppFx(), sample.Batt, runtime.GOOS, time.Now(), os.Stdout)
	case "fix":
		loop.Out = func(s string) { fmt.Println(s) }
		switch {
		case len(os.Args) > 2 && os.Args[2] == "--list": // what gauss-phone fix shows
			class, reason, plan := planNow(ctx, loop)
			fixList(os.Stdout, class, reason, plan)
		case len(os.Args) > 2: // argo fix <step>: one phone-runnable step, then a tick to verify it
			var stepErr error
			err = withLock(store, func() {
				_, _, plan := planNow(ctx, loop)
				if stepErr = fixStep(ctx, os.Stdout, plan, os.Args[2], realEffects{}.Run); stepErr == nil {
					loop.Tick(ctx)
				}
			})
			if err == nil {
				err = stepErr
			}
		default:
			err = withLock(store, func() { flush(); loop.Tick(ctx) })
		}
	case "tick": // LaunchAgent entry point
		err = tick(ctx)
	case "loop": // container entry point: a tick every ARGO_INTERVAL (default 60s) until stopped
		every := loopInterval(os.Getenv("ARGO_INTERVAL"))
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
		loop.Out = func(s string) { fmt.Println(time.Now().UTC().Format(time.RFC3339), s) }
		fmt.Printf("argo %s: checking every %s\n", version, every)
		for {
			c, done := context.WithTimeout(context.Background(), 90*time.Second)
			if e := tick(c); e != nil {
				fmt.Fprintln(os.Stderr, "argo:", e)
			}
			done()
			select {
			case <-stop:
				return
			case <-time.After(every):
			}
		}
	case "reach": // GAU-247: is this one host reachable from this network, and what helps if not
		code, rerr := reachCmd(ctx, store, os.Args[2:])
		if rerr != nil {
			fmt.Fprintln(os.Stderr, "argo:", rerr)
		}
		os.Exit(code)
	case "private-dns": // GAU-248: is DNS private here, the nearest encrypted resolver, a profile to install
		err = privateDNSCmd(ctx, store, os.Args[2:], os.Stdout)
	case "networks": // GAU-234: Wi-Fi networks in range and what Argo would join (names stay on this Mac)
		err = printNetworks(ctx, os.Stdout)
	case "summary": // what Argo caught, fixed and learned in the last 7 days
		now := time.Now()
		st := store.Load()
		text := weeklySummary(store.Incidents(), st.Networks, now.Add(-summaryEvery), now)
		fmt.Println(text)
		if len(os.Args) > 2 && os.Args[2] == "--send" {
			if phone == nil {
				err = errors.New("phone alerts are not set up; run `argo phone <number>`")
			} else {
				phone.Send("Argo weekly", text, now)
			}
		}
	case "preflight":
		os.Exit(preflight())
	case "run":
		err = runStripped(os.Args[2:])
	case "report":
		if len(os.Args) > 2 && os.Args[2] == "--outages" { // one line per outage: classes, how long, what was credited
			for _, l := range linkOutageLines(linkOutages(store.Incidents())) {
				fmt.Println(l)
			}
			break
		}
		report(store.Incidents())
	case "off":
		err = os.WriteFile(store.path("disabled"), nil, 0o600)
		fmt.Println("argo paused (LaunchAgent ticks are skipped). `argo on` to resume.")
	case "on":
		err = os.Remove(store.path("disabled"))
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		fmt.Println("argo active.")
	case "watch": // run the peer watchdog once and say what it did
		err = withLock(store, func() {
			for _, l := range watchPeers(cfg.peers(), store, realWatchFx(phone, store), time.Now()) {
				fmt.Println(l)
			}
			fmt.Println("watch: done")
		})
	case "devices": // which watched tailnet devices (default: your phones) are offline
		lines := watchDevices(ctx, cfg.Devices, store, nil, time.Now())
		for _, l := range lines {
			fmt.Println(l)
		}
		if len(lines) == 0 {
			fmt.Println("devices: all watched devices are on the tailnet (or this Mac is off it)")
		}
	case "thirdparty": // outside services as nodes: what each sees, scopes, credential place, revoke place
		var code int
		if code, err = thirdpartyCmd(os.Args[2:], configDir(), os.Stdin, os.Stdout, time.Now()); err == nil && code != 0 {
			os.Exit(code)
		}
	case "guard": // resource guard: deep analysis, admission, guarded runs (GAU-195)
		var code int
		if code, err = guardCmd(os.Args[2:], store, cfg, os.Stdout); err == nil && code != 0 {
			os.Exit(code)
		}
	case "heal": // self-healing: open blockers, the remedy chosen for each, how long each kind lasted (heal.go)
		days := 7
		g := store.loadGuard()
		stats := healStats(store.healEpisodes(), time.Now().Add(-time.Duration(days)*24*time.Hour))
		if len(os.Args) > 2 && os.Args[2] == "--json" {
			b, _ := json.MarshalIndent(map[string]any{"open": g.Open, "stats": stats}, "", "  ")
			fmt.Println(string(b))
		} else {
			fmt.Print(healText(g.Open, stats, days, time.Now()))
		}
	case "scale": // measured demand this host could not serve, to size outside compute (scale.go)
		p := scalePlan(store.jobRuns(), store.guardHistory(), 7, time.Now())
		if len(os.Args) > 2 && os.Args[2] == "--json" {
			b, _ := json.MarshalIndent(p, "", "  ")
			fmt.Println(string(b))
		} else {
			fmt.Print(scaleText(p))
		}
	case "attention": // what texts now, what waits for the digest
		err = attentionCmd(os.Args[2:], cfg, store)
	case "notify": // for mesh-heal, the awake guard and Claude Code hooks
		err = notifyCmd(os.Args[2:], phone, store, time.Now())
	case "phone":
		err = phoneSetup(os.Args[2:], cfg)
	case "egress": // what Argo sent off this Mac and where; `off|on` holds or releases third-party sends
		err = egressCmd(os.Args[2:], store, phone, os.Stdout, time.Now())
	case "dns": // DNS guard (dns.go): desired state vs public DNS; `plan` lists the API requests; `apply` is gated
		var code int
		if code, err = dnsCmd(os.Args[2:], store, phone, realDNSEnv(), os.Stdout, time.Now()); err == nil && code != 0 {
			os.Exit(code)
		}
	case "enroll":
		if err = enroll(os.Args[2:]); err == nil {
			err = verifyEnroll(ctx, loadConfig(), store, loop.Prober)
		}
	case "install":
		err = install()
	case "uninstall":
		err = uninstall(store)
	case "send", "outbox", "inbox", "sync", "keys", "mule", "link":
		err = relayMain(cmd, os.Args[2:], cfg, store, phone, os.Stdout)
	case "posture": // read-only device security checks against docs/DEVICE_SECURITY_BASELINE.md
		err = postureCmd(ctx, os.Args[2:], store, os.Stdout)
	case "update": // signed releases: check (default) or apply; never automatic (update.go)
		err = updateCmd(ctx, os.Args[2:], cfg, newUpdater(store), os.Stdout)
	case "swarm": // GAU-308 R&D testbed: in-memory sim, decision-log verify (swarm.go)
		var code int
		if code, err = swarmCmd(os.Args[2:], os.Stdout); err == nil && code != 0 {
			os.Exit(code)
		}
	case "version":
		fmt.Println("argo", version, commit)
	default:
		fmt.Fprintln(os.Stderr, "usage: argo [status|doctor|fix|report|on|off|preflight|run -- cmd|phone <handle>|test|off|imessage|sms|notify TITLE MSG|attention [replay]|egress [off|on]|dns check|plan [--zone Z] [--json] [--alert]|thirdparty [list|check|accept|seen]|guard [admit|run]|heal [--json]|scale [--json]|watch|summary [--send]|enroll URL DEVICE|install|uninstall|swarm sim|verify|version]\n       argo [send [-ttl D] DEVICE FILE|outbox|inbox|sync|keys [list|publish|trust DEVICE]|mule export|import DIR|link]")
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "argo:", Mask(err.Error()))
		os.Exit(1)
	}
}

// The LaunchAgent fires every minute. A full probe uses network data, so it
// only runs when it can matter: on the iPhone hotspot (the phone can switch
// SIM/data line without the Mac noticing), while something is broken, after
// the gateway changes, or when the last check is ~5 minutes old.
const fullCheckEvery = 290 * time.Second

func isIPhoneHotspot(gw string) bool { return gw == "172.20.10.1" } // Personal Hotspot always uses 172.20.10.0/28

// hotspotBatteryEvery: on the hotspot a full probe (about 30 processes and 4
// requests) ran every minute even on battery. While the link is healthy and
// the Mac is on battery, every 2.5 minutes is enough; a network change still
// triggers a run through the LaunchAgent's WatchPaths.
const hotspotBatteryEvery = 150 * time.Second

func skipTick(st State, gw, mac string, now time.Time, battery bool) bool {
	return skipTickSaving(st, gw, mac, now, battery, false)
}

// skipTickSaving is skipTick with the probe intervals stretched while power-save is on
// (powersave.go). A broken link or a new gateway still probes at once.
func skipTickSaving(st State, gw, mac string, now time.Time, battery, saving bool) bool {
	switch {
	case st.CheckedAt.IsZero(), st.Class.Blocking():
		return false
	case gw != st.Gateway || mac != st.GatewayMAC:
		return false
	case isIPhoneHotspot(gw):
		return (battery || saving) && now.Sub(st.CheckedAt) < stretch(hotspotBatteryEvery, saving)
	}
	return now.Sub(st.CheckedAt) < probeEvery(saving)
}

// hubStaleAfter is how old the last report may be before Gauss shows this device stale: the
// hub's MESH_STALE_MS (backend/mesh/store.ts), which the watchdog on state.json and the
// "Argo reporting to Gauss" check also use (TestHubStaleBoundMatchesGauss keeps them equal).
const hubStaleAfter = 15 * time.Minute

// reportSlack is how much later than the probe interval a report can land: one minute tick of
// alignment plus the tick's phases ahead of and around the report (guard 20 s, energy 20 s,
// relay 30 s, clock 15 s, posture 25 s, gateway 10 s, probe and push 60 s: 3 min).
const reportSlack = 4 * time.Minute

// maxProbeGap caps the power-save stretch (GAU-187). Reports only follow a full probe, and
// 290 s x 3 = 870 s put them 15-16 min apart on minute ticks, past hubStaleAfter.
const maxProbeGap = hubStaleAfter - reportSlack

// probeEvery is the full-probe interval on an unchanged, healthy network.
func probeEvery(saving bool) time.Duration {
	return min(stretch(fullCheckEvery, saving), max(maxProbeGap, fullCheckEvery))
}

// skipTickUplink is skipTickSaving unless mesh-heal saw the uplink go down after Argo's last
// probe (GAU-187): then probe now, once per episode. A probe that agrees sets a blocking class,
// which probes every tick by itself; one that disagrees is not repeated every minute.
func skipTickUplink(st State, gw, mac string, now time.Time, battery, saving bool, downSince time.Time) bool {
	if !downSince.IsZero() && st.CheckedAt.Before(downSince) {
		return false
	}
	return skipTickSaving(st, gw, mac, now, battery, saving)
}

// meshHealStaleAfter is mesh-heal's heartbeat bound (defaultPeers): an older state file says
// nothing about the uplink now.
const meshHealStaleAfter = 10 * time.Minute

// readUplinkDownSince reads mesh-heal's state file; zero on any doubt (today's behaviour).
func readUplinkDownSince(now time.Time) time.Time {
	p := filepath.Join(home(), ".local/share/mesh-heal/state")
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > 4096 {
		return time.Time{}
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return time.Time{}
	}
	return uplinkDownSince(b, fi.ModTime(), now)
}

// uplinkDownSince parses mesh-heal's KEY=VALUE state (never sourced) strictly: exactly one
// `uplink_down_since=<1-12 digits>` line, a positive time not in the future, from a file
// written within meshHealStaleAfter. Anything else is zero.
func uplinkDownSince(state []byte, mod, now time.Time) time.Time {
	if now.Sub(mod) > meshHealStaleAfter {
		return time.Time{}
	}
	var val string
	seen := 0
	for _, line := range strings.Split(string(state), "\n") {
		if v, ok := strings.CutPrefix(line, "uplink_down_since="); ok {
			val, seen = v, seen+1
		}
	}
	if seen != 1 || len(val) == 0 || len(val) > 12 || strings.Trim(val, "0123456789") != "" {
		return time.Time{}
	}
	n, err := strconv.ParseInt(val, 10, 64)
	if err != nil || n <= 0 {
		return time.Time{}
	}
	t := time.Unix(n, 0)
	if t.After(now.Add(time.Minute)) {
		return time.Time{}
	}
	return t.UTC()
}

// onBattery reads the guard's last sample (written every tick); unknown counts as AC.
func onBattery(g GuardState) bool {
	b := g.Batt
	return b != nil && b.Present && !b.OnAC
}

// localGateway is the cheap, local-only part of a probe (no network traffic).

func withLock(s Store, f func()) error {
	unlock, err := s.Lock()
	if err != nil {
		return err
	}
	defer unlock()
	f()
	return nil
}

// statusLine is cheap: it reads the last saved state and never probes, so it
// is safe to use as the Claude Code status line.
func statusLine(st State, now time.Time) string {
	if st.CheckedAt.IsZero() {
		return "argo: no data (run `argo fix`)"
	}
	icon := map[bool]string{true: "●", false: "▲"}[!st.Class.Blocking()]
	ts := "ts:off"
	if st.Tailscale.Running {
		ts = "ts:on"
		if st.Tailscale.ExitNode != "" {
			ts = "ts:" + st.Tailscale.ExitNode
		}
	}
	line := fmt.Sprintf("%s %s %s %s", icon, st.Class, orUnknown(st.Loc), ts) + st.Low.Label()
	if st.Via != "" {
		line += " via:" + st.Via
	}
	if st.Clock.Fault {
		line += "\n  " + st.Clock.String()
	}
	if st.Advice != "" {
		line += "\n  " + st.Advice
	}
	if age := now.Sub(st.CheckedAt); age > 10*time.Minute {
		line += fmt.Sprintf(" (stale %s)", age.Round(time.Minute))
	}
	return line
}

func doctor(ctx context.Context, p Prober) error {
	s := p.Probe(ctx)
	class, reason := Classify(s)
	b, _ := json.MarshalIndent(s, "", "  ")
	fmt.Println(Mask(string(b)))
	fmt.Printf("\nclass: %s — %s\n", class, reason)
	n := ScoreNet(s)
	fmt.Printf("network: %s\n", n.Line())
	for _, a := range n.Advice {
		fmt.Println("radio →", a)
	}
	if lv := systemLink(ctx, false); lv.Advice != "" {
		fmt.Println("link: " + lv.Advice)
	}
	if private, why := readDNSPath(ctx).Private(); private {
		fmt.Printf("dns: private (%s)\n", why)
	} else {
		fmt.Printf("dns: not private (%s); see argo private-dns\n", why)
	}
	for _, a := range Plan(class, s, "") {
		fmt.Println("→", a.Say)
		if a.Command != "" {
			fmt.Println("   ", a.Command)
		}
	}
	return nil
}

// preflight is the fast, local-only check run before each `claude` launch.
func preflight() int {
	code := 0
	for _, v := range proxyVars {
		if u := os.Getenv(v); u != "" && !dialAlive(u) {
			fmt.Fprintf(os.Stderr, "argo: %s=%s is dead; use `argo run -- claude`\n", v, maskURL(u))
			code = 1
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if procs := findStaleProcs(run(ctx, "ps", "-E", "-ww", "-x", "-o", "pid=,command="), dialAlive); len(procs) > 0 {
		fmt.Fprintf(os.Stderr, "argo: %d claude process(es) stuck on dead proxy %s; run `claude daemon stop --any`\n", len(procs), procs[0].Proxy)
		code = 1
	}
	return code
}

// runStripped execs a command with dead proxy variables removed. Live proxies
// and CA settings (NODE_EXTRA_CA_CERTS etc.) are left untouched.
func runStripped(args []string) error {
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	if len(args) == 0 {
		return errors.New("usage: argo run -- <command> [args]")
	}
	path, err := exec.LookPath(args[0])
	if err != nil {
		return err
	}
	var env []string
	for _, kv := range os.Environ() {
		k, v, _ := strings.Cut(kv, "=")
		if isProxyVar(k) && !dialAlive(v) {
			fmt.Fprintf(os.Stderr, "argo: dropping dead %s\n", k)
			continue
		}
		env = append(env, kv)
	}
	return syscall.Exec(path, args, env)
}

func isProxyVar(k string) bool {
	for _, v := range proxyVars {
		if k == v {
			return true
		}
	}
	return false
}

func report(in []Incident) {
	opens, fixed, selfResolved := map[Class]int{}, 0, 0
	var classes []string
	for _, i := range in {
		switch i.Event {
		case "open":
			if opens[i.Class] == 0 {
				classes = append(classes, string(i.Class))
			}
			opens[i.Class]++
		case "resolved":
			// "wait" means it came back on its own (e.g. network returned): not a fix.
			if i.Fix == "" || i.Fix == "wait" {
				selfResolved++
			} else {
				fixed++
			}
		}
	}
	total := 0
	sort.Strings(classes)
	fmt.Println("Incidents by class:")
	for _, c := range classes {
		fmt.Printf("  %-14s %d\n", c, opens[Class(c)])
		total += opens[Class(c)]
	}
	if total == 0 {
		fmt.Println("  (none)")
		return
	}
	if needed := total - selfResolved; needed > 0 {
		fmt.Printf("Fixed: %d/%d incidents that needed a fix (%.0f%%)\n", fixed, needed, 100*float64(fixed)/float64(needed))
	}
	fmt.Printf("Resolved on their own (e.g. network came back): %d\n", selfResolved)
	fmt.Println("Last 10 events:")
	for _, i := range in[max(0, len(in)-10):] {
		fmt.Printf("  %s  %-9s %-13s %s%s\n", i.Time.Local().Format("01-02 15:04"), i.Event, i.Class, i.Fix, i.Detail)
	}
}

// ---- Gauss reporting ----

// tailnetOnly refuses to send status anywhere but this Mac (a local Gauss)
// or a Tailscale address, so a mistyped or hostile URL cannot exfiltrate
// device state.
func tailnetOnly(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	h := u.Hostname()
	if strings.HasSuffix(h, ".ts.net") || h == "localhost" {
		return u, nil
	}
	if ip := net.ParseIP(h); ip != nil {
		if ip.IsLoopback() {
			return u, nil
		}
		_, cgnat, _ := net.ParseCIDR("100.64.0.0/10")
		_, ula, _ := net.ParseCIDR("fd7a:115c:a1e0::/48")
		if cgnat.Contains(ip) || ula.Contains(ip) {
			return u, nil
		}
	}
	return nil, fmt.Errorf("gauss_url %q is not this Mac or a tailnet address (100.64.0.0/10 or *.ts.net)", h)
}

func hostCapacityNow() HostCapacity {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return hostCapacity(ctx)
}

// enroll stores the Gauss URL and reads the device token from stdin so it
// never appears in shell history or `ps`.
func enroll(args []string) error {
	if len(args) != 2 {
		return errors.New("usage: argo enroll <gauss-tailnet-url> <device-name>  (token on stdin)")
	}
	if _, err := tailnetOnly(args[0]); err != nil {
		return err
	}
	fmt.Fprint(os.Stderr, "Paste the device token from Gauss → Mesh, then Enter: ")
	var tok string
	if _, err := fmt.Fscanln(os.Stdin, &tok); err != nil || tok == "" {
		return errors.New("no token read")
	}
	if err := os.MkdirAll(configDir(), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(configDir(), "token"), []byte(tok+"\n"), 0o600); err != nil {
		return err
	}
	cfg := loadConfig()
	cfg.GaussURL, cfg.Device = args[0], args[1]
	fmt.Println("enrolled; status will be reported to", args[0])
	if err := saveConfig(cfg); err != nil {
		return err
	}
	// Node keys for store-and-forward delivery; the public half is published
	// now (or on the next tick) so other devices can send to this one.
	return withRelayLock(DefaultStore(), time.Minute, func() {
		if r, _, err := relayFor(cfg, DefaultStore(), nil); err == nil {
			fmt.Println("this device's key fingerprint:", r.Keys.Public().Fingerprint())
			if r.Hub != nil {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				r.Sync(ctx)
			}
		}
	})
}

// ---- install / uninstall ----

func plistPath() string { return filepath.Join(home(), "Library/LaunchAgents", label+".plist") }

// install writes the LaunchAgent plist but does not load it: launchctl is a
// system change the user runs themselves.
func install() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe, _ = filepath.EvalSymlinks(exe)
	logDir := DefaultStore().Dir
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return err
	}
	p := strings.NewReplacer("{{ARGO}}", exe, "{{LOG}}", filepath.Join(logDir, "launchd.log")).Replace(plistTemplate)
	if err := os.WriteFile(plistPath(), []byte(p), 0o644); err != nil {
		return err
	}
	fmt.Printf("wrote %s\nLoad it with:\n  launchctl bootstrap gui/%d %s\n", plistPath(), os.Getuid(), plistPath())
	return nil
}

func uninstall(s Store) error {
	if exec.Command(toolPath("launchctl"), "print", fmt.Sprintf("gui/%d/%s", os.Getuid(), label)).Run() == nil {
		return fmt.Errorf("the LaunchAgent is still loaded; first run:\n  launchctl bootout gui/%d/%s", os.Getuid(), label)
	}
	for _, p := range []string{plistPath(), s.Dir, configDir()} {
		if err := os.RemoveAll(p); err != nil {
			return err
		}
		fmt.Println("removed", p)
	}
	fmt.Println("argo uninstalled. Delete the binary yourself if you no longer need it.")
	return nil
}
