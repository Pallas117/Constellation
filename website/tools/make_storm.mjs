// Builds the storm picker on /gauss/storms/ (films, charts, captions) from the replay's own archives, so nothing on it can drift
// from the record. Films: make_storm_film.mjs. To add a storm: record its film, add a line to STORMS, run this.
// usage: node website/tools/make_storm.mjs   (website/test/site.test.mjs fails if the page and the archive disagree)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const PAGE = join(here, "..", "public", "gauss", "storms", "index.html");
const AMBER = "#E7B14A", WARM = "#F3F0E8", MUTED = "#87938E", RED = "var(--danger)";
const n = (v) => v.toFixed(1);

// line: what the top curve shows. say: from backend/replay/events.ts, which the tests compare.
export const STORMS = [
  { id: "may-2024", name: "May 2024", line: "xrays", say: "G5 for six hours. Then an X5.8 flare." },
  { id: "oct-2024", name: "October 2024", line: "protons", say: "S3 from 13:20 UT. G4 from 18:00." },
  { id: "jan-2026", name: "January 2026", line: "protons", say: "S4 at 18:10 UT. G4 the same evening." },
];
export const loadStorm = (id = "may-2024") => JSON.parse(gunzipSync(readFileSync(join(here, "..", "..", "backend", "replay", "events", `${id}.json.gz`))));

// Wide, and narrow for phones; the cover that slides off is .sweep, as on /gauss/replay/ (never painted without motion).
// Log scales: X-rays C1 to X10 (1e-6 to 1e-3 W/m2), or protons above 10 MeV, 1 to 1e5 pfu, with NOAA's S levels marked.
const LINES = {
  xrays: { lo: -6, span: 3, marks: [["C", 1e-6], ["M", 1e-5], ["X", 1e-4]], name: (v) => `X${(Math.floor(v * 1e5) / 10).toFixed(1)}`, what: "an X-ray flare peaks at" }, // NOAA cuts, it doesn't round: 5.89e-4 is X5.8
  protons: { lo: 0, span: 5, marks: [["S1", 10], ["S2", 100], ["S3", 1e3], ["S4", 1e4]], name: (v) => `${Math.round(v).toLocaleString("en-GB")} pfu`, what: "protons peak at" },
};
function drawing(archive, line, { cls, W, H, L, step }) {
  const { start, end, kp } = archive, scale = LINES[line];
  const t0 = Date.parse(start), t1 = Date.parse(end), R = 12, mid = Math.round(H * 0.46), bottom = H - 34, top = 34;
  const x = (iso) => L + ((Date.parse(iso) - t0) / (t1 - t0)) * (W - L - R);
  const yx = (v) => mid - ((Math.log10(v) - scale.lo) / scale.span) * (mid - top);
  const yk = (v) => bottom - (v / 9) * (bottom - mid - 44);
  const inside = archive[line].filter(([t, v]) => Date.parse(t) >= t0 && Date.parse(t) <= t1 && v > 0);
  // The highest reading in each step, so the true peak is always drawn.
  const tens = new Map();
  for (const p of inside) { const k = Math.floor((Date.parse(p[0]) - t0) / step); if (!tens.has(k) || p[1] > tens.get(k)[1]) tens.set(k, p); }
  const pts = [...tens.values()], peak = inside.reduce((a, b) => (b[1] > a[1] ? b : a));
  const path = pts.map(([t, v], i) => `${i ? "L" : "M"}${Math.round(x(t))} ${Math.round(Math.min(mid, yx(v)))}`).join("");
  const bars = kp.filter(([a, b]) => Date.parse(a) >= t0 && Date.parse(b) <= t1).map(([a, b, v]) => {
    const fill = v >= 9 ? RED : v >= 4.67 ? AMBER : MUTED;
    return `<rect x="${n(x(a) + 2)}" y="${n(yk(v))}" width="${n(x(b) - x(a) - 4)}" height="${n(bottom - yk(v))}" fill="${fill}"/><text x="${n((x(a) + x(b)) / 2)}" y="${n(yk(v) - 8)}" text-anchor="middle" fill="${fill}">${v}</text>`;
  }).join("");
  const span = (t1 - t0) / 3600e3;
  const hours = [0, 6, 12, 18, 24].filter((h) => h <= span).map((h) => { const t = new Date(t0 + h * 3600e3).toISOString(); return `<text x="${n(x(t))}" y="${H - 10}" text-anchor="${h === 0 ? "start" : h === span ? "end" : "middle"}" fill="${MUTED}">${t.slice(11, 16)}</text>`; }).join("");
  const classes = scale.marks.map(([c, v]) => `<line x1="${L}" y1="${n(yx(v))}" x2="${W - R}" y2="${n(yx(v))}" stroke="#252A2A"/><text x="${L - 8}" y="${n(yx(v) + 4)}" text-anchor="end" fill="${MUTED}">${c}</text>`).join("");
  const px = x(peak[0]), py = yx(peak[1]), name = scale.name(peak[1]);
  const kps = kp.filter(([a, b]) => Date.parse(a) >= t0 && Date.parse(b) <= t1).map((k) => k[2]);
  return `<svg class="${cls}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Kp for each three hours: ${kps.join(", ")}. At ${peak[0].slice(11, 16)} UT ${scale.what} ${name}.">
        ${classes}<path d="${path}" fill="none" stroke="${WARM}" stroke-width="2" stroke-linejoin="round"/><circle cx="${n(px)}" cy="${n(py)}" r="6" fill="${RED}"/><text x="${n(px)}" y="${n(py - 14)}" text-anchor="${px < W / 3 ? "start" : px > (W * 2) / 3 ? "end" : "middle"}" class="num" fill="${RED}">${name}</text>
        ${bars}<text x="${L - 8}" y="${bottom}" text-anchor="end" fill="${MUTED}">Kp</text>${hours}
        <svg x="${L}" y="0" width="${W - L}" height="${H}"><g class="sweep"><rect width="${W}" height="${H - 28}" fill="#050505"/><line y2="${bottom}" stroke="${AMBER}" stroke-width="2"/></g></svg>
      </svg>`;
}

export const stormChart = (d, line = "xrays") => drawing(d, line, { cls: "wide", W: 960, H: 420, L: 40, step: 900e3 }) + "\n      " + drawing(d, line, { cls: "narrow", W: 360, H: 380, L: 32, step: 1800e3 });

const TOP = { xrays: "Curve: X-rays from the Sun.", protons: "Curve: protons above 10&nbsp;MeV." };
const FILMS = "/assets/media/storms";
export const picker = () => STORMS.map((s, i) => `<input type="radio" name="storm" id="${s.id}" class="sr"${i ? "" : " checked"}><label for="${s.id}" class="btn ghost">${s.name}</label>`).join("") +
  STORMS.map((s) => `
      <div class="panel">
        <video controls muted playsinline preload="none" width="1280" height="720" poster="${FILMS}/${s.id}.jpg" aria-label="${s.name}: Earth's magnetic field in the Gauss 3D view, replayed through the storm"><source src="${FILMS}/${s.id}.mp4" type="video/mp4"></video>
        <p class="lead">${s.say}</p>
        <figure class="flux">
      ${stormChart(loadStorm(s.id), s.line)}
          <figcaption>${TOP[s.line]} Bars: Kp for each three hours. Measured by NOAA; times in UT.</figcaption>
        </figure>
      </div>`).join("");

export const fillStorm = (page) => page.replace(/<!--storm:pick-->[\s\S]*?<!--\/storm:pick-->/, () => `<!--storm:pick-->${picker()}<!--/storm:pick-->`);

if (process.argv[1] === fileURLToPath(import.meta.url)) { writeFileSync(PAGE, fillStorm(readFileSync(PAGE, "utf8"))); console.log("wrote", PAGE); }
