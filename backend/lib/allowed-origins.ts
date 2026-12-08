/**
 * Browser origins allowed to call the API with credentials (CORS, the WebSocket origin check and
 * better-auth's trustedOrigins). Only an exact entry matches: no "any loopback port" fallback,
 * because any page on another localhost port (a dev server, a tool UI, a hostile dev dependency)
 * could then read signed-in operator and admin responses (VC-007).
 *
 * When ALLOWED_ORIGINS is unset, the dev origins this repo actually serves are listed explicitly:
 * the frontend on :8080 (vite dev and preview), vite's default :5173, and the backend's own :3001.
 * A deployment (the LaunchAgent plist, the gates' alternate ports) sets ALLOWED_ORIGINS itself.
 */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3001",
  "http://127.0.0.1:3001",
];

/** Parse a comma-separated ALLOWED_ORIGINS value; unset means the explicit dev list above. */
export function parseAllowedOrigins(raw: string | undefined = process.env.ALLOWED_ORIGINS): string[] {
  if (raw === undefined) return [...DEFAULT_ALLOWED_ORIGINS];
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * True when a request may proceed with this Origin: no Origin header (not a cross-site browser
 * request: curl, Argo, same-origin GETs), or an exact match in the allowlist. NODE_ENV plays no part.
 */
export function originAllowed(origin: string | null | undefined, allowed: ReadonlySet<string>): boolean {
  if (!origin) return true;
  return allowed.has(origin);
}
