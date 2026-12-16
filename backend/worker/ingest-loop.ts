import { fetchEsaReadout, getEsaStatus, type ESAReadout } from "../adapters/esa-hapi.js";
import {
  freshReading,
  freshXray,
  fetchGoesParticles,
  getGoesStatus,
  PARTICLE_MAX_AGE_MS,
  type GoesParticleReadout,
} from "../adapters/goes-particles.js";
import { fetchGlotec, freshIonosphere, getGlotecStatus } from "../adapters/glotec.js";
import { fetchSwpcProducts, type SwpcProducts } from "../adapters/swpc-products.js";
import { checkFieldMagnitude, checkPlasmaTracking, compareScales, expireCheck, fieldSampleProblem } from "../lib/sense-checks.js";
import { currentKpReading, geomagneticStorm, radiationStorm, radioBlackout } from "../physics/noaa-scales.js";
import { getJaxaStatus, probeJaxaCatalog } from "../adapters/jaxa-erg.js";
import { fetchKyotoDst, freshDst, getKyotoDstStatus, measuredDstTrend, type DstReading } from "../adapters/kyoto-dst.js";
import { fetchMmsCdawebSamples, getMmsCdawebStatus } from "../adapters/mms-cdaweb.js";
import { fetchMmsBurstWindows, getMmsLaspStatus } from "../adapters/mms-lasp.js";
import { fetchNoaaReadout, getNoaaStatus, type KpReading, type NOAAReadout } from "../adapters/noaa-swpc.js";
import { crossCheckKp, fetchGfzKp, getGfzKpStatus, selectKp, type GfzKpReadout } from "../adapters/gfz-kp.js";
import { arrivingNow, imfWindow, type L1Sample, type MagSample } from "../adapters/rtsw-series.js";
import { gseToGsm, magnitude } from "../physics/coordinates.js";
import { auroraGridKey, buildAuroraGrid } from "../physics/healpix.js";
import { computeCanonicalPoint, holdStormTier, type MhdInput, type TierHold } from "../physics/mhd-nowcast.js";
import {
  computeMMSReconnectionVector,
  withinSkewWindow,
  type MMSSpacecraftSample,
} from "../physics/reconnection.js";
import {
  getCanonicalFeed,
  pushCanonical,
  pushMms,
  setAuroraMap,
  setSourceStatus,
} from "../state.js";
import { linkGuardian } from "../lib/connectivity.js";
import { PipelineTimer, STAGE_BUDGET_MS } from "../lib/pipeline-timing.js";
import { ForecastSkillTracker } from "../lib/tpm.js";
import { FUTURE_SKEW_MS } from "../lib/freshness.js";
import { bedrock } from "../lib/local-db.js";
import { freshnessMs } from "../../shared/policy/freshness.js";
import { inferAnomalyForecast } from "../ml-client/client.js";
import type {
  CanonicalSpaceWeatherPoint,
  DerivedField,
  IonosphereTecReading,
  IngestionTickResult,
  MMSReconVectorPoint,
  SenseCheck,
  SourceStatus,
  ResilienceTier,
  AnomalyForecastResponse,
  PipelineLatencySnapshot,
} from "../types.js";

export const TICK_MS = 5000;
export const BACKOFF_BASE_MS = 10_000;
export const BACKOFF_MAX_MS = 10 * 60 * 1000;
/**
 * Per-source cap on the retry wait (GAU-293). L1 solar wind drives the storm tier and goes stale in
 * 15 min, so after a hotspot outage NOAA is retried within 60 s, never left for 10 min.
 * That is less load on NOAA than a healthy 20 s poll (REQ-SEC-002 courtesy holds).
 */
export const BACKOFF_CAP_MS: Readonly<Record<string, number>> = { noaa: 60_000 };
/** Wait before the next attempt after `runs` consecutive failures: 10 s, 20 s, 40 s ... capped at 10 min (or the stage cap). */
export function backoffMs(runs: number, capMs = BACKOFF_MAX_MS): number {
  return Math.min(capMs, BACKOFF_BASE_MS * 2 ** Math.max(0, runs - 1));
}
// RTSW and the Kp estimate publish every minute; a 20 s poll keeps our hop under ~25 s (GAU-293). The polls
// are conditional GETs (adapters/swpc-fetch.ts), so the extra ones are 304s with no body.
export const NOAA_MS = 20_000;
const ESA_MS = 10000;
const JAXA_MS = 60000;
const MMS_MS = 10 * 60 * 1000; // archival L2 product; polling faster gains nothing
const LASP_MS = 60000;
// X-rays publish every minute, particles every 5 min; conditional GETs make the 20 s poll mostly 304s (GAU-293).
export const GOES_MS = 20_000;
const GLOTEC_MS = 5 * 60 * 1000; // GloTEC steps every 10 min; the index tail is tiny, the 2.4 MB file is fetched only for a new step
const KYOTO_DST_MS = 10 * 60 * 1000; // hourly product
const GFZ_KP_MS = 15 * 60 * 1000; // GFZ Kp is 3-hourly; 15 min catches a new nowcast value soon after it appears
const SWPC_PRODUCTS_MS = 2 * 60 * 1000; // NOAA scales and alerts: a cross-check, updated every few minutes

// Freshness is judged by the age of the measurement itself, not by whether a fetch ran
// this tick. Beyond NOAA_MAX_AGE_MS a readout is discarded rather than carried forward.
export const NOAA_FRESH_MS = 10 * 60 * 1000;
/** kpAsOf is shown only while the running estimate it names is updating (GAU-293). */
const KP_ASOF_MAX_AGE_MS = freshnessMs("kp_estimated_1m");
export const NOAA_MAX_AGE_MS = freshnessMs("l1_solar_wind"); // GAU-15: carried values expire with the L1 bound

/** 0 live, 1 buffered (measured but ageing), 3 stale (no measurement within the cap). */
export function freshnessTier(dataTimestamp: string | null, nowMs: number): ResilienceTier {
  if (!dataTimestamp) return 3;
  const t = Date.parse(dataTimestamp);
  if (!Number.isFinite(t)) return 3;
  const age = nowMs - t;
  if (age < -FUTURE_SKEW_MS) return 3; // dated in the future: age unknown, never fresh (GAU-335)
  if (age <= NOAA_FRESH_MS) return 0;
  if (age <= NOAA_MAX_AGE_MS) return 1;
  return 3;
}

/** History the Kp forecaster needs (ml/kp_model.py WINDOW_HOURS), sent at one point per minute. */
export const FORECAST_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * The last FORECAST_WINDOW_MS of measured (non-stale) canonical points, thinned to the first point
 * of each minute so a 5 s feed becomes about 360 points. GAU-115.
 */
export function forecastWindow(
  feed: CanonicalSpaceWeatherPoint[],
  nowMs: number,
): CanonicalSpaceWeatherPoint[] {
  const out: CanonicalSpaceWeatherPoint[] = [];
  let lastMinute = -Infinity;
  for (const point of feed) {
    if (point.quality?.stale) continue;
    const t = Date.parse(point.timestamp);
    if (!Number.isFinite(t) || nowMs - t > FORECAST_WINDOW_MS || t > nowMs) continue;
    const minute = Math.floor(t / 60_000);
    if (minute === lastMinute) continue;
    lastMinute = minute;
    out.push(point);
  }
  return out;
}

/** The sources a worker can fetch. */
export const INGEST_SOURCES = ["noaa", "kyoto-dst", "gfz-kp", "goes", "glotec", "swpc-products", "esa", "jaxa", "mms", "lasp"] as const;
export type IngestSource = (typeof INGEST_SOURCES)[number];

/**
 * The live worker's sources (GAU-228): every source unless GAUSS_MMS=0 or GAUSS_LASP=0 (backend/lib/
 * boot-switches.ts) leaves MMS CDAWeb (10 min) or LASP (60 s) polling out. undefined = all, the default.
 */
export function liveIngestSources(switches: { mms: boolean; lasp: boolean }): IngestSource[] | undefined {
  if (switches.mms && switches.lasp) return undefined;
  return INGEST_SOURCES.filter((s) => (s !== "mms" || switches.mms) && (s !== "lasp" || switches.lasp));
}

/**
 * How a worker runs. The defaults are the live service. A historical replay (GAU-138) runs the
 * same tick with a stepped clock, its own sources, and nothing published or persisted.
 */
export interface IngestionOptions {
  /** Clock, ms since the epoch. Default Date.now. */
  now?: () => number;
  /** Sources to fetch; default all. */
  sources?: readonly IngestSource[];
  /** Run the Kp forecaster every 5 min (default true). */
  forecast?: boolean;
  /** Build the aurora grid every tick (default true). */
  auroraGrid?: boolean;
  /** Push each point to the shared feed and persist it to bedrock (default true). A replay must not. */
  publish?: boolean;
  /** Skip fetches while the link guardian reports AIRGAP (default true). A replay reads an archive. */
  respectLink?: boolean;
}

export class IngestionWorker {
  private timer: NodeJS.Timeout | null = null;
  /** The pending start-up retry, so stop() can cancel it (GAU-208). */
  private retryTimer: NodeJS.Timeout | null = null;
  private running = false;
  private previousDst: number | null = null;
  private couplingWindow: number[] = [];
  private auroraGridCache: { key: string; result: ReturnType<typeof buildAuroraGrid> } | null = null;
  private lastFetch = new Map<string, number>();
  /** Consecutive failures per source, and when its next attempt is allowed (GAU-232 follow-up). */
  private failures = new Map<string, number>();
  private backoffUntil = new Map<string, number>();

  private noaa: NOAAReadout | null = null;
  /**
   * L1 history, kept when the latest readout expires: solar wind already measured
   * keeps arriving at Earth for one travel time (~45 min) after an L1 outage.
   */
  private l1Series: L1Sample[] = [];
  /** The active spacecraft's IMF minutes, ahead of the paired series (GAU-293). */
  private magSeries: MagSample[] = [];
  /** Storm-tier hysteresis state (GAU-293). */
  private tierHold: TierHold | null = null;
  /**
   * NOAA Kp, kept apart from the L1 readout: Kp comes from ground magnetometers, so an L1 data gap
   * must not make the geomagnetic level unknown. Its own 6 h age limit still applies (noaa-scales).
   * Found by the Jan 2026 replay: 30 min of L1 fills turned G0 into "G?" (GAU-138).
   */
  private kpReading: KpReading | null = null;
  private esa: ESAReadout | null = null;
  private goes: GoesParticleReadout | null = null;
  /** GFZ Potsdam Kp: fallback when no NOAA Kp is current, and cross-check (GAU-301). */
  private gfzKp: GfzKpReadout | null = null;
  private glotec: IonosphereTecReading | null = null;
  private swpcProducts: SwpcProducts | null = null;
  private kyotoDst: DstReading | null = null;
  private latestCanonical: CanonicalSpaceWeatherPoint | null = null;
  private latestMms: MMSReconVectorPoint | null = null;
  private latestForecast: AnomalyForecastResponse | null = null;
  /** Timestamp of the newest NOAA measurement seen, kept after expiry so its age stays visible. */
  private lastMeasurementAt: string | null = null;
  private ticking = false;
  private loggedCloudDisabled = false;
  private loggedAirgap = false; // once per AIRGAP spell, not every tick (57k lines in backend.log, 4 Nov 2026)
  /** Live skill of served forecasts vs persistence (TPM forecast_skill, FMEA FM-09). GAU-122. */
  readonly forecastSkill = new ForecastSkillTracker();
  readonly timing = new PipelineTimer();

  private readonly now: () => number;

  constructor(
    private onTick?: (result: IngestionTickResult) => void,
    private readonly options: IngestionOptions = {},
  ) {
    // Read Date.now on every call, so anything that substitutes it (tests, fake timers) is honoured.
    this.now = options.now ?? (() => Date.now());
  }

  private wants(source: IngestSource): boolean {
    return !this.options.sources || this.options.sources.includes(source);
  }

  private async tickWithRetry(attempt = 0): Promise<void> {
    // A retry chain from before a restart must not tick alongside the new one (GAU-208).
    if (!this.running) return;
    try {
      await this.tick();
    } catch (error) {
      const maxAttempts = 5;
      const baseDelay = 2000;
      const delay = baseDelay * Math.pow(2, attempt);

      if (attempt < maxAttempts && this.running) {
        console.error(
          `[IngestionWorker] Initial tick failed (attempt ${attempt + 1}/${maxAttempts}), retrying in ${delay}ms`,
          error,
        );
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.tickWithRetry(attempt + 1);
        }, delay);
      } else if (this.running) {
        console.error(
          `[IngestionWorker] Initial tick failed after ${maxAttempts} attempts, pipeline offline`,
          error,
        );
      }
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tickWithRetry();
    this.timer = setInterval(() => {
      // Never stack ticks: an overlapping tick would publish out of order and hide a slow stage.
      if (this.ticking) {
        this.timing.tickSkipped();
        return;
      }
      this.tick().catch((error) => {
        console.error("[IngestionWorker] Tick failed", error);
      });
    }, TICK_MS);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  getLatestCanonical(): CanonicalSpaceWeatherPoint | null {
    return this.latestCanonical;
  }

  /** The forecast computed by the loop (every 5 min), or null before the first one. */
  getLatestForecast(): AnomalyForecastResponse | null {
    return this.latestForecast;
  }

  getLatestMms(): MMSReconVectorPoint | null {
    return this.latestMms;
  }

  getPipelineLatency(): PipelineLatencySnapshot {
    return this.timing.snapshot(TICK_MS, this.lastMeasurementAt, NOAA_FRESH_MS, NOAA_MAX_AGE_MS);
  }

  /**
   * Fetch one source within its latency budget; a failure or timeout keeps the previous value.
   * A source that keeps failing (a hotspot with no route, an upstream outage) backs off: the
   * wait doubles from 10 s to 10 min, and the log gets one line per failure run, not a stack
   * trace every cadence (the live backend wrote ~2k ESA timeouts with traces in a few hours).
   */
  private async timedFetch<T>(stage: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      const value = await this.timing.time(stage, fn, STAGE_BUDGET_MS[stage]);
      const runs = this.failures.get(stage) ?? 0;
      if (runs > 0) {
        this.failures.delete(stage);
        this.backoffUntil.delete(stage);
        console.warn(`[IngestionWorker] ${stage} fetch recovered after ${runs} failure(s).`);
      }
      return value;
    } catch (error) {
      const runs = (this.failures.get(stage) ?? 0) + 1;
      this.failures.set(stage, runs);
      const waitMs = backoffMs(runs, BACKOFF_CAP_MS[stage] ?? BACKOFF_MAX_MS);
      this.backoffUntil.set(stage, this.now() + waitMs);
      if (runs === 1 || runs % 10 === 0) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(
          `[IngestionWorker] ${stage} fetch failed (${runs} in a row; next try in ${Math.round(waitMs / 1000)} s); keeping previous value: ${reason}`,
        );
      }
      return null;
    }
  }

  /** Consecutive failures per source (tests and /health). */
  getFailureRuns(): Record<string, number> {
    return Object.fromEntries(this.failures);
  }

  private shouldFetch(key: string, cadenceMs: number): boolean {
    const now = this.now();
    if (now < (this.backoffUntil.get(key) ?? 0)) return false;
    const last = this.lastFetch.get(key) ?? 0;
    if (now - last >= cadenceMs) {
      this.lastFetch.set(key, now);
      return true;
    }
    return false;
  }

  private blendInputs(timestamp: string): MhdInput {
    // IMF comes from the L1 monitor only. Swarm (ESA) measures the geomagnetic main field
    // in LEO in a local NEC frame, which is not comparable to the solar-wind field.
    const noaa = this.noaa;
    if (noaa) {
      return {
        timestamp,
        observedAt: noaa.timestamp,
        source: "fusion",
        density: noaa.density,
        velocityGse: noaa.velocityGse,
        magneticFieldGse: noaa.magneticFieldGse,
        velocityGsm: noaa.velocityGsm ?? null,
        magneticFieldGsm: noaa.magneticFieldGsm ?? null,
        // Only a Kp within its freshness bound; an old one is unknown (GAU-232).
        kp: this.kpAt(Date.parse(timestamp), noaa.kpReading)?.value ?? null,
        // Measured Kyoto Dst while it is under 2 h old; otherwise the nowcast's labelled model
        // estimate (O'Brien & McPherron) takes over. GAU-116.
        dst: freshDst(this.kyotoDst, Date.parse(timestamp)),
        // Trend from two measured Kyoto hours only, never a 5 s step between ticks (GAU-293).
        dstSlopeNtPerHr: measuredDstTrend(this.kyotoDst, Date.parse(timestamp)),
      };
    }
    // No current readout: carry the last point's measured values (already GSM), flagged by
    // the caller, rather than inventing a zero field. With no point at all, the values are
    // placeholders on a point flagged stale.
    const prev = this.latestCanonical;
    const v = prev ? { x: prev.velocity.x, y: prev.velocity.y, z: prev.velocity.z } : { x: -400, y: 0, z: 0 };
    const b = prev ? { x: prev.magneticField.x, y: prev.magneticField.y, z: prev.magneticField.z } : { x: 0, y: 0, z: 0 };
    return {
      timestamp,
      observedAt: prev?.observedAt ?? undefined,
      source: "fusion",
      density: prev?.solarWind.density ?? 5,
      velocityGse: v,
      magneticFieldGse: b,
      velocityGsm: v,
      magneticFieldGsm: b,
      // No current Kp from any source is unknown (null), not a quiet-time 2 (GAU-230), and not
      // the last point's Kp of whatever age (GAU-232).
      kp: this.kpAt(Date.parse(timestamp), this.kpReading)?.value ?? null,
      dst: freshDst(this.kyotoDst, Date.parse(timestamp)),
      // Trend from two measured Kyoto hours only, never a 5 s step between ticks (GAU-293).
      dstSlopeNtPerHr: measuredDstTrend(this.kyotoDst, Date.parse(timestamp)),
    };
  }

  /**
   * Kp at `ms`: NOAA's while it is within its product's bound, else GFZ Potsdam's newest value
   * while current (GAU-301), else null (unknown). GFZ never replaces a current NOAA value.
   */
  private kpAt(ms: number, noaaReading: KpReading | null | undefined): KpReading | null {
    return selectKp(currentKpReading(noaaReading, ms), this.wants("gfz-kp") ? this.gfzKp : null, ms);
  }

  /**
   * Values on the point that were not measured as published, with how they were obtained (GAU-63).
   * A carried-forward point (no current readout) is described by its quality flags instead.
   */
  private derivedFields(): DerivedField[] {
    const noaa = this.noaa;
    if (!noaa) return [];
    const out: DerivedField[] = [];
    if (noaa.velocityAssumed) {
      out.push({ field: "velocity", method: "bulk flow assumed anti-sunward along X: no velocity vector was published", derivedFrom: ["proton_speed"] });
    }
    if (!noaa.magneticFieldGsm) {
      out.push({ field: "magneticField", method: "rotated GSE to GSM locally (Hapgood 1992)", derivedFrom: ["bx_gse", "by_gse", "bz_gse"] });
    }
    return out;
  }

  /**
   * Field consistency and plasma tracking over the L1 history, the GOES checks from the last
   * fetch (unknown once that fetch is older than the particle limit), and NOAA's scales against
   * this point's. An inconsistent newest field sample, or a speed that stopped following the
   * field (GAU-153), lowers the point's confidence; the rest only report.
   */
  private senseChecks(point: CanonicalSpaceWeatherPoint, nowMs: number): SenseCheck[] {
    const series = this.noaa ? this.l1Series : [];
    const endMs = this.noaa ? Date.parse(this.noaa.timestamp) : nowMs;
    const field = checkFieldMagnitude(series, this.noaa?.spacecraft, endMs);
    const newest = series.at(-1);
    if (newest && fieldSampleProblem(newest)) point.quality.lowConfidence = true;
    const plasma = checkPlasmaTracking(
      series.map((s) => ({ t: s.t, speed: s.speed, bt: s.bt ?? magnitude(s.magneticFieldGse) })),
      this.noaa?.spacecraft,
      endMs,
    );
    if (plasma.status === "flag") point.quality.lowConfidence = true;

    const goes: SenseCheck[] = (["goes-proton-spectrum", "goes-proton-channels", "goes-xray"] as const).map((id) => {
      const check = this.goes?.checks?.find((c) => c.id === id);
      return check
        ? expireCheck(check, nowMs, PARTICLE_MAX_AGE_MS, "GOES data")
        : { id, status: "unknown", reason: "GOES data not fetched", observedAt: null };
    });

    const scales = compareScales(
      this.swpcProducts?.scales ?? null,
      { R: point.alerts.radioBlackout, S: point.alerts.radiation, G: point.alerts.geomagnetic },
      nowMs,
    );
    if (!this.wants("gfz-kp")) return [field, plasma, ...goes, scales];
    // NOAA vs GFZ Kp on the same completed interval (GAU-301). A disagreement lowers confidence
    // only; it never sets Kp or a storm tier.
    const kp = crossCheckKp(this.noaa?.kpCompleted, this.gfzKp, nowMs);
    if (kp.status === "flag") point.quality.lowConfidence = true;
    return [field, plasma, ...goes, scales, kp];
  }

  /** Hand the point to the shared feed and persist it locally. Never called by a replay. */
  private async publish(
    point: CanonicalSpaceWeatherPoint,
    auroraMap: IngestionTickResult["auroraMap"],
    mmsVector: MMSReconVectorPoint | null,
    status: SourceStatus[],
    linkMode: string,
  ): Promise<boolean> {
    pushCanonical(point);
    if (auroraMap) setAuroraMap(auroraMap);
    if (mmsVector) pushMms(mmsVector);
    setSourceStatus(status);

    // LEVEL 3 REDUNDANCY: Dual-Mode Persistence (Bedrock + Cloud Sync)
    try {
      // Local Buffer is always the priority (Air-Gap ready)
      await this.timing.time("persist", async () => {
        // Typed by what it is: canonical, canonical-stale (no measurement) or canonical-rejected. GAU-244.
        await bedrock.appendCanonicalStrict(point);
        if (mmsVector) {
          await bedrock.appendTelemetryStrict({ type: "mms", data: mmsVector, timestamp: mmsVector.timestamp });
        }
      });

      // Cloud Sync only if link is CLOUD or SAT
      if (linkMode !== "AIRGAP" && !this.loggedCloudDisabled) {
        this.loggedCloudDisabled = true; // once, not every 5 s tick
        console.log("[IngestionWorker] Cloud persistence disabled; local bedrock buffering remains active.");
      }
      return true;
    } catch (error) {
      // The local write itself failed (disk full, permissions): the point is served from memory but
      // NOT persisted. The persist stage counts the error in /api/system/pipeline. GAU-121.
      console.error(`[IngestionWorker] Bedrock write failed; point not persisted (${bedrock.failedWrites} failed writes).`, error);
      return false;
    }
  }

  /**
   * The aurora grid is 49,152 points (~4 MB) built from four inputs that change about once a
   * minute; rebuilding it every tick was the backend's largest steady garbage source. Reuse the
   * last grid while its inputs are unchanged (same values in, same grid out).
   */
  private auroraGridFor(point: CanonicalSpaceWeatherPoint): ReturnType<typeof buildAuroraGrid> {
    const key = auroraGridKey(point);
    if (this.auroraGridCache?.key !== key) {
      this.auroraGridCache = { key, result: buildAuroraGrid(point, 64) };
    }
    return this.auroraGridCache.result;
  }

  private trimCouplingWindow(): void {
    const maxLen = 180;
    if (this.couplingWindow.length > maxLen) {
      this.couplingWindow.splice(0, this.couplingWindow.length - maxLen);
    }
  }

  private sourceStatus(): SourceStatus[] {
    const officialOnly = String(process.env.OFFICIAL_SOURCES_ONLY ?? "false").toLowerCase() === "true";
    if (officialOnly) {
      console.log('[IngestionWorker] OFFICIAL_SOURCES_ONLY=true — preferring official data adapters (NOAA/MMS)');
    }
    // MMS switched off (GAUSS_MMS=0 / GAUSS_LASP=0) is left out, never reported as a source that failed.
    const mms = [
      ...(this.wants("mms") ? [getMmsCdawebStatus()] : []),
      ...(this.wants("lasp") ? [getMmsLaspStatus()] : []),
    ];
    const gfz = this.wants("gfz-kp") ? [getGfzKpStatus()] : [];
    if (officialOnly) {
      return [getNoaaStatus(), getGoesStatus(), ...(this.wants("glotec") ? [getGlotecStatus()] : []), getKyotoDstStatus(), ...gfz, ...mms];
    }

    return [getNoaaStatus(), getGoesStatus(), ...(this.wants("glotec") ? [getGlotecStatus()] : []), getKyotoDstStatus(), ...gfz, getEsaStatus(), getJaxaStatus(), ...mms];
  }

  private async isAuroraRpcSignatureError(error: unknown): Promise<boolean> {
    if (!error || typeof error !== "object") {
      return false;
    }
    const code = (error as { code?: string }).code;
    const message = (error as { message?: string }).message ?? "";
    const details = (error as { details?: string }).details ?? "";
    return (
      code === "PGRST202" ||
      /Could not find the function public\.build_aurora_healpix_map/i.test(message) ||
      /with parameters .* no matches were found/i.test(details)
    );
  }

  async tick(): Promise<IngestionTickResult> {
    this.ticking = true;
    this.timing.tickStarted();
    try {
      const result = await this.runTick();
      this.timing.tickFinished();
      result.pipeline = this.getPipelineLatency();
      if (this.onTick) {
        this.onTick(result);
      }
      return result;
    } finally {
      this.ticking = false;
    }
  }

  private async runTick(): Promise<IngestionTickResult> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const officialOnly = String(process.env.OFFICIAL_SOURCES_ONLY ?? "false").toLowerCase() === "true";

    const link = linkGuardian.getStatus();

    let mmsVector: MMSReconVectorPoint | null = null;

    // AIRGAP MODE: Skip all external API fetches.
    // Sources are fetched in parallel, each within its own budget, so the slowest source
    // bounds the tick instead of the sum of all of them.
    if (this.options.respectLink === false || link.mode !== "AIRGAP") {
      const fetches: Promise<unknown>[] = [];
      // Always attempt NOAA as a primary official source
      if (this.wants("noaa") && this.shouldFetch("noaa", NOAA_MS)) {
        fetches.push(
          this.timedFetch("noaa", () => fetchNoaaReadout(nowMs)).then((result) => {
            if (!result) return;
            this.noaa = result;
            if (result.series?.length) this.l1Series = result.series;
            // Replaced on every fetch: an earlier fetch's or spacecraft's minutes must not linger (GAU-293).
            this.magSeries = result.magSeries ?? [];
          }),
        );
      }
      if (this.wants("kyoto-dst") && this.shouldFetch("kyoto-dst", KYOTO_DST_MS)) {
        fetches.push(
          this.timedFetch("kyoto-dst", () => fetchKyotoDst(nowMs)).then((result) => {
            if (result) this.kyotoDst = result;
          }),
        );
      }
      if (this.wants("gfz-kp") && this.shouldFetch("gfz-kp", GFZ_KP_MS)) {
        fetches.push(
          this.timedFetch("gfz-kp", () => fetchGfzKp(nowMs)).then((result) => {
            if (result) this.gfzKp = result;
          }),
        );
      }
      if (this.wants("goes") && this.shouldFetch("goes", GOES_MS)) {
        fetches.push(
          this.timedFetch("goes", () => fetchGoesParticles(nowMs)).then((result) => {
            if (result) this.goes = result;
          }),
        );
      }
      if (this.wants("glotec") && this.shouldFetch("glotec", GLOTEC_MS)) {
        fetches.push(
          this.timedFetch("glotec", () => fetchGlotec(nowMs)).then((result) => {
            if (result) this.glotec = result;
          }),
        );
      }
      if (this.wants("swpc-products") && this.shouldFetch("swpc-products", SWPC_PRODUCTS_MS)) {
        fetches.push(
          this.timedFetch("swpc-products", () => fetchSwpcProducts(nowMs)).then((result) => {
            if (result) this.swpcProducts = result;
          }),
        );
      }
      // If not restricted to official-only, also fetch ESA/JAXA auxiliary sources
      if (!officialOnly) {
        if (this.wants("esa") && this.shouldFetch("esa", ESA_MS)) {
          fetches.push(
            this.timedFetch("esa", () => fetchEsaReadout(nowMs)).then((result) => {
              if (result) this.esa = result;
            }),
          );
        }
        if (this.wants("jaxa") && this.shouldFetch("jaxa", JAXA_MS)) {
          fetches.push(this.timedFetch("jaxa", probeJaxaCatalog));
        }
      }
      if (this.wants("mms") && this.shouldFetch("mms", MMS_MS)) {
        fetches.push(
          this.timedFetch("mms", () => fetchMmsCdawebSamples(nowMs)).then((samples) => {
            const mmsSamples: MMSSpacecraftSample[] = samples ?? [];
            if (mmsSamples.length >= 4 && withinSkewWindow(mmsSamples, 1.5)) {
              mmsVector = computeMMSReconnectionVector(mmsSamples);
            }
          }),
        );
      }
      if (this.wants("lasp") && this.shouldFetch("lasp", LASP_MS)) {
        fetches.push(this.timedFetch("lasp", fetchMmsBurstWindows));
      }
      await Promise.all(fetches);
    } else if (!this.loggedAirgap) {
      this.loggedAirgap = true;
      console.log("[IngestionWorker] AIRGAP mode active. Bypassing external API fetches.");
    }
    if (link.mode !== "AIRGAP") this.loggedAirgap = false;
    if (this.noaa?.timestamp) this.lastMeasurementAt = this.noaa.timestamp;

    if (this.options.forecast !== false && this.shouldFetch("ml-forecast", 300000)) {
      try {
        this.latestForecast = await this.timing.time(
          "ml-forecast",
          () => inferAnomalyForecast(forecastWindow(getCanonicalFeed(), Date.parse(nowIso))),
          STAGE_BUDGET_MS["ml-forecast"],
        );
        // Score every served forecast later against observed Kp; persistence = Kp measured now.
        const f = this.latestForecast;
        const kpNow = currentKpReading(this.noaa?.kpReading, Date.parse(nowIso))?.value;
        if (f?.available && typeof kpNow === "number" && freshnessTier(this.noaa?.timestamp ?? null, Date.parse(nowIso)) <= 1) {
          this.forecastSkill.record(Date.parse(nowIso), f.horizonHours, f.predictedKpMax, kpNow);
        }
      } catch (err) {
        console.warn("[IngestionWorker] ML Forecast failed, retaining previous predictions.");
      }
    }

    if (this.noaa?.kpReading) this.kpReading = this.noaa.kpReading;
    // Never invent variation: tiers describe the age of the real measurement.
    const tier = freshnessTier(this.noaa?.timestamp ?? null, Date.parse(nowIso));
    if (tier === 3) {
      // Past the cap the readout is unknown, not "last known"; inputs fall back to the
      // previous canonical state and the point is flagged stale.
      this.noaa = null;
    } else {
      // Resolve due forecasts only against a current measured Kp.
      const kpNow = currentKpReading(this.noaa?.kpReading, Date.parse(nowIso));
      if (kpNow) this.forecastSkill.resolve(Date.parse(nowIso), kpNow.value);
    }
    const mhdInput = this.blendInputs(nowIso);
    // The solar wind reaching Earth now, from the L1 history one travel time back.
    const arriving = arrivingNow(this.l1Series, Date.parse(nowIso), gseToGsm);
    mhdInput.atEarth = arriving ? { speed: arriving.speed, bzGsm: arriving.bz, pdyn: arriving.dynamicPressure } : null;
    // The storm tier is judged on 30 min of IMF, not one minute (GAU-293); only with a current readout.
    mhdInput.imfWindow = this.noaa ? imfWindow(this.magSeries, this.l1Series, Date.parse(nowIso), gseToGsm) : null;

    const { point } = await this.timing.time("nowcast", () =>
      computeCanonicalPoint(
        mhdInput,
        this.couplingWindow,
        this.previousDst,
        this.latestCanonical?.timestamp ?? null,
      ),
    );
    point.spacecraft = this.noaa?.spacecraft ?? this.latestCanonical?.spacecraft;
    point.arriving = arriving;
    // Storm tier (GAU-293): unknown without a current L1 measurement (REQ-DI-001), never judged on
    // carried-forward values; otherwise it rises at once and drops only after 15 min below its threshold.
    const tierMeasuredMs = Date.parse(this.noaa?.magObservedAt ?? this.noaa?.timestamp ?? "");
    const tierHeld = holdStormTier(this.tierHold, tier === 3 ? "unknown" : point.alerts.stormTier, tierMeasuredMs);
    this.tierHold = tierHeld.hold;
    point.alerts.stormTier = tierHeld.tier;
    if (tierHeld.tier === "unknown") point.alerts.reason = "No current L1 measurement: storm tier unknown";
    else if (tierHeld.held) point.alerts.reason = `Held at ${tierHeld.tier} until its condition has been clear for 15 min; now: ${point.alerts.reason}`;
    const kpShown = this.kpAt(Date.parse(nowIso), this.kpReading);
    if (kpShown) {
      point.indices.kpKind = kpShown.kind;
      point.indices.kpObservedAt = kpShown.observedAt;
      // A held reading (NOAA failing) keeps its asOf only while that minute is within the estimate's bound.
      const asOfMs = Date.parse(kpShown.asOf ?? "");
      point.indices.kpAsOf = Number.isFinite(asOfMs) && Date.parse(nowIso) - asOfMs <= KP_ASOF_MAX_AGE_MS ? kpShown.asOf : null;
      if (kpShown.source === "gfz-potsdam") {
        point.indices.kpSource = "gfz-potsdam";
        point.indices.kpGfzStatus = kpShown.gfzStatus ?? null;
      }
    }
    if (point.indices.dstMethod === "measured" && this.kyotoDst) point.indices.dstObservedAt = this.kyotoDst.timestamp;
    point.derived = this.derivedFields();

    const densityCheck = this.noaa?.densityCheck ?? null;
    point.densityCheck = densityCheck;
    // Only when the operational spacecraft is the odd one out (GAU-293): a third spacecraft that
    // disagrees with two that agree is reported in densityCheck but does not lower confidence.
    if (densityCheck && densityCheck.activeIsOutlier !== false) {
      // Two L1 spacecraft disagree: the true density is somewhere between them.
      const lower = Math.min(densityCheck.density, densityCheck.referenceDensity, point.solarWind.density);
      const upper = Math.max(densityCheck.density, densityCheck.referenceDensity, point.solarWind.density);
      point.uncertainty.density = { lower, upper, sigma: (upper - lower) / 2 };
      point.quality.lowConfidence = true;
    }

    if (tier > 0) {
      // Carried forward from an older measurement (tier 1) or from no measurement (tier 3).
      point.quality.stale = tier === 3;
      point.quality.extrapolated = true;
      point.quality.lowConfidence = true;
      point.quality.tier = tier;
    }

    // Measured particle flux rides along unchanged; anything older than 30 min is unknown (null).
    point.particles = {
      protons: freshReading(this.goes?.protons ?? null, nowMs),
      electrons: freshReading(this.goes?.electrons ?? null, nowMs),
    };
    // Two storm streams, kept apart: radiation (S) from protons, geomagnetic (G) from Kp (GAU-135).
    point.alerts.radiation = radiationStorm(point.particles.protons);
    point.alerts.geomagnetic = geomagneticStorm(point.indices, nowMs);
    // Radio blackouts (R) from GOES X-rays, and the input sense-checks (GAU-136).
    point.xray = freshXray(this.goes?.xray ?? null, nowMs);
    point.alerts.radioBlackout = radioBlackout(point.xray);
    // GloTEC TEC over Malaysia: only within its freshness bound; older is unknown (null).
    point.ionosphere = freshIonosphere(this.glotec, nowMs);
    point.senseChecks = this.senseChecks(point, nowMs);
    point.noaaAlerts = this.swpcProducts?.alerts ?? null;

    this.previousDst = point.indices.dst;
    this.couplingWindow.push(point.coupling.newell);
    this.trimCouplingWindow();

    // No grid without Kp (buildAuroraGrid returns null): the served map keeps its own older timestamp.
    const auroraMap =
      this.options.auroraGrid === false
        ? null
        : await this.timing.time("aurora-grid", () => this.auroraGridFor(point)).then((built) =>
            built ? { timestamp: point.timestamp, nside: 64, grid: built.grid, harmonics: built.harmonics } : null,
          );

    if (mmsVector) this.latestMms = mmsVector;
    this.latestCanonical = point;
    const status = this.sourceStatus();
    const persisted = this.options.publish !== false ? await this.publish(point, auroraMap, mmsVector, status, link.mode) : false;

    const result: IngestionTickResult = {
      canonicalPoint: point,
      mmsVector,
      sourceStatus: status,
      auroraMap,
      anomalyForecast: this.latestForecast,
      persisted,
      upstreamFailing: this.failures.size > 0,
    };

    return result;
  }
}
