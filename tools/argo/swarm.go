package main

// swarm.go: an agent-swarm testbed on Argo's delay-tolerant relay (GAU-308,
// R&D, ground only; contract in docs/SWARM_CONTRACT.md). Nothing here is
// flight software or a capability claim.
//
// N agents, each with an Argo key pair and a signed, expiring capability
// grant, exchange messages as signed (commands also sealed) BPv7 bundles over
// a simulated link layer that injects seeded outages, drops, corruption and
// node loss. Every proposed action passes a blocking monitor (Simplex
// pattern: an untrusted proposer, a simple checker, a safe fallback), and
// every decision lands in a hash-chained, signed per-agent log that
// VerifySwarmLog replays.

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"sort"
	"strings"
	"time"
)

const (
	swarmService    = "swarm"
	swarmGroundName = "ground"
	swarmCapLabel   = "argo-swarm-cap-1"
	swarmLogLabel   = "argo-swarm-log-1"
	swarmMsgVersion = 1
	swarmMaxName    = 32
	swarmMaxOutbox  = 1024   // per node; oldest evicted first
	swarmMaxSeen    = 4096   // duplicate filter entries per node
	swarmMaxLog     = 100000 // records per agent; a full log blocks actions
	swarmMaxLatency = 4096   // monitor latency samples kept
	swarmMaxLine    = 64 << 10
	swarmMaxFile    = 16 << 20
)

type swarmMsgType uint64

const (
	swarmProposal  swarmMsgType = 1
	swarmClaim     swarmMsgType = 2
	swarmResult    swarmMsgType = 3
	swarmHeartbeat swarmMsgType = 4
	swarmCommand   swarmMsgType = 5
)

// Action classes. Costs and limits are placeholder numbers for the testbed,
// not any vehicle's real limits (UNVERIFIED by design).
const (
	actObserve  = "observe"  // param: exposure, seconds
	actManeuver = "maneuver" // param: delta-v, mm/s
	actDownlink = "downlink" // param: KiB
	actHold     = "hold"     // the safe fallback: no thrust, payload off, keep listening
)

type swarmActionSpec struct {
	baseMWh, perUnitMWh int64 // energy cost = base + param*perUnit
	txPerUnit           int64 // transmit bytes per param unit
	limit               int64 // physical limit on param
}

var swarmActions = map[string]swarmActionSpec{
	actObserve:  {baseMWh: 2000, perUnitMWh: 5, limit: 600},
	actManeuver: {baseMWh: 1000, perUnitMWh: 20, limit: 500},
	actDownlink: {baseMWh: 500, perUnitMWh: 1, txPerUnit: 1024, limit: 65536},
	actHold:     {},
}

func swarmCost(action string, param int64) (mwh, tx int64) {
	s := swarmActions[action]
	return s.baseMWh + param*s.perUnitMWh, param * s.txPerUnit
}

func validSwarmName(s string) bool {
	if s == "" || len(s) > swarmMaxName {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// ---- Capability grant ----

// swarmGrant says which action classes an agent may run, and until when. It
// is bound to the agent's key, not only its name.
type swarmGrant struct {
	Agent     string
	Key       ed25519.PublicKey
	Actions   []string // sorted
	NotBefore uint64   // DTN ms
	Expires   uint64   // DTN ms
	Issuer    string
	Sig       []byte
}

func (g swarmGrant) body() []byte {
	var e cborEnc
	e.array(6)
	e.text(g.Agent)
	e.bytes(g.Key)
	e.array(len(g.Actions))
	for _, a := range g.Actions {
		e.text(a)
	}
	e.uint(g.NotBefore)
	e.uint(g.Expires)
	e.text(g.Issuer)
	return append([]byte(swarmCapLabel), e.b...)
}

func issueSwarmGrant(issuer NodeKeys, g swarmGrant) swarmGrant {
	g.Actions = append([]string(nil), g.Actions...)
	sort.Strings(g.Actions)
	g.Issuer = issuer.Name
	g.Sig = ed25519.Sign(issuer.Sign, g.body())
	return g
}

// check: signature, binding to this agent and key, validity window, action.
func (g swarmGrant) check(issuer ed25519.PublicKey, agent string, key ed25519.PublicKey, action string, now time.Time) error {
	if len(g.Sig) != ed25519.SignatureSize || !ed25519.Verify(issuer, g.body(), g.Sig) {
		return errors.New("capability: bad signature")
	}
	if g.Agent != agent || !bytes.Equal(g.Key, key) {
		return errors.New("capability: not this agent's grant")
	}
	t := dtnTime(now)
	if t < g.NotBefore {
		return errors.New("capability: not yet valid")
	}
	if t >= g.Expires {
		return errors.New("capability: expired")
	}
	for _, a := range g.Actions {
		if a == action {
			return nil
		}
	}
	return errors.New("capability: action not granted")
}

// ---- Messages ----

type swarmMsg struct {
	Type    swarmMsgType
	From    string
	Seq     uint64
	Task    string
	Action  string
	Param   int64
	At      uint64 // DTN ms: scheduled time (command) or event time
	Owner   string // command/claim: the task's primary agent
	LogSeq  uint64 // heartbeat: the sender's decision-log head
	LogHead []byte
}

func (m swarmMsg) encode() []byte {
	var e cborEnc
	e.array(11)
	e.uint(swarmMsgVersion)
	e.uint(uint64(m.Type))
	e.text(m.From)
	e.uint(m.Seq)
	e.text(m.Task)
	e.text(m.Action)
	e.int(m.Param)
	e.uint(m.At)
	e.text(m.Owner)
	e.uint(m.LogSeq)
	e.bytes(m.LogHead)
	return e.b
}

func decodeSwarmMsg(p []byte) (swarmMsg, error) {
	bad := errors.New("swarm: malformed message")
	d := cborDec{b: p}
	n, err := d.array()
	if err != nil || n != 11 {
		return swarmMsg{}, bad
	}
	var m swarmMsg
	ver, err := d.uint()
	if err != nil || ver != swarmMsgVersion {
		return swarmMsg{}, errors.New("swarm: unsupported message version")
	}
	t, err := d.uint()
	if err != nil || t < uint64(swarmProposal) || t > uint64(swarmCommand) {
		return swarmMsg{}, bad
	}
	m.Type = swarmMsgType(t)
	texts := []*string{&m.From}
	if m.From, err = d.text(); err != nil {
		return swarmMsg{}, bad
	}
	if m.Seq, err = d.uint(); err != nil {
		return swarmMsg{}, bad
	}
	if m.Task, err = d.text(); err != nil {
		return swarmMsg{}, bad
	}
	if m.Action, err = d.text(); err != nil {
		return swarmMsg{}, bad
	}
	if m.Param, err = d.int(); err != nil {
		return swarmMsg{}, bad
	}
	if m.At, err = d.uint(); err != nil {
		return swarmMsg{}, bad
	}
	if m.Owner, err = d.text(); err != nil {
		return swarmMsg{}, bad
	}
	if m.LogSeq, err = d.uint(); err != nil {
		return swarmMsg{}, bad
	}
	if m.LogHead, err = d.bytes(); err != nil || !d.done() {
		return swarmMsg{}, bad
	}
	texts = append(texts, &m.Task, &m.Action, &m.Owner)
	for i, s := range texts {
		if len(*s) > swarmMaxName || (i == 0 && !validSwarmName(*s)) {
			return swarmMsg{}, bad
		}
	}
	if m.Action != "" {
		if _, ok := swarmActions[m.Action]; !ok {
			return swarmMsg{}, errors.New("swarm: unknown action class")
		}
	}
	if len(m.LogHead) != 0 && len(m.LogHead) != sha256.Size {
		return swarmMsg{}, bad
	}
	return m, nil
}

// swarmPack wraps m in a bundle to dtn://<to>/swarm: signed by k, and sealed
// to sealTo when given (sign, then seal, as the relay does).
func swarmPack(k NodeKeys, to string, m swarmMsg, now time.Time, ttl time.Duration, sealTo *PeerKey) ([]byte, *Bundle, error) {
	b := &Bundle{
		Primary: Primary{
			Flags:    flagNoFragment,
			CRCType:  crc32C,
			Dest:     EID("dtn://" + to + "/" + swarmService),
			Source:   nodeEID(k.Name),
			ReportTo: dtnNone,
			Created:  dtnTime(now),
			Seq:      m.Seq,
			Lifetime: uint64(ttl / time.Millisecond),
		},
		Blocks: []Block{{Type: blockPayload, Num: 1, CRCType: crc32C, Data: m.encode()}},
	}
	if err := signBundle(b, k); err != nil {
		return nil, nil, err
	}
	if sealTo != nil {
		if err := sealBundle(b, *sealTo); err != nil {
			return nil, nil, err
		}
	}
	raw, err := b.Marshal()
	return raw, b, err
}

// swarmUnpack checks one received bundle: structure and CRCs, addressed to
// this agent's swarm service, not expired, from a pinned peer, sealed if it
// is a command, signed by the source, and the message names its source.
func swarmUnpack(raw []byte, me NodeKeys, peers map[string]PeerKey, now time.Time) (swarmMsg, *Bundle, [32]byte, error) {
	var none [32]byte
	b, err := ParseBundle(raw)
	if err != nil {
		return swarmMsg{}, nil, none, err
	}
	if b.Flags&flagFragment != 0 {
		return swarmMsg{}, nil, none, errors.New("swarm: fragments are refused")
	}
	if b.Dest.Node() != nodeEID(me.Name) || b.Dest.Service() != swarmService {
		return swarmMsg{}, nil, none, errors.New("swarm: not addressed to this agent")
	}
	if !now.Before(b.Expires()) {
		return swarmMsg{}, nil, none, errors.New("swarm: bundle expired")
	}
	from := b.Source.NodeName()
	pk, ok := peers[from]
	if !ok {
		return swarmMsg{}, nil, none, errors.New("swarm: unknown sender")
	}
	sealed := b.BlockOfType(blockArgoSeal) != nil
	if sealed {
		if err := openBundle(b, me); err != nil {
			return swarmMsg{}, nil, none, err
		}
	}
	if err := verifyBundle(b, pk); err != nil {
		return swarmMsg{}, nil, none, err
	}
	m, err := decodeSwarmMsg(b.Payload())
	if err != nil {
		return swarmMsg{}, nil, none, err
	}
	if m.From != from {
		return swarmMsg{}, nil, none, errors.New("swarm: message does not name its source")
	}
	if m.Type == swarmCommand && !sealed {
		return swarmMsg{}, nil, none, errors.New("swarm: unsealed command refused")
	}
	return m, b, sha256.Sum256(b.Payload()), nil
}

// ---- Monitor (Simplex pattern) ----

// SwarmProposal is what an agent wants to do, before the monitor decides.
type SwarmProposal struct {
	Agent, Task, Action string
	Param               int64
	At                  time.Time
	Inputs              [32]byte
}

// SwarmContext is what a scorer may consult. Everything in it is local to
// the node: a scorer never needs a link.
type SwarmContext struct {
	Grant         swarmGrant
	Issuer        ed25519.PublicKey
	Key           ed25519.PublicKey
	EnergyLeftMWh int64
	TxLeftBytes   int64
	Now           time.Time
}

// SwarmScore is a verdict. Score is 0..1000 (milli); Allow false blocks.
type SwarmScore struct {
	Allow  bool
	Score  int64
	Reason string
}

// SwarmScorer decides whether a proposed action may run.
//
// Adapter point for the Gauss inference trust record (GAU-57, PR-01): a
// scorer that maps a trust record (physics residual, confidence) to a
// SwarmScore goes into swarmChain after swarmRules. It must run on the node
// from local inputs: the testbed never calls the backend, and a scorer that
// needs a link would fail closed whenever the link is down.
type SwarmScorer interface {
	Score(p SwarmProposal, c SwarmContext) SwarmScore
}

// swarmRules is the default scorer: capability, then budget, then the
// physical limit of the action class.
type swarmRules struct{}

func (swarmRules) Score(p SwarmProposal, c SwarmContext) SwarmScore {
	spec, ok := swarmActions[p.Action]
	if !ok || p.Action == actHold {
		return SwarmScore{Reason: "unknown action class"}
	}
	if err := c.Grant.check(c.Issuer, p.Agent, c.Key, p.Action, c.Now); err != nil {
		return SwarmScore{Reason: err.Error()}
	}
	if p.Param < 0 {
		return SwarmScore{Reason: "limit: negative parameter"}
	}
	if p.Param <= spec.limit { // cost is bounded only once the limit holds
		mwh, tx := swarmCost(p.Action, p.Param)
		if mwh > c.EnergyLeftMWh {
			return SwarmScore{Reason: "budget: energy"}
		}
		if tx > c.TxLeftBytes {
			return SwarmScore{Reason: "budget: transmit"}
		}
		return SwarmScore{Allow: true, Score: 1000, Reason: "ok"}
	}
	return SwarmScore{Reason: "limit: " + p.Action}
}

// swarmChain runs every scorer; the first block wins and the score is the
// lowest. An empty chain blocks.
type swarmChain []SwarmScorer

func (ch swarmChain) Score(p SwarmProposal, c SwarmContext) SwarmScore {
	if len(ch) == 0 {
		return SwarmScore{Reason: "monitor: no scorer"}
	}
	out := SwarmScore{Allow: true, Score: 1000, Reason: "ok"}
	for _, s := range ch {
		r := s.Score(p, c)
		if !r.Allow {
			return SwarmScore{Reason: r.Reason}
		}
		out.Score = min(out.Score, r.Score)
	}
	return out
}

type swarmMonitor struct {
	scorer             SwarmScorer
	decisions, blocked int
	total, max         time.Duration
	samples            []time.Duration // capped
}

// decide scores p and fails closed: a scorer that panics blocks the action.
// The latency is wall-clock time spent in the monitor.
func (m *swarmMonitor) decide(p SwarmProposal, c SwarmContext) (s SwarmScore) {
	start := time.Now()
	defer func() {
		if r := recover(); r != nil {
			s = SwarmScore{Reason: "monitor: scorer failed"}
		}
		if s.Allow && (s.Score < 0 || s.Score > 1000) {
			s = SwarmScore{Reason: "monitor: score out of range"}
		}
		if !s.Allow {
			s.Score = 0
			m.blocked++
		}
		d := time.Since(start)
		m.decisions++
		m.total += d
		m.max = max(m.max, d)
		if len(m.samples) < swarmMaxLatency {
			m.samples = append(m.samples, d)
		}
	}()
	if m.scorer == nil {
		return SwarmScore{Reason: "monitor: no scorer"}
	}
	return m.scorer.Score(p, c)
}

// ---- Decision log ----

// SwarmRecord is one decision. Prev is the hash of the previous record of the
// same agent; Sig is Ed25519 by the agent over swarmLogLabel || body.
type SwarmRecord struct {
	Agent    string `json:"agent"`
	Seq      uint64 `json:"seq"`
	Prev     string `json:"prev"`
	At       uint64 `json:"at"`
	Inputs   string `json:"inputs"`
	Task     string `json:"task"`
	Proposed string `json:"proposed"`
	Param    int64  `json:"param"`
	Executed string `json:"executed"`
	Score    int64  `json:"score"`
	Verdict  string `json:"verdict"`
	Reason   string `json:"reason"`
	Sig      string `json:"sig"`
}

// SwarmHead is an agent's log head as witnessed by its peers.
type SwarmHead struct {
	Seq  uint64 `json:"seq"`
	Hash string `json:"hash"`
}

func (r SwarmRecord) body() []byte {
	var e cborEnc
	e.array(12)
	e.text(r.Agent)
	e.uint(r.Seq)
	e.text(r.Prev)
	e.uint(r.At)
	e.text(r.Inputs)
	e.text(r.Task)
	e.text(r.Proposed)
	e.int(r.Param)
	e.text(r.Executed)
	e.int(r.Score)
	e.text(r.Verdict)
	e.text(r.Reason)
	return append([]byte(swarmLogLabel), e.b...)
}

// hash covers the body and the signature.
func (r SwarmRecord) hash() [32]byte {
	return sha256.Sum256(append(r.body(), r.Sig...))
}

type swarmLog struct {
	keys NodeKeys
	recs []SwarmRecord
	head [32]byte
	max  int
}

func (l *swarmLog) full() bool { return len(l.recs) >= l.max }

func (l *swarmLog) append(r SwarmRecord) (SwarmRecord, error) {
	if l.full() {
		return SwarmRecord{}, errors.New("log: full")
	}
	r.Agent = l.keys.Name
	r.Seq = uint64(len(l.recs)) + 1
	r.Prev = hex.EncodeToString(l.head[:])
	r.Sig = base64.StdEncoding.EncodeToString(ed25519.Sign(l.keys.Sign, r.body()))
	l.head = r.hash()
	l.recs = append(l.recs, r)
	return r, nil
}

func (l *swarmLog) Head() SwarmHead {
	return SwarmHead{Seq: uint64(len(l.recs)), Hash: hex.EncodeToString(l.head[:])}
}

// SwarmReplay is what a verified log says happened.
type SwarmReplay struct {
	Agents, Records, Allowed, Blocked int
	Reasons                           map[string]int
	Executed                          map[string]int
}

func (r SwarmReplay) Text() string {
	var s strings.Builder
	fmt.Fprintf(&s, "verified: %d agents, %d records: %d allowed, %d blocked\n", r.Agents, r.Records, r.Allowed, r.Blocked)
	for _, k := range sortedKeys(r.Executed) {
		fmt.Fprintf(&s, "  executed %-9s %d\n", k, r.Executed[k])
	}
	for _, k := range sortedKeys(r.Reasons) {
		fmt.Fprintf(&s, "  blocked: %-32s %d\n", k, r.Reasons[k])
	}
	return s.String()
}

func sortedKeys(m map[string]int) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

// VerifySwarmLog checks every agent's chain in file order: known agent,
// strictly increasing seq (else reordered or repeated), no gaps (missing),
// valid signature (edited), prev links (replaced or reordered), time never
// going back, verdict consistent with what ran. With heads (witnessed in
// heartbeats) it also detects a truncated tail or a rewritten prefix.
func VerifySwarmLog(recs []SwarmRecord, keys map[string]ed25519.PublicKey, heads map[string]SwarmHead) (SwarmReplay, error) {
	rep := SwarmReplay{Reasons: map[string]int{}, Executed: map[string]int{}}
	type chain struct {
		seq, at uint64
		prev    [32]byte
		hashes  []string
	}
	st := map[string]*chain{}
	for i, r := range recs {
		pub, ok := keys[r.Agent]
		if !ok {
			return rep, fmt.Errorf("line %d: unknown agent %q", i+1, r.Agent)
		}
		c := st[r.Agent]
		if c == nil {
			c = &chain{}
			st[r.Agent] = c
		}
		switch {
		case r.Seq <= c.seq:
			return rep, fmt.Errorf("line %d: %s record %d is out of order or repeated (after %d)", i+1, r.Agent, r.Seq, c.seq)
		case r.Seq > c.seq+1:
			return rep, fmt.Errorf("line %d: %s records %d..%d are missing", i+1, r.Agent, c.seq+1, r.Seq-1)
		}
		sig, err := base64.StdEncoding.DecodeString(r.Sig)
		if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, r.body(), sig) {
			return rep, fmt.Errorf("line %d: %s record %d has a bad signature (edited)", i+1, r.Agent, r.Seq)
		}
		if r.Prev != hex.EncodeToString(c.prev[:]) {
			return rep, fmt.Errorf("line %d: %s record %d does not chain to record %d (replaced or reordered)", i+1, r.Agent, r.Seq, c.seq)
		}
		if r.At < c.at {
			return rep, fmt.Errorf("line %d: %s record %d goes back in time", i+1, r.Agent, r.Seq)
		}
		switch {
		case r.Verdict == "allow" && r.Executed == r.Proposed:
			rep.Allowed++
		case r.Verdict == "block" && r.Executed == actHold:
			rep.Blocked++
			rep.Reasons[r.Reason]++
		default:
			return rep, fmt.Errorf("line %d: %s record %d: verdict %q does not match what ran", i+1, r.Agent, r.Seq, r.Verdict)
		}
		rep.Executed[r.Executed]++
		c.seq, c.at, c.prev = r.Seq, r.At, r.hash()
		c.hashes = append(c.hashes, hex.EncodeToString(c.prev[:]))
		rep.Records++
	}
	for _, a := range sortedNames(heads) {
		h := heads[a]
		c := st[a]
		if h.Seq == 0 {
			continue
		}
		if c == nil || c.seq < h.Seq {
			have := uint64(0)
			if c != nil {
				have = c.seq
			}
			return rep, fmt.Errorf("%s: log ends at record %d but peers witnessed %d (missing tail)", a, have, h.Seq)
		}
		if c.hashes[h.Seq-1] != h.Hash {
			return rep, fmt.Errorf("%s: record %d differs from the head peers witnessed", a, h.Seq)
		}
	}
	rep.Agents = len(st)
	return rep, nil
}

func sortedNames[V any](m map[string]V) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

// readSwarmLog reads JSON lines, capped in line length and count.
func readSwarmLog(r io.Reader) ([]SwarmRecord, error) {
	sc := bufio.NewScanner(io.LimitReader(r, swarmMaxFile))
	sc.Buffer(make([]byte, 0, 4096), swarmMaxLine)
	var out []SwarmRecord
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		if len(out) >= swarmMaxLog*16 {
			return nil, errors.New("swarm log: too many records")
		}
		var rec SwarmRecord
		d := json.NewDecoder(bytes.NewReader(line))
		d.DisallowUnknownFields()
		if err := d.Decode(&rec); err != nil {
			return nil, fmt.Errorf("swarm log line %d: %v", len(out)+1, err)
		}
		out = append(out, rec)
	}
	return out, sc.Err()
}

// ---- Nodes ----

type swarmOut struct {
	to      string
	raw     []byte
	kind    swarmMsgType
	expires time.Time
}

type swarmNode struct {
	keys   NodeKeys
	peers  map[string]PeerKey // pinned public keys, ground included
	seq    uint64
	outbox []swarmOut
	seen   map[string]time.Time // bundle key -> expiry
	stats  *swarmStats
}

func (n *swarmNode) send(to string, m swarmMsg, now time.Time, ttl time.Duration, seal bool) error {
	n.seq++
	m.From, m.Seq = n.keys.Name, n.seq
	var sealTo *PeerKey
	if seal {
		pk, ok := n.peers[to]
		if !ok {
			return errors.New("swarm: no key for " + to)
		}
		sealTo = &pk
	}
	raw, _, err := swarmPack(n.keys, to, m, now, ttl, sealTo)
	if err != nil {
		return err
	}
	if len(n.outbox) >= swarmMaxOutbox {
		n.outbox = n.outbox[1:]
		n.stats.Evicted++
	}
	n.outbox = append(n.outbox, swarmOut{to: to, raw: raw, kind: m.Type, expires: now.Add(ttl)})
	n.stats.Sent++
	return nil
}

// accept unpacks raw and filters duplicates (same source, time and seq).
func (n *swarmNode) accept(raw []byte, now time.Time) (swarmMsg, [32]byte, bool, error) {
	m, b, digest, err := swarmUnpack(raw, n.keys, n.peers, now)
	if err != nil {
		return m, digest, false, err
	}
	k := b.Key()
	if _, dup := n.seen[k]; dup {
		return m, digest, true, nil
	}
	if len(n.seen) >= swarmMaxSeen {
		oldest, first := "", time.Time{}
		for key, exp := range n.seen {
			if !exp.After(now) {
				delete(n.seen, key)
			} else if oldest == "" || exp.Before(first) {
				oldest, first = key, exp
			}
		}
		if len(n.seen) >= swarmMaxSeen {
			delete(n.seen, oldest)
		}
	}
	n.seen[k] = b.Expires()
	return m, digest, false, nil
}

type swarmTask struct {
	id, action, owner string
	param             int64
	at                time.Time
	inputs            [32]byte
}

type swarmBudget struct {
	Period    time.Duration
	EnergyMWh int64
	TxBytes   int64
}

type swarmAgent struct {
	swarmNode
	grant     swarmGrant
	issuer    ed25519.PublicKey
	monitor   *swarmMonitor
	log       *swarmLog
	budget    swarmBudget
	epoch     time.Time
	period    int64
	usedMWh   int64
	usedTx    int64
	tasks     map[string]*swarmTask // own, not yet decided
	standby   map[string]*swarmTask // backup copies of a peer's tasks
	results   map[string]string     // task -> agent that decided it (this agent's view)
	lastHeard map[string]time.Time
	lastBeat  time.Time
	agents    []string // every agent name, sorted
	lost      bool
}

func (a *swarmAgent) name() string { return a.keys.Name }

func (a *swarmAgent) handle(m swarmMsg, digest [32]byte, now time.Time, s *swarmSim) {
	if m.From != swarmGroundName {
		a.lastHeard[m.From] = now
	}
	switch m.Type {
	case swarmCommand:
		if m.From != swarmGroundName || m.Task == "" {
			s.stats.Refused++
			return
		}
		if _, done := a.results[m.Task]; done {
			return
		}
		t := &swarmTask{id: m.Task, action: m.Action, param: m.Param, at: fromDTNTime(m.At), owner: m.Owner, inputs: digest}
		if m.Owner == a.name() {
			a.tasks[m.Task] = t
		} else {
			a.standby[m.Task] = t
		}
	case swarmResult:
		if _, ok := a.results[m.Task]; !ok {
			a.results[m.Task] = m.From
		}
		delete(a.standby, m.Task)
		delete(a.tasks, m.Task) // someone already decided it: don't do it twice
		if d := now.Sub(fromDTNTime(m.At)); d > s.stats.MaxResultDelay {
			s.stats.MaxResultDelay = d
		}
	case swarmClaim:
		// The owner yields if a backup claimed the task while it was silent.
		if t, ok := a.tasks[m.Task]; ok && t.owner == a.name() {
			delete(a.tasks, m.Task)
			s.stats.Yielded++
		}
	}
}

func (a *swarmAgent) broadcast(m swarmMsg, now time.Time, ttl time.Duration, ground bool) {
	for _, p := range a.agents {
		if p != a.name() {
			_ = a.send(p, m, now, ttl, false)
		}
	}
	if ground {
		_ = a.send(swarmGroundName, m, now, ttl, false)
	}
}

func (a *swarmAgent) step(now time.Time, s *swarmSim) {
	if a.lost {
		return
	}
	if p := int64(now.Sub(a.epoch) / a.budget.Period); p != a.period {
		a.period, a.usedMWh, a.usedTx = p, 0, 0
	}
	cfg := s.cfg
	if a.lastBeat.IsZero() || now.Sub(a.lastBeat) >= cfg.Heartbeat {
		a.lastBeat = now
		h := a.log.Head()
		head, _ := hex.DecodeString(h.Hash)
		a.broadcast(swarmMsg{Type: swarmHeartbeat, At: dtnTime(now), LogSeq: h.Seq, LogHead: head}, now, cfg.Heartbeat*3, true)
	}
	for _, id := range sortedNames(a.standby) {
		t := a.standby[id]
		if now.Before(t.at) || now.Sub(a.lastHeard[t.owner]) <= cfg.FailTimeout {
			continue
		}
		delete(a.standby, id)
		a.tasks[id] = t
		s.stats.Claims++
		a.broadcast(swarmMsg{Type: swarmClaim, Task: id, Owner: t.owner, At: dtnTime(now)}, now, cfg.MsgTTL, false)
	}
	for _, id := range sortedNames(a.tasks) {
		t := a.tasks[id]
		if now.Before(t.at) {
			continue
		}
		delete(a.tasks, id)
		a.decide(t, now, s)
	}
}

func (a *swarmAgent) decide(t *swarmTask, now time.Time, s *swarmSim) {
	cfg := s.cfg
	p := SwarmProposal{Agent: a.name(), Task: t.id, Action: t.action, Param: t.param, At: now, Inputs: t.inputs}
	a.broadcast(swarmMsg{Type: swarmProposal, Task: t.id, Action: t.action, Param: t.param, At: dtnTime(now)}, now, cfg.MsgTTL, false)
	c := SwarmContext{Grant: a.grant, Issuer: a.issuer, Key: a.keys.Sign.Public().(ed25519.PublicKey), Now: now,
		EnergyLeftMWh: a.budget.EnergyMWh - a.usedMWh, TxLeftBytes: a.budget.TxBytes - a.usedTx}
	sc := a.monitor.decide(p, c)
	if a.log.full() {
		// No record, no action: the fallback runs and nothing is claimed.
		s.stats.Unlogged++
		s.stats.Fallbacks++
		return
	}
	executed, verdict := actHold, "block"
	if sc.Allow {
		executed, verdict = t.action, "allow"
		mwh, tx := swarmCost(t.action, t.param)
		a.usedMWh += mwh
		a.usedTx += tx
	} else {
		s.stats.Fallbacks++
	}
	if _, err := a.log.append(SwarmRecord{At: dtnTime(now), Inputs: hex.EncodeToString(t.inputs[:]), Task: t.id,
		Proposed: t.action, Param: t.param, Executed: executed, Score: sc.Score, Verdict: verdict, Reason: sc.Reason}); err != nil {
		s.stats.Unlogged++
		return
	}
	a.results[t.id] = a.name()
	s.decided[t.id] = append(s.decided[t.id], a.name())
	if !s.anyLinkUp(a.name(), now) {
		s.stats.CutOffDecisions++
	}
	a.broadcast(swarmMsg{Type: swarmResult, Task: t.id, Action: executed, Param: t.param, At: dtnTime(now)}, now, cfg.MsgTTL, true)
}

type swarmGround struct {
	swarmNode
	heads   map[string]SwarmHead // witnessed in heartbeats
	results map[string]string
}

func (g *swarmGround) handle(m swarmMsg, _ [32]byte, _ time.Time, _ *swarmSim) {
	switch m.Type {
	case swarmHeartbeat:
		if h, ok := g.heads[m.From]; !ok || m.LogSeq > h.Seq {
			g.heads[m.From] = SwarmHead{Seq: m.LogSeq, Hash: hex.EncodeToString(m.LogHead)}
		}
	case swarmResult:
		if _, ok := g.results[m.Task]; !ok {
			g.results[m.Task] = m.From
		}
	}
}

// ---- Simulation ----

type swarmSpan struct{ from, to time.Time }

func inSpan(iv []swarmSpan, t time.Time) bool {
	for _, x := range iv {
		if !t.Before(x.from) && t.Before(x.to) {
			return true
		}
	}
	return false
}

// swarmOutage forces a link (or, with B empty, all of A's links) down.
type swarmOutage struct {
	A, B     string
	From, To time.Duration // since the start
}

type swarmConfig struct {
	Seed                 uint64
	Agents               int
	Start                time.Time
	Duration, Step       time.Duration
	Heartbeat            time.Duration
	FailTimeout          time.Duration
	MsgTTL, CommandTTL   time.Duration
	ISLUp, ISLDown       time.Duration // mean up/down of agent-agent links; 0 = always up
	GroundUp, GroundDown time.Duration // mean up/down of ground links; 0 = always up
	DropP, CorruptP      float64
	Tasks                int
	BadParamP            float64                  // share of tasks over the physical limit
	Lose                 map[string]time.Duration // node loss, since the start
	Outages              []swarmOutage
	GrantFor             time.Duration            // default grant lifetime
	GrantExpiry          map[string]time.Duration // per-agent override
	Maneuver             func(i int) bool         // which agents may maneuver (default: odd index)
	Budget               swarmBudget
	Scorer               SwarmScorer     // default swarmRules
	TaskList             []swarmTaskSpec // explicit tasks; overrides Tasks
}

// swarmTaskSpec is a task for TaskList; At is the offset from Start.
type swarmTaskSpec struct {
	ID, Action, Owner string
	Param             int64
	At                time.Duration
}

func defaultSwarmConfig(seed uint64, agents int) swarmConfig {
	return swarmConfig{
		Seed: seed, Agents: agents,
		Start:    time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC),
		Duration: 12 * time.Hour, Step: time.Minute,
		Heartbeat: 10 * time.Minute, FailTimeout: 45 * time.Minute,
		MsgTTL: 6 * time.Hour, CommandTTL: 12 * time.Hour,
		ISLUp: 60 * time.Minute, ISLDown: 10 * time.Minute,
		GroundUp: 15 * time.Minute, GroundDown: 60 * time.Minute,
		DropP: 0.05, CorruptP: 0.02,
		Tasks: 40, BadParamP: 0.1,
		GrantFor: 24 * time.Hour,
		Budget:   swarmBudget{Period: 90 * time.Minute, EnergyMWh: 12000, TxBytes: 32 << 20},
	}
}

type swarmStats struct {
	Sent, Delivered, Dropped, CorruptRejected, CorruptAccepted, Rejected, DupBundles, Expired, Evicted int
	Refused, Claims, Yielded, Fallbacks, Unlogged, CutOffDecisions                                     int
	MaxResultDelay                                                                                     time.Duration
}

type swarmSim struct {
	cfg     swarmConfig
	rng     *rand.Rand
	ground  *swarmGround
	agents  []*swarmAgent
	down    map[[2]string][]swarmSpan
	lostAt  map[string]time.Time
	decided map[string][]string // task -> agents that decided it
	tasks   []swarmTask
	stats   swarmStats
}

// swarmSimKeys derives a node's keys from the seed. Simulation only: anyone
// with the seed can derive them, so they must never protect anything real.
func swarmSimKeys(seed uint64, name string) (NodeKeys, error) {
	s := sha256.Sum256(fmt.Appendf(nil, "argo-swarm-sim-key|%d|%s", seed, name))
	ikm := sha256.Sum256(append([]byte("kem|"), s[:]...))
	kem, err := sealKEM.DeriveKeyPair(ikm[:])
	if err != nil {
		return NodeKeys{}, err
	}
	return NodeKeys{Name: name, Sign: ed25519.NewKeyFromSeed(s[:]), KEM: kem}, nil
}

func swarmAgentName(i int) string { return fmt.Sprintf("sw-%d", i+1) }

func pairKey(a, b string) [2]string {
	if b < a {
		a, b = b, a
	}
	return [2]string{a, b}
}

func newSwarmSim(cfg swarmConfig) (*swarmSim, error) {
	if cfg.Agents < 2 || cfg.Agents > 16 {
		return nil, errors.New("swarm: 2 to 16 agents")
	}
	if cfg.Step <= 0 || cfg.Duration <= 0 || cfg.Duration/cfg.Step > 1_000_000 {
		return nil, errors.New("swarm: bad step or duration")
	}
	s := &swarmSim{cfg: cfg, rng: rand.New(rand.NewPCG(cfg.Seed, 0x5157a2)), down: map[[2]string][]swarmSpan{},
		lostAt: map[string]time.Time{}, decided: map[string][]string{}}
	gk, err := swarmSimKeys(cfg.Seed, swarmGroundName)
	if err != nil {
		return nil, err
	}
	peers := map[string]PeerKey{swarmGroundName: gk.Public()}
	var names []string
	var keys []NodeKeys
	for i := range cfg.Agents {
		k, err := swarmSimKeys(cfg.Seed, swarmAgentName(i))
		if err != nil {
			return nil, err
		}
		names = append(names, k.Name)
		keys = append(keys, k)
		peers[k.Name] = k.Public()
	}
	s.ground = &swarmGround{swarmNode: swarmNode{keys: gk, peers: peers, seen: map[string]time.Time{}, stats: &s.stats},
		heads: map[string]SwarmHead{}, results: map[string]string{}}
	scorer := cfg.Scorer
	if scorer == nil {
		scorer = swarmChain{swarmRules{}}
	}
	maneuver := cfg.Maneuver
	if maneuver == nil {
		maneuver = func(i int) bool { return i%2 == 1 }
	}
	for i, k := range keys {
		acts := []string{actObserve, actDownlink}
		if maneuver(i) {
			acts = append(acts, actManeuver)
		}
		life := cfg.GrantFor
		if d, ok := cfg.GrantExpiry[k.Name]; ok {
			life = d
		}
		g := issueSwarmGrant(gk, swarmGrant{Agent: k.Name, Key: k.Sign.Public().(ed25519.PublicKey), Actions: acts,
			NotBefore: dtnTime(cfg.Start), Expires: dtnTime(cfg.Start.Add(life))})
		a := &swarmAgent{
			swarmNode: swarmNode{keys: k, peers: peers, seen: map[string]time.Time{}, stats: &s.stats},
			grant:     g, issuer: gk.Sign.Public().(ed25519.PublicKey),
			monitor: &swarmMonitor{scorer: scorer}, log: &swarmLog{keys: k, max: swarmMaxLog},
			budget: cfg.Budget, epoch: cfg.Start,
			tasks: map[string]*swarmTask{}, standby: map[string]*swarmTask{}, results: map[string]string{},
			lastHeard: map[string]time.Time{}, agents: names,
		}
		for _, n := range names {
			a.lastHeard[n] = cfg.Start
		}
		s.agents = append(s.agents, a)
	}
	for _, n := range sortedNames(cfg.Lose) {
		s.lostAt[n] = cfg.Start.Add(cfg.Lose[n])
	}
	// Link outages: alternating up/down, exponential with the configured means.
	all := append([]string{swarmGroundName}, names...)
	for i := range all {
		for j := i + 1; j < len(all); j++ {
			up, dn := cfg.ISLUp, cfg.ISLDown
			if all[i] == swarmGroundName {
				up, dn = cfg.GroundUp, cfg.GroundDown
			}
			if up <= 0 || dn <= 0 {
				continue
			}
			var spans []swarmSpan
			t := cfg.Start.Add(time.Duration(s.rng.ExpFloat64() * float64(up)))
			end := cfg.Start.Add(cfg.Duration)
			for t.Before(end) {
				d := time.Duration(s.rng.ExpFloat64() * float64(dn))
				spans = append(spans, swarmSpan{t, t.Add(d)})
				t = t.Add(d + time.Duration(s.rng.ExpFloat64()*float64(up)))
			}
			s.down[pairKey(all[i], all[j])] = spans
		}
	}
	for _, o := range cfg.Outages {
		sp := swarmSpan{cfg.Start.Add(o.From), cfg.Start.Add(o.To)}
		for _, n := range all {
			if n == o.A || (o.B != "" && n != o.B) {
				continue
			}
			k := pairKey(o.A, n)
			s.down[k] = append(s.down[k], sp)
		}
	}
	for _, t := range cfg.TaskList {
		s.tasks = append(s.tasks, swarmTask{id: t.ID, action: t.Action, param: t.Param, owner: t.Owner, at: cfg.Start.Add(t.At)})
	}
	if cfg.TaskList == nil {
		for i := range cfg.Tasks {
			lo, hi := 30*time.Minute, cfg.Duration-3*time.Hour
			if hi <= lo {
				hi = lo + time.Minute
			}
			at := lo + time.Duration(s.rng.Int64N(int64(hi-lo)))
			acts := []string{actObserve, actObserve, actObserve, actManeuver, actManeuver, actDownlink}
			act := acts[s.rng.IntN(len(acts))]
			lim := swarmActions[act].limit
			param := 1 + s.rng.Int64N(lim)
			if s.rng.Float64() < cfg.BadParamP {
				param = lim + 1 + s.rng.Int64N(lim)
			}
			s.tasks = append(s.tasks, swarmTask{id: fmt.Sprintf("t%03d", i+1), action: act, param: param,
				at: cfg.Start.Add(at.Truncate(time.Minute)), owner: names[i%len(names)]})
		}
	}
	// Ground uploads every task at the start, to its owner and to the next
	// agent in the ring as a standby; both copies are sealed.
	for _, t := range s.tasks {
		idx := sort.SearchStrings(names, t.owner)
		backup := names[(idx+1)%len(names)]
		m := swarmMsg{Type: swarmCommand, Task: t.id, Action: t.action, Param: t.param, At: dtnTime(t.at), Owner: t.owner}
		for _, to := range []string{t.owner, backup} {
			if err := s.ground.send(to, m, cfg.Start, cfg.CommandTTL, true); err != nil {
				return nil, err
			}
		}
	}
	return s, nil
}

func (s *swarmSim) alive(name string, t time.Time) bool {
	at, ok := s.lostAt[name]
	return !ok || t.Before(at)
}

func (s *swarmSim) linkUp(a, b string, t time.Time) bool {
	return s.alive(a, t) && s.alive(b, t) && !inSpan(s.down[pairKey(a, b)], t)
}

func (s *swarmSim) anyLinkUp(a string, t time.Time) bool {
	if s.linkUp(a, swarmGroundName, t) {
		return true
	}
	for _, x := range s.agents {
		if x.name() != a && s.linkUp(a, x.name(), t) {
			return true
		}
	}
	return false
}

func (s *swarmSim) agent(name string) *swarmAgent {
	for _, a := range s.agents {
		if a.name() == name {
			return a
		}
	}
	return nil
}

// deliver tries every outbox item over its link. The sender keeps an item
// until it is delivered (a link-layer ack; Argo's relay uses end-to-end
// receipts) or it expires. Drops and corruption are seeded.
func (s *swarmSim) deliver(from *swarmNode, now time.Time) {
	kept := from.outbox[:0]
	for _, it := range from.outbox {
		if !now.Before(it.expires) {
			s.stats.Expired++
			continue
		}
		if !s.linkUp(from.keys.Name, it.to, now) {
			kept = append(kept, it)
			continue
		}
		r := s.rng.Float64()
		if r < s.cfg.DropP {
			s.stats.Dropped++
			kept = append(kept, it)
			continue
		}
		raw := it.raw
		corrupt := r < s.cfg.DropP+s.cfg.CorruptP
		if corrupt {
			raw = append([]byte(nil), it.raw...)
			raw[s.rng.IntN(len(raw))] ^= byte(1 + s.rng.IntN(255))
		}
		var node *swarmNode
		var handle func(swarmMsg, [32]byte, time.Time, *swarmSim)
		if it.to == swarmGroundName {
			node, handle = &s.ground.swarmNode, s.ground.handle
		} else if a := s.agent(it.to); a != nil {
			node, handle = &a.swarmNode, a.handle
		} else {
			s.stats.Rejected++
			continue
		}
		m, digest, dup, err := node.accept(raw, now)
		switch {
		case corrupt && err != nil:
			s.stats.CorruptRejected++
			kept = append(kept, it) // no ack: the sender retries
		case corrupt:
			s.stats.CorruptAccepted++
			handle(m, digest, now, s)
		case err != nil:
			s.stats.Rejected++
		case dup:
			s.stats.DupBundles++
		default:
			s.stats.Delivered++
			handle(m, digest, now, s)
		}
	}
	from.outbox = kept
}

// swarmReport is one run's outcome. Monitor latency is wall-clock and is
// left out of fixtures.
type swarmReport struct {
	Seed                                       uint64
	Agents, Tasks, Decisions, Allowed, Blocked int
	Reasons                                    map[string]int
	Undecided, Duplicates                      int
	Lost                                       []string
	Converged                                  bool
	Stats                                      swarmStats
	MonitorDecisions                           int
	MonitorMean, MonitorP99, MonitorMax        time.Duration
	GroundHeads                                map[string]SwarmHead
}

func (s *swarmSim) run() swarmReport {
	end := s.cfg.Start.Add(s.cfg.Duration)
	for now := s.cfg.Start; now.Before(end); now = now.Add(s.cfg.Step) {
		for _, a := range s.agents {
			if !a.lost && !s.alive(a.name(), now) {
				a.lost = true
			}
			a.step(now, s)
		}
		s.deliver(&s.ground.swarmNode, now)
		for _, a := range s.agents {
			if !a.lost {
				s.deliver(&a.swarmNode, now)
			}
		}
	}
	return s.report()
}

func (s *swarmSim) report() swarmReport {
	r := swarmReport{Seed: s.cfg.Seed, Agents: len(s.agents), Tasks: len(s.tasks), Reasons: map[string]int{},
		Stats: s.stats, Converged: true, GroundHeads: s.ground.heads}
	var lat []time.Duration
	var total time.Duration
	for _, a := range s.agents {
		if a.lost {
			r.Lost = append(r.Lost, a.name())
		}
		for _, rec := range a.log.recs {
			r.Decisions++
			if rec.Verdict == "allow" {
				r.Allowed++
			} else {
				r.Blocked++
				r.Reasons[rec.Reason]++
			}
		}
		r.MonitorDecisions += a.monitor.decisions
		total += a.monitor.total
		r.MonitorMax = max(r.MonitorMax, a.monitor.max)
		lat = append(lat, a.monitor.samples...)
	}
	if r.MonitorDecisions > 0 {
		r.MonitorMean = total / time.Duration(r.MonitorDecisions)
	}
	if len(lat) > 0 {
		sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
		r.MonitorP99 = lat[(len(lat)*99+99)/100-1]
	}
	for _, t := range s.tasks {
		switch n := len(s.decided[t.id]); {
		case n == 0:
			r.Undecided++
		case n > 1:
			r.Duplicates += n - 1
		}
	}
	// Converged: every live agent and the ground hold the same results.
	want := sortedNames(s.ground.results)
	for _, a := range s.agents {
		if !a.lost && strings.Join(sortedNames(a.results), ",") != strings.Join(want, ",") {
			r.Converged = false
		}
	}
	return r
}

func (r swarmReport) Text(latency bool) string {
	var b strings.Builder
	st := r.Stats
	fmt.Fprintf(&b, "swarm sim (R&D, ground only): seed %d, %d agents, %d tasks\n", r.Seed, r.Agents, r.Tasks)
	fmt.Fprintf(&b, "decisions %d: allowed %d, blocked %d (safe fallback ran %d)\n", r.Decisions, r.Allowed, r.Blocked, st.Fallbacks)
	for _, k := range sortedKeys(r.Reasons) {
		fmt.Fprintf(&b, "  blocked: %-32s %d\n", k, r.Reasons[k])
	}
	fmt.Fprintf(&b, "undecided %d, duplicate decisions %d, claims %d, yielded %d, decided while cut off %d\n",
		r.Undecided, r.Duplicates, st.Claims, st.Yielded, st.CutOffDecisions)
	fmt.Fprintf(&b, "bundles: sent %d, delivered %d, dropped %d, corrupted+rejected %d, corrupted+accepted %d, rejected %d, duplicate %d, expired %d, evicted %d\n",
		st.Sent, st.Delivered, st.Dropped, st.CorruptRejected, st.CorruptAccepted, st.Rejected, st.DupBundles, st.Expired, st.Evicted)
	fmt.Fprintf(&b, "lost nodes %v, results converged %v, longest result delay %s\n", r.Lost, r.Converged, st.MaxResultDelay)
	if latency {
		fmt.Fprintf(&b, "monitor latency (wall clock, %d decisions): mean %s, p99 %s, max %s\n",
			r.MonitorDecisions, r.MonitorMean, r.MonitorP99, r.MonitorMax)
	}
	return b.String()
}

// logs returns every agent's records, agent by agent in seq order, and their
// public signing keys.
func (s *swarmSim) logs() ([]SwarmRecord, map[string]ed25519.PublicKey) {
	var recs []SwarmRecord
	keys := map[string]ed25519.PublicKey{}
	for _, a := range s.agents {
		recs = append(recs, a.log.recs...)
		keys[a.name()] = a.keys.Sign.Public().(ed25519.PublicKey)
	}
	return recs, keys
}

// swarmKeysFile is the public material a verifier needs: signing keys and
// the heads the ground witnessed. No private keys.
type swarmKeysFile struct {
	Note   string               `json:"note"`
	Agents map[string]string    `json:"agents"` // base64 Ed25519 public keys
	Heads  map[string]SwarmHead `json:"heads"`
}

func parseSwarmKeys(b []byte) (map[string]ed25519.PublicKey, map[string]SwarmHead, error) {
	var kf swarmKeysFile
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(&kf); err != nil {
		return nil, nil, fmt.Errorf("swarm keys: %v", err)
	}
	keys := map[string]ed25519.PublicKey{}
	for n, v := range kf.Agents {
		k, err := base64.StdEncoding.DecodeString(v)
		if err != nil || len(k) != ed25519.PublicKeySize || !validSwarmName(n) {
			return nil, nil, fmt.Errorf("swarm keys: bad key for %q", n)
		}
		keys[n] = ed25519.PublicKey(k)
	}
	return keys, kf.Heads, nil
}
