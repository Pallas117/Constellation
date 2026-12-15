package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time      { return c.t }
func (c *fakeClock) add(d time.Duration) { c.t = c.t.Add(d) }
func newClock() *fakeClock               { return &fakeClock{t: time.Date(2026, 10, 23, 9, 0, 0, 0, time.UTC)} }
func writeTemp(t *testing.T, name string, data []byte) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

type testNode struct {
	*Relay
	alerts []string
}

func newNode(t *testing.T, name string, hub *memHubServer, clock *fakeClock) *testNode {
	t.Helper()
	n := &testNode{}
	n.Relay = &Relay{Dir: t.TempDir(), Keys: newTestKeys(t, name), InboxDir: t.TempDir(), Now: clock.now,
		Notify: func(title, msg string) { n.alerts = append(n.alerts, title+": "+msg) }}
	if hub != nil {
		n.Hub = hub.client(name)
	}
	return n
}

func (n *testNode) state(key string) string {
	st := n.load()
	if it, ok := st.Out[key]; ok {
		return it.State
	}
	return ""
}

func (n *testNode) onlyOutKey(t *testing.T) string {
	t.Helper()
	var keys []string
	for k, it := range n.load().Out {
		if !it.internal() {
			keys = append(keys, k)
		}
	}
	if len(keys) != 1 {
		t.Fatalf("want one outbound bundle, have %d", len(keys))
	}
	return keys[0]
}

var ctx = context.Background()

func TestRelayDeliversWithSignedReceipt(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx) // publishes ground-1's keys

	src := writeTemp(t, "pass-plan.txt", []byte("AOS 09:41 EL 62"))
	if _, n, err := a.Send(ctx, "ground-1", src, 0); err != nil || n != 1 {
		t.Fatalf("send: %d %v", n, err)
	}
	key := a.onlyOutKey(t)
	if r := a.Sync(ctx); r.Uploaded != 1 || a.state(key) != stateAtHub {
		t.Fatalf("upload: %+v %s", r, a.state(key))
	}
	if r := b.Sync(ctx); r.Received != 1 {
		t.Fatalf("receive: %+v", r)
	}
	inbox := b.Inbox()
	if len(inbox) != 1 || inbox[0].From != "judith" || inbox[0].Name != "pass-plan.txt" {
		t.Fatalf("inbox: %+v", inbox)
	}
	if got, _ := os.ReadFile(inbox[0].Path); string(got) != "AOS 09:41 EL 62" {
		t.Fatalf("content: %q", got)
	}
	if info, _ := os.Stat(inbox[0].Path); info.Mode().Perm() != 0o600 {
		t.Errorf("received file mode %v", info.Mode().Perm())
	}
	b.Sync(ctx) // uploads the receipt
	if r := a.Sync(ctx); r.Delivered != 1 || a.state(key) != stateDelivered {
		t.Fatalf("receipt: %+v %s", r, a.state(key))
	}
	if _, err := os.Stat(a.outPath(key)); !os.IsNotExist(err) {
		t.Error("a delivered bundle must be removed from the outbox")
	}
}

func TestRelayMultiChunkAndEmptyFiles(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	big := make([]byte, 2*chunkSize+123)
	_, _ = rand.Read(big)
	if _, n, err := a.Send(ctx, "ground-1", writeTemp(t, "telemetry.bin", big), 0); err != nil || n != 3 {
		t.Fatalf("send: %d %v", n, err)
	}
	if _, n, err := a.Send(ctx, "ground-1", writeTemp(t, "empty.txt", nil), 0); err != nil || n != 1 {
		t.Fatalf("empty send: %d %v", n, err)
	}
	a.Sync(ctx)
	b.Sync(ctx)
	got := map[string][]byte{}
	for _, r := range b.Inbox() {
		got[r.Name], _ = os.ReadFile(r.Path)
	}
	if !bytes.Equal(got["telemetry.bin"], big) || got["empty.txt"] == nil || len(got["empty.txt"]) != 0 {
		t.Fatalf("received %d files", len(got))
	}
}

func TestRelayReuploadsWhenHubLosesBundles(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	_, _, _ = a.Send(ctx, "ground-1", writeTemp(t, "f.txt", []byte("x")), 0)
	key := a.onlyOutKey(t)
	a.Sync(ctx)
	hub.wipe() // restored from an old backup before ground-1 came online
	clock.add(statusEvery)
	a.Sync(ctx) // recheck sees "unknown" and queues it again
	a.Sync(ctx)
	b.Sync(ctx)
	b.Sync(ctx)
	a.Sync(ctx)
	if a.state(key) != stateDelivered {
		t.Fatalf("after hub loss: %s", a.state(key))
	}
}

func TestRelayResendsReceiptForDuplicates(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	_, _, _ = a.Send(ctx, "ground-1", writeTemp(t, "f.txt", []byte("x")), 0)
	key := a.onlyOutKey(t)
	a.Sync(ctx)
	b.Sync(ctx) // delivered; receipt queued
	b.Sync(ctx) // receipt uploaded
	hub.wipe()  // ...and lost, with the tombstone
	clock.add(statusEvery)
	a.Sync(ctx) // unknown at the hub, no receipt: re-upload
	a.Sync(ctx)
	if r := b.Sync(ctx); r.Received != 0 || len(b.Inbox()) != 1 {
		t.Fatalf("duplicate must not be delivered twice: %+v", r)
	}
	b.Sync(ctx)
	a.Sync(ctx)
	if a.state(key) != stateDelivered {
		t.Fatalf("lost receipt never replaced: %s", a.state(key))
	}
}

func TestRelayWorksOfflineAndExpires(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	a.Sync(ctx) // learn ground-1's key while online
	hub.down = true
	if _, _, err := a.Send(ctx, "ground-1", writeTemp(t, "notes.md", []byte("x")), time.Hour); err != nil {
		t.Fatalf("sending while offline must queue, not fail: %v", err)
	}
	key := a.onlyOutKey(t)
	if r := a.Sync(ctx); r.HubUp || a.state(key) != stateQueued {
		t.Fatalf("offline: %+v %s", r, a.state(key))
	}
	clock.add(2 * time.Hour)
	if r := a.Sync(ctx); r.Expired != 1 || a.state(key) != stateExpired {
		t.Fatalf("expiry: %+v %s", r, a.state(key))
	}
	if len(a.alerts) == 0 || !strings.Contains(a.alerts[len(a.alerts)-1], "notes.md") {
		t.Errorf("expiry must say which file: %v", a.alerts)
	}
}

func TestRelayRestartKeepsQueue(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	a.Sync(ctx)
	hub.down = true
	_, _, _ = a.Send(ctx, "ground-1", writeTemp(t, "f.txt", []byte("survives")), 0)
	a.Sync(ctx)
	// A new process: same directories and keys, fresh Relay value.
	a2 := &Relay{Dir: a.Dir, Keys: a.Keys, InboxDir: a.InboxDir, Now: clock.now, Hub: hub.client("judith")}
	hub.down = false
	clock.add(retryMax)
	a2.Sync(ctx)
	b.Sync(ctx)
	if len(b.Inbox()) != 1 {
		t.Fatal("bundle queued before a restart was lost")
	}
}

func TestRelayRefusesForgedAndTamperedBundles(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1", "mallory")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	m := newNode(t, "mallory", hub, clock)
	b.Sync(ctx)
	a.Sync(ctx)
	m.Sync(ctx)
	// mallory signs as itself but claims to be judith: the hub refuses the upload.
	forged := testBundle()
	forged.Source, forged.Dest = "dtn://judith/", "dtn://ground-1/files"
	raw, _ := forged.Marshal()
	if err := hub.client("mallory").Put(ctx, raw); err == nil {
		t.Fatal("hub accepted a bundle whose source is not the uploader")
	}
	// A bundle judith really sent, altered in the hub's storage.
	_, _, _ = a.Send(ctx, "ground-1", writeTemp(t, "f.txt", []byte("genuine")), 0)
	a.Sync(ctx)
	for k, e := range hub.queues["ground-1"] {
		pb, _ := ParseBundle(e.raw)
		pb.Blocks[len(pb.Blocks)-1].Data[10] ^= 1
		e.raw, _ = pb.Marshal()
		hub.queues["ground-1"][k] = e
	}
	if r := b.Sync(ctx); r.Rejected != 1 || len(b.Inbox()) != 0 {
		t.Fatalf("tampered bundle: %+v", r)
	}
	if len(b.alerts) == 0 || !strings.Contains(b.alerts[0], "refused") {
		t.Errorf("a refused bundle must alert: %v", b.alerts)
	}
}

func TestRelayKeyPinningAlertsOnChange(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	a.Sync(ctx)
	before := a.Pins()["ground-1"].Fingerprint()
	// The hub now offers a different key for ground-1 (compromised hub, or re-enrollment).
	hub.keys["ground-1"] = newTestKeys(t, "ground-1").Public()
	clock.add(2 * time.Hour)
	a.Sync(ctx)
	if a.Pins()["ground-1"].Fingerprint() != before {
		t.Fatal("a changed key must not replace the pinned one silently")
	}
	if len(a.alerts) != 1 || !strings.Contains(a.alerts[0], "argo keys trust ground-1") {
		t.Fatalf("alerts: %v", a.alerts)
	}
	if k, err := a.TrustNew(ctx, "ground-1"); err != nil || a.Pins()["ground-1"].Fingerprint() != k.Fingerprint() {
		t.Fatal("argo keys trust must re-pin")
	}
}

func TestRelayUnknownSenderStaysOnHub(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	a.Sync(ctx)
	_, _, _ = a.Send(ctx, "ground-1", writeTemp(t, "f.txt", []byte("x")), 0)
	a.Sync(ctx)
	delete(hub.keys, "judith") // directory not yet showing the sender
	if r := b.Sync(ctx); r.Received != 0 || len(hub.queues["ground-1"]) != 1 {
		t.Fatalf("unknown sender: %+v, %d left on hub", r, len(hub.queues["ground-1"]))
	}
	hub.keys["judith"] = a.Keys.Public()
	if r := b.Sync(ctx); r.Received != 1 {
		t.Fatalf("after the key appears: %+v", r)
	}
}

func TestRelayDataMule(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b := newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx)
	a.Sync(ctx)
	b.Sync(ctx) // within the directory refresh interval: judith is not pinned yet
	// The ground station has no network at all from here on.
	b.Hub = nil
	_, _, _ = a.Send(ctx, "ground-1", writeTemp(t, "ephemeris.txt", []byte("TLE...")), 0)
	stick := t.TempDir()
	if n, err := a.MuleExport(stick); err != nil || n != 1 {
		t.Fatalf("export: %d %v", n, err)
	}
	// The carried key is never trusted by itself (VC-015): the operator checks the code
	// with judith's owner and trusts it.
	if r, err := b.MuleImport(ctx, stick); err != nil || r.Received != 0 || r.Held != 1 {
		t.Fatalf("import before trust: %+v %v held=%d", r, err, r.Held)
	}
	if _, err := b.TrustCarried(stick, "judith", a.Keys.Public().Fingerprint()); err != nil {
		t.Fatal(err)
	}
	if r, err := b.MuleImport(ctx, stick); err != nil || r.Received != 1 {
		t.Fatalf("import: %+v %v", r, err)
	}
	if r, _ := b.MuleImport(ctx, stick); r.Received != 0 || len(b.Inbox()) != 1 {
		t.Fatal("re-importing the same stick must not deliver twice")
	}
	back := t.TempDir() // the receipt rides back on the stick
	if n, _ := b.MuleExport(back); n != 1 {
		t.Fatalf("receipt export: %d", n)
	}
	if r, _ := a.MuleImport(ctx, back); r.Delivered != 1 {
		t.Fatalf("receipt import: %+v", r)
	}
}

func TestRelaySendChecks(t *testing.T) {
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a := newNode(t, "judith", hub, clock)
	for _, dev := range []string{"Ground", "../x", "judith", ""} {
		if _, _, err := a.Send(ctx, dev, writeTemp(t, "f", []byte("x")), 0); err == nil {
			t.Errorf("send to %q should fail", dev)
		}
	}
	if _, _, err := a.Send(ctx, "ground-1", writeTemp(t, "f", []byte("x")), 0); err == nil || !strings.Contains(err.Error(), "no published keys") {
		t.Errorf("unknown destination: %v", err)
	}
	if _, _, err := a.Send(ctx, "ground-1", t.TempDir(), 0); err == nil {
		t.Error("directories cannot be sent")
	}
}

func TestSafeName(t *testing.T) {
	for in, want := range map[string]string{
		"../../etc/passwd": "passwd", "..\\..\\x.txt": "x.txt", ".bashrc": "bashrc", "": "file",
		"a\x00b\nc.txt": "a_b_c.txt", "plan:v2.txt": "plan_v2.txt", "ok name.pdf": "ok name.pdf",
	} {
		if got := safeName(in); got != want {
			t.Errorf("safeName(%q) = %q, want %q", in, got, want)
		}
	}
	if len(safeName(strings.Repeat("x", 300))) != 128 {
		t.Error("names are capped at 128 bytes")
	}
}

func TestPathHealthTwoOfThree(t *testing.T) {
	var h pathHealth
	now := time.Now()
	for _, c := range []struct {
		ok   bool
		want bool
	}{{true, true}, {false, false}, {true, true}, {false, false}, {false, false}, {true, false}, {true, true}} {
		h.record(c.ok, now)
		if h.Up() != c.want {
			t.Fatalf("after %v: up=%v want %v (%v)", c.ok, h.Up(), c.want, h.Last)
		}
	}
}

// ---- VC-015: a carried folder is data, never a source of trust ----

// allocDuring reports the bytes allocated while f runs (no test here runs in parallel).
func allocDuring(f func()) uint64 {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	f()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// bigSparseFile makes a file of size bytes that takes no disk space.
func bigSparseFile(t *testing.T, path string, prefix []byte, size int64) {
	t.Helper()
	if err := os.WriteFile(path, prefix, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, size); err != nil {
		t.Fatal(err)
	}
}

// muleFromStranger: judith sends to ground-1, which has never seen judith's key and has no
// network; the bundle and judith's key reach it in a carried folder.
func muleFromStranger(t *testing.T) (a, b *testNode, stick string) {
	t.Helper()
	clock := newClock()
	hub := newMemHub(clock.now, "judith", "ground-1")
	a, b = newNode(t, "judith", hub, clock), newNode(t, "ground-1", hub, clock)
	b.Sync(ctx) // publishes ground-1; judith is not in the directory yet
	a.Sync(ctx) // judith learns ground-1
	b.Hub = nil
	if _, n, err := a.Send(ctx, "ground-1", writeTemp(t, "plan.txt", []byte("AOS 09:41")), 0); err != nil || n != 1 {
		t.Fatalf("send: %d %v", n, err)
	}
	stick = t.TempDir()
	if n, err := a.MuleExport(stick); err != nil || n != 1 {
		t.Fatalf("export: %d %v", n, err)
	}
	return a, b, stick
}

func TestMuleImportNeverPinsACarriedKey(t *testing.T) {
	a, b, stick := muleFromStranger(t)
	rep, err := b.MuleImport(ctx, stick)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := b.Pins()["judith"]; ok {
		t.Fatal("a carried folder pinned judith's key")
	}
	if rep.Received != 0 || rep.Held != 1 || len(b.Inbox()) != 0 {
		t.Fatalf("a bundle from an untrusted sender was not held: %+v held=%d", rep, rep.Held)
	}
	fp := a.Keys.Public().Fingerprint()
	if len(rep.Unpinned) != 1 || rep.Unpinned[0] != "judith "+fp {
		t.Fatalf("unpinned device not reported with its code: %q", rep.Unpinned)
	}
	if len(b.alerts) != 0 {
		t.Fatalf("alerts: %v", b.alerts)
	}
	// Only the operator's explicit trust, with the right code for the right device, pins it.
	for _, c := range []struct{ dev, code, want string }{
		{"judith", "", "does not match"},
		{"judith", "0000 0000 0000 0000 0000", "does not match"},
		{"ground-2", fp, "not ground-2"},
		{"ground-1", fp, "not ground-1"},
	} {
		if _, err := b.TrustCarried(stick, c.dev, c.code); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("trust %s %q: %v, want %q", c.dev, c.code, err, c.want)
		}
	}
	if _, ok := b.Pins()["judith"]; ok {
		t.Fatal("a refused trust pinned the key")
	}
	if _, err := b.TrustCarried(stick, "judith", strings.ToLower(strings.ReplaceAll(fp, " ", ""))); err != nil {
		t.Fatal(err)
	}
	if b.Pins()["judith"].Fingerprint() != fp {
		t.Fatal("argo keys trust from the folder must pin the checked key")
	}
	if rep, _ := b.MuleImport(ctx, stick); rep.Received != 1 || len(rep.Unpinned) != 0 {
		t.Fatalf("after trust: %+v %q", rep, rep.Unpinned)
	}
}

func TestMuleImportSkipsSymlinkedBundles(t *testing.T) {
	a, b, stick := muleFromStranger(t)
	b.Pins() // b trusts judith by another route for this test
	st := b.load()
	st.Pins["judith"] = a.Keys.Public()
	if err := b.save(st); err != nil {
		t.Fatal(err)
	}
	// Move the real bundle out of the folder and leave a symlink to it.
	matches, _ := filepath.Glob(filepath.Join(stick, "*.bundle"))
	if len(matches) != 1 {
		t.Fatalf("bundles: %v", matches)
	}
	outside := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.Rename(matches[0], outside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, matches[0]); err != nil {
		t.Fatal(err)
	}
	// And a symlink to a 64 MiB file, far over the bundle cap.
	huge := filepath.Join(t.TempDir(), "huge")
	bigSparseFile(t, huge, nil, 64<<20)
	if err := os.Symlink(huge, filepath.Join(stick, "huge.bundle")); err != nil {
		t.Fatal(err)
	}
	var rep SyncReport
	used := allocDuring(func() { rep, _ = b.MuleImport(ctx, stick) })
	if rep.Received != 0 || len(b.Inbox()) != 0 {
		t.Fatalf("a symlinked bundle was accepted: %+v", rep)
	}
	if used > 8<<20 {
		t.Fatalf("import allocated %d bytes: it read through a symlink", used)
	}
	if !reportMentions(rep, "huge.bundle") || !reportMentions(rep, filepath.Base(matches[0])) {
		t.Fatalf("skipped entries not reported: %v", rep.Errors)
	}
}

func TestMuleImportRefusesAnOversizedKeyFile(t *testing.T) {
	_, b, stick := muleFromStranger(t)
	keyFile := filepath.Join(stick, muleKeyFile)
	prefix, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	bigSparseFile(t, keyFile, prefix, 64<<20)
	var rep SyncReport
	used := allocDuring(func() { rep, _ = b.MuleImport(ctx, stick) })
	if used > 8<<20 {
		t.Fatalf("import allocated %d bytes: it read the whole key file", used)
	}
	if !reportMentions(rep, muleKeyFile) {
		t.Fatalf("oversized key file not reported: %v", rep.Errors)
	}
	if _, ok := b.Pins()["judith"]; ok {
		t.Fatal("an oversized key file pinned judith's key")
	}
}

func reportMentions(rep SyncReport, s string) bool {
	for _, e := range rep.Errors {
		if strings.Contains(e, s) {
			return true
		}
	}
	return false
}
