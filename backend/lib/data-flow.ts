import type { CanonicalSpaceWeatherPoint, PipelineLatencySnapshot } from "../types.js";

/**
 * Data-flow cause (GAU-301 L2): whose fault a data problem is, so the watchdog restarts only what
 * a restart can fix.
 *  - "ours": our ingest loop stopped completing ticks, or bedrock stopped taking writes while ticks
 *    run. Each tick persists a point whatever upstream says (a stale point is still written), so a
 *    write stall is never NOAA's doing. A bounded ingestion reset and an alert are the answer.
 *  - "upstream": the loop and bedrock run, but fetches fail or the newest measurement is old
 *    (NOAA/GOES/Kyoto outage, AIRGAP link). Notice only: restarting us cannot bring their data back.
 *  - null: nothing to report, or too early to tell (just started, transient slow tick).
 * The verdict itself is lib/pipeline-timing.ts's (fresh/degraded/stale/stalled), never a new scale.
 */
export type DataFlowCause = "ours" | "upstream" | null;
export type DataFlowReason = "tick-stall" | "bedrock-stall" | "upstream-gap" | null;
export type DataFlowVerdict = PipelineLatencySnapshot["status"];

/** No completed ingest tick for this long = our stall (6 ticks of 5 s; over 2x the slowest stage budget, 12 s). */
export const OUR_TICK_STALL_MS = 30_000;
/** No successful bedrock write for this long while ticks run = our persistence stall (12 ticks). */
export const OUR_BEDROCK_STALL_MS = 60_000;

export interface DataFlowSignals {
  nowMs: number;
  /** When monitoring started (ms); null = not monitoring (tests, replays): no cause. */
  startedAtMs: number | null;
  /** Last completed ingest tick (ms), null before the first. */
  lastTickMs: number | null;
  /** Last successful bedrock write (ms), null before the first. */
  lastBedrockWriteMs: number | null;
  /** An upstream fetch is in a failure run (worker backoff), at the last tick. Alone (fresh data) it is no gap. */
  upstreamFailing: boolean;
  /** The pipeline verdict (lib/pipeline-timing.ts). */
  verdict: DataFlowVerdict;
}

export function classifyDataFlow(s: DataFlowSignals): { cause: DataFlowCause; reason: DataFlowReason } {
  if (s.startedAtMs === null) return { cause: null, reason: null };
  // Before the first tick or write, count from the start: a loop that never ticks is a stall too.
  const tickAgeMs = s.nowMs - (s.lastTickMs ?? s.startedAtMs);
  if (tickAgeMs > OUR_TICK_STALL_MS) return { cause: "ours", reason: "tick-stall" };
  const writeAgeMs = s.nowMs - (s.lastBedrockWriteMs ?? s.startedAtMs);
  if (writeAgeMs > OUR_BEDROCK_STALL_MS) return { cause: "ours", reason: "bedrock-stall" };
  // A failing secondary source (ESA, JAXA) while the data is fresh is not a gap worth a notice;
  // a short stall (under OUR_TICK_STALL_MS) during failing fetches is a slow upstream, not us.
  if (s.verdict === "stale" || s.verdict === "degraded" || (s.verdict === "stalled" && s.upstreamFailing)) {
    return { cause: "upstream", reason: "upstream-gap" };
  }
  return { cause: null, reason: null };
}

/** Ages (ms) of the newest measurement behind each main field; null = unknown or expired. */
export interface FieldAges {
  /** L1 solar wind (plasma and IMF, GSM), from the point's observedAt. */
  l1: number | null;
  /** GOES 0.1-0.8 nm X-ray flux (W m^-2). */
  xray: number | null;
  /** GOES integral particle flux (protons/electrons, cm^-2 s^-1 sr^-1): the newer of the two. */
  particles: number | null;
  /** NOAA Kp. */
  kp: number | null;
  /** Kyoto Dst (nT), measured only. */
  dst: number | null;
}

function ageMs(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, nowMs - t) : null;
}

/**
 * Field ages from the served point only: the same timestamps the public
 * /api/feed/space-weather/latest already carries, so /health reveals nothing new.
 */
export function fieldAges(point: CanonicalSpaceWeatherPoint | null, nowMs: number): FieldAges {
  if (!point) return { l1: null, xray: null, particles: null, kp: null, dst: null };
  const p = [ageMs(point.particles?.protons?.timestamp, nowMs), ageMs(point.particles?.electrons?.timestamp, nowMs)].filter(
    (a): a is number => a !== null,
  );
  return {
    l1: ageMs(point.observedAt, nowMs),
    xray: ageMs(point.xray?.timestamp, nowMs),
    particles: p.length > 0 ? Math.min(...p) : null,
    // GAU-293: kpAsOf (the running estimate's last update) when present; kpObservedAt is the 3-h interval start.
    kp: ageMs(point.indices?.kpAsOf ?? point.indices?.kpObservedAt, nowMs),
    dst: ageMs(point.indices?.dstObservedAt, nowMs),
  };
}
