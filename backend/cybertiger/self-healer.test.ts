import assert from "node:assert/strict";
import test from "node:test";
import { classifyDataFlow, fieldAges, OUR_BEDROCK_STALL_MS, OUR_TICK_STALL_MS } from "../lib/data-flow.js";
import type { CanonicalSpaceWeatherPoint } from "../types.js";
import { CHECK_INTERVAL_MS, MAX_RESETS_PER_HOUR, SelfHealerAgent, type HealEvent } from "./self-healer.js";

// GAU-301 L2: the watchdog on a fake clock. Each check is stepped by hand (CHECK_INTERVAL_MS apart),
// never by the real timer, so the tests are exact and fast.
function rig() {
  let now = 1_800_000_000_000;
  const healer = new SelfHealerAgent({ now: () => now });
  const events: HealEvent[] = [];
  let resets = 0;
  healer.on("heal-event", (e: HealEvent) => events.push(e));
  healer.register({ onRequestTraining: async () => {}, onResetIngestion: () => (resets += 1) });
  healer.start();
  healer.stop(); // no real timer; start() only recorded the start time
  // stop() forgets the start; monitor again by hand at the same instant.
  (healer as unknown as { startedAtMs: number }).startedAtMs = now;
  const tick = (verdict: "fresh" | "degraded" | "stale" | "stalled" = "fresh", upstreamFailing = false, persisted = true) => {
    healer.notifyCanonicalTick({ verdict, upstreamFailing });
    if (persisted) healer.notifyBedrockWrite();
  };
  /** Advance the clock by `ms` in check-sized steps, running a check at each, calling `each` first. */
  const run = async (ms: number, each?: () => void) => {
    for (let t = 0; t < ms; t += CHECK_INTERVAL_MS) {
      now += CHECK_INTERVAL_MS;
      each?.();
      await healer.runHealthCycle();
    }
  };
  return { healer, events, run, tick, resets: () => resets, advance: (ms: number) => (now += ms) };
}

test("self-healer: our ingest stall (no tick) is detected within 60 s, alerted and resets ingestion (REQ-OPS-030)", async () => {
  const r = rig();
  r.tick();
  await r.run(60_000); // ticks stopped at t=0
  assert.equal(r.resets(), 1, "one reset after the stall window");
  const alert = r.events.find((e) => e.layer === "L1" && e.severity !== "watch");
  assert.ok(alert, "an L1 alert event");
  assert.match(alert.diagnosis, /no completed tick/);
  assert.equal(r.healer.dataFlow().cause, "ours");
});

test("self-healer: an upstream gap (stale data, failing fetches, ticks and writes running) never resets ingestion (REQ-OPS-031)", async () => {
  const r = rig();
  await r.run(2 * 3_600_000, () => r.tick("stale", true));
  assert.equal(r.resets(), 0);
  assert.equal(r.healer.dataFlow().cause, "upstream");
  const notices = r.events.filter((e) => e.layer === "L1");
  assert.equal(notices.length, 1, "one notice per gap, not one per check");
  assert.equal(notices[0].severity, "watch");
});

test("self-healer: resets are capped at 3 an hour, then one critical alert and no more resets until the flow recovers (REQ-OPS-030)", async () => {
  const r = rig();
  await r.run(3_600_000); // never ticks
  assert.equal(r.resets(), MAX_RESETS_PER_HOUR);
  const capped = r.events.filter((e) => e.severity === "critical" && /Reset cap reached/.test(e.action));
  assert.equal(capped.length, 1);
  await r.run(2 * 3_600_000); // still stalled: hands off until the flow recovers, even as old resets age out
  assert.equal(r.resets(), MAX_RESETS_PER_HOUR);
  assert.equal(r.events.filter((e) => /Reset cap reached/.test(e.action)).length, 1, "reported once");
  await r.run(CHECK_INTERVAL_MS, () => r.tick()); // recovered
  assert.equal(r.healer.dataFlow().cause, null);
});

test("self-healer: bedrock writes stopping while ticks run is our stall (L2), not upstream", async () => {
  const r = rig();
  await r.run(OUR_BEDROCK_STALL_MS + CHECK_INTERVAL_MS, () => r.tick("fresh", false, false));
  assert.equal(r.healer.dataFlow().reason, "bedrock-stall");
  assert.ok(r.events.some((e) => e.layer === "L2" && e.severity !== "watch"));
});

test("self-healer: after the host sleeps, the first check waits instead of resetting", async () => {
  const r = rig();
  r.tick();
  await r.run(CHECK_INTERVAL_MS);
  r.advance(3 * 3_600_000); // lid closed for 3 h
  await r.healer.runHealthCycle();
  assert.equal(r.resets(), 0);
});

test("self-healer: three unavailable forecasts in a row are one L3 notice and no retrain", async () => {
  const r = rig();
  let trained = 0;
  r.healer.register({ onRequestTraining: async () => void (trained += 1), onResetIngestion: () => {} });
  for (let i = 0; i < 5; i += 1) {
    r.healer.notifyForecast({ available: false, generatedAt: `2027-01-01T00:0${i}:00Z` });
    r.healer.notifyForecast({ available: false, generatedAt: `2027-01-01T00:0${i}:00Z` }); // same forecast again: not counted
    await r.run(CHECK_INTERVAL_MS, () => r.tick());
  }
  assert.equal(r.events.filter((e) => e.layer === "L3").length, 1);
  assert.equal(trained, 0);
});

test("data flow: classification by signal (ours vs upstream vs nothing)", () => {
  const base = { nowMs: 100_000, startedAtMs: 0, lastTickMs: 99_000, lastBedrockWriteMs: 99_000, upstreamFailing: false, verdict: "fresh" as const };
  assert.deepEqual(classifyDataFlow(base), { cause: null, reason: null });
  assert.equal(classifyDataFlow({ ...base, startedAtMs: null, lastTickMs: null }).cause, null, "not monitoring");
  assert.equal(classifyDataFlow({ ...base, lastTickMs: 100_000 - OUR_TICK_STALL_MS - 1 }).reason, "tick-stall");
  assert.equal(classifyDataFlow({ ...base, lastBedrockWriteMs: 100_000 - OUR_BEDROCK_STALL_MS - 1 }).reason, "bedrock-stall");
  assert.equal(classifyDataFlow({ ...base, verdict: "stale" }).cause, "upstream");
  assert.equal(classifyDataFlow({ ...base, verdict: "degraded" }).cause, "upstream");
  assert.equal(classifyDataFlow({ ...base, upstreamFailing: true }).cause, null, "a failing secondary source with fresh data is no gap");
  assert.equal(classifyDataFlow({ ...base, verdict: "stalled" }).cause, null, "a short stall is transient");
  assert.equal(classifyDataFlow({ ...base, nowMs: 10_000, lastTickMs: null, lastBedrockWriteMs: null, startedAtMs: 0 }).cause, null, "just started");
});

test("data flow: field ages come from the served point's own timestamps; missing is null", () => {
  const now = Date.parse("2027-01-01T01:00:00Z");
  const point = {
    observedAt: "2027-01-01T00:59:00Z",
    xray: { timestamp: "2027-01-01T00:58:00Z" },
    particles: { protons: { timestamp: "2027-01-01T00:55:00Z" }, electrons: { timestamp: "2027-01-01T00:57:00Z" } },
    indices: { kpObservedAt: "2027-01-01T00:00:00Z", dstObservedAt: null },
  } as unknown as CanonicalSpaceWeatherPoint;
  assert.deepEqual(fieldAges(point, now), { l1: 60_000, xray: 120_000, particles: 180_000, kp: 3_600_000, dst: null });
  assert.deepEqual(fieldAges(null, now), { l1: null, xray: null, particles: null, kp: null, dst: null });
});
