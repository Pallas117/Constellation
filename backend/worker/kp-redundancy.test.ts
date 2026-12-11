import assert from "node:assert/strict";
import test from "node:test";
import type { GfzKpReadout } from "../adapters/gfz-kp.js";
import type { KpReading } from "../adapters/noaa-swpc.js";
import { vec } from "../physics/coordinates.js";
import type { CanonicalSpaceWeatherPoint, SourceStatus } from "../types.js";
import { observationsFromCanonical } from "../world/build.js";
import { IngestionWorker } from "./ingest-loop.js";

// GAU-301: GFZ Potsdam Kp as the fallback for, and cross-check on, NOAA SWPC Kp.

type Worker = {
  noaa: unknown;
  gfzKp: GfzKpReadout | null;
  lastFetch: Map<string, number>;
  tick: () => Promise<{ canonicalPoint: CanonicalSpaceWeatherPoint; sourceStatus?: SourceStatus[] }>;
};

const THREE_H = 3 * 3_600_000;

async function offline<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline test");
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

function worker(sources?: string[]): Worker {
  const w = new IngestionWorker(undefined, { publish: false, respectLink: false, forecast: false, auroraGrid: false, ...(sources ? { sources: sources as never } : {}) }) as unknown as Worker;
  const now = Date.now();
  for (const key of ["noaa", "gfz-kp", "goes", "kyoto-dst", "esa", "jaxa", "mms", "lasp", "swpc-products", "glotec", "ml-forecast"]) w.lastFetch.set(key, now);
  return w;
}

/** Start of the last completed 3-hour interval (UTC). */
const lastInterval = () => new Date(Math.floor(Date.now() / THREE_H) * THREE_H - THREE_H).toISOString();

function noaaReadout(kp: KpReading | null) {
  return {
    timestamp: new Date(Date.now() - 60_000).toISOString(),
    spacecraft: "SOLAR1",
    density: 5,
    velocityGse: vec(-450, 0, 0),
    velocityGsm: vec(-450, 0, 0),
    magneticFieldGse: vec(1, 2, -3),
    magneticFieldGsm: vec(1, 2, -3),
    kp: kp?.value ?? null,
    kpReading: kp ?? undefined,
    kpCompleted: kp?.kind === "planetary-3h" ? kp : null,
    ovation: null,
  };
}

const gfz = (value: number, start = lastInterval()): GfzKpReadout => ({
  intervals: [{ start, value, status: "pre" }],
  fetchedAt: new Date().toISOString(),
});

test("ingest: with no current NOAA Kp, GFZ Kp is used, labelled with source and nowcast status (GAU-301)", async () => {
  const w = worker();
  w.noaa = noaaReadout(null);
  w.gfzKp = gfz(5.333);
  const { canonicalPoint: p } = await offline(() => w.tick());
  assert.equal(p.indices.kp, 5.333);
  assert.equal(p.indices.kpSource, "gfz-potsdam");
  assert.equal(p.indices.kpGfzStatus, "pre");
  assert.equal(p.indices.kpKind, "planetary-3h");
  assert.equal(p.alerts.geomagnetic?.label, "G1");
  assert.match(p.alerts.geomagnetic?.basis ?? "", /GFZ Potsdam nowcast/);
  const obs = observationsFromCanonical(p).find((o) => o.variable === "kp");
  assert.equal(obs?.source, "gfz-kp");
  assert.equal(obs?.platform, "GFZ Potsdam Kp (nowcast)");
});

test("ingest: a current NOAA Kp is never replaced by GFZ (GAU-301)", async () => {
  const w = worker();
  w.noaa = noaaReadout({ value: 2.33, observedAt: lastInterval(), kind: "planetary-3h" });
  w.gfzKp = gfz(2.0);
  const { canonicalPoint: p } = await offline(() => w.tick());
  assert.equal(p.indices.kp, 2.33);
  assert.equal(p.indices.kpSource, undefined, "NOAA, the default publisher");
  assert.equal(p.senseChecks?.find((c) => c.id === "kp-gfz-crosscheck")?.status, "pass");
  assert.equal(p.quality.lowConfidence, false);
});

test("ingest: NOAA and GFZ Kp over 1 unit apart lowers confidence and never changes the G level (GAU-301)", async () => {
  const noaaKp: KpReading = { value: 5.33, observedAt: lastInterval(), kind: "planetary-3h" };
  const agree = worker();
  agree.noaa = noaaReadout(noaaKp);
  agree.gfzKp = gfz(5.0);
  const a = (await offline(() => agree.tick())).canonicalPoint;

  for (const other of [3.0, 7.667]) {
    const disagree = worker();
    disagree.noaa = noaaReadout(noaaKp);
    disagree.gfzKp = gfz(other);
    const d = (await offline(() => disagree.tick())).canonicalPoint;
    const check = d.senseChecks?.find((c) => c.id === "kp-gfz-crosscheck");
    assert.equal(check?.status, "flag", `GFZ ${other}`);
    assert.equal(d.quality.lowConfidence, true);
    assert.equal(d.indices.kp, 5.33, "Kp stays NOAA's");
    assert.equal(d.alerts.geomagnetic?.label, a.alerts.geomagnetic?.label, "same G level as when they agree");
    assert.equal(d.alerts.geomagnetic?.label, "G1");
    assert.equal(d.alerts.stormTier, a.alerts.stormTier, "same storm tier");
  }
  assert.equal(a.quality.lowConfidence, false);
});

test("ingest: GFZ is reported as its own source, and left out when not wanted (GAU-301)", async () => {
  const w = worker();
  w.noaa = noaaReadout(null);
  const all = await offline(() => w.tick());
  assert.ok(all.sourceStatus?.some((s) => s.source === "gfz-kp"));
  assert.equal(all.canonicalPoint.indices.kp, null, "no Kp from either source is unknown");

  const replayLike = worker(["noaa", "goes"]);
  replayLike.noaa = noaaReadout(null);
  replayLike.gfzKp = gfz(4);
  const r = await offline(() => replayLike.tick());
  assert.equal(r.canonicalPoint.indices.kp, null, "GFZ not wanted: no fallback");
  assert.equal(r.canonicalPoint.senseChecks?.some((c) => c.id === "kp-gfz-crosscheck"), false);
});
