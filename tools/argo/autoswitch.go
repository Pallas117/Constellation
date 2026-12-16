package main

import (
	"context"
	"time"
)

// Automatic switch off dead Wi-Fi (GAU-350, 16 Dec 2026, Josh: "less manual more automatic",
// "more responsive"). Before this, Wi-Fi that stayed joined while nothing got through only
// produced advice; Argo changed networks by itself only with no default route at all. Now it tries
// each saved network in range, one per attempt, then a Wi-Fi restart (which lets macOS pick the
// iPhone hotspot even when it is hidden from scans).
//
// Only a link that carries nothing is left, so a working connection is never traded away and Argo
// cannot bounce between two good networks. The joined network may be one of the candidates (macOS
// doesn't tell Argo its name); joining it again costs one attempt on a link that is already dead.

// nearbyTimeout keeps the scan inside the tick's 60 s, with the settle and re-probe after it.
const nearbyTimeout = 15 * time.Second

// Nearby is what a switch needs to know. Names stay in memory.
type Nearby struct {
	Device     string
	Candidates []Candidate
	InCall     bool
}

func systemNearby(ctx context.Context) Nearby {
	n := Nearby{InCall: liveCall(ctx) != ""} // before the scan, so a slow scan can't hide a call
	ctx, cancel := context.WithTimeout(ctx, nearbyTimeout)
	defer cancel()
	n.Device = parseWiFiDevice(run(ctx, "networksetup", "-listallhardwareports"))
	if n.Device != "" {
		n.Candidates = joinCandidates(ctx, n.Device)
	}
	return n
}

// deadWiFi: on Wi-Fi, and neither Apple's check, Claude nor any independent anchor gets through.
func deadWiFi(c Class, s Snapshot) bool {
	return c == PortBlock && s.Online && s.WiFiSec != "" && uplinkStalled(s) && s.Anchors.Up == 0
}

// leaveDeadWiFi is the one Wi-Fi step for this attempt; ok is false when there is no Wi-Fi device.
func leaveDeadWiFi(n Nearby, step int) (a Action, ok bool) {
	if n.Device == "" {
		return Action{}, false
	}
	if i := step % (len(n.Candidates) + 1); i < len(n.Candidates) {
		return Action{ID: "wifi-join", Say: "This Wi-Fi is connected but nothing gets through: trying a saved network in range.",
			Command: "networksetup -setairportnetwork " + n.Device, Arg: n.Candidates[i].SSID, Auto: true}, true
	}
	return Action{ID: "wifi-rejoin", Say: "This Wi-Fi is connected but nothing gets through: restarting Wi-Fi so macOS picks a known network or the hotspot.",
		Command: "networksetup -setairportpower " + n.Device + " off+on", Auto: true}, true
}

// skipUnlessDead keeps a tick that power-save or a healthy history would skip, unless no anchor
// answers: three TCP handshakes a minute, so a dead link on battery is found in about a minute
// instead of up to 7.5.
func skipUnlessDead(ctx context.Context, skip bool, dial dialFunc) bool {
	return skip && ipReachable(ctx, dial)
}
