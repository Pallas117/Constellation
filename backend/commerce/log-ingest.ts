import type { EnvironmentHistory } from "../trust/environment.js";
import { ingestLog, type LogMapping } from "../trust/ingest.js";
import { ingestYamcsCsv, isYamcsMapping } from "../trust/ingest-yamcs.js";
import { builtInMappings } from "../trust/pilot-run.js";
import { buildTrustRecord, type TrustRecord } from "../trust/record.js";
import { ORG_CAPS, OrgStorageError, type OrgFiles, type UploadType } from "./org-storage.js";

/**
 * A customer's own log, scored and stored for its organisation (GAU-298): the work behind
 * POST /api/v1/data/trust/ingest. The route has already resolved the organisation from the API
 * key; nothing here reads one from the request.
 *
 * It runs in one go, with no awaits, so one organisation's uploads can't overlap. That also means
 * it holds up the server while it runs, hence the row cap.
 */

/** Measured 16 Dec 2026: a record is about 5 KB, and 1,000 take about 0.3 s. A full 1 MB log could otherwise give 130 MB. */
export const MAX_INGEST_ROWS = 1_000;
/** The mapping's id and version are copied into every record, so a customer's mapping is kept small. */
export const MAX_MAPPING_BYTES = 16_384;
const MAX_MAPPING_NAME = 128;

export interface IngestResult {
  id: string;
  file: { sha256: string; bytes: number; rows: number };
  mapping: { id: string; version: string };
  scored: number;
  rejected: Array<{ row: number; errors: string[] }>;
  records: TrustRecord[];
}

/** `message` is safe to send to the customer. */
export class IngestRefused extends Error {
  constructor(
    readonly status: 400 | 409 | 413 | 429,
    message: string,
  ) {
    super(message);
  }
}

const refuse = (message: string): never => {
  throw new IngestRefused(400, message);
};

/** The log and mapping from an untrusted body. Any other field, such as an organisation id, is ignored. */
function parseBody(body: unknown): { log: Buffer; mapping: unknown } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (typeof b.log !== "string" || b.log === "") return refuse("log is required: the file's text, as a string");
  const log = Buffer.from(b.log, "utf8");
  if (log.length > ORG_CAPS.uploadBytes) throw new IngestRefused(413, `The log is over ${ORG_CAPS.uploadBytes} bytes`);
  if ((b.mapping == null) === (b.mappingId == null)) return refuse("Send either mapping (your own) or mappingId (a built-in one)");
  if (b.mappingId != null) {
    const known = builtInMappings();
    return { log, mapping: known.find((m) => m.id === b.mappingId) ?? refuse(`mappingId must be one of ${known.map((m) => m.id).join(", ")}`) };
  }
  if (Buffer.byteLength(JSON.stringify(b.mapping), "utf8") > MAX_MAPPING_BYTES) return refuse(`The mapping is over ${MAX_MAPPING_BYTES} bytes`);
  const { id, version } = b.mapping as { id?: unknown; version?: unknown };
  if ([id, version].some((v) => typeof v === "string" && v.length > MAX_MAPPING_NAME)) return refuse(`The mapping's id and version must be at most ${MAX_MAPPING_NAME} characters`);
  return { log, mapping: b.mapping };
}

function readLog(log: Buffer, mapping: unknown) {
  try {
    return isYamcsMapping(mapping) ? ingestYamcsCsv(log, mapping) : ingestLog(log, mapping as LogMapping);
  } catch (err) {
    // ingestLog's own reasons name only the customer's columns; anything else stays generic.
    const reason = err instanceof Error && /^(Mapping not usable|Log not readable): /.test(err.message) ? err.message : "The log could not be read with this mapping";
    return refuse(reason);
  }
}

export interface IngestContext {
  files: OrgFiles;
  history: EnvironmentHistory;
  /** Longest age of a row that is scored: the plan's lookback. Older logs need a replay (GAU-299). */
  maxLookbackMs: number;
  pointsLeft: number;
  now: Date;
  /** Logs the issued records for invoicing. If it throws, nothing is issued and the upload is removed. */
  issue: (records: TrustRecord[]) => void;
}

export function ingestUpload(body: unknown, ctx: IngestContext): IngestResult {
  const { log, mapping } = parseBody(body);
  const report = readLog(log, mapping);
  if (report.file.rows === 0) return refuse("The log has no rows");
  if (report.file.rows > MAX_INGEST_ROWS) return refuse(`The log has ${report.file.rows} rows; send at most ${MAX_INGEST_ROWS} rows at a time`);

  const oldest = ctx.now.getTime() - ctx.maxLookbackMs;
  const due = report.accepted.filter((a) => Date.parse(a.request.time) >= oldest);
  const rejected = [
    ...report.rejected.map(({ row, errors }) => ({ row, errors })),
    ...report.accepted
      .filter((a) => Date.parse(a.request.time) < oldest)
      .map((a) => ({ row: a.request.ingest.row, errors: ["time is older than this plan's lookback; older logs are covered by a replay pilot"] })),
  ].sort((a, b) => a.row - b.row);
  if (due.length > ctx.pointsLeft) throw new IngestRefused(429, `This log needs ${due.length} records and today's data budget has ${ctx.pointsLeft} left; it resets at 00:00 UTC`);
  const records = due.map((a) => buildTrustRecord(a.request, ctx.history, { nowMs: ctx.now.getTime() }));

  const type: UploadType = (mapping as LogMapping).format === "json" || (mapping as LogMapping).format === "jsonl" ? (mapping as { format: UploadType }).format : "csv";
  let id: string | undefined;
  try {
    id = ctx.files.saveUpload(log, type, ctx.now).id;
    const summary = { id, file: report.file, mapping: report.mapping, scored: records.length, rejected };
    ctx.files.saveResult(id, "report.json", Buffer.from(JSON.stringify(summary)), ctx.now);
    ctx.files.saveResult(id, "records.jsonl", Buffer.from(records.map((r) => JSON.stringify(r) + "\n").join("")), ctx.now);
    ctx.issue(records);
    return { ...summary, records };
  } catch (err) {
    // All or nothing: no upload stays that was not answered and invoiced.
    if (id) ctx.files.remove(id);
    if (err instanceof OrgStorageError) throw new IngestRefused(err.code === "file-too-large" ? 413 : 409, err.message);
    throw err;
  }
}

/** A stored upload's result as it was first answered, or undefined when this organisation has none by that id. */
export function readIngest(files: OrgFiles, id: string): IngestResult | undefined {
  const report = files.readResult(id, "report.json");
  const records = files.readResult(id, "records.jsonl");
  if (!report || !records) return undefined;
  return {
    ...(JSON.parse(report.toString("utf8")) as Omit<IngestResult, "records">),
    records: records.toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TrustRecord),
  };
}
