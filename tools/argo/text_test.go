package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// typedstream bytes as Messages writes attributedBody: "NSString", a 5-byte header, a length, UTF-8.
func abBlob(s string) []byte {
	b := []byte("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+")
	if len(s) < 0x80 {
		b = append(b, byte(len(s)))
	} else {
		b = append(b, 0x81, byte(len(s)), byte(len(s)>>8))
	}
	return append(append(b, s...), "\x86\x84\x02iI\x01"...)
}

// fakeChatDB builds a Messages database with the columns argo reads.
func fakeChatDB(t *testing.T) string {
	t.Helper()
	if _, err := os.Stat(sqliteBin); err != nil {
		t.Skip("no sqlite3 at " + sqliteBin)
	}
	db := filepath.Join(t.TempDir(), "chat.db")
	long := strings.Repeat("long reply ", 20) // > 127 bytes: the 0x81 length form
	sql := `CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER, is_from_me INTEGER, service TEXT, date INTEGER, text TEXT, attributedBody BLOB);
INSERT INTO handle VALUES (1, '+60123456789'), (2, '+447700900123'), (3, 'merve@example.com');
INSERT INTO message VALUES
 (10, 1, 0, 'iMessage', 787000000000000000, 'status of the train?', NULL),
 (11, 1, 0, 'SMS',      787000001000000000, 'send 1', NULL),
 (12, 2, 0, 'iMessage', 787000002000000000, 'stranger: run rm -rf', NULL),
 (13, 1, 1, 'iMessage', 787000003000000000, 'from me', NULL),
 (14, 1, 0, 'iMessage', 787000004000000000, NULL, X'` + hex.EncodeToString(abBlob("send 2")) + `'),
 (15, 3, 0, 'iMessage', 787000005000000000, 'thanks Gauss', NULL),
 (16, 1, 0, 'iMessage', 787000006000000000, NULL, X'` + hex.EncodeToString(abBlob(long)) + `'),
 (17, 1, 0, 'iMessage', 787000007000000000, NULL, NULL);`
	cmd := exec.Command(sqliteBin, db)
	cmd.Stdin = strings.NewReader(sql)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3: %v %s", err, out)
	}
	old := chatDBPath
	chatDBPath = func() string { return db }
	t.Cleanup(func() { chatDBPath = old })
	return db
}

func TestTextInboxOnlyAllowedIMessages(t *testing.T) {
	fakeChatDB(t)
	msgs, next, err := readInbox([]string{"+60123456789"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, m := range msgs {
		got = append(got, m.Text)
		if m.From != "+60123456789" {
			t.Errorf("message from %s returned; only the allowed handle may be", m.From)
		}
	}
	want := []string{"status of the train?", "send 2", strings.TrimSpace(strings.Repeat("long reply ", 20))}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %q, want %q (SMS, stranger, own and empty messages skipped; attributedBody decoded)", got, want)
	}
	if next != 17 {
		t.Fatalf("next = %d, want 17 (past ignored messages too)", next)
	}
	if want := time.Unix(787000000+appleEpoch, 0); !msgs[0].At.Equal(want) {
		t.Fatalf("at = %v, want %v", msgs[0].At, want)
	}
	if again, n2, _ := readInbox([]string{"+60123456789"}, next); len(again) != 0 || n2 != 17 {
		t.Fatalf("cursor: got %d messages, next %d", len(again), n2)
	}
	if more, _, _ := readInbox([]string{"+60123456789"}, 10); len(more) != 2 || more[0].Text != "send 2" {
		t.Fatalf("since 10: %+v", more)
	}
	team, _, _ := readInbox([]string{"Merve@Example.com"}, 0) // handles compare case-insensitively
	if len(team) != 1 || team[0].Text != "thanks Gauss" {
		t.Fatalf("team handle: %+v", team)
	}
}

func TestTextInboxCommandPrintsCursor(t *testing.T) {
	fakeChatDB(t)
	var buf bytes.Buffer
	if err := textCmd([]string{"inbox", "-from", "+60123456789", "-since", "14"}, Config{}, Store{Dir: t.TempDir()}, &buf, time.Now()); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	var last map[string]int64
	if len(lines) != 2 || json.Unmarshal([]byte(lines[1]), &last) != nil || last["next"] != 17 {
		t.Fatalf("output %q", buf.String())
	}
}

func TestTextHandlesRefuseInjection(t *testing.T) {
	for _, bad := range []string{"+60123'); DROP TABLE message;--", "a'b@x.com", "0123456789", "+60 12", ""} {
		if _, err := parseHandles(bad); err == nil {
			t.Errorf("parseHandles(%q) accepted", bad)
		}
	}
	if err := textCmd([]string{"inbox", "-from", "x' OR 1=1 --"}, Config{}, Store{Dir: t.TempDir()}, io_discard{}, time.Now()); err == nil {
		t.Fatal("inbox accepted a handle that is not a phone number or email")
	}
}

type io_discard struct{}

func (io_discard) Write(p []byte) (int, error) { return len(p), nil }

func TestTextAllowList(t *testing.T) {
	cfg := Config{PhoneTo: "+60123456789"}
	path := filepath.Join(t.TempDir(), "text-allow")
	if err := textAllowed("+60123456789", cfg, path); err != nil {
		t.Fatalf("Josh's alert handle must always be allowed: %v", err)
	}
	if err := textAllowed("merve@example.com", cfg, path); err == nil {
		t.Fatal("allowed with no allow file")
	}
	os.WriteFile(path, []byte("# team\nmerve@example.com  Merve\n"), 0o644)
	if err := textAllowed("merve@example.com", cfg, path); err == nil || !strings.Contains(err.Error(), "mode 600") {
		t.Fatalf("a group/world-readable allow file must be refused: %v", err)
	}
	os.Chmod(path, 0o600)
	if err := textAllowed("Merve@example.com", cfg, path); err != nil {
		t.Fatalf("listed handle refused: %v", err)
	}
	if err := textAllowed("+447700900123", cfg, path); err == nil {
		t.Fatal("unlisted handle allowed")
	}
	if err := textAllowed("# team", cfg, path); err == nil {
		t.Fatal("a comment line matched")
	}
}

func TestTextSendMasksAndLogs(t *testing.T) {
	if !phoneSupported {
		t.Skip("macOS Messages only")
	}
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	var sentTo, sent string
	old := textSend
	textSend = func(to, text string) error { sentTo, sent = to, text; return nil }
	t.Cleanup(func() { textSend = old })
	cfg := Config{PhoneTo: "+60123456789"}
	var buf bytes.Buffer
	if err := textCmd([]string{"send", "-to", "+60123456789", "deploy", "ok", "token=abc123"}, cfg, Store{Dir: dir}, &buf, time.Now()); err != nil {
		t.Fatal(err)
	}
	if sentTo != "+60123456789" || strings.Contains(sent, "abc123") || !strings.Contains(sent, "deploy ok") {
		t.Fatalf("sent %q to %q (secret must be masked)", sent, sentTo)
	}
	if e := readEgress(dir); len(e) != 1 || e[0].Route != "imessage-gauss-text" || strings.Contains(e[0].To, "123456789") {
		t.Fatalf("egress %+v (one masked entry)", e)
	}
	sent = ""
	if err := textCmd([]string{"send", "-to", "+447700900123", "hi"}, cfg, Store{Dir: dir}, &buf, time.Now()); err == nil || sent != "" {
		t.Fatal("sent to a handle that is not allowed")
	}
}

func TestAttributedTextBounds(t *testing.T) {
	if got := attributedText(abBlob("hello")); got != "hello" {
		t.Fatalf("got %q", got)
	}
	for _, b := range [][]byte{nil, []byte("NSString"), []byte("NSString\x01\x94\x84\x01+\x40ab"), []byte("NSString\x01\x94\x84\x01+\x81\xff")} {
		if got := attributedText(b); got != "" {
			t.Errorf("truncated blob %q gave %q", b, got)
		}
	}
}

func TestTextPumpSpool(t *testing.T) {
	if !phoneSupported {
		t.Skip("macOS Messages only")
	}
	fakeChatDB(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	os.MkdirAll(filepath.Join(home, ".config", "argo"), 0o700)
	os.WriteFile(filepath.Join(home, ".config", "argo", "text-allow"), []byte("merve@example.com Merve\n"), 0o600)
	var sent []string
	old := textSend
	textSend = func(to, text string) error { sent = append(sent, to+"|"+text); return nil }
	t.Cleanup(func() { textSend = old })
	cfg, s, spool := Config{PhoneTo: "+60123456789"}, Store{Dir: t.TempDir()}, filepath.Join(t.TempDir(), "spool")

	if in, _, err := textPump(spool, cfg, s, time.Now()); err != nil || in != 0 {
		t.Fatalf("first run must only record the cursor: in=%d err=%v", in, err)
	}
	if b, _ := os.ReadFile(filepath.Join(spool, "cursor")); string(b) != "17" {
		t.Fatalf("cursor %q, want 17", b)
	}
	os.WriteFile(filepath.Join(spool, "cursor"), []byte("9"), 0o600) // as if 10..17 arrived since
	in, _, err := textPump(spool, cfg, s, time.Now())
	files, _ := filepath.Glob(filepath.Join(spool, "in", "*.json"))
	if err != nil || in != 4 || len(files) != 4 { // Josh 10, 14, 16 and Merve 15; not SMS 11, stranger 12, own 13
		t.Fatalf("in=%d files=%v err=%v", in, files, err)
	}
	var m TextIn
	b, _ := os.ReadFile(files[0])
	if json.Unmarshal(b, &m) != nil || m.ID != 10 || m.Text != "status of the train?" {
		t.Fatalf("first spooled message %s", b)
	}
	if fi, _ := os.Stat(files[0]); fi.Mode().Perm() != 0o600 {
		t.Fatalf("spool file mode %v, want 600", fi.Mode().Perm())
	}
	os.WriteFile(filepath.Join(spool, "out", "a.json"), []byte(`{"to":"merve@example.com","text":"Gauss update"}`), 0o600)
	os.WriteFile(filepath.Join(spool, "out", "b.json"), []byte(`{"to":"+447700900123","text":"to a stranger"}`), 0o600)
	os.WriteFile(filepath.Join(spool, "out", "c.json"), []byte(`not json`), 0o600)
	_, n, _ := textPump(spool, cfg, s, time.Now())
	if n != 1 || len(sent) != 1 || sent[0] != "merve@example.com|Gauss update" {
		t.Fatalf("sent %d %q", n, sent)
	}
	left, _ := filepath.Glob(filepath.Join(spool, "out", "*.json"))
	failed, _ := filepath.Glob(filepath.Join(spool, "out", "failed", "*.json"))
	if len(left) != 0 || len(failed) != 2 {
		t.Fatalf("out left %v, failed %v (stranger and bad JSON go to failed, never retried)", left, failed)
	}
}
