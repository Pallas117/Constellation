/**
 * SelfHealerAgent — CyberTiger extension for internal system health.
 *
 * Monitors the ingestion loop, ML forecast freshness, and Bedrock growth.
 * When anomalies are detected it attempts automated remediation before
 * escalating to operator alerts via the CyberTiger event stream.
 *
 * 3-Layer Redundancy watchdog:
 *  L1 — Checks live API feed freshness
 *  L2 — Checks Bedrock local persistence is actively growing
 *  L3 — Checks ML forecast confidence is not drifting to zero
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { classifyDataFlow, OUR_TICK_STALL_MS, type DataFlowCause, type DataFlowReason, type DataFlowVerdict } from "../lib/data-flow.js";

export type HealerSeverity = "nominal" | "watch" | "alert" | "critical";

export interface HealEvent {
  timestamp: string;
  layer: "L1" | "L2" | "L3";
  diagnosis: string;
  action: string;
  severity: HealerSeverity;
  resolved: boolean;
}

interface SystemSnapshot {
  lastCanonicalMs: number | null;
  lastBedrockWriteMs: number | null;
  mlForecastConfidence: number | null;
  mlFlatlineCount: number;
  /** Pipeline verdict (lib/pipeline-timing.ts) and upstream fetch state at the last tick. */
  verdict: DataFlowVerdict;
  upstreamFailing: boolean;
  /** Consecutive forecasts that came back unavailable (no model or it failed). */
  forecastUnavailableCount: number;
  lastForecastAt: string | null;
}

const ML_CONFIDENCE_FLOOR = 0.35;   // below this for 3 consecutive reads = drift
// GAU-301: every 15 s, so a tick stall (30 s, lib/data-flow.ts) is detected within 45 s of the last tick.
export const CHECK_INTERVAL_MS = 15_000;
/** At most this many ingestion resets in a rolling hour; then alert only (something that keeps stalling needs a human). */
export const MAX_RESETS_PER_HOUR = 3;
const HOUR_MS = 3_600_000;
/** A gap this long between cycles means the host slept (lid closed): skip remediation for one cycle. */
const CLOCK_JUMP_MS = 3 * CHECK_INTERVAL_MS;

export class SelfHealerAgent extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private snapshot: SystemSnapshot = {
    lastCanonicalMs: null,
    lastBedrockWriteMs: null,
    mlForecastConfidence: null,
    mlFlatlineCount: 0,
    verdict: "stalled",
    upstreamFailing: false,
    forecastUnavailableCount: 0,
    lastForecastAt: null,
  };
  private startedAtMs: number | null = null;
  private lastCycleMs: number | null = null;
  /** Reset times in the last hour (at most MAX_RESETS_PER_HOUR + 1 kept). */
  private resets: number[] = [];
  /** Set when the reset cap is hit; cleared only when the data flow recovers (cause null). */
  private capReported = false;
  /** The cause last logged, so an ongoing upstream gap or stall is one line per spell, not one per cycle. */
  private lastLoggedReason: DataFlowReason = null;
  private readonly now: () => number;
  private healLog: HealEvent[] = [];
  private onRequestTrainingFn: (() => Promise<void>) | null = null;
  private onResetIngestionFn: (() => void) | null = null;

  constructor(
    private options: {
      proxyPort?: number;
      trainingEndpoint?: string;
      /** Clock (ms since the epoch); default Date.now, read on every call. */
      now?: () => number;
    } = {}
  ) {
    super();
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Register callbacks from the main server so the healer can trigger
   * remediation actions without circular imports.
   */
  register(callbacks: {
    onRequestTraining: () => Promise<void>;
    onResetIngestion: () => void;
  }): void {
    this.onRequestTrainingFn = callbacks.onRequestTraining;
    this.onResetIngestionFn = callbacks.onResetIngestion;
  }

  start(): void {
    if (this.timer) return;
    this.startedAtMs = this.now();
    this.lastCycleMs = null;
    console.log("[SelfHealer] Started — monitoring L1/L2/L3 redundancy layers");
    // The cycle's promise must be caught: a throw from a remediation callback would otherwise be an
    // unhandled rejection, which ends the Node process (bug sweep 2026-12-09 #5).
    this.timer = setInterval(() => void this.runHealthCycle().catch(console.error), CHECK_INTERVAL_MS);
    this.timer.unref?.();
    // Run immediately
    this.runHealthCycle().catch(console.error);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.startedAtMs = null;
  }

  /**
   * Called on each completed ingest tick (server.ts onTick), with the pipeline verdict and whether
   * an upstream fetch is in a failure run, so a gap can be told apart from our own stall.
   */
  notifyCanonicalTick(state: { verdict?: DataFlowVerdict; upstreamFailing?: boolean } = {}): void {
    this.snapshot.lastCanonicalMs = this.now();
    if (state.verdict) this.snapshot.verdict = state.verdict;
    this.snapshot.upstreamFailing = state.upstreamFailing ?? false;
  }

  /** Called after each successful bedrock write (the tick's persist stage). */
  notifyBedrockWrite(): void {
    this.snapshot.lastBedrockWriteMs = this.now();
  }

  /**
   * Called once per new forecast (every 5 min). The forecast carries no calibrated 0-1 confidence,
   * so only availability is watched here (L3 notice); notifyForecastConfidence stays for a
   * calibrated value and is not fed an invented one.
   */
  notifyForecast(forecast: { available: boolean; generatedAt: string }): void {
    if (forecast.generatedAt === this.snapshot.lastForecastAt) return;
    this.snapshot.lastForecastAt = forecast.generatedAt;
    this.snapshot.forecastUnavailableCount = forecast.available ? 0 : this.snapshot.forecastUnavailableCount + 1;
  }

  /** Data-flow cause now (lib/data-flow.ts): "ours", "upstream" or null. Public via /health. */
  dataFlow(): { cause: DataFlowCause; reason: DataFlowReason } {
    return classifyDataFlow({
      nowMs: this.now(),
      startedAtMs: this.startedAtMs,
      lastTickMs: this.snapshot.lastCanonicalMs,
      lastBedrockWriteMs: this.snapshot.lastBedrockWriteMs,
      upstreamFailing: this.snapshot.upstreamFailing,
      verdict: this.snapshot.verdict,
    });
  }

  /** Called by ingest-loop after each ML forecast poll */
  notifyForecastConfidence(confidence: number): void {
    const prev = this.snapshot.mlForecastConfidence;
    this.snapshot.mlForecastConfidence = confidence;

    if (confidence < ML_CONFIDENCE_FLOOR) {
      this.snapshot.mlFlatlineCount += 1;
    } else {
      this.snapshot.mlFlatlineCount = 0;
    }

    if (prev !== null && Math.abs(confidence - prev) > 0.3) {
      console.warn(`[SelfHealer] Large ML confidence swing: ${prev.toFixed(2)} → ${confidence.toFixed(2)}`);
    }
  }

  getHealLog(limit = 50): HealEvent[] {
    return this.healLog.slice(-limit).reverse();
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  /** One watchdog pass (every CHECK_INTERVAL_MS); public so tests can step a fake clock. */
  async runHealthCycle(): Promise<void> {
    const now = this.now();
    const slept = this.lastCycleMs !== null && now - this.lastCycleMs > CLOCK_JUMP_MS;
    this.lastCycleMs = now;
    // After a sleep every age is huge until the next tick: wait one cycle instead of resetting.
    if (slept) return;
    await this.checkDataFlow();
    this.checkL3ForecastAvailability();
    this.checkL3MLDrift();
  }

  /**
   * L1 (ingest ticks) and L2 (bedrock writes): our stall resets ingestion, at most
   * MAX_RESETS_PER_HOUR an hour, and alerts; an upstream gap is a notice, never a restart.
   */
  private async checkDataFlow(): Promise<void> {
    const { cause, reason } = this.dataFlow();
    const now = this.now();
    const changed = reason !== this.lastLoggedReason;
    this.lastLoggedReason = reason;
    if (cause === null) {
      if (changed) this.capReported = false;
      return;
    }
    if (cause === "upstream") {
      if (changed) {
        this.log({
          layer: "L1",
          diagnosis: `Upstream data gap (pipeline ${this.snapshot.verdict}${this.snapshot.upstreamFailing ? ", fetches failing" : ""}); our ingest is running`,
          action: "Notice only: no restart (a restart cannot bring upstream data back)",
          severity: "watch",
          resolved: false,
        });
      }
      return;
    }

    const layer = reason === "bedrock-stall" ? "L2" : "L1";
    const ref = reason === "bedrock-stall" ? this.snapshot.lastBedrockWriteMs : this.snapshot.lastCanonicalMs;
    const staleSec = Math.round((now - (ref ?? this.startedAtMs ?? now)) / 1000);
    if (reason === "bedrock-stall") this.emit("bedrock-stall", { staleSec });

    this.resets = this.resets.filter((t) => now - t < HOUR_MS);
    // Give a reset one stall window to take effect before the next, so the cap spans minutes, not 45 s.
    const lastReset = this.resets[this.resets.length - 1];
    if (lastReset !== undefined && now - lastReset <= OUR_TICK_STALL_MS) return;
    // Capped: stay hands-off until the flow recovers, even once old resets leave the hour window,
    // so a loop that will not come back is never restarted forever (a human is needed).
    if (this.capReported) return;
    if (this.resets.length >= MAX_RESETS_PER_HOUR) {
      this.capReported = true;
      this.log({
        layer,
        diagnosis: `Our ${reason === "bedrock-stall" ? "bedrock writes" : "ingest loop"} stalled ${staleSec}s after ${this.resets.length} resets this hour`,
        action: "Reset cap reached: no further resets until data flows again; operator action needed",
        severity: "critical",
        resolved: false,
      });
      return;
    }
    this.resets.push(now);
    this.log({
      layer,
      diagnosis:
        reason === "bedrock-stall"
          ? `Bedrock write stall: no persisted point for ${staleSec}s while ingest ticks`
          : `Ingestion stall detected: no completed tick for ${staleSec}s`,
      action: `Resetting ingestion worker (reset ${this.resets.length}/${MAX_RESETS_PER_HOUR} this hour)`,
      severity: staleSec * 1000 > OUR_TICK_STALL_MS * 3 ? "critical" : "alert",
      resolved: false,
    });
    this.onResetIngestionFn?.();
  }

  /** L3: the forecaster answering "unavailable" three times running (15 min) is reported once per spell. */
  private checkL3ForecastAvailability(): void {
    if (this.snapshot.forecastUnavailableCount !== 3) return;
    this.snapshot.forecastUnavailableCount += 1; // log once per spell
    this.log({
      layer: "L3",
      diagnosis: "Kp forecast unavailable for 3 consecutive runs",
      action: "Notice only: the served forecast says unavailable; check the model registry",
      severity: "watch",
      resolved: false,
    });
  }

  /** L3: Detect ML forecast confidence collapse */
  private checkL3MLDrift(): void {
    if (this.snapshot.mlFlatlineCount < 3) return;

    this.log({
      layer: "L3",
      diagnosis: `ML confidence below floor (${ML_CONFIDENCE_FLOOR}) for ${this.snapshot.mlFlatlineCount} consecutive reads`,
      action: "Triggering model retrain via POST /api/ai/nowcast/train",
      severity: this.snapshot.mlFlatlineCount >= 6 ? "critical" : "alert",
      resolved: true,
    });

    // Remediation: trigger internal training
    if (this.onRequestTrainingFn) {
      this.onRequestTrainingFn().catch((err) => {
        console.error("[SelfHealer] Training request failed:", err);
      });
    }

    this.snapshot.mlFlatlineCount = 0;
  }

  /** Trigger the closed-loop training pipeline as a detached child process */
  async triggerClosedLoop(): Promise<{ started: boolean; message: string }> {
    const script = process.env.CLOSED_LOOP_SCRIPT ?? "scripts/closed-loop.sh";
    return new Promise((resolve) => {
      const child = spawn("bash", [script], {
        stdio: "ignore",
        detached: true,
        env: { ...process.env },
      });
      child.on("error", (err) => {
        resolve({ started: false, message: `Failed: ${err.message}` });
      });
      child.unref();
      resolve({ started: true, message: `Closed-loop started (bash ${script})` });
    });
  }

  private log(event: Omit<HealEvent, "timestamp">): void {
    const entry: HealEvent = {
      timestamp: new Date(this.now()).toISOString(),
      ...event,
    };
    this.healLog.push(entry);
    if (this.healLog.length > 500) this.healLog.shift();

    const icon = event.severity === "nominal" ? "✓" : event.severity === "watch" ? "⚠" : "✖";
    console.log(`[SelfHealer] ${icon} [${entry.layer}] ${entry.diagnosis} → ${entry.action}`);
    this.emit("heal-event", entry);
  }
}
