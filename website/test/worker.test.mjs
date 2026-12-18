// Edge Worker checks (feeds, rendering, routes) with recorded upstream responses; no network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../worker/index.js";
import { FEEDS, WEATHER_EDGE_TTL_S, feedState, launchesSource, liveWeather, ll2Auth, normaliseDst, normaliseEvents, normaliseLaunches, normaliseNews, normaliseProgrammes, normaliseRocketLaunch, normaliseUkri, normaliseUksa, normaliseWeather, parseCsv, pickKp, programmesUrl, readFeed, refreshFeeds, resetLiveWeather } from "../worker/feeds.js";
import { countdown, esc, renderConstellationDoor, renderEventIcs, renderEvents, renderGaussDoor, renderGaussNow, renderIcs, renderLaunches, renderLiveView, renderWeather, whenText } from "../worker/render.js";
import { SECURITY_HEADERS } from "../worker/headers.js";
import { FILM_HINTS, filmWanted, stillOnly } from "../worker/film.js";
import { RECORDED_AT, fixture, makeFetch } from "./fixtures/fetch.mjs";
import { memoryKV } from "./fixtures/kv.mjs";
import { makeAccess } from "./fixtures/access.mjs";
import { accessIdentity, isAdmin, isStaff } from "../worker/auth.js";
import { getAccount, getApplication, listApplications, putAccount, saveApplication, senderOf } from "../worker/data.js";
import { applyEvent, createPortal, formEncode, signPayload, verifySignature } from "../worker/stripe.js";
import { TIERS, billingStatus, isAcademicEmail } from "../worker/tiers.js";
import { APP_CSP } from "../worker/headers.js";
import { consoleLink, eduCard } from "../worker/app.js";
import { formatIn, isUnsocial, offsetLabel, pickedZone, renderPlanner, tzOffset, wallClock, zonedToUtc, zonePicker } from "../worker/timezones.js";
import { listCalls, rsvp, saveCall } from "../worker/calls.js";
import { PROGRAMMES_URL, newsJson, programmesCsv, ukriXml, uksaAtom } from "./fixtures/opportunities.mjs";
import { collect, interestsFor, rank, tagsOf } from "../worker/opportunities.js";
import { FEEDBACK_DAYS, NEED_MAX, feedbackSummary, listFeedback } from "../worker/feedback.js";

const pub = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const MIN = 60_000;

// Just enough of Cloudflare's asset binding for the live pages.
const ASSETS = {
  async fetch(input) {
    const { pathname } = new URL(input.url ?? input);
    const file = join(pub, pathname.endsWith("/") ? `${pathname}index.html` : pathname);
    if (!existsSync(file) || !statSync(file).isFile()) return new Response("not found", { status: 404 });
    return new Response(await readFile(file), { headers: { "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream" } });
  },
};
function context() {
  const pending = [];
  return { ctx: { waitUntil: (p) => pending.push(p), passThroughOnException() {} }, settle: () => Promise.all(pending) };
}

// ---- Normalising the upstream data ----
test("launches: Launch Library 2 records become small, display-ready items", () => {
  const items = normaliseLaunches(fixture("launches"));
  assert.equal(items.length, 10);
  assert.deepEqual(items[0], {
    id: "3b430f81-0ff1-4d85-8a1a-cef0de326198", name: "Falcon 9 Block 5 | Bandwagon 5 (Dedicated Mid-Inclination Rideshare)",
    vehicle: "Falcon 9 Block 5", mission: "Bandwagon 5 (Dedicated Mid-Inclination Rideshare)", orbit: "LEO", provider: "SpaceX",
    location: "Cape Canaveral SFS, FL, USA", net: "2026-10-19T10:30:00.000Z", precision: "MIN", windowEnd: "2026-10-19T11:30:00.000Z",
    status: "Go", statusName: "Go for Launch",
  });
  assert.equal(items.at(-1).precision, "M");
  assert.throws(() => normaliseLaunches({ detail: "Request was throttled." }), /no results/);
  assert.throws(() => normaliseLaunches({ results: [{ name: "no id or date" }] }), /no usable/);
});

test("space weather: NOAA scales, Kp and solar wind; NOAA times are UTC whatever the machine's time zone", () => {
  const w = normaliseWeather({ scales: fixture("scales"), kp: fixture("kp"), wind: fixture("wind"), mag: fixture("mag") }, RECORDED_AT);
  assert.deepEqual(w.G, { level: 0, text: "none" });
  assert.equal(w.at, "2026-10-17T12:52:00.000Z");
  assert.deepEqual(w.kp, { value: 0.67, at: "2026-10-17T09:00:00.000Z", kind: "planetary-3h", asOf: null }, "no running estimate: no asOf");
  assert.deepEqual(w.wind, { speed: 431, bz: 2, bt: 6, at: "2026-10-17T12:45:00.000Z", bzAt: "2026-10-17T12:45:00.000Z" });
  // Older array-of-arrays Kp format, and missing extras.
  const old = normaliseWeather({ scales: fixture("scales"), kp: [["time_tag", "Kp"], ["2026-10-17 09:00:00.000", "3.33"]], wind: null, mag: null });
  assert.equal(old.kp.value, 3.33);
  assert.equal(old.wind, null);
  assert.throws(() => normaliseWeather({ scales: {} }), /no current entry/);
});

test("space weather: Kyoto Dst keeps the latest measured hour and labels stale or future data", () => {
  const now = RECORDED_AT;
  assert.deepEqual(normaliseDst(fixture("kyoto"), now), { value: -8, at: "2026-10-17T12:00:00.000Z", method: "measured", ageMin: 60, state: "live" });
  assert.equal(normaliseDst([{ time_tag: "2026-10-17T10:00:00", dst: -4 }], now).state, "stale");
  assert.equal(normaliseDst([{ time_tag: "2026-10-17T14:00:00", dst: -4 }], now), null);
  assert.equal(normaliseDst([{ time_tag: "bad", dst: "not a number" }], now), null);
});

test("space weather Kp (GAU-293): the hub's max() rule, with asOf = the updating running estimate's minute", () => {
  const w = normaliseWeather({ scales: fixture("scales"), kp: fixture("kp"), kp1m: fixture("kp1m"), wind: null, mag: null }, RECORDED_AT);
  // 09-12 UT completed at 0.67; the 12:52 running estimate (0.33) is lower, so 0.67 stands, current as of 12:52.
  assert.deepEqual(w.kp, { value: 0.67, at: "2026-10-17T09:00:00.000Z", kind: "planetary-3h", asOf: "2026-10-17T12:52:00.000Z" });
  const done = { value: 3.33, at: "2026-10-17T09:00:00.000Z" };
  const est = (value, at = "2026-10-17T12:52:00.000Z") => ({ value, at });
  assert.deepEqual(pickKp(done, est(5.67), RECORDED_AT), { value: 5.67, at: "2026-10-17T12:52:00.000Z", kind: "estimated-1m", asOf: "2026-10-17T12:52:00.000Z" }, "a rise shows before the interval completes");
  assert.equal(pickKp(done, est(5.67, "2026-10-17T12:30:00.000Z"), RECORDED_AT).kind, "planetary-3h", "an estimate 30 min old has stopped updating");
  assert.equal(pickKp(done, est(5.67, "2026-10-17T12:30:00.000Z"), RECORDED_AT).asOf, null);
  assert.equal(pickKp({ value: 6, at: "2026-10-17T03:00:00.000Z" }, est(1), RECORDED_AT).value, 1, "a completed value 10 h old no longer applies");
  assert.match(renderWeather({ data: w, fetchedAt: new Date(RECORDED_AT).toISOString() }, RECORDED_AT), /3-hour interval from 09:00 UTC\. Still current at 12:52 UTC\./);
  const rising = { data: { ...w, kp: pickKp(done, est(5.67), RECORDED_AT) }, fetchedAt: new Date(RECORDED_AT).toISOString() };
  assert.match(renderWeather(rising, RECORDED_AT), /Running estimate for the current 3-hour interval, 12:52 UTC\./);
});

// ---- Space weather on request, through the edge cache (GAU-293) ----
// A Workers Cache API stand-in: entries keyed by URL, expiring by their max-age, like caches.default.
function edgeCache(clock) {
  const store = new Map();
  return {
    store,
    async match(req) {
      const e = store.get(String(req.url ?? req));
      return e && clock() < e.until ? new Response(e.body, { headers: e.headers }) : undefined;
    },
    async put(req, res) {
      const age = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 0);
      store.set(String(req.url ?? req), { body: await res.text(), headers: res.headers, until: clock() + age * 1000 });
    },
  };
}
const SITE = "https://lightbound.space";

test("live weather: NOAA at most once per edge TTL, from the isolate memo or the edge cache; nothing written to KV", async () => {
  resetLiveWeather();
  let now = RECORDED_AT;
  const cache = edgeCache(() => now);
  let puts = 0;
  const kv = memoryKV();
  const env = { LIVE: { get: (...a) => kv.get(...a), put: (...a) => (puts++, kv.put(...a)) } };
  const f = makeFetch();
  const opts = () => ({ origin: SITE, fetchImpl: f, now, cache });
  const first = await liveWeather(env, opts());
  assert.equal(first.via, "live");
  assert.equal(first.fetchedAt, new Date(RECORDED_AT).toISOString(), "fetchedAt is the NOAA fetch, not a cron run");
  assert.equal(first.data.kp.asOf, "2026-10-17T12:52:00.000Z");
  assert.equal(f.calls.length, 6, "scales, Kp, running Kp, wind, mag, Kyoto Dst");
  now += 10_000;
  await liveWeather(env, opts());
  assert.equal(f.calls.length, 6, "same isolate within the TTL: memo");
  resetLiveWeather(); // another isolate in the same location
  assert.equal((await liveWeather(env, opts())).fetchedAt, first.fetchedAt, "edge-cache hit");
  assert.equal(f.calls.length, 6);
  now = RECORDED_AT + WEATHER_EDGE_TTL_S * 1000 + 1;
  const next = await liveWeather(env, opts());
  assert.equal(f.calls.length, 12, "refetched once the TTL has passed");
  assert.equal(next.fetchedAt, new Date(now).toISOString());
  assert.ok(WEATHER_EDGE_TTL_S <= 45, "with the browser's 30 s, worst case stays within ~90 s of NOAA");
  assert.equal(puts, 0, "the free plan's KV write budget is untouched");
  // Concurrent visitors share one fetch.
  resetLiveWeather();
  now += WEATHER_EDGE_TTL_S * 1000 + 1;
  await Promise.all([liveWeather(env, opts()), liveWeather(env, opts()), liveWeather(env, opts())]);
  assert.equal(f.calls.length, 18);
});

test("live weather: NOAA failing serves the cron's KV record, labelled via kv with its own fetchedAt and the error", async () => {
  resetLiveWeather();
  const env = { LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch(), now: RECORDED_AT });
  const now = RECORDED_AT + 90_000;
  const cache = edgeCache(() => now);
  const rec = await liveWeather(env, { origin: SITE, fetchImpl: makeFetch({ scales: 503 }), now, cache });
  assert.equal(rec.via, "kv");
  assert.equal(rec.fetchedAt, new Date(RECORDED_AT).toISOString(), "the KV copy's own time, never now");
  assert.equal(rec.error, "services.swpc.noaa.gov HTTP 503");
  assert.equal(rec.data.G.level, 0);
  assert.equal(cache.store.size, 0, "a failure is never put in the edge cache");
  const down = makeFetch({ scales: 503 });
  await liveWeather(env, { origin: SITE, fetchImpl: down, now: now + 5_000, cache });
  assert.equal(down.calls.length, 0, "the failure is remembered for the TTL: one timeout per isolate per period");
  // No edge cache (node tests, local dev): KV only, no upstream call.
  resetLiveWeather();
  const none = makeFetch();
  assert.equal((await liveWeather(env, { origin: SITE, fetchImpl: none, now, cache: undefined })).fetchedAt, new Date(RECORDED_AT).toISOString());
  assert.equal(none.calls.length, 0);
  resetLiveWeather();
});

// ---- The cron refresh ----
// The core public feeds; the funding and members' feeds have their own tests below and in funding.test.mjs.
const core = (r) => ({ launches: r.launches, weather: r.weather, events: r.events });

test("refresh: fills KV, then leaves fresh feeds alone (LL2 allows 15 calls an hour)", async () => {
  const env = { LIVE: memoryKV(), DATA: memoryKV(), RELEASE: "full" };
  const f = makeFetch();
  const first = await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT });
  assert.deepEqual(core(first), { launches: "updated", weather: "updated", events: "updated" });
  assert.deepEqual([first.news, first.ukri, first.uksa, first.programmes], ["updated", "updated", "updated", "not configured"]);
  assert.equal(f.calls.length, 13, "scheduled refresh includes both NOAA histories");
  assert.equal((await readFeed(env, "launches")).data.length, 10);
  assert.deepEqual(core(await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT + 1 * MIN })), { launches: "fresh", weather: "fresh", events: "fresh" });
  assert.equal(f.calls.length, 13, "no upstream calls while fresh");
  assert.deepEqual(core(await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT + 2 * MIN })), { launches: "fresh", weather: "updated", events: "fresh" }, "space weather every 2 minutes");
  assert.deepEqual(core(await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT + 5 * MIN })), { launches: "fresh", weather: "updated", events: "fresh" });
  assert.deepEqual(core(await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT + 15 * MIN })), { launches: "fresh", weather: "updated", events: "fresh" });
  assert.deepEqual(core(await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT + 30 * MIN })), { launches: "updated", weather: "updated", events: "fresh" });
  const later = await refreshFeeds(env, { fetchImpl: f, now: RECORDED_AT + 180 * MIN });
  assert.deepEqual(core(later), { launches: "updated", weather: "updated", events: "updated" }, "Luma every 3 hours");
  assert.deepEqual([later.news, later.ukri, later.uksa], ["updated", "fresh", "fresh"], "news hourly, calls every 6 hours");
  const pub = makeFetch();
  const open = await refreshFeeds({ LIVE: memoryKV() }, { fetchImpl: pub, now: RECORDED_AT });
  assert.deepEqual([open.news, open.ukri, open.uksa, open.programmes], ["not configured", "updated", "updated", "not configured"], "a public release fetches the funding feeds but no members' headlines");
  assert.equal(pub.calls.length, 12, "public refresh includes two RTSW histories");
});

test("events: Luma's calendar becomes titles, times and public links only; cancelled events dropped", () => {
  const ev = normaliseEvents(fixture("events"));
  assert.deepEqual(ev.map((e) => e.title), ["Example Night", "Workshop: Ethics, data and dual use", "Resilience for teams on a very long folded line"]);
  assert.deepEqual(ev.map((e) => e.url), ["https://luma.com/pastex01", "https://luma.com/ethics26", "https://luma.com/event/evt-NoPageExample03"]);
  assert.equal(ev[1].start, "2026-10-24T09:00:00.000Z");
  assert.deepEqual(Object.keys(ev[0]).sort(), ["end", "start", "title", "url"], "no organiser, description, address or coordinates");
  assert.throws(() => normaliseEvents("<html>not a calendar</html>"), /not a calendar/);
  const html = renderEvents({ data: ev, fetchedAt: new Date(RECORDED_AT).toISOString() }, RECORDED_AT);
  assert.match(html, /<ol class="events"><li class="event"><time datetime="2026-10-24T09:00:00.000Z"><b>Sat 24 Oct 2026<\/b><span>09:00\u00a0UTC<\/span><\/time><a href="https:\/\/luma\.com\/ethics26" rel="noopener">Workshop: Ethics, data and dual use<\/a>/);
  assert.match(html, /<h3 class="label events-h">Recently<\/h3><ol class="events past">[\s\S]*Example Night/);
  assert.doesNotMatch(html, /Example Street|calendar-invite|51\.5/, "nothing private reaches the page");
  assert.match(renderEvents({ data: [] }, RECORDED_AT), /No events are scheduled right now[\s\S]*href="https:\/\/luma\.com\/constellation"/);
  assert.equal(renderEvents({ data: [{ title: "x", start: "2099-01-01T00:00:00.000Z", end: "2099-01-01T01:00:00.000Z", url: "https://evil.example/" }] }, RECORDED_AT).includes("evil"), false, "only luma.com links");
});

test("refresh: an upstream failure keeps the last good data and records the error", async () => {
  const env = { LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch(), now: RECORDED_AT });
  const r = await refreshFeeds(env, { fetchImpl: makeFetch({ launches: 429, launchesFallback: 503, scales: 503 }), now: RECORDED_AT + 60 * MIN });
  assert.deepEqual(core(r), { launches: "failed: ll.thespacedevs.com HTTP 429", weather: "failed: services.swpc.noaa.gov HTTP 503", events: "fresh" });
  const rec = await readFeed(env, "launches");
  assert.equal(rec.data.length, 10, "old data kept");
  assert.equal(rec.fetchedAt, new Date(RECORDED_AT).toISOString());
  assert.equal(rec.error, "ll.thespacedevs.com HTTP 429");
  // Solar wind down but scales up: still a good refresh (retried once the weather period has passed).
  const ok = await refreshFeeds(env, { fetchImpl: makeFetch({ wind: 500, mag: 500 }), now: RECORDED_AT + 62 * MIN });
  assert.equal(ok.weather, "updated");
  assert.equal((await readFeed(env, "weather")).data.wind, null);
});

test("refresh: a failing feed is retried at its own cadence, not on every cron run (GAU-293)", async () => {
  const env = { LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch(), now: RECORDED_AT });
  const down = makeFetch({ scales: 503 });
  assert.equal((await refreshFeeds(env, { fetchImpl: down, now: RECORDED_AT + 2 * MIN })).weather, "failed: services.swpc.noaa.gov HTTP 503");
  assert.equal((await refreshFeeds(env, { fetchImpl: down, now: RECORDED_AT + 3 * MIN })).weather, "fresh", "no retry one minute after a failure");
  assert.equal((await refreshFeeds(env, { fetchImpl: down, now: RECORDED_AT + 4 * MIN })).weather, "failed: services.swpc.noaa.gov HTTP 503", "retried after the refresh period");
  assert.equal((await readFeed(env, "weather")).fetchedAt, new Date(RECORDED_AT).toISOString(), "last good data kept");
});

test("refresh: a day of one-minute cron runs stays under KV's free 1,000 writes, even with feeds down (GAU-293)", async () => {
  for (const failing of [{}, { scales: 503 }, { launches: 429, launchesFallback: 503, scales: 503 }]) {
    const kv = memoryKV();
    let puts = 0;
    const LIVE = { get: (...a) => kv.get(...a), put: (...a) => (puts++, kv.put(...a)) };
    const f = makeFetch(failing);
    for (let m = 0; m < 1440; m++) await refreshFeeds({ LIVE }, { fetchImpl: f, now: RECORDED_AT + m * MIN + 3_000 });
    assert.ok(puts < 1000, `${puts} KV writes a day with ${JSON.stringify(failing)} failing`);
    assert.ok(puts >= 700, `weather still refreshes about every 2 minutes (${puts})`);
  }
});

test("refresh: the cron runs every minute and readFeed asks KV for its shortest edge cache (GAU-293)", async () => {
  const wrangler = await readFile(join(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.jsonc"), "utf8");
  assert.match(wrangler, /"crons": \["\* \* \* \* \*"\]/);
  let opts;
  await readFeed({ LIVE: { get: async (_k, o) => ((opts = o), null) } }, "weather");
  assert.deepEqual(opts, { type: "json", cacheTtl: 30 });
  assert.equal(FEEDS.weather.refreshMin, 2);
});

test("refresh: the optional LL2 key goes to LL2 only, in its Token header, and never follows a redirect", async () => {
  const key = "9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b"; // the example in LL2's 2.3.0 schema, not a real key
  const isLl2 = (r) => new URL(r.url).host === "ll.thespacedevs.com";
  const f = makeFetch();
  assert.equal((await refreshFeeds({ LIVE: memoryKV(), LL2_API_KEY: ` ${key}\n` }, { fetchImpl: f, now: RECORDED_AT })).launches, "updated");
  const [ll2, ...more] = f.requests.filter(isLl2);
  assert.equal(more.length, 0);
  assert.equal(ll2.headers.authorization, `Token ${key}`, "trimmed, with LL2's required prefix");
  assert.equal(ll2.redirect, "manual");
  const others = f.requests.filter((r) => !isLl2(r));
  assert.equal(others.length, 11, "NOAA/Kyoto x8 (running Kp, GAU-293), Luma, UKRI and UKSA");
  assert.ok(others.every((r) => !("authorization" in r.headers) && r.redirect === "follow"), "no other upstream sees the key");

  // No key, or anything that isn't a plain token: LL2 is called anonymously, as before.
  for (const LL2_API_KEY of [undefined, "", "short", `${key}\r\nx-evil: 1`, `Token ${key}`, 42]) {
    const g = makeFetch();
    await refreshFeeds({ LIVE: memoryKV(), LL2_API_KEY }, { fetchImpl: g, now: RECORDED_AT });
    const [anon] = g.requests.filter(isLl2);
    assert.deepEqual(Object.keys(anon.headers).sort(), ["accept", "user-agent"], `ignored: ${JSON.stringify(LL2_API_KEY)}`);
    assert.equal(anon.redirect, "follow");
  }
  assert.equal(ll2Auth({ LL2_API_KEY: key }, "https://evil.example/2.3.0/launches/"), null, "only ever for LL2's host");
  assert.equal(ll2Auth({ LL2_API_KEY: key }, "https://ll.thespacedevs.com.evil.example/"), null);
  assert.equal(ll2Auth({ LL2_API_KEY: key }, "https://lldev.thespacedevs.com/"), null);

  // Failures (a 429, or a redirect it refused to follow) are recorded without the key.
  for (const [status, why] of [[429, "rate limited"], [301, "redirect not followed"]]) {
    const env = { LIVE: memoryKV(), LL2_API_KEY: key };
    const r = await refreshFeeds(env, { fetchImpl: makeFetch({ launches: status, launchesFallback: 503 }), now: RECORDED_AT });
    assert.equal(r.launches, `failed: ll.thespacedevs.com HTTP ${status}`, why);
    assert.ok(!JSON.stringify([r, await readFeed(env, "launches")]).includes(key), `${why}: the key is never stored or logged`);
  }
});

test("feed state: live, then stale (still shown, labelled), offline when there is nothing", () => {
  const rec = { data: { at: new Date(RECORDED_AT).toISOString() }, fetchedAt: new Date(RECORDED_AT).toISOString() };
  assert.equal(feedState("weather", rec, RECORDED_AT + 10 * MIN).state, "live");
  assert.equal(feedState("weather", rec, RECORDED_AT + (FEEDS.weather.staleMin + 1) * MIN).state, "stale");
  assert.equal(feedState("launches", rec, RECORDED_AT + 100 * MIN).state, "live");
  assert.equal(feedState("launches", null).state, "offline");
});

test("feed state: a recent write cannot make an old weather observation look live", () => {
  const old = { data: { at: new Date(RECORDED_AT - 2 * 3_600_000).toISOString() }, fetchedAt: new Date(RECORDED_AT).toISOString() };
  const state = feedState("weather", old, RECORDED_AT);
  assert.equal(state.state, "stale");
  assert.equal(state.effectiveAt, new Date(RECORDED_AT - 2 * 3_600_000).toISOString());
});

// ---- Rendering ----
test("times: countdowns and dates follow the launch's stated precision", () => {
  const now = Date.parse("2026-10-17T13:00:00Z");
  assert.equal(countdown("2026-10-19T10:30:00Z", "MIN", now), "T\u22121\u00a0d 21\u00a0h", "units stay with their numbers");
  assert.equal(countdown("2026-10-17T15:05:00Z", "SEC", now), "T\u22122\u00a0h 5\u00a0min");
  assert.equal(countdown("2026-10-29T00:00:00Z", "DAY", now), "In 12 d");
  assert.equal(countdown("2026-10-31T00:00:00Z", "M", now), "NET Oct");
  assert.equal(whenText("2026-10-21T03:35:00Z", "HR"), "21 Oct, ~03:35 UTC");
  assert.equal(whenText("2026-10-29T00:00:00Z", "DAY"), "29 Oct (time TBC)");
  assert.equal(whenText("2026-10-31T00:00:00Z", "M"), "Oct 2026 (date TBC)");
});

test("rendering escapes upstream text", () => {
  assert.equal(esc(`<img src=x onerror="a">&'`), "&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
  const now = RECORDED_AT;
  const rec = { data: [{ id: "x", name: "", vehicle: "<script>alert(1)</script>", mission: "M & Co", orbit: "LEO", provider: "P", location: "L",
    net: new Date(now + 3_600_000).toISOString(), precision: "MIN", status: "Go", statusName: "Go" }], fetchedAt: new Date(now).toISOString() };
  const out = renderLaunches(rec, now) + renderConstellationDoor(rec, now);
  assert.doesNotMatch(out, /<script>/);
  assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt; · M &amp; Co/);
});

test("doors show live readouts, nothing when data is missing, and say when data is stale", () => {
  const now = RECORDED_AT;
  const launches = { data: normaliseLaunches(fixture("launches")), fetchedAt: new Date(now).toISOString() };
  const weather = { data: normaliseWeather({ scales: fixture("scales"), kp: fixture("kp"), wind: fixture("wind"), mag: fixture("mag") }), fetchedAt: new Date(now).toISOString() };
  const weatherWithDst = { data: normaliseWeather({ scales: fixture("scales"), kp: fixture("kp"), wind: fixture("wind"), mag: fixture("mag"), kyoto: fixture("kyoto") }), fetchedAt: new Date(now).toISOString() };
  assert.match(renderConstellationDoor(launches, now), /Next launch<\/span><span class="door-big">T\u22121\u00a0d 21\u00a0h<\/span><span class="door-line">Falcon 9 Block 5 · Bandwagon 5/);
  assert.match(renderGaussDoor(weather, now), /G0<\/span> · <span>S0<\/span> · <span>R0<\/span>.*Kp\u00a00\.7 · solar wind 431\u00a0km\/s · Bz\u00a0\+2\u00a0nT/);
  assert.match(renderGaussNow(weatherWithDst, now), /Kp\u00a00\.7 · solar wind 431\u00a0km\/s · Bz\u00a0\+2\u00a0nT · Dst\u00a0\u22128\u00a0nT/);
  assert.equal(renderGaussDoor(null, now), "");
  assert.equal(renderConstellationDoor({ data: [] }, now), "");
  assert.match(renderGaussDoor(weather, now + 3 * 60 * MIN), /class="as-of">as of 17 Oct 13:00 UTC/);
  assert.match(renderWeather(weather, now), /Quiet: no geomagnetic storm/);
  assert.match(renderWeather(weather, now), /reaches Earth in about 58 min/);
  assert.match(renderLaunches(null, now), /chip">Offline<.*unavailable right now/);
});

test("landing live view: live, stale and offline states are explicit", () => {
  const now = RECORDED_AT;
  const weather = { data: normaliseWeather({ scales: fixture("scales"), kp: fixture("kp"), wind: fixture("wind"), mag: fixture("mag"), kyoto: fixture("kyoto") }, now), fetchedAt: new Date(now).toISOString() };
  assert.match(renderLiveView(weather, now), /<svg class="live-svg"[\s\S]*GAUSS LIVE VIEW · NOAA[\s\S]*class="chip live">Live/);
  const wind = { ...weather.data.wind, at: new Date(now - 2 * MIN).toISOString(), bzAt: new Date(now - 9 * MIN).toISOString() };
  const render = () => renderLiveView({ ...weather, data: { ...weather.data, wind } }, now);
  assert.match(render(), /class="live-telemetry"[\s\S]*Kp[\s\S]*Solar wind.*NOAA · 2 min\D*Bz at L1.*NOAA · 9 min[\s\S]*Dst[\s\S]*NOAA scales/);
  wind.bzAt = new Date(now - 16 * MIN).toISOString();
  assert.match(render(), /Bz at L1<\/span><strong>—<\/strong><small>NOAA · 16 min · stale/);
  assert.match(renderLiveView(weather, now), /data-live-refresh>Refresh/);
  assert.match(renderLiveView(weather, now + 3 * 60 * MIN), /class="chip stale">Stale/);
  assert.match(renderLiveView(null, now), /class="chip">Offline · fallback frame[\s\S]*NOAA unavailable · retrying automatically[\s\S]*data-live-refresh>Try again/);
  assert.equal(renderGaussNow(null, now), "");
});

test("calendar: valid RFC 5545 lines; launches without a date are left out", () => {
  const now = RECORDED_AT;
  const ics = renderIcs({ data: normaliseLaunches(fixture("launches")), fetchedAt: new Date(now).toISOString() }, now);
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("END:VCALENDAR\r\n"));
  for (const line of ics.split("\r\n")) assert.ok(new TextEncoder().encode(line).length <= 75, `long line: ${line}`);
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 9, "month-precision launch skipped");
  assert.match(ics, /DTSTART:20261019T103000Z\r\nDTEND:20261019T113000Z/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261029\r\nDTEND;VALUE=DATE:20261030/);
  assert.match(ics, /LOCATION:Cape Canaveral SFS\\, FL\\, USA/);
});

// ---- Routes, as Cloudflare would call them ----
let env;
const realFetch = globalThis.fetch;
before(async () => {
  env = { ASSETS, LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch({}, { shiftTo: Date.now() }) });
});
after(() => {
  globalThis.fetch = realFetch;
});
const call = async (path, init) => {
  const { ctx, settle } = context();
  const res = await worker.fetch(new Request(`https://lightbound.space${path}`, init), env, ctx);
  await settle();
  return res;
};

test("routes: live pages are filled in and carry the security headers", async () => {
  const home = await call("/");
  assert.match(home.headers.get("cache-control"), /no-transform/);
  assert.equal((await call("/gauss/apply/?plan=pilot")).headers.get("cache-control"), "no-store, no-transform");
  assert.equal(home.status, 200);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(home.headers.get(k), v, k);
  const body = await home.text();
  // The landing page now carries the bounded live SVG, while the product pages retain the detailed readouts.
  assert.match(body, /<svg class="live-svg"/);
  assert.match(body, /GAUSS LIVE VIEW · NOAA/);
  assert.match(body, /chip live">Live/);
  assert.match(body, /<section id="enter" class="live-gate"/);
  const page = await (await call("/constellation/")).text();
  assert.equal((page.match(/<li class="launch">/g) || []).length, 10);
  assert.match(page, /chip live">Live/);
  assert.match(page, /Space weather now<\/span><span class="door-big">/, "Gauss door readout at the end of the page");
  assert.match(await (await call("/gauss/")).text(), /Next launch<\/span><span class="door-big">T\u2212/, "Constellation door readout on /gauss/");
  assert.equal(await (await call("/", { method: "HEAD" })).text(), "");
});

// Josh, 10 Dec 2026: "too heavy to run on some laptops". Measured: the film is the one cost at rest (idle CPU at the top
// of the page 42% with it, 10% without, software-rendered Chromium). Browsers that ask to save data, or report 4 GB of
// memory or less, get the still; decided on the server because the site runs no scripts.
test("film: Save-Data and low Device-Memory get the still; everyone else the film", () => {
  const h = (o) => new Headers(o);
  assert.equal(filmWanted(h({})), true, "no hints: the film");
  assert.equal(filmWanted(h({ "save-data": "on" })), false);
  assert.equal(filmWanted(h({ "save-data": "On " })), false);
  assert.equal(filmWanted(h({ "save-data": "off" })), true);
  for (const m of ["0.25", "0.5", "1", "2", "4"]) assert.equal(filmWanted(h({ "device-memory": m })), false, m);
  assert.equal(filmWanted(h({ "sec-ch-device-memory": "4" })), false);
  for (const m of ["8", "16", "", "lots"]) assert.equal(filmWanted(h({ "device-memory": m })), true, m || "empty");
  const page = '<picture class="still"><source type="video/mp4" srcset="/assets/media/blackhole-720p.mp4" media="(x)"><img class="poster" src="/p.jpg"></picture>\n<video class="film" poster="/p.jpg">\n  <source src="/assets/media/blackhole-720p.mp4" type="video/mp4">\n</video>';
  const still = stillOnly(page);
  assert.doesNotMatch(still, /blackhole-720p/);
  assert.match(still, /<img class="poster" src="\/p\.jpg">/);
  assert.match(still, /<video class="film" poster="\/p\.jpg">/, "an empty video shows its poster, with no button");
});

test("film route: the home page drops the film for Save-Data and low memory, in both releases, and says it varies", async () => {
  for (const RELEASE of ["public", "full"]) {
    const get = (headers = {}) => send({ ...env, RELEASE }, new Request("https://lightbound.space/", { headers }));
    const full = await get();
    assert.equal(full.headers.get("vary"), FILM_HINTS.vary, RELEASE);
    assert.equal(full.headers.get("accept-ch"), FILM_HINTS["accept-ch"], RELEASE);
    assert.equal(((await full.text()).match(/blackhole-720p\.mp4/g) || []).length, 1, `${RELEASE}: the video's source only (never in the <picture>)`);
    for (const headers of [{ "save-data": "on" }, { "device-memory": "2" }]) {
      const body = await (await get(headers)).text();
      assert.doesNotMatch(body, /blackhole-720p\.mp4/, `${RELEASE} ${JSON.stringify(headers)}`);
      assert.match(body, /<img class="poster" src="\/assets\/media\/blackhole-poster\.jpg"/);
      assert.match(body, /<video class="film"[^>]* poster="\/assets\/media\/blackhole-poster\.jpg"/);
    }
  }
  const gauss = await call("/gauss/");
  assert.equal(gauss.headers.get("accept-ch"), null, "only pages with the film ask for hints");
});

test("routes: /api/space-weather is served through the edge cache, browser max-age 30 s, with security headers (GAU-293)", async () => {
  resetLiveWeather();
  const realCaches = globalThis.caches;
  const cache = edgeCache(() => Date.now());
  globalThis.caches = { default: cache };
  const f = makeFetch({}, { shiftTo: Date.now() });
  globalThis.fetch = f;
  try {
    const res = await send(env, new Request(`${SITE}/api/space-weather`));
    assert.equal(res.headers.get("cache-control"), "public, max-age=30");
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(k), v, k);
    const body = await res.json();
    assert.equal(body.via, "live");
    assert.equal(body.state, "live");
    assert.deepEqual(f.calls.toSorted(), ["kp", "kp1m", "kyoto", "mag", "scales", "wind"], "only NOAA/Kyoto, one call per product");
    assert.deepEqual([...cache.store.keys()], [`${SITE}/__cache/feed-weather-v1`]);
    assert.equal((await send(env, new Request(`${SITE}/__cache/feed-weather-v1`))).status, 404, "the cache key is not a route");
  } finally {
    globalThis.caches = realCaches;
    globalThis.fetch = realFetch;
    resetLiveWeather();
  }
});

test("routes: API, calendar, health, errors", async () => {
  const launches = await (await call("/api/launches")).json();
  assert.equal(launches.state, "live");
  assert.equal(launches.items.length, 10);
  assert.match(launches.attribution, /Launch Library 2/);
  const sw = await call("/api/space-weather");
  assert.equal(sw.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal((await sw.json()).data.G.level, 0);
  const view = await call("/api/space-weather/view");
  const viewBody = await view.json();
  assert.equal(view.headers.get("cache-control"), "no-store");
  assert.equal(viewBody.data.dst.method, "measured");
  assert.equal(viewBody.sources.dst.state, "live");
  assert.ok(viewBody.validForMs > 0 && viewBody.validForMs <= viewBody.sources.wind.maxAgeMin * MIN);
  assert.match(viewBody.html, /data-live-view[\s\S]*live-telemetry[\s\S]*Dst<\/span><strong>−8 nT[\s\S]*data-live-refresh/);
  const ics = await call("/api/launches.ics");
  assert.match(ics.headers.get("content-type"), /^text\/calendar/);
  const health = await call("/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  assert.equal((await call("/api/nope")).status, 404);
  assert.equal((await call("/", { method: "POST" })).status, 405);
});

test("routes: live view uses the bounded NOAA path instead of serving only the cron snapshot", async () => {
  resetLiveWeather();
  const realCaches = globalThis.caches;
  const cache = edgeCache(() => Date.now());
  const f = makeFetch({}, { shiftTo: Date.now() });
  globalThis.caches = { default: cache };
  globalThis.fetch = f;
  try {
    const res = await send(env, new Request(`${SITE}/api/space-weather/view?live=${Date.now()}`));
    const body = await res.json();
    assert.equal(body.via, "live");
    assert.equal(body.state, "live");
    assert.deepEqual(f.calls.toSorted(), ["kp", "kp1m", "kyoto", "mag", "scales", "wind"]);
  } finally {
    globalThis.caches = realCaches;
    globalThis.fetch = realFetch;
    resetLiveWeather();
  }
});

test("routes: Luma being down never fails the health check", async () => {
  const env = { ASSETS, LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch({ events: 503 }, { shiftTo: Date.now() }), now: Date.now() });
  const res = await send(env, new Request("https://lightbound.space/api/health"));
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.feeds.events.state, "offline");
  const page = await (await send(env, new Request("https://lightbound.space/constellation/"))).text();
  assert.match(page, /No events are scheduled right now/, "the section still shows the Luma link");
});

test("routes: health turns 503 when a feed goes stale", async () => {
  const rec = await readFeed(env, "weather");
  await env.LIVE.put(FEEDS.weather.key, JSON.stringify({ ...rec, fetchedAt: new Date(Date.now() - 3 * 60 * MIN).toISOString() }));
  const res = await call("/api/health");
  assert.equal(res.status, 503);
  assert.equal((await res.json()).feeds.weather.state, "stale");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("routes: a fresh deploy fetches once in the background, before the first cron", async () => {
  const f = makeFetch({}, { shiftTo: Date.now() });
  globalThis.fetch = f;
  const fresh = { ASSETS, LIVE: memoryKV() };
  const { ctx, settle } = context();
  const res = await worker.fetch(new Request("https://lightbound.space/gauss/"), fresh, ctx); // the landing page reads no feeds
  assert.equal(res.status, 200, "page still serves while data loads");
  await settle();
  assert.equal(f.calls.length, 12, "public refresh includes two RTSW histories");
  assert.ok(await readFeed(fresh, "launches"));
});

// ---- The public release (GAU-178): RELEASE unset or "public" ----
test("public release: sign-in, the workspace, Argo, form posts and the webhook answer 404, whatever the method", async () => {
  for (const [path, method] of [["/app/", "GET"], ["/app", "GET"], ["/app/admin/", "GET"], ["/app/checkout", "POST"], ["/app/", "HEAD"], ["/argo/", "GET"]]) {
    const res = await call(path, { method });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(k), v, `${path} ${k}`);
  }
  for (const [path, method] of [["/api/apply", "POST"], ["/api/apply", "GET"], ["/api/stripe/webhook", "POST"]]) assert.equal((await call(path, { method })).status, 404, `${method} ${path}`);
  // "full" without the DATA namespace is a half-configured deploy: it stays public.
  const half = { ...env, RELEASE: "full" };
  assert.equal((await send(half, new Request("https://lightbound.space/app/"))).status, 404);
});

test("public release: each form's page asks by email instead, and carries the package but never any answers", async () => {
  for (const path of ["/gauss/apply/", "/constellation/apply/", "/education/apply/", "/constellation/workshops/"]) {
    const page = await (await call(path)).text();
    assert.doesNotMatch(page, /<form|action="\/api\/apply"/, `${path}: no form`);
    assert.match(page, /<p class="k">BY_EMAIL<\/p>/, path);
    assert.match(page, /href="mailto:jzwnathan@lightbound\.uk\?subject=[^"]+&amp;body=/, `${path}: a mailto with the questions`);
  }
  const fleet = await (await call("/gauss/apply/?plan=fleet_integration&sent=1")).text();
  assert.match(fleet, /<li>Package: Fleet Integration · \$80k–\$160k a year<\/li>/);
  assert.match(fleet, /subject=Gauss%20brief%20%C2%B7%20Fleet%20Integration&amp;/);
  assert.doesNotMatch(fleet, /RECEIVED/, "nothing was sent, so nothing says so");
  assert.match(await (await call("/gauss/apply/?plan=%22%3E%3Cscript%3E")).text(), /<li>Package: Pilot · \$25k–\$50k<\/li>/, "unknown package: the pilot");
});

test("client links, public release: plan and src show in the mailto subject; bad values are ignored, never echoed", async () => {
  const page = await (await call("/gauss/apply/?plan=fleet_integration&src=acme-intro")).text();
  assert.match(page, /subject=Gauss%20brief%20%C2%B7%20Fleet%20Integration%20%C2%B7%20src%20acme-intro&amp;/);
  for (const bad of ["%22%3E%3Cscript%3Ex", "UPPER", "-x", "a".repeat(25), "a%20b"]) {
    const res = await (await call(`/gauss/apply/?plan=pilot&src=${bad}`)).text();
    assert.doesNotMatch(res, /<script|UPPER|aaaaaaaa|src%20/, `src ${bad} ignored`);
    assert.match(res, /subject=Gauss%20brief%20%C2%B7%20Pilot&amp;/);
  }
});

test("public release: pages offer pilots and an email route; later plans are in development; nothing links to sign-in", async () => {
  const gauss = await (await call("/gauss/")).text();
  assert.equal((gauss.match(/<span class="label">In development<\/span>/g) || []).length, 3);
  assert.match(gauss, /Start with a pilot/);
  assert.match(gauss, /the later plans are in development and follow a pilot/);
  for (const path of ["/", "/gauss/", "/constellation/", "/education/", "/constellation/time/", "/gauss/apply/"]) {
    const page = await (await call(path)).text();
    assert.doesNotMatch(page, /href="\/app\/|>Sign in<|<!--full-->/, `${path}: sign-in links removed`);
  }
  const home = await (await call("/")).text();
  assert.match(home, /href="\/gauss\/storms\/#pick">Watch a real storm/);
  assert.match(home, /href="\/gauss\/apply\/\?plan=pilot">Start a paid pilot/);
  assert.doesNotMatch(home, /href="\/live"/, "nothing points at a sign-in redirect this release does not carry");
  assert.match(home, /data-access-request href="mailto:/);
  assert.doesNotMatch(home, /<form|<input|type="password"/);
  const open = { ...env, EDU_SALES: "open", SUPPORT_URL: "https://buy.stripe.com/test_00abc123" };
  assert.doesNotMatch(await (await send(open, new Request("https://lightbound.space/education/"))).text(), /\/app\/\?edu=start/, "education stays opening soon");
  assert.doesNotMatch(await (await send(open, new Request("https://lightbound.space/constellation/"))).text(), /Support Constellation/, "no payment links");
});

test("public release: health names the release and the deployed commit, and only the feeds it uses", async () => {
  const body = await (await call("/api/health")).json();
  assert.deepEqual([body.release, body.source, Object.keys(body.feeds)], ["public", null, ["launches", "weather", "events", "ukri", "uksa", "programmes"]], "members' headlines (news) are not a public feed");
  const sha = "6643d5f76bf98468a3c09570401077eb221d6a69";
  assert.equal((await (await send({ ...env, SOURCE_SHA: sha }, new Request("https://lightbound.space/api/health"))).json()).source, sha);
  assert.equal((await (await send({ ...env, SOURCE_SHA: "<script>" }, new Request("https://lightbound.space/api/health"))).json()).source, null);
});

test("full release: the same pages keep sign-in and the forms", async () => {
  const { env: full } = await appEnv();
  const page = async (path) => (await send(full, new Request(`https://lightbound.space${path}`))).text();
  assert.match(await page("/gauss/"), /<!--full--> <a class="btn ghost" href="\/app\/">Sign in<\/a><!--\/full-->/);
  assert.match(await page("/gauss/apply/"), /<form class="form" method="post" action="\/api\/apply">/);
  assert.equal((await send(full, new Request("https://lightbound.space/argo/"))).status, 200);
  assert.equal((await (await send(full, new Request("https://lightbound.space/api/health"))).json()).release, "full");
});

test("live access requires separate storage and signed audience, and only explicit requests persist", async () => {
  const access = await makeAccess({ aud: "public-field" });
  const kv = memoryKV();
  const configured = { ...env, ...access.env, ACCESS_AUD: "workspace", FIELD_ACCESS_AUD: "public-field", FIELD_REQUESTS: kv };
  const origin = "https://lightbound.space";
  const url = origin + "/app/live/";
  const signed = await access.sign("viewer@example.test");
  const req = (token = signed, body, from = origin) => new Request(url, {
    method: body ? "POST" : "GET", body, headers: { origin: from, "cf-access-jwt-assertion": token,
      "content-type": "application/x-www-form-urlencoded" },
  });
  assert.equal((await send(env, req())).status, 404);
  assert.equal((await send({ ...configured, FIELD_REQUESTS: undefined }, req())).status, 404);
  assert.equal((await send(configured, req(await access.sign("viewer@example.test", { aud: "workspace" })))).status, 403);
  assert.equal((await send(configured, new Request(url))).status, 403);
  const page = await send(configured, req());
  assert.match(page.headers.get("cache-control"), /private, no-store/);
  assert.match(await page.text(), /Send request/);
  assert.equal((await send(configured, req(signed, "action=request", "https://example.test"))).status, 403);
  assert.equal((await send(configured, req(signed, "action=request&email=other"))).status, 400);
  assert.equal(kv.map.size, 0);
  for (let i = 0; i < 2; i++) assert.equal((await send(configured, req(signed, "action=request"))).status, 303);
  assert.equal(kv.map.size, 1);
  const [entry] = kv.map.values();
  assert.deepEqual(Object.keys(JSON.parse(entry.v)).sort(), ["email", "requestedAt"]);
  assert.ok(Math.abs(entry.exp - Date.now() / 1000 - 30 * 86400) < 5);
  assert.match(await (await send(configured, req())).text(), /Withdraw request/);
  assert.equal((await send(configured, new Request(origin + "/app/"))).status, 404);
  assert.equal((await send(configured, req(signed, "action=withdraw"))).status, 303);
  assert.equal(kv.map.size, 0);
});

test("analytics requires consent, drops identifying headers and rejects arbitrary payloads", async () => {
  const { usage } = await import("../worker/usage.js");
  const host = "https://eu.i.posthog.com";
  const cfg = { ...env, POSTHOG_PROJECT_TOKEN: "fixture", POSTHOG_HOST: host };
  const origin = "https://lightbound.space";
  const { ctx, settle } = context();
  const calls = [];
  const capture = async (url, init) => { calls.push({ url, init }); return new Response("ok"); };
  const visit = crypto.randomUUID();
  const request = (extra, h) => new Request(origin + "/api/live-usage", {
    method: "POST", headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin",
      cookie: "private=hidden", "cf-connecting-ip": "192.0.2.5", ...h },
    body: JSON.stringify({ consent: true, action: "live_view_opted_in", visit, ...extra }),
  });
  assert.equal((await send(env, request())).status, 404);
  assert.doesNotMatch(await (await call("/")).text(), /data-usage/);
  assert.match(await (await send(cfg, new Request(origin + "/"))).text(), /Allow analytics/);
  for (const override of [{consent:false}, {action:"unlisted"}, {visit:"email@example.test"}, {email:"private"}])
    assert.equal(await usage(request(override), cfg, ctx, capture), 400);
  for (const h of [{origin:"https://example.test"}, {dnt:"1"}, {"sec-gpc":"1"}, {"sec-fetch-site":"cross-site"}])
    assert.equal(await usage(request({}, h), cfg, ctx, capture), 403);
  assert.equal(calls.length, 0);
  for (const action of ["live_view_opted_in","live_field_rotated","pilot_brief_clicked"])
    assert.equal(await usage(request({action}), cfg, ctx, capture), 202);
  await settle();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, host + "/i/v0/e/");
  assert.deepEqual(calls[0].init.headers, { "content-type": "application/json" });
  assert.deepEqual(JSON.parse(calls[0].init.body), { api_key: "fixture", distinct_id: visit,
    event: "live_view_opted_in", properties: { $process_person_profile: false, $geoip_disable: true, surface: "lightbound_live" } });
});

// ---- Sign-in (Cloudflare Access JWT) ----
test("sign-in: only a valid Access JWT for our team and application counts", async () => {
  const access = await makeAccess();
  const other = await makeAccess(); // same kid, different key: a forged token
  const env = { ...access.env };
  const req = (token) => new Request("https://lightbound.space/app/", { headers: token ? { "cf-access-jwt-assertion": token } : {} });
  assert.deepEqual(await accessIdentity(req(await access.sign("Ops@Example.test")), env), { email: "ops@example.test" });
  assert.equal(await accessIdentity(req(null), env), null, "no token");
  assert.equal(await accessIdentity(req(await other.sign("ops@example.test")), env), null, "wrong key");
  assert.equal(await accessIdentity(req(await access.sign("ops@example.test", { aud: ["another-app"] })), env), null, "wrong audience");
  assert.equal(await accessIdentity(req(await access.sign("ops@example.test", { iss: "https://evil.cloudflareaccess.com" })), env), null, "wrong issuer");
  assert.equal(await accessIdentity(req(await access.sign("ops@example.test", { exp: Math.floor(Date.now() / 1000) - 5 })), env), null, "expired");
  assert.equal(await accessIdentity(req(await access.sign("ops@example.test", {}, { alg: "none" })), env), null, "alg none");
  const [h, , sig] = (await access.sign("ops@example.test")).split(".");
  const tampered = Buffer.from(JSON.stringify({ aud: ["lightbound-dev"], email: "admin@example.test", iss: "https://dev.cloudflareaccess.local", exp: 9e9 })).toString("base64url");
  assert.equal(await accessIdentity(req(`${h}.${tampered}.${sig}`), env), null, "tampered claims");
  const plain = new Request("https://lightbound.space/app/", { headers: { "cf-access-authenticated-user-email": "admin@example.test" } });
  assert.equal(await accessIdentity(plain, env), null, "a bare email header is never trusted");
  assert.equal(await accessIdentity(req(await access.sign("ops@example.test")), { ...env, ACCESS_AUD: "" }), null, "unconfigured = locked");
  assert.ok(isAdmin({ ADMIN_EMAILS: "a@x.test, Boss@X.test" }, "boss@x.test"));
  assert.ok(!isAdmin({ ADMIN_EMAILS: "" }, "boss@x.test"));
});

// ---- Applications ----
async function appEnv() {
  const access = await makeAccess();
  return { access, env: { ASSETS, LIVE: memoryKV(), DATA: memoryKV(), RELEASE: "full", ADMIN_EMAILS: "boss@example.test", STRIPE_SECRET_KEY: "test-placeholder", STRIPE_WEBHOOK_SECRET: "test-webhook-placeholder", ...access.env } };
}
const post = (path, body, headers = {}) => new Request(`https://lightbound.space${path}`, {
  method: "POST", body: new URLSearchParams(body).toString(),
  headers: { origin: "https://lightbound.space", "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9", ...headers },
});
const goodGauss = { kind: "gauss", name: "Ops Example", email: "ops@example.test", org: "Example Space", role: "Mission ops",
  missionType: "Earth observation", stage: "Launched and operating", groundStack: "Yamcs / XTCE", logSource: "Embedded Linux module (for example NVIDIA Jetson)", logFormat: "CSV", dataAccess: "Historical packet archive",
  plan: "fleet_integration", timeline: "This quarter", message: "Two smallsats flying ONNX models; we want evidence after the May storm.", consent: "yes" };
async function send(env, request) {
  const { ctx, settle } = context();
  const res = await worker.fetch(request, env, ctx);
  await settle();
  return res;
}

test("apply: a good pilot brief is stored and redirected (post/redirect/get), with a 180-day expiry", async () => {
  const { env } = await appEnv();
  const res = await send(env, post("/api/apply", goodGauss));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/gauss/apply/?sent=1");
  const [app] = await listApplications(env);
  assert.deepEqual([app.kind, app.email, app.plan, app.status], ["gauss", "ops@example.test", "fleet_integration", "new"]);
  const stored = env.DATA.map.get(`app:${app.id}`);
  assert.equal(JSON.parse(stored.v).groundStack, "Yamcs / XTCE", "readiness answers kept");
  assert.equal(JSON.parse(stored.v).logSource, "Embedded Linux module (for example NVIDIA Jetson)", "what runs the onboard model is kept");
  assert.equal(JSON.parse(stored.v).logFormat, "CSV", "the log format is kept");
  assert.ok(stored.exp - Date.now() / 1000 > 179 * 86400 && stored.exp - Date.now() / 1000 <= 180 * 86400);
  assert.match(await (await send(env, new Request("https://lightbound.space/gauss/apply/?sent=1"))).text(), /we'll reply with a fixed quote/);
  assert.match(await (await send(env, new Request("https://lightbound.space/constellation/apply/?sent=1"))).text(), /Membership is free and by invitation/);
});

test("apply: the log questions are required and only known answers are accepted; none leads the answer", async () => {
  const { env } = await appEnv();
  for (const [field, value] of [["logSource", ""], ["logFormat", ""], ["logSource", "A thing we made up"], ["logFormat", "<b>CSV</b>"]]) {
    const res = await send(env, post("/api/apply", { ...goodGauss, [field]: value }));
    assert.notEqual(res.status, 303, `${field}=${JSON.stringify(value)} is refused`);
    assert.equal((await listApplications(env)).length, 0, "nothing stored");
  }
  const page = await (await send(env, new Request("https://lightbound.space/gauss/apply/"))).text();
  for (const name of ["groundStack", "logSource", "logFormat"]) {
    const select = page.match(new RegExp(`<select id="f-${name}"[^>]*>([\\s\\S]*?)</select>`))?.[1] ?? "";
    assert.match(select, /<option value="Not sure" selected>/, `${name}: the default is "Not sure", not a stack we'd like to hear`);
  }
});

test("apply: bad input comes back with errors and the values escaped; nothing stored", async () => {
  const { env } = await appEnv();
  const res = await send(env, post("/api/apply", { ...goodGauss, name: "<b>x</b>", email: "nope", missionType: "Spy satellite", message: "short", consent: "" }));
  assert.equal(res.status, 422);
  const page = await res.text();
  assert.match(page, /Please check: email, mission type, message, privacy agreement\./);
  assert.match(page, /value="&lt;b&gt;x&lt;\/b&gt;"/);
  assert.doesNotMatch(page, /<b>x<\/b>/);
  assert.equal((await listApplications(env)).length, 0);
});

test("apply: cross-site posts, bots, odd encodings and floods are turned away", async () => {
  const { env } = await appEnv();
  assert.equal((await send(env, post("/api/apply", goodGauss, { origin: "https://evil.example" }))).status, 403);
  assert.equal((await send(env, post("/api/apply", goodGauss, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await send(env, post("/api/apply", { ...goodGauss, kind: "admin" }))).status, 400);
  assert.equal((await send(env, new Request("https://lightbound.space/api/apply"))).status, 405);
  const bot = await send(env, post("/api/apply", { ...goodGauss, website: "http://spam.example" }));
  assert.equal(bot.status, 303, "bots see success");
  assert.equal((await listApplications(env)).length, 0, "but nothing is stored");
  for (let i = 0; i < 5; i++) assert.equal((await send(env, post("/api/apply", goodGauss))).status, 303);
  assert.equal((await send(env, post("/api/apply", goodGauss))).status, 429, "sixth in an hour from one address");
  assert.ok(![...env.DATA.map.keys()].some((k) => k.includes("203.0.113.9")), "raw IP never stored");
});

test("apply page: the package in the link is preselected; unknown values fall back to the pilot", async () => {
  const { env } = await appEnv();
  assert.match(await (await send(env, new Request("https://lightbound.space/gauss/apply/?plan=mission_integration"))).text(), /<option value="mission_integration" selected>/);
  assert.match(await (await send(env, new Request("https://lightbound.space/gauss/apply/?plan=%22%3E%3Cscript%3E"))).text(), /<option value="pilot" selected>/);
});

test("client links: src is kept as a hidden field, stored with the application, shown to admin; bad src is dropped", async () => {
  const { env, access } = await appEnv();
  const page = await (await send(env, new Request("https://lightbound.space/gauss/apply/?plan=pilot&src=acme-intro"))).text();
  assert.match(page, /<input type="hidden" name="src" value="acme-intro">/);
  assert.doesNotMatch(await (await send(env, new Request("https://lightbound.space/gauss/apply/?src=%22%3E%3Cb%3E"))).text(), /name="src"/);
  assert.equal((await send(env, post("/api/apply", { ...goodGauss, src: "acme-intro" }))).status, 303);
  assert.equal((await send(env, post("/api/apply", { ...goodGauss, email: "b@example.test", src: "<b>x</b>" }))).status, 303);
  const apps = await listApplications(env);
  const stored = await Promise.all(apps.map((a) => getApplication(env, a.id)));
  assert.deepEqual(stored.map((a) => a.src).sort(), ["acme-intro", undefined]);
  const admin = await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(admin, /from link: acme-intro/);
  assert.match(admin, /Links to send a client/);
  for (const t of TIERS) assert.ok(admin.includes(`<code>https://lightbound.space/gauss/apply/?plan=${t.id}</code>`), `link for ${t.id}`);
  assert.doesNotMatch(admin, /<script/);
});

// ---- Workspace, billing and admin ----
const as = async (access, email, path, init = {}) =>
  new Request(`https://lightbound.space${path}`, { ...init, headers: { ...(init.headers ?? {}), "cf-access-jwt-assertion": await access.sign(email) } });
const formPost = async (access, email, path, body = {}, origin = "https://lightbound.space") => as(access, email, path, {
  method: "POST", body: new URLSearchParams(body).toString(), headers: { origin, "content-type": "application/x-www-form-urlencoded" },
});
function stripeMock(fail = false) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), body: new URLSearchParams(init.body), auth: init.headers.authorization });
    if (fail) return new Response('{"error":{"code":"api_error"}}', { status: 500 });
    const path = new URL(url).pathname;
    if (path.endsWith("/checkout/sessions")) return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1", expires_at: Math.floor(Date.now() / 1000) + 86_400 });
    if (path.endsWith("/billing_portal/sessions")) return Response.json({ url: "https://billing.stripe.com/p/session/test_1" });
    if (path.endsWith("/customers")) return Response.json({ id: "cus_new" });
    if (path.endsWith("/invoiceitems")) return Response.json({ id: "ii_1" });
    const inv = { id: "in_1", customer: new URLSearchParams(init.body).get("customer") ?? "cus_new", status: "draft" };
    if (path.endsWith("/send")) return Response.json({ ...inv, status: "open", hosted_invoice_url: "https://invoice.stripe.com/i/test_1", due_date: Math.floor(Date.now() / 1000) + 30 * 86_400 });
    return Response.json(inv);
  };
  f.calls = calls;
  return f;
}
async function withFetch(f, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

test("workspace: signed out gets 401; pending applicants see their status; members see Constellation", async () => {
  const { env, access } = await appEnv();
  const out = await send(env, new Request("https://lightbound.space/app/"));
  assert.equal(out.status, 401);
  assert.equal(out.headers.get("cache-control"), "private, no-store");
  await send(env, post("/api/apply", goodGauss));
  assert.match(await (await send(env, await as(access, "ops@example.test", "/app/"))).text(), /Your application from .* is with the Lightbound team/);
  assert.match(await (await send(env, await as(access, "new@example.test", "/app/"))).text(), /no Gauss plan yet/);
  await putAccount(env, { email: "member@example.test", community: "member" }, "test");
  const member = await (await send(env, await as(access, "member@example.test", "/app/"))).text();
  assert.match(member, /<p class="big">Member<\/p><p class="t">Free, by invitation\.<\/p>/);
  assert.doesNotMatch(member, /Pay now|Request an invoice|Billing/, "Constellation never asks for payment");
});

test("workspace: an approved quote shows Pay; checkout goes to Stripe with the quote, in pounds, for this account", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "ops@example.test", org: "Example Space", tier: "pilot", quote: 2_800_000, billing: { status: "due" } }, "test");
  const res = await send(env, await as(access, "ops@example.test", "/app/"));
  assert.equal(res.headers.get("content-security-policy"), APP_CSP);
  const page = await res.text();
  assert.match(page, /<p class="big">\$28,000 one-off<\/p><p class="t">Payment due<\/p>/);
  assert.match(page, /<form method="post" action="\/app\/checkout" class="inline"><button class="btn">Pay now<\/button><\/form>/);
  assert.doesNotMatch(page, /Stripe|securely|card details|Request an invoice/, "no payment-method talk; invoices only where allowed");
  assert.doesNotMatch(page, /Open the Gauss console|Console link/, "locked until paid");
  const stripe = stripeMock();
  const go = await withFetch(stripe, async () => send(env, await formPost(access, "ops@example.test", "/app/checkout")));
  assert.equal(go.status, 303);
  assert.equal(go.headers.get("location"), "https://checkout.stripe.com/c/pay/cs_test_1");
  const { url, body, auth } = stripe.calls[0];
  assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(auth, "Bearer test-placeholder");
  assert.deepEqual([body.get("mode"), body.get("line_items[0][price_data][currency]"), body.get("line_items[0][price_data][unit_amount]")], ["payment", "usd", "2800000"]);
  assert.deepEqual([body.get("client_reference_id"), body.get("metadata[email]"), body.get("metadata[plan]"), body.get("customer_creation")], ["ops@example.test", "ops@example.test", "pilot", "always"]);
  assert.equal(body.get("success_url"), "https://lightbound.space/app/?checkout=success");
  assert.equal((await withFetch(stripe, async () => send(env, await formPost(access, "ops@example.test", "/app/checkout", {}, "https://evil.example")))).status, 403);
  assert.equal((await getAccount(env, "ops@example.test")).billing.checkout.id, "cs_test_1", "the session is kept, so only its payment counts");
  const ops = await getAccount(env, "ops@example.test");
  await putAccount(env, { ...ops, billing: { ...ops.billing, checkout: null } }, "test"); // no open session: the next click calls Stripe
  const down = await withFetch(stripeMock(true), async () => send(env, await formPost(access, "ops@example.test", "/app/checkout")));
  assert.equal(down.status, 503);
  assert.match(await down.text(), /Nothing was charged/);
});

test("workspace: a paid account opens the Gauss console (GAUSS_APP_URL), https only, hidden until paid", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "paid@example.test", tier: "pilot", quote: 2_000_000, billing: { status: "paid" } }, "test");
  await putAccount(env, { email: "due@example.test", tier: "pilot", quote: 2_000_000, billing: { status: "due" } }, "test");
  const page = async (e, who = "paid@example.test") => (await send(e, await as(access, who, "/app/"))).text();
  const app = { ...env, GAUSS_APP_URL: "https://gauss.example.test/" };
  assert.match(await page(app), /<a class="btn" href="https:\/\/gauss\.example\.test\/">Open the Gauss console<\/a> <span class="m">Sign in there with paid@example\.test\.<\/span>/);
  assert.doesNotMatch(await page(app, "due@example.test"), /Open the Gauss console/, "locked until paid");
  assert.match(await page(env), /Your Gauss console link is coming by email\./, "unset: a line, not a dead button");
  const refused = ["javascript:alert(1)", "http://gauss.example.test/", "https://gauss.example.test/?ref=workspace", "https://gauss.example.test/#x",
    "https://u:p@gauss.example.test/", "//gauss.example.test/", 'https://gauss.example.test/" onmouseover="x'];
  for (const bad of refused) {
    const html = await page({ ...env, GAUSS_APP_URL: bad });
    assert.doesNotMatch(html, /Open the Gauss console/, `refused: ${bad}`);
    assert.match(html, /Your Gauss console link is coming by email\./);
  }
  assert.equal(consoleLink("http://127.0.0.1:5174/"), "http://127.0.0.1:5174/", "the local preview beside the dev console");
  assert.equal(consoleLink("https://gauss.example.test"), "https://gauss.example.test/");
  assert.equal(consoleLink(undefined), "");
});

test("checkout: Fleet Integration is a yearly subscription; no quote or already paid means no checkout", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "fleet@example.test", tier: "fleet_integration", quote: 7_500_000, billing: { status: "due" } }, "test");
  const stripe = stripeMock();
  await withFetch(stripe, async () => send(env, await formPost(access, "fleet@example.test", "/app/checkout")));
  const body = stripe.calls[0].body;
  assert.deepEqual([body.get("mode"), body.get("line_items[0][price_data][recurring][interval]"), body.get("subscription_data[metadata][plan]")], ["subscription", "year", "fleet_integration"]);
  await putAccount(env, { email: "paid@example.test", tier: "pilot", quote: 2_000_000, billing: { status: "paid" } }, "test");
  await putAccount(env, { email: "noquote@example.test", tier: "pilot", billing: { status: "due" } }, "test");
  for (const who of ["paid@example.test", "noquote@example.test", "nobody@example.test"]) {
    const r = await withFetch(stripe, async () => send(env, await formPost(access, who, "/app/checkout")));
    assert.equal(r.headers.get("location"), "/app/", who);
  }
  assert.equal(stripe.calls.length, 1, "Stripe only called for the payable account");
});

test("invoices: only where an admin allows them; Stripe emails one invoice; paid unlocks, overdue locks", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "fleet@example.test", org: "Example Ltd", tier: "fleet_integration", quote: 7_500_000, invoice: true, billing: { status: "due" } }, "test");
  await putAccount(env, { email: "card@example.test", tier: "pilot", quote: 2_000_000, billing: { status: "due" } }, "test");
  const page = await (await send(env, await as(access, "fleet@example.test", "/app/"))).text();
  assert.match(page, /action="\/app\/invoice" class="inline"><button class="btn ghost">Request an invoice</);
  const stripe = stripeMock();
  const no = await withFetch(stripe, async () => send(env, await formPost(access, "card@example.test", "/app/invoice")));
  assert.equal(no.headers.get("location"), "/app/");
  assert.equal(stripe.calls.length, 0, "no invoice unless allowed");
  assert.equal((await withFetch(stripe, async () => send(env, await formPost(access, "fleet@example.test", "/app/invoice", {}, "https://evil.example")))).status, 403);
  const res = await withFetch(stripe, async () => send(env, await formPost(access, "fleet@example.test", "/app/invoice")));
  assert.equal(res.headers.get("location"), "/app/?invoice=sent");
  assert.deepEqual(stripe.calls.map((c) => new URL(c.url).pathname), ["/v1/customers", "/v1/invoices", "/v1/invoiceitems", "/v1/invoices/in_1/finalize", "/v1/invoices/in_1/send"]);
  const [cust, inv, item] = stripe.calls.map((c) => c.body);
  assert.deepEqual([cust.get("email"), cust.get("name")], ["fleet@example.test", "Example Ltd"]);
  assert.deepEqual([inv.get("customer"), inv.get("collection_method"), inv.get("days_until_due"), inv.get("metadata[plan]")], ["cus_new", "send_invoice", "30", "fleet_integration"]);
  assert.deepEqual([item.get("invoice"), item.get("amount"), item.get("currency"), item.get("description")], ["in_1", "7500000", "usd", "Gauss: Fleet Integration, 12 months"]);
  let acct = await getAccount(env, "fleet@example.test");
  assert.deepEqual([acct.billing.status, acct.billing.customer, acct.billing.invoice], ["invoice_open", "cus_new", "in_1"]);
  const sent = await (await send(env, await as(access, "fleet@example.test", "/app/?invoice=sent"))).text();
  assert.match(sent, /Invoice sent to fleet@example\.test\./);
  assert.match(sent, /href="https:\/\/invoice\.stripe\.com\/i\/test_1"/);
  assert.match(sent, /console link is coming by email/, "open while the invoice is within its terms");
  assert.equal((await withFetch(stripe, async () => send(env, await formPost(access, "fleet@example.test", "/app/invoice")))).headers.get("location"), "/app/");
  assert.equal(stripe.calls.length, 5, "one invoice at a time");
  // Overdue: locked until paid.
  assert.equal(billingStatus(acct, Date.parse(acct.billing.dueAt) + 1000), "overdue");
  await putAccount(env, { ...acct, billing: { ...acct.billing, dueAt: new Date(Date.now() - 1000).toISOString() } }, "test");
  const late = await (await send(env, await as(access, "fleet@example.test", "/app/"))).text();
  assert.match(late, /Invoice overdue/);
  assert.doesNotMatch(late, /Console link/);
  // Webhooks: only this account's invoice counts; a paid year runs out.
  const t0 = Math.floor(Date.now() / 1000);
  const ev = (type, id) => ({ type, created: t0, data: { object: { id, created: t0, metadata: { email: "fleet@example.test", plan: "fleet_integration" } } } });
  assert.equal(await applyEvent(env, ev("invoice.paid", "in_other")), "ignored: not this account's invoice");
  assert.equal(await applyEvent(env, ev("invoice.paid", "in_1")), "invoice.paid -> paid");
  acct = await getAccount(env, "fleet@example.test");
  assert.equal(Date.parse(acct.billing.paidUntil), (t0 * 1000) + 365 * 86_400_000);
  assert.equal(billingStatus(acct), "paid");
  assert.equal(billingStatus(acct, Date.parse(acct.billing.paidUntil) + 1000), "due", "renew after a year");
  await putAccount(env, { ...acct, billing: { ...acct.billing, status: "invoice_open" } }, "test");
  assert.equal(await applyEvent(env, ev("invoice.voided", "in_1")), "invoice.voided -> due");
  assert.equal((await getAccount(env, "fleet@example.test")).billing.invoice, null);
});

test("stripe: form encoding and webhook signatures (wrong secret, stale or tampered payloads rejected)", async () => {
  assert.equal(formEncode({ a: { b: 1 }, c: [{ d: "x y" }], e: null }), "a%5Bb%5D=1&c%5B0%5D%5Bd%5D=x%20y");
  const payload = '{"id":"evt_1"}';
  const header = await signPayload("secret-a", payload);
  assert.ok(await verifySignature("secret-a", payload, header));
  assert.ok(!(await verifySignature("secret-b", payload, header)), "wrong secret");
  assert.ok(!(await verifySignature("secret-a", '{"id":"evt_2"}', header)), "tampered payload");
  const old = await signPayload("secret-a", payload, Math.floor(Date.now() / 1000) - 600);
  assert.ok(!(await verifySignature("secret-a", payload, old)), "older than 5 minutes");
  assert.ok(await verifySignature("secret-a", payload, `${header},v1=${"0".repeat(64)}`), "any matching v1 counts");
  assert.ok(!(await verifySignature("", payload, header)) && !(await verifySignature("secret-a", payload, null)));
});

test("stripe webhook: verified events unlock, renew, fail and cancel plans; forged ones change nothing", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "fleet@example.test", tier: "fleet_integration", quote: 7_500_000, billing: { status: "due", checkout: { id: "cs_1" } } }, "test");
  const t0 = Math.floor(Date.now() / 1000);
  const hook = async (type, object, created = t0, secret = env.STRIPE_WEBHOOK_SECRET) => {
    const payload = JSON.stringify({ id: `evt_${type}_${created}`, type, created, data: { object } });
    return send(env, new Request("https://lightbound.space/api/stripe/webhook", { method: "POST", body: payload, headers: { "stripe-signature": await signPayload(secret, payload) } }));
  };
  const meta = { email: "fleet@example.test", plan: "fleet_integration" };
  const status = async () => (await getAccount(env, "fleet@example.test")).billing.status;
  assert.equal((await hook("checkout.session.completed", { id: "cs_1", mode: "subscription", customer: "cus_1", subscription: "sub_1", metadata: meta }, t0, "forged")).status, 400);
  assert.equal(await applyEvent(env, { type: "checkout.session.completed", created: t0, data: { object: { id: "cs_old", mode: "subscription", customer: "cus_1", subscription: "sub_x", metadata: meta } } }),
    "ignored: not this account's checkout", "a session from before a re-quote, or anyone else's, changes nothing");
  assert.equal(await applyEvent(env, { type: "customer.subscription.updated", created: t0, data: { object: { id: "sub_x", status: "active", metadata: meta } } }), "ignored: not this account's subscription");
  assert.equal(await applyEvent(env, { type: "checkout.session.completed", created: t0, data: { object: { id: "cs_1", client_reference_id: "fleet@example.test" } } }), "ignored: no account", "metadata.email is required");
  assert.equal(await status(), "due", "forged event ignored");
  assert.equal((await hook("checkout.session.completed", { id: "cs_1", mode: "subscription", customer: "cus_1", subscription: "sub_1", client_reference_id: "fleet@example.test", metadata: meta })).status, 200);
  assert.equal(await status(), "active");
  const page = await (await send(env, await as(access, "fleet@example.test", "/app/"))).text();
  assert.match(page, /Renews yearly/);
  assert.match(page, /action="\/app\/billing"/);
  assert.match(page, /console link is coming by email/, "unlocked once paid");
  await hook("customer.subscription.updated", { id: "sub_1", status: "past_due", customer: "cus_1", metadata: meta }, t0 + 10);
  assert.equal(await status(), "past_due");
  await hook("customer.subscription.updated", { id: "sub_1", status: "active", customer: "cus_1", metadata: meta }, t0 + 5);
  assert.equal(await status(), "past_due", "an older event never overwrites a newer one");
  await hook("customer.subscription.deleted", { id: "sub_1", status: "canceled", customer: "cus_1", metadata: meta }, t0 + 20);
  assert.equal(await status(), "canceled");
  assert.equal(await applyEvent(env, { type: "checkout.session.completed", created: t0, data: { object: { metadata: { email: "fleet@example.test", plan: "pilot" } } } }), "ignored: plan has changed");
  assert.equal(await applyEvent(env, { type: "checkout.session.completed", created: t0, data: { object: { metadata: { email: "stranger@example.test" } } } }), "ignored: unknown account");
  const stripe = stripeMock();
  const portal = await withFetch(stripe, async () => send(env, await formPost(access, "fleet@example.test", "/app/billing")));
  assert.equal(portal.headers.get("location"), "https://billing.stripe.com/p/session/test_1");
  assert.equal(stripe.calls[0].body.get("customer"), "cus_1");
});

test("admin: only ADMIN_EMAILS; approval needs a quote inside the published range", async () => {
  const { env, access } = await appEnv();
  await send(env, post("/api/apply", goodGauss));
  assert.equal((await send(env, await as(access, "ops@example.test", "/app/admin/"))).status, 403);
  const adminPage = await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(adminPage, /New \(1\)/);
  assert.match(adminPage, /Earth observation · Launched and operating · Yamcs \/ XTCE/);
  const [app] = await listApplications(env);
  const decide = async (email, quote, origin) => send(env, await formPost(access, email, "/app/admin/decide", { id: app.id, decision: "approve", tier: "fleet_integration", quote }, origin));
  assert.equal((await decide("ops@example.test", "100000")).status, 403, "customers cannot approve");
  assert.equal((await decide("boss@example.test", "100000", "https://evil.example")).status, 403, "cross-site");
  assert.equal((await decide("boss@example.test", "15000")).headers.get("location"), "/app/admin/?error=quote", "below the $80k floor");
  assert.equal(await getAccount(env, "ops@example.test"), null);
  assert.equal((await decide("boss@example.test", "100000")).status, 303);
  const acct = await getAccount(env, "ops@example.test");
  assert.deepEqual([acct.tier, acct.quote, acct.billing.status, acct.updatedBy], ["fleet_integration", 10_000_000, "due", "boss@example.test"]);
  assert.equal((await listApplications(env))[0].status, "approved");
});

test("argo: included for operators and staff; a setup request we answer by email, never a checkout", async () => {
  const { env, access } = await appEnv();
  const e = { ...env, STAFF_EMAILS: "crew@example.test" };
  const page = async (who) => (await send(e, await as(access, who, "/app/"))).text();
  await putAccount(e, { email: "member@example.test", community: "member" }, "test");
  await putAccount(e, { email: "due@example.test", tier: "pilot", quote: 2_800_000, billing: { status: "due" } }, "test");
  for (const who of ["visitor@example.test", "member@example.test", "due@example.test"]) assert.doesNotMatch(await page(who), /Gauss Argo<\/h2>/, `${who}: not an operator`);
  await putAccount(e, { email: "fleet@example.test", tier: "fleet_integration", quote: 7_500_000, billing: { status: "active" } }, "test");
  const op = await page("fleet@example.test");
  assert.match(op, /<h2 class="label">Gauss Argo<\/h2><p class="big">Included<\/p><p class="t">Ready to set up<\/p><p class="m">Included with your Gauss plan: nothing extra to pay\.<\/p>/);
  assert.doesNotMatch(op, /\$10|a month<|Start Gauss Argo/, "no price, no checkout");
  assert.match(await page("crew@example.test"), /<p class="m">For the Lightbound team\.<\/p>/, "staff without a plan");
  // A request is recorded once; nothing is paid or installed from here.
  for (const who of ["due@example.test", "visitor@example.test", "member@example.test"]) assert.equal((await send(e, await formPost(access, who, "/app/argo/setup"))).status, 403, who);
  assert.equal(await getAccount(e, "visitor@example.test"), null);
  assert.equal((await send(e, await formPost(access, "fleet@example.test", "/app/argo/setup"))).headers.get("location"), "/app/?argo=requested");
  const at = (await getAccount(e, "fleet@example.test")).argo.requestedAt;
  await send(e, await formPost(access, "fleet@example.test", "/app/argo/setup"));
  assert.equal((await getAccount(e, "fleet@example.test")).argo.requestedAt, at, "asked once");
  assert.match(await (await send(e, await as(access, "fleet@example.test", "/app/?argo=requested"))).text(), /We(&#39;|')ll email your Gauss Argo install link and setup steps\./);
  assert.match(await page("fleet@example.test"), /<p class="t">Setup requested<\/p>/);
  // Admins see who's waiting and mark the install link sent.
  const admin = await (await send(e, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(admin, /Gauss Argo setup requested by 1:/);
  assert.match(admin, /Argo: setup requested<\/span> <button class="btn ghost">Mark Argo setup sent<\/button>/);
  assert.equal((await send(e, await formPost(access, "fleet@example.test", "/app/admin/argo", { email: "fleet@example.test" }))).status, 403, "admins only");
  await send(e, await formPost(access, "boss@example.test", "/app/admin/argo", { email: "fleet@example.test" }));
  assert.ok((await getAccount(e, "fleet@example.test")).argo.sentAt);
  assert.match(await page("fleet@example.test"), /<p class="t">Setup sent<\/p>/);
  // The old list, checkout and product are gone.
  assert.equal((await send(e, post("/api/apply", { kind: "argo", name: "Ops", email: "ops@example.test" }))).status, 400);
  assert.notEqual((await send(e, await formPost(access, "fleet@example.test", "/app/argo/checkout"))).status, 303);
  const before = (await getAccount(e, "fleet@example.test")).billing;
  assert.equal(await applyEvent(e, { type: "customer.subscription.deleted", created: 2_000_000_000, data: { object: { id: "sub_x", status: "canceled", metadata: { email: "fleet@example.test", product: "argo" } } } }), "ignored: not a product we sell");
  assert.deepEqual((await getAccount(e, "fleet@example.test")).billing, before, "an old Argo event never touches the Gauss plan");
  // Old list entries are leads: "Mark handled" changes no account.
  const old = await saveApplication(e, { kind: "argo", name: "Kai", email: "kai@example.test", consent: true });
  assert.match(await (await send(e, await as(access, "boss@example.test", "/app/admin/"))).text(), /ARGO · EARLY-ACCESS LIST \(CLOSED\)[\s\S]*Mark handled/);
  await send(e, await formPost(access, "boss@example.test", "/app/admin/decide", { id: old.id, decision: "approve" }));
  assert.equal(await getAccount(e, "kai@example.test"), null);
});

test("education: university emails start straight away; students free for a year; staff checkout only once priced", async () => {
  for (const [e, ok] of [["a@ox.ac.uk", true], ["b@mit.edu", true], ["c@um.edu.my", true], ["d@student.unsw.edu.au", true], ["e@gmail.com", false], ["f@education.example.com", false], ["g@ac.evil.com", false], ["h@free.ac", false], ["i@kyoto-u.ac.jp", true], ["j@uni.edu.evil.com", false]])
    assert.equal(isAcademicEmail(e), ok, e);
  const { env, access } = await appEnv();
  const page = async (e) => (await send(e, new Request("https://lightbound.space/education/"))).text();
  assert.match(await page(env), /href="\/education\/apply\/">Register interest/, "off by default");
  const stripe = stripeMock();
  assert.equal((await withFetch(stripe, async () => send(env, await formPost(access, "kim@uni.ac.uk", "/app/edu/student", { student: "yes" })))).headers.get("location"), "/app/", "off: nothing starts");
  const open = { ...env, EDU_SALES: "open" };
  assert.match(await page(open), /<p class="price">Price TBC<\/p>/);
  assert.match(await page(open), /href="\/app\/\?edu=start">Start free/);
  const card = await (await send(open, await as(access, "kim@uni.ac.uk", "/app/"))).text();
  assert.match(card, /Start free as a student/);
  assert.match(card, /Staff and research: price TBC/);
  assert.equal((await send(open, await formPost(access, "kim@uni.ac.uk", "/app/edu/student", {}))).headers.get("location"), "/app/", "must confirm student status");
  assert.equal((await send(open, await formPost(access, "kim@uni.ac.uk", "/app/edu/student", { student: "yes" }))).headers.get("location"), "/app/?edu=student");
  const kim = await getAccount(open, "kim@uni.ac.uk");
  assert.deepEqual([kim.edu.plan, kim.edu.billing.status, kim.edu.billing.free], ["student", "paid", true]);
  assert.ok(Math.abs(Date.parse(kim.edu.billing.paidUntil) - (Date.now() + 365 * 86_400_000)) < 60_000, "a year at a time");
  assert.equal(billingStatus({ billing: kim.edu.billing }, Date.parse(kim.edu.billing.paidUntil) + 1000), "due", "renews with the same check");
  assert.match(await (await send(open, await as(access, "kim@uni.ac.uk", "/app/edu/"))).text(), /LAB_01[\s\S]*Storm levels from raw data/);
  assert.equal(stripe.calls.length, 0, "students never touch Stripe");
  // Not a university address: review first.
  assert.match(await (await send(open, await as(access, "sam@gmail.com", "/app/?edu=start"))).text(), /University email needed/);
  assert.equal((await send(open, await formPost(access, "sam@gmail.com", "/app/edu/student", { student: "yes" }))).headers.get("location"), "/app/");
  assert.equal((await send(open, await as(access, "sam@gmail.com", "/app/edu/"))).headers.get("location"), "/app/", "the classroom needs access");
  // Staff: no checkout while the price is TBC; once set, a monthly subscription on Education's own billing.
  assert.equal((await withFetch(stripe, async () => send(open, await formPost(access, "pat@uni.ac.uk", "/app/edu/checkout")))).headers.get("location"), "/app/");
  assert.equal(stripe.calls.length, 0);
  const priced = { ...open, EDU_STAFF_PRICE: "500" };
  assert.match(await page(priced), /<p class="price">\$5 a month<\/p>/);
  const go = await withFetch(stripe, async () => send(priced, await formPost(access, "pat@uni.ac.uk", "/app/edu/checkout")));
  assert.equal(go.headers.get("location"), "https://checkout.stripe.com/c/pay/cs_test_1");
  const body = stripe.calls.at(-1).body;
  assert.deepEqual([body.get("mode"), body.get("line_items[0][price_data][unit_amount]"), body.get("line_items[0][price_data][currency]"), body.get("line_items[0][price_data][recurring][interval]"), body.get("metadata[product]"), body.get("metadata[offer]")],
    ["subscription", "500", "usd", "month", "edu", "staff"]);
  assert.equal(body.get("success_url"), "https://lightbound.space/app/?edu=started");
  const t0 = Math.floor(Date.now() / 1000);
  assert.equal(await applyEvent(priced, { type: "checkout.session.completed", created: t0, data: { object: { id: "cs_test_1", mode: "subscription", customer: "cus_pat", subscription: "sub_edu", metadata: { email: "pat@uni.ac.uk", product: "edu", offer: "staff" } } } }), "edu checkout.session.completed -> active");
  const pat = await getAccount(priced, "pat@uni.ac.uk");
  assert.deepEqual([pat.edu.plan, pat.edu.billing.status, pat.edu.customer, pat.argo ?? null, pat.billing ?? null], ["staff", "active", "cus_pat", null, null]);
  assert.match(await (await send(priced, await as(access, "pat@uni.ac.uk", "/app/"))).text(), /Renews monthly\.[\s\S]*Open the classroom/);
});

test("education departments: a yearly quote from admin, an invoice with 30 days to pay, the classroom open meanwhile", async () => {
  const { env, access } = await appEnv();
  const res = await send(env, post("/api/apply", { kind: "edu", name: "Dr Lee", email: "lee@physics.example.org", institution: "Example University", eduRole: "Department or programme lead", course: "MSc Space Systems", seats: "21–100", note: "A module for 40 students.", consent: "yes" }));
  assert.equal(res.headers.get("location"), "/education/apply/?sent=1");
  assert.match(await (await send(env, new Request("https://lightbound.space/education/apply/?sent=1"))).text(), /Your request is with the Gauss for Education team/);
  const admin = await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(admin, /EDUCATION · Department or programme lead/);
  assert.match(admin, /Example University · Department or programme lead · MSc Space Systems · 21–100 \(people\)/);
  const [app] = await listApplications(env);
  assert.equal((await send(env, await formPost(access, "boss@example.test", "/app/admin/decide", { id: app.id, decision: "department", quote: "" }))).headers.get("location"), "/app/admin/?error=edu");
  await send(env, await formPost(access, "boss@example.test", "/app/admin/decide", { id: app.id, decision: "department", quote: "3000" }));
  let lee = await getAccount(env, "lee@physics.example.org");
  assert.deepEqual([lee.edu.plan, lee.edu.quote, lee.edu.billing.status, lee.org, lee.tier ?? null], ["department", 300_000, "due", "Example University", null]);
  assert.match(await (await send(env, await as(access, "lee@physics.example.org", "/app/"))).text(), /\$3,000 a year[\s\S]*Request the invoice/);
  const stripe = stripeMock();
  const inv = await withFetch(stripe, async () => send(env, await formPost(access, "lee@physics.example.org", "/app/edu/invoice")));
  assert.equal(inv.headers.get("location"), "/app/?invoice=sent");
  const item = stripe.calls.find((c) => c.url.endsWith("/v1/invoiceitems")).body;
  assert.deepEqual([item.get("amount"), item.get("currency"), item.get("description"), item.get("metadata[product]"), item.get("metadata[offer]")], ["300000", "usd", "Gauss for Education: department licence, 12 months", "edu", "department"]);
  lee = await getAccount(env, "lee@physics.example.org");
  assert.equal(lee.edu.billing.status, "invoice_open");
  assert.match(await (await send(env, await as(access, "lee@physics.example.org", "/app/edu/"))).text(), /Classroom\./, "open while the invoice is within its terms");
  const t0 = Math.floor(Date.now() / 1000);
  assert.equal(await applyEvent(env, { type: "invoice.paid", created: t0, data: { object: { id: "in_other", created: t0, metadata: { email: "lee@physics.example.org", product: "edu" } } } }), "ignored: not this account's invoice");
  assert.equal(await applyEvent(env, { type: "invoice.paid", created: t0, data: { object: { id: "in_1", created: t0, metadata: { email: "lee@physics.example.org", product: "edu", offer: "department" } } } }), "edu invoice.paid -> paid");
  lee = await getAccount(env, "lee@physics.example.org");
  assert.deepEqual([lee.edu.plan, lee.edu.billing.status, Date.parse(lee.edu.billing.paidUntil)], ["department", "paid", t0 * 1000 + 365 * 86_400_000]);
  assert.match(await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text(), /Education: department paid/);
});

test("workshops: a team's request is stored and listed for admin; marking it contacted creates no account", async () => {
  const { env, access } = await appEnv();
  const res = await send(env, post("/api/apply", { kind: "workshop", name: "Ana Example", email: "ana@example.test", org: "Example Space Ltd", topic: "A mix of the three", format: "Online", groupSize: "11–30", timeline: "Next quarter", note: "A leadership away day for our ops team.", consent: "yes" }));
  assert.equal(res.headers.get("location"), "/constellation/workshops/?sent=1");
  assert.match(await (await send(env, new Request("https://lightbound.space/constellation/workshops/?sent=1"))).text(), /Your workshop request is with the Constellation team/);
  const admin = await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(admin, /WORKSHOP · A mix of the three/);
  assert.match(admin, /Example Space Ltd · A mix of the three · Online · group: 11–30 · Next quarter/);
  const [app] = await listApplications(env);
  await send(env, await formPost(access, "boss@example.test", "/app/admin/decide", { id: app.id, decision: "approve" }));
  assert.equal((await listApplications(env))[0].status, "approved");
  assert.equal(await getAccount(env, "ana@example.test"), null, "no account or membership from a workshop request");
});

test("security: big bodies refused before reading; the Stripe key only ever goes to Stripe; sign-ins never create records", async () => {
  const { env, access } = await appEnv();
  const big = "x=" + "a".repeat(20 * 1024);
  const appPost = await send(env, await as(access, "member@example.test", "/app/prefs", { method: "POST", body: big, headers: { origin: "https://lightbound.space", "content-type": "application/x-www-form-urlencoded" } }));
  assert.equal(appPost.status, 413);
  assert.equal((await send(env, post("/api/apply", { kind: "constellation", message: "a".repeat(20 * 1024) }))).status, 413);
  const hook = await send(env, new Request("https://lightbound.space/api/stripe/webhook", { method: "POST", body: "{}", headers: { "content-length": String(600 * 1024) } }));
  assert.equal(hook.status, 413);
  // STRIPE_API_BASE is only for the local stand-in: anything else is ignored.
  const calls = [];
  const f = async (url) => { calls.push(String(url)); return Response.json({ url: "https://billing.stripe.com/p/session/x" }); };
  for (const base of ["https://evil.example/v1x/", "http://127.0.0.1.evil.example/", "http://10.0.0.5:8788/__stripe"])
    await createPortal({ ...env, STRIPE_API_BASE: base }, { email: "a@example.test", billing: { customer: "cus_1" } }, "https://lightbound.space", f);
  await createPortal({ ...env, STRIPE_API_BASE: "http://127.0.0.1:8788/__stripe" }, { email: "a@example.test", billing: { customer: "cus_1" } }, "https://lightbound.space", f);
  assert.deepEqual(calls.map((u) => new URL(u).origin), ["https://api.stripe.com", "https://api.stripe.com", "https://api.stripe.com", "http://127.0.0.1:8788"]);
  // Saving a time-zone preference never creates an account for someone who only signed in.
  await send(env, await formPost(access, "stranger@example.test", "/app/prefs", { tz: "Asia/Kuala_Lumpur" }));
  assert.equal(await getAccount(env, "stranger@example.test"), null);
});

test("security: Access key rotation is followed (once a minute at most); calendar files can't be broken into", async () => {
  const oldKey = await makeAccess({ kid: "old" });
  const newKey = await makeAccess({ kid: "new" });
  const jwk = (a) => JSON.parse(a.env.ACCESS_JWKS).keys[0];
  let served = [jwk(oldKey)];
  let fetches = 0;
  const certs = async () => { fetches++; return Response.json({ keys: served }); };
  const env = { ACCESS_TEAM_DOMAIN: oldKey.env.ACCESS_TEAM_DOMAIN, ACCESS_AUD: oldKey.env.ACCESS_AUD };
  const t = Date.now() + 10 * 3_600_000; // past any key cache left by other tests; tokens are signed for that time
  const req = async (a) => new Request("https://lightbound.space/app/", { headers: { "cf-access-jwt-assertion": await a.sign("a@example.test", { exp: Math.floor(t / 1000) + 7200 }) } });
  assert.deepEqual(await accessIdentity(await req(oldKey), env, { fetchImpl: certs, now: t }), { email: "a@example.test" });
  served = [jwk(oldKey), jwk(newKey)]; // Access rotates
  assert.deepEqual(await accessIdentity(await req(newKey), env, { fetchImpl: certs, now: t + 120_000 }), { email: "a@example.test" }, "unknown kid: refetch once");
  const before = fetches;
  assert.equal(await accessIdentity(await req(await makeAccess({ kid: "forged" })), env, { fetchImpl: certs, now: t + 150_000 }), null);
  assert.equal(fetches, before, "an unknown kid can't make us refetch more than once a minute");
  const ics = renderEventIcs({ uid: "call-x\r\nATTENDEE:evil", start: "2030-01-01T00:00:00.000Z", minutes: 60, summary: "Hi\rDTSTART:19700101T000000Z", description: "a\nb" });
  assert.match(ics, /^UID:call-xATTENDEEevil@lightbound\.uk\r$/m);
  assert.match(ics, /^SUMMARY:Hi\\nDTSTART:19700101T000000Z\r$/m, "a lone CR is escaped, not a new line");
  assert.equal(ics.match(/^DTSTART/gm).length, 1);
  assert.equal(SECURITY_HEADERS["Cross-Origin-Resource-Policy"], "same-site");
  assert.match(SECURITY_HEADERS["Permissions-Policy"], /payment=\(\), usb=\(\)/);
});

test("security: an oversized upstream feed is refused, and the last good data is kept", async () => {
  const env = { LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch(), now: RECORDED_AT });
  const huge = async () => new Response("x".repeat(3 * 1024 * 1024), { headers: { "content-type": "application/json" } });
  const r = await refreshFeeds(env, { fetchImpl: huge, now: RECORDED_AT + 200 * MIN });
  assert.match(r.launches, /response too large/);
  assert.match(r.events, /response too large/);
  assert.equal((await readFeed(env, "launches")).data.length, 10, "old data kept");
});

test("security review: checkout sessions reused, not multiplied; student year needs a university address; senders by /64; chunked uploads capped; dev keys local only", async () => {
  const { env, access } = await appEnv();
  const open = { ...env, EDU_SALES: "open", EDU_STAFF_PRICE: "500" };
  const stripe = stripeMock();
  const first = await withFetch(stripe, async () => send(open, await formPost(access, "solo@uni.ac.uk", "/app/edu/checkout")));
  const again = await withFetch(stripe, async () => send(open, await formPost(access, "solo@uni.ac.uk", "/app/edu/checkout")));
  assert.equal(again.headers.get("location"), first.headers.get("location"));
  assert.equal(stripe.calls.length, 1, "a second click reuses the open session");
  assert.equal((await getAccount(open, "solo@uni.ac.uk")).edu.checkout.id, "cs_test_1");
  // An approved department without a university address can't take the free student year.
  const edu = { ...env, EDU_SALES: "open" };
  await putAccount(edu, { email: "lee@physics.example.org", edu: { approvedAt: "2026-10-20T00:00:00.000Z", plan: "department", quote: 300_000, billing: { status: "due" } } }, "test");
  await putAccount(edu, { email: "dept@uni.ac.uk", edu: { approvedAt: "2026-10-20T00:00:00.000Z", plan: "department", quote: 300_000, billing: { status: "due" } } }, "test");
  for (const who of ["lee@physics.example.org", "dept@uni.ac.uk"]) {
    assert.equal((await send(edu, await formPost(access, who, "/app/edu/student", { student: "yes" }))).headers.get("location"), "/app/", who);
    assert.equal((await getAccount(edu, who)).edu.plan, "department");
  }
  // Rate limits count an IPv6 /64 as one sender (one host can hold the whole /64).
  assert.equal(senderOf("2001:db8:1:2:aaaa::1"), senderOf("2001:db8:1:2:bbbb:cccc:dddd:1"));
  assert.equal(senderOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.notEqual(senderOf("2001:db8:1:2::1"), senderOf("2001:db8:1:3::1"));
  assert.equal(senderOf("203.0.113.9"), "203.0.113.9");
  // A chunked upload with no Content-Length is still capped.
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode("x".repeat(1024))); c.close(); } });
  const chunked = new Request("https://lightbound.space/app/prefs", { method: "POST", body: stream, duplex: "half",
    headers: { origin: "https://lightbound.space", "content-type": "application/x-www-form-urlencoded", "cf-access-jwt-assertion": await access.sign("member@example.test") } });
  assert.equal((await send(env, chunked)).status, 413);
  // The dev signing key is honoured only for a *.local team domain.
  const leaked = { ...env, ACCESS_TEAM_DOMAIN: "lightbound.cloudflareaccess.com" };
  const certs = async () => Response.json({ keys: [] });
  const req = new Request("https://lightbound.space/app/", { headers: { "cf-access-jwt-assertion": await access.sign("boss@example.test", { iss: "https://lightbound.cloudflareaccess.com" }) } });
  assert.equal(await accessIdentity(req, leaked, { fetchImpl: certs, now: Date.now() + 20 * 3_600_000 }), null);
});

test("user cap: new self-serve sign-ups wait once USER_CAP accounts exist; existing accounts are never blocked", async () => {
  const { env, access } = await appEnv();
  const capped = { ...env, EDU_SALES: "open", USER_CAP: "2" };
  await putAccount(capped, { email: "one@example.test", community: "member" }, "test");
  await putAccount(capped, { email: "two@uni.ac.uk", community: "member" }, "test");
  assert.equal((await send(capped, await formPost(access, "four@uni.ac.uk", "/app/edu/student", { student: "yes" }))).headers.get("location"), "/app/?full=edu");
  assert.equal(await getAccount(capped, "four@uni.ac.uk"), null);
  assert.match(await (await send(capped, await as(access, "four@uni.ac.uk", "/app/?full=edu"))).text(), /We(&#39;|')re full for now\. Ask to join Gauss for Education/);
  assert.equal((await send(capped, await formPost(access, "two@uni.ac.uk", "/app/edu/student", { student: "yes" }))).headers.get("location"), "/app/?edu=student");
  assert.match(await (await send(capped, await as(access, "boss@example.test", "/app/admin/"))).text(), /Accounts \(2 of 2\)/);
  assert.match(await (await send(capped, await as(access, "five@uni.ac.uk", "/app/"))).text(), /Starting means you agree to the <a href="\/terms\/">terms<\/a>/);
});

test("support: Constellation shows a Support link only once a Stripe Payment Link is set", async () => {
  const { env, access } = await appEnv();
  const page = async (e) => (await send(e, new Request("https://lightbound.space/constellation/"))).text();
  assert.doesNotMatch(await page(env), /Support Constellation/, "hidden while unset");
  assert.doesNotMatch(await page({ ...env, SUPPORT_URL: "https://evil.example/pay" }), /Support Constellation/, "only Stripe Payment Links");
  const set = { ...env, SUPPORT_URL: "https://buy.stripe.com/test_00abc123" };
  const html = await page(set);
  assert.match(html, /<a class="btn ghost" href="https:\/\/buy\.stripe\.com\/test_00abc123" rel="noopener">Support Constellation<\/a>/);
  assert.match(html, /optional and changes nothing about membership/);
  assert.doesNotMatch(html, /donat/i, "a contribution to a company, not a charity donation");
  await putAccount(set, { email: "member@example.test", community: "member" }, "test");
  assert.match(await (await send(set, await as(access, "member@example.test", "/app/"))).text(), /Support Constellation<\/a> \(optional\)/);
});

test("admin: Constellation invitations are free memberships with a draft email, never sent automatically", async () => {
  const { env, access } = await appEnv();
  const res = await send(env, await formPost(access, "boss@example.test", "/app/admin/invite", { email: "Grace@Example.test", name: "Grace" }));
  const to = res.headers.get("location");
  assert.match(to, /^\/app\/admin\/\?invited=[0-9a-f-]{36}$/, "a one-time token, never the email, in the URL");
  const acct = await getAccount(env, "grace@example.test");
  assert.deepEqual([acct.community, acct.tier ?? null, acct.quote ?? null], ["member", null, null]);
  const page = await (await send(env, await as(access, "boss@example.test", to))).text();
  assert.doesNotMatch(await (await send(env, await as(access, "boss@example.test", "/app/admin/?invited=grace%40example.test"))).text(), /is now a Constellation member/, "an email in the URL does nothing");
  assert.match(page, /href="mailto:grace%40example\.test\?subject=Your%20invitation%20to%20Constellation&amp;body=/);
  assert.match(page, /nothing is sent automatically/);
});

test("admin: accounts can be set, re-quoted (back to payment due) and removed", async () => {
  const { env, access } = await appEnv();
  const form = async (body) => send(env, await formPost(access, "boss@example.test", "/app/admin/account", body));
  await form({ email: "Lead@Example.test", tier: "pilot", quote: "30000", community: "member", invoice: "yes", action: "save" });
  let a = await getAccount(env, "lead@example.test");
  assert.deepEqual([a.tier, a.quote, a.billing.status, a.community, a.invoice], ["pilot", 3_000_000, "due", "member", true]);
  assert.match(await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text(), /name="invoice" value="yes" checked> Allow invoice/);
  await putAccount(env, { ...a, billing: { status: "paid", customer: "cus_9", invoice: "in_9", paidUntil: "2027-01-01T00:00:00.000Z" } }, "stripe");
  await form({ email: "lead@example.test", tier: "fleet_integration", quote: "90000", action: "save" });
  a = await getAccount(env, "lead@example.test");
  assert.deepEqual([a.tier, a.billing.status, a.billing.customer], ["fleet_integration", "due", "cus_9"], "new plan: payment due, Stripe customer kept");
  assert.deepEqual([a.billing.invoice, a.billing.paidUntil, a.invoice], [null, null, false], "earlier invoice and paid year dropped; invoicing off unless ticked");
  await form({ email: "lead@example.test", tier: "mission_integration", quote: "", action: "save" });
  assert.equal((await getAccount(env, "lead@example.test")).billing.status, "invoiced");
  await form({ email: "lead@example.test", tier: "bogus", action: "save" });
  assert.equal((await getAccount(env, "lead@example.test")).tier, null, "unknown plans are dropped");
  await form({ email: "lead@example.test", action: "delete" });
  assert.equal(await getAccount(env, "lead@example.test"), null);
  assert.equal((await saveApplication(env, { kind: "constellation", name: "A", email: "a@example.test" })).status, "new");
});

// ---- Constellation group calls and the time-zone planner ----
test("time zones: offsets follow daylight saving; wall-clock times convert to UTC in either direction", () => {
  const H = 3_600_000;
  assert.equal(tzOffset(Date.parse("2026-07-01T12:00:00Z"), "Europe/London"), H, "BST");
  assert.equal(tzOffset(Date.parse("2026-12-01T12:00:00Z"), "Europe/London"), 0, "GMT");
  assert.equal(tzOffset(Date.parse("2026-12-01T12:00:00Z"), "Asia/Kuala_Lumpur"), 8 * H);
  assert.equal(new Date(zonedToUtc("2026-07-01T13:00", "Europe/London")).toISOString(), "2026-07-01T12:00:00.000Z");
  assert.equal(new Date(zonedToUtc("2026-10-23T20:00", "Asia/Kuala_Lumpur")).toISOString(), "2026-10-23T12:00:00.000Z");
  assert.equal(new Date(zonedToUtc("2026-11-02T09:00", "America/New_York")).toISOString(), "2026-11-02T14:00:00.000Z", "after US clocks change");
  assert.equal(zonedToUtc("2026-07-01T13:00", "Mars/Olympus"), null, "unknown zone");
  assert.equal(zonedToUtc("tomorrow", "Europe/London"), null);
  assert.match(formatIn(Date.parse("2026-10-23T12:00:00Z"), "Asia/Kuala_Lumpur"), /23 Oct, 20:00$/);
});

test("planner: finds the hours that suit everyone, and a picked hour shows in every zone with a calendar file", () => {
  const html = renderPlanner({ zones: ["Europe/London", "Asia/Kuala_Lumpur"], date: "2026-10-23", at: 9 });
  assert.match(html, /Everyone is within 08:00–20:00 local time at 07:00, 08:00, 09:00, 10:00, 11:00 UTC\./);
  assert.match(html, /<b>London<\/b> [A-Za-z]{3} 23 Oct, 10:00/);
  assert.match(html, /<b>Kuala Lumpur<\/b> [A-Za-z]{3} 23 Oct, 17:00/);
  assert.match(html, /href="\/api\/call\.ics\?start=2026-10-23T09%3A00%3A00\.000Z"/);
  const none = renderPlanner({ zones: ["Pacific/Auckland", "Europe/London", "America/Los_Angeles"], date: "2026-10-23", at: null });
  assert.match(none, /No hour suits everyone\. Best: 2 of 3 zones/);
});

test("time zones: offsets are named, half-hour zones and zones behind UTC included, and follow the clock changes", () => {
  const at = (iso) => Date.parse(iso);
  assert.equal(offsetLabel(at("2026-11-22T12:00:00Z"), "Asia/Kuala_Lumpur"), "UTC+8", "ahead of UTC");
  assert.equal(offsetLabel(at("2026-11-22T12:00:00Z"), "America/New_York"), "UTC−5", "behind UTC");
  assert.equal(offsetLabel(at("2026-11-22T12:00:00Z"), "Asia/Kolkata"), "UTC+5:30", "half-hour zone");
  assert.equal(offsetLabel(at("2026-11-22T12:00:00Z"), "UTC"), "UTC+0");
  // The week Europe's clocks go back (Sunday 25 October 2026, 01:00 UTC): the same UTC hour is an hour earlier locally.
  assert.equal(offsetLabel(at("2026-10-24T09:00:00Z"), "Europe/London"), "UTC+1");
  assert.equal(offsetLabel(at("2026-10-25T00:59:00Z"), "Europe/London"), "UTC+1", "last minute of summer time");
  assert.equal(offsetLabel(at("2026-10-25T01:00:00Z"), "Europe/London"), "UTC+0", "first minute of winter time");
  assert.equal(wallClock(at("2026-10-24T09:00:00Z"), "Europe/London").hour, 10);
  assert.equal(wallClock(at("2026-10-31T09:00:00Z"), "Europe/London").hour, 9);
  // The US changes a week later (1 November 2026), so that week New York is 4, then 5, hours behind.
  assert.equal(offsetLabel(at("2026-10-31T09:00:00Z"), "America/New_York"), "UTC−4");
  assert.equal(offsetLabel(at("2026-11-01T09:00:00Z"), "America/New_York"), "UTC−5");
  // The date rolls over midnight in both directions; minutes survive in a half-hour zone.
  assert.deepEqual(wallClock(at("2026-11-21T19:00:00Z"), "Asia/Kolkata"), { year: 2026, month: 10, day: 22, weekday: 0, hour: 0, minute: 30 });
  assert.deepEqual(wallClock(at("2026-12-31T20:00:00Z"), "Asia/Kuala_Lumpur"), { year: 2027, month: 0, day: 1, weekday: 5, hour: 4, minute: 0 }, "into the next year");
  assert.deepEqual(wallClock(at("2026-11-22T02:00:00Z"), "America/Los_Angeles"), { year: 2026, month: 10, day: 21, weekday: 6, hour: 18, minute: 0 }, "back a day");
  assert.deepEqual([6, 7, 21, 22, 23, 0].map(isUnsocial), [true, false, false, true, true, true], "before 07:00 and from 22:00");
  const zone = (q) => pickedZone(new URL(`https://lightbound.space/constellation/${q}`));
  assert.equal(zone("?tz=Asia/Kolkata"), "Asia/Kolkata");
  for (const q of ["", "?tz=", "?tz=Mars/Olympus", "?tz=%3Cscript%3E", "?tz=constructor"]) assert.equal(zone(q), "UTC", q);
});

test("events: with no zone picked every time says UTC; with one, the zone's own date and time lead and UTC stays beside it", () => {
  const ev = [
    { title: "Evening call", start: "2026-11-21T19:00:00.000Z", end: "2026-11-21T20:00:00.000Z", url: "https://luma.com/evening01" },
    { title: "Half past", start: "2026-11-28T12:30:00.000Z", end: "2026-11-28T13:30:00.000Z", url: "https://luma.com/halfpast2" },
  ];
  const now = Date.parse("2026-11-18T00:00:00Z");
  const rec = { data: ev, fetchedAt: new Date(now).toISOString() };
  // The fallback (no zone picked, an unknown zone, or the offline page): UTC, named on every time. Never a bare time.
  for (const html of [renderEvents(rec, now), renderEvents(rec, now, "UTC"), renderEvents(rec, now, "Mars/Olympus")]) {
    const times = [...html.matchAll(/<time datetime="[^"]+">([\s\S]*?)<\/time>/g)].map((m) => m[1]);
    assert.equal(times.length, 2);
    for (const t of times) assert.match(t, /^<b>[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d{4}<\/b><span>\d{2}:\d{2} UTC<\/span>$/);
    assert.match(html, /times UTC; venues and local times are on each event page\./);
    assert.match(html, /<option value="UTC" selected>UTC<\/option>/);
  }
  const kl = renderEvents(rec, now, "Asia/Kuala_Lumpur");
  assert.match(kl, /<time datetime="2026-11-21T19:00:00.000Z"><b>Sun 22 Nov 2026<\/b><span>03:00 in Kuala Lumpur \(UTC\+8\)<\/span><span>Sat 21 Nov, 19:00 UTC<\/span><\/time>/, "the day is the day in the zone");
  assert.match(kl, /times in Kuala Lumpur, daylight saving included, and UTC; venues are on each event page\./);
  assert.match(kl, /<option value="Asia\/Kuala_Lumpur" selected>Kuala Lumpur \(UTC\+8\)<\/option>/);
  const india = renderEvents(rec, now, "Asia/Kolkata");
  assert.match(india, /<b>Sun 22 Nov 2026<\/b><span>00:30 in India \(UTC\+5:30\)<\/span><span>Sat 21 Nov, 19:00 UTC<\/span>/);
  assert.match(india, /<b>Sat 28 Nov 2026<\/b><span>18:00 in India \(UTC\+5:30\)<\/span><span>Sat 28 Nov, 12:30 UTC<\/span>/);
  assert.match(renderEvents(rec, now, "America/Los_Angeles"), /<b>Sat 21 Nov 2026<\/b><span>11:00 in Los Angeles \(UTC−8\)<\/span>/);
  // Either side of a clock change the same UTC hour lands on a different local hour, and the offset shown follows it.
  const dst = { data: [{ ...ev[0], start: "2026-10-24T09:00:00.000Z", end: "2026-10-24T10:00:00.000Z" }, { ...ev[1], start: "2026-10-31T09:00:00.000Z", end: "2026-10-31T10:00:00.000Z" }] };
  const london = renderEvents(dst, Date.parse("2026-10-20T00:00:00Z"), "Europe/London");
  assert.match(london, /<b>Sat 24 Oct 2026<\/b><span>10:00 in London \(UTC\+1\)<\/span>/);
  assert.match(london, /<b>Sat 31 Oct 2026<\/b><span>09:00 in London \(UTC\+0\)<\/span>/);
  // The picker is a plain form to our own page: no script, one labelled control, every option an allowlisted zone.
  const picker = zonePicker("UTC", now);
  assert.match(picker, /^<form class="inline tz-pick" method="get" action="\/constellation\/#events"><label for="ev-tz">Show times in<\/label><select id="ev-tz" name="tz">/);
  assert.match(picker, /<option value="Asia\/Kolkata">India \(UTC\+5:30\)<\/option>/);
  assert.doesNotMatch(kl + picker, /<script|onchange|javascript:/i);
  assert.doesNotMatch(renderEvents({ data: [] }, now, "Asia/Kolkata"), /<form/, "no picker with nothing to show");
});

test("events route: ?tz= is allowlisted, works in both releases, and the page stays script-free", async () => {
  const { env: full } = await appEnv();
  const start = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 11) + "19:00:00.000Z";
  await full.LIVE.put(FEEDS.events.key, JSON.stringify({ fetchedAt: new Date().toISOString(), data: [{ title: "Evening call", start, end: start.replace("T19", "T20"), url: "https://luma.com/evening01" }] }));
  for (const RELEASE of ["public", "full"]) {
    const get = async (q) => (await send({ ...full, RELEASE }, new Request(`https://lightbound.space/constellation/${q}`))).text();
    const plain = await get("");
    assert.match(plain, /<span>19:00 UTC<\/span><\/time><a href="https:\/\/luma\.com\/evening01"/, RELEASE);
    const india = await get("?tz=Asia/Kolkata");
    assert.match(india, /<span>00:30 in India \(UTC\+5:30\)<\/span><span>[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}, 19:00 UTC<\/span>/, RELEASE);
    const odd = await get("?tz=%22%3E%3Cscript%3Ealert(1)%3C/script%3E");
    assert.match(odd, /<span>19:00 UTC<\/span>/, "an unknown zone falls back to UTC");
    for (const page of [plain, india, odd]) assert.doesNotMatch(page, /<script|alert\(1\)/);
  }
});

test("planner: a picked hour names each zone's offset and says, in words, where it is an unsocial hour", () => {
  const html = renderPlanner({ zones: ["Europe/London", "Asia/Kolkata", "Pacific/Auckland"], date: "2026-11-21", at: 9 });
  assert.match(html, /<li><b>London<\/b> [A-Za-z]{3} 21 Nov, 09:00 \(UTC\+0\)<\/li>/);
  assert.match(html, /<li><b>India<\/b> [A-Za-z]{3} 21 Nov, 14:30 \(UTC\+5:30\)<\/li>/);
  assert.match(html, /<li><b>Auckland<\/b> [A-Za-z]{3} 21 Nov, 22:00 \(UTC\+13\) <span>Unsocial hour<\/span><\/li>/);
  assert.match(html, /<p class="m">Unsocial hour \(22:00–07:00 local\) for 1 of 3: Auckland\.<\/p>/);
  assert.match(html, /Dim with a dotted underline: unsocial hours, 22:00–07:00\./);
  assert.doesNotMatch(renderPlanner({ zones: ["Europe/London", "Asia/Kolkata"], date: "2026-11-21", at: 9 }), /unsocial hour[<\s]/i, "no note when nobody is up late");
});

test("planner routes: the page reads its query safely; the calendar endpoint takes only a start time", async () => {
  const { env } = await appEnv();
  const page = await (await send(env, new Request("https://lightbound.space/constellation/time/?z=Europe/London&z=Asia/Kuala_Lumpur&z=%3Cscript%3E&date=2026-10-23&at=9"))).text();
  assert.match(page, /Everyone is within/);
  assert.doesNotMatch(page, /<script>/);
  const ics = await send(env, new Request(`https://lightbound.space/api/call.ics?start=${new Date(Date.now() + 86_400_000).toISOString()}`));
  assert.equal(ics.status, 200);
  assert.match(await ics.text(), /SUMMARY:Constellation group call/);
  assert.equal((await send(env, new Request("https://lightbound.space/api/call.ics?start=nonsense"))).status, 400);
  assert.equal((await send(env, new Request("https://lightbound.space/api/call.ics?start=2099-01-01T00:00:00Z"))).status, 400);
});

test("group calls: admins schedule; members book within capacity; the link shows only once booked", async () => {
  const { env, access } = await appEnv();
  for (const e of ["m1@example.test", "m2@example.test", "m3@example.test"]) await putAccount(env, { email: e, community: "member" }, "test");
  await putAccount(env, { email: "customer@example.test", tier: "pilot" }, "test");
  const day = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const made = await send(env, await formPost(access, "boss@example.test", "/app/admin/calls",
    { action: "create", title: "Members' call", start: `${day}T13:00`, zone: "Asia/Kuala_Lumpur", minutes: "60", capacity: "2", link: "https://meet.example.test/c", notes: "Agenda" }));
  assert.equal(made.status, 303);
  const [call] = await listCalls(env);
  assert.equal(call.start, new Date(zonedToUtc(`${day}T13:00`, "Asia/Kuala_Lumpur")).toISOString());
  assert.equal((await send(env, await formPost(access, "m1@example.test", "/app/admin/calls", { action: "create", title: "x", start: `${day}T13:00`, zone: "UTC" }))).status, 403, "members cannot schedule");
  assert.equal((await send(env, await formPost(access, "boss@example.test", "/app/admin/calls", { action: "create", title: "Past", start: "2020-01-01T10:00", zone: "UTC" }))).headers.get("location"), "/app/admin/?error=call#calls");

  const before = await (await send(env, await as(access, "m1@example.test", "/app/"))).text();
  assert.match(before, /Members&#39; call/);
  assert.doesNotMatch(before, /meet\.example\.test/, "no link before booking");
  const book = async (email, want = "yes") => (await send(env, await formPost(access, email, "/app/calls/rsvp", { id: call.id, want }))).headers.get("location");
  assert.equal(await book("m1@example.test"), "/app/?call=booked#calls-h");
  assert.equal(await book("m2@example.test"), "/app/?call=booked#calls-h");
  assert.equal(await book("m3@example.test"), "/app/?call=full#calls-h", "capacity 2");
  assert.equal((await send(env, await formPost(access, "customer@example.test", "/app/calls/rsvp", { id: call.id, want: "yes" }))).status, 403, "calls are for members");
  const after = await (await send(env, await as(access, "m1@example.test", "/app/?call=booked"))).text();
  assert.match(after, /Join: <a href="https:\/\/meet\.example\.test\/c"/);
  assert.match(after, /You&#39;re booked/);
  const icsBooked = await (await send(env, await as(access, "m1@example.test", `/app/calls/${call.id}.ics`))).text();
  assert.match(icsBooked, /Join: https:\/\/meet\.example\.test\/c/);
  const icsNot = await (await send(env, await as(access, "m3@example.test", `/app/calls/${call.id}.ics`))).text();
  assert.doesNotMatch(icsNot, /meet\.example\.test/, "no link in the calendar file without a booking");
  assert.equal(await book("m1@example.test", "no"), "/app/?call=cancelled#calls-h");
  assert.equal(await book("m3@example.test"), "/app/?call=booked#calls-h", "a cancelled seat frees up");
  const admin = await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(admin, /href="mailto:\?bcc=m1%40example\.test,m2%40example\.test,m3%40example\.test&amp;subject=Constellation%20call%3A%20Members&#39;%20call&amp;body=/, "a draft to all members, Bcc");
  assert.match(admin, /Draft an email to 3 members/);
  assert.match(admin, /href="https:\/\/wa\.me\/\?text=Constellation%20group%20call/);
  assert.doesNotMatch(decodeURIComponent(admin.match(/wa\.me\/\?text=([^"]+)/)[1]), /meet\.example\.test|customer@/, "announcements never carry the call link or non-members");
});

test("group calls: each member sees times in their own zone", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "kl@example.test", community: "member" }, "test");
  await saveCall(env, { title: "Call", start: "2030-01-10T12:00:00.000Z", minutes: 60, capacity: 10, link: "", notes: "" });
  assert.equal((await send(env, await formPost(access, "kl@example.test", "/app/prefs", { tz: "Asia/Kuala_Lumpur" }))).status, 303);
  const page = await (await send(env, await as(access, "kl@example.test", "/app/"))).text();
  assert.match(page, /<b>[A-Za-z]{3} 10 Jan, 20:00<\/b><span>Kuala Lumpur · [A-Za-z]{3} 10 Jan, 12:00 UTC · 60 min/);
  await send(env, await formPost(access, "kl@example.test", "/app/prefs", { tz: "Not/AZone" }));
  assert.equal((await getAccount(env, "kl@example.test")).tz, "Asia/Kuala_Lumpur", "unknown zones ignored");
});
// ---- Members' opportunities and staff ----
test("opportunities: each feed keeps titles, dates and official https links only", () => {
  const now = RECORDED_AT;
  const news = normaliseNews(newsJson(now));
  assert.deepEqual(news.map((n) => n.url), ["https://news.example.test/leo-seed", "https://news.example.test/lunar-challenge"], "no javascript: links");
  assert.deepEqual(Object.keys(news[0]).sort(), ["at", "site", "title", "url"], "no article text");
  assert.throws(() => normaliseNews({}), /no results array/);
  const ukri = normaliseUkri(ukriXml(now), null, now);
  assert.deepEqual(ukri.map((i) => i.title), ["Example: satellite data for flood resilience"], "near space, recent, on ukri.org");
  assert.equal(ukri[0].summary, "UK businesses and start-ups can apply for a share of up to £1 million to use Earth observation data.", "entities decoded, council badge dropped");
  assert.equal(ukri[0].funder, "Innovate UK");
  const kept = normaliseUkri(ukriXml(now).replace(/<item>[\s\S]*<\/item>/, ""), ukri, now + 86_400_000);
  assert.equal(kept.length, 1, "a call stays listed after the feed moves on");
  assert.equal(normaliseUkri(ukriXml(now).replace(/<item>[\s\S]*<\/item>/, ""), ukri, now + 70 * 86_400_000).length, 0, "...for up to 60 days");
  assert.throws(() => normaliseUkri("<html></html>"), /not an RSS feed/);
  const uksa = normaliseUksa(uksaAtom(now), null, now);
  assert.deepEqual(uksa.map((i) => [i.kind, i.title]), [["Guidance", "Example student hackathon call"]], "calls only, document type split off");
  assert.throws(() => normaliseUksa("<rss></rss>"), /not an Atom feed/);
});

test("opportunities: the tracker's published CSV tab, read loosely and safely", () => {
  assert.deepEqual(parseCsv('a,"b ""q"", c"\r\n1,"two\nlines"\n'), [["a", 'b "q", c'], ["1", "two\nlines"]]);
  const rows = normaliseProgrammes(programmesCsv(RECORDED_AT));
  assert.deepEqual(rows.map((r) => r.name), ["Example Space Accelerator", "Example Student Hackathon", "Example Business Incubation Centre", "Example closed grant"], "rows without an https link dropped");
  assert.equal(rows[0].amount, "Up to $100,000");
  assert.equal(rows[0].eligibility, 'Early-stage space startups, "seed" or earlier');
  assert.equal(rows[0].funder, "Example Ventures", "the tracker's 'Organiser' column");
  assert.equal(rows[2].deadline, "rolling");
  const dated = (d) => normaliseProgrammes(`Programme,Deadline,Official URL\nX,${d},https://x.example.test/`)[0].deadline;
  assert.equal(dated("1 Nov 2026"), "2026-11-01", "the tracker's own date format");
  assert.equal(dated("2026-11-04"), "2026-11-04");
  assert.equal(dated("04/11/2026"), null, "slashed dates mean different days in the UK and US");
  assert.throws(() => normaliseProgrammes("<!doctype html><html>Sign in</html>"), /not CSV/);
  assert.throws(() => normaliseProgrammes("Owner,Status\nJosh,Open"), /needs a Name and a Link column/);
  assert.equal(programmesUrl({ PROGRAMMES_CSV_URL: PROGRAMMES_URL }), PROGRAMMES_URL);
  for (const bad of ["https://evil.example/pub?output=csv", "http://docs.google.com/spreadsheets/d/e/2PACX-example-public-programmes-tab/pub?output=csv",
    "https://docs.google.com/spreadsheets/d/1pawQ4Ttjd2G83STu30XXHFaRcfBe-TgzyKgLdQGdYxE/edit", "https://docs.google.com/spreadsheets/d/e/2PACX-example-public-programmes-tab/pub?output=html"]) {
    assert.equal(programmesUrl({ PROGRAMMES_CSV_URL: bad }), "", bad);
  }
});

test("opportunities: the programme feed waits for its setting, and health says so", async () => {
  const env = { ASSETS, LIVE: memoryKV(), DATA: memoryKV(), RELEASE: "full" };
  const f = makeFetch({}, { shiftTo: Date.now() });
  assert.equal((await refreshFeeds(env, { fetchImpl: f })).programmes, "not configured");
  assert.ok(!f.calls.includes("programmes"));
  const health = await (await send(env, new Request("https://lightbound.space/api/health"))).json();
  assert.equal(health.ok, true, "optional feeds never fail health");
  assert.deepEqual(health.feeds.programmes, { state: "not configured" });
  assert.equal(health.feeds.news.state, "live", "health reads the members' feeds too");
  const set = { ...env, PROGRAMMES_CSV_URL: PROGRAMMES_URL };
  assert.equal((await refreshFeeds(set, { fetchImpl: f, force: true })).programmes, "updated");
  assert.equal((await readFeed(set, "programmes")).data.length, 4);
});

test("opportunities: a reply without a length still can't exceed the 2 MB cap", async () => {
  const env = { LIVE: memoryKV(), DATA: memoryKV(), RELEASE: "full" };
  const big = async (url) => String(url).includes("spaceflightnewsapi")
    ? new Response(new ReadableStream({ start(c) { for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } }))
    : makeFetch()(url);
  const r = await refreshFeeds(env, { fetchImpl: big, now: RECORDED_AT });
  assert.equal(r.news, "failed: api.spaceflightnewsapi.net response too large");
});

test("opportunities: matching is keyword rules a member can see and change", () => {
  assert.deepEqual(tagsOf("PhD student building AI for Earth observation; I want to start a company"), ["student", "research", "founder", "eo", "ai"]);
  assert.deepEqual(interestsFor({ interests: ["eo", "nope"] }, { kind: "constellation", role: "student" }), { tags: ["eo"], from: "saved" }, "saved interests win; unknown tags dropped");
  assert.deepEqual(interestsFor({}, { kind: "gauss", message: "student" }), { tags: [], from: "none" }, "only a Constellation application suggests interests");
  const now = RECORDED_AT;
  const items = collect({ programmes: normaliseProgrammes(programmesCsv(now)), ukri: normaliseUkri(ukriXml(now), null, now), uksa: normaliseUksa(uksaAtom(now), null, now) }, now);
  assert.ok(!items.some((i) => i.title === "Example closed grant"), "closed programmes are hidden");
  const founder = rank(items, ["founder"]);
  assert.deepEqual(founder.slice(0, 2).map((i) => i.title), ["Example Space Accelerator", "Example Business Incubation Centre"], "accelerators and incubators suit founders; nearest deadline first");
  assert.equal(rank(items, ["student"])[0].title, "Example Student Hackathon");
  assert.deepEqual(rank(items, []), [], "no interests, no matches");
});

test("opportunities: members see matches suggested from their application and can save their own", async () => {
  const { env, access } = await appEnv();
  const e = { ...env, PROGRAMMES_CSV_URL: PROGRAMMES_URL };
  await refreshFeeds(e, { fetchImpl: makeFetch({}, { shiftTo: Date.now() }) });
  await saveApplication(e, { kind: "constellation", name: "Ada", email: "ada@example.test", role: "PhD student", message: "I build AI tools for Earth observation data, privately noted.", consent: true });
  await putAccount(e, { email: "ada@example.test", community: "member" }, "test");
  const page = async (who) => (await send(e, await as(access, who, "/app/"))).text();
  let html = await page("ada@example.test");
  assert.match(html, /<h2 id="opps-h">Opportunities for you<\/h2>/);
  assert.match(html, /Suggested from your application/);
  assert.match(html, /<h3 class="label">Matched for you<\/h3><ol class="opp-list"><li class="opp">[\s\S]*Example Student Hackathon[\s\S]*Matches: Students/);
  assert.match(html, /<input type="checkbox" name="interest" value="student" checked>/);
  assert.match(html, /href="https:\/\/news\.example\.test\/leo-seed" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /privately noted|Example closed grant/, "the application text is never shown; closed programmes hidden");
  const save = async (who, tags) => send(e, await formPost(access, who, "/app/prefs", [["what", "interests"], ...tags.map((t) => ["interest", t])]));
  const res = await save("ada@example.test", ["founder", "admin"]);
  assert.equal(res.headers.get("location"), "/app/#opps-h");
  assert.deepEqual((await getAccount(e, "ada@example.test")).interests, ["founder"], "only known tags are kept");
  html = await page("ada@example.test");
  assert.match(html, /Your saved interests/);
  assert.match(html, /Matched for you<\/h3><ol class="opp-list"><li class="opp">[\s\S]*?Example Space Accelerator[\s\S]*?Matches: Founders and startups/);
  await save("ada@example.test", []);
  assert.deepEqual((await getAccount(e, "ada@example.test")).interests, [], "choosing none is kept, not re-suggested");
  assert.match(await page("ada@example.test"), /Choose what you work on to see matches|Your saved interests/);
  assert.equal((await save("visitor@example.test", ["eo"])).status, 403, "members only");
  assert.equal(await getAccount(e, "visitor@example.test"), null);
  assert.doesNotMatch(await page("visitor@example.test"), /Opportunities for you/, "not shown to non-members");
});

test("staff: the operations and training card is for STAFF_EMAILS and admins, with an https OPS_URL only", async () => {
  const { env, access } = await appEnv();
  const e = { ...env, STAFF_EMAILS: "Team@Example.test, crew@example.test", OPS_URL: "https://ops.example.test/" };
  assert.equal(isStaff(e, "team@example.test"), true);
  assert.equal(isStaff(e, "boss@example.test"), true, "admins count as staff");
  assert.equal(isStaff(e, "visitor@example.test"), false);
  assert.equal(isStaff({ ...e, STAFF_EMAILS: "" }, "team@example.test"), false);
  const page = async (env2, who) => (await send(env2, await as(access, who, "/app/"))).text();
  const html = await page(e, "crew@example.test");
  assert.match(html, /<h2 class="label">Staff<\/h2><p class="big">Operations and training<\/p>/);
  assert.match(html, /<a href="https:\/\/ops\.example\.test\/" rel="noopener">Open operations and training<\/a>/);
  assert.doesNotMatch(html, /This account has no Gauss plan yet/, "staff aren't told to buy a plan");
  assert.doesNotMatch(await page(e, "visitor@example.test"), /Operations and training/);
  assert.doesNotMatch(await page({ ...e, OPS_URL: "javascript:alert(1)" }, "crew@example.test"), /Operations and training/, "https only");
  assert.doesNotMatch(await page({ ...e, OPS_URL: "" }, "crew@example.test"), /Operations and training/, "hidden until set");
});

test("group calls: a member's page reads one cached index, not a KV list per call; the index heals itself", async () => {
  const base = memoryKV();
  let lists = 0;
  const DATA = { ...base, get: base.get.bind(base), put: base.put.bind(base), delete: base.delete.bind(base), list: (o) => (lists++, base.list(o)) };
  const env = { DATA };
  const t0 = Date.now(); // the KV fixture expires keys on the real clock, so a fixed date rots
  const a = await saveCall(env, { title: "Call A", start: new Date(t0 + 86_400_000).toISOString(), minutes: 60, capacity: 2, link: "" });
  await saveCall(env, { title: "Call B", start: new Date(t0 + 2 * 86_400_000).toISOString(), minutes: 60, capacity: 2, link: "" });
  assert.equal((await listCalls(env, t0)).length, 2, "first read builds the index");
  lists = 0;
  for (let i = 0; i < 5; i++) await listCalls(env, t0 + i * 60_000);
  assert.equal(lists, 0, "fresh index: no lists at all");
  assert.equal(await rsvp(env, a.id, "m@example.test", true, t0), "booked");
  assert.deepEqual((await listCalls(env, t0 + 60_000)).find((c) => c.id === a.id).rsvps, ["m@example.test"], "a booking shows at once");
  await DATA.put(`rsvp:${a.id}:lost@example.test`, "1"); // a write whose index patch was lost
  assert.equal((await listCalls(env, t0 + 5 * 60_000)).find((c) => c.id === a.id).rsvps.length, 1);
  assert.equal((await listCalls(env, t0 + 11 * 60_000)).find((c) => c.id === a.id).rsvps.length, 2, "rebuilt from the keys after 10 minutes");
  assert.equal(await rsvp(env, a.id, "third@example.test", true, t0), "full", "capacity is checked against the keys, not the cache");
});

test("launches: when LL2 is rate-limited the free RocketLaunch.Live list keeps the page live, credited; LL2 wins when back", async () => {
  const env = { LIVE: memoryKV() };
  const limited = makeFetch({ launches: 429 });
  const r = await refreshFeeds(env, { fetchImpl: limited, now: RECORDED_AT });
  assert.equal(r.launches, "updated", "the fallback filled the feed");
  assert.deepEqual(limited.calls.filter((c) => c.startsWith("launches")), ["launches", "launchesFallback"]);
  const rec = await readFeed(env, "launches");
  assert.equal(launchesSource(rec), "rocketlaunch");
  assert.equal(rec.data.length, 2);
  assert.deepEqual(rec.data.map((l) => [l.id, l.precision, l.location]), [
    ["rl-9001", "MIN", "Example Spaceport, Exampleland"],
    ["rl-9002", "MON", "Example Range, Exampleland"],
  ]);
  const html = renderLaunches(rec, RECORDED_AT);
  assert.match(html, /Source: Data by RocketLaunch\.Live/, "the credit RocketLaunch.Live asks for");
  assert.doesNotMatch(html, /Launch Library/);
  assert.match(renderIcs(rec, RECORDED_AT).replace(/\r\n /g, ""), /Source: Data by RocketLaunch\.Live via lightbound\.space/, "unfolded calendar lines");

  const both = makeFetch({ launches: 429, launchesFallback: 503 });
  const r2 = await refreshFeeds(env, { fetchImpl: both, now: RECORDED_AT + 60 * MIN });
  assert.match(r2.launches, /^failed: /, "both down: LL2's error is reported and the previous data kept");
  assert.equal(launchesSource(await readFeed(env, "launches")), "rocketlaunch");

  const fine = makeFetch();
  const r3 = await refreshFeeds(env, { fetchImpl: fine, now: RECORDED_AT + 120 * MIN });
  assert.equal(r3.launches, "updated");
  assert.deepEqual(fine.calls.filter((c) => c.startsWith("launches")), ["launches"], "no fallback call while LL2 answers");
  const back = await readFeed(env, "launches");
  assert.equal(launchesSource(back), "ll2");
  assert.match(renderLaunches(back, RECORDED_AT + 120 * MIN), /Source: The Space Devs Launch Library 2/);
  assert.throws(() => normaliseRocketLaunch({ result: [] }), /no usable launches/);
});

test("canonical origin: plain HTTP and www on the custom domain redirect to https://lightbound.space; the preview keeps its host", async () => {
  const { canonicalRedirect, SECURITY_TXT_EXPIRES } = await import("../worker/index.js");
  assert.equal(canonicalRedirect(new URL("http://lightbound.space/gauss/?x=1")), "https://lightbound.space/gauss/?x=1");
  assert.equal(canonicalRedirect(new URL("https://www.lightbound.space/constellation/")), "https://lightbound.space/constellation/");
  assert.equal(canonicalRedirect(new URL("http://www.lightbound.space/")), "https://lightbound.space/");
  assert.equal(canonicalRedirect(new URL("https://lightbound.space/")), null);
  assert.equal(canonicalRedirect(new URL("http://lightbound-site.jzwnathan.workers.dev/")), null, "the preview is not redirected");
  assert.equal(canonicalRedirect(new URL("http://127.0.0.1:8788/")), null, "local dev is not redirected");
  const env = { LIVE: memoryKV() };
  const ctx = { waitUntil() {} };
  const r = await worker.fetch(new Request("http://lightbound.space/gauss/"), env, ctx);
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://lightbound.space/gauss/");
  assert.equal(r.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains", "security headers on the redirect too");
  const s = await worker.fetch(new Request("https://lightbound.space/.well-known/security.txt"), env, ctx);
  assert.equal(s.status, 200);
  assert.equal(s.headers.get("content-type"), "text/plain; charset=utf-8");
  const body = await s.text();
  assert.match(body, /^Contact: mailto:jzwnathan@lightbound\.uk$/m);
  assert.match(body, /^Canonical: https:\/\/lightbound\.space\/\.well-known\/security\.txt$/m);
  assert.ok(Date.parse(SECURITY_TXT_EXPIRES) > Date.now() + 90 * 86_400_000, "security.txt expiry is at least 90 days away");
});

// ---- Offline pilot steps in the workspace ----
test("workspace: the pilot's steps show the current step with dates, and how to send logs", async () => {
  const { env, access } = await appEnv();
  await putAccount(env, { email: "ops@example.test", tier: "pilot", billing: { status: "due" } }, "test");
  let page = await (await send(env, await as(access, "ops@example.test", "/app/"))).text();
  assert.match(page, /Now: Approved \(quote\)/, "no quote yet");
  await putAccount(env, { email: "ops@example.test", tier: "pilot", quote: 2_800_000, approvedAt: "2026-11-03T00:00:00.000Z", billing: { status: "due" } }, "test");
  page = await (await send(env, await as(access, "ops@example.test", "/app/"))).text();
  assert.match(page, /<li class="done">Brief received<\/li><li class="done">Approved \(quote\) <span class="muted">· 3 Nov 2026<\/span><\/li><li class="here" aria-current="step">Paid<\/li><li class="">Logs received<\/li>/);
  assert.doesNotMatch(page, /Stripe|securely|card details/, "no payment-method talk");
  await putAccount(env, { email: "ops@example.test", tier: "pilot", quote: 2_800_000, approvedAt: "2026-11-03T00:00:00.000Z", billing: { status: "paid", updatedAt: "2026-11-05T00:00:00.000Z" } }, "test");
  page = await (await send(env, await as(access, "ops@example.test", "/app/"))).text();
  assert.match(page, /Now: Logs received/);
  assert.match(page, /Paid <span class="muted">· 5 Nov 2026<\/span>/);
  assert.match(page, /href="mailto:jzwnathan@lightbound\.uk\?subject=Gauss%20pilot%3A%20inference%20logs"/);
  assert.match(page, /CSV, JSON or JSONL/);
  assert.match(page, /href="\/gauss\/evidence\/"/);
  assert.match(page, /There is no upload form yet/);
  await putAccount(env, { email: "ops@example.test", tier: "pilot", quote: 2_800_000, billing: { status: "paid" }, logsAt: "2026-11-10T00:00:00.000Z", evidenceAt: "2026-11-16T00:00:00.000Z" }, "test");
  page = await (await send(env, await as(access, "ops@example.test", "/app/"))).text();
  assert.match(page, /Now: Evidence ready/);
  assert.match(page, /Logs received <span class="muted">· 10 Nov 2026<\/span>/);
  assert.match(page, /Evidence ready <span class="muted">· 16 Nov 2026<\/span>/);
  assert.doesNotMatch(page, /Send your logs by email/, "instructions go once logs are in");
});

test("admin: sets logs received and evidence ready for an account, keeps the dates, and clears them when unticked", async () => {
  const { env, access } = await appEnv();
  const form = async (body) => send(env, await formPost(access, "boss@example.test", "/app/admin/account", body));
  await form({ email: "lead@example.test", tier: "pilot", quote: "30000", action: "save" });
  let a = await getAccount(env, "lead@example.test");
  assert.deepEqual([typeof a.approvedAt, a.logsAt, a.evidenceAt], ["string", null, null]);
  await form({ email: "lead@example.test", tier: "pilot", quote: "30000", logs: "yes", action: "save" });
  a = await getAccount(env, "lead@example.test");
  assert.equal(typeof a.logsAt, "string");
  const first = [a.approvedAt, a.logsAt];
  await form({ email: "lead@example.test", tier: "pilot", quote: "30000", logs: "yes", evidence: "yes", action: "save" });
  a = await getAccount(env, "lead@example.test");
  assert.deepEqual([a.approvedAt, a.logsAt], first, "dates stay once set");
  assert.equal(typeof a.evidenceAt, "string");
  const admin = await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text();
  assert.match(admin, /name="logs" value="yes" checked> Logs received/);
  assert.match(admin, /name="evidence" value="yes" checked> Evidence ready/);
  await form({ email: "lead@example.test", tier: "pilot", quote: "30000", action: "save" });
  a = await getAccount(env, "lead@example.test");
  assert.deepEqual([a.logsAt, a.evidenceAt], [null, null]);
  await form({ email: "lead@example.test", tier: "pilot", quote: "30000", logs: "yes", evidence: "yes", pilot: "", action: "save" });
  const before = await getAccount(env, "lead@example.test");
  const again = await form({ email: "lead@example.test", action: "add" });
  assert.equal(again.status, 409, "the add form refuses an address that already has an account");
  assert.match(await again.text(), /already has an account/);
  assert.deepEqual(await getAccount(env, "lead@example.test"), before, "nothing is overwritten");
  assert.match(await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text(), /name="action" value="add">Add account/);
  assert.equal((await form({ email: "fresh@example.test", tier: "pilot", quote: "30000", action: "add" })).status, 303, "a new address is added");
  assert.equal((await getAccount(env, "fresh@example.test")).tier, "pilot");
  const other = await send(env, await formPost(access, "ops@example.test", "/app/admin/account", { email: "lead@example.test", logs: "yes", action: "save" }));
  assert.equal(other.status, 403, "only admin");
});

// ---- Evidence delivery: signed packs attached by admin, downloaded only by their own account ----
const upload = async (access, email, to, name, bytes, type = "application/octet-stream") => {
  const fd = new FormData();
  fd.set("email", to);
  fd.set("file", new File([bytes], name, { type }));
  return send(access.env.__env, await as(access, email, "/app/admin/evidence", { method: "POST", body: fd, headers: { origin: "https://lightbound.space" } }));
};

async function evidenceEnv() {
  const { env, access } = await appEnv();
  access.env.__env = env;
  await putAccount(env, { email: "ops@example.test", tier: "pilot", billing: { status: "paid", paidUntil: "2099-01-01T00:00:00.000Z" } }, "test");
  await putAccount(env, { email: "other@example.test", tier: "pilot", billing: { status: "paid", paidUntil: "2099-01-01T00:00:00.000Z" } }, "test");
  return { env, access };
}
const PDF = new TextEncoder().encode("%PDF-1.7\n%test pack\n");
const PACK = new TextEncoder().encode(JSON.stringify({ pack: "x", signature: "y" }));

test("evidence: admin attaches a PDF and pack JSON; the owner lists and downloads them as attachments, nosniff", async () => {
  const { env, access } = await evidenceEnv();
  assert.equal((await upload(access, "boss@example.test", "ops@example.test", "../../Pack Report (v1).PDF", PDF)).headers.get("location"), "/app/admin/");
  assert.equal((await upload(access, "boss@example.test", "ops@example.test", "pack.json", PACK)).headers.get("location"), "/app/admin/");
  const page = await (await send(env, await as(access, "ops@example.test", "/app/"))).text();
  assert.match(page, /Evidence pack/);
  assert.match(page, /Pack-Report-v1\.pdf/, "the name is sanitised: no path, no spaces or brackets");
  assert.match(page, /npm run trust:verify -- pack\.json --pdf pack\.pdf --keyring signing-keys\.json/);
  const links = [...page.matchAll(/href="\/app\/evidence\/([a-z0-9]+)"/g)].map((m) => m[1]);
  assert.equal(links.length, 2);
  for (const id of links) {
    const res = await send(env, await as(access, "ops@example.test", `/app/evidence/${id}`));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-disposition"), /^attachment; filename="[A-Za-z0-9._-]+\.(pdf|json)"$/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-type"), /^application\/(pdf|json)$/);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
  const body = await (await send(env, await as(access, "ops@example.test", `/app/evidence/${links[0]}`))).arrayBuffer();
  assert.ok(body.byteLength === PDF.length || body.byteLength === PACK.length, "the stored bytes come back whole");
  assert.match(await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text(), /Evidence \(2\)/);
});

test("evidence: another account gets 404, signed-out gets 401, and a non-admin cannot attach", async () => {
  const { env, access } = await evidenceEnv();
  await upload(access, "boss@example.test", "ops@example.test", "pack.json", PACK);
  const id = /href="\/app\/evidence\/([a-z0-9]+)"/.exec(await (await send(env, await as(access, "ops@example.test", "/app/"))).text())[1];
  assert.equal((await send(env, await as(access, "other@example.test", `/app/evidence/${id}`))).status, 404);
  assert.equal((await send(env, await as(access, "boss@example.test", `/app/evidence/${id}`))).status, 404, "even an admin only sees their own account's files here");
  assert.doesNotMatch(await (await send(env, await as(access, "other@example.test", "/app/"))).text(), /Evidence pack/);
  assert.equal((await send(env, new Request(`https://lightbound.space/app/evidence/${id}`))).status, 401);
  assert.equal((await send(env, await as(access, "ops@example.test", "/app/evidence/..%2F..%2Facct"))).status, 404);
  assert.equal((await upload(access, "other@example.test", "other@example.test", "pack.json", PACK)).status, 403);
  assert.equal((await listEvidenceKeys(env)).length, 1);
});
const listEvidenceKeys = async (env) => (await env.DATA.list({ prefix: "evid:" })).keys;

test("evidence: anything that isn't a real PDF or JSON, or is too big, is refused; the account must exist", async () => {
  const { env, access } = await evidenceEnv();
  const code = async (to, name, bytes) => new URL((await upload(access, "boss@example.test", to, name, bytes)).headers.get("location"), "https://x.test").searchParams.get("error");
  assert.equal(await code("ops@example.test", "run.exe", new TextEncoder().encode("MZ")), "evidence-type");
  assert.equal(await code("ops@example.test", "fake.pdf", new TextEncoder().encode("<html>")), "evidence-type", "name says PDF, content is not");
  assert.equal(await code("ops@example.test", "bad.json", new TextEncoder().encode("{nope")), "evidence-type");
  assert.equal(await code("ops@example.test", "page.html", new TextEncoder().encode("<b>x</b>")), "evidence-type");
  assert.equal(await code("ops@example.test", "big.pdf", new Uint8Array(8 * 1024 * 1024 + 100_000).fill(1)), "evidence-size");
  assert.equal(await code("nobody@example.test", "pack.json", PACK), "evidence-none");
  assert.equal((await listEvidenceKeys(env)).length, 0);
  for (let i = 0; i < 10; i++) assert.equal(await code("ops@example.test", `p${i}.json`, PACK), null);
  assert.equal(await code("ops@example.test", "p11.json", PACK), "evidence-full");
  assert.match(await (await send(env, await as(access, "boss@example.test", "/app/admin/?error=evidence-type"))).text(), /only a PDF or a JSON file is accepted/);
});

test("evidence: admin can remove a file, and removing the account removes its files", async () => {
  const { env, access } = await evidenceEnv();
  await upload(access, "boss@example.test", "ops@example.test", "a.json", PACK);
  await upload(access, "boss@example.test", "ops@example.test", "b.json", PACK);
  const [first] = await listEvidenceKeys(env);
  await send(env, await formPost(access, "boss@example.test", "/app/admin/evidence/delete", { email: "ops@example.test", id: first.name.split(":").pop() }));
  assert.equal((await listEvidenceKeys(env)).length, 1);
  await send(env, await formPost(access, "boss@example.test", "/app/admin/account", { email: "ops@example.test", action: "delete" }));
  assert.equal((await listEvidenceKeys(env)).length, 0);
});

const countLists = (env) => { const real = env.DATA.list.bind(env.DATA); const calls = []; env.DATA.list = async (o) => { calls.push(o?.prefix); return real(o); }; return calls; };

test("evidence: an account with no files costs no list() call on /app/ or /app/admin/, and the count follows add and remove", async () => {
  const { env, access } = await evidenceEnv();
  const calls = countLists(env);
  assert.equal((await send(env, await as(access, "ops@example.test", "/app/"))).status, 200);
  assert.equal((await send(env, await as(access, "boss@example.test", "/app/admin/"))).status, 200);
  assert.equal(calls.filter((p) => p?.startsWith("evid:")).length, 0, "evidenceCount 0: the evidence prefix is never listed");
  await upload(access, "boss@example.test", "ops@example.test", "a.json", PACK);
  assert.equal((await getAccount(env, "ops@example.test")).evidenceCount, 1);
  assert.equal((await listAccountsMeta(env)).find((a) => a.email === "ops@example.test").evidenceCount, 1, "the count is in the list metadata");
  calls.length = 0;
  assert.match(await (await send(env, await as(access, "ops@example.test", "/app/"))).text(), /Evidence pack/);
  assert.equal(calls.filter((p) => p?.startsWith("evid:")).length, 1, "listed once, only for the account that has files");
  const [first] = await listEvidenceKeys(env);
  await send(env, await formPost(access, "boss@example.test", "/app/admin/evidence/delete", { email: "ops@example.test", id: first.name.split(":").pop() }));
  assert.equal((await getAccount(env, "ops@example.test")).evidenceCount, 0);
});
const listAccountsMeta = async (env) => (await env.DATA.list({ prefix: "acct:" })).keys.map((k) => ({ email: k.name.slice(5), ...k.metadata }));

test("evidence: a failing list() still renders /app/ and /app/admin/ without the evidence list", async () => {
  const { env, access } = await evidenceEnv();
  await upload(access, "boss@example.test", "ops@example.test", "a.json", PACK);
  const real = env.DATA.list.bind(env.DATA);
  env.DATA.list = async (o) => { if (o?.prefix?.startsWith("evid:")) throw new Error("KV list limit exceeded"); return real(o); };
  const app = await send(env, await as(access, "ops@example.test", "/app/"));
  assert.equal(app.status, 200);
  assert.doesNotMatch(await app.text(), /Evidence pack/);
  const admin = await send(env, await as(access, "boss@example.test", "/app/admin/"));
  assert.equal(admin.status, 200);
  assert.match(await admin.text(), /Evidence \(0\)/);
});

test("app: a backslash after the first slash is not a linkable invoice address", () => {
  const card = (invoiceUrl) => eduCard({}, { email: "s@example.test", edu: { plan: "department", billing: { status: "invoice_open", invoiceUrl } } }, "s@example.test");
  for (const bad of ["/\\evil.example", "//evil.example", "javascript:alert(1)", "http://x.test/"]) assert.doesNotMatch(card(bad), /View invoice/, bad);
  for (const good of ["https://invoice.stripe.com/i/x", "/app/"]) assert.match(card(good), /View invoice/, good);
});

test("evidence: a public release keeps every evidence route closed", async () => {
  const closed = { ...env, RELEASE: "public" };
  for (const [path, method] of [["/app/evidence/abcdef12", "GET"], ["/app/admin/evidence", "POST"], ["/app/admin/evidence/delete", "POST"]]) assert.equal((await send(closed, new Request(`https://lightbound.space${path}`, { method }))).status, 404, `${method} ${path}`);
});

// ---- Site feedback (GAU-64) ----
const fb = { page: "evidence", answer: "partly", need: "Our own Jetson logs, and a week to try it." };

test("feedback: a valid answer is stored with an expiry, redirected (post/redirect/get) and thanked; no IP or cookie", async () => {
  const { env } = await appEnv();
  const res = await send(env, post("/api/feedback", fb));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/gauss/evidence/?feedback=sent#feedback");
  assert.equal(res.headers.get("set-cookie"), null);
  const [item] = await listFeedback(env);
  assert.deepEqual([item.page, item.answer, item.email], ["evidence", "partly", false]);
  const stored = env.DATA.map.get(`fb:${item.id}`);
  assert.equal(JSON.parse(stored.v).need, fb.need);
  assert.ok(!("email" in JSON.parse(stored.v)), "no email given, none stored");
  assert.ok(stored.exp - Date.now() / 1000 <= FEEDBACK_DAYS * 86400 && stored.exp - Date.now() / 1000 > (FEEDBACK_DAYS - 1) * 86400);
  assert.ok(![...env.DATA.map.keys()].some((k) => k.includes("203.0.113.9")), "raw IP never stored");
  const withEmail = await send(env, post("/api/feedback", { ...fb, page: "gauss", answer: "yes", email: "Ops@Example.test", emailConsent: "yes" }));
  assert.equal(withEmail.headers.get("location"), "/gauss/?feedback=sent#feedback");
  assert.equal((await listFeedback(env)).filter((i) => i.email).length, 1);
  const thanks = await send(env, new Request("https://lightbound.space/gauss/evidence/?feedback=sent"));
  assert.match(await thanks.text(), /id="feedback" role="status"/);
  assert.equal(thanks.headers.get("cache-control"), "no-store, no-transform");
  const card = await (await send(env, new Request("https://lightbound.space/gauss/"))).text();
  assert.match(card, /<form class="form" id="feedback" method="post" action="\/api\/feedback">/);
  assert.match(card, /Does this solve a problem you have\?/);
});

test("feedback: oversized answers and bodies, unknown answers or pages, cross-site posts and bots are refused; nothing stored", async () => {
  const { env } = await appEnv();
  const long = await send(env, post("/api/feedback", { ...fb, need: "x".repeat(NEED_MAX + 1) }));
  assert.equal(long.status, 422);
  assert.match(await long.text(), /keep the answer to 500 characters/);
  assert.equal((await send(env, post("/api/feedback", { ...fb, need: "x".repeat(5000) }))).status, 413);
  assert.equal((await send(env, post("/api/feedback", { ...fb, answer: "maybe" }))).status, 422);
  assert.equal((await send(env, post("/api/feedback", { ...fb, page: "admin" }))).status, 400);
  assert.equal((await send(env, post("/api/feedback", fb, { origin: "https://evil.example" }))).status, 403);
  assert.equal((await send(env, post("/api/feedback", fb, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await send(env, new Request("https://lightbound.space/api/feedback"))).status, 405);
  const bad = await send(env, post("/api/feedback", { ...fb, answer: "<script>x</script>", need: "<b>hi</b>" }));
  assert.ok(!(await bad.text()).includes("<b>hi</b>"), "values escaped");
  assert.equal((await send(env, post("/api/feedback", { ...fb, website: "http://spam.example" }))).status, 303, "bots see success");
  assert.equal((await listFeedback(env)).length, 0);
});

test("feedback: an email without the consent line is refused, and the answer is kept on the page to retry", async () => {
  const { env } = await appEnv();
  const res = await send(env, post("/api/feedback", { ...fb, email: "ops@example.test" }));
  assert.equal(res.status, 422);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const html = await res.text();
  assert.match(html, /tick the consent line/);
  assert.match(html, /value="partly" required checked/);
  assert.equal((await send(env, post("/api/feedback", { ...fb, email: "not-an-email", emailConsent: "yes" }))).status, 422);
  assert.equal((await listFeedback(env)).length, 0);
});

test("feedback: five an hour per hashed sender, counted apart from applications", async () => {
  const { env } = await appEnv();
  for (let i = 0; i < 5; i++) assert.equal((await send(env, post("/api/feedback", fb))).status, 303);
  assert.equal((await send(env, post("/api/feedback", fb))).status, 429, "sixth in an hour from one address");
  assert.equal((await send(env, post("/api/feedback", fb, { "cf-connecting-ip": "198.51.100.7" }))).status, 303, "another sender is not affected");
  assert.equal((await send(env, post("/api/apply", goodGauss))).status, 303, "applications keep their own count");
  assert.ok(![...env.DATA.map.keys()].some((k) => k.includes("203.0.113.9") || k.includes("198.51.100.7")), "raw IP never stored");
  assert.equal((await listFeedback(env)).length, 6);
});

test("feedback admin: only ADMIN_EMAILS see the list and the weekly summary; values escaped; summary has no emails", async () => {
  const { env, access } = await appEnv();
  await send(env, post("/api/feedback", { ...fb, need: "<img src=x> replay on our CSV", email: "lead@example.test", emailConsent: "yes" }));
  await send(env, post("/api/feedback", { ...fb, page: "gauss", answer: "no", need: "" }));
  for (const path of ["/app/admin/feedback/", "/app/admin/feedback/summary.txt"]) {
    assert.equal((await send(env, await as(access, "ops@example.test", path))).status, 403, `non-admin ${path}`);
    assert.equal((await send(env, new Request(`https://lightbound.space${path}`))).status, 401, `signed out ${path}`);
  }
  const page = await send(env, await as(access, "boss@example.test", "/app/admin/feedback/"));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  const html = await page.text();
  assert.ok(html.includes("&lt;img src=x&gt; replay on our CSV") && !html.includes("<img src=x>"));
  assert.match(html, /lead@example\.test/);
  const txt = await (await send(env, await as(access, "boss@example.test", "/app/admin/feedback/summary.txt"))).text();
  assert.match(txt, /^Answers: 2$/m);
  assert.match(txt, /yes 0, partly 1, no 1/);
  assert.match(txt, /Left an email \(with consent\): 1/);
  assert.ok(!txt.includes("lead@example.test"));
  assert.match(feedbackSummary([], Date.parse("2026-12-02T00:00:00Z")), /Answers: 0[\s\S]*- \(none\)/);
  assert.match(await (await send(env, await as(access, "boss@example.test", "/app/admin/"))).text(), /href="\/app\/admin\/feedback\/"/);
});

test("public release: no feedback card on the pages, and POST /api/feedback answers 404", async () => {
  for (const path of ["/gauss/", "/gauss/evidence/", "/gauss/evidence/?feedback=sent"]) {
    const html = await (await call(path)).text();
    assert.ok(!html.includes('id="feedback"'), path);
    assert.ok(html.includes("<!--live:feedback--><!--/live:feedback-->"), path);
  }
  assert.equal((await call("/api/feedback", { method: "POST", headers: { origin: "https://lightbound.space", "content-type": "application/x-www-form-urlencoded" }, body: "page=gauss&answer=yes" })).status, 404);
});

test("feedback: list metadata fits KV's 1 KiB even for a 500-character multibyte answer, and says when it was cut", async () => {
  const { env } = await appEnv();
  await send(env, post("/api/feedback", { ...fb, need: "é".repeat(NEED_MAX) }));
  const [key] = [...env.DATA.map.keys()].filter((k) => k.startsWith("fb:"));
  const meta = env.DATA.map.get(key).meta;
  assert.ok(new TextEncoder().encode(JSON.stringify(meta)).length <= 1024);
  assert.equal(meta.cut, true);
  assert.equal(JSON.parse(env.DATA.map.get(key).v).need.length, NEED_MAX, "the full answer is kept in the value");
  assert.match(feedbackSummary(await listFeedback(env)), /\[\.\.\.\]$/m);
});
