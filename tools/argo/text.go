package main

// Two-way texting for a Gauss identity (GAU-306): Messages on this Mac is signed into a separate
// "Gauss" Apple ID, so texts from it reach people as "Gauss" and their replies land here.
//
//   argo text inbox -from <handle>[,<handle>...] [-since <rowid>]
//       New incoming iMessages from those handles, oldest first, as JSON lines, then one
//       {"next": <rowid>} line: pass it as -since next time. Read-only; needs Full Disk Access.
//   argo text send -to <handle> <message>
//       One iMessage to Josh's alert handle or a handle listed in ~/.config/argo/text-allow.
//   argo text pump -spool <dir>
//       For a LaunchAgent whose program is argo itself: new iMessages from the allowed handles go into
//       <dir>/in/<rowid>.json, and each <dir>/out/*.json ({"to","text"}) is sent and removed. The handler
//       (gauss-text) only reads and writes the spool, so it never holds Full Disk Access or the Messages
//       automation grant: macOS gives both to argo, and to any child argo starts, so argo starts none.
//
// Rules: SMS is never read (an SMS sender can be spoofed; an iMessage is bound to an Apple ID) and
// never sent (carriers read it). Handles must pass handleRe, so nothing reaches SQL or AppleScript
// unchecked. What leaves goes through Mask and the egress log. Which sender may make Claude do
// what is the caller's policy (gauss-text, local): Argo only reads and sends.

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	textInboxMax = 50   // messages per call; the cursor brings the rest next time
	textRuneMax  = 2000 // longest text read or sent
	appleEpoch   = 978307200
)

// TextIn is one incoming message as `argo text inbox` prints it.
type TextIn struct {
	ID   int64     `json:"id"`
	From string    `json:"from"`
	At   time.Time `json:"at"`
	Text string    `json:"text"`
}

var (
	chatDBPath = func() string { return filepath.Join(os.Getenv("HOME"), "Library", "Messages", "chat.db") }
	sqliteBin  = "/usr/bin/sqlite3"
	textSend   = func(to, text string) error { return sendVia("iMessage", to, text) } // replaced in tests
)

func textCmd(args []string, cfg Config, s Store, w io.Writer, now time.Time) error {
	if len(args) == 0 {
		return errors.New("usage: argo text inbox -from <handle,...> [-since <rowid>] | argo text send -to <handle> <message>")
	}
	switch args[0] {
	case "inbox":
		fs := flag.NewFlagSet("text inbox", flag.ContinueOnError)
		from := fs.String("from", "", "comma-separated handles whose messages to return")
		since := fs.Int64("since", 0, "return only messages after this rowid")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		handles, err := parseHandles(*from)
		if err != nil {
			return err
		}
		msgs, next, err := readInbox(handles, *since)
		if err != nil {
			return err
		}
		enc := json.NewEncoder(w)
		for _, m := range msgs {
			if err := enc.Encode(m); err != nil {
				return err
			}
		}
		return enc.Encode(map[string]int64{"next": next})
	case "send":
		fs := flag.NewFlagSet("text send", flag.ContinueOnError)
		to := fs.String("to", "", "recipient handle")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		msg := strings.TrimSpace(strings.Join(fs.Args(), " "))
		if msg == "" {
			return errors.New("usage: argo text send -to <handle> <message>")
		}
		if !phoneSupported {
			return errors.New("texting goes through macOS Messages; not available on this host")
		}
		if err := textAllowed(*to, cfg, textAllowPath()); err != nil {
			return err
		}
		text := cutRunes(Mask(msg), textRuneMax)
		if egressHeld(s.Dir) {
			return errors.New("sends are held (`argo egress on` releases them); nothing sent")
		}
		if err := textSend(*to, text); err != nil {
			return err
		}
		logEgress(s.Dir, EgressEntry{At: now, Via: "messages", Route: "imessage-gauss-text", To: maskHandle(*to), Bytes: len(text), Text: text})
		fmt.Fprintln(w, "sent to", maskHandle(*to))
		return nil
	case "pump":
		fs := flag.NewFlagSet("text pump", flag.ContinueOnError)
		spool := fs.String("spool", "", "spool directory shared with the handler")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if !filepath.IsAbs(*spool) {
			return errors.New("usage: argo text pump -spool <absolute dir>")
		}
		in, sent, err := textPump(*spool, cfg, s, now)
		if err != nil {
			return err
		}
		if in+sent > 0 {
			fmt.Fprintf(w, "text pump: %d in, %d sent\n", in, sent)
		}
		return nil
	}
	return fmt.Errorf("unknown: argo text %s", args[0])
}

const (
	pumpSendMax  = 10 // sends per pump; the rest wait a minute
	pumpTriesMax = 5  // then the message moves to out/failed
)

// pumpHandles: who may reach the handler: Josh's alert handle and the allow file's handles.
func pumpHandles(cfg Config, allow string) []string {
	var hs []string
	if handleRe.MatchString(cfg.PhoneTo) {
		hs = append(hs, cfg.PhoneTo)
	}
	if fi, err := os.Stat(allow); err == nil && fi.Mode().Perm()&0o077 == 0 {
		if b, err := os.ReadFile(allow); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				if f := strings.Fields(line); len(f) > 0 && handleRe.MatchString(f[0]) {
					hs = append(hs, f[0])
				}
			}
		}
	}
	return hs
}

func writeFile600(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// textPump moves messages between Messages and the spool. The first run only records the newest
// rowid, so history from before the Gauss ID was wired up is never acted on.
func textPump(dir string, cfg Config, s Store, now time.Time) (in, sent int, err error) {
	for _, d := range []string{dir, filepath.Join(dir, "in"), filepath.Join(dir, "out"), filepath.Join(dir, "out", "failed")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return 0, 0, err
		}
	}
	curPath := filepath.Join(dir, "cursor")
	if hs := pumpHandles(cfg, textAllowPath()); len(hs) > 0 {
		b, rerr := os.ReadFile(curPath)
		if rerr != nil { // first run
			top, err := sqliteJSON("SELECT max(ROWID) AS id FROM message;")
			if err != nil {
				return 0, 0, err
			}
			var n int64
			if len(top) == 1 {
				n = toInt(top[0]["id"])
			}
			if err := writeFile600(curPath, []byte(strconv.FormatInt(n, 10))); err != nil {
				return 0, 0, err
			}
		} else {
			since, _ := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
			msgs, next, err := readInbox(hs, since)
			if err != nil {
				return 0, 0, err
			}
			for _, m := range msgs {
				jb, _ := json.Marshal(m)
				if err := writeFile600(filepath.Join(dir, "in", fmt.Sprintf("%012d.json", m.ID)), jb); err != nil {
					return in, 0, err
				}
				in++
			}
			if err := writeFile600(curPath, []byte(strconv.FormatInt(next, 10))); err != nil {
				return in, 0, err
			}
		}
	}
	outs, _ := filepath.Glob(filepath.Join(dir, "out", "*.json"))
	for _, f := range outs {
		if sent >= pumpSendMax {
			break
		}
		var o struct {
			To    string `json:"to"`
			Text  string `json:"text"`
			Tries int    `json:"tries"`
		}
		b, err := os.ReadFile(f)
		if err != nil || json.Unmarshal(b, &o) != nil {
			os.Rename(f, filepath.Join(dir, "out", "failed", filepath.Base(f)))
			continue
		}
		serr := textCmd([]string{"send", "-to", o.To, "--", o.Text}, cfg, s, io.Discard, now)
		if serr == nil {
			os.Remove(f)
			sent++
			continue
		}
		if o.Tries++; o.Tries >= pumpTriesMax || strings.Contains(serr.Error(), "not allowed") || strings.Contains(serr.Error(), "not a phone") {
			os.Rename(f, filepath.Join(dir, "out", "failed", filepath.Base(f)))
		} else if nb, err := json.Marshal(o); err == nil {
			writeFile600(f, nb)
		}
	}
	return in, sent, nil
}

func parseHandles(list string) ([]string, error) {
	var out []string
	for _, h := range strings.Split(list, ",") {
		if h = strings.TrimSpace(h); h == "" {
			continue
		}
		if !handleRe.MatchString(h) {
			return nil, fmt.Errorf("not a phone number (+E.164) or email: %q", h)
		}
		out = append(out, h)
	}
	if len(out) == 0 {
		return nil, errors.New("-from needs at least one handle")
	}
	return out, nil
}

func textAllowPath() string { return filepath.Join(os.Getenv("HOME"), ".config", "argo", "text-allow") }

// textAllowed: Josh's alert handle always; anyone else only from an owner-only allow file, so a
// script can't widen who Argo texts by writing a world-writable file.
func textAllowed(to string, cfg Config, path string) error {
	if !handleRe.MatchString(to) {
		return fmt.Errorf("not a phone number (+E.164) or email: %q", to)
	}
	if strings.EqualFold(to, cfg.PhoneTo) {
		return nil
	}
	fi, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("%s is not allowed: add it to %s (mode 600)", maskHandle(to), path)
	}
	if fi.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("%s must be mode 600 (owner only); not sending", path)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(b), "\n") {
		if f := strings.Fields(line); len(f) > 0 && !strings.HasPrefix(f[0], "#") && strings.EqualFold(f[0], to) {
			return nil
		}
	}
	return fmt.Errorf("%s is not allowed: add it to %s", maskHandle(to), path)
}

// readInbox returns iMessages from the given handles after rowid `since`, and the rowid to pass
// next time: the newest message looked at, from anyone, so ignored ones are not read again.
func readInbox(handles []string, since int64) ([]TextIn, int64, error) {
	// The newest rowid first, then only messages up to it: one arriving between the two reads is
	// left for next time instead of being skipped by the cursor.
	top, err := sqliteJSON("SELECT max(ROWID) AS id FROM message;")
	if err != nil {
		return nil, since, err
	}
	var upto int64
	if len(top) == 1 {
		upto = toInt(top[0]["id"])
	}
	quoted := make([]string, len(handles))
	for i, h := range handles { // handleRe admits no quote, so the literal is safe
		quoted[i] = "'" + strings.ToLower(h) + "'"
	}
	q := fmt.Sprintf("SELECT m.ROWID AS id, h.id AS handle, m.service AS service, m.date AS date, m.text AS text,"+
		" hex(m.attributedBody) AS ab FROM message m JOIN handle h ON m.handle_id = h.ROWID"+
		" WHERE m.is_from_me = 0 AND m.ROWID > %d AND m.ROWID <= %d AND m.service = 'iMessage' AND lower(h.id) IN (%s)"+
		" ORDER BY m.ROWID ASC LIMIT %d;", since, upto, strings.Join(quoted, ","), textInboxMax)
	rows, err := sqliteJSON(q)
	if err != nil {
		return nil, since, err
	}
	var out []TextIn
	next := since
	for _, r := range rows {
		id := toInt(r["id"])
		next = max(next, id)
		text, _ := r["text"].(string)
		if text == "" {
			if ab, _ := r["ab"].(string); ab != "" {
				if b, err := hex.DecodeString(ab); err == nil {
					text = attributedText(b)
				}
			}
		}
		if text = strings.TrimSpace(strings.ToValidUTF8(text, "")); text == "" {
			continue // a tapback, an attachment with no words
		}
		from, _ := r["handle"].(string)
		out = append(out, TextIn{ID: id, From: from, At: appleTime(toInt(r["date"])), Text: cutRunes(text, textRuneMax)})
	}
	if len(rows) < textInboxMax { // caught up: skip past everyone else's messages too
		next = max(next, upto)
	}
	return out, next, nil
}

func sqliteJSON(q string) ([]map[string]any, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, sqliteBin, "-readonly", "-json", chatDBPath(), q).Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && bytes.Contains(ee.Stderr, []byte("authorization denied")) {
			return nil, errors.New("can't read Messages: add ~/.local/bin/argo to System Settings > Privacy & Security > Full Disk Access")
		}
		return nil, fmt.Errorf("reading Messages: %v", err)
	}
	var rows []map[string]any
	if len(bytes.TrimSpace(out)) == 0 {
		return rows, nil
	}
	if err := json.Unmarshal(out, &rows); err != nil {
		return nil, fmt.Errorf("reading Messages: %v", err)
	}
	return rows, nil
}

func toInt(v any) int64 {
	switch n := v.(type) {
	case float64:
		return int64(n)
	case string:
		i, _ := strconv.ParseInt(n, 10, 64)
		return i
	}
	return 0
}

// appleTime converts Messages' date: nanoseconds since 2001-01-01 (seconds in old databases).
func appleTime(d int64) time.Time {
	if d > 1e12 {
		return time.Unix(d/1e9+appleEpoch, d%1e9)
	}
	return time.Unix(d+appleEpoch, 0)
}

// attributedText pulls the plain string out of attributedBody (an NSKeyedArchiver typedstream),
// where recent macOS keeps the words when the text column is empty: the bytes after "NSString"
// and a 5-byte header are a length (one byte, or 0x81 + two little-endian bytes) and UTF-8.
func attributedText(b []byte) string {
	i := bytes.Index(b, []byte("NSString"))
	if i < 0 {
		return ""
	}
	p := i + len("NSString") + 5
	if p >= len(b) {
		return ""
	}
	n, start := int(b[p]), p+1
	if b[p] == 0x81 {
		if p+3 > len(b) {
			return ""
		}
		n, start = int(b[p+1])|int(b[p+2])<<8, p+3
	}
	if n <= 0 || start+n > len(b) || !utf8.Valid(b[start:start+n]) {
		return ""
	}
	return string(b[start : start+n])
}

func cutRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	return string(r[:n-1]) + "…"
}
