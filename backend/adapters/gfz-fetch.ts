/**
 * The one way Gauss reaches GFZ Potsdam (GAU-301): the public Kp JSON API on kp.gfz.de only.
 * The URL is built here from two times, never taken from a caller, and anything else is refused
 * before a request is made. HTTPS only; a redirect is an error (kp.gfz-potsdam.de answers 301 to
 * kp.gfz.de, so the old host is not used at all), the time budget matches swpc-fetch (8 s), and the
 * body is capped. Public data, no credential: GFZ publishes Kp under CC BY 4.0 (https://kp.gfz.de/en/,
 * checked 2026-12-10); format: https://kp.gfz.de/app/format/json.txt.
 */
export const GFZ_KP_ORIGIN = "https://kp.gfz.de";
export const GFZ_KP_PATH = "/app/json/";
/** A day of 3-hourly Kp is under 1 KB; anything near this is not the product. */
export const GFZ_MAX_BYTES = 64 * 1024;
/** Attribution GFZ asks for with the data (CC BY 4.0). */
export const GFZ_KP_ATTRIBUTION =
  "Kp: GFZ German Research Centre for Geosciences, CC BY 4.0 (Matzka et al. 2021, doi:10.1029/2020SW002641; data doi:10.5880/Kp.0001)";

const ALLOWED_PARAMS = new Set(["start", "end", "index", "status"]);
const GFZ_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const gfzTime = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";

/** The Kp request for [startMs, endMs] (UTC). */
export function gfzKpUrl(startMs: number, endMs: number): string {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) throw new Error("GFZ Kp: bad time range");
  const url = new URL(GFZ_KP_PATH, GFZ_KP_ORIGIN);
  url.searchParams.set("start", gfzTime(startMs));
  url.searchParams.set("end", gfzTime(endMs));
  url.searchParams.set("index", "Kp");
  return url.toString();
}

/** Refuse any URL that is not the GFZ Kp API with only its own parameters. */
export function assertGfzKpUrl(url: string): URL {
  const parsed = new URL(url);
  const paramsOk =
    [...parsed.searchParams.keys()].every((k) => ALLOWED_PARAMS.has(k)) &&
    parsed.searchParams.get("index") === "Kp" &&
    GFZ_TIME.test(parsed.searchParams.get("start") ?? "") &&
    GFZ_TIME.test(parsed.searchParams.get("end") ?? "");
  if (parsed.origin !== GFZ_KP_ORIGIN || parsed.pathname !== GFZ_KP_PATH || parsed.username || parsed.password || parsed.hash || !paramsOk) {
    throw new Error(`Refused a feed outside ${GFZ_KP_ORIGIN}${GFZ_KP_PATH}`);
  }
  return parsed;
}

/** GET the Kp JSON; errors name the product, never the URL (status messages are shown and logged). */
export async function fetchGfzKpJson(url: string, timeoutMs = 8000): Promise<unknown> {
  const parsed = assertGfzKpUrl(url);
  const response = await fetch(parsed, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (response.url && new URL(response.url).origin !== GFZ_KP_ORIGIN) throw new Error("GFZ Kp answered from another host");
  if (!response.ok) throw new Error(`GFZ Kp returned HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > GFZ_MAX_BYTES) throw new Error("GFZ Kp response too large");
  const text = await readCapped(response, GFZ_MAX_BYTES);
  return JSON.parse(text);
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("GFZ Kp response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
