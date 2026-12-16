package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Store owns everything Argo writes. Paths are injectable for tests.
type Store struct {
	Dir string // ~/.local/state/argo
}

func DefaultStore() Store { return Store{Dir: filepath.Join(home(), ".local/state/argo")} }

func (s Store) path(name string) string { return filepath.Join(s.Dir, name) }

// State is the loop's memory between ticks. Breaker and backoff numbers
// mirror mesh-heal: 4 attempts, 60s·2^(n-1) capped at 15 min, 30 min open.
type State struct {
	ShieldOn           bool      `json:"shield_on,omitempty"`            // Argo turned WARP on for untrusted Wi-Fi (shield.go)
	PublicIP           string    `json:"public_ip,omitempty"`            // last tick's public IP, for the network watch
	ShieldPrevMode     string    `json:"shield_prev_mode,omitempty"`     // WARP mode to put back ("" = Argo left the mode alone)
	ShieldWasConnected bool      `json:"shield_was_connected,omitempty"` // WARP was already connected: leave it connected
	Class              Class     `json:"class"`
	Reason             string    `json:"reason"`
	Fingerprint        string    `json:"fingerprint"`
	Loc                string    `json:"loc,omitempty"`
	CheckedAt          time.Time `json:"checked_at"`
	IncidentAt         time.Time `json:"incident_at,omitempty"`
	OfflineTold        bool      `json:"offline_told,omitempty"` // this outage was texted through the iPhone relay (GAU-233)
	WiFiSteps          int       `json:"wifi_steps,omitempty"`   // Wi-Fi join/restart steps tried in this outage (GAU-234)
	JoinTried          []string  `json:"join_tried,omitempty"`   // networks joined in this outage, oldest first: hashes, never names
	EarlyJoins         int       `json:"early_joins,omitempty"`  // joins made ahead of the back-off in this outage (joinnext.go)
	Attempts           int       `json:"attempts"`
	LastFixAt          time.Time `json:"last_fix_at,omitempty"`
	LastFix            string    `json:"last_fix,omitempty"`
	BreakerUntil       time.Time `json:"breaker_until,omitempty"`
	// LastSummaryAt is when the weekly iMessage summary was last sent.
	LastSummaryAt time.Time      `json:"last_summary_at,omitempty"`
	Networks      map[string]Net `json:"networks,omitempty"` // fingerprint → what worked there
	Tailscale     Tailscale      `json:"tailscale"`
	Gateway       string         `json:"gateway,omitempty"`
	GatewayMAC    string         `json:"gateway_mac,omitempty"`
	Net           NetScore       `json:"net"`              // privacy, speed and signal at the last check (netscore.go)
	Switch        *SwitchInfo    `json:"switch,omitempty"` // last network change or recovery and the tailnet's answer (tailnet.go)
	Low           LowSignal      `json:"low,omitempty"`    // low-signal verdict with hysteresis (lowsignal.go)
	Via           string         `json:"via,omitempty"`    // link the last probe used: usb, wifi, ethernet, other (wiredlink.go)
	Advice        string         `json:"advice,omitempty"` // suggested link switch; Argo never changes settings itself
	Clock         ClockVerdict   `json:"clock,omitempty"`  // clock cross-check (timeintegrity.go)
	// IncidentFP is the network the open incident belongs to; Notified says whether
	// it was announced yet, NotifyDue when it will be if this network's usual
	// recovery time passes first (loop.go).
	IncidentFP string    `json:"incident_fp,omitempty"`
	Notified   bool      `json:"notified,omitempty"`
	NotifyDue  time.Time `json:"notify_due,omitempty"`
}

// Net remembers which fix resolved each class on one network, and how long
// that class took to clear by itself there (seconds, newest last), so Argo
// can tell a blip this network always has from something new.
type Net struct {
	FirstSeen time.Time        `json:"first_seen"`
	Fixes     map[Class]string `json:"fixes,omitempty"`
	Recover   map[Class][]int  `json:"recover,omitempty"`
	// Wi-Fi shield: leave WARP off on this network (it broke things, or you turned it off), and
	// the "WARP is in proxy mode" advice was already sent here.
	NoShield      bool `json:"no_shield,omitempty"`
	ShieldAdvised bool `json:"shield_advised,omitempty"`
	// Network watch (neighbours.go): devices seen, the last spoofing sign, inbound connections told.
	Devices     int                  `json:"devices,omitempty"`
	SuspectAt   time.Time            `json:"suspect_at,omitempty"`
	SeenInbound map[string]time.Time `json:"seen_inbound,omitempty"`
	// BlockedHosts: host:port this network could not reach while others worked (`argo reach`,
	// reach.go), with when it was last seen; cleared when it answers, capped and expiring.
	BlockedHosts map[string]time.Time `json:"blocked_hosts,omitempty"`
	// PrivateDNS: the nearest encrypted resolver measured on this network (privdns.go), a provider id.
	PrivateDNS string `json:"private_dns,omitempty"`
}

const (
	keepRecoveries    = 20
	minRecoverSamples = 3
	quietMax          = 30 * time.Minute // never stay quiet longer than this, however slow a network usually is
)

// usualRecovery is the median and 90th percentile of how long class c took
// to clear by itself on this network, and how many times that was seen.
func (n Net) usualRecovery(c Class) (p50, p90 time.Duration, samples int) {
	v := append([]int(nil), n.Recover[c]...)
	if len(v) == 0 {
		return 0, 0, 0
	}
	sort.Ints(v)
	at := func(q float64) time.Duration {
		i := int(q*float64(len(v))+0.999999) - 1
		return time.Duration(v[min(max(i, 0), len(v)-1)]) * time.Second
	}
	return at(0.5), at(0.9), len(v)
}

// quietFor is how long a new incident of class c can go unannounced on this
// network: its usual recovery time, when it has recovered by itself often enough.
func (n Net) quietFor(c Class) time.Duration {
	if _, p90, k := n.usualRecovery(c); k >= minRecoverSamples && p90 <= quietMax {
		return p90
	}
	return 0
}

const (
	maxAttempts    = 4
	backoffBase    = 60 * time.Second
	backoffMax     = 15 * time.Minute
	breakerCooldwn = 30 * time.Minute
)

func backoff(attempts int) time.Duration {
	if attempts <= 0 {
		return 0
	}
	d := backoffBase << (attempts - 1)
	if d > backoffMax || d <= 0 {
		return backoffMax
	}
	return d
}

func (s Store) Load() State {
	var st State
	b, err := os.ReadFile(s.path("state.json"))
	if err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if st.Networks == nil {
		st.Networks = map[string]Net{}
	}
	for _, n := range st.Networks { // lessons learned before fixFits existed (15 Dec 2026): drop the misfits
		for c, f := range n.Fixes {
			if !fixFits(c, f) {
				delete(n.Fixes, c)
			}
		}
	}
	return st
}

func (s Store) Save(st State) error {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(st, "", "  ")
	tmp := s.path("state.json.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path("state.json"))
}

// Incident is one line of incidents.jsonl.
type Incident struct {
	Time        time.Time `json:"time"`
	Event       string    `json:"event"` // open | attempt | resolved | escalated
	Class       Class     `json:"class"`
	Fingerprint string    `json:"fingerprint"`
	Detail      string    `json:"detail,omitempty"`
	Actions     []string  `json:"actions,omitempty"`
	Fix         string    `json:"fix,omitempty"`
}

func (s Store) Append(in Incident) error {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}
	in.Detail = Mask(in.Detail)
	p := s.path("incidents.jsonl")
	if fi, err := os.Stat(p); err == nil && fi.Size() >= incidentsMaxBytes {
		_ = os.Rename(p, p+".1") // replaces the older half: history stays bounded at ~2x the cap
	}
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	b, _ := json.Marshal(in)
	if torn(p) {
		b = append([]byte{'\n'}, b...) // a run killed mid-write left half a line: don't glue this one to it
	}
	_, err = f.Write(append(b, '\n'))
	return err
}

// torn: the file doesn't end in a newline.
func torn(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	last := make([]byte, 1)
	fi, err := f.Stat()
	if err != nil || fi.Size() == 0 {
		return false
	}
	_, err = f.ReadAt(last, fi.Size()-1)
	return err == nil && last[0] != '\n'
}

// incidentsMaxBytes caps incidents.jsonl; it was never rotated and every report
// parses it. At the cap it moves to incidents.jsonl.1 (one old file kept).
const incidentsMaxBytes = 2 << 20

// Incidents returns the rotated file's events, then the current file's, oldest first.
func (s Store) Incidents() []Incident {
	var out []Incident
	for _, p := range []string{s.path("incidents.jsonl.1"), s.path("incidents.jsonl")} {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			var in Incident
			if json.Unmarshal(sc.Bytes(), &in) == nil {
				out = append(out, in)
			}
		}
		f.Close()
	}
	return out
}

// lockHolderDead is true when the lock file names a process that no longer
// exists. A run killed by launchd or the awake guard (`kickstart -k`) never
// removes its lock; without this check every run for the next 10 minutes
// failed with "another argo run is in progress", the heartbeat went stale and
// the guard kicked Argo again (awake.log 2026-10-27 11:51-11:54).
func lockHolderDead(p string) bool {
	pid, _ := parseLock(p)
	if pid <= 0 {
		return false
	}
	return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}

// lockPreempt is the second line of the lock file: the holder handles SIGUSR1 as "the network
// changed under you; drop the probe and look again" (tick.go, loop.go). A holder without it (an
// older binary) must never be signalled: an unhandled SIGUSR1 kills the process.
const lockPreempt = "preempt"

// parseLock reads a lock file: the holder's pid, and whether it accepts preemption.
func parseLock(p string) (pid int, preemptable bool) {
	b, err := os.ReadFile(p)
	if err != nil {
		return 0, false
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	pid, err = strconv.Atoi(strings.TrimSpace(lines[0]))
	if err != nil || pid <= 0 {
		return 0, false
	}
	return pid, len(lines) > 1 && strings.TrimSpace(lines[1]) == lockPreempt
}

// lockHolder is who holds the lock now (0 when nobody).
func (s Store) lockHolder() (pid int, preemptable bool) { return parseLock(s.path("lock")) }

// Lock is an O_EXCL lock file; a lock from a dead process, or older than 10
// minutes, is from a killed run.
func (s Store) Lock() (func(), error) {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return nil, err
	}
	p := s.path("lock")
	for i := 0; i < 2; i++ {
		f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			fmt.Fprintf(f, "%d\n%s\n", os.Getpid(), lockPreempt)
			f.Close()
			return func() { os.Remove(p) }, nil
		}
		if fi, serr := os.Stat(p); serr == nil && (time.Since(fi.ModTime()) > 10*time.Minute || lockHolderDead(p)) {
			os.Remove(p)
			continue
		}
		return nil, errors.New("another argo run is in progress")
	}
	return nil, errors.New("could not take lock")
}

func (s Store) Disabled() bool {
	_, err := os.Stat(s.path("disabled"))
	return err == nil
}

// Fingerprint identifies a network by gateway MAC plus the public IP prefix
// (first three IPv4 octets or IPv6 hextets), hashed so the raw IP and MAC are
// never stored or reported.
// netFingerprint is the network key Argo learns under. The iPhone hotspot has no
// gateway MAC and a carrier IP whose /24 changes on every reconnect, which made
// 30 "networks" out of one phone and kept recovery learning from ever reaching
// its sample minimum. It is keyed by the country it exits in instead, so a MY
// SIM and an HK eSIM (which Anthropic does not serve) stay apart.
func netFingerprint(s Snapshot) string {
	if isIPhoneHotspot(s.Gateway) && s.Loc != "" {
		return Fingerprint("iphone-hotspot:"+s.Loc, "") // the country goes in the key, not through ipPrefix
	}
	return Fingerprint(s.GatewayMAC, s.PublicIP)
}

func Fingerprint(gatewayMAC, publicIP string) string {
	if gatewayMAC == "" && publicIP == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(gatewayMAC + "|" + ipPrefix(publicIP)))
	return hex.EncodeToString(sum[:6])
}

func ipPrefix(ip string) string {
	parsed := net.ParseIP(ip)
	switch {
	case parsed == nil:
		return ""
	case parsed.To4() != nil:
		p := strings.Split(parsed.To4().String(), ".")
		return strings.Join(p[:3], ".")
	default:
		p := strings.Split(parsed.String(), ":")
		if len(p) > 3 {
			p = p[:3]
		}
		return strings.Join(p, ":")
	}
}

// ---- secret masking ----

var secretRe = regexp.MustCompile(`(?i)([A-Za-z0-9_\-]*(?:key|token|secret|password|passwd)[A-Za-z0-9_\-]*"?\s*[:=]\s*"?)([^\s"&,]+)`)

// Mask hides values whose names contain key/token/secret/password and any
// user:pass in URLs. Every string written to disk or the network goes through it.
func Mask(s string) string {
	s = secretRe.ReplaceAllString(s, "${1}***")
	return userinfoRe.ReplaceAllString(s, "${1}***@")
}

var userinfoRe = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.\-]*://)[^/@\s]+@`)

func maskURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return Mask(raw)
	}
	u.User = url.User("***")
	return u.String()
}
