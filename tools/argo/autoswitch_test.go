package main

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

// deadWiFiSnap: joined to a WPA2 Wi-Fi with a working gateway, and nothing beyond it answers.
func deadWiFiSnap(t *testing.T) Snapshot {
	s := fixture(t, "port_block.json")
	s.WiFiSec = "WPA2_PSK"
	s.Captive = Result{Err: ErrTimeout}
	s.DNS = Result{Err: ErrDNS}
	s.IPUp = boolPtr(false)
	return s
}

func nearby(inCall bool, names ...string) func(context.Context) Nearby {
	return func(context.Context) Nearby {
		n := Nearby{Device: "en0", InCall: inCall}
		for _, s := range names {
			n.Candidates = append(n.Candidates, Candidate{NearNet: NearNet{SSID: s, RSSI: -50}, Saved: true})
		}
		return n
	}
}

// GAU-350: joined but dead Wi-Fi is left by itself, one network per attempt, then a Wi-Fi restart.
func TestDeadWiFiSwitchesByItself(t *testing.T) {
	s := deadWiFiSnap(t)
	l, fx := newLoop(t, s, s, s, s, s, s, s, s, s, s)
	l.Nearby = nearby(false, "Hostel", "Josh's iPhone")
	l.Tick(context.Background())
	if len(fx.ran) != 0 {
		t.Fatalf("acted on the first bad check: %q", fx.ran)
	}
	for _, step := range []time.Duration{time.Minute, 3 * time.Minute, 5 * time.Minute} {
		fx.now = fx.now.Add(step)
		l.Tick(context.Background())
	}
	want := "networksetup -setairportnetwork en0 Hostel;networksetup -setairportnetwork en0 Josh's iPhone;" +
		"networksetup -setairportpower en0 off;networksetup -setairportpower en0 on"
	if got := strings.Join(fx.ran, ";"); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestDeadWiFiSwitchVerifiedAndLogsNoNames(t *testing.T) {
	s := deadWiFiSnap(t)
	l, fx := newLoop(t, s, s, s, fixture(t, "my_sim_ok.json"))
	l.Nearby = nearby(false, "Josh's iPhone")
	l.Tick(context.Background())
	fx.now = fx.now.Add(time.Minute)
	if st := l.Tick(context.Background()); st.Class != OK {
		t.Fatalf("not resolved after the switch: %s %s", st.Class, st.Reason)
	}
	for _, in := range l.Store.Incidents() {
		if strings.Contains(in.Detail+strings.Join(in.Actions, ","), "iPhone") {
			t.Fatalf("network name in the log: %+v", in)
		}
	}
}

// Links Argo must not touch: Wi-Fi that still carries traffic, a cable, and a live call.
func TestWorkingLinksAreLeftAlone(t *testing.T) {
	claudeBlocked := deadWiFiSnap(t) // other sites work
	claudeBlocked.Captive, claudeBlocked.DNS, claudeBlocked.IPUp = Result{OK: true, Status: 200}, Result{OK: true}, nil
	anchorsUp := deadWiFiSnap(t) // Apple's check failed but independent hosts answer
	anchorsUp.DNS, anchorsUp.IPUp, anchorsUp.Anchors = Result{OK: true}, nil, Anchors{Up: 2, Total: 3}
	cable := deadWiFiSnap(t)
	cable.WiFiSec = ""
	for name, c := range map[string]struct {
		s    Snapshot
		call bool
	}{"claude blocked": {claudeBlocked, false}, "anchors up": {anchorsUp, false}, "cable": {cable, false}, "in a call": {deadWiFiSnap(t), true}} {
		l, fx := newLoop(t, c.s, c.s, c.s, c.s, c.s)
		l.Nearby = nearby(c.call, "Josh's iPhone")
		l.Tick(context.Background())
		fx.now = fx.now.Add(2 * time.Minute)
		l.Tick(context.Background())
		if len(fx.ran) != 0 {
			t.Errorf("%s: changed Wi-Fi: %q", name, fx.ran)
		}
	}
}

// No network at all: the second one-minute tick already acts (it was the third).
func TestOfflineActsOnTheSecondTick(t *testing.T) {
	s := offlineSnap(t, "On")
	l, fx := newLoop(t, s, s, s, s)
	l.Tick(context.Background())
	fx.now = fx.now.Add(58 * time.Second) // launchd ticks are not exact
	l.Tick(context.Background())
	if len(fx.ran) == 0 {
		t.Fatal("still waiting a minute into an outage")
	}
}

// A tick that would be skipped still notices a dead uplink; a healthy one stays skipped.
func TestSkippedTickStillChecksTheUplink(t *testing.T) {
	dead := func(context.Context, string) (net.Conn, error) { return nil, errors.New("timeout") }
	up := func(context.Context, string) (net.Conn, error) { a, _ := net.Pipe(); return a, nil }
	if skipUnlessDead(context.Background(), true, dead) {
		t.Fatal("skipped the probe on a dead uplink")
	}
	if !skipUnlessDead(context.Background(), true, up) {
		t.Fatal("probed a healthy link early")
	}
	if skipUnlessDead(context.Background(), false, up) {
		t.Fatal("turned a due probe into a skip")
	}
}
