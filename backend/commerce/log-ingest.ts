import type { ArchiveProvider, ArchiveWindow } from "../trust/archive-history.js";
import type { EnvironmentHistory } from "../trust/environment.js";
import { ingestLog, type LogMapping } from "../trust/ingest.js";
import { ingestYamcsCsv, isYamcsMapping } from "../trust/ingest-yamcs.js";
import { builtInMappings } from "../trust/pilot-run.js";
import { buildTrustRecord, type TrustRecord } from "../trust/record.js";
import { ReplayBusy } from "../trust/replay-queue.js";
import { ORG_CAPS, type OrgFiles, type UploadType } from "./org-storage.js";

/**
 * A customer's own log, scored and stored for its organisation (GAU-298): the work behind
 * POST /api/v1/data/trust/ingest. The route has already resolved the organisation from the API
 * key; nothing here reads one from the request.
 *
 * Recent rows are scored from the live feed. Older ones (most pilot logs) are scored against the
 * stored space-weather window that covers them (GAU-299). Only that replay is waited for; the rest
 * runs in one go and holds up the server while it does, hence the row cap. The route lets an
 * organisation run one upload at a time.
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
  /** The stored window older rows were scored against, or null. */
  pastWindow: ArchiveWindow | null;
  scored: number;
  rejected: Array<{ row: number; errors: string[] }>;
  records: TrustRecord[];
}

/** `message` is safe to send to the customer. */
export class IngestRefused extends Error {
  constructor(
    readonly status: 400 | 413 | 429 | 503,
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
  /** Asked for again after a replay, so an upload can't be stored for a pilot whose end date changed meanwhile. */
  files: () => OrgFiles;
  history: EnvironmentHistory;
  /** Past space weather for rows older than the live lookback (GAU-299); absent when not offered. */
  archives?: ArchiveProvider;
  /** Takes one of the organisation's replays for today; false when none is left. */
  takeReplay: () => boolean;
  /** Gives it back when the replay didn't run. */
  returnReplay: () => void;
  /** Longest age of a row scored from the live feed: the plan's lookback. */
  maxLookbackMs: number;
  pointsLeft: () => number;
  now: () => Date;
  /** Logs the issued records for invoicing. If it throws, nothing is issued and the upload is removed. */
  issue: (records: TrustRecord[]) => void;
}

const covers = (w: ArchiveWindow, time: string) => time >= w.start && time <= w.end;

/** The stored window that covers the most of these rows, or undefined when none covers any. Times are ISO UTC. */
function windowFor(times: string[], windows: ArchiveWindow[]): ArchiveWindow | undefined {
  const counted = windows.map((w) => ({ w, n: times.filter((t) => covers(w, t)).length })).filter((c) => c.n > 0);
  return counted.sort((a, b) => b.n - a.n)[0]?.w;
}

/** Why an old row has no score. */
function tooOld(time: string, windows: ArchiveWindow[]): string {
  const other = windows.find((w) => covers(w, time));
  return other
    ? `time is in the stored window ${other.id}; one log is scored against one stored window, so send these rows as their own log`
    : "time is older than this plan's lookback, and Gauss holds no stored space-weather window for it";
}

export async function ingestUpload(body: unknown, ctx: IngestContext): Promise<IngestResult> {
  const { log, mapping } = parseBody(body);
  const report = readLog(log, mapping);
  if (report.file.rows === 0) return refuse("The log has no rows");
  if (report.file.rows > MAX_INGEST_ROWS) return refuse(`The log has ${report.file.rows} rows; send at most ${MAX_INGEST_ROWS} rows at a time`);

  const started = ctx.now();
  const oldest = started.getTime() - ctx.maxLookbackMs;
  const isLive = (time: string) => Date.parse(time) >= oldest;
  const windows = ctx.archives?.windows() ?? [];
  const archive = windowFor(report.accepted.map((a) => a.request.time).filter((t) => !isLive(t)), windows);
  const due = report.accepted.filter(({ request: { time } }) => isLive(time) || (archive && covers(archive, time)));
  const scored = new Set(due);
  const rejected = [
    ...report.rejected.map(({ row, errors }) => ({ row, errors })),
    ...report.accepted.filter((a) => !scored.has(a)).map((a) => ({ row: a.request.ingest.row, errors: [tooOld(a.request.time, windows)] })),
  ].sort((a, b) => a.row - b.row);

  const checkBudget = () => {
    const left = ctx.pointsLeft();
    if (due.length > left) throw new IngestRefused(429, `This log needs ${due.length} records and today's data budget has ${Math.max(0, left)} left; it resets at 00:00 UTC`);
  };
  checkBudget();
  ctx.files().checkUpload(log.length, started); // before a replay is spent on a log that can't be stored
  let past: EnvironmentHistory | undefined;
  if (archive) {
    if (!ctx.takeReplay()) throw new IngestRefused(429, "Today's limit of logs scored against past space weather is reached for this organisation; it resets at 00:00 UTC");
    try {
      past = await ctx.archives!.history(archive.id);
    } catch (err) {
      ctx.returnReplay();
      if (err instanceof ReplayBusy) throw new IngestRefused(503, "Other logs are being scored against past space weather. Please retry in a minute.");
      throw err;
    }
    checkBudget(); // other requests may have used it during the replay
  }

  // From here there are no awaits: store, meter and answer, or leave nothing behind.
  const now = ctx.now();
  const records = due.map(({ request }) =>
    isLive(request.time)
      ? buildTrustRecord(request, ctx.history, { nowMs: now.getTime() })
      : // As the pilot command does: the record is dated at the window's end, so the same log gives the same record.
        buildTrustRecord(request, past!, { nowMs: Date.parse(archive!.end) }),
  );
  const type: UploadType = (mapping as LogMapping).format === "json" || (mapping as LogMapping).format === "jsonl" ? (mapping as { format: UploadType }).format : "csv";
  const files = ctx.files();
  let id: string | undefined;
  try {
    id = files.saveUpload(log, type, now).id;
    const summary = { id, file: report.file, mapping: report.mapping, pastWindow: archive ?? null, scored: records.length, rejected };
    files.saveResult(id, "report.json", Buffer.from(JSON.stringify(summary)), now);
    files.saveResult(id, "records.jsonl", Buffer.from(records.map((r) => JSON.stringify(r) + "\n").join("")), now);
    ctx.issue(records);
    return { ...summary, records };
  } catch (err) {
    // All or nothing: no upload stays that was not answered and invoiced.
    if (id) files.remove(id);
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
