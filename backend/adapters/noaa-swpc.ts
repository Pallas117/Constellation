import { gseToGsm, magnitude, type Vector3 } from "../physics/coordinates.js";
import { detectL1Structures, type L1Sample as StructureSample, type L1Structures } from "../physics/l1-structures.js";
import type { DataSource, SourceStatus } from "../types.js";
import { freshnessMs } from "../../shared/policy/freshness.js";
import { fetchSwpcJsonConditional } from "./swpc-fetch.js";
import { buildL1Series, buildMagSeries, checkDensity, type DensityCheck, type L1Sample, type MagSample } from "./rtsw-series.js";

const SOURCE: DataSource = "noaa-swpc";

// SWPC Real-Time Solar Wind (RTSW) 1-minute feeds. The older
// /products/solar-wind/{plasma,mag}-1-day.json products have been retired (HTTP 404).
const RTSW_WIND_URL = "https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json";
const RTSW_MAG_URL = "https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json";
// Running estimate of planetary Kp for the current 3-hour interval, updated each minute.
const KP_1M_URL = "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json";
const KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json";
const OVATION_URL = "https://services.swpc.noaa.gov/json/ovation_aurora_latest.json";

/** A newest L1 sample older than this is not current: the source is unhealthy (same bound as the ingest tick). */
export const RTSW_MAX_AGE_MS = freshnessMs("l1_solar_wind");

/** The L1 history kept for propagation: the slowest plausible wind (200 km/s) takes 2.1 h. */
const SERIES_KEEP_MS = 3 * 3_600_000;

export interface KpReading {
  value: number;
  /** Start of the Kp interval (3-hourly) or the estimate's minute. */
  observedAt: string | null;
  kind: "estimated-1m" | "planetary-3h";
  /** Who published it; absent means NOAA SWPC. GFZ Potsdam is the fallback and cross-check (GAU-301). */
  source?: KpSource;
  /** GFZ only: "pre" (nowcast) or "def" (definitive); null when GFZ gave no status. */
  gfzStatus?: "pre" | "def" | null;
  /** Attribution the publisher asks for (GFZ: CC BY 4.0). */
  attribution?: string;
  /**
   * Newest running-estimate minute while that estimate is updating (GAU-293): the value is current as of then.
   * observedAt keeps its meaning, so a completed Kp that still wins the max() is not read as 3 h old.
   * Null when the estimate is missing or has stopped updating.
   */
  asOf?: string | null;
}

export type KpSource = "noaa-swpc" | "gfz-potsdam";

export interface NOAAReadout {
  /** Measurement time: the older of the paired wind and mag samples, so freshness is never overstated. */
  timestamp: string;
  /** L1 spacecraft the sample came from (e.g. DSCOVR, ACE, IMAP, SOLAR1). */
  spacecraft: string;
  density: number;
  velocityGse: Vector3;
  /** As published by SWPC; null when only GSE is available. */
  velocityGsm?: Vector3 | null;
  magneticFieldGse: Vector3;
  magneticFieldGsm?: Vector3 | null;
  /** Null when neither Kp product had a valid value: the L1 values still stand (GAU-232). */
  kp: number | null;
  kpReading?: KpReading;
  /** NOAA's last completed 3-hour Kp, for the GFZ cross-check (GAU-301); null when none. */
  kpCompleted?: KpReading | null;
  /** The last 3 h of validated 1-minute L1 samples, oldest first. */
  series?: L1Sample[];
  /** The same spacecraft's last 3 h of IMF minutes, oldest first, up to its newest mag minute (GAU-293). */
  magSeries?: MagSample[];
  /** When the field on this readout was measured, when that is newer than `timestamp` (GAU-293). */
  magObservedAt?: string | null;
  /** Set when another L1 spacecraft disagrees on density by more than 2x. */
  densityCheck?: DensityCheck | null;
  /** True when no velocity vector was published and the flow was assumed anti-sunward from the speed. */
  velocityAssumed?: boolean;
  ovation: unknown | null;
}

/** Structure candidates over the active spacecraft's last 24 h of L1 data (GAU-139, shown to operators by GAU-154). */
export interface LiveL1Structures {
  generatedAt: string;
  spacecraft: string;
  /** Oldest and newest L1 minute the detectors saw (UTC). */
  from: string;
  to: string;
  structures: L1Structures;
}

let latestStructures: LiveL1Structures | null = null;

/** The L1 series as detector input: Bt where published, else |B|; GSM Bz, converted locally when SWPC gave only GSE. */
export function structureSamples(series: L1Sample[]): StructureSample[] {
  return series.map((s) => {
    const time = new Date(s.t).toISOString();
    return {
      time,
      speedKmS: s.speed,
      densityCm3: s.density,
      btNt: s.bt ?? magnitude(s.magneticFieldGse),
      bzGsmNt: (s.magneticFieldGsm ?? gseToGsm(s.magneticFieldGse, time)).z,
      temperatureK: s.temperature ?? null,
    };
  });
}

/** The latest structure candidates, or null before the first successful RTSW fetch. */
export function getL1Structures(): LiveL1Structures | null {
  return latestStructures;
}

let latestStatus: SourceStatus = {
  source: SOURCE,
  lastSeen: null,
  latencySeconds: null,
  healthy: false,
  message: "Not fetched yet",
};

type Rec = Record<string, unknown>;

const finite = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

async function fetchJson(url: string): Promise<unknown> {
  // Conditional GET (GAU-293): polled every 20 s, mostly answered 304 with the last parsed body.
  // Name the product, never the URL: status messages are shown in the UI and logged.
  return fetchSwpcJsonConditional(url, `NOAA SWPC ${new URL(url).pathname.split("/").pop()}`);
}

/** Kp is 0–9. Anything else is a fill or a fault, and is skipped rather than clamped to a quiet value. */
const kpInRange = (kp: number | null): number | null => (kp !== null && kp >= 0 && kp <= 9 ? kp : null);

/** SWPC time_tags are UTC but carry no zone ("2026-10-10 12:00:00.000"); make that explicit. */
export function swpcTimeToIso(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  let text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) {
    text = `${text.replace(" ", "T")}Z`;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Latest 3-hourly planetary Kp; accepts the current object rows and the legacy array-of-arrays layout. */
export function latestKp(data: unknown): KpReading | null {
  if (!Array.isArray(data)) return null;
  for (let i = data.length - 1; i >= 0; i -= 1) {
    const row = data[i];
    const kp = kpInRange(Array.isArray(row) ? finite(row[1]) : row && typeof row === "object" ? finite((row as Rec).Kp) : null);
    const time = Array.isArray(row) ? row[0] : row && typeof row === "object" ? (row as Rec).time_tag : null;
    if (kp !== null) return { value: kp, observedAt: swpcTimeToIso(time), kind: "planetary-3h" };
  }
  return null;
}

/** Newest running estimate of Kp for the current 3-hour interval. */
export function latestKp1m(data: unknown): KpReading | null {
  if (!Array.isArray(data)) return null;
  let best: { kp: number; time: string } | null = null;
  for (const row of data) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const rec = row as Rec;
    const kp = kpInRange(finite(rec.estimated_kp) ?? finite(rec.kp_index));
    const time = swpcTimeToIso(rec.time_tag);
    if (kp === null || !time) continue;
    if (!best || Date.parse(time) > Date.parse(best.time)) best = { kp, time };
  }
  return best ? { value: best.kp, observedAt: best.time, kind: "estimated-1m" } : null;
}

/** A completed 3-hour Kp older than this (interval start) no longer describes now. */
const KP_3H_MAX_AGE_MS = freshnessMs("kp_planetary_3h");
/** A running estimate older than this has stopped updating (it is published every minute). */
const KP_1M_MAX_AGE_MS = freshnessMs("kp_estimated_1m");

/**
 * Kp for now: the higher of the running estimate for the current 3-hour interval and
 * the last completed interval. The running estimate covers only the minutes so far, so
 * it restarts near 0 each interval (0.33 at 09:39 UT on 2026-10-12, after a 06-09 UT
 * interval of 3.33): alone it under-reads for much of every interval. The completed value
 * alone lags a rise by up to 3 h. Taking the higher never under-reports activity.
 * An estimate that has stopped updating gives way to a recent completed value, which
 * stays current for longer (GAU-212).
 */
export function currentKp(estimate: KpReading | null, completed: KpReading | null, nowMs: number): KpReading | null {
  const start = completed?.observedAt ? Date.parse(completed.observedAt) : NaN;
  const recent = completed && Number.isFinite(start) && nowMs - start <= KP_3H_MAX_AGE_MS ? completed : null;
  const estimatedAt = estimate?.observedAt ? Date.parse(estimate.observedAt) : NaN;
  const updating = Number.isFinite(estimatedAt) && nowMs - estimatedAt <= KP_1M_MAX_AGE_MS;
  // asOf (GAU-293) only labels the choice; it never changes which reading wins.
  const asOf = updating ? (estimate?.observedAt ?? null) : null;
  const pick = (r: KpReading | null): KpReading | null => (r ? { ...r, asOf } : null);
  if (!estimate) return pick(recent ?? completed);
  if (!recent) return pick(estimate);
  if (!updating) return pick(recent);
  return pick(estimate.value > recent.value ? estimate : recent);
}

export async function fetchNoaaReadout(nowMs = Date.now()): Promise<NOAAReadout | null> {
  try {
    const [windData, magData, kp1mData, kpData, ovation] = await Promise.all([
      fetchJson(RTSW_WIND_URL),
      fetchJson(RTSW_MAG_URL),
      fetchJson(KP_1M_URL).catch(() => null),
      fetchJson(KP_URL).catch(() => null),
      fetchJson(OVATION_URL).catch(() => null),
    ]);

    const all = buildL1Series(windData, magData);
    const latest = all.at(-1);
    // Judge how recent the completed Kp is against now, not against the newest L1 sample.
    const kpCompleted = latestKp(kpData);
    const kp = currentKp(latestKp1m(kp1mData), kpCompleted, nowMs);
    if (!latest) throw new Error("NOAA RTSW: no complete, plausible wind+mag record");

    const timestamp = new Date(latest.t).toISOString();
    const series = all.filter((x) => x.t > latest.t - SERIES_KEEP_MS);
    // The detectors need hours of context (an ICME candidate lasts at least 4 h), so they see all
    // 24 h SWPC publishes, not the 3 h the point keeps.
    latestStructures = {
      generatedAt: new Date(nowMs).toISOString(),
      spacecraft: latest.spacecraft,
      from: new Date(all[0].t).toISOString(),
      to: timestamp,
      structures: detectL1Structures(structureSamples(all)),
    };
    // The field from the newest mag minute: the plasma file lags the mag file by minutes, and
    // a Bz held back to the last paired minute is minutes out of date (GAU-293).
    const magSeries = buildMagSeries(magData, latest.spacecraft).filter((m) => m.t > latest.t - SERIES_KEEP_MS && m.t <= nowMs);
    const newestMag = magSeries.at(-1);
    const fieldAhead = newestMag && newestMag.t > latest.t && newestMag.t - latest.t <= RTSW_MAX_AGE_MS ? newestMag : null;
    const densityCheck = checkDensity(windData, latest.spacecraft, latest.t);
    const ageMs = nowMs - latest.t;
    const current = ageMs <= RTSW_MAX_AGE_MS;
    const disagreement = densityCheck
      ? `; density disagrees with ${densityCheck.reference} ` +
        `(${densityCheck.density.toFixed(2)} vs ${densityCheck.referenceDensity.toFixed(2)} cm^-3)`
      : "";
    latestStatus = {
      source: SOURCE,
      lastSeen: timestamp,
      latencySeconds: Math.max(0, ageMs / 1000),
      healthy: current,
      message: current
        ? `NOAA SWPC RTSW OK (${latest.spacecraft})${disagreement}${kp ? "" : "; no valid Kp (unknown)"}`
        : `NOAA SWPC RTSW: newest complete L1 sample (${latest.spacecraft}) is ${Math.round(ageMs / 60_000)} min old${disagreement}`,
    };

    return {
      timestamp,
      spacecraft: latest.spacecraft,
      density: latest.density,
      velocityGse: latest.velocityGse,
      velocityGsm: latest.velocityGsm,
      // RTSW publishes native GSE and GSM components; no local conversion is needed. The field
      // is the newest mag minute; `timestamp` stays the older paired time, so freshness is not overstated.
      magneticFieldGse: fieldAhead ? fieldAhead.magneticFieldGse : latest.magneticFieldGse,
      magneticFieldGsm: fieldAhead ? fieldAhead.magneticFieldGsm : latest.magneticFieldGsm,
      magObservedAt: fieldAhead ? new Date(fieldAhead.t).toISOString() : null,
      magSeries,
      kp: kp?.value ?? null,
      kpReading: kp ?? undefined,
      kpCompleted,
      series,
      densityCheck,
      velocityAssumed: latest.velocityAssumed === true,
      // No measured Dst here: SWPC does not publish it in these products, so the nowcast
      // derives its own model estimate rather than receiving a Kp-synthesised value.
      ovation,
    };
  } catch (error) {
    latestStatus = {
      source: SOURCE,
      lastSeen: latestStatus.lastSeen,
      latencySeconds: latestStatus.lastSeen
        ? Math.max(0, (nowMs - Date.parse(latestStatus.lastSeen)) / 1000)
        : null,
      healthy: false,
      message: error instanceof Error ? error.message : "NOAA fetch failed",
    };
    return null;
  }
}

export function getNoaaStatus(): SourceStatus {
  return latestStatus;
}
