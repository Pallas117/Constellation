package main

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"time"
)

// Which saved network to join next (16 Dec 2026, Josh: "we need better network switching"). From 2 to
// 16 Dec there were 35 OFFLINE spells, 779 minutes in all, 16 of them over 15 minutes. Argo joined only
// the strongest saved network, so a dead one in range hid every other, and a hotspot turned on in the
// middle of an outage waited up to 10 minutes for the next try. Now:
//   - each join takes the best network not tried yet in this outage, then the one tried longest ago;
//   - a network not tried yet is joined at the next check, ahead of the back-off, up to maxEarlyJoins
//     times per outage. The 90 s no-reset window and the live-call rule still apply.
//
// Only saved or allowlisted networks are ever candidates (rankCandidates).

const maxEarlyJoins = 4

// joinTag stands in for a network's name in state.json: names stay in memory (GAU-234).
func joinTag(ssid string) string {
	h := sha256.Sum256([]byte("argo-join:" + ssid))
	return hex.EncodeToString(h[:6])
}

// orderJoins puts networks not tried in this outage first, best first, then the tried ones, oldest first.
func orderJoins(c []Candidate, tried []string) []Candidate {
	out := slices.Clone(c)
	slices.SortStableFunc(out, func(a, b Candidate) int {
		return slices.Index(tried, joinTag(a.SSID)) - slices.Index(tried, joinTag(b.SSID)) // -1: not tried
	})
	return out
}

// markJoined moves a network to the end of the tried list.
func markJoined(tried []string, ssid string) []string {
	tag := joinTag(ssid)
	out := slices.DeleteFunc(slices.Clone(tried), func(t string) bool { return t == tag })
	return append(out, tag)
}

// earlyJoin says whether to join now, ahead of the back-off: an untried network leads the candidates
// and nothing asks for Wi-Fi to be left alone.
func earlyJoin(st State, s Snapshot, now time.Time) bool {
	if len(s.JoinCandidates) == 0 || s.WiFiDevice == "" || s.WiFiPower == "Off" || st.EarlyJoins >= maxEarlyJoins {
		return false
	}
	out := now.Sub(st.IncidentAt)
	if out < offlineRejoinAfter || (s.InCall && out < callRejoinAfter) {
		return false
	}
	return !slices.Contains(st.JoinTried, joinTag(s.JoinCandidates[0].SSID))
}
