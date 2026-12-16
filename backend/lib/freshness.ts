import { freshnessMs } from "../../shared/policy/freshness.js";
import type { CanonicalSpaceWeatherPoint } from "../types.js";

/** Carried values expire with the L1 bound (GAU-15; shared/policy/freshness.json). */
export const LATEST_MAX_AGE_MS = freshnessMs("l1_solar_wind");

/** Clock skew tolerated between us and a source. A reading dated later than this has no usable age (GAU-335). */
export const FUTURE_SKEW_MS = 2 * 60 * 1000;

/**
 * An older point (e.g. from the bedrock buffer) may still be served, but flagged stale
 * rather than presented as live.
 */
export function withFreshness(point: CanonicalSpaceWeatherPoint, nowMs = Date.now()): CanonicalSpaceWeatherPoint {
  // Judge by when the values were measured; a recently issued point can carry old values.
  const t = Date.parse(point.observedAt ?? point.timestamp);
  if (Number.isFinite(t) && nowMs - t <= LATEST_MAX_AGE_MS && t - nowMs <= FUTURE_SKEW_MS) {
    return point;
  }
  return { ...point, quality: { ...point.quality, stale: true, lowConfidence: true, tier: 3 } };
}
