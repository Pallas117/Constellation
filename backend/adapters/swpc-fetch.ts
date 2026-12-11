/**
 * The one way the sense-check feeds reach NOAA SWPC: public HTTPS JSON products on
 * services.swpc.noaa.gov only. Anything else is refused before a request is made, so a
 * mistyped or injected URL can't send the backend to another host. GAU-136.
 */
export const SWPC_ORIGIN = "https://services.swpc.noaa.gov";

export async function fetchSwpcJson(url: string, timeoutMs = 8000): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.origin !== SWPC_ORIGIN || parsed.username || parsed.password || parsed.search) {
    throw new Error(`Refused a feed outside ${SWPC_ORIGIN}`);
  }
  const response = await fetch(parsed, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`SWPC ${parsed.pathname} returned HTTP ${response.status}`);
  }
  return response.json();
}

/**
 * Like fetchSwpcJson but returns the response (status, headers) so a caller can read a byte range
 * or check the size first. Same host rule; `signal` lets several requests share one time budget.
 */
export async function fetchSwpcResponse(url: string, init: { signal: AbortSignal; headers?: Record<string, string> }): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.origin !== SWPC_ORIGIN || parsed.username || parsed.password || parsed.search) {
    throw new Error(`Refused a feed outside ${SWPC_ORIGIN}`);
  }
  const response = await fetch(parsed, { signal: init.signal, headers: init.headers });
  if (!response.ok) {
    throw new Error(`SWPC ${parsed.pathname} returned HTTP ${response.status}`);
  }
  return response;
}

/**
 * Conditional GET for the products polled every 20 s (GAU-293). SWPC sends ETag and Last-Modified on its JSON
 * products (checked 10 Dec 2026 on rtsw_wind_1m, xrays-6-hour, noaa-planetary-k-index, planetary_k_index_1m), and
 * most files change about once a minute, so a faster poll is mostly 304s: no body, no parse, about the same NOAA
 * load and bandwidth as the old 60 s poll. A 304 reuses the parsed body of the last 200. Callers must not mutate it.
 */
interface Validated {
  etag: string | null;
  lastModified: string | null;
  body: unknown;
}
/** Keyed by URL; only SWPC URLs named in code reach it. The cap keeps it bounded whatever calls it. */
const validated = new Map<string, Validated>();
export const SWPC_VALIDATED_MAX = 32;

/** For tests: forget the stored validators and bodies. */
export function clearSwpcValidators(): void {
  validated.clear();
}

/**
 * GET an SWPC JSON product with If-None-Match / If-Modified-Since when an earlier answer carried them.
 * `label` names the product in errors (never the URL: messages are shown in the UI and logged).
 */
export async function fetchSwpcJsonConditional(url: string, label: string, timeoutMs = 8000): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.origin !== SWPC_ORIGIN || parsed.username || parsed.password || parsed.search) {
    throw new Error(`Refused a feed outside ${SWPC_ORIGIN}`);
  }
  const key = parsed.toString();
  const prior = validated.get(key);
  const headers: Record<string, string> = {};
  if (prior?.etag) headers["if-none-match"] = prior.etag;
  if (prior?.lastModified) headers["if-modified-since"] = prior.lastModified;
  const response = await fetch(parsed, { signal: AbortSignal.timeout(timeoutMs), headers });
  if (response.status === 304 && prior) return prior.body;
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  const etag = response.headers.get("etag");
  const lastModified = response.headers.get("last-modified");
  validated.delete(key);
  if (etag || lastModified) {
    validated.set(key, { etag, lastModified, body });
    if (validated.size > SWPC_VALIDATED_MAX) validated.delete(validated.keys().next().value as string);
  }
  return body;
}
