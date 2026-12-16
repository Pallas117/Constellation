package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func savedNets(names ...string) []Candidate {
	var out []Candidate
	for i, n := range names {
		out = append(out, Candidate{NearNet: NearNet{SSID: n, RSSI: -50 - i}, Saved: true, Score: -50 - i})
	}
	return out
}

func joins(ran []string) []string {
	var out []string
	for _, r := range ran {
		if n, ok := strings.CutPrefix(r, "networksetup -setairportnetwork en0 "); ok {
			out = append(out, n)
		}
	}
	return out
}

func minutes(from, to int) []time.Duration {
	var at []time.Duration
	for m := from; m <= to; m++ {
		at = append(at, time.Duration(m)*time.Minute)
	}
	return at
}

type fixedProber struct{ s Snapshot }

func (p *fixedProber) Probe(context.Context) Snapshot { return p.s }

// TestOfflineTriesTheNextNetwork: on 16 Dec 18:37-19:28 Argo only ever joined the strongest saved
// network. Each join now takes the best network not tried yet in this outage, and starts over
// only when all were tried.
func TestOfflineTriesTheNextNetwork(t *testing.T) {
	off := offlineSnap(t, "On")
	off.JoinCandidates = savedNets("dorm", "phone", "cafe")
	_, fx, _ := offlineCreditRun(t, []Snapshot{off}, minutes(0, 60))
	got := joins(fx.ran)
	if len(got) < 5 || strings.Join(got[:5], ",") != "dorm,phone,cafe,dorm,phone" {
		t.Fatalf("joined %v, want dorm, phone, cafe, then the same order again", got)
	}
	if !strings.Contains(strings.Join(fx.ran, ";"), "setairportpower en0 off") {
		t.Fatal("the Wi-Fi restart must stay in the rotation")
	}
}

// TestOfflineJoinsANewNetworkAtOnce: a saved network that comes into range (the hotspot turned on)
// is joined at the next tick, not when the 10-minute breaker ends, and then not hammered.
func TestOfflineJoinsANewNetworkAtOnce(t *testing.T) {
	none, seen := offlineSnap(t, "On"), offlineSnap(t, "On")
	seen.JoinCandidates = savedNets("phone")
	p := &fixedProber{s: none}
	l, fx := newLoop(t)
	l.Prober = p
	ctx, start := context.Background(), fx.now
	var st State
	for _, d := range minutes(0, 20) {
		fx.now = start.Add(d)
		st = l.Tick(ctx)
	}
	if !fx.now.Add(time.Minute).Before(st.BreakerUntil) {
		t.Fatalf("setup: the breaker should be open (until %v, now %v)", st.BreakerUntil, fx.now)
	}
	p.s = seen
	for i := 0; i < 2; i++ {
		fx.now = fx.now.Add(time.Minute)
		l.Tick(ctx)
		if got := joins(fx.ran); len(got) != 1 || got[0] != "phone" {
			t.Fatalf("tick %d with the phone in range: joined %v, want phone once", i+1, got)
		}
	}
}

// TestOfflineEarlyJoinsAreCapped: many saved networks in range can't become a join every minute.
func TestOfflineEarlyJoinsAreCapped(t *testing.T) {
	off := offlineSnap(t, "On")
	off.JoinCandidates = savedNets("a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l")
	_, fx, _ := offlineCreditRun(t, []Snapshot{off}, minutes(0, 12))
	if got := joins(fx.ran); len(got) <= 2 || len(got) > maxEarlyJoins+3 {
		t.Fatalf("%d joins in 12 minutes: %v", len(got), got)
	}
}

// TestOfflineEarlyJoinRespectsCallsAndShortGaps: neither a network switch (the first tick; 45 s) nor a live call is
// interrupted because a saved network is in range.
func TestOfflineEarlyJoinRespectsCallsAndShortGaps(t *testing.T) {
	off := offlineSnap(t, "On")
	off.JoinCandidates = savedNets("phone", "cafe")
	if _, fx, _ := offlineCreditRun(t, []Snapshot{off}, minutes(0, 0)); len(fx.ran) != 0 {
		t.Fatalf("joined inside the no-reset window: %v", fx.ran)
	}
	off.InCall = true
	if _, fx, _ := offlineCreditRun(t, []Snapshot{off}, minutes(0, 4)); len(fx.ran) != 0 {
		t.Fatalf("joined during a call: %v", fx.ran)
	}
}

// TestJoinTriedKeepsNoNames: network names never reach Argo's files (GAU-234), and a recovery
// clears what was tried.
func TestJoinTriedKeepsNoNames(t *testing.T) {
	off := offlineSnap(t, "On")
	off.JoinCandidates = savedNets("Very Secret Cafe", "Other Place")
	st, fx, l := offlineCreditRun(t, []Snapshot{off}, minutes(0, 3))
	if len(joins(fx.ran)) != 2 || len(st.JoinTried) != 2 {
		t.Fatalf("want two networks tried and recorded: ran %v, tried %v", fx.ran, st.JoinTried)
	}
	files, _ := filepath.Glob(filepath.Join(l.Store.Dir, "*"))
	if len(files) == 0 {
		t.Fatal("no state files to check")
	}
	for _, f := range files {
		if b, err := os.ReadFile(f); err == nil && (strings.Contains(string(b), "Secret") || strings.Contains(string(b), "Other Place")) {
			t.Fatalf("a network name is in %s", filepath.Base(f))
		}
	}
	l.Prober = &fixedProber{s: fixture(t, "my_sim_ok.json")}
	fx.now = fx.now.Add(time.Minute)
	if st = l.Tick(context.Background()); len(st.JoinTried) != 0 || st.EarlyJoins != 0 {
		t.Fatalf("still marked after recovery: %v %d", st.JoinTried, st.EarlyJoins)
	}
}
