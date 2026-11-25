import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import type { AuthRole } from "../auth.js";

export type CyberTigerSeverity = "info" | "low" | "medium" | "high" | "critical";

export type CyberTigerEventType =
  | "request.allow"
  | "request.rate_limit"
  | "request.signature"
  | "request.blocked_ip"
  | "auth.failure"
  | "auth.failure_threshold"
  | "http.error"
  | "ip.blocked"
  | "ip.unblocked";

export interface CyberTigerEvent {
  id: string;
  timestamp: string;
  type: CyberTigerEventType;
  severity: CyberTigerSeverity;
  ip: string;
  method?: string;
  path?: string;
  status?: number;
  requestId?: string;
  message: string;
  actorUserId?: string;
  actorRole?: AuthRole;
  metadata?: Record<string, unknown>;
}

interface RateBucket {
  windowStartMs: number;
  count: number;
}

interface AuthFailureWindow {
  windowStartMs: number;
  failures: number;
}

interface BlockRecord {
  untilMs: number;
  reason: string;
}

export interface CyberTigerInspectDecision {
  allowed: boolean;
  requestId: string;
  ip: string;
  /** A process on this machine talking to us directly (not via the local proxy). */
  local?: boolean;
  status?: number;
  message?: string;
}

export interface CyberTigerRecordResponseInput {
  requestId: string;
  ip: string;
  local?: boolean;
  method: string;
  path: string;
  status: number;
  role?: AuthRole;
  userId?: string;
  latencyMs?: number;
}

export interface CyberTigerConfig {
  enabled: boolean;
  rateLimitWindowMs: number;
  rateLimitMax: number;
  authFailureWindowMs: number;
  authFailureThreshold: number;
  autoBlockSeconds: number;
  maxEvents: number;
}

export interface CyberTigerStatus {
  enabled: boolean;
  config: CyberTigerConfig;
  counters: {
    totalInspected: number;
    blocked: number;
    signatureHits: number;
    rateLimited: number;
    authFailures: number;
    activeBlocks: number;
    storedEvents: number;
  };
  activeBlocks: Array<{
    ip: string;
    until: string;
    reason: string;
  }>;
}

function asInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function asBool(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** One form for an address everywhere (blocks, windows, the admin API): lower case, IPv4-mapped IPv6
 * (`::ffff:203.0.113.9`) as plain IPv4, IPv6 compressed (`2001:db8:0:0::1` -> `2001:db8::1`). */
export function canonicalIp(raw: string): string {
  let ip = raw.trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  if (isIP(ip) === 6) {
    try {
      ip = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    } catch {
      /* keep the lower-cased text */
    }
  }
  return ip;
}

function normalizeIp(raw: string | undefined): string {
  if (!raw) return "unknown";
  return canonicalIp(raw);
}

export function isLoopback(ip: string): boolean {
  return ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
}

function safePath(path: string): string {
  return path.length > 300 ? `${path.slice(0, 300)}...` : path;
}

export function readCyberTigerConfigFromEnv(): CyberTigerConfig {
  return {
    enabled: asBool(process.env.CYBERTIGER_ENABLED, true),
    rateLimitWindowMs: asInt(process.env.CYBERTIGER_RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitMax: asInt(process.env.CYBERTIGER_RATE_LIMIT_MAX, 120),
    authFailureWindowMs: asInt(process.env.CYBERTIGER_AUTH_FAILURE_WINDOW_MS, 300_000),
    authFailureThreshold: asInt(process.env.CYBERTIGER_AUTH_FAILURE_THRESHOLD, 8),
    autoBlockSeconds: asInt(process.env.CYBERTIGER_AUTO_BLOCK_SECONDS, 900),
    maxEvents: asInt(process.env.CYBERTIGER_MAX_EVENTS, 5000),
  };
}

const SIGNATURE_PATTERNS: Array<{ name: string; pattern: RegExp; severity: CyberTigerSeverity }> = [
  { name: "path-traversal", pattern: /(\.\.\/|%2e%2e%2f|%2e%2e\/|\.\.%2f|\.\.%5c|%2e%2e%5c|%2e%2e\\)/i, severity: "high" },
  { name: "sql-injection", pattern: /(union\s+select|;\s*drop\s+table|sleep\(|benchmark\()/i, severity: "critical" },
  { name: "xss-marker", pattern: /(<script|%3cscript|javascript:)/i, severity: "high" },
  { name: "cmd-injection", pattern: /(;|\|\||&&)\s*(cat|bash|sh|curl|wget)\b/i, severity: "critical" },
];

/**
 * Longest block, in seconds (30 days). Beyond about 8.64e12 s the expiry is not a valid date:
 * `toISOString()` then throws inside blockIp and getStatus, and the status route stays a 500
 * until the entry is removed.
 */
export const MAX_BLOCK_SECONDS = 30 * 24 * 60 * 60;
const MAX_BLOCK_REASON_CHARS = 200;
/** Longest textual IPv6 address with an embedded IPv4 part is 45 characters. */
const MAX_IP_CHARS = 45;

export type AdminBlockInput = { ok: true; ip: string; reason: string; seconds?: number } | { ok: false; error: string };

/**
 * The admin block request body: `{ ip, reason?, seconds? }`. `ip` must be an IPv4/IPv6 address
 * (lowercased, as extractClientIp stores them, so the block matches); anything else is refused
 * instead of thrown on (a non-string `ip` used to be a TypeError and a 500).
 */
export function parseAdminBlock(body: unknown): AdminBlockInput {
  const input = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const raw = typeof input.ip === "string" ? input.ip.trim() : "";
  if (!raw) return { ok: false, error: "Missing ip" };
  if (raw.length > MAX_IP_CHARS || isIP(raw) === 0) return { ok: false, error: "ip must be an IPv4 or IPv6 address" };
  const ip = canonicalIp(raw);
  if (input.reason !== undefined && typeof input.reason !== "string") return { ok: false, error: "reason must be text" };
  const reason = (input.reason ?? "").trim().slice(0, MAX_BLOCK_REASON_CHARS) || "manual-admin-action";
  if (input.seconds === undefined || input.seconds === null) return { ok: true, ip, reason };
  const seconds =
    typeof input.seconds === "number" ? input.seconds
      : typeof input.seconds === "string" && /^\d+$/.test(input.seconds.trim()) ? Number(input.seconds.trim()) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return { ok: false, error: "seconds must be a positive number" };
  return { ok: true, ip, reason, seconds: Math.min(Math.ceil(seconds), MAX_BLOCK_SECONDS) };
}

/** The admin unblock request body: `{ ip }`. Any short text is accepted, so odd entries can still be removed. */
export function parseAdminUnblock(body: unknown): { ok: true; ip: string } | { ok: false; error: string } {
  const input = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const ip = typeof input.ip === "string" ? input.ip.trim().toLowerCase() : "";
  if (!ip) return { ok: false, error: "Missing ip" };
  if (ip.length > MAX_IP_CHARS) return { ok: false, error: "ip is too long" };
  return { ok: true, ip };
}

/** Expired rate/auth-failure windows are swept at most this often. */
const WINDOW_SWEEP_INTERVAL_MS = 10_000;
/**
 * Hard cap on tracked addresses per map. Only reached by more distinct live
 * addresses than this inside one window; the oldest windows are dropped first.
 */
export const MAX_TRACKED_IPS = 50_000;

export class CyberTigerDaemon {
  private readonly config: CyberTigerConfig;
  private readonly rateByIp = new Map<string, RateBucket>();
  private readonly authFailuresByIp = new Map<string, AuthFailureWindow>();
  private readonly blocklist = new Map<string, BlockRecord>();
  private readonly events: CyberTigerEvent[] = [];
  private lastWindowSweepMs = 0;
  private counters = {
    totalInspected: 0,
    blocked: 0,
    signatureHits: 0,
    rateLimited: 0,
    authFailures: 0,
  };

  constructor(config?: Partial<CyberTigerConfig>) {
    this.config = {
      ...readCyberTigerConfigFromEnv(),
      ...(config ?? {}),
    };
  }

  /**
   * The client's address. X-Forwarded-For is trusted only from the local
   * reverse proxy (a loopback peer, e.g. `tailscale serve`), and then only its
   * last entry — the one that proxy appended. Earlier entries, and the header
   * from anyone else, are client-controlled and would let an attacker dodge
   * blocks or get other addresses blocked.
   */
  extractClientIp(req: Request): string {
    const peer = normalizeIp(req.socket?.remoteAddress ?? req.ip ?? undefined);
    const header = req.headers["x-forwarded-for"];
    const forwarded = (Array.isArray(header) ? header.join(",") : header ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (isLoopback(peer) && forwarded.length > 0) {
      return normalizeIp(forwarded[forwarded.length - 1]);
    }
    return peer;
  }

  /**
   * A process on this machine connecting directly (no proxy headers). It is
   * never auto-blocked: blocking it only takes Gauss down for its owner (one
   * stale tab would cut off Argo and the local console), and anyone local
   * already controls the machine. It is still rate-limited and still gets
   * 401/403. Tailnet visitors arrive via the proxy with forwarding headers and
   * are blocked under their own address as normal.
   */
  isDirectLocal(req: Request): boolean {
    const peer = normalizeIp(req.socket?.remoteAddress ?? req.ip ?? undefined);
    return isLoopback(peer) && !req.headers["x-forwarded-for"] && !req.headers["tailscale-user-login"];
  }

  inspectRequest(req: Request): CyberTigerInspectDecision {
    const requestId = randomUUID();
    const ip = this.extractClientIp(req);
    const local = this.isDirectLocal(req);

    if (!this.config.enabled) {
      return { allowed: true, requestId, ip, local };
    }

    this.counters.totalInspected += 1;
    this.cleanupExpiredBlocks();

    const blocked = local ? undefined : this.blocklist.get(ip);
    if (blocked && blocked.untilMs > Date.now()) {
      this.counters.blocked += 1;
      this.addEvent({
        type: "request.blocked_ip",
        severity: "high",
        ip,
        method: req.method,
        path: safePath(req.originalUrl ?? req.url),
        requestId,
        message: `Request denied from blocked IP (${blocked.reason})`,
      });
      return {
        allowed: false,
        requestId,
        ip,
        status: 429,
        message: "Request blocked by CyberTiger",
      };
    }

    const signature = this.detectSignature(req);
    if (signature) {
      this.counters.blocked += 1;
      this.counters.signatureHits += 1;
      this.addEvent({
        type: "request.signature",
        severity: signature.severity,
        ip,
        method: req.method,
        path: safePath(req.originalUrl ?? req.url),
        requestId,
        message: `Matched signature: ${signature.name}`,
      });
      if (!local) this.blockIp(ip, `signature:${signature.name}`, undefined, {
        requestId,
        method: req.method,
        path: safePath(req.originalUrl ?? req.url),
      });
      return {
        allowed: false,
        requestId,
        ip,
        status: 400,
        message: "Suspicious request signature detected",
      };
    }

    if (!this.applyRateLimit(ip)) {
      this.counters.blocked += 1;
      this.counters.rateLimited += 1;
      this.addEvent({
        type: "request.rate_limit",
        severity: "medium",
        ip,
        method: req.method,
        path: safePath(req.originalUrl ?? req.url),
        requestId,
        message: "Rate limit exceeded",
      });
      return {
        allowed: false,
        requestId,
        ip,
        status: 429,
        message: "Rate limit exceeded",
      };
    }

    return { allowed: true, requestId, ip, local };
  }

  recordResponse(input: CyberTigerRecordResponseInput): void {
    if (!this.config.enabled) {
      return;
    }

    const path = safePath(input.path);
    if (input.status === 401 || input.status === 403) {
      this.counters.authFailures += 1;
      const breach = input.local ? false : this.registerAuthFailure(input.ip);
      this.addEvent({
        type: "auth.failure",
        severity: "medium",
        ip: input.ip,
        method: input.method,
        path,
        requestId: input.requestId,
        status: input.status,
        actorRole: input.role,
        actorUserId: input.userId,
        message: "Authorization failure recorded",
      });
      if (breach) {
        this.addEvent({
          type: "auth.failure_threshold",
          severity: "high",
          ip: input.ip,
          method: input.method,
          path,
          requestId: input.requestId,
          status: input.status,
          message: "Auth failure threshold exceeded; IP auto-blocked",
          metadata: {
            threshold: this.config.authFailureThreshold,
            windowMs: this.config.authFailureWindowMs,
          },
        });
        this.blockIp(input.ip, "auth-failure-threshold", undefined, {
          requestId: input.requestId,
          method: input.method,
          path,
        });
      }
      return;
    }

    if (input.status >= 500) {
      this.addEvent({
        type: "http.error",
        severity: "low",
        ip: input.ip,
        method: input.method,
        path,
        requestId: input.requestId,
        status: input.status,
        actorRole: input.role,
        actorUserId: input.userId,
        message: "Server error response observed",
        metadata: input.latencyMs != null ? { latencyMs: input.latencyMs } : undefined,
      });
    }
  }

  blockIp(
    ip: string,
    reason: string,
    seconds?: number,
    metadata?: { requestId?: string; method?: string; path?: string; actorUserId?: string; actorRole?: AuthRole },
  ): void {
    const requested = seconds && seconds > 0 ? seconds : this.config.autoBlockSeconds;
    const durationSec = Math.min(requested, MAX_BLOCK_SECONDS);
    const untilMs = Date.now() + durationSec * 1000;
    this.blocklist.set(ip, { untilMs, reason });
    this.addEvent({
      type: "ip.blocked",
      severity: "high",
      ip,
      requestId: metadata?.requestId,
      method: metadata?.method,
      path: metadata?.path,
      actorUserId: metadata?.actorUserId,
      actorRole: metadata?.actorRole,
      message: `IP blocked for ${durationSec}s (${reason})`,
      metadata: {
        until: new Date(untilMs).toISOString(),
      },
    });
  }

  unblockIp(
    ip: string,
    metadata?: { actorUserId?: string; actorRole?: AuthRole },
  ): boolean {
    const existed = this.blocklist.delete(ip);
    if (existed) {
      this.addEvent({
        type: "ip.unblocked",
        severity: "info",
        ip,
        actorUserId: metadata?.actorUserId,
        actorRole: metadata?.actorRole,
        message: "IP removed from blocklist",
      });
    }
    return existed;
  }

  getEvents(limit = 200): CyberTigerEvent[] {
    const max = Math.max(1, Math.min(limit, this.config.maxEvents));
    return this.events.slice(Math.max(0, this.events.length - max)).reverse();
  }

  getStatus(): CyberTigerStatus {
    this.cleanupExpiredBlocks();
    return {
      enabled: this.config.enabled,
      config: this.config,
      counters: {
        totalInspected: this.counters.totalInspected,
        blocked: this.counters.blocked,
        signatureHits: this.counters.signatureHits,
        rateLimited: this.counters.rateLimited,
        authFailures: this.counters.authFailures,
        activeBlocks: this.blocklist.size,
        storedEvents: this.events.length,
      },
      activeBlocks: Array.from(this.blocklist.entries()).map(([ip, value]) => ({
        ip,
        until: new Date(value.untilMs).toISOString(),
        reason: value.reason,
      })),
    };
  }

  private addEvent(event: Omit<CyberTigerEvent, "id" | "timestamp">): void {
    this.events.push({
      id: randomUUID(),
      timestamp: nowIso(),
      ...event,
    });
    if (this.events.length > this.config.maxEvents) {
      this.events.splice(0, this.events.length - this.config.maxEvents);
    }
  }

  /** Addresses currently tracked by the rate-limit and auth-failure windows. */
  trackedWindowCounts(): { rate: number; authFailures: number } {
    return { rate: this.rateByIp.size, authFailures: this.authFailuresByIp.size };
  }

  private cleanupExpiredBlocks(): void {
    const now = Date.now();
    for (const [ip, info] of this.blocklist.entries()) {
      if (info.untilMs <= now) {
        this.blocklist.delete(ip);
      }
    }
    if (now - this.lastWindowSweepMs < WINDOW_SWEEP_INTERVAL_MS) return;
    this.lastWindowSweepMs = now;
    // An expired window is reset on the address's next request anyway, so
    // forgetting it changes nothing but memory.
    for (const [ip, bucket] of this.rateByIp.entries()) {
      if (now - bucket.windowStartMs >= this.config.rateLimitWindowMs) this.rateByIp.delete(ip);
    }
    for (const [ip, window] of this.authFailuresByIp.entries()) {
      if (now - window.windowStartMs >= this.config.authFailureWindowMs) this.authFailuresByIp.delete(ip);
    }
  }

  /**
   * Start a fresh window for `ip`, keeping the map ordered by window start
   * (re-inserted at the end), then drop the oldest beyond MAX_TRACKED_IPS.
   */
  private startWindow<T>(windows: Map<string, T>, ip: string, window: T): void {
    windows.delete(ip);
    windows.set(ip, window);
    for (const oldest of windows.keys()) {
      if (windows.size <= MAX_TRACKED_IPS) break;
      windows.delete(oldest);
    }
  }

  private applyRateLimit(ip: string): boolean {
    const now = Date.now();
    const existing = this.rateByIp.get(ip);
    if (!existing || now - existing.windowStartMs >= this.config.rateLimitWindowMs) {
      this.startWindow(this.rateByIp, ip, {
        windowStartMs: now,
        count: 1,
      });
      return true;
    }
    existing.count += 1;
    return existing.count <= this.config.rateLimitMax;
  }

  private registerAuthFailure(ip: string): boolean {
    const now = Date.now();
    const existing = this.authFailuresByIp.get(ip);
    if (!existing || now - existing.windowStartMs >= this.config.authFailureWindowMs) {
      this.startWindow(this.authFailuresByIp, ip, {
        windowStartMs: now,
        failures: 1,
      });
      return false;
    }
    existing.failures += 1;
    return existing.failures >= this.config.authFailureThreshold;
  }

  private detectSignature(
    req: Request,
  ): { name: string; severity: CyberTigerSeverity } | null {
    const rawCandidate = `${req.method} ${req.originalUrl ?? req.url}`.toLowerCase();
    // Decode each %XX on its own: one malformed escape used to make decodeURIComponent throw and leave
    // the whole URL undecoded, so `%2e%2e/` next to a bad escape went unseen (review of #347).
    const decodedCandidate = rawCandidate.replace(/%[0-9a-f]{2}/gi, (m) => String.fromCharCode(parseInt(m.slice(1), 16)));
    for (const signature of SIGNATURE_PATTERNS) {
      if (signature.pattern.test(rawCandidate) || signature.pattern.test(decodedCandidate)) {
        return { name: signature.name, severity: signature.severity };
      }
    }
    return null;
  }
}
