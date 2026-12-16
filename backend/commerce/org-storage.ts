import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CommerceStore, Org } from "./store.js";

/**
 * Customer logs and results, one private directory per organisation (GAU-297):
 *
 *   <root>/<organisation id>/ingests/<ingest id>/{meta.json, upload.<ext>, report.json, …}
 *   <root>/<organisation id>/tmp/            files being written
 *
 * The only way in is `forOrg(org)` with an organisation the server has already resolved from an API
 * key or a membership check; never pass one built from a request field. Ids are checked as UUIDs
 * before they reach a path, and file names come from fixed lists, so nothing a caller sends can
 * name another directory. Errors carry a code and no path.
 */

/** Days after a pilot's last day until its data is deleted (Josh, 15 Dec 2026; privacy notice GAU-226). */
export const RETENTION_DAYS = 30;

export interface OrgCaps {
  uploadBytes: number;
  /** Uploads, results and temp files together. */
  totalBytes: number;
  uploads: number;
}
export const ORG_CAPS: Readonly<OrgCaps> = { uploadBytes: 1_000_000, totalBytes: 200_000_000, uploads: 500 };

const UPLOAD_TYPES = ["csv", "json", "jsonl"] as const;
export type UploadType = (typeof UPLOAD_TYPES)[number];
const RESULT_NAMES = ["report.json", "records.jsonl", "pack.json"] as const;
export type ResultName = (typeof RESULT_NAMES)[number];

export interface UploadInfo {
  id: string;
  type: UploadType;
  bytes: number;
  sha256: string;
  storedAt: string;
}

export type OrgStorageCode = "bad-id" | "bad-name" | "not-found" | "file-too-large" | "storage-full" | "no-end-date" | "ended" | "export-exists";

/** `message` is safe to show to the organisation: no paths, no file contents. */
export class OrgStorageError extends Error {
  constructor(
    readonly code: OrgStorageCode,
    message: string,
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const privateDir = (dir: string) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

function filesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

function sizeOf(dir: string): { files: number; bytes: number } {
  const files = filesIn(dir);
  return { files: files.length, bytes: files.reduce((n, f) => n + fs.statSync(f).size, 0) };
}

function flushDir(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Written and flushed, so a power cut after the move can't leave a listed file empty. */
function writeFlushed(file: string, content: Buffer | string): void {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** When an organisation's data is due for deletion (UTC midnight). */
export const deletionDue = (endsOn: string) => new Date(Date.parse(endsOn) + RETENTION_DAYS * DAY_MS);

export class OrgStorage {
  private readonly root: string;

  constructor(
    root: string,
    private readonly caps: OrgCaps = ORG_CAPS,
  ) {
    this.root = path.resolve(root);
  }

  private dirOf(org: Org): string {
    const dir = path.resolve(this.root, org.id);
    if (!UUID.test(org.id) || path.dirname(dir) !== this.root) throw new OrgStorageError("bad-id", "Not an organisation id");
    return dir;
  }

  forOrg(org: Org): OrgFiles {
    return new OrgFiles(this.dirOf(org), org.endsOn, this.caps);
  }

  /** What is held for an organisation, temp files included. */
  held(org: Org): { files: number; bytes: number } {
    return sizeOf(this.dirOf(org));
  }

  /** Removes everything held for an organisation. Its billing records are elsewhere and stay. Call it through deleteOrgData, which records it. */
  deleteOrg(org: Org): { files: number; bytes: number } {
    const dir = this.dirOf(org);
    const size = sizeOf(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return size;
  }

  /** Copies every upload and result to a new directory, one folder per ingest. */
  exportOrg(org: Org, target: string): { files: number; bytes: number } {
    const from = path.join(this.dirOf(org), "ingests");
    if (fs.existsSync(target)) throw new OrgStorageError("export-exists", "The export folder already exists; choose a new one");
    privateDir(target);
    if (fs.existsSync(from)) fs.cpSync(from, target, { recursive: true });
    return sizeOf(target);
  }
}

/** One organisation's files. Get it from OrgStorage.forOrg. */
export class OrgFiles {
  constructor(
    private readonly dir: string,
    private readonly endsOn: string | null,
    private readonly caps: OrgCaps,
  ) {}

  private ingestDir(id: string): string | undefined {
    if (!UUID.test(id)) return undefined;
    const dir = path.join(this.dir, "ingests", id);
    return fs.existsSync(dir) ? dir : undefined;
  }

  private checkWrite(bytes: number, at: Date): void {
    if (!this.endsOn) throw new OrgStorageError("no-end-date", "This organisation has no pilot end date, so nothing can be stored yet");
    if (at.toISOString().slice(0, 10) > this.endsOn) throw new OrgStorageError("ended", "This organisation's pilot has ended");
    if (sizeOf(this.dir).bytes + bytes > this.caps.totalBytes) throw new OrgStorageError("storage-full", "This organisation's storage is full");
  }

  /** Throws when an upload of this size would be refused, storing nothing. */
  checkUpload(bytes: number, at: Date): void {
    if (bytes > this.caps.uploadBytes) throw new OrgStorageError("file-too-large", `The file is over ${this.caps.uploadBytes} bytes`);
    this.checkWrite(bytes, at);
    if (this.ingestIds().length >= this.caps.uploads) throw new OrgStorageError("storage-full", `This organisation already has ${this.caps.uploads} uploads`);
  }

  saveUpload(content: Buffer, type: UploadType, at: Date): UploadInfo {
    if (!UPLOAD_TYPES.includes(type)) throw new OrgStorageError("bad-name", "Unknown file type");
    this.checkUpload(content.length, at);
    const info: UploadInfo = { id: randomUUID(), type, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex"), storedAt: at.toISOString() };
    // Written in tmp, then moved in one step, so a listed upload is always complete.
    const staged = path.join(this.dir, "tmp", info.id);
    privateDir(staged);
    try {
      writeFlushed(path.join(staged, `upload.${type}`), content);
      writeFlushed(path.join(staged, "meta.json"), JSON.stringify(info));
      flushDir(staged);
      const ingests = path.join(this.dir, "ingests");
      privateDir(ingests);
      fs.renameSync(staged, path.join(ingests, info.id));
      flushDir(ingests);
    } catch (err) {
      fs.rmSync(staged, { recursive: true, force: true });
      throw err;
    }
    return info;
  }

  saveResult(id: string, name: ResultName, content: Buffer, at: Date): void {
    if (!RESULT_NAMES.includes(name)) throw new OrgStorageError("bad-name", "Unknown result name");
    const dir = this.ingestDir(id);
    if (!dir) throw new OrgStorageError("not-found", "No such upload");
    this.checkWrite(content.length, at);
    const staged = path.join(this.dir, "tmp", randomUUID());
    try {
      writeFlushed(staged, content);
      fs.renameSync(staged, path.join(dir, name));
      flushDir(dir);
    } catch (err) {
      fs.rmSync(staged, { force: true });
      throw err;
    }
  }

  private ingestIds(): string[] {
    const dir = path.join(this.dir, "ingests");
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  }

  /** An upload's details; undefined (and logged, by id only) when they are damaged, so one bad file can't lock the organisation out. */
  private meta(id: string): UploadInfo | undefined {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(this.dir, "ingests", id, "meta.json"), "utf8")) as UploadInfo | null;
      if (info?.id === id && UPLOAD_TYPES.includes(info.type) && typeof info.storedAt === "string") return info;
    } catch {
      // Reported below. The error itself can hold a path or file contents.
    }
    console.error(`[org-data] upload ${id} has damaged details and is skipped; it can still be exported or removed`);
    return undefined;
  }

  /** Oldest first. Damaged uploads are left out but still count towards the caps. */
  list(): UploadInfo[] {
    return this.ingestIds()
      .map((id) => this.meta(id))
      .filter((info): info is UploadInfo => info !== undefined)
      .sort((a, b) => a.storedAt.localeCompare(b.storedAt) || a.id.localeCompare(b.id));
  }

  readUpload(id: string): Buffer | undefined {
    const dir = this.ingestDir(id);
    const info = dir ? this.meta(id) : undefined;
    return dir && info ? fs.readFileSync(path.join(dir, `upload.${info.type}`)) : undefined;
  }

  readResult(id: string, name: ResultName): Buffer | undefined {
    if (!RESULT_NAMES.includes(name)) throw new OrgStorageError("bad-name", "Unknown result name");
    const dir = this.ingestDir(id);
    return dir && fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name)) : undefined;
  }

  /** Deletes one upload and its results; false when there is no such upload. */
  remove(id: string): boolean {
    const dir = this.ingestDir(id);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    return Boolean(dir);
  }
}

/** Where the data lives: ORG_DATA_ROOT, else beside the commerce database (private, never in git). */
export const orgDataRoot = (commerceDb: string) => path.resolve(process.env.ORG_DATA_ROOT || path.join(path.dirname(commerceDb), "orgs"));

/** A deletion that was started but not recorded as finished. */
const unfinished = (store: CommerceStore, org: Org) => {
  const last = store.dataEvents(org.id).at(-1);
  return last?.action === "delete-started" ? last : undefined;
};

/**
 * Deletes everything held for an organisation and records it. The record is started first, so
 * nothing is deleted without a trace; if finishing it fails, the next call finishes it.
 */
export function deleteOrgData(store: CommerceStore, storage: OrgStorage, org: Org, reason: string, at: Date): { files: number; bytes: number } {
  const held = storage.held(org);
  const open = held.files === 0 ? unfinished(store, org) : undefined;
  const { files, bytes } = open ?? held;
  if (!open) store.recordDataEvent(org.id, "delete-started", files, bytes, reason, at);
  storage.deleteOrg(org);
  store.recordDataEvent(org.id, "delete", files, bytes, open?.reason ?? reason, at);
  return { files, bytes };
}

/** Deletes the data of every organisation whose last day was RETENTION_DAYS or more ago; returns their ids. */
export function sweepEndedOrgs(store: CommerceStore, storage: OrgStorage, at: Date): string[] {
  const swept: string[] = [];
  for (const org of store.listOrgs()) {
    if (!org.endsOn || at < deletionDue(org.endsOn)) continue;
    try {
      if (storage.held(org).files === 0 && !unfinished(store, org)) continue;
      const { files, bytes } = deleteOrgData(store, storage, org, `${RETENTION_DAYS} days after the pilot ended`, at);
      console.log(`[org-data] deleted ${files} files (${bytes} bytes) of organisation ${org.id}: ${RETENTION_DAYS} days after its pilot ended`);
      swept.push(org.id);
    } catch (err) {
      console.error(`[org-data] could not delete, or record deleting, the data of organisation ${org.id}; will retry:`, err instanceof Error ? err.message : err);
    }
  }
  return swept;
}

/** Sweeps now and every 6 hours; returns the stop function. */
export function startOrgRetention(store: CommerceStore, storage: OrgStorage): () => void {
  sweepEndedOrgs(store, storage, new Date());
  const timer = setInterval(() => sweepEndedOrgs(store, storage, new Date()), 6 * 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
