// All coordinates are in GSM. Pack static curves once per observation, then transfer ownership.
import { computeMagnetosphere, magneticFootpoint, shueRadius } from "../../frontend/src/lib/physics/geomagnetic.ts";

self.onmessage = ({ data: { id, drivers, epoch, compact } }) => {
  const start = performance.now();
  const model = computeMagnetosphere(drivers, epoch, {
    latitudes: compact ? [56, 68, 76] : [52, 60, 66, 71, 77],
    mltCount: compact ? 6 : 10, maxPointsPerLine: compact ? 38 : 72, tailLength: 26,
  });
  const curves = [];
  function curve(kind, points) {
    const xyz = new Float32Array(points.length * 3);
    points.forEach((p, i) => {
      // Compress distance outside Earth so the inner field and distant tail both remain legible.
      const r = Math.max(1, Math.hypot(...p));
      const scale = 27 * Math.pow(r, -.30);
      for (let j = 0; j < 3; j++) xyz[3 * i + j] = scale * p[j];
    });
    curves.push({ kind, xyz });
  }
  const arc = (n, point) => Array.from({ length: n + 1 }, (_, i) => point(i / n));
  for (const line of model.lines) curve(line.topology, line.points);
  const shell = (a, phi) => {
    const r = shueRadius(a, model.r0, model.alpha);
    return [r * Math.cos(a), r * Math.sin(a) * Math.cos(phi), r * Math.sin(a) * Math.sin(phi)];
  };
  for (let i = 0; i < 8; i++) curve("shell", arc(40, t => shell(t * 2.33, i * Math.PI / 4)));
  for (const a of [.55, 1.1, 1.6, 2.1]) curve("shell", arc(48, t => shell(a, t * 2 * Math.PI)));
  // Solar wind approaches from +X. Its deflection is schematic, anchored to the model boundary.
  for (const side of [-1, 1]) {
    for (let i = 0; i < 5; i++) {
      const offset = model.r0 * (.24 + .22 * i);
      curve("wind", arc(50, t => {
        const x = 65 - 104 * t;
        const delta = (model.r0 + 2 - x) / model.r0;
        const bend = .96 * (1 + Math.tanh(1.7 * delta - .9));
        return [x, (i - 2) * 2, side * (offset + model.r0 * bend)];
      }));
    }
  }
  for (const lat of [-60, -30, 0, 30, 60])
    curve("grid", arc(52, t => magneticFootpoint(model.tilt, lat, t * 2 * Math.PI, 1)));
  for (let i = 0; i < 12; i++)
    curve("grid", arc(24, t => magneticFootpoint(model.tilt, 180 * t - 90, i * Math.PI / 6, 1)));
  if (model.oval) for (const sign of [-1, 1]) for (const lat of [model.oval.equatorward, model.oval.poleward])
    curve("oval", arc(56, t => magneticFootpoint(model.tilt, sign * lat, t * 2 * Math.PI, 1.025)));
  self.postMessage({ id, curves, r0: model.r0, lines: model.lines.length, traceMs: performance.now() - start },
    curves.map(c => c.xyz.buffer));
};
