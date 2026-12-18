// Run the same spacecraft pairing, pressure and Earth-arrival model as the hub.
import { arrivingNow, buildL1Series, meanDrivers, travelSeconds } from "../../backend/adapters/rtsw-series.ts";
import { gseToGsm, magnitude } from "../../backend/physics/coordinates.ts";
import { freshnessMs } from "../../shared/policy/freshness.ts";
import { PLAUSIBLE } from "../../shared/policy/limits.ts";

const lifetime = freshnessMs("l1_solar_wind");
export function modelInputs(wind, mag, now) {
  const series = buildL1Series(wind, mag).filter(s => s.t <= now && now - s.t <= 3 * 3600_000 &&
    (!s.magneticFieldGsm || magnitude(s.magneticFieldGsm) <= PLAUSIBLE.fieldMaxNt));
  const last = series.at(-1);
  if (!last || now - last.t > lifetime) return null;
  const l1 = meanDrivers(series, last.t, gseToGsm, 1);
  const arriving = arrivingNow(series, now, gseToGsm);
  if (!arriving) return null;
  return { l1: { ...l1, etaEarth: new Date(last.t + travelSeconds(last) * 1000).toISOString() }, arriving };
}

// Send remaining lifetimes so browser clock skew cannot extend a source's policy.
export function readingsExpireAt(sources) {
  return Math.min(...Object.values(sources ?? {}).filter(s => s.state === "live")
    .map(s => Date.parse(s.observedAt) + s.maxAgeMin * 60_000));
}

// KV refreshes independently of the summary feed. Expiry applies even after cache hits.
export function publicField(record, weather, now) {
  const input = record?.data?.field;
  if (!input || record.error || weather?.error || !weather?.sources ||
      ["wind", "bz", "scales"].some(k => weather.sources[k]?.state !== "live")) return null;
  const times = [Date.parse(input.l1?.observedAt), Date.parse(input.arriving?.arrivedAt)];
  if (!times.every(t => t <= now && now - t < lifetime)) return null;
  const { by, bz, dynamicPressure: pdyn, speed, density } = input.arriving;
  if (![by, bz, pdyn, speed, density].every(Number.isFinite) || pdyn <= 0 || speed <= 0 || density <= 0) return null;
  const kp = weather.sources.kp.state === "live" ? weather.data.kp.value : null;
  const expiresAt = Math.min(Math.min(...times) + lifetime, readingsExpireAt(weather.sources));
  if (!(expiresAt > now)) return null;
  return { ...input, drivers: { by, bz, pdyn, kp }, expiresAt, validForMs: expiresAt - now };
}
