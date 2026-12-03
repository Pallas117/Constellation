package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// eclipseRunner is a fake runner whose power source the test switches.
func eclipseRunner(t *testing.T, ac *atomic.Bool, maxPause time.Duration) guardRunner {
	r := fakeRunner(t, assess(nil, calm()))
	r.maxPause = maxPause
	r.assess = func() (Sample, Assessment) {
		s := calm()
		s.Batt = &Battery{Present: true, Pct: 80, OnAC: ac.Load()}
		return s, assess(nil, s)
	}
	return r
}

func lines(t *testing.T, path string) int {
	b, _ := os.ReadFile(path)
	return strings.Count(string(b), "\n")
}

func waitForCondition(t *testing.T, timeout time.Duration, condition func() bool) bool {
	t.Helper()
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		if condition() {
			return true
		}
		select {
		case <-deadline.C:
			return false
		case <-tick.C:
		}
	}
}

// TestEclipsePausesOnBatteryAndResumes: a job started on AC stops using CPU while
// on battery and finishes normally once power returns.
func TestEclipsePausesOnBatteryAndResumes(t *testing.T) {
	var ac atomic.Bool
	ac.Store(true)
	r := eclipseRunner(t, &ac, time.Minute)
	out := filepath.Join(t.TempDir(), "ticks")
	// Writes a line every 10 ms, 60 lines in all (about 0.6 s of work while running).
	script := `i=0; while [ $i -lt 60 ]; do echo $i >> "$0"; i=$((i+1)); sleep 0.01; done`
	done := make(chan int, 1)
	go func() {
		code, _ := r.run(0, 0, 0, []string{"sh", "-c", script, out})
		done <- code
	}()
	time.Sleep(100 * time.Millisecond)
	ac.Store(false) // unplugged
	time.Sleep(150 * time.Millisecond)
	paused := lines(t, out)
	time.Sleep(300 * time.Millisecond)
	if got := lines(t, out); got != paused {
		t.Fatalf("job kept working on battery: %d -> %d lines", paused, got)
	}
	if paused >= 60 {
		t.Fatalf("job finished before the power dropped (%d lines); the test proves nothing", paused)
	}
	ac.Store(true) // power back
	select {
	case code := <-done:
		if code != 0 || lines(t, out) != 60 {
			t.Fatalf("after resuming: exit %d, %d lines, want 0 and 60", code, lines(t, out))
		}
	// 60 s, not 5: the rest of the job is about 0.5 s of work, but on a throttled gate run (battery, eco
	// clamp) it took 12 s and the old limit failed PR #331's gate on 18 Nov. The limit only has to tell
	// "resumed and finished" from "never resumed".
	case <-time.After(60 * time.Second):
		t.Fatal("job never finished after power returned")
	}
	log, _ := os.ReadFile(r.store.path("guard.log"))
	if s := string(log); !strings.Contains(s, "paused: on battery") || !strings.Contains(s, "resumed: on battery ended") {
		t.Errorf("guard log should record the pause and resume:\n%s", s)
	}
}

// TestEclipseStopsAfterMaxPause: a job left on battery past maxPause is stopped
// with the retry code, awake so it can exit.
func TestEclipseStopsAfterMaxPause(t *testing.T) {
	var ac atomic.Bool
	ac.Store(true)
	r := eclipseRunner(t, &ac, 100*time.Millisecond)
	go func() { time.Sleep(60 * time.Millisecond); ac.Store(false) }()
	start := time.Now()
	code, err := r.run(0, 0, 0, []string{"sh", "-c", "sleep 30"})
	if err != nil || code != exitTempFail {
		t.Fatalf("exit %d %v, want %d", code, err, exitTempFail)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("took %s: the paused job didn't get the stop", time.Since(start))
	}
}

// TestEclipseLeavesBatteryStartsAlone: a job admitted on battery (a small job)
// is not paused.
func TestEclipseLeavesBatteryStartsAlone(t *testing.T) {
	var ac atomic.Bool // false: on battery from the start
	r := eclipseRunner(t, &ac, time.Minute)
	out := filepath.Join(t.TempDir(), "ticks")
	code, err := r.run(0, 0, 0, []string{"sh", "-c", `i=0; while [ $i -lt 20 ]; do echo $i >> "$0"; i=$((i+1)); sleep 0.01; done`, out})
	if err != nil || code != 0 || lines(t, out) != 20 {
		t.Fatalf("exit %d %v, %d lines: a battery-admitted job must just run", code, err, lines(t, out))
	}
}

// callRunner is a fake runner whose owner's call the test switches (foreground.go).
func callRunner(t *testing.T, call *atomic.Bool, assessments *atomic.Int32) guardRunner {
	r := fakeRunner(t, assess(nil, calm()))
	r.maxPause = time.Minute
	r.assess = func() (Sample, Assessment) {
		assessments.Add(1)
		s := calm()
		if call.Load() {
			s.Call = "Google Chrome"
		}
		return s, assess(nil, s)
	}
	return r
}

// TestCallPausesHeavyJobsOnly: a heavy job sleeps through the owner's call and finishes after
// it; a light one keeps running.
func TestCallPausesHeavyJobsOnly(t *testing.T) {
	script := `i=0; while [ $i -lt 300 ]; do echo $i >> "$0"; i=$((i+1)); sleep 0.01; done`
	for _, tc := range []struct {
		name   string
		memGB  float64
		pauses bool
	}{{"heavy", 1.5, true}, {"light", 0.3, false}} {
		t.Run(tc.name, func(t *testing.T) {
			var call atomic.Bool
			var assessments atomic.Int32
			r := callRunner(t, &call, &assessments)
			out := filepath.Join(t.TempDir(), "ticks")
			done := make(chan int, 1)
			go func() {
				code, _ := r.run(tc.memGB, 0, 0, []string{"sh", "-c", script, out})
				done <- code
			}()
			finished := false
			defer func() {
				call.Store(false)
				if !finished {
					select {
					case <-done:
					case <-time.After(5 * time.Second):
					}
				}
			}()
			if !waitForCondition(t, 3*time.Second, func() bool { return lines(t, out) > 0 }) {
				t.Fatal("job did not start")
			}
			checksBeforeCall := assessments.Load()
			call.Store(true)
			if !waitForCondition(t, 3*time.Second, func() bool {
				return assessments.Load() > checksBeforeCall
			}) {
				t.Fatal("guard did not reassess after the call began")
			}
			if tc.pauses {
				if !waitForCondition(t, 3*time.Second, func() bool {
					log, _ := os.ReadFile(r.store.path("guard.log"))
					return strings.Contains(string(log), "paused: a call is live")
				}) {
					call.Store(false)
					t.Fatal("heavy job was not paused for the call")
				}
				pausedAt := lines(t, out)
				checksAfterPause := assessments.Load()
				if !waitForCondition(t, 3*time.Second, func() bool {
					return assessments.Load() >= checksAfterPause+3
				}) {
					call.Store(false)
					t.Fatal("guard did not reassess while the heavy job was paused")
				}
				if got := lines(t, out); got != pausedAt {
					call.Store(false)
					t.Fatalf("heavy job kept working during the call: %d -> %d lines", pausedAt, got)
				}
			} else {
				before := lines(t, out)
				if !waitForCondition(t, 3*time.Second, func() bool {
					return lines(t, out) >= before+5
				}) {
					call.Store(false)
					t.Fatal("light job made no progress during the call")
				}
			}
			call.Store(false)
			select {
			case code := <-done:
				finished = true
				if code != 0 || lines(t, out) != 300 {
					t.Fatalf("exit %d, %d lines, want 0 and 300", code, lines(t, out))
				}
			case <-time.After(60 * time.Second): // 60 s for throttled gate runs, as above
				t.Fatal("job never finished after the call")
			}
		})
	}
}
