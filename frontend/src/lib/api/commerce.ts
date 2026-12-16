import { apiBase } from "./base-url";
import { describeHttpFailure } from "./http-error";
// Client for organisation self-service (/api/orgs) and the public pilot form.
// Session cookies are attached by lib/api/backend-credentials.

export const BACKEND_URL = apiBase();

export type Plan = "free" | "pilot" | "enterprise";

export interface PlanLimits {
  api: boolean;
  requestsPerMinute: number;
  requestsPerDay: number;
  maxLookbackMs: number;
  /** Data points the organisation may receive per UTC day (history points, latest points, trust records). */
  pointsPerDay: number;
  /** Logs per UTC day that may be scored against past space weather. */
  replaysPerDay: number;
}

export type KeyScope = "data:read" | "records:read" | "ingest:write";

export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Null only for keys made before expiry existed. */
  expiresAt: string | null;
  scopes: KeyScope[];
}

export interface Org {
  id: string;
  name: string;
  plan: Plan;
  limits: PlanLimits;
  keys: ApiKeyInfo[];
}

export interface Usage {
  from: string;
  to: string;
  total: number;
  rows: Array<{ day: string; keyId: string; endpoint: string; count: number }>;
}

export type PilotInterest = "data-api" | "connectivity" | "both";

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BACKEND_URL}/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? describeHttpFailure("Request failed", res.status));
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

export const commerceApi = {
  myOrgs: () => call<{ orgs: Org[] }>("/orgs/mine").then((r) => r.orgs),
  createKey: (orgId: string, body: { name: string; expiresInDays: number; scopes: KeyScope[] }) =>
    call<{ key: string; info: ApiKeyInfo }>(`/orgs/${encodeURIComponent(orgId)}/keys`, { method: "POST", body: JSON.stringify(body) }),
  revokeKey: (orgId: string, keyId: string) =>
    call<void>(`/orgs/${encodeURIComponent(orgId)}/keys/${encodeURIComponent(keyId)}`, { method: "DELETE" }),
  usage: (orgId: string) => call<Usage>(`/orgs/${encodeURIComponent(orgId)}/usage`),
  requestPilot: (body: { name: string; email: string; company: string; interest: PilotInterest; useCase: string; website: string }) =>
    call<{ ok: true }>("/pilot-requests", { method: "POST", body: JSON.stringify(body) }),
};
