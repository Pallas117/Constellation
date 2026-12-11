import assert from "node:assert/strict";
import test from "node:test";
import { GOES_MS, IngestionWorker, NOAA_MS, backoffMs, liveIngestSources } from "./ingest-loop.js";
import type { CanonicalSpaceWeatherPoint } from "../types.js";

type WorkerInternals = {
  shouldFetch: (key: string, cadenceMs: number) => boolean;
  timedFetch: <T>(stage: string, fn: () => Promise<T>) => Promise<T | null>;
  getFailureRuns: () => Record<string, number>;
  couplingWindow: number[];
  trimCouplingWindow: () => void;
};

test("throttles NOAA and GOES fetches to once per 20 s while worker ticks every 5s", () => {
  // GAU-293: 20 s, with conditional GETs (swpc-fetch.test.ts) so the extra polls are bodiless 304s.
  assert.equal(NOAA_MS, 20_000);
  assert.equal(GOES_MS, 20_000);
  const worker = new IngestionWorker() as unknown as WorkerInternals;
  const realNow = Date.now;
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  Date.now = () => now;

  try {
    assert.equal(worker.shouldFetch("noaa", NOAA_MS), true);

    for (let i = 0; i < 3; i += 1) {
      now += 5_000;
      assert.equal(
        worker.shouldFetch("noaa", NOAA_MS),
        false,
        "NOAA should not refetch before cadence expires",
      );
    }

    now += 5_000;
    assert.equal(worker.shouldFetch("noaa", NOAA_MS), true);
  } finally {
    Date.now = realNow;
  }
});

test("allows MMS survey fetch on each 5s cadence boundary", () => {
  const worker = new IngestionWorker() as unknown as WorkerInternals;
  const realNow = Date.now;
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  Date.now = () => now;

  try {
    assert.equal(worker.shouldFetch("mms", 5_000), true);
    assert.equal(worker.shouldFetch("mms", 5_000), false);

    now += 4_999;
    assert.equal(worker.shouldFetch("mms", 5_000), false);

    now += 1;
    assert.equal(worker.shouldFetch("mms", 5_000), true);
  } finally {
    Date.now = realNow;
  }
});

test("caps coupling window length to prevent unbounded memory growth", () => {
  const worker = new IngestionWorker() as unknown as WorkerInternals;
  worker.couplingWindow = Array.from({ length: 250 }, (_, i) => i);

  worker.trimCouplingWindow();

  assert.equal(worker.couplingWindow.length, 180);
  assert.equal(worker.couplingWindow[0], 70);
  assert.equal(worker.couplingWindow[179], 249);
});

// The public methods keep their real types; `lastFetch` and `ticking` are private fields the tests drive.
type TimedWorker = Pick<IngestionWorker, "tick" | "getPipelineLatency" | "start" | "stop"> & {
  lastFetch: Map<string, number>;
  ticking: boolean;
};

async function tickPoint(worker: TimedWorker): Promise<CanonicalSpaceWeatherPoint> {
  const { canonicalPoint } = await worker.tick();
  assert.ok(canonicalPoint, "tick produced a canonical point");
  return canonicalPoint;
}

async function withSlowFetch<T>(delayMs: number, fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return new Response("unavailable", { status: 503 });
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("tick reports per-stage latency, and sources are fetched in parallel", async () => {
  const worker = new IngestionWorker() as unknown as TimedWorker;
  const now = Date.now();
  // Only NOAA and ESA are due this tick; every request takes ~300ms and fails.
  for (const key of ["jaxa", "mms", "lasp", "kyoto-dst", "gfz-kp", "ml-forecast"]) worker.lastFetch.set(key, now);

  const result = await withSlowFetch(300, () => worker.tick());
  const stages = new Map(result.pipeline?.stages.map((s) => [s.stage, s]));
  for (const stage of ["noaa", "esa", "nowcast", "aurora-grid", "persist", "tick"]) {
    assert.ok(stages.has(stage), `missing ${stage} timing`);
  }
  const noaa = stages.get("noaa")!.lastMs;
  const esa = stages.get("esa")!.lastMs;
  assert.ok(noaa >= 250 && esa >= 250, `slow fetches were timed (noaa ${noaa}ms, esa ${esa}ms)`);
  // The fetch phase is what remains of the tick after the sequential compute stages.
  const compute = ["nowcast", "aurora-grid", "persist"].reduce((sum, s) => sum + stages.get(s)!.lastMs, 0);
  const fetchPhase = stages.get("tick")!.lastMs - compute;
  assert.ok(
    fetchPhase < noaa + esa,
    `fetch phase ${fetchPhase}ms should be bounded by the slowest source, not the sum (${noaa + esa}ms)`,
  );
  assert.notEqual(result.pipeline?.status, "fresh", "failed sources cannot yield fresh data");
});

test("interval never stacks a tick on one still running", async () => {
  const worker = new IngestionWorker() as unknown as TimedWorker;
  const realSetInterval = globalThis.setInterval;
  let intervalFn: (() => void) | null = null;
  globalThis.setInterval = ((fn: () => void) => {
    intervalFn = fn;
    return realSetInterval(() => undefined, 1_000_000);
  }) as typeof setInterval;
  worker.tick = async () => ({ canonicalPoint: null, mmsVector: null, sourceStatus: [], auroraMap: null }); // the first (retrying) tick
  try {
    worker.start();
    worker.ticking = true; // pretend a slow tick is in flight
    intervalFn!();
    intervalFn!();
    assert.equal(worker.getPipelineLatency().skippedTicks, 2);
  } finally {
    worker.stop();
    globalThis.setInterval = realSetInterval;
  }
});

test("stop() cancels a pending start-up retry, so it never ticks after a restart (GAU-208)", async () => {
  const worker = new IngestionWorker() as unknown as TimedWorker;
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const retries: Array<() => void> = [];
  globalThis.setTimeout = ((fn: () => void) => {
    retries.push(fn);
    return realSetTimeout(() => undefined, 1_000_000);
  }) as typeof setTimeout;
  globalThis.setInterval = (() => realSetInterval(() => undefined, 1_000_000)) as typeof setInterval;
  let ticks = 0;
  worker.tick = async () => {
    ticks++;
    throw new Error("upstream down");
  };
  const realError = console.error;
  console.error = () => undefined;
  try {
    worker.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ticks, 1);
    assert.equal(retries.length, 1, "a retry was scheduled");
    worker.stop();
    retries[0]!(); // even if the timer still fired, a stopped worker must not tick
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ticks, 1);
  } finally {
    worker.stop();
    globalThis.setTimeout = realSetTimeout;
    globalThis.setInterval = realSetInterval;
    console.error = realError;
  }
});

test("tick attaches only current GOES particle readings to the canonical point (GAU-112)", async () => {
  const worker = new IngestionWorker() as unknown as TimedWorker & { goes: unknown };
  const now = Date.now();
  for (const key of ["noaa", "esa", "jaxa", "mms", "lasp", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
  const fresh = { value: 0.25, energy: ">=10 MeV", satellite: "GOES-18", timestamp: new Date(now - 5 * 60_000).toISOString() };
  const old = { value: 150, energy: ">=2 MeV", satellite: "GOES-19", timestamp: new Date(now - 45 * 60_000).toISOString() };
  worker.goes = { protons: fresh, electrons: old };
  const canonicalPoint = await tickPoint(worker);
  assert.deepEqual(canonicalPoint.particles, { protons: fresh, electrons: null });
});

test("forecast window: last 6 h of measured points, one per minute (GAU-115)", async () => {
  const { forecastWindow, FORECAST_WINDOW_MS } = await import("./ingest-loop.js");
  const now = Date.parse("2026-10-12T12:00:00Z");
  const point = (msAgo: number, stale = false) =>
    ({ timestamp: new Date(now - msAgo).toISOString(), quality: { stale } }) as unknown as Parameters<typeof forecastWindow>[0][number];
  const feed = [
    point(FORECAST_WINDOW_MS + 60_000), // older than the window
    ...Array.from({ length: 6 * 60 * 12 }, (_, i) => point(FORECAST_WINDOW_MS - 1 - i * 5_000)), // 6 h at 5 s
    point(30_000, true), // stale: not a measurement
    point(-60_000), // future: clock skew
  ];
  const window = forecastWindow(feed, now);
  assert.ok(window.length >= 359 && window.length <= 361, `~360 one-per-minute points, got ${window.length}`);
  assert.ok(window.every((p) => !p.quality.stale));
  const times = window.map((p) => Date.parse(p.timestamp));
  assert.ok(Math.min(...times) >= now - FORECAST_WINDOW_MS && Math.max(...times) <= now);
  const minutes = new Set(times.map((t) => Math.floor(t / 60_000)));
  assert.equal(minutes.size, window.length, "one point per minute");
});

test("the worker exposes its last forecast for the API to serve (GAU-115)", () => {
  const worker = new IngestionWorker() as unknown as { latestForecast: unknown; getLatestForecast: () => unknown };
  assert.equal(worker.getLatestForecast(), null);
  const f = { available: false, reason: "x" };
  worker.latestForecast = f;
  assert.equal(worker.getLatestForecast(), f);
});

test("tick uses measured Kyoto Dst while fresh, and the model once it is stale (GAU-116)", async () => {
  const worker = new IngestionWorker() as unknown as TimedWorker & { kyotoDst: unknown };
  const now = Date.now();
  for (const key of ["noaa", "esa", "jaxa", "mms", "lasp", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
  worker.kyotoDst = { dst: -123, timestamp: new Date(now - 30 * 60_000).toISOString() };
  const measured = (await tickPoint(worker)).indices;
  assert.equal(measured.dst, -123);
  if ("dstMethod" in measured) assert.equal(measured.dstMethod, "measured"); // once #50 is merged

  worker.kyotoDst = { dst: -123, timestamp: new Date(now - 3 * 3_600_000).toISOString() };
  const modelled = (await tickPoint(worker)).indices;
  assert.notEqual(modelled.dst, -123, "a 3 h old reading is not used as current");
});

test("FMEA: a failed telemetry write is counted and reported, and the tick still publishes (GAU-121)", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { bedrock } = await import("../lib/local-db.js");
  const dir = process.env.GAUSS_BEDROCK_DIR!;
  const file = path.join(dir, "telemetry.jsonl");
  await fs.rm(file, { force: true, recursive: true });
  await fs.mkdir(file); // a directory where the file should be: every append fails with EISDIR
  const worker = new IngestionWorker() as unknown as TimedWorker;
  const now = Date.now();
  for (const key of ["noaa", "esa", "jaxa", "mms", "lasp", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
  const before = bedrock.failedWrites;
  try {
    const result = await worker.tick();
    assert.ok(result.canonicalPoint, "the point is still served from memory");
    assert.equal(bedrock.failedWrites, before + 1);
    assert.equal(result.pipeline?.stages.find((s) => s.stage === "persist")?.errors, 1, "persist stage reports the error");
  } finally {
    await fs.rm(file, { recursive: true, force: true });
  }
});

test("GAU-228: GAUSS_LASP=0 / GAUSS_MMS=0 leave those sources out of the live worker: not fetched, not reported", async () => {
  assert.equal(liveIngestSources({ mms: true, lasp: true }), undefined, "default: every source, as before");
  assert.deepEqual(liveIngestSources({ mms: false, lasp: false }), ["noaa", "kyoto-dst", "gfz-kp", "goes", "glotec", "swpc-products", "esa", "jaxa"]);
  const sources = liveIngestSources({ mms: true, lasp: false });
  assert.ok(sources?.includes("mms") && !sources.includes("lasp"));

  const worker = new IngestionWorker(undefined, { sources, publish: false, respectLink: false }) as unknown as TimedWorker;
  const now = Date.now();
  // Everything else was fetched just now, so LASP is the only source due this tick.
  for (const key of ["noaa", "esa", "jaxa", "mms", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response("unavailable", { status: 503 });
  }) as typeof fetch;
  try {
    const result = await worker.tick();
    assert.deepEqual(urls.filter((u) => u.includes("lasp.colorado.edu")), [], "LASP was not polled");
    const reported = result.sourceStatus.map((s) => s.source);
    assert.ok(!reported.includes("mms-lasp"), "a source switched off is not reported as failing");
    assert.ok(reported.includes("mms-cdaweb") && reported.includes("noaa-swpc"), reported.join(", "));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("tick: a 7 h old completed Kp of 6 is unknown and can't make the tier severe (GAU-232)", async () => {
  const now = Date.now();
  const run = async (kpHoursAgo: number) => {
    const worker = new IngestionWorker() as unknown as TimedWorker & { noaa: unknown; kpReading: unknown };
    for (const key of ["noaa", "esa", "jaxa", "mms", "lasp", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
    const kpReading = { value: 6, kind: "planetary-3h", observedAt: new Date(now - kpHoursAgo * 3_600_000).toISOString() };
    const field = { x: 2, y: 1, z: -12 };
    worker.noaa = {
      timestamp: new Date(now - 60_000).toISOString(),
      spacecraft: "ACE",
      density: 8,
      velocityGse: { x: -600, y: 0, z: 0 },
      velocityGsm: { x: -600, y: 0, z: 0 },
      magneticFieldGse: field,
      magneticFieldGsm: field,
      kp: 6,
      kpReading,
      densityCheck: null,
    };
    worker.kpReading = kpReading;
    return tickPoint(worker);
  };
  const stale = await run(7);
  assert.equal(stale.indices.kp, null, "past the 6 h bound Kp is unknown");
  assert.notEqual(stale.alerts.stormTier, "severe", "Bz -12 alone, with no Dst fall, is not severe");
  const current = await run(2);
  assert.equal(current.indices.kp, 6);
  assert.equal(current.alerts.stormTier, "severe", "a current Kp 6 with Bz -12 is");
});

test("tick: GloTEC TEC over Malaysia rides on the point while fresh and is unknown (null) past 60 min", async () => {
  const now = Date.now();
  const reading = (minutesAgo: number) => ({
    source: "glotec-swpc",
    observedAt: new Date(now - minutesAgo * 60_000).toISOString(),
    region: { latMin: 2, latMax: 7, lonMin: 100, lonMax: 119 },
    cells: 8, constrainedCells: 4, meanTecu: 44, minTecu: 41, maxTecu: 46,
    nearestKl: { lat: 3.75, lon: 102.5, tecu: 43, qualityFlag: 5 },
    rateTecuPerHour: 2, rateBaselineAt: new Date(now - (minutesAgo + 30) * 60_000).toISOString(),
  });
  const run = async (minutesAgo: number | null) => {
    const worker = new IngestionWorker() as unknown as TimedWorker & { glotec: unknown };
    for (const key of ["noaa", "esa", "jaxa", "mms", "lasp", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
    worker.glotec = minutesAgo === null ? null : reading(minutesAgo);
    return tickPoint(worker);
  };
  const fresh = await run(30);
  assert.equal(fresh.ionosphere?.source, "glotec-swpc");
  assert.equal(fresh.ionosphere?.meanTecu, 44);
  assert.equal((await run(61)).ionosphere, null, "61 min old is unknown");
  assert.equal((await run(null)).ionosphere, null, "never fetched is unknown");
});

test("a source that keeps failing backs off (10 s doubling to 10 min) and logs once per run, then recovers", async () => {
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const worker = new IngestionWorker(undefined, { now: () => now }) as unknown as WorkerInternals;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    assert.equal(backoffMs(1), 10_000);
    assert.equal(backoffMs(3), 40_000);
    assert.equal(backoffMs(20), 10 * 60 * 1000);
    assert.equal(backoffMs(20, 60_000), 60_000, "GAU-293: NOAA retries at its 60 s poll after an outage");

    assert.equal(worker.shouldFetch("esa", 10_000), true);
    assert.equal(await worker.timedFetch("esa", () => Promise.reject(new Error("ENETUNREACH"))), null);
    assert.deepEqual(worker.getFailureRuns(), { esa: 1 });
    now += 9_999;
    assert.equal(worker.shouldFetch("esa", 10_000), false, "backed off 10 s after the first failure");
    now += 2;
    assert.equal(worker.shouldFetch("esa", 10_000), true);
    assert.equal(await worker.timedFetch("esa", () => Promise.reject(new Error("ENETUNREACH"))), null);
    now += 10_001;
    assert.equal(worker.shouldFetch("esa", 10_000), false, "second failure waits 20 s");
    now += 10_000;
    assert.equal(worker.shouldFetch("esa", 10_000), true);
    assert.equal(warnings.filter((w) => w.includes("esa fetch failed")).length, 1, "one line per failure run, no stack");
    assert.match(warnings[0], /esa fetch failed \(1 in a row; next try in 10 s\).*ENETUNREACH/);
    assert.doesNotMatch(warnings[0], /\n\s+at /, "no stack trace");

    assert.equal(await worker.timedFetch("esa", () => Promise.resolve("ok")), "ok");
    assert.deepEqual(worker.getFailureRuns(), {});
    assert.ok(warnings.some((w) => w.includes("esa fetch recovered after 2 failure(s)")));
    now += 10_000;
    assert.equal(worker.shouldFetch("esa", 10_000), true, "no backoff after recovery");
  } finally {
    console.warn = realWarn;
  }
});

test("GAU-244: a tick with no measurement behind it is saved as canonical-stale, not as canonical history", async () => {
  const { bedrock } = await import("../lib/local-db.js");
  const worker = new IngestionWorker() as unknown as TimedWorker;
  const now = Date.now();
  for (const key of ["noaa", "esa", "jaxa", "mms", "lasp", "goes", "kyoto-dst", "gfz-kp", "swpc-products", "glotec", "ml-forecast"]) worker.lastFetch.set(key, now);
  const point = await tickPoint(worker);
  assert.equal(point.quality.stale, true, "no readout: the served point is flagged stale");
  const [last] = await bedrock.getRecent(1);
  assert.equal(last?.type, "canonical-stale");
  assert.equal((last?.data as CanonicalSpaceWeatherPoint).timestamp, point.timestamp);
  const history = await bedrock.getCanonicalSince(Date.parse(point.timestamp) - 1, 50);
  assert.ok(!history.some((p) => p.timestamp === point.timestamp), "a restart does not reload it as an observation");
  assert.equal(bedrock.rejectedPoints, 0, "stale is not an error");
});
