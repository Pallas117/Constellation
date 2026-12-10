import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { vec } from "./coordinates.js";
import { computeCanonicalPoint, DST_MODEL_METHOD, estimateDst, holdStormTier, stormTier, type MhdInput } from "./mhd-nowcast.js";

const input = (timestamp: string, bz: number): MhdInput => ({
  timestamp,
  source: "fusion",
  density: 7.6,
  velocityGse: vec(-408, 0, 0),
  magneticFieldGse: vec(-6.7, -3.0, bz),
  kp: 2.33,
});

test("Dst: quiet northward IMF stays near the pressure baseline, not a storm", () => {
  const dst = estimateDst(400, 3, 2, null, null);
  assert.ok(dst > -15 && dst < 10, `quiet Dst ${dst}`);
});

test("Dst: weak southward IMF gives a modest equilibrium, never the -400 clamp", () => {
  const dst = estimateDst(408, -3, 2.1, null, null);
  assert.ok(dst < -20 && dst > -60, `weak-driving Dst ${dst}`);
});

test("Dst: strong driving deepens over hours and relaxes back after", () => {
  let dst = estimateDst(700, 3, 4, null, null);
  for (let h = 0; h < 6; h += 1) dst = estimateDst(700, -20, 4, dst, 1);
  assert.ok(dst < -150, `storm main phase Dst ${dst}`);
  const peak = dst;
  for (let h = 0; h < 24; h += 1) dst = estimateDst(450, 2, 2, dst, 1);
  assert.ok(dst > peak + 100, `recovery Dst ${dst}`);
});

test("nowcast: constant input keeps Bz's sign and value across ticks (no component-mean shift)", () => {
  const first = computeCanonicalPoint(input("2026-10-10T04:50:00Z", -3.9), [], null);
  let point = first.point;
  for (let i = 1; i <= 5; i += 1) {
    const ts = new Date(Date.parse("2026-10-10T04:50:00Z") + i * 5000).toISOString();
    point = computeCanonicalPoint(input(ts, -3.9), [], point.indices.dst, point.timestamp).point;
  }
  // Only the slow GSE->GSM rotation over 25 s may move it; the old projection moved it by nT.
  assert.ok(Math.abs(point.magneticField.z - first.point.magneticField.z) < 0.01);
  assert.ok(point.magneticField.z < 0, "southward IMF stays southward");
});

test("modelled Dst is labelled with its method and inputs; a measured Dst says so (GAU-84)", async () => {
  const input: MhdInput = {
    timestamp: "2026-10-12T00:00:00Z",
    source: "fusion",
    density: 6,
    velocityGse: vec(-450, 0, 0),
    magneticFieldGse: vec(1, 2, -8),
    kp: 3,
  };
  const modelled = computeCanonicalPoint(input, [], null).point.indices;
  assert.equal(modelled.dstMethod, DST_MODEL_METHOD);
  assert.deepEqual(modelled.dstDerivedFrom, ["solarWind.speed", "magneticField.z", "solarWind.dynamicPressure"]);

  const measured = computeCanonicalPoint({ ...input, dst: -35 }, [], null).point.indices;
  assert.equal(measured.dst, -35);
  assert.equal(measured.dstMethod, "measured");
  assert.deepEqual(measured.dstDerivedFrom, []);

  // The provenance survives the protobuf feed.
  const { encodeCanonicalPoint, decodeCanonicalPoint } = await import("../lib/proto.js");
  const point = computeCanonicalPoint(input, [], null).point;
  const decoded = await decodeCanonicalPoint(await encodeCanonicalPoint(point));
  const indices = decoded.indices as { dstMethod?: unknown; dstDerivedFrom?: unknown };
  assert.equal(indices.dstMethod, DST_MODEL_METHOD);
  assert.deepEqual(indices.dstDerivedFrom, modelled.dstDerivedFrom);
});

test("GAU-230: no Kp reading is null on the point and never raises the storm tier; the Dst slope still can", () => {
  // Strong southward IMF (GSM Bz -15 nT): Kp >= 5 or a falling Dst makes it severe.
  const strong = (kp: number | null | undefined): MhdInput => ({
    timestamp: "2026-10-12T00:00:00Z",
    source: "fusion",
    density: 8,
    velocityGse: vec(-600, 0, 0),
    magneticFieldGse: vec(1, 2, -15),
    magneticFieldGsm: vec(1, 2, -15),
    kp,
    dst: -40,
  });
  assert.equal(computeCanonicalPoint(strong(6), [], null).point.alerts.stormTier, "severe", "Kp 6 is a geomagnetic response");
  for (const missing of [null, undefined, Number.NaN]) {
    const { point } = computeCanonicalPoint(strong(missing), [], null);
    assert.equal(point.indices.kp, null, `Kp ${missing} is unknown, not 2`);
    assert.notEqual(point.alerts.stormTier, "severe", "an unknown Kp is not a geomagnetic response");
  }
  // Dst falling 30 nT/h over the last hour is a response on its own, Kp or not.
  const falling = computeCanonicalPoint({ ...strong(null), dst: -70 }, [], -40, "2026-10-11T23:00:00Z").point;
  assert.equal(falling.indices.kp, null);
  assert.equal(falling.alerts.stormTier, "severe");
});

// GAU-133: when the native kernel is built it must agree with the TypeScript formulas.
// It used to compute in float32 and diverged after about 7 significant digits.
type NativeMhd = {
  dynamicPressureNpa(densityCm3: number, speedKmS: number): number;
  newellCoupling(speedKmS: number, btNt: number, byNt: number, bzNt: number): number;
};
let nativeKernel: NativeMhd | null = null;
try {
  nativeKernel = createRequire(import.meta.url)("../../build/Release/mhd_native.node") as NativeMhd;
} catch {
  nativeKernel = null;
}

test(
  "GAU-133: native MHD kernel matches the TypeScript formulas to double precision",
  { skip: nativeKernel ? false : "native kernel not built" },
  () => {
    const kernel = nativeKernel;
    assert.ok(kernel);
    const close = (a: number, b: number) => Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b));
    for (const [n, v] of [[5, 450], [7.6, 408], [0.3, 812.4], [42.1, 301.7]]) {
      const expected = 1.6726e-6 * n * v * v;
      assert.ok(close(kernel.dynamicPressureNpa(n, v), expected), `dynamic pressure n=${n} v=${v}`);
    }
    for (const [v, bt, by, bz] of [[450, 6.2, -3.0, -5.4], [612.3, 11.7, 4.1, -10.9], [380, 2.1, 1.2, 1.7]]) {
      const theta = Math.atan2(by, bz);
      const expected = Math.pow(v, 4 / 3) * Math.pow(bt, 2 / 3) * Math.pow(Math.abs(Math.sin(theta / 2)), 8 / 3);
      assert.ok(expected > 0, `southward IMF couples whatever the sign of By (by=${by})`);
      assert.ok(close(kernel.newellCoupling(v, bt, by, bz), expected), `Newell coupling v=${v} bt=${bt}`);
    }
  },
);

test("GAU-293: an hourly Dst step between two 5 s ticks is not a falling Dst, so Bz -12 with Kp 2 is not severe", () => {
  const tick = (timestamp: string, dst: number): MhdInput => ({
    timestamp,
    source: "fusion",
    density: 5,
    velocityGse: vec(-500, 0, 0),
    magneticFieldGse: vec(1, 2, -12),
    magneticFieldGsm: vec(1, 2, -12),
    kp: 2,
    dst,
  });
  const first = computeCanonicalPoint(tick("2026-12-09T09:00:00Z", 1), [], null).point;
  const next = computeCanonicalPoint(tick("2026-12-09T09:00:05Z", -6), [first.coupling.newell], first.indices.dst, first.timestamp).point;
  assert.notEqual(next.alerts.stormTier, "severe", "1 -> -6 nT in 5 s is a published hourly step, not -5000 nT/h");
  // A measured Kyoto trend passed by the caller still counts.
  const falling = computeCanonicalPoint({ ...tick("2026-12-09T09:00:05Z", -6), dstSlopeNtPerHr: -25 }, [], 1, "2026-12-09T09:00:00Z").point;
  assert.equal(falling.alerts.stormTier, "severe");
  // A modelled Dst never makes a trend, however far it moves.
  const modelled = computeCanonicalPoint({ ...tick("2026-12-09T10:00:00Z", 0), dst: undefined }, [], 50, "2026-12-09T09:00:00Z").point;
  assert.notEqual(modelled.alerts.stormTier, "severe");
});

test("GAU-293: storm tier is judged on 30-min driving: the 9 Dec live values are quiet, sustained -6 nT is watch", () => {
  const win = (meanBzGsm: number, meanEyMvM: number, coverage = 1) => ({ windowMinutes: 30, coverage, meanBzGsm, meanEyMvM });
  // 9 Dec 09:21Z: Bz -2.5 nT, V 441 km/s (Ey 1.1 mV/m), Kp 1.33 was "watch" under the old single-sample rule.
  assert.equal(stormTier({ bzNt: -2.5, eyMvM: 1.1 }, win(-2.5, 1.1), 1.33, 0).stormTier, "quiet");
  assert.equal(stormTier({ bzNt: -6, eyMvM: 2.6 }, win(-6, 2.6), 2, 0).stormTier, "watch");
  assert.equal(stormTier({ bzNt: -8, eyMvM: 3.5 }, win(-1, 0.6), 2, 0).stormTier, "quiet", "one southward minute in a quiet window");
  assert.equal(stormTier({ bzNt: -11, eyMvM: 6 }, win(-11, 6), 3, 0).stormTier, "warning");
  assert.equal(stormTier({ bzNt: -11, eyMvM: 6 }, win(-11, 6), 6, 0).stormTier, "severe", "warning driving with Kp >= 5");
  assert.equal(stormTier({ bzNt: -11, eyMvM: 6 }, win(-11, 6), null, -25).stormTier, "severe", "or a measured Dst falling 20 nT/h");
  assert.equal(stormTier({ bzNt: -6, eyMvM: 2.6 }, win(-1, 0.4, 0.5), 2, 0).stormTier, "watch", "under 80% coverage the sample is used");
  assert.match(stormTier({ bzNt: -2.5, eyMvM: 1.1 }, win(-2.5, 1.1), 1.33, 0).reason, /30-min mean Bz -2\.5 nT/);
});

test("GAU-293: storm tier rises at once, drops only after 15 min clear, and unknown clears the hold", () => {
  const t0 = Date.parse("2026-12-09T09:00:00Z");
  const min = 60_000;
  let r = holdStormTier(null, "warning", t0);
  assert.equal(r.tier, "warning");
  r = holdStormTier(r.hold, "quiet", t0 + 5 * min);
  assert.deepEqual([r.tier, r.held], ["warning", true], "held 5 min after");
  r = holdStormTier(r.hold, "watch", t0 + 14 * min);
  assert.equal(r.tier, "warning", "still held at 14 min");
  r = holdStormTier(r.hold, "watch", t0 + 15 * min);
  assert.deepEqual([r.tier, r.held], ["watch", false], "drops at 15 min");
  r = holdStormTier(r.hold, "severe", t0 + 16 * min);
  assert.equal(r.tier, "severe", "a rise is immediate");
  r = holdStormTier(r.hold, "unknown", t0 + 17 * min);
  assert.deepEqual([r.tier, r.hold], ["unknown", null], "no current L1: unknown, nothing held");
});
