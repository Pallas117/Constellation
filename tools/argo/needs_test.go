package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// pathLike finds a file path in human text ("MB/min" and "GB/h" are units, not paths).
var pathLike = regexp.MustCompile(`(^|\s)(~|\.{1,2})?/|\\|\.app\b|/Users/|/home/`)

var needsNow = time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)

func needsBase() NeedsInput {
	return NeedsInput{
		Now:    needsNow,
		Device: "judith",
		Cur: Sample{At: needsNow, Pressure: "normal", RAMGB: 8, DemandGB: 6, SwapGB: 1, DiskGB: 40, SpeedPct: 100,
			Batt: &Battery{Present: true, Pct: 80, OnAC: true, Charging: true, AdapterW: 30, HealthPct: 90, Cycles: 100}},
		A:      Assessment{HeadroomGB: 2.5, PagingMBMin: 0, MinToFloor: -1},
		Link:   State{Class: OK},
		Policy: defaultNeedsPolicy(),
	}
}

func needCodeList(n DeviceNeeds) string {
	var c []string
	for _, x := range n.Needs {
		c = append(c, x.Code)
	}
	return strings.Join(c, ",")
}

func findNeed(n DeviceNeeds, code string) (Need, bool) {
	for _, x := range n.Needs {
		if x.Code == code {
			return x, true
		}
	}
	return Need{}, false
}

func TestNeedsPolicyDefaultsAndProposed(t *testing.T) {
	p := defaultNeedsPolicy()
	if p.SwapCeilingGB != 4 || p.ActivePagingMBMin <= 0 || p.SwapFullSoonH <= 0 || p.BatteryLowPct <= 0 {
		t.Fatalf("embedded policy not loaded: %+v", p)
	}
	for _, k := range []string{"active_paging_mb_min", "swap_full_soon_h", "swap_ceiling_gb"} {
		if !strings.Contains(p.Proposed[k], "PROPOSED") {
			t.Errorf("%s must be marked PROPOSED for Josh, got %q", k, p.Proposed[k])
		}
	}
	for _, a := range []string{"mem-reap", "hold-heavy", "argo-fix", "notify"} {
		if p.CooldownMin[a] <= 0 {
			t.Errorf("cooldown for %s missing", a)
		}
	}
}

func TestNeedsPolicyOverride(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "needs-policy.json")
	if err := os.WriteFile(f, []byte(`{"battery_low_pct": 45, "cooldown_min": {"mem-reap": 90}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	p := loadNeedsPolicy(f)
	if p.BatteryLowPct != 45 || p.CooldownMin["mem-reap"] != 90 {
		t.Fatalf("override not applied: %+v", p)
	}
	if p.SwapCeilingGB != 4 || p.CooldownMin["argo-fix"] <= 0 {
		t.Fatalf("override dropped defaults: %+v", p)
	}
	// A broken or out-of-range file falls back to the defaults, never to zero thresholds.
	_ = os.WriteFile(f, []byte(`{"battery_low_pct": 500}`), 0o600)
	if p := loadNeedsPolicy(f); p.BatteryLowPct != defaultNeedsPolicy().BatteryLowPct {
		t.Fatalf("out-of-range override accepted: %d", p.BatteryLowPct)
	}
	_ = os.WriteFile(f, []byte(`{not json`), 0o600)
	if p := loadNeedsPolicy(f); p.BatteryLowPct != defaultNeedsPolicy().BatteryLowPct {
		t.Fatal("broken file not ignored")
	}
	if p := loadNeedsPolicy(filepath.Join(dir, "missing.json")); p.SwapCeilingGB != 4 {
		t.Fatal("missing file must give defaults")
	}
}

func TestBuildNeeds(t *testing.T) {
	cases := []struct {
		name  string
		edit  func(*NeedsInput)
		want  []string // codes that must be present
		not   []string // codes that must be absent
		check func(*testing.T, DeviceNeeds)
	}{
		{name: "healthy", want: []string{"ok"}, check: func(t *testing.T, n DeviceNeeds) {
			if len(n.Needs) != 1 || !n.Needs[0].AutoSafe || n.Needs[0].Action != "none" {
				t.Fatalf("ok need: %+v", n.Needs)
			}
			if n.Headroom.SwapState != "cold" {
				t.Errorf("1 GB swap, no paging: want cold, got %s", n.Headroom.SwapState)
			}
		}},
		{name: "cold swap over ceiling, calm: recorded, not held",
			edit: func(in *NeedsInput) { in.Cur.SwapGB = 6.1; in.A.SwapRiseGB = 0.05 },
			want: []string{"ok"}, not: []string{"hold-heavy-memory"},
			check: func(t *testing.T, n DeviceNeeds) {
				if n.Headroom.SwapState != "cold" || n.Headroom.SwapEtaH != 0 {
					t.Fatalf("headroom: %+v", n.Headroom)
				}
			}},
		{name: "active paging holds heavy work",
			edit: func(in *NeedsInput) { in.Cur.SwapGB = 2; in.A.PagingMBMin = 40 },
			want: []string{"hold-heavy-memory"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "hold-heavy-memory")
				if !x.AutoSafe || x.Action != "hold-heavy" || x.Kind != "memory" || x.CooldownMin <= 0 {
					t.Fatalf("hold need: %+v", x)
				}
				if n.Headroom.SwapState != "active" {
					t.Fatalf("want active, got %s", n.Headroom.SwapState)
				}
			}},
		{name: "swap over ceiling and still growing holds",
			edit: func(in *NeedsInput) { in.Cur.SwapGB = 4.5; in.A.SwapRiseGB = 0.6 },
			want: []string{"hold-heavy-memory"}},
		{name: "critical pressure holds and reaps",
			edit: func(in *NeedsInput) { in.Cur.Pressure = "critical" },
			want: []string{"hold-heavy-memory", "reap-idle"}},
		{name: "little room reaps idle spares",
			edit: func(in *NeedsInput) { in.A.HeadroomGB = 0.3 },
			want: []string{"reap-idle"}, not: []string{"hold-heavy-memory"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "reap-idle")
				if !x.AutoSafe || x.Action != "mem-reap" {
					t.Fatalf("reap need: %+v", x)
				}
			}},
		{name: "swap trend reaches the ceiling soon",
			edit: func(in *NeedsInput) {
				in.Cur.SwapGB = 3.0
				for i := 6; i >= 1; i-- { // +0.5 GB/h for 6 h
					in.Hist = append(in.Hist, Sample{At: needsNow.Add(-time.Duration(i) * time.Hour), SwapGB: 3.0 - 0.5*float64(i)})
				}
			},
			want: []string{"swap-full-soon"},
			check: func(t *testing.T, n DeviceNeeds) {
				if n.Headroom.SwapTrendGBH < 0.45 || n.Headroom.SwapTrendGBH > 0.55 || n.Headroom.SwapEtaH < 1.9 || n.Headroom.SwapEtaH > 2.1 {
					t.Fatalf("trend/eta: %+v", n.Headroom)
				}
				x, _ := findNeed(n, "swap-full-soon")
				if x.AutoSafe || x.Action != "josh" || x.Level != "warn" {
					t.Fatalf("swap-full-soon must go to Josh: %+v", x)
				}
			}},
		{name: "flat swap has no eta",
			edit: func(in *NeedsInput) {
				for i := 6; i >= 1; i-- {
					in.Hist = append(in.Hist, Sample{At: needsNow.Add(-time.Duration(i) * time.Hour), SwapGB: 1})
				}
			},
			not: []string{"swap-full-soon"},
			check: func(t *testing.T, n DeviceNeeds) {
				if n.Headroom.SwapEtaH != -1 {
					t.Fatalf("eta %v", n.Headroom.SwapEtaH)
				}
			}},
		{name: "on battery below threshold defers heavy work",
			edit: func(in *NeedsInput) { in.Cur.Batt.OnAC = false; in.Cur.Batt.Charging = false; in.Cur.Batt.Pct = 25 },
			want: []string{"defer-until-ac"}, not: []string{"charge-now"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "defer-until-ac")
				if !x.AutoSafe || x.Action != "hold-heavy" || x.Kind != "power" {
					t.Fatalf("defer need: %+v", x)
				}
			}},
		{name: "charger behind the draw defers and names the watts",
			edit: func(in *NeedsInput) {
				in.Cur.Batt.Charging = false
				in.Cur.Batt.AdapterW = 8
				in.Cur.Batt.SystemW = 14
				in.A.ChargerBehind = true
				in.A.MinToFloor = 300
			},
			want: []string{"defer-until-ac"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "defer-until-ac")
				if !strings.Contains(x.Why, "8 W") {
					t.Fatalf("why must name the watts: %q", x.Why)
				}
				if !n.Power.ChargerBehind || n.Power.ChargerW != 8 || n.Power.DrawW != 14 {
					t.Fatalf("power: %+v", n.Power)
				}
			}},
		{name: "critical battery asks Josh to charge",
			edit: func(in *NeedsInput) { in.Cur.Batt.OnAC = false; in.Cur.Batt.Pct = 12 },
			want: []string{"defer-until-ac", "charge-now"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "charge-now")
				if x.AutoSafe || x.Action != "josh" {
					t.Fatalf("charge-now: %+v", x)
				}
			}},
		{name: "worn battery goes to the digest",
			edit: func(in *NeedsInput) { in.Cur.Batt.HealthPct = 64 },
			want: []string{"battery-service"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "battery-service")
				if x.AutoSafe || x.Level != "info" {
					t.Fatalf("battery-service: %+v", x)
				}
			}},
		{name: "throttled CPU holds heavy work",
			edit: func(in *NeedsInput) { in.Cur.SpeedPct = 60 },
			want: []string{"hot"}},
		{name: "low disk goes to Josh",
			edit: func(in *NeedsInput) { in.Cur.DiskGB = 5 },
			want: []string{"disk-low"}},
		{name: "link down with an alternative runs argo fix",
			edit: func(in *NeedsInput) { in.Link.Class = Offline; in.Link.Advice = "use the iPhone over USB" },
			want: []string{"link-down-alt"}, not: []string{"link-down"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "link-down-alt")
				if !x.AutoSafe || x.Action != "argo-fix" {
					t.Fatalf("link-down-alt: %+v", x)
				}
				if n.Link.Up {
					t.Fatal("link must be down")
				}
				b, _ := json.Marshal(n)
				if strings.Contains(string(b), "iPhone over USB") {
					t.Fatal("advice text must not leak into the record")
				}
			}},
		{name: "link down without an alternative is only recorded",
			edit: func(in *NeedsInput) { in.Link.Class = PortBlock },
			want: []string{"link-down"},
			check: func(t *testing.T, n DeviceNeeds) {
				x, _ := findNeed(n, "link-down")
				if !x.AutoSafe || x.Action != "none" {
					t.Fatalf("link-down: %+v", x)
				}
			}},
		{name: "relay-only path is recorded",
			edit: func(in *NeedsInput) {
				in.Link.Switch = &SwitchInfo{Tailnet: TailnetCheck{Via: "relay", Ms: 111}}
				in.Outages24h = 3
			},
			want: []string{"link-relay"},
			check: func(t *testing.T, n DeviceNeeds) {
				if n.Link.Path != "relay" || n.Link.Outages24h != 3 {
					t.Fatalf("link: %+v", n.Link)
				}
				x, _ := findNeed(n, "link-relay")
				if x.Action != "none" || !x.AutoSafe {
					t.Fatalf("link-relay: %+v", x)
				}
			}},
		{name: "no battery (desktop or VPS)",
			edit: func(in *NeedsInput) { in.Cur.Batt = nil },
			want: []string{"ok"},
			check: func(t *testing.T, n DeviceNeeds) {
				if !n.Power.OnAC || n.Power.BatteryPct != -1 {
					t.Fatalf("power: %+v", n.Power)
				}
			}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := needsBase()
			b := *in.Cur.Batt
			in.Cur.Batt = &b
			if c.edit != nil {
				c.edit(&in)
			}
			n := buildNeeds(in)
			got := "," + needCodeList(n) + ","
			for _, w := range c.want {
				if !strings.Contains(got, ","+w+",") {
					t.Errorf("want %s in %s", w, got)
				}
			}
			for _, w := range c.not {
				if strings.Contains(got, ","+w+",") {
					t.Errorf("did not want %s in %s", w, got)
				}
			}
			for _, x := range n.Needs {
				if !needCodes[x.Code] || !needActions[x.Action] {
					t.Errorf("need outside the allowlist: %+v", x)
				}
				if pathLike.MatchString(x.Why) || strings.Contains(x.Why, "ts.net") {
					t.Errorf("why carries a path or host: %q", x.Why)
				}
			}
			if n.V != 1 || n.Device != "judith" || n.Source != "local" || !n.At.Equal(needsNow) {
				t.Errorf("header: %+v", n)
			}
			if c.check != nil {
				c.check(t, n)
			}
		})
	}
}

func TestNeedsOrderWorstFirst(t *testing.T) {
	in := needsBase()
	in.Cur.Pressure = "critical"
	in.Cur.Batt.HealthPct = 50
	n := buildNeeds(in)
	if n.Needs[0].Code != "hold-heavy-memory" || n.Needs[len(n.Needs)-1].Code != "battery-service" {
		t.Fatalf("order: %s", needCodeList(n))
	}
}

func TestNeedsDeviceName(t *testing.T) {
	for in, want := range map[string]string{
		"judith":                "judith",
		"Judith's MacBook":      "judith-s-macbook",
		"../../etc/passwd":      "etc-passwd",
		"":                      "",
		"..":                    "",
		strings.Repeat("a", 80): strings.Repeat("a", 32),
	} {
		if got := needsDeviceName(in); got != want {
			t.Errorf("needsDeviceName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestWriteNeedsAtomic0600(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "gauss-devices")
	n := buildNeeds(needsBase())
	if err := writeNeeds(dir, n); err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(dir, "judith.json")
	st, err := os.Stat(f)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode().Perm())
	}
	if d, _ := os.Stat(dir); d.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode %v", d.Mode().Perm())
	}
	var back DeviceNeeds
	b, _ := os.ReadFile(f)
	if err := json.Unmarshal(b, &back); err != nil || back.Device != "judith" || len(back.Needs) == 0 {
		t.Fatalf("round trip: %v %+v", err, back)
	}
	if _, err := os.Stat(f + ".tmp"); !os.IsNotExist(err) {
		t.Fatal("temp file left behind")
	}
	n.Device = ""
	if err := writeNeeds(dir, n); err == nil {
		t.Fatal("an empty device name must not write")
	}
}

func TestNeedsTopReuse(t *testing.T) {
	dir := t.TempDir()
	calls := 0
	users := func() []Group {
		calls++
		return []Group{{"os", 3}, {"browser", 2.1}, {"claude app", 1.2}, {"chat", 0.5}, {"dev tools", 0.4}}
	}
	in := needsBase()
	in.Top = needsTop(dir, "judith", needsNow, in.Policy, users)
	if calls != 1 || strings.Join(in.Top, ",") != "browser,claude app,chat" {
		t.Fatalf("top %v calls %d", in.Top, calls)
	}
	if err := writeNeeds(dir, buildNeeds(in)); err != nil {
		t.Fatal(err)
	}
	if got := needsTop(dir, "judith", needsNow.Add(5*time.Minute), in.Policy, users); calls != 1 || len(got) != 3 {
		t.Fatalf("fresh record must be reused: calls %d top %v", calls, got)
	}
	if needsTop(dir, "judith", needsNow.Add(time.Hour), in.Policy, users); calls != 2 {
		t.Fatalf("stale record must re-read ps: calls %d", calls)
	}
}
