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

  /** Removes everything held for an organisation. Its billing records are elsewhere and stay. */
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

  saveUpload(content: Buffer, type: UploadType, at: Date): UploadInfo {
    if (!UPLOAD_TYPES.includes(type)) throw new OrgStorageError("bad-name", "Unknown file type");
    if (content.length > this.caps.uploadBytes) throw new OrgStorageError("file-too-large", `The file is over ${this.caps.uploadBytes} bytes`);
    this.checkWrite(content.length, at);
    if (this.list().length >= this.caps.uploads) throw new OrgStorageError("storage-full", `This organisation already has ${this.caps.uploads} uploads`);
    const info: UploadInfo = { id: randomUUID(), type, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex"), storedAt: at.toISOString() };
    // Written in tmp, then moved in one step, so a listed upload is always complete.
    const staged = path.join(this.dir, "tmp", info.id);
    privateDir(staged);
    try {
      fs.writeFileSync(path.join(staged, `upload.${type}`), content, { mode: 0o600 });
      fs.writeFileSync(path.join(staged, "meta.json"), JSON.stringify(info), { mode: 0o600 });
      privateDir(path.join(this.dir, "ingests"));
      fs.renameSync(staged, path.join(this.dir, "ingests", info.id));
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
      fs.writeFileSync(staged, content, { mode: 0o600 });
      fs.renameSync(staged, path.join(dir, name));
    } catch (err) {
      fs.rmSync(staged, { force: true });
      throw err;
    }
  }

  private meta(dir: string): UploadInfo {
    return JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as UploadInfo;
  }

  /** Oldest first. */
  list(): UploadInfo[] {
    const dir = path.join(this.dir, "ingests");
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .map((id) => this.meta(path.join(dir, id)))
      .sort((a, b) => a.storedAt.localeCompare(b.storedAt) || a.id.localeCompare(b.id));
  }

  readUpload(id: string): Buffer | undefined {
    const dir = this.ingestDir(id);
    return dir ? fs.readFileSync(path.join(dir, `upload.${this.meta(dir).type}`)) : undefined;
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

/** Deletes the data of every organisation whose last day was RETENTION_DAYS or more ago; returns their ids. */
export function sweepEndedOrgs(store: CommerceStore, storage: OrgStorage, at: Date): string[] {
  const swept: string[] = [];
  for (const org of store.listOrgs()) {
    if (!org.endsOn || at.getTime() < Date.parse(org.endsOn) + RETENTION_DAYS * DAY_MS) continue;
    try {
      const { files, bytes } = storage.deleteOrg(org);
      if (files === 0) continue;
      store.recordDataEvent(org.id, "delete", files, bytes, `${RETENTION_DAYS} days after the pilot ended`, at);
      console.log(`[org-data] deleted ${files} files (${bytes} bytes) of organisation ${org.id}: ${RETENTION_DAYS} days after its pilot ended`);
      swept.push(org.id);
    } catch (err) {
      console.error(`[org-data] could not delete the data of organisation ${org.id}; will retry:`, err instanceof Error ? err.message : err);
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
