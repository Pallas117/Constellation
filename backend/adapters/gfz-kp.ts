/**
 * Independent planetary Kp from GFZ Potsdam (GAU-301), the official Kp producer for IAGA/ISGI
 * (Matzka et al. 2021, Space Weather 19, e2020SW002641). NOAA SWPC's Kp comes from its own
 * magnetometer network; GFZ's from its 13-observatory network, so the two fail independently.
 *
 * Used two ways, and only these:
 *  - fallback: when no NOAA Kp is within its freshness bound, the newest current GFZ value is the
 *    Kp, labelled with its source, its GFZ status ("pre" nowcast or "def" definitive) and attribution;
 *  - cross-check: when both have the same completed 3-hour interval, a difference above 1 Kp unit
 *    flags the check and lowers the point's confidence. It never sets Kp or an alert tier itself.
 *
 * Times are UTC; each value is stamped with the start of its 3-hour interval, as NOAA's are.
 */
import type { DataSource, SenseCheck, SourceStatus } from "../types.js";
import { freshnessMs } from "../../shared/policy/freshness.js";
import { GFZ_KP_ATTRIBUTION, fetchGfzKpJson, gfzKpUrl } from "./gfz-fetch.js";
import type { KpReading } from "./noaa-swpc.js";

const SOURCE: DataSource = "gfz-kp";

/** A completed GFZ 3-hour value older than this (interval start) no longer describes now. */
export const GFZ_KP_MAX_AGE_MS = freshnessMs("kp_gfz_3h");
/** Above this many Kp units apart, NOAA and GFZ disagree on the same interval. */
export const KP_DISAGREEMENT_UNITS = 1;
/** Hours of history requested: enough to hold the interval NOAA last completed. */
const LOOKBACK_MS = 24 * 3_600_000;

export type GfzKpStatus = "pre" | "def";

export interface GfzKpInterval {
  /** Start of the 3-hour interval (UTC ISO). */
  start: string;
  /** Kp, 0-9 in thirds (0, 0.333, ... 9). */
  value: number;
  /** "pre" = GFZ nowcast (preliminary), "def" = definitive; null when GFZ gave none. */
  status: GfzKpStatus | null;
}

export interface GfzKpReadout {
  /** Valid intervals, oldest first. */
  intervals: GfzKpInterval[];
  fetchedAt: string;
}

let latestStatus: SourceStatus = { source: SOURCE, lastSeen: null, latencySeconds: null, healthy: false, message: "Not fetched yet" };

/**
 * Validate the GFZ JSON ({Kp: number[], datetime: string[], status?: string[], meta}). Arrays must
 * line up; values outside 0-9, bad times and unknown statuses are skipped, never clamped.
 */
export function parseGfzKp(data: unknown): GfzKpInterval[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const rec = data as Record<string, unknown>;
  const kp = rec.Kp;
  const times = rec.datetime;
  const status = Array.isArray(rec.status) ? rec.status : null;
  if (!Array.isArray(kp) || !Array.isArray(times) || kp.length !== times.length) return [];
  if (status && status.length !== kp.length) return [];
  const out: GfzKpInterval[] = [];
  for (let i = 0; i < kp.length; i += 1) {
    const value = kp[i];
    const time = times[i];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 9) continue;
    if (typeof time !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(time)) continue;
    const ms = Date.parse(time);
    if (!Number.isFinite(ms)) continue;
    const s = status?.[i];
    out.push({ start: new Date(ms).toISOString(), value, status: s === "pre" || s === "def" ? s : null });
  }
  return out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** The newest GFZ interval as a Kp reading, labelled with source, GFZ status and attribution. */
export function latestGfzKp(readout: GfzKpReadout | null): KpReading | null {
  const last = readout?.intervals.at(-1);
  return last
    ? { value: last.value, observedAt: last.start, kind: "planetary-3h", source: "gfz-potsdam", gfzStatus: last.status, attribution: GFZ_KP_ATTRIBUTION }
    : null;
}

/** True while `reading`'s interval started no more than GFZ_KP_MAX_AGE_MS before `nowMs`. */
const current = (reading: KpReading | null, nowMs: number): reading is KpReading => {
  if (!reading?.observedAt) return false;
  const age = nowMs - Date.parse(reading.observedAt);
  return Number.isFinite(age) && age >= 0 && age <= GFZ_KP_MAX_AGE_MS;
};

/**
 * Kp for now: NOAA's while it is current (`noaaCurrent` is already judged against its own product's
 * bound, e.g. by currentKpReading), else GFZ's newest value while current, else null (unknown).
 * GFZ never replaces a current NOAA value, so it can't raise or lower a tier while NOAA is up.
 */
export function selectKp(noaaCurrent: KpReading | null, gfz: GfzKpReadout | null, nowMs: number): KpReading | null {
  if (noaaCurrent) return noaaCurrent;
  const fallback = latestGfzKp(gfz);
  return current(fallback, nowMs) ? fallback : null;
}

/**
 * Compare NOAA's last completed 3-hour Kp with GFZ's for the same interval. Flag when they differ
 * by more than KP_DISAGREEMENT_UNITS; unknown when either is missing, NOAA's is not current, or GFZ
 * has not published that interval yet. Comparing NOAA's running estimate would not be like for
 * like (it covers only part of an interval), so only completed values are compared.
 */
export function crossCheckKp(noaaCompleted: KpReading | null | undefined, gfz: GfzKpReadout | null, nowMs: number): SenseCheck {
  const id = "kp-gfz-crosscheck" as const;
  const at = noaaCompleted?.observedAt ?? null;
  if (!noaaCompleted || !at || noaaCompleted.kind !== "planetary-3h" || !current(noaaCompleted, nowMs)) {
    return { id, status: "unknown", reason: "No current completed NOAA Kp to compare with GFZ", observedAt: at };
  }
  if (!gfz || gfz.intervals.length === 0) return { id, status: "unknown", reason: "No GFZ Kp to compare with NOAA", observedAt: at };
  const match = gfz.intervals.find((i) => Date.parse(i.start) === Date.parse(at));
  if (!match) return { id, status: "unknown", reason: `GFZ has not published the ${at.slice(11, 16)} UT interval yet`, observedAt: at };
  const diff = Math.abs(noaaCompleted.value - match.value);
  const both = `NOAA Kp ${noaaCompleted.value.toFixed(2)} vs GFZ Kp ${match.value.toFixed(2)} (${match.status ?? "status n/a"}) for the interval from ${at.slice(11, 16)} UT`;
  // A hair of tolerance: both publish thirds, rounded differently (0.33 vs 0.333).
  return diff > KP_DISAGREEMENT_UNITS + 0.02
    ? { id, status: "flag", reason: `${both}: differ by ${diff.toFixed(2)} (> ${KP_DISAGREEMENT_UNITS})`, observedAt: at }
    : { id, status: "pass", reason: both, observedAt: at };
}

export async function fetchGfzKp(nowMs = Date.now()): Promise<GfzKpReadout | null> {
  try {
    const intervals = parseGfzKp(await fetchGfzKpJson(gfzKpUrl(nowMs - LOOKBACK_MS, nowMs)));
    const newest = intervals.at(-1);
    const ageMs = newest ? nowMs - Date.parse(newest.start) : null;
    const fresh = ageMs !== null && ageMs >= 0 && ageMs <= GFZ_KP_MAX_AGE_MS;
    latestStatus = {
      source: SOURCE,
      lastSeen: newest?.start ?? latestStatus.lastSeen,
      latencySeconds: ageMs !== null ? Math.max(0, Math.round(ageMs / 1000)) : latestStatus.latencySeconds,
      healthy: fresh,
      message: newest
        ? `GFZ Potsdam Kp ${newest.value.toFixed(2)} (${newest.status === "def" ? "definitive" : newest.status === "pre" ? "nowcast" : "status n/a"}) for the interval from ${newest.start.slice(11, 16)} UT${fresh ? "" : ", older than 6 h"}; CC BY 4.0`
        : "GFZ Potsdam Kp: no valid value in the last 24 h",
    };
    return { intervals, fetchedAt: new Date(nowMs).toISOString() };
  } catch (error) {
    latestStatus = {
      source: SOURCE,
      lastSeen: latestStatus.lastSeen,
      latencySeconds: latestStatus.lastSeen ? Math.max(0, Math.round((nowMs - Date.parse(latestStatus.lastSeen)) / 1000)) : null,
      healthy: false,
      message: error instanceof Error && error.name === "TimeoutError" ? "GFZ Kp feed timed out" : error instanceof Error ? error.message : "GFZ Kp fetch failed",
    };
    return null;
  }
}

export function getGfzKpStatus(): SourceStatus {
  return latestStatus;
}
