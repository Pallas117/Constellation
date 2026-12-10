import type { DataSource, SourceStatus } from "../types.js";
import { freshnessMs } from "../../shared/policy/freshness.js";

const SOURCE: DataSource = "kyoto-dst";

// Kyoto WDC real-time (quicklook) Dst, hourly, as republished by SWPC. Provisional: later Kyoto
// revisions can differ, but it is a measurement, unlike the nowcast's model estimate.
const KYOTO_DST_URL = "https://services.swpc.noaa.gov/products/kyoto-dst.json";

/** Hourly values: past this age (one missed hour) the reading is unknown and the model is used. */
export const DST_MAX_AGE_MS = freshnessMs("dst_kyoto");

export interface DstReading {
  dst: number;
  /** Start of the hour the value describes (UTC). */
  timestamp: string;
  /** The newest valid value before this one, for the measured Dst trend (GAU-293). */
  previous?: { dst: number; timestamp: string } | null;
}

let latestStatus: SourceStatus = {
  source: SOURCE,
  lastSeen: null,
  latencySeconds: null,
  healthy: false,
  message: "Not fetched yet",
};

/** SWPC time tags carry no zone ("2026-10-12T09:00:00") but are UTC. */
function timeTagMs(tag: unknown): number {
  if (typeof tag !== "string") return Number.NaN;
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(tag) ? tag : `${tag}Z`);
}

/** Valid rows, oldest first: finite Dst in a physical range; fill and non-numeric rows skipped. */
function validDstRows(data: unknown): DstReading[] {
  if (!Array.isArray(data)) return [];
  const rows: { dst: number; ms: number }[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    // Unpublished hours arrive as "" or null, and Number("") is 0: only real numbers count.
    const dst =
      typeof rec.dst === "number" ? rec.dst
      : typeof rec.dst === "string" && rec.dst.trim() !== "" ? Number(rec.dst)
      : Number.NaN;
    const ms = timeTagMs(rec.time_tag);
    if (!Number.isFinite(dst) || dst < -2000 || dst > 500 || !Number.isFinite(ms)) continue;
    rows.push({ dst, ms });
  }
  // Stable sort: for a repeated hour the first row in the feed is kept, as before.
  rows.sort((a, b) => a.ms - b.ms);
  const out: DstReading[] = [];
  for (const r of rows) {
    const timestamp = new Date(r.ms).toISOString();
    if (out.at(-1)?.timestamp !== timestamp) out.push({ dst: r.dst, timestamp });
  }
  return out;
}

/** Newest row with a finite Dst in a physical range; fill and non-numeric rows are skipped. */
export function pickLatestDst(data: unknown): DstReading | null {
  return validDstRows(data).at(-1) ?? null;
}

/** The newest reading with the one before it attached (for the measured trend), or null. */
export function pickDstWithPrevious(data: unknown): DstReading | null {
  const rows = validDstRows(data);
  const latest = rows.at(-1);
  if (!latest) return null;
  const prev = rows.at(-2);
  return { ...latest, previous: prev ? { dst: prev.dst, timestamp: prev.timestamp } : null };
}

/** Longest gap between two hourly values still read as one trend. */
const DST_TREND_MAX_HOURS = 3;

/**
 * Measured Dst trend, nT/h: the change between the newest current Kyoto value and the one before
 * it, when they are 1-3 h apart. Null when the newest is not current or there is no such pair.
 */
export function measuredDstTrend(reading: DstReading | null, nowMs: number): number | null {
  if (!reading?.previous || freshDst(reading, nowMs) === undefined) return null;
  const hours = (Date.parse(reading.timestamp) - Date.parse(reading.previous.timestamp)) / 3_600_000;
  if (!Number.isFinite(hours) || hours < 1 || hours > DST_TREND_MAX_HOURS) return null;
  return (reading.dst - reading.previous.dst) / hours;
}

/** The measured Dst if it is under DST_MAX_AGE_MS old at `nowMs`, otherwise undefined. */
export function freshDst(reading: DstReading | null, nowMs: number): number | undefined {
  if (!reading) return undefined;
  const age = nowMs - Date.parse(reading.timestamp);
  return age >= 0 && age <= DST_MAX_AGE_MS ? reading.dst : undefined;
}

export async function fetchKyotoDst(nowMs = Date.now()): Promise<DstReading | null> {
  try {
    const response = await fetch(KYOTO_DST_URL, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      throw new Error(`Kyoto Dst feed returned HTTP ${response.status}`);
    }
    const reading = pickDstWithPrevious(await response.json());
    const fresh = freshDst(reading, nowMs) !== undefined;
    latestStatus = {
      source: SOURCE,
      lastSeen: reading?.timestamp ?? latestStatus.lastSeen,
      latencySeconds: reading
        ? Math.max(0, Math.round((nowMs - Date.parse(reading.timestamp)) / 1000))
        : latestStatus.latencySeconds,
      healthy: fresh,
      message: fresh
        ? "Kyoto real-time Dst current (provisional quicklook)"
        : "Kyoto Dst missing or older than 2 h; using the labelled model estimate",
    };
    return reading;
  } catch (error) {
    latestStatus = {
      source: SOURCE,
      lastSeen: latestStatus.lastSeen,
      // The data keeps ageing while fetches fail: never report the last fetch's age as current.
      latencySeconds: latestStatus.lastSeen
        ? Math.max(0, Math.round((nowMs - Date.parse(latestStatus.lastSeen)) / 1000))
        : null,
      healthy: false,
      message: error instanceof Error && error.name === "TimeoutError"
        ? "Kyoto Dst feed timed out"
        : error instanceof Error ? error.message : "Kyoto Dst fetch failed",
    };
    return null;
  }
}

export function getKyotoDstStatus(): SourceStatus {
  return latestStatus;
}
