import assert from "node:assert/strict";
import test from "node:test";
import { fallbackPoints, fallbackSince, newestOfType, TAIL_LINES } from "./bedrock-fallback.js";
import { LATEST_MAX_AGE_MS, withFreshness } from "./freshness.js";
import type { BedrockRecord } from "./local-db.js";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (ageMs: number) => new Date(NOW - ageMs).toISOString();
const rec = (type: string, ageMs: number): BedrockRecord => ({ type, data: { timestamp: at(ageMs), quality: {} } });
/** Like BedrockDB.getRecent: the last `limit` records, oldest first. */
const reader = (records: BedrockRecord[]) => ({ asked: [] as number[], async getRecent(limit = 200) { this.asked.push(limit); return records.slice(-limit); } });

test("latest fallback finds the newest canonical record behind other record types (GAU-335)", async () => {
  const r = reader([rec("canonical", 120_000), rec("canonical", 60_000), rec("mms", 30_000), rec("canonical-stale", 10_000)]);
  assert.equal((await newestOfType<{ timestamp: string }>(r, "canonical", NOW))?.timestamp, at(60_000));
  assert.equal((await newestOfType<{ timestamp: string }>(r, "mms", NOW))?.timestamp, at(30_000));
  assert.equal(await newestOfType(reader([rec("mms", 1)]), "canonical", NOW), null);
  assert.deepEqual(r.asked, [TAIL_LINES, TAIL_LINES], "the read is bounded");
});

test("range fallback keeps only points inside the requested lookback, oldest first (GAU-335)", async () => {
  const r = reader([rec("canonical", 7_200_000), rec("canonical", 1_000), rec("mms", 900), rec("canonical", 50_000)]);
  const got = await fallbackSince<{ timestamp: string }>(r, "canonical", 3_600_000, 10, NOW);
  assert.deepEqual(got.map((p) => p.timestamp), [at(50_000), at(1_000)]);
  assert.deepEqual((await fallbackSince<{ timestamp: string }>(r, "canonical", 3_600_000, 1, NOW)).map((p) => p.timestamp), [at(1_000)], "limit keeps the newest");
});

test("range fallback flags old canonical points stale (GAU-335)", async () => {
  const r = reader([rec("canonical", LATEST_MAX_AGE_MS + 1_000), rec("canonical", 1_000)]);
  const got = await fallbackPoints(r, 24 * 3_600_000, 10, NOW);
  assert.deepEqual(got.map((p) => p.quality.stale), [true, undefined]);
});

test("records with no usable time, or dated in the future, are never served (GAU-335)", async () => {
  const bad: BedrockRecord[] = [{ type: "canonical" }, { type: "canonical", data: { timestamp: "soon" } }, rec("canonical", -3_600_000)];
  const r = reader([rec("canonical", 5_000), ...bad]);
  assert.equal((await newestOfType<{ timestamp: string }>(r, "canonical", NOW))?.timestamp, at(5_000));
  assert.equal((await fallbackSince(r, "canonical", 60_000, 10, NOW)).length, 1);
});

test("a reading dated beyond clock skew is stale on /latest, not fresh (GAU-335)", () => {
  const p = rec("canonical", -10 * 60_000).data as Parameters<typeof withFreshness>[0];
  assert.equal(withFreshness(p, NOW).quality.stale, true);
  const skew = rec("canonical", -60_000).data as Parameters<typeof withFreshness>[0];
  assert.equal(withFreshness(skew, NOW), skew, "a minute of clock skew is tolerated");
});
