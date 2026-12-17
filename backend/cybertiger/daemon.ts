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
  | "auth.session_ended"
  | "auth.key_denied"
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
  /** This server ended the caller's session (idle sign-out): a 401/403 for it is not an attack and is not counted. */
  sessionEnded?: boolean;
  /**
   * The /api/v1 key layer refused a caller that presented a real organisation API key (expired, scope or route
   * not granted, plan without API access): a customer to fix, not a prober. Logged, not counted. Set only by
   * the server from `isKeyHolderDenial(res)`, never from anything the client sends.
   */
  keyHolderDenied?: boolean;
}

/** res.locals flag the /api/v1 key layer sets on a refusal of a real key (see keyHolderDenied). */
const KEY_HOLDER_DENIAL = "cyberTigerKeyHolderDenial";

/** Marks this response as a refusal of a real organisation API key, so CyberTiger logs it without counting it. */
export function markKeyHolderDenial(res: { locals: Record<string, unknown> }): void {
  res.locals[KEY_HOLDER_DENIAL] = true;
}

export function isKeyHolderDenial(res: { locals: Record<string, unknown> }): boolean {
  return res.locals[KEY_HOLDER_DENIAL] === true;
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

function normalizeIp(raw: string | undefined): string {
  if (!raw) return "unknown";
  return raw.trim().toLowerCase();
}

export function isLoopback(ip: string): boolean {
  return ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
}

/** X-Forwarded-For entries in order, client first, the last proxy's peer last. */
function forwardedChain(req: Request): string[] {
  const header = req.headers["x-forwarded-for"];
  return (Array.isArray(header) ? header.join(",") : header ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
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
  { name: "path-traversal", pattern: /(\.\.\/|%2e%2e%2f|%2e%2e\\)/i, severity: "high" },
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
  const ip = typeof input.ip === "string" ? input.ip.trim().toLowerCase() : "";
  if (!ip) return { ok: false, error: "Missing ip" };
  if (ip.length > MAX_IP_CHARS || isIP(ip) === 0) return { ok: false, error: "ip must be an IPv4 or IPv6 address" };
  if (input.reason !== undefined && typeof input.reason !== "string") return { ok: false, error: "reason must be text" };
  const reason = (input.reason ?? "").trim().slice(0, MAX_BLOCK_REASON_CHARS) || "manual-admin-action";
  if (input.seconds === undefined || input.seconds === null) return { ok: true, ip, reason };
  const seconds = Number(input.seconds);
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
   * The client's address. X-Forwarded-For is trusted only from a loopback
   * peer (a local reverse proxy), and then the client is its last
   * non-loopback entry: each proxy appends the peer it saw, so local hops
   * (vite with xfwd, the self-hosted TLS proxy in docs/INSTALL.md) come after
   * the real client's address. The header from a non-loopback peer is
   * client-controlled and ignored, so a remote client can't dodge blocks or
   * get other addresses blocked. In the live install tailscale serve sends
   * /api straight to :3001, so trailing loopback hops come from the
   * self-hosted proxy and the dev/preview server.
   */
  extractClientIp(req: Request): string {
    const peer = normalizeIp(req.socket?.remoteAddress ?? req.ip ?? undefined);
    const forwarded = forwardedChain(req);
    if (isLoopback(peer) && forwarded.length > 0) {
      for (let i = forwarded.length - 1; i >= 0; i -= 1) {
        const hop = normalizeIp(forwarded[i]);
        if (!isLoopback(hop)) return hop;
      }
      return normalizeIp(forwarded[forwarded.length - 1]);
    }
    return peer;
  }

  /**
   * A process on this machine: a loopback peer whose X-Forwarded-For chain,
   * if any, is all loopback (e.g. a browser on this Mac through vite's xfwd
   * proxy at :8080), with no tailscale-user-login. It is never auto-blocked:
   * blocking it only takes Gauss down for its owner (one stale tab would cut
   * off Argo and the local console), and anyone local already controls the
   * machine. It is still rate-limited and still gets 401/403. Any
   * non-loopback entry means a proxied remote client, blocked under its own
   * address as normal; a non-loopback peer is never local, whatever it sends.
   */
  isDirectLocal(req: Request): boolean {
    const peer = normalizeIp(req.socket?.remoteAddress ?? req.ip ?? undefined);
    if (!isLoopback(peer) || req.headers["tailscale-user-login"]) return false;
    return forwardedChain(req).every((hop) => isLoopback(normalizeIp(hop)));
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
        message: "Request blocked by Nadia",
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
    if ((input.status === 401 || input.status === 403) && input.sessionEnded) {
      this.addEvent({
        type: "auth.session_ended",
        severity: "low",
        ip: input.ip,
        method: input.method,
        path,
        requestId: input.requestId,
        status: input.status,
        message: "Request with a session this server signed out (idle); not counted as an auth failure",
      });
      return;
    }
    if ((input.status === 401 || input.status === 403) && input.keyHolderDenied) {
      this.addEvent({
        type: "auth.key_denied",
        severity: "low",
        ip: input.ip,
        method: input.method,
        path,
        requestId: input.requestId,
        status: input.status,
        message: "API key refused (expired, scope, route or plan); the key is real, so not counted as an auth failure",
      });
      return;
    }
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
    let decodedCandidate: string;
    try {
      decodedCandidate = decodeURIComponent(rawCandidate);
    } catch {
      decodedCandidate = rawCandidate;
    }
    for (const signature of SIGNATURE_PATTERNS) {
      if (signature.pattern.test(rawCandidate) || signature.pattern.test(decodedCandidate)) {
        return { name: signature.name, severity: signature.severity };
      }
    }
    return null;
  }
}
