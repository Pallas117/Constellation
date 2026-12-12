import assert from "node:assert/strict";
import test from "node:test";
import { fetchNoaaReadout } from "../adapters/noaa-swpc.js";
import type { L1Sample, MagSample } from "../adapters/rtsw-series.js";
import { vec } from "../physics/coordinates.js";
import { withFreshness } from "../lib/freshness.js";
import { decodeCanonicalPoint, encodeCanonicalPoint } from "../lib/proto.js";
import type { CanonicalSpaceWeatherPoint, IngestionTickResult } from "../types.js";
import { observationsFromCanonical } from "../world/build.js";
import { IngestionWorker, NOAA_MAX_AGE_MS } from "./ingest-loop.js";

type Route = (url: string) => unknown;

async function withFetch<T>(route: Route, fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = route(url);
    if (body === undefined) throw new Error(`unexpected fetch ${url}`);
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const tag = (ms: number) => new Date(ms).toISOString().slice(0, 19);

test("Kp now: the higher of this interval's running estimate and the last completed interval", async () => {
  const { currentKp } = await import("../adapters/noaa-swpc.js");
  const now = Date.parse("2026-10-12T09:40:00Z");
  const est = (value: number) => ({ value, observedAt: "2026-10-12T09:39:00.000Z", kind: "estimated-1m" as const });
  const done = (value: number, start = "2026-10-12T06:00:00.000Z") => ({ value, observedAt: start, kind: "planetary-3h" as const });
  // Seen live: the running estimate restarts near 0 after a 3.33 interval.
  assert.equal(currentKp(est(0.33), done(3.33), now)?.value, 3.33);
  // A rise shows before the interval completes.
  assert.equal(currentKp(est(5.67), done(3.33), now)?.kind, "estimated-1m");
  // A completed value from over 6 h ago no longer applies; either alone is used.
  assert.equal(currentKp(est(0.33), done(6, "2026-10-12T00:00:00.000Z"), now)?.value, 0.33);
  assert.equal(currentKp(null, done(3.33), now)?.value, 3.33);
  assert.equal(currentKp(est(1), null, now)?.value, 1);
  // A running estimate that stopped updating 40 min ago gives way to the completed interval
  // (GAU-212); with nothing else it is still returned, and the G-scale then reads it as stale.
  const stalled = { value: 5.67, observedAt: "2026-10-12T09:00:00.000Z", kind: "estimated-1m" as const };
  assert.equal(currentKp(stalled, done(3.33), now)?.kind, "planetary-3h");
  assert.equal(currentKp(stalled, null, now)?.kind, "estimated-1m");
});

test("Kp asOf (GAU-293): the updating estimate's minute labels whichever reading wins; observedAt and the max() rule are unchanged", async () => {
  const { currentKp } = await import("../adapters/noaa-swpc.js");
  const now = Date.parse("2026-10-12T09:40:00Z");
  const est = (value: number, at = "2026-10-12T09:39:00.000Z") => ({ value, observedAt: at, kind: "estimated-1m" as const });
  const done = (value: number) => ({ value, observedAt: "2026-10-12T06:00:00.000Z", kind: "planetary-3h" as const });
  // The completed value wins the max(): still stamped with its interval start, but current as of 09:39.
  assert.deepEqual(currentKp(est(0.33), done(3.33), now), { ...done(3.33), asOf: "2026-10-12T09:39:00.000Z" });
  // The estimate wins: asOf is its own minute.
  assert.deepEqual(currentKp(est(5.67), done(3.33), now), { ...est(5.67), asOf: "2026-10-12T09:39:00.000Z" });
  // No estimate, or one that stopped updating 40 min ago: no asOf, so nothing claims the value is current.
  assert.equal(currentKp(null, done(3.33), now)?.asOf, null);
  assert.equal(currentKp(est(5.67, "2026-10-12T09:00:00.000Z"), done(3.33), now)?.asOf, null);
});

test("ingest: indices.kpAsOf is set from the reading, and dropped once that minute is older than the estimate's bound (GAU-293)", async () => {
  const worker = quietWorker();
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const start = iso(Math.floor(now / 10_800_000) * 10_800_000 - 10_800_000); // the last completed interval's start
  await withFetch(() => undefined, async () => {
    worker.noaa = { ...readout(60_000, -2), kpReading: { value: 3, observedAt: start, kind: "planetary-3h", asOf: iso(now - 60_000) } };
    const p = (await worker.tick()).canonicalPoint;
    assert.equal(p.indices.kpObservedAt, start, "kpObservedAt keeps meaning the interval start");
    assert.equal(p.indices.kpAsOf, iso(now - 60_000));
    worker.noaa = { ...readout(60_000, -2), kpReading: { value: 3, observedAt: start, kind: "planetary-3h", asOf: iso(now - 20 * 60_000) } };
    assert.equal((await worker.tick()).canonicalPoint.indices.kpAsOf, null, "a held asOf past 15 min is not shown");
  });
});

test("NOAA: Kp reading combines the 1-minute running estimate with the 3-hourly product", async () => {
  const t = Date.parse("2026-10-12T06:20:00Z");
  const readout = await withFetch((url) => {
    if (url.includes("rtsw_wind_1m")) return [{ time_tag: tag(t), source: "SOLAR1", active: true, proton_speed: 480, proton_density: 3, proton_vx_gse: -480, proton_vy_gse: 0, proton_vz_gse: 0 }];
    if (url.includes("rtsw_mag_1m")) return [{ time_tag: tag(t), source: "SOLAR1", active: true, bx_gse: 1, by_gse: 2, bz_gse: -3, bx_gsm: 1, by_gsm: 1.5, bz_gsm: -3.2 }];
    if (url.includes("planetary_k_index_1m")) return [{ time_tag: "2026-10-12T06:18:00", estimated_kp: 1.67 }, { time_tag: "2026-10-12T06:19:00", estimated_kp: 2.0 }];
    if (url.includes("noaa-planetary-k-index")) return [{ time_tag: "2026-10-12T03:00:00", Kp: 2.33 }];
    if (url.includes("ovation")) return {};
    return undefined;
  }, () => fetchNoaaReadout(t)); // Kp recency is judged at the clock, not at the newest L1 sample (GAU-63)
  assert.ok(readout);
  assert.equal(readout.kp, 2.33, "03-06 UT completed at 2.33; the 06-09 running estimate is still 2.0");
  // asOf (GAU-293): the completed 03-06 value still wins, confirmed by the 06:19 running estimate.
  assert.deepEqual(readout.kpReading, { value: 2.33, observedAt: "2026-10-12T03:00:00.000Z", kind: "planetary-3h", asOf: "2026-10-12T06:19:00.000Z" });
  assert.deepEqual({ ...readout.magneticFieldGsm! }, { x: 1, y: 1.5, z: -3.2 }, "published GSM kept");
  assert.equal(readout.series?.length, 1);
});

type Tickable = {
  noaa: unknown;
  l1Series: L1Sample[];
  lastFetch: Map<string, number>;
  tick: () => Promise<{ canonicalPoint: CanonicalSpaceWeatherPoint; auroraMap: IngestionTickResult["auroraMap"] }>;
};

function quietWorker(): Tickable {
  const worker = new IngestionWorker() as unknown as Tickable;
  const now = Date.now();
  for (const key of ["noaa", "gfz-kp", "esa", "jaxa", "mms", "lasp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
  return worker;
}

const readout = (ageMs: number, bz: number, density = 6) => ({
  timestamp: new Date(Date.now() - ageMs).toISOString(),
  spacecraft: "SOLAR1",
  density,
  velocityGse: vec(-450, 0, 0),
  velocityGsm: vec(-450, 0, 0),
  magneticFieldGse: vec(1, 2, bz),
  magneticFieldGsm: vec(1, 2, bz),
  kp: 3,
  ovation: null,
});

test("ingest: points carry the measurement time and the measured values, unblended", async () => {
  const worker = quietWorker();
  await withFetch(() => undefined, async () => {
    worker.noaa = readout(120_000, -4);
    const a = (await worker.tick()).canonicalPoint;
    assert.equal(a.observedAt, (worker.noaa as { timestamp: string }).timestamp);
    assert.notEqual(a.timestamp, a.observedAt, "issued now, measured 2 min ago");
    const etaMs = Date.parse(a.propagation.etaEarthArrival) - Date.parse(a.observedAt!);
    assert.ok(Math.abs(etaMs - (1_500_000 / 450) * 1000) < 1, "ETA counted from the measurement");

    worker.noaa = readout(60_000, 5, 9);
    const b = (await worker.tick()).canonicalPoint;
    assert.equal(b.magneticField.z, 5, "a northward turning shows at once, not 35% per tick");
    assert.equal(b.solarWind.density, 9);
  });
});

test("ingest: an expired readout carries the last measured field, never a zero field", async () => {
  const worker = quietWorker();
  await withFetch(() => undefined, async () => {
    worker.noaa = readout(60_000, -7);
    await worker.tick();
    worker.noaa = readout(NOAA_MAX_AGE_MS + 60_000, -7);
    const c = (await worker.tick()).canonicalPoint;
    assert.equal(c.quality.stale, true);
    assert.equal(c.magneticField.z, -7);
    assert.equal(withFreshness(c).quality.stale, true, "/latest judges freshness by observedAt");
  });
});

test("ingest: solar wind in transit keeps arriving at Earth after the L1 feed is lost", async () => {
  const worker = quietWorker();
  const now = Date.now();
  // L1 stopped 20 min ago; it had been reporting southward IMF at 500 km/s (50 min travel).
  const series: L1Sample[] = [];
  for (let m = 180; m >= 20; m -= 1) {
    series.push({
      t: now - m * 60_000,
      spacecraft: "SOLAR1",
      density: 4,
      speed: 500,
      velocityGse: vec(-500, 0, 0),
      velocityGsm: vec(-500, 0, 0),
      magneticFieldGse: vec(0, 0, -8),
      magneticFieldGsm: vec(0, -1, -8),
    });
  }
  worker.l1Series = series;
  await withFetch(() => undefined, async () => {
    const p = (await worker.tick()).canonicalPoint;
    assert.equal(p.quality.stale, true, "no current L1 readout");
    assert.ok(p.arriving, "but the wind measured 50 min ago is reaching Earth now");
    assert.equal(p.arriving.bz, -8);
    assert.ok(Math.abs(Date.parse(p.arriving.observedAt) - (now - 50 * 60_000)) <= 60_000);
  });
});

test("ingest: every point carries its sense-checks; an inconsistent newest field sample lowers confidence (GAU-136)", async () => {
  const worker = quietWorker();
  const now = Date.now();
  const sample = (m: number, bt: number): L1Sample => ({
    t: now - m * 60_000,
    spacecraft: "SOLAR1",
    density: 6,
    speed: 450,
    velocityGse: vec(-450, 0, 0),
    velocityGsm: vec(-450, 0, 0),
    magneticFieldGse: vec(3, 4, 0),
    magneticFieldGsm: vec(3, 0, 4),
    bt,
  });
  await withFetch(() => undefined, async () => {
    worker.noaa = readout(60_000, 0);
    worker.l1Series = [sample(3, 5.2), sample(2, 5.1), sample(1, 5.0)];
    const ok = (await worker.tick()).canonicalPoint;
    assert.deepEqual(
      ok.senseChecks?.map((c) => [c.id, c.status]),
      [
        ["l1-field-magnitude", "pass"],
        // Three L1 minutes are too few to judge plasma tracking (GAU-153).
        ["l1-plasma-tracking", "unknown"],
        ["goes-proton-spectrum", "unknown"],
        ["goes-proton-channels", "unknown"],
        ["goes-xray", "unknown"],
        ["noaa-scales", "unknown"],
        // No GFZ Kp and no completed NOAA Kp to compare (GAU-301).
        ["kp-gfz-crosscheck", "unknown"],
      ],
      "GOES and NOAA weren't fetched, and three minutes can't show tracking: unknown, never pass",
    );
    assert.equal(ok.alerts.radioBlackout?.label, "R?");
    assert.equal(ok.noaaAlerts, null, "alerts not read: unknown, not an empty list");
    assert.equal(ok.quality.lowConfidence, false);

    worker.l1Series = [sample(3, 5.2), sample(2, 5.1), sample(1, 2.0)];
    const bad = (await worker.tick()).canonicalPoint;
    const field = bad.senseChecks?.[0];
    assert.equal(field?.status, "flag");
    assert.equal(field?.flagged, 1);
    assert.match(field?.reason ?? "", /Bt 2\.00 nT is below \|B\| 5\.00 nT/);
    assert.equal(bad.quality.lowConfidence, true);
  });
});

test("ingest: an L1 data gap leaves the geomagnetic level known while NOAA Kp is current (GAU-138)", async () => {
  const worker = quietWorker();
  const kpReading = { value: 1.67, observedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), kind: "planetary-3h" as const };
  await withFetch(() => undefined, async () => {
    worker.noaa = { ...readout(60_000, -2), kpReading };
    assert.equal((await worker.tick()).canonicalPoint.alerts.geomagnetic?.label, "G0");
    // The RTSW files hold only fills for the last 20 min, so the readout's newest L1 sample is old;
    // the Kp product in the same fetch is still current.
    worker.noaa = { ...readout(NOAA_MAX_AGE_MS + 5 * 60_000, -2), kpReading };
    const gap = (await worker.tick()).canonicalPoint;
    assert.equal(gap.quality.stale, true, "the L1 values are unknown");
    assert.equal(gap.alerts.geomagnetic?.label, "G0", "but Kp, from ground magnetometers, is not");
    assert.equal(gap.indices.kp, 1.67);
  });
});

test("ingest: a velocity assumed from the speed, or a locally rotated field, is labelled as derived (GAU-63)", async () => {
  const worker = quietWorker();
  await withFetch(() => undefined, async () => {
    worker.noaa = { ...readout(60_000, -3), velocityAssumed: true, magneticFieldGsm: null };
    const p = (await worker.tick()).canonicalPoint;
    assert.deepEqual(p.derived?.map((d) => d.field), ["velocity", "magneticField"]);
    assert.deepEqual(p.derived?.[0].derivedFrom, ["proton_speed"]);
    worker.noaa = readout(60_000, -3);
    assert.deepEqual((await worker.tick()).canonicalPoint.derived, [], "measured as published: nothing derived");
  });
});

test("ingest: a tick with no Kp from any source carries kp null end to end, never a default 2 (GAU-230)", async () => {
  // Cold start: no NOAA readout, no Kp reading ever, no previous point. Nothing is fetched.
  const worker = quietWorker();
  await withFetch(() => undefined, async () => {
    const { canonicalPoint: p, auroraMap } = await worker.tick();
    assert.equal(p.indices.kp, null, "unknown, not 2");
    assert.equal(p.indices.kpKind, undefined);
    assert.equal(p.alerts.geomagnetic?.label, "G?");
    assert.equal(p.alerts.geomagnetic?.level, null);
    assert.equal(p.alerts.stormTier, "unknown", "nothing measured: unknown, not quiet (REQ-DI-001, GAU-293)");
    assert.equal(auroraMap, null, "no Kp-placed aurora grid without Kp");
    assert.ok(!observationsFromCanonical(p).some((o) => o.variable === "kp"), "no kp observation");

    // The protobuf feed keeps it absent: it must not decode as 0.
    const decoded = await decodeCanonicalPoint(await encodeCanonicalPoint(p));
    assert.equal("kp" in (decoded.indices as object), false);

    // A second tick carries the unknown forward, still null.
    assert.equal((await worker.tick()).canonicalPoint.indices.kp, null);
  });

  // L1 measured with strong southward IMF (GSM Bz -15 nT) but no Kp on the readout: the tier
  // comes from the IMF and coupling alone. The same readout with a current Kp 6 is severe; a Kp
  // counts only with its reading time, within the product's bound (GAU-232).
  const tierFor = async (kp: number | null) => {
    const w = quietWorker();
    return withFetch(() => undefined, async () => {
      const kpReading = kp === null ? undefined : { value: kp, kind: "planetary-3h" as const, observedAt: new Date(Date.now() - 3_600_000).toISOString() };
      w.noaa = { ...readout(60_000, -15), kp, kpReading };
      return (await w.tick()).canonicalPoint;
    });
  };
  const withoutKp = await tierFor(null);
  assert.equal(withoutKp.indices.kp, null);
  assert.equal(withoutKp.alerts.geomagnetic?.label, "G?");
  assert.notEqual(withoutKp.alerts.stormTier, "severe", "an unknown Kp is not a geomagnetic response");
  assert.equal((await tierFor(6)).alerts.stormTier, "severe");
});

test("[REQ-PHY-005] ingest: a current readout beside mag minutes that ended 2 h ago is not judged on that old window (GAU-293)", async () => {
  const worker = quietWorker();
  const old = Date.now() - 2 * 3_600_000;
  const north = vec(1, 1, 2);
  // 40 minutes of Bz +2 nT from the wind spacecraft's own magnetometer, ending 2 h ago (it then dropped out).
  (worker as unknown as { magSeries: MagSample[] }).magSeries = Array.from({ length: 40 }, (_, i) => ({
    t: old - (39 - i) * 60_000,
    spacecraft: "SOLAR1",
    magneticFieldGse: north,
    magneticFieldGsm: north,
    bt: 3,
  }));
  worker.l1Series = [
    { t: old, spacecraft: "SOLAR1", density: 6, speed: 450, velocityGse: vec(-450, 0, 0), velocityGsm: vec(-450, 0, 0), magneticFieldGse: north, magneticFieldGsm: north },
  ];
  await withFetch(() => undefined, async () => {
    // The paired readout (another spacecraft's magnetometer) is current: Bz -15 nT.
    worker.noaa = readout(60_000, -15);
    const p = (await worker.tick()).canonicalPoint;
    assert.notEqual(p.alerts.stormTier, "quiet", "a live -15 nT is never shown as quiet");
    assert.doesNotMatch(p.alerts.reason ?? "", /mean Bz 2\.0/, "not judged on the 2 h old window");
  });
});
