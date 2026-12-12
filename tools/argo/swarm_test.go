package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// quietSwarm: links always up, no drops or corruption, explicit tasks.
func quietSwarm(agents int, tasks ...swarmTaskSpec) swarmConfig {
	c := defaultSwarmConfig(7, agents)
	c.Duration = 6 * time.Hour
	c.ISLUp, c.ISLDown, c.GroundUp, c.GroundDown = 0, 0, 0, 0
	c.DropP, c.CorruptP = 0, 0
	c.TaskList = append([]swarmTaskSpec{}, tasks...)
	return c
}

func runSwarm(t *testing.T, c swarmConfig) (*swarmSim, swarmReport) {
	t.Helper()
	s, err := newSwarmSim(c)
	if err != nil {
		t.Fatal(err)
	}
	r := s.run()
	t.Log("\n" + r.Text(true))
	recs, keys := s.logs()
	if _, err := VerifySwarmLog(recs, keys, s.ground.heads); err != nil {
		t.Fatalf("decision log does not verify: %v", err)
	}
	if r.Stats.CorruptAccepted != 0 || r.Stats.Rejected != 0 {
		t.Fatalf("a corrupted or invalid bundle got through: %+v", r.Stats)
	}
	return s, r
}

func swarmRecord(t *testing.T, s *swarmSim, task string) SwarmRecord {
	t.Helper()
	recs, _ := s.logs()
	for _, r := range recs {
		if r.Task == task {
			return r
		}
	}
	t.Fatalf("no decision for %s", task)
	return SwarmRecord{}
}

func TestSwarmMessageRoundTrip(t *testing.T) {
	g, _ := swarmSimKeys(1, swarmGroundName)
	a, _ := swarmSimKeys(1, "sw-1")
	b, _ := swarmSimKeys(1, "sw-2")
	peers := map[string]PeerKey{swarmGroundName: g.Public(), "sw-1": a.Public(), "sw-2": b.Public()}
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	cmd := swarmMsg{Type: swarmCommand, From: swarmGroundName, Seq: 1, Task: "t1", Action: actObserve, Param: 30, At: dtnTime(now), Owner: "sw-1"}
	pk := a.Public()
	raw, _, err := swarmPack(g, "sw-1", cmd, now, time.Hour, &pk)
	if err != nil {
		t.Fatal(err)
	}
	m, _, _, err := swarmUnpack(raw, a, peers, now)
	if err != nil || m.Task != "t1" || m.Param != 30 || m.Owner != "sw-1" {
		t.Fatalf("sealed command: %+v %v", m, err)
	}
	if bytes.Contains(raw, []byte("observe")) {
		t.Fatal("sealed command payload is readable in transit")
	}
	for name, tc := range map[string]struct {
		raw []byte
		me  NodeKeys
		at  time.Time
	}{
		"wrong recipient": {raw, b, now},
		"expired":         {raw, a, now.Add(time.Hour)},
	} {
		if _, _, _, err := swarmUnpack(tc.raw, tc.me, peers, tc.at); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// An unsealed command, a sender nobody pinned, and a message naming
	// another sender are all refused.
	plain, _, _ := swarmPack(g, "sw-1", cmd, now, time.Hour, nil)
	if _, _, _, err := swarmUnpack(plain, a, peers, now); err == nil || !strings.Contains(err.Error(), "unsealed") {
		t.Errorf("unsealed command: %v", err)
	}
	stranger, _ := swarmSimKeys(2, "sw-9")
	hb := swarmMsg{Type: swarmHeartbeat, From: "sw-9", Seq: 1}
	r2, _, _ := swarmPack(stranger, "sw-1", hb, now, time.Hour, nil)
	if _, _, _, err := swarmUnpack(r2, a, peers, now); err == nil || !strings.Contains(err.Error(), "unknown sender") {
		t.Errorf("unknown sender: %v", err)
	}
	hb.From = "sw-2"
	r3, _, _ := swarmPack(a, "sw-2", hb, now, time.Hour, nil)
	if _, _, _, err := swarmUnpack(r3, b, peers, now); err == nil {
		t.Error("message naming another sender accepted")
	}
}

// Failure mode: corrupted message. Every single-byte flip of a signed and of a
// sealed bundle is refused, a re-CRC'd edit fails the signature, and in a
// noisy run no corrupted bundle is ever accepted while every task is decided.
func TestSwarmCorruptedMessageRejected(t *testing.T) {
	g, _ := swarmSimKeys(1, swarmGroundName)
	a, _ := swarmSimKeys(1, "sw-1")
	peers := map[string]PeerKey{swarmGroundName: g.Public(), "sw-1": a.Public()}
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	pk := a.Public()
	m := swarmMsg{Type: swarmCommand, From: swarmGroundName, Seq: 1, Task: "t1", Action: actManeuver, Param: 100, Owner: "sw-1"}
	sealed, _, _ := swarmPack(g, "sw-1", m, now, time.Hour, &pk)
	m.Type = swarmHeartbeat
	signed, _, _ := swarmPack(g, "sw-1", m, now, time.Hour, nil)
	for name, raw := range map[string][]byte{"signed": signed, "sealed": sealed} {
		for i := range raw {
			c := append([]byte(nil), raw...)
			c[i] ^= 0x01
			if _, _, _, err := swarmUnpack(c, a, peers, now); err == nil {
				t.Fatalf("%s: flip at byte %d accepted", name, i)
			}
		}
	}
	// A deliberate edit with valid CRCs: the signature catches it.
	b, err := ParseBundle(signed)
	if err != nil {
		t.Fatal(err)
	}
	p := &b.Blocks[len(b.Blocks)-1]
	p.Data = bytes.Replace(p.Data, []byte("maneuver"), []byte("observe!"), 1)
	edited, _ := b.Marshal()
	if _, _, _, err := swarmUnpack(edited, a, peers, now); err == nil || !strings.Contains(err.Error(), "signature") {
		t.Fatalf("edited bundle: %v", err)
	}

	c := quietSwarm(3,
		swarmTaskSpec{ID: "t1", Action: actObserve, Param: 60, Owner: "sw-1", At: 30 * time.Minute},
		swarmTaskSpec{ID: "t2", Action: actDownlink, Param: 64, Owner: "sw-2", At: time.Hour},
		swarmTaskSpec{ID: "t3", Action: actObserve, Param: 60, Owner: "sw-3", At: 2 * time.Hour})
	c.CorruptP = 0.3
	_, r := runSwarm(t, c)
	if r.Stats.CorruptRejected == 0 || r.Undecided != 0 || !r.Converged {
		t.Fatalf("want corrupted bundles rejected and every task decided: %+v", r)
	}
}

// Failure mode: outage then resync. sw-1 is cut off from everyone while its
// tasks fall due; it decides them anyway, and the results reach every peer
// and the ground after the link returns.
func TestSwarmOutageResync(t *testing.T) {
	c := quietSwarm(3,
		swarmTaskSpec{ID: "t1", Action: actObserve, Param: 60, Owner: "sw-1", At: time.Hour},
		swarmTaskSpec{ID: "t2", Action: actDownlink, Param: 64, Owner: "sw-1", At: 90 * time.Minute},
		swarmTaskSpec{ID: "t3", Action: actObserve, Param: 60, Owner: "sw-2", At: 2 * time.Hour})
	c.Outages = []swarmOutage{{A: "sw-1", From: 30 * time.Minute, To: 3 * time.Hour}}
	c.FailTimeout = 4 * time.Hour // a partition this long is not a loss here; see the node-loss test
	c.DropP = 0.1
	s, r := runSwarm(t, c)
	if r.Stats.CutOffDecisions != 2 {
		t.Errorf("decided while cut off = %d, want 2", r.Stats.CutOffDecisions)
	}
	if r.Undecided != 0 || r.Duplicates != 0 || !r.Converged {
		t.Fatalf("no resync: %+v", r)
	}
	if r.Stats.MaxResultDelay < 90*time.Minute {
		t.Errorf("longest result delay %s; the t1 result waited out the outage", r.Stats.MaxResultDelay)
	}
	for _, a := range s.agents {
		if a.results["t1"] != "sw-1" || a.results["t2"] != "sw-1" {
			t.Errorf("%s did not learn sw-1's results: %v", a.name(), a.results)
		}
	}
}

// Failure mode: node loss. sw-2 is lost before its tasks are due; its backup
// (sw-3) notices the silent heartbeats, claims the tasks and decides them.
func TestSwarmNodeLoss(t *testing.T) {
	c := quietSwarm(3,
		swarmTaskSpec{ID: "t1", Action: actObserve, Param: 60, Owner: "sw-2", At: time.Hour},
		swarmTaskSpec{ID: "t2", Action: actDownlink, Param: 64, Owner: "sw-2", At: 2 * time.Hour},
		swarmTaskSpec{ID: "t3", Action: actObserve, Param: 60, Owner: "sw-1", At: 2 * time.Hour})
	c.Lose = map[string]time.Duration{"sw-2": 20 * time.Minute}
	s, r := runSwarm(t, c)
	if r.Undecided != 0 || r.Duplicates != 0 || r.Stats.Claims != 2 || !r.Converged {
		t.Fatalf("failover: %+v", r)
	}
	if len(r.Lost) != 1 || r.Lost[0] != "sw-2" {
		t.Fatalf("lost = %v", r.Lost)
	}
	for _, id := range []string{"t1", "t2"} {
		if got := s.decided[id]; len(got) != 1 || got[0] != "sw-3" {
			t.Errorf("%s decided by %v, want the backup sw-3", id, got)
		}
	}
	// The claim waits for the fail timeout after sw-2's last heartbeat (sent at
	// 10 min; heartbeats go every 10 min and it was lost at 20).
	if at := fromDTNTime(swarmRecord(t, s, "t1").At); at.Before(c.Start.Add(10*time.Minute + c.FailTimeout)) {
		t.Errorf("t1 claimed at %s, before the fail timeout", at)
	}
}

// Partition, not loss: with a fail timeout shorter than the outage, the
// backup claims and both sides decide. The testbed counts it; the owner
// yields only if the claim reaches it first. (Open risk: needs quorum.)
func TestSwarmPartitionCountsDuplicates(t *testing.T) {
	c := quietSwarm(3, swarmTaskSpec{ID: "t1", Action: actObserve, Param: 60, Owner: "sw-1", At: 2 * time.Hour})
	c.Outages = []swarmOutage{{A: "sw-1", From: 30 * time.Minute, To: 4 * time.Hour}}
	_, r := runSwarm(t, c)
	if r.Duplicates != 1 || r.Stats.Claims != 1 {
		t.Fatalf("want the duplicate counted: %+v", r)
	}
}

// Failure mode: capability expired -> blocked, and the safe fallback runs.
func TestSwarmCapabilityExpiredBlocked(t *testing.T) {
	c := quietSwarm(3,
		swarmTaskSpec{ID: "ok", Action: actObserve, Param: 60, Owner: "sw-1", At: 30 * time.Minute},
		swarmTaskSpec{ID: "late", Action: actObserve, Param: 60, Owner: "sw-1", At: 2 * time.Hour},
		swarmTaskSpec{ID: "nogrant", Action: actManeuver, Param: 100, Owner: "sw-3", At: 30 * time.Minute})
	c.GrantExpiry = map[string]time.Duration{"sw-1": time.Hour}
	s, r := runSwarm(t, c)
	want := map[string]string{"ok": "", "late": "capability: expired", "nogrant": "capability: action not granted"}
	for id, reason := range want {
		rec := swarmRecord(t, s, id)
		if reason == "" {
			if rec.Verdict != "allow" || rec.Executed != rec.Proposed {
				t.Errorf("%s: %+v", id, rec)
			}
			continue
		}
		if rec.Verdict != "block" || rec.Executed != actHold || rec.Reason != reason || rec.Score != 0 {
			t.Errorf("%s: %+v, want blocked (%s) with hold", id, rec, reason)
		}
	}
	if r.Blocked != 2 || r.Stats.Fallbacks != 2 {
		t.Errorf("blocked %d, fallbacks %d", r.Blocked, r.Stats.Fallbacks)
	}
	// A grant forged for another agent's key does not verify.
	a := s.agents[0]
	forged := a.grant
	forged.Expires += uint64(24 * time.Hour / time.Millisecond)
	if err := forged.check(a.issuer, a.name(), a.keys.Sign.Public().(ed25519.PublicKey), actObserve, c.Start); err == nil {
		t.Error("extended grant still verifies")
	}
}

// Failure mode: budget exceeded -> blocked; the next period refills it.
func TestSwarmBudgetExceededBlocked(t *testing.T) {
	c := quietSwarm(3,
		swarmTaskSpec{ID: "big", Action: actObserve, Param: 600, Owner: "sw-1", At: 10 * time.Minute},    // 5000 mWh
		swarmTaskSpec{ID: "over", Action: actObserve, Param: 10, Owner: "sw-1", At: 20 * time.Minute},    // 2050 mWh
		swarmTaskSpec{ID: "tx", Action: actDownlink, Param: 2048, Owner: "sw-2", At: 20 * time.Minute},   // 2 MiB
		swarmTaskSpec{ID: "refill", Action: actObserve, Param: 10, Owner: "sw-1", At: 100 * time.Minute}) // next period
	c.Budget = swarmBudget{Period: 90 * time.Minute, EnergyMWh: 6000, TxBytes: 1 << 20}
	s, _ := runSwarm(t, c)
	for id, want := range map[string]string{"big": "ok", "over": "budget: energy", "tx": "budget: transmit", "refill": "ok"} {
		if got := swarmRecord(t, s, id).Reason; got != want {
			t.Errorf("%s: reason %q, want %q", id, got, want)
		}
	}
}

// Physical limit -> blocked, even for an agent granted the action.
func TestSwarmPhysicalLimitBlocked(t *testing.T) {
	c := quietSwarm(3,
		swarmTaskSpec{ID: "burn", Action: actManeuver, Param: 800, Owner: "sw-2", At: 10 * time.Minute},
		swarmTaskSpec{ID: "trim", Action: actManeuver, Param: 50, Owner: "sw-2", At: 20 * time.Minute})
	s, _ := runSwarm(t, c)
	if got := swarmRecord(t, s, "burn"); got.Reason != "limit: maneuver" || got.Executed != actHold {
		t.Errorf("burn: %+v", got)
	}
	if got := swarmRecord(t, s, "trim"); got.Verdict != "allow" {
		t.Errorf("trim: %+v", got)
	}
}

type panicScorer struct{}

func (panicScorer) Score(SwarmProposal, SwarmContext) SwarmScore { panic("scorer bug") }

type allowAll struct{}

func (allowAll) Score(SwarmProposal, SwarmContext) SwarmScore {
	return SwarmScore{Allow: true, Score: 5000}
}

// The monitor fails closed: a panicking scorer, an empty chain and an
// out-of-range score all block.
func TestSwarmMonitorFailsClosed(t *testing.T) {
	for name, sc := range map[string]SwarmScorer{
		"panic":        swarmChain{swarmRules{}, panicScorer{}},
		"empty chain":  swarmChain{},
		"out of range": allowAll{},
	} {
		c := quietSwarm(2, swarmTaskSpec{ID: "t1", Action: actObserve, Param: 60, Owner: "sw-1", At: 10 * time.Minute})
		c.Scorer = sc
		s, r := runSwarm(t, c)
		if rec := swarmRecord(t, s, "t1"); rec.Verdict != "block" || rec.Executed != actHold || r.Blocked != 1 {
			t.Errorf("%s: %+v", name, rec)
		}
	}
}

// Failure mode: tampered log. Edits, reordering, a missing record, a cut
// tail and a forged record are each detected.
func TestSwarmLogTamperDetected(t *testing.T) {
	var tasks []swarmTaskSpec
	for i, id := range []string{"a", "b", "c", "d", "e"} {
		tasks = append(tasks, swarmTaskSpec{ID: id, Action: actObserve, Param: 10, Owner: "sw-1", At: time.Duration(10*(i+1)) * time.Minute})
	}
	s, _ := runSwarm(t, quietSwarm(2, tasks...))
	recs, keys := s.logs()
	heads := map[string]SwarmHead{"sw-1": s.agents[0].log.Head()}
	if _, err := VerifySwarmLog(recs, keys, heads); err != nil {
		t.Fatal(err)
	}
	clone := func() []SwarmRecord { return append([]SwarmRecord(nil), recs...) }
	cases := map[string]struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{}
	edited := clone()
	edited[2].Param = 600
	cases["edited"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{edited, nil, "bad signature"}
	swapped := clone()
	swapped[1], swapped[2] = swapped[2], swapped[1]
	cases["reordered"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{swapped, nil, "missing"}
	swapped2 := clone()
	swapped2 = append(swapped2[:3:3], swapped2[2]) // repeat record 3
	cases["repeated"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{swapped2, nil, "out of order or repeated"}
	missing := append(clone()[:2:2], recs[3:]...)
	cases["missing middle"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{missing, nil, "missing"}
	cases["cut tail"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{clone()[:3], heads, "missing tail"}
	// A forger without the agent's key re-signs with another key.
	other, _ := swarmSimKeys(99, "sw-1")
	forged := clone()
	l := &swarmLog{keys: other, max: 10}
	for i := range forged {
		f := forged[i]
		f.Sig = ""
		forged[i], _ = l.append(f)
	}
	cases["forged"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{forged, nil, "bad signature"}
	// Even the agent's own key can't make "allow" with "hold" pass.
	own := &swarmLog{keys: s.agents[0].keys, max: 10}
	lie, _ := own.append(SwarmRecord{Task: "x", Proposed: actManeuver, Executed: actHold, Verdict: "allow"})
	cases["inconsistent verdict"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{[]SwarmRecord{lie}, nil, "does not match"}
	// The full log rewritten (by the key holder) differs from the witnessed head.
	rewritten := &swarmLog{keys: s.agents[0].keys, max: 10}
	var rw []SwarmRecord
	for _, r := range recs {
		if r.Agent == "sw-1" {
			r.Param++
			r, _ = rewritten.append(r)
		}
		rw = append(rw, r)
	}
	cases["rewritten after witness"] = struct {
		recs  []SwarmRecord
		heads map[string]SwarmHead
		want  string
	}{rw, heads, "differs from the head"}
	for name, tc := range cases {
		_, err := VerifySwarmLog(tc.recs, keys, tc.heads)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: err = %v, want %q", name, err, tc.want)
		}
	}
}

// One example run with every fault: seeded outages, drops, corruption, a lost
// node, an expiring grant and over-limit tasks. It must be deterministic and
// its log must verify. ARGO_WRITE_FIXTURES=1 rewrites testdata/swarm.
func TestSwarmExampleRun(t *testing.T) {
	run := func() (*swarmSim, swarmReport) {
		c := defaultSwarmConfig(1, 5)
		c.Lose = map[string]time.Duration{"sw-2": 5 * time.Hour}
		c.GrantExpiry = map[string]time.Duration{"sw-3": 8 * time.Hour}
		return runSwarm(t, c)
	}
	s, r := run()
	if r.Blocked == 0 || r.Stats.CorruptRejected == 0 || r.Stats.Dropped == 0 || r.Stats.Claims == 0 {
		t.Fatalf("the example should exercise every fault: %+v", r)
	}
	t.Logf("monitor: %d decisions, %d blocked, added latency mean %s p99 %s max %s (wall clock)",
		r.MonitorDecisions, r.Blocked, r.MonitorMean, r.MonitorP99, r.MonitorMax)
	recs, keys := s.logs()
	var logBuf bytes.Buffer
	enc := json.NewEncoder(&logBuf)
	for _, rec := range recs {
		_ = enc.Encode(rec)
	}
	kf := swarmKeysFile{Note: "Simulation test keys derived from the seed (public halves only). Never use them for anything real.",
		Agents: map[string]string{}, Heads: s.ground.heads}
	for n, k := range keys {
		kf.Agents[n] = base64.StdEncoding.EncodeToString(k)
	}
	keysJSON, _ := json.MarshalIndent(kf, "", "  ")
	keysJSON = append(keysJSON, '\n')
	rep, err := VerifySwarmLog(recs, keys, s.ground.heads)
	if err != nil {
		t.Fatal(err)
	}
	summary := "Replay of tools/argo/testdata/swarm/example-seed1.jsonl (R&D, ground only, simulated).\n" +
		"Check: argo swarm verify example-seed1.jsonl example-seed1.keys.json\n\n" + r.Text(false) + "\n" + rep.Text()

	// Determinism: a second run produces the same log byte for byte.
	s2, _ := run()
	recs2, _ := s2.logs()
	var buf2 bytes.Buffer
	enc2 := json.NewEncoder(&buf2)
	for _, rec := range recs2 {
		_ = enc2.Encode(rec)
	}
	if !bytes.Equal(logBuf.Bytes(), buf2.Bytes()) {
		t.Fatal("the same seed gave a different decision log")
	}

	dir := filepath.Join("testdata", "swarm")
	files := map[string][]byte{
		"example-seed1.jsonl":     logBuf.Bytes(),
		"example-seed1.keys.json": keysJSON,
		"example-seed1.summary":   []byte(summary),
	}
	if os.Getenv("ARGO_WRITE_FIXTURES") == "1" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		for n, b := range files {
			if err := os.WriteFile(filepath.Join(dir, n), b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	for n, b := range files {
		got, err := os.ReadFile(filepath.Join(dir, n))
		if err != nil {
			t.Fatalf("%v (regenerate with ARGO_WRITE_FIXTURES=1)", err)
		}
		if !bytes.Equal(got, b) {
			t.Errorf("%s differs from this run (regenerate with ARGO_WRITE_FIXTURES=1 if the change is intended)", n)
		}
	}
}

func TestSwarmCmd(t *testing.T) {
	var out bytes.Buffer
	code, err := swarmCmd([]string{"verify", "testdata/swarm/example-seed1.jsonl", "testdata/swarm/example-seed1.keys.json"}, &out)
	if err != nil || code != 0 || !strings.Contains(out.String(), "verified:") {
		t.Fatalf("verify fixture: %d %v %s", code, err, out.String())
	}
	raw, err := os.ReadFile("testdata/swarm/example-seed1.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	bad := filepath.Join(t.TempDir(), "bad.jsonl")
	os.WriteFile(bad, bytes.Replace(raw, []byte(`"verdict":"block"`), []byte(`"verdict":"allow"`), 1), 0o600)
	out.Reset()
	if code, err := swarmCmd([]string{"verify", bad, "testdata/swarm/example-seed1.keys.json"}, &out); err != nil || code != 1 {
		t.Fatalf("tampered log: %d %v %s", code, err, out.String())
	}
	out.Reset()
	if code, err := swarmCmd([]string{"sim", "-seed", "3", "-agents", "3", "-hours", "6"}, &out); err != nil || code != 0 ||
		!strings.Contains(out.String(), "monitor latency") || !strings.Contains(out.String(), "verified:") {
		t.Fatalf("sim: %d %v %s", code, err, out.String())
	}
	if code, _ := swarmCmd([]string{"sim", "-agents", "40"}, &out); code != 2 {
		t.Error("40 agents accepted")
	}
}

// Bounded resources: the outbox evicts its oldest item at the cap, and a
// full decision log blocks the action (no record, no action).
func TestSwarmBoundedQueues(t *testing.T) {
	s, err := newSwarmSim(quietSwarm(2))
	if err != nil {
		t.Fatal(err)
	}
	a := s.agents[0]
	now := s.cfg.Start
	for range swarmMaxOutbox + 10 {
		if err := a.send("sw-2", swarmMsg{Type: swarmHeartbeat}, now, time.Hour, false); err != nil {
			t.Fatal(err)
		}
	}
	if len(a.outbox) != swarmMaxOutbox || s.stats.Evicted != 10 {
		t.Fatalf("outbox %d, evicted %d", len(a.outbox), s.stats.Evicted)
	}
	a.log.max = 0
	a.decide(&swarmTask{id: "t1", action: actObserve, param: 10, owner: a.name(), at: now}, now, s)
	if len(a.log.recs) != 0 || s.stats.Unlogged != 1 || s.stats.Fallbacks != 1 || len(s.decided["t1"]) != 0 {
		t.Fatalf("full log: recs %d, stats %+v", len(a.log.recs), s.stats)
	}
}
