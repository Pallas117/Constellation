import { createRequire } from "module";
const require = createRequire(import.meta.url);

import type { CanonicalSpaceWeatherPoint, QualityFlags, UncertaintyEnvelope } from "../types.js";
import { bootSwitches } from "../lib/boot-switches.js";
import {
  clamp,
  cross,
  dot,
  gseToGsm,
  magnitude,
  vec,
  type Vector3,
} from "./coordinates.js";

/** The optional C++ kernel (build/Release/mhd_native.node); each export falls back to TS. */
interface NativeMhd {
  dynamicPressureNpa?: (densityCm3: number, speedKmS: number) => number;
  newellCoupling?: (speedKmS: number, btNt: number, byNt: number, bzNt: number) => number;
}

// Parked (GAU-228): no install builds the kernel any more (package.json "gypfile": false) and the
// TypeScript formulas give the same numbers (GAU-133 test). Opt in: npm run build:native, then
// GAUSS_NATIVE_MHD=1. Off, a build/ left from an older install is never loaded, so it can't go stale.
let nativeMhd: NativeMhd | null = null;
if (bootSwitches().nativeMhd) {
  try {
    nativeMhd = require("../../build/Release/mhd_native.node");
    console.log("[backend] Native C++ MHD kernel legacy bridge initialized");
  } catch {
    console.warn("[backend] GAUSS_NATIVE_MHD=1 but the native MHD kernel is not built (npm run build:native); using TypeScript");
  }
}

const MU0 = 4e-7 * Math.PI;
const RE_METERS = 6_371_000;
const L0_METERS = 7 * RE_METERS;
const L1_DISTANCE_KM = 1_500_000;

export interface MhdInput {
  /** When the point is issued (the ingest tick). */
  timestamp: string;
  /** When the L1 values were measured; frames are rotated at this time. */
  observedAt?: string;
  source: CanonicalSpaceWeatherPoint["source"];
  density: number;
  velocityGse: Vector3;
  magneticFieldGse: Vector3;
  /** Published GSM components, used as-is when present. */
  velocityGsm?: Vector3 | null;
  magneticFieldGsm?: Vector3 | null;
  /** Planetary Kp (0–9); null or absent when no source has a reading. Never defaulted (GAU-230). */
  kp?: number | null;
  dst?: number;
  /**
   * Measured Dst trend, nT/h, from two Kyoto hourly values at least 1 h apart (GAU-293); null when
   * there is no measured pair. When absent (undefined) the slope comes from previousDst, and only
   * for a measured Dst over at least an hour: a 5 s tick across an hourly step is not a trend.
   */
  dstSlopeNtPerHr?: number | null;
  /**
   * Mean southward driving over the last 30 min of L1 IMF (GAU-293). The storm tier is judged on
   * it when it covers at least 80% of its minutes; otherwise (or absent) on this one sample.
   */
  imfWindow?: ImfDriving | null;
  /**
   * The solar wind reaching Earth now (L1 values one travel time ago). Dst responds
   * to this, not to what is at L1 now; without it the L1 values are used.
   */
  atEarth?: { speed: number; bzGsm: number; pdyn: number } | null;
}

export interface MhdState {
  rho: number;
  velocity: Vector3;
  magneticField: Vector3;
}

export function dynamicPressureNpa(densityCm3: number, speedKmS: number): number {
  if (nativeMhd?.dynamicPressureNpa) {
    return nativeMhd.dynamicPressureNpa(densityCm3, speedKmS);
  }
  return 1.6726e-6 * densityCm3 * speedKmS * speedKmS;
}

function toTeslasFromNt(nt: number): number {
  return nt * 1e-9;
}

export function newellCoupling(speedKmS: number, btNt: number, byNt: number, bzNt: number): number {
  if (nativeMhd?.newellCoupling) {
    return nativeMhd.newellCoupling(speedKmS, btNt, byNt, bzNt);
  }
  const thetaClock = Math.atan2(byNt, bzNt);
  // Newell et al. (2007) use |sin(θc/2)|: atan2 gives θc in (−π, π], so By < 0 would flip the sign.
  const sinTerm = Math.abs(Math.sin(thetaClock / 2));
  const speedTerm = Math.pow(Math.max(speedKmS, 0), 4 / 3);
  const btTerm = Math.pow(Math.max(btNt, 0), 2 / 3);
  return speedTerm * btTerm * Math.pow(Math.max(sinTerm, 0), 8 / 3);
}

function akasofuEpsilon(speedKmS: number, btNt: number, byNt: number, bzNt: number): number {
  const thetaClock = Math.atan2(byNt, bzNt);
  const sinTerm = Math.pow(Math.sin(thetaClock / 2), 4);
  const speedMs = speedKmS * 1000;
  const btTesla = toTeslasFromNt(btNt);
  return (speedMs * btTesla * btTesla * sinTerm * L0_METERS * L0_METERS) / MU0;
}

/** Ballistic L1 -> Earth travel time from the sunward flow component. */
/** Ballistic L1-to-Earth delay (1.5e6 km at the bulk speed, clamped to 250–2000 km/s). */
export function propagationDelaySeconds(vxKmS: number): number {
  return L1_DISTANCE_KM / clamp(Math.abs(vxKmS), 250, 2000);
}

const DST_REINIT_GAP_HOURS = 3;

export const DST_MODEL_METHOD = "model: O'Brien & McPherron (2000) ring-current";
export const DST_DERIVED_FROM = ["solarWind.speed", "magneticField.z", "solarWind.dynamicPressure"];

/**
 * Dst model estimate from O'Brien & McPherron (2000): the pressure-corrected ring
 * current Dst-star relaxes toward Q * tau, d(Dst-star)/dt = Q - Dst-star / tau, integrated exactly over
 * the step. Without a recent previous value it starts at equilibrium, which errs toward
 * reporting a storm rather than missing one. This is a model output, not a measurement.
 */
export function estimateDst(
  speedKmS: number,
  bzGsmNt: number,
  pdynNpa: number,
  previousDst: number | null,
  dtHours: number | null,
): number {
  const vbs = Math.max(0, speedKmS) * Math.max(0, -bzGsmNt) * 1e-3; // mV/m
  const q = vbs > 0.49 ? -4.4 * (vbs - 0.49) : 0; // nT/h
  const tau = 2.4 * Math.exp(9.74 / (4.69 + vbs)); // h
  const pressureTerm = 7.26 * Math.sqrt(Math.max(0, pdynNpa)) - 11;
  const equilibrium = q * tau;

  let dstStar = equilibrium;
  if (previousDst != null && dtHours != null && dtHours >= 0 && dtHours <= DST_REINIT_GAP_HOURS) {
    const prevStar = previousDst - pressureTerm;
    dstStar = equilibrium + (prevStar - equilibrium) * Math.exp(-dtHours / tau);
  }
  return clamp(dstStar + pressureTerm, -1500, 100);
}

function inducedElectricFieldMvM(velocityKmS: Vector3, magneticNt: Vector3): Vector3 {
  const vMs = vec(velocityKmS.x * 1000, velocityKmS.y * 1000, velocityKmS.z * 1000);
  const bTesla = vec(
    toTeslasFromNt(magneticNt.x),
    toTeslasFromNt(magneticNt.y),
    toTeslasFromNt(magneticNt.z),
  );
  const eVm = cross(vMs, bTesla);
  const minus = vec(-eVm.x, -eVm.y, -eVm.z);
  // Convert V/m to mV/m.
  return vec(minus.x * 1000, minus.y * 1000, minus.z * 1000);
}

/** Shue et al. (1998) subsolar magnetopause distance in Re, clamped to 4–25 Re. */
export function shueStandoffDistanceRe(dynamicPressure: number, bzNt: number): number {
  const r0 =
    (10.22 + 1.29 * Math.tanh(0.184 * (bzNt + 8.14))) * Math.pow(Math.max(dynamicPressure, 0.05), -1 / 6.6);
  return clamp(r0, 4, 25);
}

/** Storm tiers, lowest first. "unknown": no current L1 measurement to judge (REQ-DI-001). */
export type StormTier = "unknown" | "quiet" | "watch" | "warning" | "severe";
const TIER_RANK: Record<StormTier, number> = { unknown: -1, quiet: 0, watch: 1, warning: 2, severe: 3 };

/** Window means the storm tier is judged on; see rtsw-series.ts imfWindow. GSM, nT and mV/m. */
export interface ImfDriving {
  windowMinutes: number;
  /** Minutes with IMF data / window minutes, 0-1. */
  coverage: number;
  meanBzGsm: number;
  /** Ey = V * Bs, mV/m. */
  meanEyMvM: number;
}

/**
 * Storm-tier thresholds (GAU-293). A heuristic, not a NOAA product: southward IMF drives dayside
 * reconnection (Dungey 1961), and storms follow sustained driving, Bz <= -10 nT or V*Bs >= 5 mV/m
 * for hours (Gonzalez & Tsurutani 1987, Gonzalez et al. 1994); the watch level is half that.
 * Judged on a 30-min mean, so a single southward minute of quiet, Alfvenic wind is not an alert.
 */
export const STORM_TIER_THRESHOLDS = {
  watch: { bzNt: -5, eyMvM: 2 },
  warning: { bzNt: -10, eyMvM: 5 },
  /** Geomagnetic response that makes warning-level driving severe. */
  responseKp: 5,
  responseDstNtPerHr: -20,
  minCoverage: 0.8,
} as const;

/**
 * Storm tier from the IMF driving (30-min mean GSM Bz and Ey = V*Bs, or the one sample when the
 * window is missing or under 80% covered) and the geomagnetic response: Kp >= 5 or a measured Dst
 * falling at 20 nT/h or more. With Kp unknown (null) only the Dst trend counts, so a missing Kp can
 * neither raise nor hold the tier (GAU-230).
 */
export function stormTier(
  sample: { bzNt: number; eyMvM: number },
  window: ImfDriving | null | undefined,
  kp: number | null,
  dstSlopeNtPerHr: number,
): { stormTier: Exclude<StormTier, "unknown">; reason: string } {
  const t = STORM_TIER_THRESHOLDS;
  const windowed = window != null && window.coverage >= t.minCoverage;
  const bz = windowed ? window.meanBzGsm : sample.bzNt;
  const ey = windowed ? window.meanEyMvM : sample.eyMvM;
  const basis = windowed
    ? `${window.windowMinutes}-min mean Bz ${bz.toFixed(1)} nT, Ey ${ey.toFixed(1)} mV/m`
    : `single sample Bz ${bz.toFixed(1)} nT, Ey ${ey.toFixed(1)} mV/m (L1 window under ${t.minCoverage * 100}% covered)`;
  const response = (kp !== null && kp >= t.responseKp) || dstSlopeNtPerHr <= t.responseDstNtPerHr;
  const warningDrive = bz <= t.warning.bzNt || ey >= t.warning.eyMvM;
  if (warningDrive && response) {
    return { stormTier: "severe", reason: `Strong sustained southward IMF with geomagnetic response (${basis})` };
  }
  if (warningDrive) return { stormTier: "warning", reason: `Strong sustained southward IMF (${basis})` };
  if (bz <= t.watch.bzNt || ey >= t.watch.eyMvM) {
    return { stormTier: "watch", reason: `Sustained southward IMF (${basis})` };
  }
  return { stormTier: "quiet", reason: `No sustained southward driving (${basis})` };
}

/** How long a tier is held after its condition was last met before it may drop (GAU-293). */
export const STORM_TIER_HOLD_MS = 15 * 60_000;

/** The tier being held and the measurement time its condition was last met. */
export interface TierHold {
  tier: Exclude<StormTier, "unknown">;
  lastMetMs: number;
}

/**
 * Hysteresis: a tier rises at once but falls only after its condition has not been met for
 * STORM_TIER_HOLD_MS of measurement time. "unknown" passes through and clears the hold: with no
 * current measurement there is nothing to hold.
 */
export function holdStormTier(
  hold: TierHold | null,
  computed: StormTier,
  measuredMs: number,
  holdMs = STORM_TIER_HOLD_MS,
): { tier: StormTier; hold: TierHold | null; held: boolean } {
  if (computed === "unknown" || !Number.isFinite(measuredMs)) return { tier: computed, hold: null, held: false };
  if (!hold || TIER_RANK[computed] >= TIER_RANK[hold.tier]) {
    return { tier: computed, hold: { tier: computed, lastMetMs: measuredMs }, held: false };
  }
  if (measuredMs - hold.lastMetMs < holdMs) return { tier: hold.tier, hold, held: true };
  return { tier: computed, hold: { tier: computed, lastMetMs: measuredMs }, held: false };
}

/** Shortest interval over which a Dst change counts as a trend: Kyoto Dst is hourly. */
export const DST_SLOPE_MIN_HOURS = 1;

/**
 * Dst trend in nT/h for the storm tier, from measured values only (GAU-293). The caller's Kyoto
 * pair wins; otherwise the change since previousDst, if both describe at least an hour. A modelled
 * Dst, or an hourly value stepping between two 5 s ticks (1 -> -6 nT read as -5000 nT/h), is no trend.
 */
function measuredDstSlope(
  input: MhdInput,
  dst: number,
  dstMeasured: boolean,
  previousDst: number | null,
  dtHours: number | null,
): number {
  if (input.dstSlopeNtPerHr !== undefined) {
    return typeof input.dstSlopeNtPerHr === "number" && Number.isFinite(input.dstSlopeNtPerHr) ? input.dstSlopeNtPerHr : 0;
  }
  if (!dstMeasured || previousDst == null || dtHours == null || dtHours < DST_SLOPE_MIN_HOURS) return 0;
  return (dst - previousDst) / dtHours;
}

/**
 * The measured L1 state in GSM. No blending with the previous tick: the old 35%-per-tick
 * blend reported values between two measurements that were never measured, and lagged
 * a Bz turning by about a minute. Averaging for the models happens over explicit windows.
 */
function measuredState(input: MhdInput): MhdState {
  const at = input.observedAt ?? input.timestamp;
  return {
    rho: Math.max(0.01, input.density),
    velocity: input.velocityGsm ?? gseToGsm(input.velocityGse, at),
    magneticField: input.magneticFieldGsm ?? gseToGsm(input.magneticFieldGse, at),
  };
}

function uncertainty(value: number, rel: number, floor = 0): UncertaintyEnvelope {
  const span = Math.max(Math.abs(value) * rel, floor);
  return {
    lower: value - span,
    upper: value + span,
    sigma: span / 2,
  };
}

function quality(flags: Partial<QualityFlags> = {}): QualityFlags {
  return {
    outlier: flags.outlier ?? false,
    stale: flags.stale ?? false,
    interpolated: flags.interpolated ?? false,
    extrapolated: flags.extrapolated ?? false,
    lowConfidence: flags.lowConfidence ?? false,
    tier: flags.tier ?? 0,
  };
}

export function computeCanonicalPoint(
  input: MhdInput,
  /** Recent Newell values. Unused since GAU-293 (the tier uses absolute thresholds); kept for callers. */
  _couplingWindow: number[],
  previousDst: number | null,
  previousTimestamp: string | null = null,
): { point: CanonicalSpaceWeatherPoint; state: MhdState } {
  const state = measuredState(input);
  const speed = magnitude(state.velocity);
  const bt = magnitude(state.magneticField);
  const pdyn = dynamicPressureNpa(state.rho, speed);
  const electric = inducedElectricFieldMvM(state.velocity, state.magneticField);

  const newell = newellCoupling(speed, bt, state.magneticField.y, state.magneticField.z);
  const epsilon = akasofuEpsilon(speed, bt, state.magneticField.y, state.magneticField.z);
  // Unknown stays unknown: no reading from any source is null, never a quiet-time 2 (GAU-63/GAU-230).
  const kp = typeof input.kp === "number" && Number.isFinite(input.kp) ? clamp(input.kp, 0, 9) : null;
  const dtMs = previousTimestamp ? Date.parse(input.timestamp) - Date.parse(previousTimestamp) : Number.NaN;
  const dtHours = Number.isFinite(dtMs) ? dtMs / 3_600_000 : null;
  const earth = input.atEarth ?? { speed, bzGsm: state.magneticField.z, pdyn };
  const dst = input.dst ?? estimateDst(earth.speed, earth.bzGsm, earth.pdyn, previousDst, dtHours);
  const dstMeasured = input.dst != null;
  const dstSlope = measuredDstSlope(input, dst, dstMeasured, previousDst, dtHours);

  // Ey = V * Bs in mV/m (10^-3 km/s nT) for this one sample; the tier prefers the 30-min window.
  const sampleEy = speed * Math.max(-state.magneticField.z, 0) * 1e-3;
  const alert = stormTier({ bzNt: state.magneticField.z, eyMvM: sampleEy }, input.imfWindow, kp, dstSlope);

  // Arrival is counted from when the solar wind was measured, not from when we issued the point.
  const delaySec = propagationDelaySeconds(state.velocity.x || speed);
  const eta = new Date(Date.parse(input.observedAt ?? input.timestamp) + delaySec * 1000).toISOString();

  const point: CanonicalSpaceWeatherPoint = {
    timestamp: input.timestamp,
    observedAt: input.observedAt ?? null,
    source: input.source,
    rho: state.rho,
    velocity: {
      x: state.velocity.x,
      y: state.velocity.y,
      z: state.velocity.z,
      magnitude: speed,
    },
    magneticField: {
      x: state.magneticField.x,
      y: state.magneticField.y,
      z: state.magneticField.z,
      bt,
    },
    electricField: {
      x: electric.x,
      y: electric.y,
      z: electric.z,
      ey: electric.y,
    },
    solarWind: {
      speed,
      density: state.rho,
      dynamicPressure: pdyn,
    },
    indices: {
      kp,
      dst,
      // A modelled Dst must never pass for a measurement (GAU-63 provenance invariant).
      dstMethod: dstMeasured ? "measured" : DST_MODEL_METHOD,
      dstDerivedFrom: dstMeasured ? [] : DST_DERIVED_FROM,
    },
    coupling: {
      newell,
      epsilon,
    },
    propagation: {
      l1DelaySeconds: delaySec,
      etaEarthArrival: eta,
    },
    alerts: {
      stormTier: alert.stormTier,
      reason: alert.reason,
    },
    quality: quality(),
    uncertainty: {
      speed: uncertainty(speed, 0.08, 8),
      density: uncertainty(state.rho, 0.12, 0.3),
      bz: uncertainty(state.magneticField.z, 0.2, 0.5),
    },
  };

  // Include Shue standoff as hidden diagnostics in reason text for lightweight compatibility.
  const r0 = shueStandoffDistanceRe(pdyn, state.magneticField.z);
  point.alerts.reason = `${point.alerts.reason}; r0=${r0.toFixed(2)} Re`;

  return { point, state };
}

export function mhdResidualNorm(previous: MhdState | null, current: MhdState): number {
  if (!previous) {
    return 0;
  }
  const drho = current.rho - previous.rho;
  const dv = current.velocity;
  const db = current.magneticField;
  return Math.sqrt(drho * drho + dot(dv, dv) + dot(db, db));
}
