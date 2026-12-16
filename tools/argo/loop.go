package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Action is one rung of the remediation ladder. Only Auto actions run by
// themselves; everything else is shown to the user as a command to run.
// Admin actions are never automatic.
type Action struct {
	ID      string `json:"id"`
	Say     string `json:"say"`
	Command string `json:"command,omitempty"`
	Auto    bool   `json:"auto,omitempty"`
	Admin   bool   `json:"admin,omitempty"`
	Arg     string `json:"-"` // a network name for wifi-join (GAU-234): its own argv item, never stored
}

// Plan returns the ladder for a class, least invasive first. Tailscale is
// left to mesh-heal: Argo only recommends exit nodes, never switches them,
// because mesh-heal's bare `tailscale up` fails once non-default prefs exist.
func Plan(c Class, s Snapshot, remembered string) []Action {
	var a []Action
	switch c {
	case Offline:
		a = append(a, offlinePlan(s)...)
	case Captive:
		a = append(a, Action{ID: "open-portal", Say: "Wi-Fi login page detected; opening it.", Command: "open http://captive.apple.com", Auto: true})
		if s.DNSProfile {
			a = append(a, Action{ID: "pause-private-dns", Say: "If the login page won't load, remove the Argo private DNS profile in System Settings (search \"Profiles\"), log in, then add it back with argo private-dns profile."})
		}
	case DNS:
		if s.DoHOK != nil && *s.DoHOK { // the network's resolver is broken; encrypted DNS goes around it
			a = append(a, Action{ID: "private-dns", Say: "This network's DNS is broken but encrypted DNS works. Switch this device to it once and a network's resolver stops mattering: run this, then approve the profile in Settings.", Command: "argo private-dns profile"})
		}
		if s.DNSDirectOK && s.Tailscale.Running { // the network answers; Tailscale's resolver doesn't
			a = append(a, Action{ID: "check-magicdns", Say: "Tailscale's DNS is stuck while the network's DNS works. Toggle Tailscale off and on, or for now:", Command: "tailscale set --accept-dns=false"})
		}
		a = append(a, Action{ID: "flush-dns", Say: "DNS is failing. Flush the resolver cache:", Command: "sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder", Admin: true})
		if s.Tailscale.Running && !s.DNSDirectOK {
			a = append(a, Action{ID: "check-magicdns", Say: "If it persists, MagicDNS may be stuck:", Command: "tailscale set --accept-dns=false"})
		}
	case DeadProxy:
		for _, p := range s.Proxies {
			if p.Alive {
				continue
			}
			if strings.HasPrefix(p.Source, "env:") {
				a = append(a, Action{ID: "strip-env-proxy", Say: "A dead proxy is set in this shell. Launch Claude without it:", Command: "argo run -- claude"})
			} else {
				a = append(a, Action{ID: "system-proxy-off", Say: "The macOS system proxy is dead. Turn it off:", Command: `sudo networksetup -setsecurewebproxystate "Wi-Fi" off; sudo networksetup -setwebproxystate "Wi-Fi" off`, Admin: true})
			}
		}
	case StaleDaemon:
		a = append(a, Action{ID: "restart-daemon", Say: "A background Claude daemon is stuck on a dead proxy. Restart it (ends background sessions):", Command: "claude daemon stop --any"})
	case TLSIntercept:
		a = append(a, Action{ID: "leave-network", Say: "This network is intercepting TLS. Do not trust it: switch network or use a MY/SG exit node. Never disable certificate checks."})
	case PortBlock, Region:
		// An exit node rides the same uplink: it can't help when nothing gets through at all.
		if len(s.Tailscale.ExitCandidates) > 0 && !uplinkStalled(s) {
			n := s.Tailscale.ExitCandidates[0]
			a = append(a, Action{ID: "exit-node", Say: "Route via the allow-listed exit node " + n + ":", Command: "tailscale set --exit-node=" + n + " --exit-node-allow-lan-access"})
		}
		a = append(a, Action{ID: "switch-network", Say: switchAdvice(c, s)})
	case WiFiRisk:
		if weakWiFi(s.WiFiSec) {
			a = append(a, Action{ID: "avoid-weak-wifi", Say: "This Wi-Fi is not properly encrypted. Use your iPhone hotspot instead, or keep Tailscale on so traffic to the team stays encrypted."})
		}
		if len(s.Exposed) > 0 {
			a = append(a, Action{ID: "sharing-off", Say: sharingAdvice + " (" + strings.Join(s.Exposed, ", ") + "). Argo never changes these itself."})
		}
	case WPADRisk:
		a = append(a, Action{ID: "wpad-off", Say: "Automatic proxy discovery is on. Turn it off:", Command: `sudo networksetup -setproxyautodiscovery "Wi-Fi" off; sudo networksetup -setautoproxystate "Wi-Fi" off`, Admin: true})
	}
	// A fix that worked on this exact network before goes first.
	for i, x := range a {
		if x.ID == remembered && i > 0 {
			a = append([]Action{x}, append(a[:i:i], a[i+1:]...)...)
			break
		}
	}
	return a
}

// switchAdvice fits the advice to what failed. A Hong Kong eSIM shows up as
// REGION (403 or an HK exit); a PORT_BLOCK in Malaysia is the network itself.
func switchAdvice(c Class, s Snapshot) string {
	switch {
	case c == Region:
		return "Switch to a Malaysian SIM or local Wi-Fi (Hong Kong eSIMs exit in HK, which Anthropic does not serve)."
	case isIPhoneHotspot(s.Gateway):
		return "The iPhone's mobile data is stalling. On the phone, turn Airplane mode on for 5 seconds and off again, " +
			"or connect it by USB cable, which holds better than the Wi-Fi hotspot."
	case uplinkStalled(s):
		return "This Wi-Fi is connected but nothing gets through, so it is the network's internet, not DNS or a block on Claude, and nothing on this Mac will fix it. " +
			"Switch to the iPhone hotspot (a USB cable holds better than Wi-Fi)."
	}
	return "This network lets other sites through but drops connections to Claude. Switch to the iPhone hotspot."
}

const settleDelay = 10 * time.Second

// Effects are the side effects the loop may cause; tests replace them.
type Effects interface {
	Notify(title, msg string)
	Open(url string) error
	Run(name string, args ...string) error // only the Wi-Fi shield's warp-cli connect/disconnect
	// NotifyOffline texts while this Mac has no network, through the iPhone's SMS relay (GAU-233);
	// true when Messages accepted it.
	NotifyOffline(title, msg string) bool
	Sleep(d time.Duration)
	Now() time.Time
}

type realEffects struct{ phone *Phone }

func (f realEffects) Notify(title, msg string) {
	desktopNotify(title, msg)
	if f.phone != nil {
		f.phone.Send(title, msg, time.Now())
	}
}
func (realEffects) Open(u string) error { return openURL(u) }
func (realEffects) Run(name string, args ...string) error {
	switch name {
	case "warp-cli":
		if name = warpCLI(); name == "" {
			return errors.New("warp-cli not found")
		}
	default:
		name = toolPath(name)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, name, args...).Run()
}
func (f realEffects) NotifyOffline(title, msg string) bool {
	desktopNotify(title, msg)
	return f.phone != nil && f.phone.SendRelay(title, msg, time.Now())
}
func (realEffects) Sleep(d time.Duration) { time.Sleep(d) }
func (realEffects) Now() time.Time        { return time.Now() }

// Loop runs probe → classify → remediate → verify → remember once.
type Loop struct {
	Prober  Prober
	Store   Store
	Fx      Effects
	Out     func(string) // foreground output; nil in the LaunchAgent
	Pushers []func(State)
	// Link says which link the probe used and whether a better one is up (wiredlink.go); nil in tests.
	Link func(ctx context.Context, lowSignal bool) LinkVia
	// AppWatch turns on the app data watch (leak.go); only the real agent sets it, so tests
	// never run lsof or nettop.
	AppWatch bool
	// Preempt delivers SIGUSR1 from a newer tick that saw the default gateway change while this
	// run was probing (tick.go). The probe in flight is cancelled and run once more. nil: never.
	Preempt <-chan os.Signal
	// Tailnet asks the tailnet after a network change or a recovery (tailnet.go). nil: never.
	Tailnet func(ctx context.Context) TailnetCheck
	// ShieldWARP lets the Wi-Fi shield run warp-cli itself on untrusted Wi-Fi (config
	// "wifi_shield": "warp"). Off: advice only (shield.go).
	ShieldWARP bool
	// Nearby scans for networks to move to when the joined Wi-Fi is dead (autoswitch.go). nil: advice only.
	Nearby func(ctx context.Context) Nearby
}

// probe runs one probe. A preemption cancels it and probes again, once: the network changed
// under the old probe, so its timeouts would only have described the network we left.
func (l Loop) probe(ctx context.Context) Snapshot {
	if l.Preempt == nil {
		return l.Prober.Probe(ctx)
	}
	for again := true; ; again = false {
		pctx, cancel := context.WithCancel(ctx)
		hit, done := make(chan struct{}), make(chan struct{})
		go func() {
			select {
			case <-l.Preempt:
				cancel()
				close(hit)
			case <-done:
			}
		}()
		snap := l.Prober.Probe(pctx)
		close(done)
		cancel()
		select {
		case <-hit:
			if again {
				l.say("network changed during the probe; probing again")
				continue
			}
		default:
		}
		return snap
	}
}

func (l Loop) say(format string, args ...any) {
	if l.Out != nil {
		l.Out(fmt.Sprintf(format, args...))
	}
}

func (l Loop) Tick(ctx context.Context) State {
	if l.AppWatch {
		l.leakWatch(ctx)
	}
	st := l.Store.Load()
	snap := l.probe(ctx)
	class, reason := Classify(snap)
	// A network switch leaves a few seconds with no route or DNS. Confirm a
	// new failure once before alerting, so every switch isn't an incident.
	if class.Blocking() && class != st.Class {
		l.Fx.Sleep(settleDelay)
		snap = l.probe(ctx)
		class, reason = Classify(snap)
	}
	now := l.Fx.Now()
	fp := netFingerprint(snap)
	// With the link down (or the internet unreachable) there is no public IP and
	// often no gateway: that is still the network we were on, so the incident
	// and what Argo learns from it belong to it, not to an empty fingerprint.
	if snap.PublicIP == "" && st.Fingerprint != "" && (snap.GatewayMAC == "" || snap.GatewayMAC == st.GatewayMAC) {
		fp = st.Fingerprint
	}
	if fp != "" {
		if _, ok := st.Networks[fp]; !ok {
			st.Networks[fp] = Net{FirstSeen: now, Fixes: map[Class]string{}}
		}
	}
	prev, prevPublicIP := st.Class, st.PublicIP
	prevFP, prevGW := st.Fingerprint, st.Gateway
	st.Fingerprint, st.Loc, st.CheckedAt, st.Tailscale = fp, snap.Loc, now, snap.Tailscale
	if fp != "" {
		l.watchNeighbours(&st, snap, fp, prevPublicIP) // before Gateway/GatewayMAC move on
	}
	st.Gateway, st.GatewayMAC, st.PublicIP = snap.Gateway, snap.GatewayMAC, snap.PublicIP
	st.Net = ScoreNet(snap)
	if st.Low.Observe(sampleFor(snap, st.Net, st.Low), now) {
		l.say("low-signal mode %s", map[bool]string{true: "on", false: "off"}[st.Low.On])
	}
	if l.Link != nil && snap.Online {
		lv := l.Link(ctx, st.Low.On)
		st.Via, st.Advice = lv.Via, lv.Advice
	}
	// A new network, or the link back after an outage: ask the tailnet now, not next tick.
	if l.Tailnet != nil && snap.Online && fp != "" && !class.Blocking() && (fp != prevFP || snap.Gateway != prevGW || prev.Blocking()) {
		chk := l.Tailnet(ctx)
		from := prevFP
		if fp == prevFP {
			from = ""
		}
		st.Switch = &SwitchInfo{At: now, From: from, To: fp, Tailnet: chk, StoreForward: !chk.Answered(),
			Avail7d: netAvailability(l.Store.Incidents(), st, fp, now)}
		l.say("switch:%s", switchLine(st, now))
	}
	if fp != "" {
		l.shield(ctx, &st, snap, fp)
	}
	l.say("%s  %s", class, reason)

	if !class.Blocking() {
		if prev.Blocking() {
			l.resolve(&st, prev, now, "", fp)
		}
		if class != prev && !prev.Blocking() && prev != "" { // recoveries are notified by resolve
			l.Fx.Notify("Argo: "+string(class), reason+"\n"+st.Net.Line()+adviceSuffix(st))
		}
		st.Class, st.Reason = class, reason
		l.finish(st)
		return st
	}

	if class != prev {
		flip := prev.Blocking() // one failure turned into another: the log closes the old class
		if flip {
			_ = l.Store.Append(Incident{Time: now, Event: "superseded", Class: prev, Fingerprint: fp})
		}
		_ = l.Store.Append(Incident{Time: now, Event: "open", Class: class, Fingerprint: fp, Detail: reason})
		// A slow hotspot flips between DNS and PORT_BLOCK (2026-10-27 19:53-19:59). That is
		// one outage: keep its start, attempts and backoff, and don't text again for it.
		if !flip {
			st.IncidentAt, st.Attempts, st.LastFix, st.IncidentFP = now, 0, "", fp
			st.OfflineTold, st.WiFiSteps = false, 0
			st.JoinTried, st.EarlyJoins = nil, 0
			st.Notified, st.NotifyDue = false, time.Time{}
		}
		switch quiet := st.Networks[fp].quietFor(class); {
		case flip && (st.Notified || !st.NotifyDue.IsZero()): // already told, or already scheduled
		case class == Offline: // a Mac with no network can't send it; it would arrive stale
		case quiet > 0: // this network usually clears it by itself: say so only if it lasts longer
			st.NotifyDue = now.Add(quiet)
		default: // rate limit: only on class change
			l.Fx.Notify("Argo: "+string(class), reason+"\n"+st.Net.Line()+adviceSuffix(st)+fixHint(Plan(class, snap, st.Networks[fp].Fixes[class])))
			st.Notified = true
		}
	}
	st.Class, st.Reason = class, reason
	if !st.Notified && !st.NotifyDue.IsZero() && !now.Before(st.NotifyDue) {
		p50, _, _ := st.Networks[st.IncidentFP].usualRecovery(class)
		l.Fx.Notify("Argo: "+string(class), fmt.Sprintf("%s for %s, longer than usual on this network (it usually clears in %s).\n%s",
			reason, now.Sub(st.IncidentAt).Round(time.Minute), p50.Round(time.Second), st.Net.Line()))
		st.Notified = true
	}

	// GAU-233: an outage lasting offlineTellAfter is texted once through the iPhone's SMS relay
	// (Continuity), which needs no internet on the Mac, only the phone's own cellular.
	if class == Offline && !st.OfflineTold && now.Sub(st.IncidentAt) >= offlineTellAfter {
		st.OfflineTold = true
		ok := l.Fx.NotifyOffline("Argo: Mac offline", fmt.Sprintf("No network since %s (%s). Argo is retrying Wi-Fi by itself; you'll get a text when it's back. If the hotspot is off, turn it on.",
			st.IncidentAt.Local().Format("15:04"), now.Sub(st.IncidentAt).Round(time.Minute)))
		detail := "queued (relay not accepted)"
		if ok {
			detail = "sent through the iPhone relay"
		}
		_ = l.Store.Append(Incident{Time: now, Event: "relay", Class: class, Fingerprint: fp, Detail: detail})
		l.say("offline alert: %s", detail)
	}

	// Dead Wi-Fi is handled like OFFLINE: with nothing getting through, a Wi-Fi step can't make it worse (GAU-350).
	pace, dead := class, l.Nearby != nil && deadWiFi(class, snap) && now.Sub(st.IncidentAt) >= offlineRejoinAfter
	if dead {
		pace = Offline
		near := l.Nearby(ctx)
		snap.WiFiDevice, snap.WiFiPower, snap.JoinCandidates, snap.InCall = near.Device, "On", near.Candidates, near.InCall
	}
	// The best network not tried yet goes first; one that is new in range doesn't wait for the back-off.
	snap.JoinCandidates = orderJoins(snap.JoinCandidates, st.JoinTried)
	early := pace == Offline && earlyJoin(st, snap, now)
	if !early && now.Before(st.BreakerUntil) {
		l.say("circuit breaker open until %s; not remediating", st.BreakerUntil.Format(time.Kitchen))
		l.finish(st)
		return st
	}
	if wait := retryWait(pace, st.Attempts); !early && !st.LastFixAt.IsZero() && now.Sub(st.LastFixAt) < wait {
		l.say("backing off; next attempt in %s", (wait - now.Sub(st.LastFixAt)).Round(time.Second))
		l.finish(st)
		return st
	}

	plan := Plan(class, snap, st.Networks[fp].Fixes[class])
	// A blip this network always has: say that first, instead of advice that won't help.
	// Capped like quietFor: one long outage in the history must not make "nothing to do yet" the
	// advice for hours (the dorm's 9.6 h dead uplink, filed as DNS on 2026-11-18, set p90 to 9.6 h).
	if p50, p90, k := st.Networks[fp].usualRecovery(class); k >= minRecoverSamples && p90 <= quietMax && now.Sub(st.IncidentAt) < p90 {
		plan = append([]Action{{ID: "usual-blip", Say: fmt.Sprintf("This network usually recovers from %s by itself (median %s, 9 in 10 within %s, over the last %d times). Nothing to do yet.",
			class, p50.Round(time.Second), p90.Round(time.Second), k)}}, plan...)
	}
	if dead && snap.WiFiDevice != "" {
		plan = append(offlinePlan(snap), plan...)
	}
	var ran []string
	wifiTurn := st.WiFiSteps // fixed for this tick: one Wi-Fi step per attempt
	if early {
		wifiTurn = 0 // the join's turn, whatever the rotation says
	}
	for _, a := range plan {
		line := a.Say
		if a.Command != "" {
			line += "\n    " + a.Command
		}
		l.say("→ %s", line)
		if a.Auto && class == Offline && now.Sub(st.IncidentAt) < offlineRejoinAfter {
			continue // a network switch: give it time before resetting Wi-Fi
		}
		if a.Auto && pace == Offline && snap.InCall && now.Sub(st.IncidentAt) < callRejoinAfter {
			l.say("  (a call is live: Wi-Fi is left alone until the outage reaches %s)", callRejoinAfter)
			continue // the call may still be riding it out; a reset would surely drop it
		}
		// GAU-234: with a saved network in range, attempts alternate between joining it and a Wi-Fi
		// restart, so one step per attempt (a restart right after a join would undo it).
		if hasAction(plan, "wifi-join") && ((a.ID == "wifi-join" && wifiTurn%2 == 1) || (a.ID == "wifi-rejoin" && wifiTurn%2 == 0)) {
			continue
		}
		if a.Auto {
			if strings.HasPrefix(a.ID, "wifi-") && (!early || st.WiFiSteps%2 == 0) {
				st.WiFiSteps++ // counted when tried, so a restart follows any join, even one that failed or came early
			}
			if a.ID == "wifi-join" {
				st.JoinTried = markJoined(st.JoinTried, a.Arg) // also when it fails: the next one gets its turn
			}
			if err := l.runAuto(a); err == nil {
				ran = append(ran, a.ID)
			}
		}
	}
	if early {
		st.EarlyJoins++ // extra to the attempts, so the back-off and the breaker keep their pace
	} else {
		st.Attempts++
	}
	st.LastFixAt = now
	if len(ran) > 0 {
		st.LastFix = ran[0]
	} else {
		// A user-run suggestion is credited if the next check is OK. An automatic step that didn't
		// run (inside the no-reset window, during a call, or it failed) did nothing: never credit it
		// (9 Dec 14:43: two skipped Wi-Fi restarts were credited with a recovery).
		st.LastFix = firstManual(plan)
	}
	_ = l.Store.Append(Incident{Time: now, Event: "attempt", Class: class, Fingerprint: fp, Actions: ids(plan)})

	// Verify: re-probe once after auto actions; user-run fixes are verified next tick.
	if len(ran) > 0 {
		settle := 5 * time.Second
		if strings.HasPrefix(ran[0], "wifi-") {
			settle = wifiRejoinSettle // joining a network and getting an address takes longer than a page opening
		}
		l.Fx.Sleep(settle)
		if c2, _ := Classify(l.probe(ctx)); !c2.Blocking() {
			l.resolve(&st, class, l.Fx.Now(), st.LastFix, fp)
			st.Class, st.Reason = c2, "recovered"
			l.finish(st)
			return st
		}
	}
	if !early && st.Attempts >= maxAttempts && now.Sub(st.IncidentAt) >= st.Networks[st.IncidentFP].quietFor(class) {
		st.BreakerUntil = now.Add(breakerFor(pace))
		msg := fmt.Sprintf("%s persists after %d attempts. %s", class, st.Attempts, firstSay(plan))
		// One text when the breaker first opens, then at most every escalateEvery: the breaker
		// reopens every 30 min, which sent 71 texts in one week. None for OFFLINE (see above).
		remind := shouldNotify(l.Store, "escalated-"+string(class), escalateEvery, now)
		if class != Offline && (st.Attempts == maxAttempts || remind) {
			l.Fx.Notify("Argo needs you", msg)
		}
		_ = l.Store.Append(Incident{Time: now, Event: "escalated", Class: class, Fingerprint: fp, Detail: msg})
	}
	l.finish(st)
	return st
}

const escalateEvery = 2 * time.Hour

// longOutage is how long an unannounced incident (OFFLINE, or a usual blip)
// must last before its recovery is worth a notification.
const longOutage = 15 * time.Minute

// resolve closes an incident and learns from it honestly. A fix is credited
// only if it ran and was verified, or there is evidence the person did it:
// "switch network" only when the network changed, "exit node" only when one
// is in use, and a local-settings fix (proxy, daemon) because those never
// clear by themselves. "Wait" and unverifiable DNS advice never are: that
// incident cleared by itself, and its duration teaches Argo this network's
// usual recovery time.
func (l Loop) resolve(st *State, c Class, now time.Time, fix, fpNow string) {
	netFP := st.IncidentFP
	if netFP == "" {
		netFP = fpNow
	}
	if fix == "" {
		switch st.LastFix {
		case "", "wait", "usual-blip", "flush-dns", "check-magicdns": // nothing to show they were done
		case "switch-network", "leave-network", "avoid-weak-wifi":
			if fpNow != "" && fpNow != netFP {
				fix = st.LastFix
			}
		case "exit-node":
			if st.Tailscale.ExitNode != "" {
				fix = st.LastFix
			}
		case "wifi-rejoin", "wifi-join", "wifi-on":
			// It ran (LastFix only names automatic steps that ran) but its own check failed. The
			// link back at the next tick is still its doing; much later (or after a sleep) it is
			// macOS auto-join or the phone, and the outage's length is what Argo should learn.
			if !st.LastFixAt.IsZero() && now.Sub(st.LastFixAt) <= wifiCreditWindow {
				fix = st.LastFix
			}
		default: // local settings (proxy, daemon, WPAD) never clear by themselves: the person fixed it
			fix = st.LastFix
		}
	}
	if !fixFits(c, fix) { // a flip keeps LastFix: OFFLINE's Wi-Fi step must not become the DNS lesson (15 Dec 2026)
		fix = ""
	}
	if netFP != "" {
		n := st.Networks[netFP]
		if fix != "" {
			if n.Fixes == nil {
				n.Fixes = map[Class]string{}
			}
			n.Fixes[c] = fix
		} else if !st.IncidentAt.IsZero() && now.After(st.IncidentAt) {
			if n.Recover == nil {
				n.Recover = map[Class][]int{}
			}
			n.Recover[c] = append(n.Recover[c], int(now.Sub(st.IncidentAt)/time.Second))
			if k := len(n.Recover[c]); k > keepRecoveries {
				n.Recover[c] = n.Recover[c][k-keepRecoveries:]
			}
		}
		st.Networks[netFP] = n
	}
	detail := ""
	if fix == "" {
		detail = "cleared by itself"
	}
	_ = l.Store.Append(Incident{Time: now, Event: "resolved", Class: c, Fingerprint: netFP, Fix: fix, Detail: detail})
	if st.Notified || (!st.IncidentAt.IsZero() && now.Sub(st.IncidentAt) >= longOutage) {
		l.Fx.Notify("Argo: recovered", fmt.Sprintf("%s resolved after %s\n%s", c, now.Sub(st.IncidentAt).Round(time.Minute), st.Net.Line()))
	}
	st.Attempts, st.BreakerUntil, st.LastFixAt, st.LastFix = 0, time.Time{}, time.Time{}, ""
	st.IncidentFP, st.Notified, st.NotifyDue = "", false, time.Time{}
	st.JoinTried, st.EarlyJoins = nil, 0
}

func (l Loop) finish(st State) {
	_ = l.Store.Save(st)
	for _, p := range l.Pushers {
		p(st)
	}
}

func ids(a []Action) []string {
	out := make([]string, len(a))
	for i, x := range a {
		out[i] = x.ID
	}
	return out
}

// firstSay is the first step's advice for a text. A step whose Say introduces a command ("Flush
// the resolver cache:") would end the text on a colon, so it points to where the command is.
func firstSay(a []Action) string {
	if len(a) == 0 {
		return ""
	}
	if say := strings.TrimSpace(a[0].Say); a[0].Command != "" && strings.HasSuffix(say, ":") {
		return strings.TrimSuffix(say, ":") + " (the command is in argo doctor)."
	}
	return a[0].Say
}

// fixFits says whether a plan for class c can contain the step fix: the Wi-Fi steps and "wait" are the
// OFFLINE ladder only. A step from another class's plan is never that class's lesson.
func fixFits(c Class, fix string) bool {
	switch fix {
	case "wifi-on", "wifi-join", "wifi-rejoin", "wait":
		return c == Offline
	}
	return true
}
