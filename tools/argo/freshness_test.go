package main

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// GAU-187: reports to Gauss only follow a full probe, and power-save stretched the 290 s probe
// to 870 s. On minute ticks that put reports 15-16 min apart, past the hub's 15-min line, so
// "Argo reporting to Gauss" flipped and the watchdog kicked a healthy Argo. The capped interval
// keeps each report inside the line with room for one late tick and the tick's own phases.
func TestProbeIntervalKeepsReportsInsideHubBound(t *testing.T) {
	if probeEvery(false) != fullCheckEvery {
		t.Fatalf("normal pace changed: %s", probeEvery(false))
	}
	if got := probeEvery(true); got != maxProbeGap || got <= fullCheckEvery || got+reportSlack > hubStaleAfter {
		t.Fatalf("power-save pace %s: want stretched but within %s - %s", got, hubStaleAfter, reportSlack)
	}
	const gw, mac = "192.168.1.254", "aa"
	for _, c := range []struct {
		name   string
		saving bool
		delay  func(probe int) time.Duration // from the minute tick to the skip check
	}{
		{"normal, fast tick", false, func(int) time.Duration { return 2 * time.Second }},
		{"power-save, fast tick", true, func(int) time.Duration { return 2 * time.Second }},
		{"power-save, slow phases", true, func(int) time.Duration { return 90 * time.Second }},
		{"power-save, fast then slow", true, func(p int) time.Duration { return time.Duration(p%2) * 3 * time.Minute }},
	} {
		t0 := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
		st := State{Class: OK, CheckedAt: t0, Gateway: gw, GatewayMAC: mac}
		probes, maxGap := 0, time.Duration(0)
		for k := 1; k <= 8*60; k++ { // 8 h of minute ticks on battery
			now := t0.Add(time.Duration(k) * time.Minute).Add(c.delay(probes))
			if skipTickSaving(st, gw, mac, now, true, c.saving) {
				continue
			}
			maxGap = max(maxGap, now.Sub(st.CheckedAt))
			st.CheckedAt, probes = now, probes+1
		}
		t.Logf("%s: %d probes in 8 h, longest gap %s", c.name, probes, maxGap)
		if maxGap+time.Minute > hubStaleAfter {
			t.Errorf("%s: longest gap %s leaves no tick of room before the hub's %s", c.name, maxGap, hubStaleAfter)
		}
	}
}

// The Go bound mirrors the hub's (backend/mesh/store.ts MESH_STALE_MS) and the two ops checks
// that read the same line (watchdog on state.json, "Argo reporting to Gauss"). A change there
// must change hubStaleAfter too.
func TestHubStaleBoundMatchesGauss(t *testing.T) {
	store, err := os.ReadFile("../../backend/mesh/store.ts")
	if err != nil {
		t.Skip("backend not next to tools/argo (container build): ", err)
	}
	ops, err := os.ReadFile("../../scripts/ops/gauss-services.sh")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name string
		src  []byte
		re   string
	}{
		{"backend MESH_STALE_MS", store, `export const MESH_STALE_MS = (\d+) \* 60_000;`},
		{"watchdog on state.json", ops, `state/argo/state\.json"\)\n\s*if \[ "\$age" -gt (\d+) \]`},
		{"ops check", ops, `"ok" if m <= (\d+) else "no"\) \+ " Argo reporting to Gauss`},
	} {
		m := regexp.MustCompile(c.re).FindSubmatch(c.src)
		if m == nil {
			t.Errorf("%s: pattern not found; update this test and hubStaleAfter together", c.name)
			continue
		}
		if n, _ := strconv.Atoi(string(m[1])); time.Duration(n)*time.Minute != hubStaleAfter {
			t.Errorf("%s is %d min, hubStaleAfter is %s", c.name, n, hubStaleAfter)
		}
	}
}

// mesh-heal's state file as its writer prints it (KEY=VALUE, one per line; mesh-heal.sh
// save_state). Values here are made up.
const meshHealStateFixture = `fails=0
heals=0
last_heal=1796940302
circuit_until=0
degraded_since=0
uplink_down_since=%s
wifi_cycles="1793248678 1793249337 1793250014"
notified_uplink=1793250686
`

func TestMeshHealUplinkDownSinceIsStrict(t *testing.T) {
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	ago := func(d time.Duration) string { return strconv.FormatInt(now.Add(-d).Unix(), 10) }
	fresh := now.Add(-30 * time.Second)
	for _, c := range []struct {
		name  string
		state string
		mod   time.Time
		want  time.Time
	}{
		{"uplink up", sprintfFixture("0"), fresh, time.Time{}},
		{"down 2 min", sprintfFixture(ago(2 * time.Minute)), fresh, now.Add(-2 * time.Minute)},
		{"down 5 h", sprintfFixture(ago(5 * time.Hour)), fresh, now.Add(-5 * time.Hour)},
		{"mesh-heal stopped: file older than its heartbeat bound", sprintfFixture(ago(2 * time.Minute)), now.Add(-meshHealStaleAfter - time.Second), time.Time{}},
		{"in the future", sprintfFixture(ago(-10 * time.Minute)), fresh, time.Time{}},
		{"not a number", sprintfFixture("12a"), fresh, time.Time{}},
		{"signed", sprintfFixture("+1796940302"), fresh, time.Time{}},
		{"spaces", sprintfFixture(" " + ago(time.Minute)), fresh, time.Time{}},
		{"too long", sprintfFixture("1234567890123"), fresh, time.Time{}},
		{"key missing", "fails=0\nheals=0\n", fresh, time.Time{}},
		{"key twice", sprintfFixture(ago(time.Minute)) + "uplink_down_since=0\n", fresh, time.Time{}},
		{"empty", "", fresh, time.Time{}},
	} {
		if got := uplinkDownSince([]byte(c.state), c.mod, now); !got.Equal(c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
	// The freshness bound is the watchdog's mesh-heal heartbeat bound, not a second literal.
	var maxAge string
	for _, p := range defaultPeers() {
		if p.Label == "uk.lightbound.mesh-heal" {
			maxAge = p.MaxAge
		}
	}
	if d, err := time.ParseDuration(maxAge); err != nil || d != meshHealStaleAfter {
		t.Errorf("mesh-heal heartbeat bound %q vs meshHealStaleAfter %s", maxAge, meshHealStaleAfter)
	}
}

func sprintfFixture(v string) string {
	return strings.Replace(meshHealStateFixture, "%s", v, 1)
}

// GAU-187: a dead uplink behind an unchanged gateway waited for the next full probe (up to
// 4.8 min, 14.5 min in power-save). mesh-heal checks the uplink every minute; once it says
// down, Argo probes on the next tick, once per episode (a probe that agrees turns the class
// blocking, which keeps probing every tick; one that disagrees is not repeated every minute).
func TestTickProbesWhenMeshHealSaysUplinkDown(t *testing.T) {
	const gw, mac = "192.168.1.254", "aa"
	t0 := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		name      string
		checked   time.Duration // Argo's last probe, before t0
		downSince time.Duration // mesh-heal's uplink_down_since, before t0 (0: up)
		saving    bool
		probe     bool
	}{
		{"uplink up, probe not due", 2 * time.Minute, 0, true, false},
		{"down since after Argo's last probe", 3 * time.Minute, time.Minute, true, true},
		{"down since after Argo's last probe, normal pace", 2 * time.Minute, time.Minute, false, true},
		{"Argo already probed during this episode", time.Minute, 3 * time.Minute, true, false},
	} {
		st := State{Class: OK, CheckedAt: t0.Add(-c.checked), Gateway: gw, GatewayMAC: mac}
		var since time.Time
		if c.downSince > 0 {
			since = t0.Add(-c.downSince)
		}
		if got := !skipTickUplink(st, gw, mac, t0, true, c.saving, since); got != c.probe {
			t.Errorf("%s: probe=%v, want %v", c.name, got, c.probe)
		}
	}

	// Timeline: the uplink dies 1 min after a probe; mesh-heal notices on its next minute run.
	st := State{Class: OK, CheckedAt: t0, Gateway: gw, GatewayMAC: mac}
	dies := t0.Add(time.Minute)
	detect := func(useHeal bool) time.Duration {
		for k := 1; k <= 60; k++ {
			now := t0.Add(time.Duration(k) * time.Minute).Add(5 * time.Second)
			var since time.Time
			if useHeal && now.After(dies.Add(time.Minute)) {
				since = dies.Add(time.Minute)
			}
			if !skipTickUplink(st, gw, mac, now, true, true, since) {
				return now.Sub(dies)
			}
		}
		return time.Hour
	}
	without, with := detect(false), detect(true)
	t.Logf("dead uplink seen after %s (was %s without mesh-heal's state)", with, without)
	if with > 2*time.Minute+5*time.Second {
		t.Errorf("dead uplink seen after %s, want within 2 min", with)
	}
}
