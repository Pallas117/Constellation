// Draws the chart on /gauss/storms/ from the replay's own archive of 10-11 May 2024, so the picture can't drift from the record.
// usage: node website/tools/make_storm.mjs   (website/test/site.test.mjs fails if the page and the archive disagree)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = join(here, "..", "public", "gauss", "storms", "index.html");
const AMBER = "#E7B14A", WARM = "#F3F0E8", MUTED = "#87938E", RED = "var(--danger)";
const n = (v) => v.toFixed(1);

export const loadStorm = () => JSON.parse(gunzipSync(readFileSync(join(here, "..", "..", "backend", "replay", "events", "may-2024.json.gz"))));

// Wide, and narrow for phones; the cover that slides off is .sweep, as on /gauss/replay/ (never painted without motion).
function drawing({ start, end, xrays, kp }, { cls, W, H, L, step }) {
  const t0 = Date.parse(start), t1 = Date.parse(end), R = 12, mid = Math.round(H * 0.46), bottom = H - 34, top = 26;
  const x = (iso) => L + ((Date.parse(iso) - t0) / (t1 - t0)) * (W - L - R);
  const yx = (v) => mid - ((Math.log10(v) + 6) / 3) * (mid - top); // C1 (1e-6) to X10 (1e-3) W/m2, log scale
  const yk = (v) => bottom - (v / 9) * (bottom - mid - 44);
  const inside = xrays.filter(([t, v]) => Date.parse(t) >= t0 && Date.parse(t) <= t1 && v > 0);
  // One point per ten minutes (twenty on phones), the highest in it, so the flare's true peak is always drawn.
  const tens = new Map();
  for (const p of inside) { const k = Math.floor((Date.parse(p[0]) - t0) / step); if (!tens.has(k) || p[1] > tens.get(k)[1]) tens.set(k, p); }
  const pts = [...tens.values()], peak = inside.reduce((a, b) => (b[1] > a[1] ? b : a));
  const line = pts.map(([t, v], i) => `${i ? "L" : "M"}${Math.round(x(t))} ${Math.round(Math.min(mid, yx(v)))}`).join("");
  const bars = kp.filter(([a, b]) => Date.parse(a) >= t0 && Date.parse(b) <= t1).map(([a, b, v]) => {
    const fill = v >= 9 ? RED : v >= 4.67 ? AMBER : MUTED;
    return `<rect x="${n(x(a) + 2)}" y="${n(yk(v))}" width="${n(x(b) - x(a) - 4)}" height="${n(bottom - yk(v))}" fill="${fill}"/><text x="${n((x(a) + x(b)) / 2)}" y="${n(yk(v) - 8)}" text-anchor="middle" fill="${fill}">${v}</text>`;
  }).join("");
  const hours = [0, 6, 12, 18].map((h) => { const t = new Date(t0 + h * 3600e3).toISOString(); return `<text x="${n(x(t))}" y="${H - 10}" text-anchor="${h === 0 ? "start" : h === 18 ? "end" : "middle"}" fill="${MUTED}">${t.slice(11, 16)}</text>`; }).join("");
  const classes = [["C", 1e-6], ["M", 1e-5], ["X", 1e-4]].map(([c, v]) => `<line x1="${L}" y1="${n(yx(v))}" x2="${W - R}" y2="${n(yx(v))}" stroke="#252A2A"/><text x="${L - 8}" y="${n(yx(v) + 4)}" text-anchor="end" fill="${MUTED}">${c}</text>`).join("");
  const px = x(peak[0]), py = yx(peak[1]), name = `X${(Math.floor(peak[1] * 1e5) / 10).toFixed(1)}`; // NOAA cuts, it doesn't round: 5.89e-4 is X5.8
  return `<svg class="${cls}" viewBox="0 0 ${W} ${H}" role="img" aria-label="10 to 11 May 2024. Kp climbs from 2.67 to 9 and stays there for six hours. At ${peak[0].slice(11, 16)} UT an ${name} flare peaks.">
        ${classes}<path d="${line}" fill="none" stroke="${WARM}" stroke-width="2" stroke-linejoin="round"/><circle cx="${n(px)}" cy="${n(py)}" r="6" fill="${RED}"/><text x="${n(px - 12)}" y="${n(py + 4)}" text-anchor="end" class="num" fill="${RED}">${name}</text>
        ${bars}<text x="${L - 8}" y="${bottom}" text-anchor="end" fill="${MUTED}">Kp</text>${hours}
        <svg x="${L}" y="0" width="${W - L}" height="${H}"><g class="sweep"><rect width="${W}" height="${H - 28}" fill="#050505"/><line y2="${bottom}" stroke="${AMBER}" stroke-width="2"/></g></svg>
      </svg>`;
}

export const stormChart = (d) => drawing(d, { cls: "wide", W: 960, H: 420, L: 40, step: 600e3 }) + "\n      " + drawing(d, { cls: "narrow", W: 360, H: 380, L: 32, step: 1200e3 });

export const fillStorm = (page, d) => page.replace(/<!--storm:chart-->[\s\S]*?<!--\/storm:chart-->/, () => `<!--storm:chart-->${stormChart(d)}<!--/storm:chart-->`);

if (process.argv[1] === fileURLToPath(import.meta.url)) { writeFileSync(PAGE, fillStorm(readFileSync(PAGE, "utf8"), loadStorm())); console.log("wrote", PAGE); }
