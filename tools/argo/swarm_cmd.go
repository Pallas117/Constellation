package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"
)

// swarmCmd: `argo swarm sim [-seed N] [-agents K] [-hours H]` runs the
// testbed in memory and prints its summary (no files, no network);
// `argo swarm verify <log.jsonl> <keys.json>` replays a decision log.
// Exit code 1 means the log failed verification.
func swarmCmd(args []string, out io.Writer) (int, error) {
	usage := errors.New("usage: argo swarm sim [-seed N] [-agents 3] [-hours 12] | verify <log.jsonl> <keys.json>")
	if len(args) == 0 {
		return 2, usage
	}
	switch args[0] {
	case "sim":
		fs := flag.NewFlagSet("swarm sim", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		seed := fs.Uint64("seed", 1, "simulation seed")
		agents := fs.Int("agents", 5, "agents (2-16)")
		hours := fs.Int("hours", 12, "simulated hours (4-120)")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() != 0 {
			return 2, usage
		}
		if *hours < 4 || *hours > 120 {
			return 2, errors.New("swarm sim: -hours must be 4 to 120")
		}
		cfg := defaultSwarmConfig(*seed, *agents)
		cfg.Duration = time.Duration(*hours) * time.Hour
		s, err := newSwarmSim(cfg)
		if err != nil {
			return 2, err
		}
		fmt.Fprint(out, s.run().Text(true))
		recs, keys := s.logs()
		rep, err := VerifySwarmLog(recs, keys, s.ground.heads)
		if err != nil {
			fmt.Fprintln(out, "decision log FAILED:", err)
			return 1, nil
		}
		fmt.Fprint(out, rep.Text())
		return 0, nil
	case "verify":
		if len(args) != 3 {
			return 2, usage
		}
		recs, err := readSwarmFile(args[1])
		if err != nil {
			return 2, err
		}
		kb, err := readCapped(args[2])
		if err != nil {
			return 2, err
		}
		keys, heads, err := parseSwarmKeys(kb)
		if err != nil {
			return 2, err
		}
		rep, err := VerifySwarmLog(recs, keys, heads)
		if err != nil {
			fmt.Fprintln(out, "FAILED:", err)
			return 1, nil
		}
		fmt.Fprint(out, rep.Text())
		return 0, nil
	}
	return 2, usage
}

func readSwarmFile(path string) ([]SwarmRecord, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return readSwarmLog(f)
}

func readCapped(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, swarmMaxFile+1))
	if err == nil && len(b) > swarmMaxFile {
		err = errors.New("file too large")
	}
	return b, err
}
