/**
 * Operator passkeys (GAU-235, part 1 of the #211 split): WebAuthn through
 * better-auth's passkey plugin with user verification required, so every
 * sign-in takes the device's own check (Touch ID, Face ID, a fingerprint, or
 * the device PIN or passcode it falls back to). The biometric never leaves the
 * device: the server stores a credential ID and a public key, and each sign-in
 * signs a fresh server challenge. Not post-quantum: passkeys use ECDSA P-256
 * or Ed25519. Docs: docs/OPERATOR_PASSKEYS.md.
 */

/** better-auth paths (relative to /api/auth) the hooks in better-auth.ts act on. */
export const PASSKEY_SIGN_IN_PATH = "/passkey/verify-authentication";
export const PASSKEY_SIGN_IN_OPTIONS_PATH = "/passkey/generate-authenticate-options";

/**
 * The plugin's routes that add, change or remove a passkey on the signed-in
 * account. Once the account has a passkey, each needs a fresh passkey touch on
 * the session making the call (review of #211, BLOCKING 1): otherwise a stolen
 * or unattended session could enrol the attacker's own device, or delete the
 * owner's passkeys.
 */
export const PASSKEY_MANAGE_PATHS: ReadonlySet<string> = new Set([
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
]);

/** How recent the session's passkey touch must be to change the account's passkeys. */
export const STEP_UP_MAX_AGE_MS = 5 * 60_000;

/** The error code a passkey change without a fresh touch is refused with (HTTP 428, not 401/403: CyberTiger counts those). */
export const PASSKEY_STEP_UP_CODE = "PASSKEY_STEP_UP_REQUIRED";
export const PASSKEY_STEP_UP_MESSAGE = "Confirm with one of your passkeys first: changing passkeys needs a passkey touch in the last 5 minutes.";

export const USER_VERIFICATION_REQUIRED =
  "This passkey did not verify you (Touch ID, Face ID, fingerprint or device PIN). Use one that does.";

export interface PasskeyConfig {
  /** WebAuthn relying party ID: the site's host name, e.g. "localhost". */
  rpID: string;
  /** Page origins allowed to run passkey ceremonies. Empty means passkeys are off. */
  origins: string[];
  /** Configured origins that cannot use this RP ID (insecure, or another host). */
  rejected: string[];
}

/**
 * WebAuthn runs only in a secure context (https, or http on localhost), and
 * the RP ID must be the page's host or a parent domain of it. Anything else
 * would fail in the browser; dropping it here keeps the server from accepting
 * a ceremony for an origin it never meant to serve.
 */
export function passkeyOriginAllowed(origin: string, rpID: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false; // no path, query, trailing slash or credentials
  const host = url.hostname;
  const secure = url.protocol === "https:" || (url.protocol === "http:" && host === "localhost");
  return secure && (host === rpID || host.endsWith(`.${rpID}`));
}

/**
 * PASSKEY_RP_ID (default "localhost") and PASSKEY_ORIGINS (default: the CORS
 * origins), filtered to the origins that can use that RP ID. One RP ID per
 * deployment: a passkey made at localhost does not work at another host name.
 */
export function passkeyConfigFrom(env: Record<string, string | undefined>, trustedOrigins: readonly string[]): PasskeyConfig {
  const rpID = (env.PASSKEY_RP_ID ?? "").trim().toLowerCase() || "localhost";
  const candidates = env.PASSKEY_ORIGINS?.trim() ? env.PASSKEY_ORIGINS.split(",") : trustedOrigins;
  const origins: string[] = [];
  const rejected: string[] = [];
  for (const raw of candidates) {
    const origin = raw.trim();
    if (!origin) continue;
    (passkeyOriginAllowed(origin, rpID) ? origins : rejected).push(origin);
  }
  return { rpID, origins: [...new Set(origins)], rejected };
}

/**
 * Startup warnings for the passkey set-up (threat model TM-03). A wrong or default RP ID fails closed (passkeys just
 * don't work at the other host names), so the backend says so loudly instead of refusing to start, which would take
 * live down.
 */
export function passkeyWarnings(config: PasskeyConfig): string[] {
  const notes: string[] = [];
  if (config.origins.length === 0) {
    notes.push(
      `[backend] passkeys can't be used anywhere: no secure origin matches RP ID ${config.rpID}. Set PASSKEY_RP_ID and PASSKEY_ORIGINS to the host people use.`,
    );
  }
  if (config.rejected.length > 0) {
    notes.push(`[backend] passkeys won't work at ${config.rejected.join(", ")} (RP ID ${config.rpID}; WebAuthn needs https or localhost on that host name).`);
  }
  return notes;
}

/** The credential ID a passkey sign-in verified: the plugin looks the passkey up by `response.id`. */
export function passkeyCredentialFrom(body: unknown): string | null {
  const response = (body as { response?: unknown } | null | undefined)?.response;
  const id = (response as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id.length > 0 && id.length <= 1024 ? id : null;
}

/** Epoch milliseconds from a stored date (Date, ISO string or number), or null. */
export function toMillis(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** True when the session was opened by a passkey touch within the step-up window. */
export function stepUpFresh(passkeyAt: number | null | undefined, now = Date.now(), maxAgeMs = STEP_UP_MAX_AGE_MS): boolean {
  if (typeof passkeyAt !== "number") return false;
  const age = now - passkeyAt;
  return age >= -30_000 && age <= maxAgeMs; // 30 s of clock skew between rows and this process
}

/**
 * May this session add, rename or remove a passkey? The account's first passkey may be added from any signed-in
 * session (the plugin also wants it less than a day old). After that, only a session opened by a passkey touch in the
 * last 5 minutes may change them.
 */
export function passkeyChangeAllowed(passkeyCount: number, sessionPasskeyAt: unknown, now = Date.now()): boolean {
  if (passkeyCount <= 0) return true;
  return stepUpFresh(toMillis(sessionPasskeyAt), now);
}

/** The stored session row the step-up guard reads (passkeyAt is never returned by get-session). */
export interface StepUpSessionRow {
  userId: string;
  expiresAt: unknown;
  passkeyAt?: unknown;
}

/**
 * The step-up guard's decision for a passkey change.
 * - "no-session": better-auth itself found no session for the request; the plugin's own session check answers 401.
 * - "allowed": the account has no passkey yet, or this session's passkey touch is fresh.
 * - "refused": anything else, including a session better-auth accepted whose row can't be read back, has expired or
 *   belongs to another user. Fails closed (review of #388, I-2): if the two lookups ever disagree (a session store
 *   change, hashed tokens on an upgrade), the change is refused rather than let through without a step-up.
 */
export async function passkeyStepUpVerdict(
  session: { id: string; userId: string } | null | undefined,
  loadRow: (sessionId: string) => Promise<StepUpSessionRow | null | undefined>,
  countPasskeys: (userId: string) => Promise<number>,
  now = Date.now(),
): Promise<"no-session" | "allowed" | "refused"> {
  if (!session?.id || !session.userId) return "no-session";
  const row = await loadRow(session.id);
  if (!row || row.userId !== session.userId) return "refused";
  const expires = toMillis(row.expiresAt);
  if (expires === null || expires <= now) return "refused";
  const passkeys = await countPasskeys(row.userId);
  return passkeyChangeAllowed(passkeys, row.passkeyAt, now) ? "allowed" : "refused";
}

/**
 * The /api/auth path better-auth will act on, for the passkey limiter in server.ts. Express mounts match the raw
 * path, but better-auth routes on the cleaned-up URL, so `/api/auth/sign-in/../passkey/verify-authentication` would
 * slip past an `app.use("/api/auth/passkey")` limiter and still be served as verify-authentication (review of #211,
 * item 6; the same split #377 fixed for the idle check).
 *
 * Returns the cleaned path, and `canonical: false` when the path as sent differs from it or carries
 * percent-encoding, a backslash or an empty segment. Real clients never send such a path.
 */
export function authRequestPath(originalUrl: string): { path: string; canonical: boolean } {
  const raw = originalUrl.split("?")[0] ?? "";
  let clean: string;
  try {
    clean = new URL(originalUrl, "http://x").pathname;
  } catch {
    return { path: raw, canonical: false };
  }
  return { path: clean, canonical: clean === raw && !/[%\\]|\/\//.test(raw) };
}

/**
 * Whether a request to /api/auth may be about passkeys: its cleaned path mentions "passkey" in any case, or, for a
 * non-canonical path, its decoded form does (so `/api/auth/pass%6bey/...` counts too). Broad on purpose: a
 * false positive only means a limit, never a bypass.
 */
export function isPasskeyAuthRequest(originalUrl: string): { passkey: boolean; canonical: boolean; path: string } {
  const { path, canonical } = authRequestPath(originalUrl);
  const lower = path.toLowerCase();
  if (canonical) return { passkey: lower.includes("passkey"), canonical, path };
  let decoded = lower;
  try {
    decoded = decodeURIComponent(lower).toLowerCase();
  } catch {
    // A malformed escape: judge on the text as sent.
  }
  return { passkey: decoded.includes("passkey"), canonical, path };
}
