import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { CanonicalSpaceWeatherPoint } from "../types.js";
import { createArchiveProvider } from "./archive-history.js";
import { buildTrustRecord } from "./record.js";
import { MAX_WAITING, queueReplay, ReplayBusy } from "./replay-queue.js";

const golden = JSON.parse(readFileSync(new URL("../replay/golden/may-2024.json", import.meta.url), "utf8")) as { firstReached: Record<"S" | "G" | "R", Record<string, string>> };

test("past windows: May 2024 gives the levels in the storm's reference output, at the minutes it gives them (GAU-299)", async () => {
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith("gauss-replay-"));
  const realFetch = globalThis.fetch;
  const archives = createArchiveProvider();
  const window = archives.windows().find((w) => w.id === "may-2024")!;
  const history = await archives.history("may-2024");
  assert.equal(globalThis.fetch, realFetch, "the server's own fetch is never swapped");
  const levels = (ms: number) => {
    const { environment: e } = buildTrustRecord({ time: new Date(ms).toISOString(), spacecraftId: "s", modelId: "m" }, history, { nowMs: Date.parse(window.end) });
    return { S: e.radiation.value?.level, G: e.geomagnetic.value?.level, R: e.radioBlackout.value?.level };
  };
  let checked = 0;
  for (const scale of ["S", "G", "R"] as const) {
    for (const [level, at] of Object.entries(golden.firstReached[scale])) {
      assert.ok(levels(Date.parse(at))[scale]! >= Number(level), `${scale}${level} at ${at}`);
      assert.ok((levels(Date.parse(at) - 60_000)[scale] ?? 0) < Number(level), `not yet ${scale}${level} a minute before`);
      checked += 1;
    }
  }
  assert.equal(checked, 10);
  assert.deepEqual(readdirSync(tmpdir()).filter((f) => f.startsWith("gauss-replay-")), before, "nothing is left on disk");
});

test("past windows: only published storms are offered, never another file in the folder (GAU-299)", async () => {
  const all = createArchiveProvider().windows();
  assert.equal(all.length, 15, "every published storm's file is here");
  const dir = mkdtempSync(join(tmpdir(), "gauss-windows-"));
  try {
    for (const id of ["may-2024", "pilot-2026-03"]) writeFileSync(join(dir, `${id}.json.gz`), gzipSync(JSON.stringify({ id, start: "2026-03-02T00:00:00Z", end: "2026-03-03T00:00:00Z" })));
    const runs: string[] = [];
    const archives = createArchiveProvider(async (id) => (runs.push(id), []), dir);
    assert.deepEqual(archives.windows().map((w) => w.id), ["may-2024"]);
    for (const id of ["pilot-2026-03", "../../etc/passwd", ""]) await assert.rejects(archives.history(id), /unknown stored window/);
    assert.deepEqual(runs, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("past windows: requests for one window share a replay, two windows are kept, and a failure is retried (GAU-299)", async () => {
  const runs: string[] = [];
  let fail = true;
  const archives = createArchiveProvider(async (id): Promise<CanonicalSpaceWeatherPoint[]> => {
    runs.push(id);
    if (fail) throw new Error("no");
    return [];
  });
  await assert.rejects(archives.history("may-2024"));
  fail = false;
  await Promise.all([archives.history("may-2024"), archives.history("may-2024")]);
  assert.deepEqual(runs, ["may-2024", "may-2024"]);
  await archives.history("oct-2024");
  await archives.history("may-2024");
  await archives.history("jan-2026"); // drops oct-2024, the least recently used
  await archives.history("may-2024");
  assert.equal(runs.length, 4);
  await archives.history("oct-2024");
  assert.equal(runs.length, 5);
});

test("replay queue: one at a time across the server, and refused when too many wait (GAU-299)", async () => {
  let active = 0;
  let most = 0;
  const job = async () => {
    most = Math.max(most, (active += 1));
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
  };
  const jobs = Array.from({ length: MAX_WAITING + 1 }, () => queueReplay(job));
  await assert.rejects(queueReplay(job), ReplayBusy);
  await Promise.all(jobs);
  assert.equal(most, 1);
  await assert.rejects(queueReplay(() => Promise.reject(new Error("x"))), /x/);
  await queueReplay(job); // a failure doesn't block the next
});
