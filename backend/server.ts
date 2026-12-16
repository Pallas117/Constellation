import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import cors from "cors";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  authenticateOptional,
  authenticateRequest,
  authenticateSocket,
  refuseIdleSessionOnAuthRoutes,
  roleSatisfies,
  type AuthContext,
  type AuthenticatedRequest,
} from "./auth.js";
import { CyberTigerDaemon, parseAdminBlock, parseAdminUnblock } from "./cybertiger/daemon.js";
import { inferNowcast, parseNowcastRequest, triggerTraining } from "./ml-client/client.js";
import {
  canonicalSince,
  getAuroraMap,
  getCanonicalFeed,
  getLatestCanonical,
  getLatestMms,
  getSourceStatus,
  mmsSince,
  seedCanonical,
} from "./state.js";
import type {
  CanonicalSpaceWeatherPoint,
  MMSReconVectorPoint,
  IngestionTickResult,
} from "./types.js";
import { bodyErrorResponse } from "./lib/body-errors.js";
import { asyncRoute } from "./lib/async-route.js";
import { withFreshness } from "./lib/freshness.js";
import { canSend, sweepDeadSockets, trackLiveness, WS_HEARTBEAT_MS } from "./lib/socket-keepalive.js";
import { IngestionWorker, liveIngestSources } from "./worker/ingest-loop.js";
import { MAX_QUERY_CHARS, memoryConfigured, memoryQuery, memoryStatus } from "./memory/client.js";
import { worldStateFromFeed } from "./world/build.js";
import { createSwapPlan, scheduledRebalance } from "./services/device-swap-manager.js";
import { encodeCanonicalPoint } from "./lib/proto.js";
import { linkGuardian } from "./lib/connectivity.js";
import { bedrock } from "./lib/local-db.js";
import { routeUpgrades, type UpgradeDecision } from "./lib/ws-upgrade.js";
import { originAllowed, parseAllowedOrigins } from "./lib/allowed-origins.js";
import { retentionFromEnv, startTelemetryRetention } from "./lib/telemetry-retention.js";
import { queryLimit } from "./lib/query-limit.js";
import { auroraMapReply, encodedReply, sendJsonList } from "./lib/json-response.js";
import { diskFreeBytes, overall, readTpms } from "./lib/tpm.js";
import { SPACE_OBJECT_CATALOG } from "./lib/space-object-catalog.js";
import {
  accountBackoff,
  auth,
  CLIENT_IP_HEADER,
  ensureAuthSchema,
  passkeyConfig,
  ssoAllowedDomain,
  ssoGithubEnabled,
  ssoGoogleEnabled,
} from "./better-auth.js";
import { DIRECT_LOCAL_HEADER } from "./auth-backoff.js";
import { isPasskeyAuthRequest, passkeyWarnings } from "./passkey-policy.js";
import { windowLimit } from "./rate-limit.js";
import { toNodeHandler } from "better-auth/node";
import { SelfHealerAgent } from "./cybertiger/self-healer.js";
import { bootSwitches } from "./lib/boot-switches.js";
import deviceRegistryRouter from "./device-registry.js";
import { createMeshRouters } from "./mesh/router.js";
import { enforceApiPolicy, isPublic } from "./rbac.js";
import { OrgStorage, orgDataRoot, startOrgRetention } from "./commerce/org-storage.js";
import { CommerceStore } from "./commerce/store.js";
import { createDataApiRouter, createOrgRouter, createPilotRequestHandler } from "./commerce/routers.js";
import { createArchiveProvider } from "./trust/archive-history.js";
import { EnvironmentHistory } from "./trust/environment.js";
import { createEvidenceRouter } from "./trust/evidence-router.js";
import { createFundingRouter } from "./funding/router.js";
import { getL1Structures } from "./adapters/noaa-swpc.js";
import { envNumber, envPort } from "./lib/env-number.js";
import { fieldAges } from "./lib/data-flow.js";

const app = express();
const cyberTiger = new CyberTigerDaemon();
// What the backend starts on boot; GAU-228 parks some of it on small hosts (backend/lib/boot-switches.ts).
const switches = bootSwitches();
const selfHealer = new SelfHealerAgent({ proxyPort: envPort(process.env.PROXY_PORT, 3001) });

// Forward self-healer events into CyberTiger event stream for HUD visibility
selfHealer.on("heal-event", (evt) => {
  console.log(`[SelfHealer→CyberTiger] ${evt.layer}: ${evt.diagnosis}`);
});

type CyberTigerRequest = AuthenticatedRequest & {
  security?: {
    requestId: string;
    ip: string;
    local?: boolean;
    startedAtMs: number;
    path: string;
    method: string;
  };
};

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("permissions-policy", "geolocation=(), microphone=(), camera=()");
  // This server answers JSON, protobuf and PDF downloads, never a page: if a browser ever renders
  // one as a document, it may load nothing and be framed by nobody. better-auth's own pages
  // (/api/auth/*) keep its defaults.
  if (!req.path.startsWith("/api/auth/")) {
    res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  }
  next();
});

// After the security headers, so a rejected body (400/413/415) carries them too.
app.use(express.json({ limit: "2mb" }));

const allowedOriginSet = new Set(parseAllowedOrigins());

/** Exact ALLOWED_ORIGINS match only, in every NODE_ENV (VC-007: no any-loopback-port fallback). */
export function isAllowedOrigin(origin: string | null | undefined): boolean {
  return originAllowed(origin, allowedOriginSet);
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
        return;
      }
      // Not an Error: that reaches the error handler (stack in the log, 500). Without CORS headers
      // the browser blocks the response itself.
      console.warn(`[CORS] Blocked origin: ${JSON.stringify(String(origin).slice(0, 200))}`);
      callback(null, false);
    },
    credentials: true,
  }),
);

// Better-Auth handler. It rate-limits by CLIENT_IP_HEADER; set it here from the
// address CyberTiger trusts so a client can't pick its own bucket.
app.use("/api/auth", cyberTigerGuard);
app.use("/api/auth", (req, _res, next) => {
  req.headers[CLIENT_IP_HEADER] = cyberTiger.extractClientIp(req);
  // The per-account sign-in pause skips a caller on this machine (the owner at the local console), by CyberTiger's
  // own rule. Decided here from the connection; whatever a client sent under this name is removed.
  if (cyberTiger.isDirectLocal(req)) req.headers[DIRECT_LOCAL_HEADER] = "1";
  else delete req.headers[DIRECT_LOCAL_HEADER];
  next();
});
// Idle operator sessions are refused on auth routes too; sign-in remains open.
app.use("/api/auth", withAsyncMiddleware(refuseIdleSessionOnAuthRoutes));

// Passkey ceremonies (GAU-235) are rate-limited per client address here, in front of better-auth: a sign-in is two
// requests (options, then verify), and adding a passkey two more. Decided on the cleaned-up path better-auth routes
// on, not the raw path an `app.use("/api/auth/passkey")` mount would match (review of #211, item 6): a passkey path
// written with dot segments, percent-encoding, backslashes or empty segments is refused outright. better-auth's own
// limiter (better-auth.ts) also caps the two verify routes. 429 and 400, never 401/403, so CyberTiger doesn't count them.
const passkeyClientIp = (req: express.Request) => cyberTiger.extractClientIp(req);
const PASSKEY_LIMIT_MESSAGE = "Too many passkey attempts. Wait a minute and try again.";
const passkeyRouteLimit = windowLimit({ windowMs: 60_000, max: 60, keyOf: passkeyClientIp, message: PASSKEY_LIMIT_MESSAGE });
const passkeyVerifyLimit = windowLimit({ windowMs: 60_000, max: 10, keyOf: passkeyClientIp, message: PASSKEY_LIMIT_MESSAGE });
const PASSKEY_VERIFY_PATH = /\/passkey\/verify-(?:authentication|registration)\/?$/i;
app.use("/api/auth", (req, res, next) => {
  const { passkey, canonical, path } = isPasskeyAuthRequest(req.originalUrl ?? req.url);
  if (!passkey) {
    next();
    return;
  }
  if (!canonical) {
    res.status(400).json({ error: "Bad request path." });
    return;
  }
  passkeyRouteLimit(req, res, () => {
    if (PASSKEY_VERIFY_PATH.test(path)) passkeyVerifyLimit(req, res, next);
    else next();
  });
});
app.all("/api/auth/*", toNodeHandler(auth));

function withAsyncMiddleware(
  fn: (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) => Promise<void>,
) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    Promise.resolve(fn(req as AuthenticatedRequest, res, next)).catch(next);
  };
}

function parseLookback(value: unknown, fallbackMs: number): number {
  if (typeof value !== "string" || value.length === 0) {
    return fallbackMs;
  }
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(value.trim());
  if (!match) {
    return fallbackMs;
  }
  const h = Number(match[1] ?? 0);
  const m = Number(match[2] ?? 0);
  const s = Number(match[3] ?? 0);
  const total = ((h * 60 + m) * 60 + s) * 1000;
  return total > 0 ? total : fallbackMs;
}

// Lookback queries on the live buffers: a binary search over their measurement times (state.ts).
const canonicalLookback = (lookbackMs: number, limit: number) => canonicalSince(Date.now() - lookbackMs, limit);
const mmsLookback = (lookbackMs: number, limit: number) => mmsSince(Date.now() - lookbackMs, limit);

async function fetchCanonicalFromDb(
  lookbackMs: number,
  limit: number,
  accessToken?: string,
): Promise<CanonicalSpaceWeatherPoint[] | null> {
  // Supabase database access has been removed; memory and bedrock are the current sources.
  return null;
}

async function fetchMmsFromDb(
  lookbackMs: number,
  limit: number,
  accessToken?: string,
): Promise<MMSReconVectorPoint[] | null> {
  // Supabase database access has been removed; memory and bedrock are the current sources.
  return null;
}

async function currentTpms(pipeline = worker.getPipelineLatency()) {
  return readTpms({
    pipeline,
    failedWrites: bedrock.failedWrites,
    rejectedPoints: bedrock.rejectedPoints,
    deadLettered: bedrock.deadLettered,
    diskFreeBytes: await diskFreeBytes(bedrock.dataDir),
    rssBytes: process.memoryUsage().rss,
    sources: getSourceStatus(),
    skill: worker.forecastSkill.skill(),
  });
}

app.get("/health", asyncRoute(async (_req, res) => {
  // Public: overall TPM status and the ids of red measures only, no values. GAU-122.
  // `ok` is liveness only (the guard and systemd restart on it): a NOAA outage must never flip it.
  // `data` (GAU-301) says whether data flows and whose fault a gap is; its ages come from the same
  // timestamps the public /api/feed/space-weather/latest point carries, so nothing new is exposed.
  const pipeline = worker.getPipelineLatency();
  const tpms = await currentTpms(pipeline);
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    tpm: { status: overall(tpms), red: tpms.filter((t) => t.status === "red").map((t) => t.id) },
    data: { verdict: pipeline.status, cause: selfHealer.dataFlow().cause, ageMs: fieldAges(worker.getLatestCanonical(), Date.now()) },
  });
}));

/** Longest email an admin request may name (RFC 5321 path limit is 256; 320 is the usual upper bound). */
const MAX_EMAIL_CHARS = 320;

/**
 * CyberTiger in front of every /api request, sign-in included: blocked IPs, attack signatures and the rate limit
 * are refused, and every 401/403 counts toward the auto-block (threat model TM-01: failed sign-ins used to skip it,
 * because /api/auth is mounted first). A function declaration, so the /api/auth mount above can use it.
 */
function cyberTigerGuard(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const start = Date.now();
  const decision = cyberTiger.inspectRequest(req);
  const tracked = req as CyberTigerRequest;

  tracked.security = {
    requestId: decision.requestId,
    ip: decision.ip,
    local: decision.local,
    startedAtMs: start,
    path: req.originalUrl ?? req.url,
    method: req.method,
  };
  res.setHeader("x-request-id", decision.requestId);

  res.on("finish", () => {
    const detail = tracked.security;
    if (!detail) {
      return;
    }
    cyberTiger.recordResponse({
      requestId: detail.requestId,
      ip: detail.ip,
      local: detail.local,
      method: detail.method,
      path: detail.path,
      status: res.statusCode,
      role: tracked.auth?.role,
      userId: tracked.auth?.userId,
      latencyMs: Date.now() - detail.startedAtMs,
      sessionEnded: tracked.sessionEnded === true,
    });
  });

  if (!decision.allowed) {
    res.status(decision.status ?? 429).json({
      error: decision.message ?? "Blocked by Nadia",
      requestId: decision.requestId,
    });
    return;
  }

  next();
}

app.use("/api", cyberTigerGuard);
// Tells the login page which sign-in methods to offer (public, no secrets).
app.get("/api/sso-options", (_req, res) => {
  const any = ssoGoogleEnabled || ssoGithubEnabled;
  res.json({
    google: ssoGoogleEnabled,
    github: ssoGithubEnabled,
    domain: any ? ssoAllowedDomain : null,
    // The host passkeys work at (public: the RP ID is in every WebAuthn request anyway); null: passkeys off.
    passkey: passkeyConfig.origins.length > 0 ? { rpId: passkeyConfig.rpID } : null,
  });
});

// Argo agents report with a device token, so this sits before session auth.
const mesh = createMeshRouters();
app.use("/api/mesh", mesh.agent);

// Paid data API: organisation API keys, plans, quotas and metering. Keys, not
// sessions, so this also sits before session auth (backend/commerce/).
const commerceDb = path.resolve(process.env.COMMERCE_DB_PATH ?? "data/commerce/commerce.db");
const commerce = new CommerceStore(commerceDb);
const orgStorage = new OrgStorage(orgDataRoot(commerceDb));
app.use(
  "/api/v1",
  createDataApiRouter(commerce, {
    latest: async () => {
      const fromDb = await fetchCanonicalFromDb(5 * 60 * 1000, 1);
      const point = fromDb && fromDb.length > 0 ? fromDb[fromDb.length - 1] : getLatestCanonical();
      return point ? withFreshness(point) : null;
    },
    history: async (lookbackMs, limit) => {
      const fromDb = await fetchCanonicalFromDb(lookbackMs, limit);
      return fromDb ? { source: "database", points: fromDb } : { source: "memory", points: canonicalLookback(lookbackMs, limit) };
    },
    sources: () => getSourceStatus(),
    // Trust records read the in-memory feed (~28 h at 5 s), longer than any plan's lookback.
    environment: () => new EnvironmentHistory(getCanonicalFeed(), "live feed"),
    orgStorage,
    archives: createArchiveProvider(),
  }),
);

// Who may call what lives in one table (backend/rbac.ts). Public routes (the
// open landing visualisation) attach a session if present; all others need one.
app.use(
  "/api",
  withAsyncMiddleware((req, res, next) =>
    isPublic(req.method, req.path) ? authenticateOptional(req, res, next) : authenticateRequest(req, res, next),
  ),
);
app.use("/api", enforceApiPolicy);

// Organisation self-service: keys and usage for members (policy: backend/rbac.ts).
app.use("/api/orgs", createOrgRouter(commerce));

// Public "Request a pilot" form on the landing page.
app.post("/api/pilot-requests", createPilotRequestHandler(commerce, Date.now, (req) => cyberTiger.extractClientIp(req)));

// Mesh & Network page: onboarding for everyone signed in, team status for operators.
app.use("/api/mesh", mesh.ui);

// Evidence view of the operator console: the pilot flow (log -> trust records -> evidence pack ->
// PDF -> check). Operators only (API_POLICY); nothing is stored and nothing is signed here.
app.use("/api/trust/evidence", createEvidenceRouter());

// Funding tracker view: admins only (API_POLICY), read-only, from a CSV export on this machine
// (FUNDING_TRACKER_CSV, outside the repository). Off unless that is set; nothing is stored or logged.
app.use("/api/admin/funding", createFundingRouter());

// RAG endpoints: operators only (status and query; API_POLICY in rbac.ts).
// Knowledge memory: the Cosmic Brain sidecar (backend/memory/client.ts, docs/memory-sidecar.md).
// Nothing here is mocked: when the service is down the reply says so, never a canned count or
// answer. Indexing is an operator task on the memory host and has no route here.
app.get("/api/rag/status", asyncRoute(async (_req, res) => {
  const status = await memoryStatus();
  if (!status.available) {
    // configured: false (GAUSS_MEMORY_URL=off) tells the console to hide the panel, not show it offline.
    res.status(503).json({ ok: false, configured: memoryConfigured(), error: status.reason });
    return;
  }
  res.json({ ok: true, chunkCount: status.chunks, ...status });
}));

app.post("/api/rag/query", asyncRoute(async (req: express.Request, res: express.Response) => {
  const { query, topK } = (req.body ?? {}) as { query?: unknown; topK?: unknown };
  if (typeof query !== "string" || !query.trim()) {
    res.status(400).json({ ok: false, error: "Missing query" });
    return;
  }
  if (query.length > MAX_QUERY_CHARS) {
    res.status(400).json({ ok: false, error: `Query longer than ${MAX_QUERY_CHARS} characters` });
    return;
  }
  const result = await memoryQuery(query, typeof topK === "number" ? topK : 8);
  if (!result.available) {
    res.status(503).json({ ok: false, error: result.reason });
    return;
  }
  res.json({ ok: true, answer: result.answer, sources: result.sources });
}));

// Device lifecycle endpoints: any signed-in user, for their own devices (API_POLICY in rbac.ts)
app.use("/api/device", deviceRegistryRouter);

app.get("/api/feed/space-weather/5s", asyncRoute(async (req: AuthenticatedRequest, res) => {
  const lookbackMs = parseLookback(req.query.lookback, 24 * 60 * 60 * 1000);
  const limit = queryLimit(req.query.limit, 17280, 17280);
  const token = req.auth?.token;

  const fromDb = await fetchCanonicalFromDb(lookbackMs, limit, token);
  const points = fromDb ?? canonicalLookback(lookbackMs, limit);

  // LEVEL 4 REDUNDANCY: Bedrock Fallback if both DB and Memory are insufficient
  if (points.length === 0) {
    const local = await bedrock.getRecent(limit);
    const mapped = local.filter(l => l.type === "canonical").map(l => l.data);
    if (mapped.length > 0) {
      res.json({ source: "bedrock", count: mapped.length, points: mapped });
      return;
    }
  }

  // The 24 h backfill is ~56 MB: streamed in chunks (same bytes) so it doesn't stall other requests.
  await sendJsonList(res, { source: "memory", count: points.length }, "points", points);
}));

app.get("/api/feed/space-weather/latest", asyncRoute(async (req: AuthenticatedRequest, res) => {
  const fromDb = await fetchCanonicalFromDb(5 * 60 * 1000, 1, req.auth?.token);
  let point = fromDb && fromDb.length > 0 ? fromDb[fromDb.length - 1] : getLatestCanonical();

  // LEVEL 4 REDUNDANCY: Bedrock Fallback for latest
  if (!point) {
    const local = await bedrock.getRecent(1);
    const mapped = local.filter(l => l.type === "canonical").map(l => l.data as CanonicalSpaceWeatherPoint);
    if (mapped.length > 0) point = mapped[0];
  }

  if (!point) {
    res.status(404).json({ error: "No feed data yet" });
    return;
  }
  res.json(withFreshness(point));
}));

app.get("/api/feed/space-objects", (_req, res) => {
  res.json({
    source: "catalog",
    count: SPACE_OBJECT_CATALOG.length,
    objects: SPACE_OBJECT_CATALOG,
  });
});

// 72-hour anomaly forecast: a trained model's output, or an explicit "unavailable"
app.get("/api/forecast/anomaly", asyncRoute(async (_req, res) => {
  // Serve the ingest loop's forecast (computed from its last 6 h of measured points every 5 min)
  // instead of calling the model with no data on every request. GAU-115.
  const forecast = worker.getLatestForecast();
  if (forecast) {
    res.json(forecast);
    return;
  }
  res.json({
    available: false,
    modelVersion: null,
    generatedAt: new Date().toISOString(),
    horizonHours: 3,
    reason: "No forecast computed yet; the ingest loop runs one every 5 min.",
  });
}));

app.get("/api/feed/space-weather/latest/proto", asyncRoute(async (req: AuthenticatedRequest, res) => {
  const fromDb = await fetchCanonicalFromDb(5 * 60 * 1000, 1, req.auth?.token);
  let point = fromDb && fromDb.length > 0 ? fromDb[fromDb.length - 1] : getLatestCanonical();
  
  // Bedrock fallback for proto
  if (!point) {
    const local = await bedrock.getRecent(1);
    const mapped = local.filter(l => l.type === "canonical").map(l => l.data as CanonicalSpaceWeatherPoint);
    if (mapped.length > 0) point = mapped[0];
  }

  if (!point) {
    res.status(404).end();
    return;
  }
  try {
    const buffer = await encodeCanonicalPoint(withFreshness(point));
    res.setHeader("Content-Type", "application/x-protobuf");
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).end();
  }
}));

app.get("/api/feed/mms/reconnection", asyncRoute(async (req: AuthenticatedRequest, res) => {
  const lookbackMs = parseLookback(req.query.lookback, 2 * 60 * 60 * 1000);
  const limit = queryLimit(req.query.limit, 1440, 5000);
  const token = req.auth?.token;

  const fromDb = await fetchMmsFromDb(lookbackMs, limit, token);
  const vectors = fromDb ?? mmsLookback(lookbackMs, limit);

  // LEVEL 4 REDUNDANCY: Bedrock Fallback for MMS
  if (vectors.length === 0) {
    const local = await bedrock.getRecent(limit);
    const mapped = local.filter(l => l.type === "mms").map(l => l.data);
    if (mapped.length > 0) {
      res.json({ source: "bedrock", count: mapped.length, vectors: mapped });
      return;
    }
  }

  res.json({
    source: "memory",
    count: vectors.length,
    vectors,
  });
}));

app.get("/api/feed/mms/reconnection/latest", asyncRoute(async (req: AuthenticatedRequest, res) => {
  const fromDb = await fetchMmsFromDb(30 * 60 * 1000, 1, req.auth?.token);
  let vector = fromDb && fromDb.length > 0 ? fromDb[fromDb.length - 1] : getLatestMms();

  // LEVEL 4 REDUNDANCY: Bedrock Fallback for latest MMS
  if (!vector) {
    const local = await bedrock.getRecent(1);
    const mapped = local.filter(l => l.type === "mms").map(l => l.data as MMSReconVectorPoint);
    if (mapped.length > 0) vector = mapped[0];
  }

  if (!vector) {
    res.status(404).json({ error: "No MMS reconnection data yet" });
    return;
  }
  res.json(vector);
}));

/** Frame labels a client may ask the aurora map for (GSM is what the UI requests). */
const AURORA_MAP_FRAMES: ReadonlySet<string> = new Set(["gsm", "gse", "geo", "sm", "mag"]);

app.get("/api/feed/aurora/map", asyncRoute(async (req: AuthenticatedRequest, res) => {
  // Both are echoed into the reply, and each new pair costs a fresh compression of the ~5 MB map:
  // only a frame name and a real timestamp are accepted, never free text.
  const projection = req.query.projection === undefined ? "gsm" : req.query.projection;
  if (typeof projection !== "string" || !AURORA_MAP_FRAMES.has(projection)) {
    res.status(400).json({ error: `projection must be one of: ${[...AURORA_MAP_FRAMES].join(", ")}` });
    return;
  }
  const rawTs = req.query.ts;
  if (rawTs !== undefined && (typeof rawTs !== "string" || rawTs.length > 40 || !Number.isFinite(Date.parse(rawTs)))) {
    res.status(400).json({ error: "ts must be an ISO 8601 timestamp" });
    return;
  }
  const timestamp = typeof rawTs === "string" ? new Date(rawTs).toISOString() : null;

  const map = getAuroraMap();
  if (!map) {
    res.status(404).json({ error: "No aurora map yet" });
    return;
  }

  // ~5 MB of JSON every 5 s per tab: serialised and compressed once per map, not per poll.
  // If-None-Match on an unchanged map gets a 304 (Express checks req.fresh).
  const encoding = req.acceptsEncodings("br") === "br" ? "br" : req.acceptsEncodings("gzip") === "gzip" ? "gzip" : "identity";
  const reply = encodedReply(auroraMapReply(map, projection, timestamp), encoding);
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("ETag", reply.etag);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (reply.encoding !== "identity") res.setHeader("Content-Encoding", reply.encoding);
  res.send(reply.body);
}));

app.get("/api/feed/sources/status", (req: AuthenticatedRequest, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    sources: getSourceStatus(),
    auth: {
      userId: req.auth?.userId ?? null,
      role: req.auth?.role ?? null,
    },
  });
});

app.get("/api/security/cybertiger/status", (_req: AuthenticatedRequest, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    status: cyberTiger.getStatus(),
  });
});

app.get("/api/system/connectivity", (req: AuthenticatedRequest, res) => {
  res.json(linkGuardian.getStatus());
});

// Per-stage ingest latency and the age of the data being served (fresh / degraded / stale / stalled).
app.get("/api/system/pipeline", (_req: AuthenticatedRequest, res) => {
  res.json(worker.getPipelineLatency());
});

// Typed world state (GAU-39): reconstructed read-only from the live feed; never writes back.
app.get("/api/world/state", (_req: AuthenticatedRequest, res) => {
  const { state, observations } = worldStateFromFeed(getCanonicalFeed(), new Date().toISOString());
  const used = new Set(state.observationIds);
  res.json({ state, observations: observations.filter((o) => used.has(o.id)) });
});

// Technical performance measures with thresholds and margins (NASA SE §6.7). GAU-122.
app.get("/api/system/tpm", asyncRoute(async (_req: AuthenticatedRequest, res) => {
  const tpms = await currentTpms();
  res.json({ generatedAt: new Date().toISOString(), status: overall(tpms), measures: tpms });
}));

// L1 structure candidates over the last 24 h (GAU-139), for the operator console (GAU-154). Before
// the first RTSW fetch there is nothing yet: 200 with null, never an error the UI would retry on.
app.get("/api/swx/structures", (_req: AuthenticatedRequest, res) => {
  const latest = getL1Structures();
  res.json(latest ?? { structures: null, reason: "No L1 data fetched yet" });
});

app.get("/api/security/cybertiger/events", (req: AuthenticatedRequest, res) => {
  const limit = queryLimit(req.query.limit, 200, 2000);
  const events = cyberTiger.getEvents(limit);
  res.json({
    timestamp: new Date().toISOString(),
    count: events.length,
    events,
  });
});

// Admin block list controls. The body is validated (backend/cybertiger/daemon.ts): a real IP
// address, a short reason, and a duration of at most MAX_BLOCK_SECONDS.
app.post("/api/security/cybertiger/block", (req: AuthenticatedRequest, res) => {
  const input = parseAdminBlock(req.body);
  if (!input.ok) {
    res.status(400).json({ error: input.error });
    return;
  }
  cyberTiger.blockIp(input.ip, input.reason, input.seconds, {
    actorRole: req.auth?.role,
    actorUserId: req.auth?.userId,
  });
  res.json({ ok: true, ip: input.ip, reason: input.reason, seconds: input.seconds ?? null });
});

app.post("/api/security/cybertiger/unblock", (req: AuthenticatedRequest, res) => {
  const input = parseAdminUnblock(req.body);
  if (!input.ok) {
    res.status(400).json({ error: input.error });
    return;
  }
  const removed = cyberTiger.unblockIp(input.ip, {
    actorRole: req.auth?.role,
    actorUserId: req.auth?.userId,
  });
  res.json({ ok: removed, ip: input.ip });
});

// Admin only (API_POLICY): clears one email's failed sign-in count and pause (backend/auth-backoff.ts), so an
// owner whose password sign-in is kept paused by someone guessing can be let back in without a restart.
app.post("/api/security/account-backoff/unpause", (req: AuthenticatedRequest, res) => {
  const email = (req.body as { email?: unknown } | null | undefined)?.email;
  if (typeof email !== "string" || !email.trim() || email.length > MAX_EMAIL_CHARS) {
    res.status(400).json({ error: "Missing or invalid email" });
    return;
  }
  const cleared = accountBackoff.unpause(email);
  // The log names who did it, never the email.
  console.info(`[auth-backoff] unpause by ${req.auth?.userId ?? "unknown"} (${req.auth?.role ?? "unknown"}): ${cleared ? "cleared" : "nothing to clear"}`);
  res.json({ ok: true, cleared });
});

app.post("/api/ai/nowcast/infer", asyncRoute(async (req: AuthenticatedRequest, res) => {
  const parsed = parseNowcastRequest(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const { horizonMinutes } = parsed;
  let sequence = parsed.sequence;
  if (sequence.length === 0) {
    const current = getLatestCanonical();
    if (!current) {
      res.status(400).json({ error: "No sequence provided and no live feed available" });
      return;
    }
    sequence = [current];
  }
  try {
    res.json(await inferNowcast({ horizonMinutes, sequence }));
  } catch (error) {
    // The message can carry the upstream ML URL: log the error name only, answer a fixed text.
    console.error(`[nowcast] inference failed (${error instanceof Error ? error.name : "unknown"})`);
    res.status(500).json({ error: "Inference failed" });
  }
}));

app.post("/api/ai/nowcast/train", asyncRoute(async (_req, res) => {
  // triggerTraining answers fixed text and logs only the error code; never echo an error message here.
  const result = await triggerTraining();
  res.status(result.started ? 200 : 503).json(result);
}));

const server = http.createServer(app);

// Clients never send data frames that matter; ws's default maxPayload is 100 MiB.
const WS_MAX_PAYLOAD_BYTES = 4096;
const wsSpaceWeather = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });
const wsMmsRecon = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

/**
 * CyberTiger, then origin + session + role, checked before the handshake. Failures count against
 * the real client address (extractClientIp), and a caller on this machine (isDirectLocal) is never
 * auto-blocked, as on the HTTP path.
 */
async function guardUpgrade(req: http.IncomingMessage, knownPath: boolean): Promise<UpgradeDecision<AuthContext>> {
  // VC-011: the same blocklist, signature and rate-limit check as cyberTigerGuard. A blocked or
  // rate-limited address gets its socket destroyed with no response body.
  const inspected = cyberTiger.inspectRequest(req as unknown as express.Request);
  if (!inspected.allowed) return { allow: false, drop: true };
  const requestOrigin = typeof req.headers.origin === "string" ? req.headers.origin : null;
  const { ip, local } = inspected;
  const record = (status: 400 | 401 | 403) =>
    cyberTiger.recordResponse({ requestId: inspected.requestId, ip, local, method: "WS", path: (req.url ?? "/ws").split("?")[0], status });
  // Screened above like any request, but no server handles this path: no auth lookup, plain 400.
  if (!knownPath) {
    record(400);
    return { allow: false, status: 400 };
  }
  if (!isAllowedOrigin(requestOrigin)) {
    record(403);
    return { allow: false, status: 403 };
  }
  const auth = await authenticateSocket(req);
  if (!auth) {
    record(401);
    return { allow: false, status: 401 };
  }
  if (!roleSatisfies(auth.role, "user")) {
    record(403);
    return { allow: false, status: 403 };
  }
  return { allow: true, context: auth };
}

routeUpgrades(
  server,
  new Map([
    ["/ws/feed/space-weather", wsSpaceWeather],
    ["/ws/feed/mms-reconnection", wsMmsRecon],
  ]),
  guardUpgrade,
);
trackLiveness(wsSpaceWeather);
trackLiveness(wsMmsRecon);

type AuthedSocket = WebSocket & { auth?: AuthContext };

// One tick counter per topic: with a shared counter, SAT-mode throttling (every 3rd tick) could
// starve one topic whenever the other was sent on interleaved ticks (bug sweep 2026-12-09 #6).
const broadcastCounts = new Map<string, number>();

function broadcast(wss: WebSocketServer, topic: string, payload: unknown): void {
  const link = linkGuardian.getStatus();
  const broadcastCount = (broadcastCounts.get(topic) ?? 0) + 1;
  broadcastCounts.set(topic, broadcastCount);

  // Satellite (SAT) Mode Throttling: Only broadcast every 3rd tick (~3s frequency) to save bandwidth
  if (link.mode === "SAT" && broadcastCount % 3 !== 0) {
    return;
  }

  const body = JSON.stringify({ topic, payload, timestamp: new Date().toISOString() });
  for (const client of wss.clients) {
    const socket = client as AuthedSocket;
    // A backed-up socket skips this tick rather than queueing it (GAU-208).
    if (socket.auth && canSend(socket)) {
      client.send(body);
    }
  }
}

wsSpaceWeather.on("connection", (socket: AuthedSocket, _req: http.IncomingMessage, auth: AuthContext) => {
  socket.auth = auth;
  // An oversize frame (maxPayload) or a protocol error emits "error" here; with no listener Node
  // throws and the whole backend dies. ws closes the socket itself (1009 etc.); log nothing from the peer.
  socket.on("error", () => undefined);

  socket.send(
    JSON.stringify({
      topic: "system",
      payload: {
        stream: "space-weather",
        message: "Connected",
        role: socket.auth?.role ?? "user",
        timestamp: new Date().toISOString(),
      },
    }),
  );
});

wsMmsRecon.on("connection", (socket: AuthedSocket, _req: http.IncomingMessage, auth: AuthContext) => {
  socket.auth = auth;
  // An oversize frame (maxPayload) or a protocol error emits "error" here; with no listener Node
  // throws and the whole backend dies. ws closes the socket itself (1009 etc.); log nothing from the peer.
  socket.on("error", () => undefined);

  socket.send(
    JSON.stringify({
      topic: "system",
      payload: {
        stream: "mms-reconnection",
        message: "Connected",
        role: socket.auth?.role ?? "user",
        timestamp: new Date().toISOString(),
      },
    }),
  );
});

const worker = new IngestionWorker(
  (result: IngestionTickResult) => {
    // GAU-301: feed the watchdog (L1 ticks, L2 bedrock writes, L3 forecast) so it can tell our stall from an upstream gap.
    selfHealer.notifyCanonicalTick({ verdict: result.pipeline?.status, upstreamFailing: result.upstreamFailing });
    if (result.persisted) selfHealer.notifyBedrockWrite();
    if (result.anomalyForecast) selfHealer.notifyForecast(result.anomalyForecast);
    if (result.canonicalPoint) {
      broadcast(wsSpaceWeather, "space-weather", result.canonicalPoint);
    }
    if (result.mmsVector) {
      broadcast(wsMmsRecon, "mms-reconnection", result.mmsVector);
    }
  },
  { sources: liveIngestSources(switches) },
);

selfHealer.register({
  onRequestTraining: async () => {
    // The self-healer only needs to know training was requested; log the outcome instead.
    const result = await triggerTraining();
    if (!result.started) console.warn(`[SelfHealer] ${result.message}`);
  },
  onResetIngestion: () => {
    worker.stop();
    worker.start();
  },
});

const swapIntervalMs = envNumber(process.env.SWAP_BALANCE_INTERVAL_MS, 45_000, { min: 1_000 });
let swapInterval: NodeJS.Timeout | null = null;
let heartbeatInterval: NodeJS.Timeout | null = null;
let stopRetention: (() => void) | null = null;
let stopOrgRetention: (() => void) | null = null;
let backendStarted = false;

export async function startBackend(options?: { host?: string; port?: number }): Promise<{ app: express.Express; server: http.Server; host: string; port: number }> {
  const host = (options?.host ?? ((process.env.PROXY_HOST ?? "127.0.0.1").trim())) || "127.0.0.1";
  const port = options?.port ?? envPort(process.env.PROXY_PORT, 3001);

  if (server.listening) {
    const address = server.address();
    const actualPort = typeof address === "object" && address?.port ? address.port : port;
    return { app, server, host, port: actualPort };
  }

  // Auth schema first: the passkey table and session fields must exist before
  // a request can sign in. Additive; a failure stops the start (deploy rolls back).
  const authChanges = await ensureAuthSchema();
  if (authChanges.length > 0) console.log(`[backend] auth schema: ${authChanges.join(", ")}`);
  console.log(
    passkeyConfig.origins.length > 0
      ? `[backend] passkeys: RP ID ${passkeyConfig.rpID} for ${passkeyConfig.origins.join(", ")}`
      : `[backend] passkeys off: no secure origin matches RP ID ${passkeyConfig.rpID}`,
  );
  for (const note of passkeyWarnings(passkeyConfig)) console.warn(note);

  // Reload the last 24 h from bedrock so the feed history and the 6 h forecast window survive a
  // restart instead of starting empty. GAU-117.
  try {
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const seeded = seedCanonical(await bedrock.getCanonicalSince(since, 20_000));
    if (seeded > 0) console.log(`[backend] reloaded ${seeded} canonical points from bedrock`);
  } catch (error) {
    console.warn("[backend] bedrock reload failed; starting with an empty buffer", error);
  }

  return new Promise((resolve, reject) => {
    server.listen(port, host, () => {
      // GAUSS_SWAP_TIMER=0 stops it; on, each tick is skipped while no device is registered.
      if (switches.swapTimer) {
        swapInterval = setInterval(() => {
          const result = scheduledRebalance();
          if (result && result.plan.summary.critical > 0) {
            console.warn("[SwapManager] critical device health detected; rebalance suggested", result.plan.summary);
          }
        }, swapIntervalMs);
      }
      heartbeatInterval = setInterval(() => {
        sweepDeadSockets(wsSpaceWeather);
        sweepDeadSockets(wsMmsRecon);
      }, WS_HEARTBEAT_MS);

      selfHealer.start();
      worker.start();
      // Telemetry retention: 3 days live, every archive kept (Josh 2026-10-29; telemetry-retention.ts).
      stopRetention = startTelemetryRetention(bedrock, retentionFromEnv());
      // Customer data: deleted 30 days after a pilot ends (GAU-297).
      stopOrgRetention = startOrgRetention(commerce, orgStorage);

      const address = server.address();
      const actualPort = typeof address === "object" && address?.port ? address.port : port;
      backendStarted = true;
      console.log(`[backend] listening on ${host}:${actualPort}`);
      if (host === "0.0.0.0") {
        console.warn(
          "[backend] warning: PROXY_HOST=0.0.0.0 exposes API on all interfaces. Prefer loopback or Tailscale IP.",
        );
      }
      resolve({ app, server, host, port: actualPort });
    });
    server.on("error", reject);
  });
}

export async function stopBackend(): Promise<void> {
  if (!backendStarted && !server.listening) {
    return;
  }

  worker.stop();
  selfHealer.stop();
  linkGuardian.stop();
  if (swapInterval) {
    clearInterval(swapInterval);
    swapInterval = null;
  }
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  stopRetention?.();
  stopRetention = null;
  stopOrgRetention?.();
  stopOrgRetention = null;

  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });

  backendStarted = false;
}

app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // GAU-231: a bad request body is the client's mistake (400/413/415), not a server fault.
  // The security headers are already set (their middleware runs before express.json()); nosniff
  // is repeated here so this answer never depends on that order.
  const bodyError = bodyErrorResponse(error);
  if (bodyError) {
    // Never log the error itself: body-parser attaches the raw body to it.
    console.warn(`[backend] rejected request body: ${bodyError.status} ${bodyError.error} (${req.method} ${req.path})`);
    res.setHeader("x-content-type-options", "nosniff");
    res.status(bodyError.status).json({ error: bodyError.error });
    return;
  }
  // The error's name and where it was thrown, not its message: messages can carry upstream URLs,
  // tokens or request data.
  const frames = error instanceof Error ? (error.stack ?? "").split("\n").slice(1, 6).join("\n") : "";
  console.error(`[backend] unhandled error (${error instanceof Error ? error.name : typeof error}) on ${req.method} ${req.path}\n${frames}`);
  if (res.headersSent) {
    // The answer already started: it can't become a 500, so cut it off rather than leave it hanging.
    res.destroy();
    return;
  }
  res.status(500).json({ error: "Internal server error" });
});

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
if (isMain) {
  void startBackend().catch((error) => {
    console.error("[backend] failed to start", error);
    process.exit(1);
  });
}
