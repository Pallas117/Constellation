import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ingestLog, MAPPING_SCHEMA, type LogMapping } from "./ingest.js";
import { ingestYamcsCsv, isYamcsMapping, yamcsMappingProblems, type YamcsCsvMapping } from "./ingest-yamcs.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// Synthetic Yamcs-style exports (made up for these tests, not from a real Yamcs or a customer).
const csv = readFileSync(here("fixtures/yamcs-synthetic-inferences.csv"));
const malformed = readFileSync(here("fixtures/yamcs-synthetic-malformed.csv"));
const mapping = JSON.parse(readFileSync(here("fixtures/yamcs-synthetic-mapping.json"), "utf8")) as YamcsCsvMapping;
const small: YamcsCsvMapping = {
  schema: "gauss.yamcs-csv-mapping/0.1",
  id: "t",
  version: "1",
  format: "yamcs-csv",
  parameters: { "/a/label": "output", "/a/model": "modelId" },
  constants: { spacecraftId: "S1" },
};
const run = (text: string, m: Partial<YamcsCsvMapping> = {}) => ingestYamcsCsv(Buffer.from(text), { ...small, ...m });

test("yamcs csv: parameters map to record fields through the mapping, with file hash and row provenance (GAU-14)", () => {
  assert.equal(isYamcsMapping(mapping), true);
  assert.deepEqual(yamcsMappingProblems(mapping), []);
  const r = ingestYamcsCsv(csv, mapping);
  const sha = createHash("sha256").update(csv).digest("hex");
  assert.deepEqual(r.file, { sha256: sha, bytes: csv.length, rows: 4 });
  assert.deepEqual(r.rejected, []);
  const first = r.accepted[0].request;
  assert.equal(first.time, "2026-01-19T02:10:00.000Z");
  assert.equal(first.spacecraftId, "DEMO-SAT-1");
  assert.equal(first.modelId, "cloudmask-v3.2");
  assert.deepEqual(first.output, { "/DEMO/ai/label": "clear" });
  assert.equal(first.confidence, 0.94);
  assert.deepEqual(first.ephemeris, { latDeg: 12.4, lonDeg: 101.7, altKm: 525 });
  assert.deepEqual(first.ingest, { fileSha256: sha, row: 1, mappingId: "yamcs-synthetic-example", mappingVersion: "0.1.0" });
  assert.deepEqual(r.accepted[3].request.output, { "/DEMO/ai/label": "vessel, small" });
});

test("yamcs csv: the generation-time column is chosen by name over reception time; reception time only when allowed (GAU-14)", () => {
  const r = ingestYamcsCsv(csv, mapping);
  assert.deepEqual(r.time, { column: "Generation Time", kind: "generation" });
  assert.equal(r.accepted[1].request.time, "2026-01-19T02:11:00.000Z", "generation time, not the 02:14 reception time");
  // Header spellings vary by export path (UNVERIFIED); case, spaces, underscores and a BOM don't matter.
  for (const h of ["generationTime", "GENERATION_TIME", "\uFEFFgentime"]) {
    assert.equal(run(`${h},/a/label,/a/model\n2026-01-19T02:10:00Z,x,m\n`).accepted.length, 1, h);
  }
  const recOnly = "Reception Time,/a/label,/a/model\n2026-01-19T02:10:00Z,x,m\n";
  assert.throws(() => run(recOnly), /reception time but no generation time; set allowReceptionTime/);
  const allowed = run(recOnly, { allowReceptionTime: true });
  assert.deepEqual(allowed.time, { column: "Reception Time", kind: "reception" });
  assert.match(allowed.warnings[0], /ground reception times from "Reception Time", not on-board generation times/);
  // A bare "Time" could be either: it needs an explicit timeColumn.
  const bareTime = "Time,/a/label,/a/model\n2026-01-19T02:10:00Z,x,m\n";
  assert.throws(() => run(bareTime), /no generation-time column found .*set timeColumn/);
  assert.deepEqual(run(bareTime, { timeColumn: "Time" }).time, { column: "Time", kind: "explicit" });
  assert.throws(() => run(bareTime, { timeColumn: "Gen" }), /no time column "Gen"/);
  assert.throws(() => run("Generation Time,gentime,/a/label,/a/model\n"), /several generation-time columns/);
});

test("yamcs csv: an empty cell is missing (null), never 0 or an empty value (GAU-14)", () => {
  const r = ingestYamcsCsv(csv, mapping);
  const [, noScore, noLabel] = r.accepted.map((a) => a.request);
  assert.equal(noScore.confidence, null, "empty confidence is missing, not 0");
  assert.equal(noScore.ephemeris, null, "empty position cells mean no ephemeris, not 0,0,0");
  assert.deepEqual(noLabel.output, { "/DEMO/ai/label": null }, "empty output cell is null, not an empty string");
  assert.equal(noLabel.confidence, 0.71);
  // A partly empty position is rejected, never completed.
  const partial = run("Generation Time,/a/label,/a/model,/a/lat,/a/lon,/a/alt\n2026-01-19T02:10:00Z,x,m,12,,525\n", {
    parameters: { ...small.parameters, "/a/lat": "latDeg", "/a/lon": "lonDeg", "/a/alt": "altKm" },
  });
  assert.equal(partial.accepted.length, 0);
  assert.equal(partial.rejected.length, 1);
});

test("yamcs csv: a row without a valid timestamp is rejected with its line number; every row is accounted for (GAU-14)", () => {
  const r = ingestYamcsCsv(malformed, { ...small, parameters: { "/DEMO/ai/label": "output", "/DEMO/ai/confidence": "confidence", "/DEMO/ai/model": "modelId" } });
  assert.equal(r.accepted.length + r.rejected.length, r.file.rows);
  assert.deepEqual(r.accepted.map((a) => a.request.ingest.row), [1, 5]);
  assert.deepEqual(r.rejected, [
    { row: 2, line: 3, errors: ["time is empty"] },
    { row: 3, line: 4, errors: ['time "yesterday" is not an ISO 8601 date and time'] },
    { row: 4, line: 6, errors: ['time "2026-01-19T02:12:00" has no time zone; set assumeUtc in the mapping only if the customer confirms UTC'] },
    { row: 6, line: 9, errors: ["row has 3 fields, the header has 4"] },
    { row: 7, line: 10, errors: ["confidence must be a number from 0 to 1"] },
  ]);
  assert.throws(() => run('Generation Time,/a/label,/a/model\n2026-01-19T02:10:00Z,"x,m\n'), /Log not readable: .*quoted field never closes/);
});

test("yamcs csv: unknown columns are ignored and listed in a warning; mapped parameters must be present once (GAU-14)", () => {
  const r = ingestYamcsCsv(csv, mapping);
  assert.deepEqual(r.warnings, ['ignored 2 column(s) not in the mapping: "Reception Time", "/DEMO/eps/battery_v"']);
  assert.ok(r.accepted.every((a) => !JSON.stringify(a.request).includes("battery")), "an ignored column never reaches a record");
  assert.throws(() => run("Generation Time,/a/label\n2026-01-19T02:10:00Z,x\n"), /no column "\/a\/model" named in the mapping/);
  assert.throws(() => run("Generation Time,/a/label,/a/model,/a/label\n"), /repeats "\/a\/label"/);
  assert.match(yamcsMappingProblems({ ...small, parameters: { "/a": "modelId", "/b": "modelId" } }).join(), /modelId is mapped from both/);
  assert.match(yamcsMappingProblems({ ...small, parameters: { "/a": "time" } }).join(), /field must be one of/);
  assert.match(yamcsMappingProblems({ ...small, constants: {} }).join(), /spacecraftId needs a column or a constant/);
});

test("yamcs csv: a Yamcs export gives the same requests as the equivalent generic CSV (GAU-14)", () => {
  // The same rows written as a generic CSV: other time column name, columns in another order,
  // no reception time or unknown parameter.
  const generic = [
    "inference_time,/DEMO/ai/model,/DEMO/ai/label,/DEMO/ai/confidence,/DEMO/adcs/alt_km,/DEMO/adcs/lat_deg,/DEMO/adcs/lon_deg",
    "2026-01-19T02:10:00.000Z,cloudmask-v3.2,clear,0.94,525,12.4,101.7",
    "2026-01-19T02:11:00.000Z,cloudmask-v3.2,cloud,,,,",
    '2026-01-19T02:13:00.000Z,cloudmask-v3.2,"vessel, small",0.88,526,13.1,102.6',
    "",
  ].join("\n");
  const gm: LogMapping = {
    schema: MAPPING_SCHEMA,
    id: "generic",
    version: "1",
    format: "csv",
    timeFormat: "iso",
    columns: {
      time: "inference_time",
      modelId: "/DEMO/ai/model",
      output: ["/DEMO/ai/label"],
      confidence: "/DEMO/ai/confidence",
      latDeg: "/DEMO/adcs/lat_deg",
      lonDeg: "/DEMO/adcs/lon_deg",
      altKm: "/DEMO/adcs/alt_km",
    },
    constants: { spacecraftId: "DEMO-SAT-1" },
  };
  const strip = (reqs: Array<{ request: { ingest: unknown } }>) => reqs.map(({ request: { ingest: _ingest, ...rest } }) => rest);
  const fromGeneric = strip(ingestLog(Buffer.from(generic), gm).accepted);
  // The generic file has no row with an empty label (there an empty cell stays ""), so drop that row here.
  const fromYamcs = strip(ingestYamcsCsv(csv, mapping).accepted.filter((a) => a.request.ingest.row !== 3));
  assert.equal(fromGeneric.length, 3);
  assert.deepEqual(fromYamcs, fromGeneric);
});
