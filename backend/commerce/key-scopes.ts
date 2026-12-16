/**
 * What an organisation API key may do on /api/v1 (GAU-296). Deny by default: a route that is not
 * in DATA_API_SCOPES is refused before its handler runs, and api-keys.test.ts fails until the
 * table lists exactly the routes the router registers.
 */
export const KEY_SCOPES = ["data:read", "records:read", "ingest:write"] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];

/** Keys made before scopes existed keep what they could already do, and nothing new. */
export const LEGACY_KEY_SCOPES: readonly KeyScope[] = ["data:read", "records:read"];

/** Longest life a key may be given, in days. */
export const MAX_KEY_DAYS = 365;

/** "METHOD /path" as registered on the data API router, and the scope each needs. */
export const DATA_API_SCOPES: Readonly<Record<string, KeyScope>> = {
  "GET /data/space-weather/latest": "data:read",
  "GET /data/space-weather/history": "data:read",
  "GET /data/sources/status": "data:read",
  "POST /data/trust/records": "records:read",
  "POST /data/trust/ingest": "ingest:write",
  // Reading a result back needs the same scope: keys with no expiry hold records:read and must not reach stored logs.
  "GET /data/trust/ingest/:id": "ingest:write",
};

/**
 * Scopes a new key may be given: only those a route uses. A scope no route uses
 * is refused, so no key made today gains access when its first route ships.
 */
export const GRANTABLE_SCOPES: readonly KeyScope[] = KEY_SCOPES.filter((s) => Object.values(DATA_API_SCOPES).includes(s));

const matchers = Object.entries(DATA_API_SCOPES).map(([route, scope]) => {
  const [method, path] = route.split(" ");
  const pattern = path
    .split("/")
    .map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  // Express matches case-insensitively and allows one trailing slash; so must this.
  return { method, path: new RegExp(`^${pattern}/?$`, "i"), scope };
});

/** The scope a request needs, or undefined when no listed route matches (refuse it). Express answers HEAD with the GET handler. */
export function scopeFor(method: string, path: string): KeyScope | undefined {
  const verb = method === "HEAD" ? "GET" : method;
  return matchers.find((m) => m.method === verb && m.path.test(path))?.scope;
}

export interface KeyOptions {
  scopes: KeyScope[];
  expiresInDays: number;
}

const isScope = (value: unknown): value is KeyScope => (KEY_SCOPES as readonly unknown[]).includes(value);

/** Checks untrusted key options; both fields are required, so no key is made without an expiry or a scope. */
export function parseKeyOptions(value: unknown): KeyOptions | { error: string } {
  const v = (value ?? {}) as Record<string, unknown>;
  if (!Number.isInteger(v.expiresInDays) || (v.expiresInDays as number) < 1 || (v.expiresInDays as number) > MAX_KEY_DAYS) {
    return { error: `expiresInDays is required: a whole number from 1 to ${MAX_KEY_DAYS}` };
  }
  if (!Array.isArray(v.scopes) || v.scopes.length === 0 || !v.scopes.every((s) => (GRANTABLE_SCOPES as readonly unknown[]).includes(s))) {
    return { error: `scopes is required: one or more of ${GRANTABLE_SCOPES.join(", ")}` };
  }
  return { expiresInDays: v.expiresInDays as number, scopes: GRANTABLE_SCOPES.filter((s) => (v.scopes as unknown[]).includes(s)) };
}

/** Scopes as stored (space-separated). NULL means the key predates scopes. Unknown words are dropped. */
export const readScopes = (stored: string | null): KeyScope[] =>
  stored === null ? [...LEGACY_KEY_SCOPES] : stored.split(" ").filter(isScope);
