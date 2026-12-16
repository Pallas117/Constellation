/**
 * Space weather for past dates, for scoring a log older than the live feed (GAU-299): the stored
 * windows in backend/replay/events, each replayed through the live pipeline, so a past inference
 * is judged by what Gauss would have known at the time. The readings are the same ones
 * `npm run trust:ingest -- --replay <id>` uses.
 *
 * Measured 16 Dec 2026: a replay takes 19–24 s and 330–470 MB in its own process, and its readings
 * are about 5 MB. So one runs at a time across the server, and the last few results are kept.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLAY_EVENTS } from "../replay/events.js";
import { HOLDOUT_EVENTS } from "../replay/holdout.js";
import { loadArchive } from "../replay/replay.js";
import type { CanonicalSpaceWeatherPoint } from "../types.js";
import { EnvironmentHistory } from "./environment.js";
import { childEnv, EVENTS_DIR, PILOT_TIMEOUT_MS, REPO_ROOT } from "./pilot-run.js";
import { queueReplay } from "./replay-queue.js";

export interface ArchiveWindow {
  id: string;
  /** UTC, inclusive. */
  start: string;
  end: string;
}

export interface ArchiveProvider {
  windows(): ArchiveWindow[];
  /** The readings held through a window. Rejects with ReplayBusy when too many replays are waiting. */
  history(id: string): Promise<EnvironmentHistory>;
}

const KEEP = 2;
/**
 * Only the published storms. Every organisation can see these, and a window fetched for a customer
 * says when that customer operated, so one left in the folder must never be offered.
 */
const PUBLIC = new Set([...REPLAY_EVENTS, ...HOLDOUT_EVENTS].map((e) => e.id));

/** Runs one stored window in a child process and reads its readings back. */
async function replayPoints(id: string): Promise<CanonicalSpaceWeatherPoint[]> {
  const dir = mkdtempSync(join(tmpdir(), "gauss-replay-")); // 0700, removed below
  try {
    const out = join(dir, "points.json");
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "scripts/trust/replay-points.ts", id, out], { cwd: REPO_ROOT, env: childEnv(), stdio: "ignore", timeout: PILOT_TIMEOUT_MS });
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw new Error(`replay of ${id} ${code === null ? "took too long and was stopped" : `failed with exit code ${code}`}`);
    return JSON.parse(readFileSync(out, "utf8")) as CanonicalSpaceWeatherPoint[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createArchiveProvider(run: (id: string) => Promise<CanonicalSpaceWeatherPoint[]> = replayPoints, dir = EVENTS_DIR): ArchiveProvider {
  let windows: ArchiveWindow[] | undefined;
  // Least recently used first. Holds the promise, so two requests for one window share a replay.
  const kept = new Map<string, Promise<EnvironmentHistory>>();

  const list = () =>
    (windows ??= readdirSync(dir)
      .filter((f) => PUBLIC.has(f.replace(/\.json\.gz$/, "")))
      .map((f) => loadArchive(join(dir, f)))
      .map(({ id, start, end }) => ({ id, start: new Date(start).toISOString(), end: new Date(end).toISOString() }))
      .sort((a, b) => a.start.localeCompare(b.start)));

  return {
    windows: list,
    history(id) {
      if (!list().some((w) => w.id === id)) return Promise.reject(new Error("unknown stored window"));
      const found = kept.get(id) ?? queueReplay(() => run(id)).then((points) => new EnvironmentHistory(points, `replay ${id}`));
      kept.delete(id);
      kept.set(id, found);
      // A failed replay is not kept, so the next request tries again.
      found.catch(() => kept.get(id) === found && kept.delete(id));
      for (const old of kept.keys()) if (kept.size > KEEP) kept.delete(old);
      return found;
    },
  };
}
