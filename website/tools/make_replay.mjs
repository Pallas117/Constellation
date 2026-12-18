// Writes the data blocks of /gauss/replay/ from a real evidence pack, so the page can't say anything the pack doesn't.
// usage: node website/tools/make_replay.mjs   (website/test/site.test.mjs fails if the page and the pack drift apart)
//
// To refresh after the engine changes, from the repository root (use a temp GAUSS_BEDROCK_DIR):
//   npm run trust:ingest -- website/public/gauss/sample-inference-log.csv backend/trust/mappings/generic-csv.json \
//     --replay jan-2026 --pack <out>/pack.json --pdf <out>/pack.pdf --out <out>/records.jsonl --report <out>/report.json
// then copy pack.json and pack.pdf over public/gauss/replay/pack/, update replay-runs.json, and run this.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const pub = join(here, "..", "public");
const PAGES = { replay: join(pub, "gauss", "replay", "index.html"), gauss: join(pub, "gauss", "index.html") }; // /gauss/ shows the chart only
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const hhmm = (iso) => iso.slice(11, 16);
const short = (h) => h.slice(0, 12);

export function load() {
  const csv = readFileSync(join(pub, "gauss", "sample-inference-log.csv"), "utf8").trim().split("\n").map((l) => l.split(","));
  return {
    pack: JSON.parse(readFileSync(join(pub, "gauss", "replay", "pack", "sample-evidence-pack.json"), "utf8")),
    runs: JSON.parse(readFileSync(join(here, "replay-runs.json"), "utf8")),
    storm: JSON.parse(gunzipSync(readFileSync(join(here, "..", "..", "backend", "replay", "events", "jan-2026.json.gz")))),
    rows: csv.slice(1),
  };
}

// Customer-facing labels (GAU-73): everything a replay judges is screening evidence; a row sent back is blocked.
// The page says "screening evidence" once, above the rows, so each row needs one word.
const STATE = { consistent: ["nominal", "Consistent"], "degraded-context": ["degraded", "Degraded"], unknown: ["unknown", "Unknown"] };

// Every judged row carries this note; the page says it once, under the rows (the test checks it is on all of them).
export const ORBIT = /^South Atlantic Anomaly not assessed/;

// Plain words for a row sent back; an unknown message stops the build rather than going out unexplained. The pack has the originals.
const PLAIN = [
  [/^duplicate of row (\d+)/, (m) => `Same as row ${m[1]}`],
  [/has no time zone/, () => "No time zone"],
  [/^device "([^"]+)" is not in the mapping/, (m) => `Unknown processor: ${m[1]}`],
  [/sha256 must be 64 hex characters/, () => "Model hash incomplete"],
  [/format must be one of/, () => "No model format"],
];
const plain = (s) => {
  for (const [rx, say] of PLAIN) { const m = s.match(rx); if (m) return say(m); }
  throw new Error(`no plain words for: ${s}`);
};

const FROM = Date.parse("2026-01-19T02:00:00Z"), HOURS = 4, TOP = 24, R = 12;
const n = (v) => v.toFixed(1);
const AMBER = "#E7B14A", WARM = "#F3F0E8", MUTED = "#87938E", RED = "var(--danger)";

// One picture, drawn twice: wide, and narrow for phones so nothing scrolls sideways (site.css shows one of them).
// A cover slides off it to the right, so each row appears when the storm reaches it. The cover is a decoration:
// without animation, or with reduced motion, it is never painted and the finished chart is there from the start.
function drawing({ pack, storm, rows }, { cls, W, H, L }) {
  const BOTTOM = H - 74, lane = H - 18, end = FROM + HOURS * 3600e3;
  const x = (iso) => L + ((Date.parse(iso) - FROM) / (HOURS * 3600e3)) * (W - L - R);
  const y = (pfu) => BOTTOM - ((Math.log10(pfu) - 1) / 1.5) * (BOTTOM - TOP); // 10 to about 316 pfu, log scale
  const pts = storm.protons.filter(([t, v]) => Date.parse(t) >= FROM && Date.parse(t) <= end && v > 0);
  const crossed = hhmm(pts.find(([, v]) => v >= 100)[0]);
  const line = pts.map(([t, v], i) => `${i ? "L" : "M"}${n(x(t))} ${n(y(v))}`).join("");
  const dots = pack.records.map((r, i) => {
    const t = r.inference.time, v = r.environment.particleFlux.value.value, fill = STATE[r.verdict.value][0] === "degraded" ? AMBER : WARM;
    const cx = n(x(t)), cy = n(y(v)), up = i % 2 ? -14 : 26; // labels alternate so close rows don't collide
    return `<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${BOTTOM}" stroke="${fill}" stroke-opacity=".35"/><circle cx="${cx}" cy="${cy}" r="7" fill="${fill}"/><text x="${cx}" y="${n(y(v) + up)}" text-anchor="middle" class="num" fill="${fill}">${r.inference.ingest.row}</text>`;
  }).join("");
  // A row sent back has no place on the curve: it drops to the lane below. With no time zone it has no place in time either.
  const back = pack.inputs.log.rejected.map((r) => {
    const time = rows[r.row - 1][0], placed = /(Z|[+-]\d\d:\d\d)$/.test(time);
    return placed ? `<text x="${n(x(time))}" y="${lane}" text-anchor="middle" fill="${RED}">✕ ${r.row}</text>`
      : `<text x="${W - R}" y="${lane}" text-anchor="end" fill="${RED}">✕ ${r.row} when?</text>`;
  }).join("");
  const hours = Array.from({ length: HOURS + 1 }, (_, h) => { const t = new Date(FROM + h * 3600e3).toISOString(); return `<text x="${n(x(t))}" y="${BOTTOM + 22}" text-anchor="${h === 0 ? "start" : h === HOURS ? "end" : "middle"}" fill="${MUTED}">${hhmm(t)}</text>`; }).join("");
  const on = (degraded) => pack.records.filter((r) => (STATE[r.verdict.value][0] === "degraded") === degraded).map((r) => r.inference.ingest.row).join(", ");
  const said = `Protons measured by GOES, 02:00 to 06:00 UTC, 19 January 2026. They cross NOAA's S2 level at ${crossed}. Rows ${on(false)} ran before it, rows ${on(true)} after. Rows ${pack.inputs.log.rejected.map((r) => r.row).join(" and ")} were sent back.`;
  return `<svg class="${cls}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(said)}">
        <path d="${line}" fill="none" stroke="${WARM}" stroke-width="2" stroke-linejoin="round"/>${dots}${back}
        <svg x="${L}" y="0" width="${W - L}" height="${H}"><g class="sweep"><rect width="${W}" height="${H}" fill="#050505"/><line y2="${BOTTOM}" stroke="${AMBER}" stroke-width="2"/></g></svg>
        <rect x="${L}" y="${TOP}" width="${W - L - R}" height="${n(y(100) - TOP)}" fill="${AMBER}" fill-opacity=".08"/><line x1="${L}" y1="${n(y(100))}" x2="${W - R}" y2="${n(y(100))}" stroke="${AMBER}" stroke-dasharray="5 5"/>
        <text x="${L + 8}" y="${TOP + 18}" fill="${AMBER}">S2 storm</text><text x="${L - 6}" y="${n(y(100) + 4)}" text-anchor="end" fill="${MUTED}">100</text><text x="${L - 6}" y="${BOTTOM}" text-anchor="end" fill="${MUTED}">10</text>
        <line x1="${L}" y1="${BOTTOM}" x2="${W - R}" y2="${BOTTOM}" stroke="#252A2A"/>${hours}
      </svg>`;
}
const chart = (d) => drawing(d, { cls: "wide", W: 960, H: 380, L: 40 }) + "\n      " + drawing(d, { cls: "narrow", W: 360, H: 340, L: 32 });

function rowsList({ pack, rows }) {
  const judged = new Map(pack.records.map((r) => [r.inference.ingest.row, r]));
  const back = new Map(pack.inputs.log.rejected.map((r) => [r.row, r.errors]));
  return `<ol class="run">\n` + rows.map((c, i) => {
    const row = i + 1, r = judged.get(row), [time, , , label, score] = c;
    const said = `<span class="t">${row}</span><b>${esc(time.slice(11))}</b><span class="what">&ldquo;${esc(label)}&rdquo; ${esc(score)}</span>`;
    const line = (context, cls, word, detail) =>
      `      <li${r ? "" : ' class="back"'}><details class="replay-row" id="row-${row}"><summary>${said}<span class="env">${esc(context)}</span><span class="st ${cls}">${word}</span></summary><div class="row-proof"><b>${esc(c[2])}</b>${detail}</div></details></li>`;
    if (!r) {
      const errors = back.get(row).map(plain);
      const action = errors.map(reason => reason === "No time zone"
        ? "Confirm the time zone before replaying this detection."
        : reason.startsWith("Same as row ") ? "Remove the duplicate before replaying this log."
        : "Correct the input before replaying this log.");
      return line(errors.join(" · "), "blocked", "Sent back", `<p>${esc(action.join(" "))} No trust record was issued.</p>`);
    }
    const e = r.environment, flux = e.particleFlux, [cls, word] = STATE[r.verdict.value];
    const reason = r.verdict.reasons.filter(s => !ORBIT.test(s)).map(esc).join(". ");
    const source = `${flux.source} · ${hhmm(flux.observedAt)} UTC · ${flux.ageSeconds} s old at inference`;
    return line(`${e.radiation.value.label} · ${Math.round(flux.value.value)} pfu`, cls, word,
      `<p>${reason}</p><p>${esc(source)}</p><a href="#pack">Evidence pack</a> <code>${esc(r.recordId)}</code>`);
  }).join("\n") + `\n    </ol>`;
}

// The chain, with both real reruns in it: the same log, and the log with one digit changed. A checkbox (no script) swaps them.
function hashes({ pack, runs }) {
  const link = (name, one, two, changed) => `      <li><span class="t">${name}</span><code>${short(one)}</code><code class="off">${short(two)}<span class="sr"> same</span></code><code class="on">${short(changed)}<span class="sr"> different</span></code></li>`;
  return `<ol class="chain">
      <li class="head" aria-hidden="true"><span class="t"></span><span>Run 1</span><span>Run 2</span></li>
${pack.chain.links.map((l, i) => link(`Row ${pack.records[i].inference.ingest.row}`, l.link, runs.run2.links[i], runs.changed.links[i])).join("\n")}
${link("Pack", pack.packHash, runs.run2.packHash, runs.changed.packHash)}
    </ol>`;
}

const facts = ({ pack }) => `<dl class="report-head">
      <div><dt>Log, SHA-256</dt><dd class="hash">${pack.inputs.log.fileSha256}</dd></div>
      <div><dt>Space-weather archive, SHA-256</dt><dd class="hash">${pack.inputs.environment.archiveSha256}</dd></div>
      <div><dt>Pack hash</dt><dd class="hash">${pack.packHash}</dd></div>
      <div><dt>Software build</dt><dd class="hash">${pack.inputs.software.commit}</dd></div>
    </dl>`;

function orin({ runs: { orin: o } }) {
  const back = new Map(o.rejected.map((r) => [r.row, r.errors]));
  return `<ol class="cells">${Array.from({ length: o.rows }, (_, i) => i + 1).map((row) => back.has(row)
    ? `<li class="back"><b>✕ ${row}</b> ${back.get(row).map(plain).map(esc).join("; ")}</li>` : `<li><b>✓ ${row}</b> Judged</li>`).join("")}</ol>`;
}

export const blocks = (d) => ({ chart: chart(d), rows: rowsList(d), hashes: hashes(d), facts: facts(d), orin: orin(d) });

export function fill(page, d, only = null) {
  for (const [id, body] of Object.entries(blocks(d))) {
    if (only && !only.includes(id)) continue;
    const rx = new RegExp(`<!--replay:${id}-->[\\s\\S]*?<!--/replay:${id}-->`);
    if (!rx.test(page)) throw new Error(`no ${id} block on the page`);
    page = page.replace(rx, () => `<!--replay:${id}-->${body}<!--/replay:${id}-->`);
  }
  return page;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const d = load();
  for (const [name, file] of Object.entries(PAGES)) {
    writeFileSync(file, fill(readFileSync(file, "utf8"), d, name === "gauss" ? ["chart"] : null));
    console.log("wrote", file);
  }
}
