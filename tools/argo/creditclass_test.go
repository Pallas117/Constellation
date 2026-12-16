package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestWiFiStepNotCreditedToAnotherClass: 15 Dec 2026, 18:42-19:14 on the hotspot. OFFLINE (no route)
// got Wi-Fi restarts, then flipped to DNS (MagicDNS slow after the link came back). The flip keeps
// LastFix, so the DNS recovery was credited to "wifi-rejoin", a step the DNS plan never has, and the
// network learned DNS: wifi-rejoin. A step is credited only to a class whose plan can contain it; the
// DNS recovery time is learned instead.
func TestWiFiStepNotCreditedToAnotherClass(t *testing.T) {
	l, fx := newLoop(t)
	now := fx.now
	for _, c := range []Class{DNS, PortBlock} {
		st := State{Networks: map[string]Net{}, IncidentFP: "fp1", IncidentAt: now.Add(-10 * time.Minute),
			LastFix: "wifi-rejoin", LastFixAt: now.Add(-time.Minute)}
		l.resolve(&st, c, now, "", "fp1")
		n := st.Networks["fp1"]
		if f := n.Fixes[c]; f != "" {
			t.Fatalf("%s credited to %q, a Wi-Fi step from the OFFLINE plan", c, f)
		}
		if len(n.Recover[c]) != 1 {
			t.Fatalf("%s: recovery time not learned: %v", c, n.Recover)
		}
	}
	st := State{Networks: map[string]Net{}, IncidentFP: "fp1", IncidentAt: now.Add(-10 * time.Minute),
		LastFix: "wifi-rejoin", LastFixAt: now.Add(-time.Minute)}
	l.resolve(&st, Offline, now, "", "fp1")
	if f := st.Networks["fp1"].Fixes[Offline]; f != "wifi-rejoin" {
		t.Fatalf("OFFLINE: fix %q, want wifi-rejoin still credited within the window", f)
	}
}

// TestLoadDropsLessonsThatDoNotFitTheirClass: lessons learned before the rule above (two networks held
// DNS: wifi-rejoin, several PORT_BLOCK: wifi-rejoin on 15 Dec) are dropped when the state is read, so a
// wrong lesson never orders a plan or a hint again. Lessons that fit stay.
func TestLoadDropsLessonsThatDoNotFitTheirClass(t *testing.T) {
	s := Store{Dir: t.TempDir()}
	raw := `{"networks":{"a":{"fixes":{"DNS":"wifi-rejoin","PORT_BLOCK":"wifi-rejoin","OFFLINE":"wifi-rejoin"}},` +
		`"b":{"fixes":{"DNS":"flush-dns","OFFLINE":"wait","PORT_BLOCK":"switch-network"}}}}`
	if err := os.WriteFile(filepath.Join(s.Dir, "state.json"), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	st := s.Load()
	a, b := st.Networks["a"].Fixes, st.Networks["b"].Fixes
	if _, ok := a[DNS]; ok {
		t.Fatalf("DNS: wifi-rejoin kept: %v", a)
	}
	if _, ok := a[PortBlock]; ok {
		t.Fatalf("PORT_BLOCK: wifi-rejoin kept: %v", a)
	}
	if a[Offline] != "wifi-rejoin" || b[DNS] != "flush-dns" || b[Offline] != "wait" || b[PortBlock] != "switch-network" {
		t.Fatalf("lessons that fit were dropped: a=%v b=%v", a, b)
	}
}
