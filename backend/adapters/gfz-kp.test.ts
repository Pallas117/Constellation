import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GFZ_KP_ORIGIN, GFZ_MAX_BYTES, assertGfzKpUrl, fetchGfzKpJson, gfzKpUrl } from "./gfz-fetch.js";
import { GFZ_KP_MAX_AGE_MS, crossCheckKp, fetchGfzKp, getGfzKpStatus, latestGfzKp, parseGfzKp, selectKp, type GfzKpReadout } from "./gfz-kp.js";
import type { KpReading } from "./noaa-swpc.js";

// Response of https://kp.gfz.de/app/json/?start=2026-12-09T09:00:00Z&end=2026-12-10T09:00:00Z&index=Kp,
// recorded 2026-12-10 ~09:25Z (format: https://kp.gfz.de/app/format/json.txt, checked the same day).
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/gfz-kp-20261210.json", import.meta.url), "utf8")) as Record<string, unknown>;
const NOW = Date.parse("2026-12-10T09:25:00Z");
const readout = (intervals = parseGfzKp(FIXTURE)): GfzKpReadout => ({ intervals, fetchedAt: new Date(NOW).toISOString() });
const noaa3h = (value: number, start = "2026-12-10T06:00:00.000Z"): KpReading => ({ value, observedAt: start, kind: "planetary-3h" });

async function withFetch<T>(handler: (url: string, init?: RequestInit) => Response, fn: (urls: string[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await fn(urls);
  } finally {
    globalThis.fetch = real;
  }
}

test("GFZ Kp: parses the documented JSON, interval starts in UTC, nowcast status kept (GAU-301)", () => {
  const intervals = parseGfzKp(FIXTURE);
  assert.equal(intervals.length, 8);
  assert.deepEqual(intervals.at(-1), { start: "2026-12-10T06:00:00.000Z", value: 1.667, status: "pre" });
  assert.deepEqual(intervals[0], { start: "2026-12-09T09:00:00.000Z", value: 1.333, status: "pre" });
  assert.deepEqual((FIXTURE.meta as Record<string, string>).license, "CC BY 4.0", "licence as GFZ labels it");
});

test("GFZ Kp: out-of-range, misaligned or malformed values are skipped, never clamped (GAU-301)", () => {
  assert.deepEqual(parseGfzKp({ Kp: [1, 2], datetime: ["2026-12-10T00:00:00Z"] }), [], "arrays must line up");
  assert.deepEqual(parseGfzKp({ Kp: [1], datetime: ["2026-12-10T00:00:00Z"], status: ["pre", "def"] }), []);
  assert.deepEqual(
    parseGfzKp({ Kp: [-1, 9.5, "3", 4, 5], datetime: ["2026-12-10T00:00:00Z", "2026-12-10T03:00:00Z", "2026-12-10T06:00:00Z", "yesterday", "2026-12-10T09:00:00Z"], status: ["pre", "pre", "pre", "pre", "xyz"] }),
    [{ start: "2026-12-10T09:00:00.000Z", value: 5, status: null }],
  );
  assert.deepEqual(parseGfzKp([1, 2]), []);
  assert.deepEqual(parseGfzKp(null), []);
});

test("GFZ Kp: fallback only when NOAA Kp is not current, labelled with source, status and attribution (GAU-301)", () => {
  const noaa: KpReading = { value: 2.33, observedAt: "2026-12-10T09:20:00.000Z", kind: "estimated-1m" };
  assert.equal(selectKp(noaa, readout(), NOW), noaa, "a current NOAA Kp is never replaced");
  const fallback = selectKp(null, readout(), NOW);
  assert.equal(fallback?.value, 1.667);
  assert.equal(fallback?.source, "gfz-potsdam");
  assert.equal(fallback?.gfzStatus, "pre");
  assert.equal(fallback?.kind, "planetary-3h");
  assert.match(fallback?.attribution ?? "", /GFZ.*CC BY 4\.0/);
  // GFZ older than its bound is unknown too, not a quiet default.
  assert.equal(selectKp(null, readout(), Date.parse("2026-12-10T06:00:00Z") + GFZ_KP_MAX_AGE_MS + 1), null);
  assert.equal(selectKp(null, null, NOW), null);
  assert.equal(latestGfzKp(readout([])), null);
});

test("GFZ Kp cross-check: more than 1 Kp unit apart on the same interval flags, within 1 passes (GAU-301)", () => {
  const close = crossCheckKp(noaa3h(2.33), readout(), NOW);
  assert.equal(close.status, "pass");
  assert.equal(close.id, "kp-gfz-crosscheck");
  const exactlyOne = crossCheckKp(noaa3h(2.67), readout(), NOW);
  assert.equal(exactlyOne.status, "pass", "1.0 apart (2.67 vs 1.667) is not a disagreement");
  const far = crossCheckKp(noaa3h(3.33), readout(), NOW);
  assert.equal(far.status, "flag");
  assert.match(far.reason, /NOAA Kp 3\.33 vs GFZ Kp 1\.67 \(pre\).*differ by 1\.66/);
});

test("GFZ Kp cross-check: nothing like-for-like to compare is unknown, never pass (GAU-301)", () => {
  assert.equal(crossCheckKp(null, readout(), NOW).status, "unknown");
  assert.equal(crossCheckKp({ value: 2, observedAt: "2026-12-10T09:24:00.000Z", kind: "estimated-1m" }, readout(), NOW).status, "unknown", "running estimate is not compared");
  assert.equal(crossCheckKp(noaa3h(2, "2026-12-10T09:00:00.000Z"), readout(), NOW).status, "unknown", "GFZ has not published that interval yet");
  assert.equal(crossCheckKp(noaa3h(2), null, NOW).status, "unknown");
  assert.equal(crossCheckKp(noaa3h(2, "2026-12-09T12:00:00.000Z"), readout(), NOW).status, "unknown", "NOAA value older than 6 h");
});

test("GFZ fetch: pinned to kp.gfz.de's Kp API; other hosts, paths and parameters are refused before any request (GAU-301)", async () => {
  const url = gfzKpUrl(NOW - 86_400_000, NOW);
  assert.equal(url, `${GFZ_KP_ORIGIN}/app/json/?start=2026-12-09T09%3A25%3A00Z&end=2026-12-10T09%3A25%3A00Z&index=Kp`);
  assert.equal(assertGfzKpUrl(url).origin, GFZ_KP_ORIGIN);
  for (const bad of [
    url.replace("https://kp.gfz.de", "http://kp.gfz.de"),
    url.replace("kp.gfz.de", "kp.gfz-potsdam.de"),
    url.replace("kp.gfz.de", "evil.example"),
    url.replace("https://", "https://user:pw@"),
    url.replace("/app/json/", "/app/files/"),
    url.replace("index=Kp", "index=Hp30"),
    `${url}&callback=x`,
    `${GFZ_KP_ORIGIN}/app/json/?start=x&end=y&index=Kp`,
  ]) {
    assert.throws(() => assertGfzKpUrl(bad), /Refused a feed outside/, bad);
  }
  const urls = await withFetch(() => new Response("{}"), async (urls) => {
    await assert.rejects(fetchGfzKpJson("https://evil.example/app/json/?start=2026-12-09T00:00:00Z&end=2026-12-10T00:00:00Z&index=Kp"), /Refused/);
    return urls;
  });
  assert.equal(urls.length, 0, "no request made");
});

test("GFZ fetch: redirects are refused, and an oversized body is an error (GAU-301)", async () => {
  let redirectMode: RequestInit["redirect"];
  await withFetch((_u, init) => {
    redirectMode = init?.redirect;
    return new Response(JSON.stringify(FIXTURE));
  }, () => fetchGfzKpJson(gfzKpUrl(NOW - 86_400_000, NOW)));
  assert.equal(redirectMode, "error", "fetch follows no redirect");
  const big = "x".repeat(GFZ_MAX_BYTES + 1);
  await withFetch(() => new Response(big), async () => {
    await assert.rejects(fetchGfzKpJson(gfzKpUrl(NOW - 86_400_000, NOW)), /too large/);
  });
});

test("GFZ Kp: a fetch reports status with nowcast and licence; a failure keeps the last real time (GAU-301)", async () => {
  const r = await withFetch(() => new Response(JSON.stringify(FIXTURE)), () => fetchGfzKp(NOW));
  assert.equal(r?.intervals.length, 8);
  let status = getGfzKpStatus();
  assert.equal(status.source, "gfz-kp");
  assert.equal(status.healthy, true);
  assert.equal(status.lastSeen, "2026-12-10T06:00:00.000Z");
  assert.match(status.message ?? "", /nowcast.*CC BY 4\.0/);
  assert.equal(await withFetch(() => new Response("x", { status: 503 }), () => fetchGfzKp(NOW)), null);
  status = getGfzKpStatus();
  assert.equal(status.healthy, false);
  assert.equal(status.lastSeen, "2026-12-10T06:00:00.000Z");
  assert.ok(!status.message?.includes("https://"), "no URL in the error");
});
