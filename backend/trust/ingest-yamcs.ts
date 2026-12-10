/**
 * Offline Yamcs CSV import for customer inference logs (part of GAU-14).
 *
 * A Yamcs user exports a parameter archive to CSV: a time column (generation and/or reception
 * time, UTC ISO 8601) and one column per parameter, named by its fully qualified name (e.g.
 * `/myproject/ai/confidence`). This reads that file from disk, with no network and no
 * credentials, through a small mapping from Yamcs parameter names to trust-record fields.
 *
 * It is not a second ingest: the mapping compiles to an ordinary CSV `LogMapping` and the bytes go
 * through `ingestLog` unchanged, so validation, the file hash, row numbers, duplicate and order
 * checks are the same as for a generic CSV. On top of that this adds:
 * - the time column chosen by name, preferring the on-board generation time;
 * - an empty output cell reported as null (missing), never an empty value or 0;
 * - a warning listing every column the mapping ignores;
 * - each rejected row's line number in the file.
 *
 * UNVERIFIED: Yamcs' CSV header names vary by version and export path (Yamcs Web, yamcs-cli,
 * REST). Nothing here has been checked against a real Yamcs export; the adapter is tolerant on
 * time-column names and strict on everything else. It never fills in a value.
 */
import { ingestLog, mappingProblems, parseCsv, MAPPING_SCHEMA, type IngestReport, type LogMapping } from "./ingest.js";

export const YAMCS_MAPPING_SCHEMA = "gauss.yamcs-csv-mapping/0.1";

/** Trust-record fields a Yamcs parameter can feed. Several parameters may feed `output`; the others take one each. */
export const YAMCS_FIELDS = [
  "output",
  "spacecraftId",
  "modelId",
  "processorProfileId",
  "confidence",
  "latDeg",
  "lonDeg",
  "altKm",
  "tleLine1",
  "tleLine2",
  "modelFormat",
  "modelSha256",
  "runtime",
  "runtimeVersion",
] as const;
export type YamcsField = (typeof YAMCS_FIELDS)[number];

export interface YamcsCsvMapping {
  schema: typeof YAMCS_MAPPING_SCHEMA;
  id: string;
  version: string;
  format: "yamcs-csv";
  /** The time column by its exact header name. Without it, a generation-time column is found by name. */
  timeColumn?: string;
  /** Allow falling back to the ground reception time when the file has no generation time. Off by default. */
  allowReceptionTime?: boolean;
  /** Only for zone-less times the customer confirmed are UTC. */
  assumeUtc?: boolean;
  /** Yamcs parameter name (as in the CSV header) to trust-record field. */
  parameters: Record<string, YamcsField>;
  constants?: LogMapping["constants"];
  processorProfiles?: Record<string, string>;
}

export interface YamcsIngestReport extends Omit<IngestReport, "rejected"> {
  /** The header column the times were read from, and which Yamcs time it is. */
  time: { column: string; kind: "generation" | "reception" | "explicit" };
  rejected: Array<{ row: number; line: number; errors: string[] }>;
  warnings: string[];
}

/** Header names compared without case, spaces, underscores or hyphens. UNVERIFIED against real exports. */
const GENERATION = new Set(["generationtime", "gentime"]);
const RECEPTION = new Set(["receptiontime", "rectime"]);
const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
/** A UTF-8 byte-order mark (some exporters write one) is not part of the first column's name. */
const bare = (h: string) => h.replace(/^\uFEFF/, "");

export function isYamcsMapping(m: unknown): m is YamcsCsvMapping {
  return Boolean(m) && typeof m === "object" && (m as { format?: unknown }).format === "yamcs-csv";
}

/** The equivalent generic CSV mapping, reading times from `timeColumn`. */
function compile(m: YamcsCsvMapping, timeColumn: string): LogMapping {
  const columns: LogMapping["columns"] = { time: timeColumn };
  const output: string[] = [];
  for (const [param, field] of Object.entries(m.parameters)) {
    if (field === "output") output.push(param);
    else columns[field] = param;
  }
  if (output.length) columns.output = output;
  return {
    schema: MAPPING_SCHEMA,
    id: m.id,
    version: m.version,
    format: "csv",
    timeFormat: "iso",
    ...(m.assumeUtc === true ? { assumeUtc: true } : {}),
    columns,
    ...(m.constants ? { constants: m.constants } : {}),
    ...(m.processorProfiles ? { processorProfiles: m.processorProfiles } : {}),
  };
}

/** Why a Yamcs mapping can't be used, or an empty list. */
export function yamcsMappingProblems(m: unknown): string[] {
  if (!m || typeof m !== "object" || Array.isArray(m)) return ["mapping must be a JSON object"];
  const x = m as Partial<YamcsCsvMapping>;
  const p: string[] = [];
  if (x.schema !== YAMCS_MAPPING_SCHEMA) p.push(`schema must be "${YAMCS_MAPPING_SCHEMA}"`);
  if (x.format !== "yamcs-csv") p.push('format must be "yamcs-csv"');
  if (x.timeColumn !== undefined && (typeof x.timeColumn !== "string" || x.timeColumn.trim() === "")) p.push("timeColumn must be a header name");
  if (x.allowReceptionTime !== undefined && typeof x.allowReceptionTime !== "boolean") p.push("allowReceptionTime must be true or false");
  if (x.assumeUtc !== undefined && typeof x.assumeUtc !== "boolean") p.push("assumeUtc must be true or false");
  const params = x.parameters;
  if (!params || typeof params !== "object" || Array.isArray(params)) return [...p, "parameters must map Yamcs parameter names to fields"];
  const taken = new Map<string, string>();
  for (const [name, field] of Object.entries(params)) {
    if (name.trim() === "") p.push("a parameter name is empty");
    if (!(YAMCS_FIELDS as readonly string[]).includes(field as string)) {
      p.push(`parameter "${name}": field must be one of ${YAMCS_FIELDS.join(", ")}`);
      continue;
    }
    if (field === "output") continue;
    const prior = taken.get(field);
    if (prior !== undefined) p.push(`field ${field} is mapped from both "${prior}" and "${name}"`);
    else taken.set(field, name);
  }
  if (x.timeColumn !== undefined && Object.hasOwn(params, x.timeColumn)) p.push(`"${x.timeColumn}" is both the time column and a parameter`);
  if (p.length) return p;
  // Everything else (id, version, required fields, field pairs, constants) is the generic rule set.
  return mappingProblems(compile(x as YamcsCsvMapping, x.timeColumn ?? "time"));
}

/** The time column from the header, or why none can be chosen. */
function chooseTime(header: string[], m: YamcsCsvMapping): { column: string; kind: YamcsIngestReport["time"]["kind"] } | { error: string } {
  const named = header.map(bare);
  if (m.timeColumn !== undefined) {
    const hits = header.filter((_, i) => named[i] === m.timeColumn);
    if (hits.length === 1) return { column: hits[0], kind: "explicit" };
    return { error: hits.length ? `the header has "${m.timeColumn}" more than once` : `the header has no time column "${m.timeColumn}"` };
  }
  const pick = (set: Set<string>) => header.filter((_, i) => set.has(norm(named[i])));
  const gen = pick(GENERATION);
  if (gen.length > 1) return { error: `the header has several generation-time columns (${gen.map((h) => `"${bare(h)}"`).join(", ")}); set timeColumn` };
  if (gen.length === 1) return { column: gen[0], kind: "generation" };
  const rec = pick(RECEPTION);
  if (rec.length && !m.allowReceptionTime) {
    return { error: "the header has a reception time but no generation time; set allowReceptionTime only if the customer accepts ground reception time as the inference time" };
  }
  if (rec.length === 1) return { column: rec[0], kind: "reception" };
  if (rec.length > 1) return { error: `the header has several reception-time columns (${rec.map((h) => `"${bare(h)}"`).join(", ")}); set timeColumn` };
  return { error: `no generation-time column found in the header (${named.map((h) => `"${h}"`).join(", ")}); set timeColumn to the column that holds it` };
}

/** 1-based file line where each non-blank CSV row starts, in the order `ingestLog` numbers them (header first). */
function rowLines(rows: string[][]): number[] {
  const lines: number[] = [];
  let line = 1;
  for (const r of rows) {
    if (!(r.length === 1 && r[0] === "")) lines.push(line);
    line += 1 + r.reduce((n, cell) => n + (cell.match(/\n/g)?.length ?? 0), 0);
  }
  return lines;
}

/**
 * Ingest one Yamcs CSV export. A file-level problem (bad mapping, unreadable file, no usable time
 * column, a mapped parameter missing or repeated in the header) throws with the reason; row-level
 * problems are reported per row, with the row's line in the file.
 */
export function ingestYamcsCsv(bytes: Buffer, mapping: YamcsCsvMapping): YamcsIngestReport {
  const problems = yamcsMappingProblems(mapping);
  if (problems.length) throw new Error(`Mapping not usable: ${problems.join("; ")}`);
  const parsed = parseCsv(bytes.toString("utf8"));
  if ("error" in parsed) throw new Error(`Log not readable: ${parsed.error}`);
  const lines = rowLines(parsed.rows);
  const header = parsed.rows.find((r) => !(r.length === 1 && r[0] === ""));
  if (!header) throw new Error("Log not readable: the file is empty");

  const time = chooseTime(header, mapping);
  if ("error" in time) throw new Error(`Log not readable: ${time.error}`);
  const params = Object.keys(mapping.parameters);
  const twice = [time.column, ...params].filter((name) => header.filter((h) => h === name).length > 1);
  if (twice.length) throw new Error(`Log not readable: the header repeats ${twice.map((x) => `"${bare(x)}"`).join(", ")}, so its values are ambiguous`);

  const generic = compile(mapping, time.column);
  const report = ingestLog(bytes, generic);

  const used = new Set([time.column, ...params]);
  const ignored = header.filter((h) => !used.has(h)).map(bare);
  const warnings: string[] = [];
  if (time.kind === "reception") warnings.push(`times are ground reception times from "${bare(time.column)}", not on-board generation times`);
  if (ignored.length) warnings.push(`ignored ${ignored.length} column(s) not in the mapping: ${ignored.map((h) => `"${h}"`).join(", ")}`);

  // A Yamcs export leaves a cell empty when the parameter had no value at that time: missing, so null.
  const outputs = generic.columns.output as string[] | undefined;
  const accepted = report.accepted.map((a) => {
    const out = a.request.output;
    if (!outputs || !out || typeof out !== "object" || Array.isArray(out)) return a;
    const o = out as Record<string, unknown>;
    return { request: { ...a.request, output: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "" ? null : v])) } };
  });
  return {
    ...report,
    accepted,
    rejected: report.rejected.map((r) => ({ row: r.row, line: lines[r.row] ?? 0, errors: r.errors })),
    time: { column: bare(time.column), kind: time.kind },
    warnings,
  };
}
