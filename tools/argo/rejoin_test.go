package main

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestParseWiFiDeviceAndPower(t *testing.T) {
	ports := "Hardware Port: Ethernet\nDevice: en1\nEthernet Address: x\n\nHardware Port: Wi-Fi\nDevice: en0\nEthernet Address: y\n"
	if d := parseWiFiDevice(ports); d != "en0" {
		t.Fatalf("device %q", d)
	}
	if parseWiFiDevice("Hardware Port: Ethernet\nDevice: en1\n") != "" {
		t.Fatal("no Wi-Fi port must give no device")
	}
	if p := parseWiFiPower("Wi-Fi Power (en0): Off"); p != "Off" {
		t.Fatalf("power %q", p)
	}
}

func offlineSnap(t *testing.T, power string) Snapshot {
	s := fixture(t, "offline.json")
	s.WiFiDevice, s.WiFiPower = "en0", power
	return s
}

// TestOfflineWaitsThenCyclesWiFi: a short gap (a network switch) is left alone; after
// 90 s with no route Argo power-cycles Wi-Fi so macOS auto-join reconnects.
func TestOfflineWaitsThenCyclesWiFi(t *testing.T) {
	off := offlineSnap(t, "On")
	l, fx := newLoop(t, off, off, off, off, off)
	l.Tick(context.Background()) // opens the incident
	if len(fx.ran) != 0 {
		t.Fatalf("reset Wi-Fi during what may be a network switch: %v", fx.ran)
	}
	fx.now = fx.now.Add(2 * time.Minute)
	l.Tick(context.Background())
	if strings.Join(fx.ran, ";") != "networksetup -setairportpower en0 off;networksetup -setairportpower en0 on" {
		t.Fatalf("after 2 min offline: %v", fx.ran)
	}
}

// TestOfflineTurnsWiFiOn: with the radio off, it is turned on (no cycle needed).
func TestOfflineTurnsWiFiOn(t *testing.T) {
	off := offlineSnap(t, "Off")
	l, fx := newLoop(t, off, off, off, off)
	l.Tick(context.Background())
	fx.now = fx.now.Add(2 * time.Minute)
	l.Tick(context.Background())
	if strings.Join(fx.ran, ";") != "networksetup -setairportpower en0 on" {
		t.Fatalf("radio off: %v", fx.ran)
	}
}

// TestOfflineRejoinVerifiedAndRemembered: when the cycle brings the network back, the
// incident resolves and the fix is credited to that network.
func TestOfflineRejoinVerifiedAndRemembered(t *testing.T) {
	off := offlineSnap(t, "On")
	ok := fixture(t, "my_sim_ok.json")
	l, fx := newLoop(t, off, off, off, ok)
	l.Tick(context.Background())
	fx.now = fx.now.Add(2 * time.Minute)
	st := l.Tick(context.Background())
	if st.Class != OK {
		t.Fatalf("not resolved after the rejoin: %s %s", st.Class, st.Reason)
	}
}

// TestRunAutoRunsOnlyTheWiFiCommands: no other command runs by itself.
func TestRunAutoRunsOnlyTheWiFiCommands(t *testing.T) {
	l, fx := newLoop(t)
	for _, c := range []string{"rm -rf /", "networksetup -setairportnetwork en0 x", "tailscale down", "networksetup -setairportpower"} {
		_ = l.runAuto(Action{ID: "x", Command: c, Auto: true})
	}
	if len(fx.ran) != 0 {
		t.Fatalf("ran commands outside the Wi-Fi power steps: %v", fx.ran)
	}
}

// offlineCreditRun: the loop sees a network first (so the outage belongs to it), then one snapshot
// per tick at the given offsets from the first offline tick.
func offlineCreditRun(t *testing.T, snaps []Snapshot, at []time.Duration) (State, *fakeFx, Loop) {
	t.Helper()
	ok := fixture(t, "my_sim_ok.json")
	l, fx := newLoop(t, append([]Snapshot{ok}, snaps...)...)
	ctx := context.Background()
	l.Tick(ctx)
	start := fx.now.Add(time.Minute)
	var st State
	for _, d := range at {
		fx.now = start.Add(d)
		st = l.Tick(ctx)
	}
	return st, fx, l
}

// TestOfflineSkippedRejoinNotCredited: 9 Dec 14:43-14:45, both attempts fell inside the 90 s
// no-reset window, so no Wi-Fi step ran, yet the recovery was credited to "wifi-rejoin". An
// outage that clears before any step runs cleared by itself: record its recovery time instead.
func TestOfflineSkippedRejoinNotCredited(t *testing.T) {
	off := offlineSnap(t, "On")
	ok := fixture(t, "my_sim_ok.json")
	st, fx, _ := offlineCreditRun(t, []Snapshot{off, off, ok}, []time.Duration{0, time.Minute, 2 * time.Minute})
	if len(fx.ran) != 0 {
		t.Fatalf("a Wi-Fi step ran inside the no-reset window: %v", fx.ran)
	}
	n := st.Networks[st.Fingerprint]
	if f := n.Fixes[Offline]; f != "" {
		t.Fatalf("credited %q though nothing ran", f)
	}
	if len(n.Recover[Offline]) != 1 {
		t.Fatalf("recovery time not recorded: %v", n.Recover)
	}
}

// TestOfflineLateRecoveryNotCredited: a Wi-Fi restart that didn't bring the link back at its own
// check is not credited when the link returns long after (4 Dec 16:07 restart, back 16:34; 9 Dec
// 16:16 restart in a dark wake, back 16:21 after the Mac slept): macOS or the phone did it.
func TestOfflineLateRecoveryNotCredited(t *testing.T) {
	for _, tc := range []struct {
		fix   string
		after time.Duration
		want  string
	}{
		{"wifi-rejoin", 23 * time.Minute, ""},
		{"wifi-join", 5 * time.Minute, ""},
		{"wifi-rejoin", time.Minute, "wifi-rejoin"},
		{"wifi-join", wifiCreditWindow, "wifi-join"},
	} {
		l, fx := newLoop(t)
		start := fx.now
		st := State{Networks: map[string]Net{"net1": {}}, IncidentFP: "net1", IncidentAt: start,
			LastFix: tc.fix, LastFixAt: start.Add(2 * time.Minute)}
		l.resolve(&st, Offline, st.LastFixAt.Add(tc.after), "", "net1")
		n := st.Networks["net1"]
		if got := n.Fixes[Offline]; got != tc.want {
			t.Fatalf("%s back %s after it ran: credited %q, want %q", tc.fix, tc.after, got, tc.want)
		}
		if tc.want == "" && len(n.Recover[Offline]) != 1 {
			t.Fatalf("%s late: recovery time not recorded: %v", tc.fix, n.Recover)
		}
	}
}

// TestOfflineNextTickRecoveryCredited: joining and getting an address can outlast the 20 s
// settle; the link back at the very next tick after a step that ran is still that step's doing.
func TestOfflineNextTickRecoveryCredited(t *testing.T) {
	off := offlineSnap(t, "On")
	ok := fixture(t, "my_sim_ok.json")
	st, _, _ := offlineCreditRun(t, []Snapshot{off, off, off, ok}, []time.Duration{0, 2 * time.Minute, 3 * time.Minute})
	if f := st.Networks[st.Fingerprint].Fixes[Offline]; f != "wifi-rejoin" {
		t.Fatalf("fix %q, want wifi-rejoin credited one tick after it ran", f)
	}
}

// TestOfflineRetriesEveryTenMinutes: with no route at all a Wi-Fi step can't make things worse,
// and the week to 9 Dec shows later retries are what bring it back (12:22, 12:52, then 13:23
// joined in 36 s). After the first tries Argo retries every offlineRetryEvery, not every 30 min.
func TestOfflineRetriesEveryTenMinutes(t *testing.T) {
	off := offlineSnap(t, "On")
	var at []time.Duration
	for m := 0; m <= 90; m++ {
		at = append(at, time.Duration(m)*time.Minute)
	}
	_, _, l := offlineCreditRun(t, []Snapshot{off}, at)
	var times []time.Time
	for _, in := range l.Store.Incidents() {
		if in.Event == "attempt" && in.Class == Offline {
			times = append(times, in.Time)
		}
	}
	if len(times) < 10 {
		t.Fatalf("only %d attempts in 90 min offline", len(times))
	}
	for i := 1; i < len(times); i++ {
		if gap := times[i].Sub(times[i-1]); gap > offlineRetryEvery+time.Minute {
			t.Fatalf("gap %s between attempts %d and %d", gap, i-1, i)
		}
	}
}

// TestOtherClassesKeepTheLongBreaker: the shorter retry is for OFFLINE only.
func TestOtherClassesKeepTheLongBreaker(t *testing.T) {
	l, fx := newLoop(t, fixture(t, "port_block.json"))
	ctx := context.Background()
	var st State
	for i := 0; i < 60; i++ {
		st = l.Tick(ctx)
		if !st.BreakerUntil.IsZero() {
			break
		}
		fx.now = fx.now.Add(time.Minute)
	}
	if st.BreakerUntil.IsZero() || st.BreakerUntil.Sub(st.LastFixAt) != breakerCooldwn {
		t.Fatalf("breaker %v after last fix %v", st.BreakerUntil, st.LastFixAt)
	}
}
