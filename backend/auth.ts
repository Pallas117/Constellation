import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { auth } from "./better-auth.js";
import { SessionIdle, sessionTokenFromCookie } from "./session-idle.js";

function getWebHeaders(req: Request): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  return headers;
}

/**
 * Each role includes everything below it:
 * - user: the live visualisation and their own account (default for sign-ups)
 * - staff: plus Mesh onboarding — enroll their own devices onto the mesh
 * - operator: plus the operator console, team network status, protection research
 * - admin: plus managing roles and any device
 */
export type AuthRole = "user" | "staff" | "operator" | "admin";

export interface AuthContext {
  userId: string;
  email: string | null;
  role: AuthRole;
  rawRoles: string[];
  token: string;
}

/** `P` types `req.params`; pass the route's params, e.g. `AuthenticatedRequest<{ id: string }>` for "/:id". */
/** `sessionEnded`: this server ended the caller's session (idle sign-out); its 401 is not an attack (CyberTiger). */
export type AuthenticatedRequest<P = Request["params"]> = Request<P> & { auth?: AuthContext; sessionEnded?: boolean };

const ROLE_RANK: Record<AuthRole, number> = {
  user: 1,
  staff: 2,
  operator: 3,
  admin: 4,
};

/** NODE_ENV values that mark an explicit development or test run: the only places the dev bypass is honoured. */
const BYPASS_ENVS = new Set(["development", "test"]);
let bypassWarned = false;

/**
 * Whether callers must sign in. The dev bypass (AUTH_REQUIRED=false) makes every caller an admin, so it fails
 * closed: it is honoured only when NODE_ENV is explicitly "development" or "test". Unset (how the LaunchAgents run
 * the live backend), "production" or anything else keeps sign-in required, whatever AUTH_REQUIRED says
 * (threat model TM-05, FMEA FM-25).
 */
export function authRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.AUTH_REQUIRED ?? "true").trim().toLowerCase() !== "false") return true;
  const honoured = BYPASS_ENVS.has((env.NODE_ENV ?? "").trim().toLowerCase());
  if (env === process.env && !bypassWarned) {
    bypassWarned = true;
    console.warn(honoured
      ? `[auth] AUTH_REQUIRED=false: every caller is an admin (NODE_ENV=${env.NODE_ENV}). Never run this on a shared network.`
      : `[auth] AUTH_REQUIRED=false ignored: the bypass needs NODE_ENV=development or test (it is ${env.NODE_ENV ? `"${env.NODE_ENV}"` : "unset"}). Sign-in stays required.`);
  }
  return !honoured;
}

function normalizeRole(value: unknown): AuthRole | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.toLowerCase();
  if (normalized === "viewer") {
    return "user"; // legacy name from before staff/user existed
  }
  if (normalized === "user" || normalized === "staff" || normalized === "operator" || normalized === "admin") {
    return normalized;
  }
  return null;
}

function extractRoles(user: {
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
}): string[] {
  const roles = new Set<string>();

  const appRole = normalizeRole(user.app_metadata?.role);
  if (appRole) roles.add(appRole);

  const appRoles = user.app_metadata?.roles;
  if (Array.isArray(appRoles)) {
    for (const role of appRoles) {
      const mapped = normalizeRole(role);
      if (mapped) roles.add(mapped);
    }
  }

  const userRole = normalizeRole(user.user_metadata?.role);
  if (userRole) roles.add(userRole);

  if (roles.size === 0) {
    roles.add("user");
  }

  return Array.from(roles);
}

function highestRole(rawRoles: string[]): AuthRole {
  let current: AuthRole = "user";
  for (const role of rawRoles) {
    const mapped = normalizeRole(role);
    if (!mapped) continue;
    if (ROLE_RANK[mapped] > ROLE_RANK[current]) {
      current = mapped;
    }
  }
  return current;
}

function unauthorized(res: Response, message: string): void {
  res.status(401).json({ error: message });
}

function forbidden(res: Response, message: string): void {
  res.status(403).json({ error: message });
}

/**
 * Role comes from the better-auth user record (`role` column, set only by
 * `npm run auth:set-role`). Anything missing or unknown is a user.
 */
export function roleFromUser(user: { role?: unknown } | null | undefined): AuthRole {
  return normalizeRole(user?.role) ?? "user";
}

/** Operator and admin sessions end after 30 minutes without a request (backend/session-idle.ts). */
export const sessionIdle = new SessionIdle();

const DEV_BYPASS: AuthContext = { userId: "development", email: null, role: "admin", rawRoles: ["admin"], token: "dev-bypass" };

/**
 * The caller's identity from the better-auth session, or null. `ended` is true when this server signed that session
 * out (idle), so callers can say so and CyberTiger doesn't count the 401 as an attack.
 */
async function resolveSession(headers: Headers): Promise<{ context: AuthContext | null; ended: boolean }> {
  if (!authRequired()) return { context: { ...DEV_BYPASS, rawRoles: ["admin"] }, ended: false };
  try {
    const sessionResponse = await auth.api.getSession({ headers });
    if (sessionResponse && sessionResponse.session && sessionResponse.user) {
      const role = roleFromUser(sessionResponse.user);
      const token = sessionResponse.session.token;
      if (token) {
        // Ended here before (and the revoke didn't take, or this is a replay of the old cookie): still ended.
        if (sessionIdle.wasEnded(token)) return { context: null, ended: true };
        if (ROLE_RANK[role] >= ROLE_RANK.operator && sessionIdle.touch(token) === "idle") {
          sessionIdle.end(token);
          try {
            await auth.api.revokeSession({ headers, body: { token } });
          } catch {
            // The ended mark above already refuses it; the row expires on its own.
          }
          return { context: null, ended: true };
        }
      }
      return {
        context: {
          userId: sessionResponse.user.id,
          email: sessionResponse.user.email ?? null,
          role,
          rawRoles: [role],
          token: token ?? "better-auth-session",
        },
        ended: false,
      };
    }
  } catch {
    // Ignore internal auth errors; no legacy fallback is configured.
  }
  return { context: null, ended: sessionIdle.wasEnded(sessionTokenFromCookie(headers.get("cookie"))) };
}

async function sessionContext(req: AuthenticatedRequest): Promise<AuthContext | null> {
  const { context, ended } = await resolveSession(getWebHeaders(req));
  if (ended) req.sessionEnded = true;
  return context;
}

export async function authenticateRequest(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const context = await sessionContext(req);
  if (!context) {
    if (req.sessionEnded) {
      // Tells the app to show the sign-in page rather than retry.
      res.setHeader("x-gauss-session", "ended");
      unauthorized(res, `Signed out after ${sessionIdle.idleMinutes} minutes without activity. Please sign in again.`);
      return;
    }
    unauthorized(res, "Missing active better-auth session");
    return;
  }
  req.auth = context;
  next();
}

/**
 * better-auth's paths (under /api/auth) that don't act on an existing session: signing in or up (incl. the SSO
 * return), signing out, and its status pages. Everything else there (get-session, list-sessions, update-user, ...)
 * gets the same idle check as the backend routes.
 */
const IDLE_EXEMPT_AUTH_PATH = /^\/(?:(?:sign-in|sign-up|callback|oauth2\/callback)(?:\/|$)|(?:sign-out|error|ok)\/?$)/;

/**
 * Whether the skip list applies. better-auth routes on the cleaned-up URL path, so `/sign-in/../get-session` or
 * `/sign-in/%2e%2e/update-user` would match the skip list as sent yet be served as get-session/update-user. A path
 * that changes when cleaned up (dot segments, backslashes) or carries any percent-encoding never skips the check.
 */
function isIdleExemptAuthPath(originalUrl: string): boolean {
  const raw = originalUrl.split("?")[0] ?? "";
  if (/[%\\]/.test(raw)) return false;
  let clean: string;
  try {
    clean = new URL(originalUrl, "http://x").pathname;
  } catch {
    return false;
  }
  if (clean !== raw || !clean.startsWith("/api/auth/")) return false;
  return IDLE_EXEMPT_AUTH_PATH.test(clean.slice("/api/auth".length));
}

/**
 * Mounted on /api/auth before better-auth's handler (TM-04): a copied cookie whose operator session has gone idle
 * must not keep working on better-auth's own endpoints (renewing it via get-session, or changing the account).
 * Requests without a session cookie, and sign-in/sign-up/sign-out, pass straight through.
 */
export async function refuseIdleSessionOnAuthRoutes(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (isIdleExemptAuthPath(req.originalUrl) || !sessionTokenFromCookie(req.headers.cookie)) {
    next();
    return;
  }
  const { ended } = await resolveSession(getWebHeaders(req));
  if (!ended) {
    next();
    return;
  }
  req.sessionEnded = true;
  res.setHeader("x-gauss-session", "ended");
  unauthorized(res, `Signed out after ${sessionIdle.idleMinutes} minutes without activity. Please sign in again.`);
}

/**
 * For public, read-only endpoints (the landing visualisation): attaches the
 * session if there is one, but never rejects. Anonymous visitors must not get
 * 401s there — CyberTiger counts each as an auth failure and blocks the IP.
 */
export async function authenticateOptional(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  req.auth = (await sessionContext(req)) ?? undefined;
  next();
}

export function requireRole(minRole: AuthRole) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const role = req.auth?.role;
    if (!role) {
      unauthorized(res, "Missing auth context");
      return;
    }
    if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
      forbidden(res, `Requires ${minRole} role`);
      return;
    }
    next();
  };
}

export async function authenticateSocket(req: IncomingMessage): Promise<AuthContext | null> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  return (await resolveSession(headers)).context;
}

export function roleSatisfies(current: AuthRole, required: AuthRole): boolean {
  return ROLE_RANK[current] >= ROLE_RANK[required];
}
