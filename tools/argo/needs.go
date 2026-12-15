package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Device needs (GAU-309, Josh 11 Dec 2026: "networking, memory scaling and battery optimisations need
// to be sensed and automated for self healing"). Each guard tick writes one record per device,
// ~/.local/state/gauss-devices/<device>.json (0600, atomic), from the samples the guard already took:
// headroom (demand, swap, cold vs active paging, swap trend and time to the ceiling), power (AC,
// charger watts vs draw, battery %, health), thermal, disk, link, the top memory owners by class
// (never process names), and a list of needs. Each need is an allowlisted code with auto_safe and the
// action a consumer may take: gauss-triage runs only auto_safe actions (mem-guard reap, a heavy-job
// hold, argo fix) and texts Josh once a day for the rest. The record holds no secrets, SSIDs, IPs,
// hostnames or paths. Thresholds live in needs-policy.json (embedded; ~/.config/argo/needs-policy.json
// overrides), never as literals here.

//go:embed needs-policy.json
var needsPolicyJSON []byte

// NeedsPolicy is needs-policy.json.
type NeedsPolicy struct {
	SwapCeilingGB      float64           `json:"swap_ceiling_gb"`
	SwapGrowingGBH     float64           `json:"swap_growing_gb_h"`
	ActivePagingMBMin  float64           `json:"active_paging_mb_min"`
	ShortPagingMBMin   float64           `json:"short_paging_mb_min"`
	SwapFullSoonH      float64           `json:"swap_full_soon_h"`
	SwapTrendH         float64           `json:"swap_trend_h"`
	SwapTrendMinGBH    float64           `json:"swap_trend_min_gb_h"`
	RoomMinGB          float64           `json:"room_min_gb"`
	BatteryLowPct      int               `json:"battery_low_pct"`
	BatteryCriticalPct int               `json:"battery_critical_pct"`
	ChargeNowFloorMin  int               `json:"charge_now_floor_min"`
	HealthServicePct   int               `json:"health_service_pct"`
	ThermalMinPct      int               `json:"thermal_min_pct"`
	DiskLowGB          float64           `json:"disk_low_gb"`
	TopEveryMin        int               `json:"top_every_min"`
	StaleMin           int               `json:"stale_min"`
	HoldTTLMin         int               `json:"hold_ttl_min"`
	TalosRoomGB        float64           `json:"talos_room_gb"`
	CooldownMin        map[string]int    `json:"cooldown_min"`
	Proposed           map[string]string `json:"proposed"`
}

func defaultNeedsPolicy() NeedsPolicy {
	var p NeedsPolicy
	if err := json.Unmarshal(needsPolicyJSON, &p); err != nil {
		panic("needs-policy.json: " + err.Error()) // embedded at build time; a test covers it
	}
	return p
}

// valid keeps an override from switching a rule off by accident (a zero or out-of-range value).
func (p NeedsPolicy) valid() bool {
	pct := func(v int) bool { return v > 0 && v <= 100 }
	if p.SwapCeilingGB <= 0 || p.SwapGrowingGBH <= 0 || p.ActivePagingMBMin <= 0 || p.ShortPagingMBMin < p.ActivePagingMBMin ||
		p.SwapFullSoonH <= 0 || p.SwapTrendH <= 0 || p.SwapTrendMinGBH <= 0 || p.RoomMinGB < 0 || p.DiskLowGB <= 0 ||
		!pct(p.BatteryLowPct) || !pct(p.BatteryCriticalPct) || !pct(p.HealthServicePct) || !pct(p.ThermalMinPct) ||
		p.ChargeNowFloorMin <= 0 || p.TopEveryMin <= 0 || p.StaleMin <= 0 || p.HoldTTLMin <= 0 || p.TalosRoomGB <= 0 {
		return false
	}
	for _, a := range []string{"mem-reap", "hold-heavy", "argo-fix", "notify"} {
		if p.CooldownMin[a] <= 0 {
			return false
		}
	}
	return true
}

func needsPolicyPath() string { return filepath.Join(configDir(), "needs-policy.json") }

// loadNeedsPolicy is the embedded policy with the file's keys on top. A file that doesn't parse or
// sets a value out of range is ignored as a whole (the defaults stay; nothing switches off).
func loadNeedsPolicy(path string) NeedsPolicy {
	def := defaultNeedsPolicy()
	b, err := os.ReadFile(path)
	if err != nil {
		return def
	}
	p := defaultNeedsPolicy()
	cd := p.CooldownMin
	p.CooldownMin = nil
	if json.Unmarshal(b, &p) != nil {
		return def
	}
	for k, v := range p.CooldownMin {
		cd[k] = v
	}
	p.CooldownMin = cd
	if !p.valid() {
		return def
	}
	return p
}

// Allowlisted codes and actions; gauss-triage carries the same lists and refuses anything else.
var needCodes = map[string]bool{"ok": true, "hold-heavy-memory": true, "reap-idle": true, "swap-full-soon": true,
	"defer-until-ac": true, "charge-now": true, "battery-service": true, "hot": true, "disk-low": true,
	"link-down": true, "link-down-alt": true, "link-relay": true}

var needActions = map[string]bool{"none": true, "mem-reap": true, "hold-heavy": true, "argo-fix": true, "josh": true}

// Need is one thing the device needs now.
type Need struct {
	Code        string `json:"code"`
	Level       string `json:"level"` // block | risk | warn | watch | info
	AutoSafe    bool   `json:"auto_safe"`
	Action      string `json:"action"`         // what a consumer may do: none (record), mem-reap, hold-heavy, argo-fix, josh
	Kind        string `json:"kind,omitempty"` // for hold-heavy: memory | power | thermal
	CooldownMin int    `json:"cooldown_min,omitempty"`
	Why         string `json:"why"`
}

var needRank = map[string]int{"block": 5, "risk": 4, "warn": 3, "watch": 2, "info": 1}

type NeedsHeadroom struct {
	Pressure     string  `json:"pressure"`
	RAMGB        float64 `json:"ram_gb"`
	DemandGB     float64 `json:"demand_gb,omitempty"`
	AvailGB      float64 `json:"avail_gb,omitempty"`
	RoomGB       float64 `json:"room_gb"` // RAM left for new work after the reserve (the guard's headroom)
	SwapGB       float64 `json:"swap_gb"`
	SwapState    string  `json:"swap_state"` // cold (in swap, not paging) | active (paging) | none
	PagingMBMin  float64 `json:"paging_mb_min"`
	SwapRiseGB   float64 `json:"swap_rise_1h_gb"`
	SwapTrendGBH float64 `json:"swap_trend_gb_h"`
	SwapCeilGB   float64 `json:"swap_ceiling_gb"`
	SwapEtaH     float64 `json:"swap_eta_h"` // hours to the ceiling at the trend; 0 at or over it; -1 not rising
}

type NeedsPower struct {
	OnAC          bool    `json:"on_ac"`
	Charging      bool    `json:"charging"`
	BatteryPct    int     `json:"battery_pct"` // -1 no battery
	ChargerW      float64 `json:"charger_w,omitempty"`
	DrawW         float64 `json:"draw_w,omitempty"`
	ChargerBehind bool    `json:"charger_behind"`
	HealthPct     int     `json:"health_pct,omitempty"`
	Cycles        int     `json:"cycles,omitempty"`
	MinToFloor    int     `json:"min_to_floor"`
	PowerSave     bool    `json:"power_save"`
}

type NeedsLink struct {
	Class      string `json:"class"`
	Up         bool   `json:"up"`
	Outages24h int    `json:"outages_24h"`
	Path       string `json:"path,omitempty"` // direct | relay, from the last tailnet check
	Via        string `json:"via,omitempty"`  // usb | wifi | ethernet | other
	LowSignal  bool   `json:"low_signal"`
}

// DeviceNeeds is the record.
type DeviceNeeds struct {
	V          int           `json:"v"`
	Device     string        `json:"device"`
	Source     string        `json:"source"` // local (written here by argo) | hub (mirrored by gauss-triage)
	At         time.Time     `json:"at"`
	Headroom   NeedsHeadroom `json:"headroom"`
	Power      NeedsPower    `json:"power"`
	ThermalPct int           `json:"thermal_pct,omitempty"` // CPU speed limit, 100 = not throttled
	DiskGB     float64       `json:"disk_gb"`
	Link       NeedsLink     `json:"link"`
	Top        []string      `json:"top,omitempty"` // memory owners by class, biggest first
	Admission  string        `json:"admission,omitempty"`
	Needs      []Need        `json:"needs"`
	Policy     NeedsConsumer `json:"policy"`
}

// NeedsConsumer is the part of the policy the consumers (gauss-triage, claude-heavy, the status
// lines) need, so they read one record and never re-derive thresholds.
type NeedsConsumer struct {
	StaleMin    int      `json:"stale_min"`
	HoldTTLMin  int      `json:"hold_ttl_min"`
	TalosRoomGB float64  `json:"talos_room_gb"`
	NotifyMin   int      `json:"notify_every_min"`
	Proposed    []string `json:"proposed,omitempty"`
}

// NeedsInput is everything buildNeeds reads; the tick fills it, tests fake it.
type NeedsInput struct {
	Now        time.Time
	Device     string
	Cur        Sample
	A          Assessment
	Hist       []Sample
	Link       State
	Outages24h int
	Top        []string
	PowerSave  bool
	Admission  string
	Policy     NeedsPolicy
}

// swapTrend is the least-squares swap growth in GB/h over the last window (0 with under an hour of data).
func swapTrend(hist []Sample, cur Sample, window time.Duration) float64 {
	pts := append(recent(hist, cur.At, window), cur)
	var first, last time.Time
	var n, sx, sy, sxx, sxy float64
	for _, s := range pts {
		if s.At.IsZero() || s.At.After(cur.At) {
			continue
		}
		if first.IsZero() || s.At.Before(first) {
			first = s.At
		}
		if s.At.After(last) {
			last = s.At
		}
		x := cur.At.Sub(s.At).Hours() * -1
		n++
		sx += x
		sy += s.SwapGB
		sxx += x * x
		sxy += x * s.SwapGB
	}
	if n < 2 || last.Sub(first) < time.Hour {
		return 0
	}
	d := n*sxx - sx*sx
	if d == 0 {
		return 0
	}
	return (n*sxy - sx*sy) / d
}

func buildNeeds(in NeedsInput) DeviceNeeds {
	p := in.Policy
	cur, a := in.Cur, in.A
	n := DeviceNeeds{V: 1, Device: in.Device, Source: "local", At: in.Now, DiskGB: round1(cur.DiskGB),
		ThermalPct: cur.SpeedPct, Top: in.Top, Admission: in.Admission}
	add := func(code, level string, auto bool, action, kind, why string) {
		cd := 0
		switch action {
		case "mem-reap", "hold-heavy", "argo-fix":
			cd = p.CooldownMin[action]
		case "josh":
			cd = p.CooldownMin["notify"]
		}
		n.Needs = append(n.Needs, Need{Code: code, Level: level, AutoSafe: auto, Action: action, Kind: kind, CooldownMin: cd, Why: why})
	}

	// Memory: cold swap (pages parked on disk, nothing paging) is not a shortage; active paging is.
	trend := swapTrend(in.Hist, cur, time.Duration(p.SwapTrendH*float64(time.Hour)))
	h := NeedsHeadroom{Pressure: orDash(cur.Pressure), RAMGB: cur.RAMGB, DemandGB: round1(cur.DemandGB), AvailGB: round1(cur.AvailGB),
		RoomGB: round1(a.HeadroomGB), SwapGB: round1(cur.SwapGB), PagingMBMin: round1(max(a.PagingMBMin, 0)),
		SwapRiseGB: round1(a.SwapRiseGB), SwapTrendGBH: round1(trend*100) / 100, SwapCeilGB: p.SwapCeilingGB, SwapEtaH: -1}
	switch {
	case a.PagingMBMin >= p.ActivePagingMBMin:
		h.SwapState = "active"
	case cur.SwapGB >= 0.1:
		h.SwapState = "cold"
	default:
		h.SwapState = "none"
	}
	if cur.SwapGB >= p.SwapCeilingGB {
		h.SwapEtaH = 0
	} else if trend >= p.SwapTrendMinGBH {
		h.SwapEtaH = round1((p.SwapCeilingGB - cur.SwapGB) / trend)
	}
	n.Headroom = h
	switch {
	case cur.Pressure == "critical":
		add("hold-heavy-memory", "block", true, "hold-heavy", "memory", "memory pressure is critical")
	case a.PagingMBMin >= p.ActivePagingMBMin:
		add("hold-heavy-memory", "risk", true, "hold-heavy", "memory", fmt.Sprintf("swapping out %.0f MB/min (active from %.0f)", a.PagingMBMin, p.ActivePagingMBMin))
	case cur.SwapGB >= p.SwapCeilingGB && a.SwapRiseGB >= p.SwapGrowingGBH:
		add("hold-heavy-memory", "risk", true, "hold-heavy", "memory", fmt.Sprintf("swap %.1f GB over the %.0f GB ceiling and still growing (+%.1f GB in 1 h)", cur.SwapGB, p.SwapCeilingGB, a.SwapRiseGB))
	}
	if cur.Pressure == "critical" || a.PagingMBMin >= p.ShortPagingMBMin || (cur.RAMGB > 0 && a.HeadroomGB < p.RoomMinGB) {
		add("reap-idle", "warn", true, "mem-reap", "", fmt.Sprintf("%.1f GB room for new work; reap orphaned Claude spares", a.HeadroomGB))
	}
	if h.SwapEtaH > 0 && h.SwapEtaH < p.SwapFullSoonH {
		top := ""
		if len(in.Top) > 0 {
			top = " Biggest: " + in.Top[0] + "."
		}
		add("swap-full-soon", "warn", false, "josh", "", fmt.Sprintf("swap %.1f GB grows %.2f GB/h: the %.0f GB ceiling in about %.1f h.%s The Apple Intelligence service restart needs root (Josh).",
			cur.SwapGB, trend, p.SwapCeilingGB, h.SwapEtaH, top))
	}

	// Power.
	pw := NeedsPower{OnAC: true, BatteryPct: -1, MinToFloor: a.MinToFloor, ChargerBehind: a.ChargerBehind, PowerSave: in.PowerSave}
	if b := cur.Batt; b != nil && b.Present {
		pw.OnAC, pw.Charging, pw.BatteryPct, pw.HealthPct, pw.Cycles = b.OnAC, b.Charging, b.Pct, b.HealthPct, b.Cycles
		pw.ChargerW, pw.DrawW = b.AdapterW, b.SystemW
		if b.Adapter != nil && b.Adapter.Watts > 0 {
			pw.ChargerW = b.Adapter.Watts
		}
		watts := "no charger"
		if b.OnAC {
			watts = fmt.Sprintf("charger %.0f W", pw.ChargerW)
			if pw.DrawW > 0 {
				watts += fmt.Sprintf(" vs %.0f W draw", pw.DrawW)
			}
		}
		switch {
		case !b.OnAC && b.Pct < p.BatteryLowPct:
			add("defer-until-ac", "risk", true, "hold-heavy", "power", fmt.Sprintf("on battery at %d%% (under %d%%): heavy work waits for AC or Talos", b.Pct, p.BatteryLowPct))
		case a.ChargerBehind:
			add("defer-until-ac", "risk", true, "hold-heavy", "power", fmt.Sprintf("%s: the charger can't keep up, battery %d%%", watts, b.Pct))
		}
		if (!b.OnAC && b.Pct <= p.BatteryCriticalPct) || (a.ChargerBehind && a.MinToFloor >= 0 && a.MinToFloor < p.ChargeNowFloorMin) {
			add("charge-now", "warn", false, "josh", "", fmt.Sprintf("battery %d%%, %s: plug in a 30 W+ USB-C charger", b.Pct, watts))
		}
		if b.HealthPct > 0 && b.HealthPct < p.HealthServicePct {
			add("battery-service", "info", false, "josh", "", fmt.Sprintf("battery holds %d%% of its design capacity after %d cycles", b.HealthPct, b.Cycles))
		}
	}
	n.Power = pw

	if cur.SpeedPct > 0 && cur.SpeedPct < p.ThermalMinPct {
		add("hot", "risk", true, "hold-heavy", "thermal", fmt.Sprintf("CPU limited to %d%% by heat", cur.SpeedPct))
	}
	if cur.DiskGB > 0 && cur.DiskGB < p.DiskLowGB {
		add("disk-low", "warn", false, "josh", "", fmt.Sprintf("%.1f GB free on disk (under %.0f GB)", cur.DiskGB, p.DiskLowGB))
	}

	// Link: Argo's own remediation stays in Argo; the consumer may only ask it to run now.
	l := NeedsLink{Class: string(in.Link.Class), Up: true, Outages24h: in.Outages24h, Via: in.Link.Via, LowSignal: in.Link.Low.On}
	switch in.Link.Class {
	case Offline, PortBlock, Captive:
		l.Up = false
	case "":
		l.Class = "-"
	}
	if sw := in.Link.Switch; sw != nil && (sw.Tailnet.Via == "direct" || sw.Tailnet.Via == "relay") {
		l.Path = sw.Tailnet.Via
	}
	n.Link = l
	switch {
	case !l.Up && in.Link.Advice != "":
		add("link-down-alt", "risk", true, "argo-fix", "", fmt.Sprintf("link %s with a known alternative: run Argo's fix ladder now", l.Class))
	case !l.Up:
		add("link-down", "risk", true, "none", "", fmt.Sprintf("link %s; no known alternative (recorded)", l.Class))
	case l.Path == "relay":
		add("link-relay", "info", true, "none", "", "tailnet path is relay-only (recorded)")
	}

	if len(n.Needs) == 0 {
		add("ok", "info", true, "none", "", "nothing needed")
	}
	sort.SliceStable(n.Needs, func(i, j int) bool { return needRank[n.Needs[i].Level] > needRank[n.Needs[j].Level] })
	n.Policy = NeedsConsumer{StaleMin: p.StaleMin, HoldTTLMin: p.HoldTTLMin, TalosRoomGB: p.TalosRoomGB, NotifyMin: p.CooldownMin["notify"]}
	for k := range p.Proposed {
		n.Policy.Proposed = append(n.Policy.Proposed, k)
	}
	sort.Strings(n.Policy.Proposed)
	return n
}

var needsNameBad = regexp.MustCompile(`[^a-z0-9]+`)

// needsDeviceName turns a display name into a file-safe slug: [a-z0-9-], at most 32, "" if nothing is left.
func needsDeviceName(s string) string {
	s = strings.Trim(needsNameBad.ReplaceAllString(strings.ToLower(s), "-"), "-")
	if len(s) > 32 {
		s = strings.Trim(s[:32], "-")
	}
	return s
}

func needsDir() string { return filepath.Join(home(), ".local/state/gauss-devices") }

// writeNeeds writes <dir>/<device>.json atomically, 0600 in a 0700 directory.
func writeNeeds(dir string, n DeviceNeeds) error {
	name := needsDeviceName(n.Device)
	if name == "" || name != n.Device {
		return errors.New("needs: device name is not a safe slug")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0o700)
	b, err := json.MarshalIndent(n, "", " ")
	if err != nil {
		return err
	}
	f := filepath.Join(dir, name+".json")
	if err := os.WriteFile(f+".tmp", b, 0o600); err != nil {
		return err
	}
	return os.Rename(f+".tmp", f)
}

func readNeeds(dir, device string) (DeviceNeeds, bool) {
	var n DeviceNeeds
	b, err := os.ReadFile(filepath.Join(dir, device+".json"))
	if err != nil || json.Unmarshal(b, &n) != nil {
		return DeviceNeeds{}, false
	}
	return n, true
}

// needsTop names the biggest memory owners by class. ps runs at most every top_every_min; in
// between, the last record's list is reused, so the minute tick stays cheap.
func needsTop(dir, device string, now time.Time, p NeedsPolicy, users func() []Group) []string {
	if prev, ok := readNeeds(dir, device); ok && len(prev.Top) > 0 && now.Sub(prev.At) >= 0 &&
		now.Sub(prev.At) < time.Duration(p.TopEveryMin)*time.Minute {
		return prev.Top
	}
	var top []string
	for _, g := range users() {
		if g.Name == "os" || g.GB < 0.1 {
			continue
		}
		top = append(top, g.Name)
		if len(top) == 3 {
			break
		}
	}
	return top
}

// needsTick writes this device's record; called from guardTick after the guard step.
func needsTick(ctx context.Context, s Store, cfg Config, cur Sample, a Assessment, now time.Time) {
	device := needsDeviceName(cfg.Device)
	if device == "" {
		h, _ := os.Hostname()
		device = needsDeviceName(strings.SplitN(h, ".", 2)[0])
	}
	if device == "" {
		return
	}
	dir, p := needsDir(), loadNeedsPolicy(needsPolicyPath())
	st := s.Load()
	in := NeedsInput{Now: now.UTC().Truncate(time.Second), Device: device, Cur: cur, A: a, Hist: s.guardHistory(), Link: st,
		Outages24h: linkStats(s.Incidents(), time.Time{}, now, 24*time.Hour).Outages,
		Top:        needsTop(dir, device, now, p, func() []Group { return memoryUsers(ctx) }),
		PowerSave:  s.loadPowerSave().On, Admission: s.loadGuard().Scale.Admission, Policy: p}
	_ = writeNeeds(dir, buildNeeds(in))
}
