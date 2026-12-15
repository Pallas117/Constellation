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
const PAGE = join(pub, "gauss", "replay", "index.html");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const hhmm = (iso) => iso.slice(11, 16);
// The zone message ends with setup advice for whoever runs the tool; the page keeps the finding and says it is shortened.
const finding = (s) => esc(s.split("; set assumeUtc")[0]);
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
const STATE = { consistent: ["nominal", "Screening · consistent"], "degraded-context": ["degraded", "Screening · degraded"], unknown: ["unknown", "Unknown"] };

// Every judged row carries this note; the page says it once, under the rows (the test checks it is on all of them).
export const ORBIT = /^South Atlantic Anomaly not assessed/;

const FROM = Date.parse("2026-01-19T00:00:00Z"), HOURS = 8, W = 800, H = 300, L = 52, R = 16, TOP = 30, BOTTOM = 262;
const x = (iso) => L + ((Date.parse(iso) - FROM) / (HOURS * 3600e3)) * (W - L - R);
const y = (pfu) => BOTTOM - ((Math.log10(pfu) - 1) / 2) * (BOTTOM - TOP); // 10 to 1,000 pfu, log scale
const n = (v) => v.toFixed(1);

function chart({ pack, storm }) {
  const end = FROM + HOURS * 3600e3;
  const pts = storm.protons.filter(([t, v]) => Date.parse(t) >= FROM && Date.parse(t) <= end && v > 0);
  const line = pts.map(([t, v], i) => `${i ? "L" : "M"}${n(x(t))} ${n(y(v))}`).join("");
  const dots = pack.records.map((r) => {
    const v = r.environment.particleFlux.value.value, [cls] = STATE[r.verdict.value];
    const fill = cls === "degraded" ? "#E7B14A" : "#F3F0E8";
    const cx = n(x(r.inference.time)), cy = n(y(v));
    return `<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${BOTTOM}" stroke="${fill}" stroke-opacity=".35"/><circle cx="${cx}" cy="${cy}" r="6" fill="${fill}"/><text x="${n(x(r.inference.time) - 5)}" y="${n(y(v) + 22)}" text-anchor="end" fill="${fill}">${r.inference.ingest.row}</text>`;
  }).join("\n        ");
  const hours = [0, 2, 4, 6, 8].map((h) => { const t = new Date(FROM + h * 3600e3).toISOString(); return `<text x="${n(x(t))}" y="284" text-anchor="${h === 0 ? "start" : h === 8 ? "end" : "middle"}" fill="#87938E">${hhmm(t)}</text>`; }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="flux-t">
        <title id="flux-t">Proton flux measured by GOES, 00:00 to 08:00 UTC on 19 January 2026, crossing the S2 level at ${hhmm(pts.find(([, v]) => v >= 100)[0])}. Rows 1 and 2 ran below it; rows 4, 6 and 7 ran above it.</title>
        <rect x="${L}" y="${TOP}" width="${W - L - R}" height="${n(y(100) - TOP)}" fill="#E7B14A" fill-opacity=".08"/>
        <line x1="${L}" y1="${n(y(100))}" x2="${W - R}" y2="${n(y(100))}" stroke="#E7B14A" stroke-dasharray="5 5"/>
        <text x="${L + 8}" y="${n(y(100) - 8)}" fill="#E7B14A">S2 and above: 100 pfu</text>
        <line x1="${L}" y1="${BOTTOM}" x2="${W - R}" y2="${BOTTOM}" stroke="#252A2A"/>
        <text x="${L - 8}" y="${n(y(1000) + 5)}" text-anchor="end" fill="#87938E">1,000</text><text x="${L - 8}" y="${n(y(100) + 5)}" text-anchor="end" fill="#87938E">100</text><text x="${L - 8}" y="${BOTTOM}" text-anchor="end" fill="#87938E">10</text>
        <path d="${line}" fill="none" stroke="#F3F0E8" stroke-width="2" stroke-linejoin="round"/>
        ${dots}
        ${hours}
      </svg>`;
}

function rowsList({ pack, rows }) {
  const judged = new Map(pack.records.map((r) => [r.inference.ingest.row, r]));
  const back = new Map(pack.inputs.log.rejected.map((r) => [r.row, r.errors]));
  return `<ol class="run">\n` + rows.map((c, i) => {
    const row = i + 1, r = judged.get(row), [time, sat, model, label, score] = c;
    const who = `<span class="t">Row ${row}</span><span class="what"><b>${esc(time.slice(11))}</b> ${esc(sat)} · ${esc(model)} said &ldquo;${esc(label)}&rdquo;, ${esc(score)}</span>`;
    if (!r) return `      <li class="back">${who}<span class="env">Not judged</span><span class="st blocked">Blocked · sent back</span><span class="why">${back.get(row).map(finding).join("; ")}</span></li>`;
    const e = r.environment, [cls, word] = STATE[r.verdict.value];
    return `      <li>${who}<span class="env">${e.radiation.value.label} · ${e.geomagnetic.value.label} · ${Math.round(e.particleFlux.value.value)} pfu</span><span class="st ${cls}">${word}</span><span class="why">${r.verdict.reasons.filter((s) => !ORBIT.test(s)).map(esc).join(".<br>")}</span></li>`;
  }).join("\n") + `\n    </ol>`;
}

function hashes({ pack, runs }) {
  const body = pack.chain.links.map((l, i) => `        <tr><td>Row ${pack.records[i].inference.ingest.row}</td><td>${short(l.link)}</td><td class="same">${short(runs.run2.links[i])}</td><td class="diff">${short(runs.changed.links[i])}</td></tr>`).join("\n");
  return `<div class="tw"><table class="table mono hashes">
      <thead><tr><th>Link</th><th>Run 1</th><th>Run 2, same log</th><th>One digit changed</th></tr></thead>
      <tbody>
${body}
        <tr><td>Whole pack</td><td>${short(pack.packHash)}</td><td class="same">${short(runs.run2.packHash)}</td><td class="diff">${short(runs.changed.packHash)}</td></tr>
      </tbody>
    </table></div>`;
}

const facts = ({ pack }) => `<dl class="report-head">
      <div><dt>Log, SHA-256</dt><dd class="hash">${pack.inputs.log.fileSha256}</dd></div>
      <div><dt>Space-weather archive, SHA-256</dt><dd class="hash">${pack.inputs.environment.archiveSha256}</dd></div>
      <div><dt>Pack hash</dt><dd class="hash">${pack.packHash}</dd></div>
      <div><dt>Software build</dt><dd class="hash">${pack.inputs.software.commit}</dd></div>
    </dl>`;

// Plain words for the Orin log's rejections; an unknown message stops the build rather than going out unexplained.
const PLAIN = [
  [/^duplicate of row (\d+)/, (m) => `The same answer as row ${m[1]}, logged twice`],
  [/^device "([^"]+)" is not in the mapping/, (m) => `${m[1]}: a processor we had not been told about`],
  [/sha256 must be 64 hex characters/, () => "The model file's hash is incomplete, so we can't say which model ran"],
  [/format must be one of/, () => "The model format is missing"],
];
const plain = (s) => {
  for (const [rx, say] of PLAIN) { const m = s.match(rx); if (m) return say(m); }
  throw new Error(`no plain words for: ${s}`);
};

const orin = ({ runs: { orin: o } }) => `<p class="lead">${o.rows} rows in: ${o.accepted} judged, ${o.rejected.length} sent back.</p>
    <div class="tw"><table class="table mono">
      <thead><tr><th>Row</th><th>State</th><th>Why it was sent back</th></tr></thead>
      <tbody>${o.rejected.map((r) => `<tr><td>${r.row}</td><td><span class="st blocked">Blocked</span></td><td>${r.errors.map(plain).map(esc).join("; ")}</td></tr>`).join("")}</tbody>
    </table></div>`;

export const blocks = (d) => ({ chart: chart(d), rows: rowsList(d), hashes: hashes(d), facts: facts(d), orin: orin(d) });

export function fill(page, d) {
  for (const [id, body] of Object.entries(blocks(d))) {
    const rx = new RegExp(`<!--replay:${id}-->[\\s\\S]*?<!--/replay:${id}-->`);
    if (!rx.test(page)) throw new Error(`no ${id} block on the page`);
    page = page.replace(rx, () => `<!--replay:${id}-->${body}<!--/replay:${id}-->`);
  }
  return page;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(PAGE, fill(readFileSync(PAGE, "utf8"), load()));
  console.log("wrote", PAGE);
}
