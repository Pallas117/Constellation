import type { CanonicalSpaceWeatherPoint } from "../types.js";
import { FUTURE_SKEW_MS, withFreshness } from "./freshness.js";
import type { BedrockRecord } from "./local-db.js";

/** Lines read from the end of the buffer: record types are mixed, so the last line alone isn't enough. */
export const TAIL_LINES = 500;

interface RecentReader {
  getRecent(limit?: number): Promise<BedrockRecord[]>;
}

/** Records of one type with a usable measurement time that isn't in the future, oldest first. */
async function tail<T>(db: RecentReader, type: string, lines: number, nowMs: number): Promise<Array<{ t: number; data: T }>> {
  return (await db.getRecent(lines))
    .filter((r) => r?.type === type && r.data)
    .map((r) => ({ t: Date.parse((r.data as { timestamp: string }).timestamp), data: r.data as T }))
    .filter(({ t }) => Number.isFinite(t) && t - nowMs <= FUTURE_SKEW_MS)
    .sort((a, b) => a.t - b.t);
}

/** Newest record of a type in the tail, or null. The caller labels its age. */
export async function newestOfType<T>(db: RecentReader, type: string, nowMs = Date.now()): Promise<T | null> {
  return (await tail<T>(db, type, TAIL_LINES, nowMs)).at(-1)?.data ?? null;
}

/** The newest `limit` records of a type measured inside the lookback, oldest first. */
export async function fallbackSince<T>(db: RecentReader, type: string, lookbackMs: number, limit: number, nowMs = Date.now()): Promise<T[]> {
  if (limit <= 0) return [];
  const rows = await tail<T>(db, type, Math.max(limit, TAIL_LINES), nowMs);
  return rows.filter(({ t }) => t >= nowMs - lookbackMs).slice(-limit).map(({ data }) => data);
}

/** Canonical points inside the lookback, each flagged stale when its measurement is too old. */
export async function fallbackPoints(db: RecentReader, lookbackMs: number, limit: number, nowMs = Date.now()): Promise<CanonicalSpaceWeatherPoint[]> {
  return (await fallbackSince<CanonicalSpaceWeatherPoint>(db, "canonical", lookbackMs, limit, nowMs)).map((p) => withFreshness(p, nowMs));
}
