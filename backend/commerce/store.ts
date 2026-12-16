import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseKeyOptions, readScopes, type KeyOptions, type KeyScope } from "./key-scopes.js";
import { isPlan, type Plan } from "./plans.js";

export interface Org {
  id: string;
  name: string;
  plan: Plan;
  createdAt: string;
  /** Last day (UTC, YYYY-MM-DD) of the pilot or contract; null until an admin sets it. No customer data is stored without it (org-storage.ts). */
  endsOn: string | null;
}

/** One export or deletion of an organisation's stored data: counts, never contents. "delete-started" is written before any file goes, "delete" after. */
export interface DataEvent {
  at: string;
  action: "export" | "delete-started" | "delete";
  files: number;
  bytes: number;
  reason: string;
}

export interface ApiKeyInfo {
  id: string;
  orgId: string;
  name: string;
  /** Shown in UIs so people can tell keys apart; not enough to use the key. */
  prefix: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Null only for keys made before expiry existed (GAU-296): those have no cut-off. */
  expiresAt: string | null;
  scopes: KeyScope[];
}

export type PilotInterest = "data-api" | "connectivity" | "both";

export interface PilotRequest {
  id: string;
  name: string;
  email: string;
  company: string;
  interest: PilotInterest;
  useCase: string;
  createdAt: string;
}

export interface UsageRow {
  day: string;
  keyId: string;
  endpoint: string;
  count: number;
}

/** Trust records issued to one spacecraft in one month (UTC): the invoicing unit (GAU-70). */
export interface TrustUsageRow {
  month: string;
  spacecraftId: string;
  records: number;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const MINUTE_MS = 60_000;
const nowIso = () => new Date().toISOString();

/**
 * Organisations, their plans and members, API keys (stored only as SHA-256),
 * per-key daily usage, and an append-only log of every trust record issued.
 * SQLite, separate from the auth database.
 */
export class CommerceStore {
  private db: Database.Database;

  constructor(file: string) {
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orgs (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        plan TEXT NOT NULL CHECK (plan IN ('free','pilot','enterprise')),
        created_at TEXT NOT NULL, ends_on TEXT);
      -- Exports and deletions of stored customer data (GAU-297): counts only.
      CREATE TABLE IF NOT EXISTS org_data_events (
        at TEXT NOT NULL, org_id TEXT NOT NULL REFERENCES orgs(id), action TEXT NOT NULL,
        files INTEGER NOT NULL, bytes INTEGER NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS org_members (
        org_id TEXT NOT NULL REFERENCES orgs(id), user_id TEXT NOT NULL,
        PRIMARY KEY (org_id, user_id));
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL,
        prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT, expires_at TEXT, scopes TEXT);
      CREATE TABLE IF NOT EXISTS pilot_requests (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, company TEXT NOT NULL,
        interest TEXT NOT NULL, use_case TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT NOT NULL, key_id TEXT NOT NULL REFERENCES api_keys(id), endpoint TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key_id, endpoint));
      -- Each key's current minute (GAU-296): one row per key, so it can't grow with traffic.
      CREATE TABLE IF NOT EXISTS rate_windows (
        key_id TEXT PRIMARY KEY REFERENCES api_keys(id), start_ms INTEGER NOT NULL, count INTEGER NOT NULL);
      -- Data points returned per key per UTC day: the daily data budget (plans.ts pointsPerDay).
      CREATE TABLE IF NOT EXISTS usage_points (
        day TEXT NOT NULL, key_id TEXT NOT NULL REFERENCES api_keys(id),
        points INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key_id));
      -- Logs scored against a stored window per organisation per UTC day (plans.ts replaysPerDay).
      CREATE TABLE IF NOT EXISTS replay_uses (
        day TEXT NOT NULL, org_id TEXT NOT NULL REFERENCES orgs(id), count INTEGER NOT NULL, PRIMARY KEY (day, org_id));
      -- One row per trust record returned to a customer (GAU-70): what pilots are invoiced on
      -- (per 1,000 records, per spacecraft-month). Append-only: the database refuses changes.
      CREATE TABLE IF NOT EXISTS trust_issued (
        id INTEGER PRIMARY KEY AUTOINCREMENT, issued_at TEXT NOT NULL, month TEXT NOT NULL,
        key_id TEXT NOT NULL REFERENCES api_keys(id), spacecraft_id TEXT NOT NULL, record_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS trust_issued_month_key ON trust_issued (month, key_id);
      CREATE TRIGGER IF NOT EXISTS trust_issued_no_update BEFORE UPDATE ON trust_issued
        BEGIN SELECT RAISE(ABORT, 'trust_issued is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trust_issued_no_delete BEFORE DELETE ON trust_issued
        BEGIN SELECT RAISE(ABORT, 'trust_issued is append-only'); END;
    `);
    this.migrate();
  }

  /**
   * Adds an end date to orgs (GAU-297), and expiry and scopes to an api_keys table made before GAU-296. Old keys keep NULL in both:
   * no cut-off (Josh, 15 Dec 2026) and the read scopes they already had (readScopes). Only added
   * columns, so the previous release still runs on the same file after a rollback (it ignores them).
   */
  private migrate(): void {
    this.db
      .transaction(() => {
        for (const [table, columns] of [["api_keys", ["expires_at", "scopes"]], ["orgs", ["ends_on"]]] as const) {
          const have = new Set((this.db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name));
          for (const column of columns) if (!have.has(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
      })
      .immediate();
  }

  // ---- organisations ----

  createOrg(name: string, plan: Plan): Org {
    const org: Org = { id: randomUUID(), name: name.trim(), plan, createdAt: nowIso(), endsOn: null };
    this.db.prepare("INSERT INTO orgs (id, name, plan, created_at) VALUES (?, ?, ?, ?)").run(org.id, org.name, org.plan, org.createdAt);
    return org;
  }

  getOrg(id: string): Org | undefined {
    const row = this.db.prepare("SELECT id, name, plan, created_at, ends_on FROM orgs WHERE id = ?").get(id) as
      | { id: string; name: string; plan: string; created_at: string; ends_on: string | null }
      | undefined;
    return row && isPlan(row.plan) ? { id: row.id, name: row.name, plan: row.plan, createdAt: row.created_at, endsOn: row.ends_on } : undefined;
  }

  listOrgs(): Org[] {
    return (this.db.prepare("SELECT id FROM orgs ORDER BY name").all() as { id: string }[])
      .map((r) => this.getOrg(r.id))
      .filter((o): o is Org => Boolean(o));
  }

  setPlan(orgId: string, plan: Plan): boolean {
    return this.db.prepare("UPDATE orgs SET plan = ? WHERE id = ?").run(plan, orgId).changes === 1;
  }

  /** Sets the last day (UTC). Stored data is deleted RETENTION_DAYS after it. False when there is no such organisation. */
  setEndDate(orgId: string, day: string): boolean {
    const valid = /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
    if (!valid) throw new Error("The end date must be a real day, YYYY-MM-DD");
    return this.db.prepare("UPDATE orgs SET ends_on = ? WHERE id = ?").run(day, orgId).changes === 1;
  }

  recordDataEvent(orgId: string, action: DataEvent["action"], files: number, bytes: number, reason: string, at = new Date()): void {
    this.db.prepare("INSERT INTO org_data_events (at, org_id, action, files, bytes, reason) VALUES (?, ?, ?, ?, ?, ?)").run(at.toISOString(), orgId, action, files, bytes, reason);
  }

  dataEvents(orgId: string): DataEvent[] {
    return this.db.prepare("SELECT at, action, files, bytes, reason FROM org_data_events WHERE org_id = ? ORDER BY rowid").all(orgId) as DataEvent[];
  }

  addMember(orgId: string, userId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO org_members (org_id, user_id) VALUES (?, ?)").run(orgId, userId);
  }

  removeMember(orgId: string, userId: string): boolean {
    return this.db.prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = ?").run(orgId, userId).changes === 1;
  }

  isMember(orgId: string, userId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?").get(orgId, userId));
  }

  orgsFor(userId: string): Org[] {
    return (this.db.prepare("SELECT org_id FROM org_members WHERE user_id = ?").all(userId) as { org_id: string }[])
      .map((r) => this.getOrg(r.org_id))
      .filter((o): o is Org => Boolean(o));
  }

  // ---- API keys ----

  /** Returns the plain key exactly once; only its hash is stored. Throws without a valid expiry and scopes. */
  createKey(orgId: string, name: string, createdBy: string, options: KeyOptions, at = new Date()): { key: string; info: ApiKeyInfo } {
    const parsed = parseKeyOptions(options);
    if ("error" in parsed) throw new Error(parsed.error);
    const id = randomUUID();
    const prefix = randomBytes(4).toString("hex");
    const key = `gk_${prefix}_${randomBytes(32).toString("base64url")}`;
    const info: ApiKeyInfo = {
      id,
      orgId,
      name: name.trim().slice(0, 80) || "API key",
      prefix: `gk_${prefix}`,
      createdBy,
      createdAt: at.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      expiresAt: new Date(at.getTime() + parsed.expiresInDays * 24 * 60 * 60 * 1000).toISOString(),
      scopes: parsed.scopes,
    };
    this.db
      .prepare("INSERT INTO api_keys (id, org_id, name, prefix, key_hash, created_by, created_at, expires_at, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, orgId, info.name, info.prefix, hash(key), createdBy, info.createdAt, info.expiresAt, info.scopes.join(" "));
    return { key, info };
  }

  listKeys(orgId: string): ApiKeyInfo[] {
    return (
      this.db
        .prepare("SELECT id, org_id, name, prefix, created_by, created_at, last_used_at, revoked_at, expires_at, scopes FROM api_keys WHERE org_id = ? ORDER BY created_at, rowid")
        .all(orgId) as Array<Record<string, string | null>>
    ).map((r) => ({
      id: r.id!,
      orgId: r.org_id!,
      name: r.name!,
      prefix: r.prefix!,
      createdBy: r.created_by!,
      createdAt: r.created_at!,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
      expiresAt: r.expires_at,
      scopes: readScopes(r.scopes),
    }));
  }

  revokeKey(orgId: string, keyId: string): boolean {
    return (
      this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL").run(nowIso(), keyId, orgId).changes === 1
    );
  }

  /** The active key, its organisation and scopes, or undefined for unknown, revoked or expired keys. Read on every call, never cached. */
  resolveKey(raw: string, at = new Date()): { keyId: string; org: Org; scopes: KeyScope[] } | undefined {
    if (!/^gk_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/.test(raw)) return undefined;
    const row = this.db.prepare("SELECT id, org_id, scopes FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").get(hash(raw), at.toISOString()) as
      | { id: string; org_id: string; scopes: string | null }
      | undefined;
    const org = row ? this.getOrg(row.org_id) : undefined;
    return row && org ? { keyId: row.id, org, scopes: readScopes(row.scopes) } : undefined;
  }

  // ---- pilot requests (leads from the public landing page) ----

  /** The requester's IP is kept only as a hash, for abuse checks. */
  addPilotRequest(input: Omit<PilotRequest, "id" | "createdAt">, ip: string): PilotRequest {
    const request = { ...input, id: randomUUID(), createdAt: nowIso() };
    this.db
      .prepare("INSERT INTO pilot_requests (id, name, email, company, interest, use_case, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(request.id, request.name, request.email, request.company, request.interest, request.useCase, hash(ip), request.createdAt);
    return request;
  }

  listPilotRequests(): PilotRequest[] {
    return (
      // rowid breaks created_at ties (same second, or a fixed test clock) in insertion order.
      this.db.prepare("SELECT id, name, email, company, interest, use_case, created_at FROM pilot_requests ORDER BY created_at DESC, rowid DESC").all() as Array<
        Record<string, string>
      >
    ).map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      company: r.company,
      interest: r.interest as PilotInterest,
      useCase: r.use_case,
      createdAt: r.created_at,
    }));
  }

  // ---- per-minute limit ----

  /**
   * Counts a request against a key's current minute and returns the count so far. One atomic
   * statement on commerce.db, so it holds across restarts and processes. The minute starts at the
   * key's first request; a clock up to a minute behind (another process) still counts in it.
   */
  countMinute(keyId: string, at: Date): { count: number; resetsInMs: number } {
    const t = at.getTime();
    const row = this.db
      .prepare(
        `INSERT INTO rate_windows (key_id, start_ms, count) VALUES (@keyId, @t, 1)
         ON CONFLICT(key_id) DO UPDATE SET
           count = CASE WHEN abs(@t - start_ms) >= ${MINUTE_MS} THEN 1 ELSE count + 1 END,
           start_ms = CASE WHEN abs(@t - start_ms) >= ${MINUTE_MS} THEN @t ELSE start_ms END
         RETURNING start_ms, count`,
      )
      .get({ keyId, t }) as { start_ms: number; count: number };
    return { count: row.count, resetsInMs: row.start_ms + MINUTE_MS - t };
  }

  // ---- usage metering ----

  recordUse(keyId: string, endpoint: string, at = new Date()): void {
    const day = at.toISOString().slice(0, 10);
    this.db
      .prepare(
        "INSERT INTO usage (day, key_id, endpoint, count) VALUES (?, ?, ?, 1) ON CONFLICT(day, key_id, endpoint) DO UPDATE SET count = count + 1",
      )
      .run(day, keyId, endpoint);
    this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(at.toISOString(), keyId);
  }

  /** Requests made today (UTC) by all of an organisation's keys: the daily quota counter. */
  orgUsageOn(orgId: string, day: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(u.count), 0) AS n FROM usage u JOIN api_keys k ON k.id = u.key_id WHERE k.org_id = ? AND u.day = ?")
      .get(orgId, day) as { n: number };
    return row.n;
  }

  /** Adds data points returned to a key today (UTC): the daily data budget counter. */
  recordPoints(keyId: string, points: number, at = new Date()): void {
    if (!Number.isFinite(points) || points <= 0) return;
    this.db
      .prepare(
        "INSERT INTO usage_points (day, key_id, points) VALUES (?, ?, ?) ON CONFLICT(day, key_id) DO UPDATE SET points = points + excluded.points",
      )
      .run(at.toISOString().slice(0, 10), keyId, Math.floor(points));
  }

  /** Data points returned today (UTC) to all of an organisation's keys. */
  orgPointsOn(orgId: string, day: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(p.points), 0) AS n FROM usage_points p JOIN api_keys k ON k.id = p.key_id WHERE k.org_id = ? AND p.day = ?")
      .get(orgId, day) as { n: number };
    return row.n;
  }

  /** Takes one of today's (UTC) replays for an organisation; false, taking nothing, when none is left. One atomic statement. */
  takeReplay(orgId: string, limit: number, at: Date): boolean {
    if (limit < 1) return false;
    return (
      this.db
        .prepare("INSERT INTO replay_uses (day, org_id, count) VALUES (?, ?, 1) ON CONFLICT(day, org_id) DO UPDATE SET count = count + 1 WHERE count < ?")
        .run(at.toISOString().slice(0, 10), orgId, limit).changes === 1
    );
  }

  /** Gives back a replay taken at `at` that didn't run. */
  returnReplay(orgId: string, at: Date): void {
    this.db.prepare("UPDATE replay_uses SET count = count - 1 WHERE day = ? AND org_id = ? AND count > 0").run(at.toISOString().slice(0, 10), orgId);
  }

  /** Per-day, per-key, per-endpoint counts for invoicing and pilot evidence. Days are inclusive YYYY-MM-DD. */
  usage(orgId: string, fromDay: string, toDay: string): UsageRow[] {
    return (
      this.db
        .prepare(
          "SELECT u.day, u.key_id, u.endpoint, u.count FROM usage u JOIN api_keys k ON k.id = u.key_id WHERE k.org_id = ? AND u.day BETWEEN ? AND ? ORDER BY u.day, u.key_id, u.endpoint",
        )
        .all(orgId, fromDay, toDay) as Array<{ day: string; key_id: string; endpoint: string; count: number }>
    ).map((r) => ({ day: r.day, keyId: r.key_id, endpoint: r.endpoint, count: r.count }));
  }

  // ---- trust-record metering (GAU-70) ----

  /** Log the trust records just returned to a customer, all or none. */
  recordTrustIssued(keyId: string, records: Array<{ recordId: string; spacecraftId: string }>, at = new Date()): void {
    if (records.length === 0) return;
    const issuedAt = at.toISOString();
    const insert = this.db.prepare("INSERT INTO trust_issued (issued_at, month, key_id, spacecraft_id, record_id) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const r of records) insert.run(issuedAt, issuedAt.slice(0, 7), keyId, r.spacecraftId, r.recordId);
    })();
  }

  /** Trust records issued per month and spacecraft, for an organisation. Months are inclusive YYYY-MM. */
  trustUsage(orgId: string, fromMonth: string, toMonth: string): TrustUsageRow[] {
    return (
      this.db
        .prepare(
          "SELECT t.month, t.spacecraft_id, COUNT(*) AS records FROM trust_issued t JOIN api_keys k ON k.id = t.key_id " +
            "WHERE k.org_id = ? AND t.month BETWEEN ? AND ? GROUP BY t.month, t.spacecraft_id ORDER BY t.month, t.spacecraft_id",
        )
        .all(orgId, fromMonth, toMonth) as Array<{ month: string; spacecraft_id: string; records: number }>
    ).map((r) => ({ month: r.month, spacecraftId: r.spacecraft_id, records: r.records }));
  }
}
