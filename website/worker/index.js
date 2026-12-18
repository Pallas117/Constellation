// lightbound.space edge Worker. Static files are served by Cloudflare straight from public/ (free, no
// Worker run). The Worker runs only for the routes in wrangler.jsonc "run_worker_first":
//   /                       landing: release blocks only (no readouts; those live on /gauss/ and /constellation/)
//   /gauss/                 plans (from tiers.js) and the Constellation door's next launch
//   /constellation/         launch schedule, space weather, and the Gauss door's readout
//   /gauss/apply/, /constellation/apply/   application forms (plan preselected, "received" state)
//   /gauss/evidence/        the sample evidence report; with /gauss/ it carries the feedback card (full release)
//   /constellation/time/    public time-zone planner for group calls (no data stored)
//   /education/             Gauss for Education; its buttons follow EDU_SALES and EDU_STAFF_PRICE
//   /constellation/workshops/  ask for an ethics, resilience or tech-leadership workshop for a team
//   /app/*                  signed-in workspace and admin (Cloudflare Access in front; see app.js)
//   /argo/                  Gauss Argo, for operators and staff
//   /api/*                  launches.json, launches.ics, storms.ics, storms.rss, space-weather.json, health, POST apply,
//                           POST stripe/webhook (signed by Stripe; unlocks paid plans)
// and on the cron trigger, which refreshes the feeds into KV. Nothing here needs a secret.
// RELEASE (release.js) decides how much of this is open: a public release answers 404 for /app/*, /argo/, POST apply
// and the webhook, and its apply pages show an email route.
import { FILM, FILM_HINTS, filmWanted, stillOnly } from "./film.js";
import { FEEDS, configured, feedState, liveWeather, readFeed, refreshFeeds, weatherAt } from "./feeds.js";
import { renderEduActions, renderEduPlans, renderEvents, renderConstellationDoor, renderEventIcs, renderGaussDoor, renderGaussNow, renderIcs, renderLaunches, renderLiveView, renderPlans, renderStormsIcs, renderStormsRss, renderSupport, renderWeather } from "./render.js";
import { renderFunding } from "./opportunities.js";
import { eduMode, eduStaffLabel } from "./tiers.js";
import { pickedZone, plannerParams, renderPlanner } from "./timezones.js";
import { cleanPlan, cleanSrc, handleApply, renderApplyForm, renderContact, renderSent } from "./forms.js";
import { handleApp } from "./app.js";
import { handleFeedback, renderFeedbackCard } from "./feedback.js";
import { handleWebhook } from "./stripe.js";
import { withSecurity } from "./headers.js";
import { usageChoice, usage } from "./usage.js";
import { fieldAccessEnabled, fieldAccess } from "./field-access.js";
import { publicField, readingsExpireAt } from "./field.js";
import { forRelease, isFull } from "./release.js";

const applyPage = (kind) => () => ({
  apply: (f, t, url, env) => {
    const plan = cleanPlan(url.searchParams.get("plan") ?? "");
    const src = cleanSrc(url.searchParams.get("src") ?? "");
    if (!isFull(env)) return renderContact(kind, { plan, src });
    return url.searchParams.get("sent") === "1" ? renderSent(kind) : renderApplyForm(kind, { plan, src });
  },
});
// The feedback card (feedback.js): full release only; a public release leaves the slot empty.
const feedbackCard = (page) => (f, t, url, env) => (isFull(env) ? renderFeedbackCard(page, {}, {}, url.searchParams.get("feedback") === "sent") : "");
const LIVE_PAGES = {
  "/": () => ({
    "live-view": (f, t) => renderLiveView(f.weather, t),
    "usage": (f, t, url, env) => usageChoice(env),
    "verified-access": (f, t, url, env) => fieldAccessEnabled(env)
      ? '<a href="/app/live/">Verify email to request access</a>' : "",
  }),
  "/gauss/": () => ({ plans: (f, t, url, env) => renderPlans(isFull(env)), "gauss-now": (f, t) => renderGaussNow(f.weather, t), "constellation-door": (f, t) => renderConstellationDoor(f.launches, t), feedback: feedbackCard("gauss") }),
  "/gauss/evidence/": () => ({ feedback: feedbackCard("evidence") }),
  "/constellation/": () => ({
    launches: (f, t) => renderLaunches(f.launches, t),
    weather: (f, t) => renderWeather(f.weather, t),
    "gauss-door": (f, t) => renderGaussDoor(f.weather, t),
    events: (f, t, url) => renderEvents(f.events, t, pickedZone(url)),
    funding: (f, t) => renderFunding(f, t),
    support: (f, t, url, env) => renderSupport(isFull(env) ? env.SUPPORT_URL : ""),
  }),
  "/constellation/time/": () => ({ planner: (f, t, url) => renderPlanner(plannerParams(url, t)) }),
  "/gauss/apply/": applyPage("gauss"),
  "/constellation/apply/": applyPage("constellation"),
  "/education/apply/": applyPage("edu"),
  "/constellation/workshops/": applyPage("workshop"),
  // Gauss for Education stays "opening soon" in a public release: starting needs a sign-in.
  "/education/": () => ({ "edu-actions": (f, t, url, env) => renderEduActions(eduMode(isFull(env) ? env : {})),
    "edu-plans": (f, t, url, env) => renderEduPlans(eduMode(isFull(env) ? env : {}), eduStaffLabel(env)) }),
};
const NEEDS_FEEDS = new Set(["/", "/gauss/", "/constellation/"]);
const ATTRIBUTION = {
  launches: "Data: The Space Devs Launch Library 2 (thespacedevs.com); when LL2 is unavailable, Data by RocketLaunch.Live (rocketlaunch.live)",
  events: "Events: Constellation on Luma (luma.com/constellation)",
  weather: "Data: NOAA Space Weather Prediction Center (swpc.noaa.gov); Kyoto WDC Dst via NOAA SWPC",
};

let bootstrapping = false;

async function readAll(env, ctx, request) {
  // The landing shell reads KV without waiting on NOAA; the client refreshes the bounded SVG asynchronously.
  const origin = new URL(request.url).origin;
  const [launches, rawWeather, events] = await Promise.all([readFeed(env, "launches"), new URL(request.url).pathname === "/" ? readFeed(env, "weather") : liveWeather(env, { origin, ctx }), readFeed(env, "events")]);
  const weather = weatherAt(rawWeather, Date.now());
  // First request after a fresh deploy, before the cron has run: fetch once in the background.
  if ((!launches || !weather) && !bootstrapping) {
    bootstrapping = true;
    ctx.waitUntil(refreshFeeds(env).catch(() => {}));
  }
  if (new URL(request.url).pathname !== "/constellation/") return { launches, weather, events };
  // The funding list. A feed whose setting is missing is left out even if KV still holds an old copy, so unsetting
  // PROGRAMMES_CSV_URL takes the programmes down at once.
  const [programmes, ukri, uksa] = await Promise.all(["programmes", "ukri", "uksa"].map((n) => (configured(env, n) ? readFeed(env, n) : null)));
  return { launches, weather, events, programmes, ukri, uksa };
}

// The canonical origin. Plain HTTP and www on the custom domain redirect here (301) in the Worker itself, so the
// site does not depend on the dashboard's "Always Use HTTPS" toggle. Local dev keeps its own host, so the smoke check
// and dev.mjs still work (the Worker has no workers.dev host: workers_dev is false in wrangler.jsonc, VC-016).
export const CANONICAL_HOST = "lightbound.space";
export function canonicalRedirect(url) {
  const host = url.hostname;
  if (host === CANONICAL_HOST && url.protocol === "https:") return null;
  if (host !== CANONICAL_HOST && host !== `www.${CANONICAL_HOST}`) return null;
  return `https://${CANONICAL_HOST}${url.pathname}${url.search}`;
}

// RFC 9116: where to report a security problem. Served by the Worker (not the asset tree) so it is never cached stale.
export const SECURITY_TXT_EXPIRES = "2027-05-05T00:00:00.000Z"; // review twice a year with the keys
const securityTxt = () =>
  respond(
    [
      "Contact: mailto:jzwnathan@lightbound.uk",
      `Expires: ${SECURITY_TXT_EXPIRES}`,
      "Preferred-Languages: en",
      `Canonical: https://${CANONICAL_HOST}/.well-known/security.txt`,
      `Policy: https://${CANONICAL_HOST}/privacy/`,
      "",
    ].join("\n"),
    200,
    "text/plain; charset=utf-8",
    { "cache-control": "public, max-age=3600" },
  );

const respond = (body, status, type, extra = {}) =>
  new Response(body, { status, headers: withSecurity({ "content-type": type, ...extra }) });
const json = (obj, status = 200, cache = "public, max-age=300") =>
  respond(JSON.stringify(obj, null, 2), status, "application/json; charset=utf-8", { "cache-control": cache });

function fill(html, name, render) {
  const rx = new RegExp(`<!--live:${name}-->[\\s\\S]*?<!--/live:${name}-->`);
  return html.replace(rx, () => `<!--live:${name}-->${render()}<!--/live:${name}-->`);
}

/** Fetch a static page and fill its live sections. */
function pageFiller(request, env) {
  // Keep the edge from injecting beacons that violate our first-party script policy.
  return async (path, renders, status = 200, extra = { "cache-control": "public, max-age=30, no-transform" }) => {
    const asset = await env.ASSETS.fetch(new Request(new URL(path, request.url), { method: "GET" }));
    if (!asset.ok || !(asset.headers.get("content-type") ?? "").includes("text/html")) return asset;
    let html = await asset.text();
    for (const [name, render] of Object.entries(renders)) html = fill(html, name, render);
    html = forRelease(html, env);
    const film = html.includes(FILM); // the home page: the still instead of the film for Save-Data or low memory
    if (film && !filmWanted(request.headers)) html = stillOnly(html);
    return respond(request.method === "HEAD" ? null : html, status, "text/html; charset=utf-8", film ? { ...extra, ...FILM_HINTS } : extra);
  };
}

/** A storm film, with byte ranges (RFC 9110 §14). Anything but one well-formed range gets the whole file, as the RFC allows. */
export async function film(request, env) {
  const head = request.method === "HEAD";
  if (!head && request.method !== "GET") return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "GET, HEAD" });
  const asset = await env.ASSETS.fetch(new Request(request.url, { method: "GET" }));
  if (asset.status !== 200 || !(asset.headers.get("content-type") ?? "").startsWith("video/")) return asset;
  const etag = asset.headers.get("etag"), bytes = await asset.arrayBuffer(), size = bytes.byteLength;
  const extra = { "accept-ranges": "bytes", "cache-control": asset.headers.get("cache-control") ?? "public, max-age=604800", ...(etag && { etag }) };
  const ifRange = request.headers.get("if-range");
  const [, a, b] = (!head && (!ifRange || ifRange === etag) && request.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/)) || [];
  if (!a && !b) return respond(head ? null : bytes, 200, "video/mp4", { ...extra, "content-length": String(size) });
  const from = a ? Number(a) : Math.max(0, size - Number(b)), to = a && b ? Math.min(Number(b), size - 1) : size - 1;
  if (a && b && Number(b) < Number(a)) return respond(bytes, 200, "video/mp4", { ...extra, "content-length": String(size) });
  if (from >= size || (!a && Number(b) === 0)) return respond(null, 416, "video/mp4", { "content-range": `bytes */${size}`, "cache-control": "no-store" });
  return respond(bytes.slice(from, to + 1), 206, "video/mp4", { ...extra, "content-range": `bytes ${from}-${to}/${size}`, "content-length": String(to - from + 1) });
}

/** Shut in a public release: the site's ordinary 404 page, as for any path that doesn't exist. */
async function closed(request, env) {
  const page = await env.ASSETS.fetch(new Request(new URL("/404-closed/", request.url)));
  return respond(request.method === "HEAD" ? null : await page.text(), 404, "text/html; charset=utf-8", { "cache-control": "no-store" });
}
const FULL_ONLY_API = new Set(["/api/stripe/webhook", "/api/apply", "/api/feedback"]);

async function api(request, url, env, ctx) {
  if (FULL_ONLY_API.has(url.pathname) && !isFull(env)) return json({ error: "not found" }, 404, "no-store");
  if (url.pathname === "/api/stripe/webhook") {
    if (request.method !== "POST") return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "POST" });
    return handleWebhook(request, env, respond);
  }
  if (url.pathname === "/api/apply") {
    if (request.method !== "POST") return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "POST" });
    return handleApply(request, env, respond, pageFiller(request, env));
  }
  if (url.pathname === "/api/feedback") {
    if (request.method !== "POST") return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "POST" });
    return handleFeedback(request, env, respond, pageFiller(request, env));
  }
  if (request.method === "POST") return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "GET, HEAD" });
  if (url.pathname === "/api/space-weather/view") {
    // The live-view client is the public landing page's refresh path. Use the same bounded NOAA request as the
    // space-weather API, rather than reading KV directly; the Workers Cache API still limits upstream traffic and
    // the cron copy remains the honest fallback when NOAA is unavailable.
    const origin = new URL(request.url).origin;
    const [raw, saved] = await Promise.all([liveWeather(env, { origin, ctx }), readFeed(env, "weather").catch(() => null)]);
    const now = Date.now();
    const weather = weatherAt(raw, now);
    const field = publicField(saved, weather, now);
    const validForMs = readingsExpireAt(weather?.sources) - now;
    return json({ ...feedState("weather", weather, now), field, sources: weather?.sources,
      validForMs: Number.isFinite(validForMs) ? validForMs : null, via: weather?.via ?? "kv",
      attribution: ATTRIBUTION.weather, data: weather?.data ?? null, html: renderLiveView(weather, now) }, 200, "no-store");
  }
  const feeds = await readAll(env, ctx, request);
  const now = Date.now();
  const envelope = (name) => ({ ...feedState(name, feeds[name], now), attribution: ATTRIBUTION[name] });
  switch (url.pathname) {
    case "/api/launches":
      return json({ ...envelope("launches"), items: feeds.launches?.data ?? [] });
    case "/api/call.ics": {
      // A picked time from the public planner. Fixed title; the only input is the start time.
      const start = Date.parse(url.searchParams.get("start") ?? "");
      if (!Number.isFinite(start) || Math.abs(start - now) > 400 * 86_400_000) return json({ error: "start must be an ISO time within 400 days" }, 400, "no-store");
      return respond(renderEventIcs({ uid: `slot-${start}`, start: new Date(start).toISOString(), minutes: 60, summary: "Constellation group call",
        description: "Time picked with the Constellation time-zone planner: https://lightbound.space/constellation/time/" }, now), 200, "text/calendar; charset=utf-8",
        { "cache-control": "public, max-age=86400", "content-disposition": 'attachment; filename="constellation-call.ics"' });
    }
    case "/api/launches.ics":
      return respond(renderIcs(feeds.launches, now), 200, "text/calendar; charset=utf-8", {
        "cache-control": "public, max-age=900",
        "content-disposition": 'inline; filename="constellation-launches.ics"',
      });
    case "/api/storms.ics":
      return respond(renderStormsIcs(feeds.weather, now), 200, "text/calendar; charset=utf-8", {
        "cache-control": "public, max-age=900",
        "content-disposition": 'inline; filename="space-weather-storms.ics"',
      });
    case "/api/storms.rss":
      return respond(renderStormsRss(feeds.weather, now), 200, "application/rss+xml; charset=utf-8", { "cache-control": "public, max-age=900" });
    case "/api/space-weather":
      // via: "live" (NOAA through the edge cache) or "kv" (the cron's copy, when NOAA failed just now). max-age 30 s
      // keeps the browser hop inside GAU-293's ~90 s budget.
      return json({ ...envelope("weather"), sources: feeds.weather?.sources, via: feeds.weather?.via ?? "kv", data: feeds.weather?.data ?? null }, 200, "public, max-age=30");
    case "/api/health": {
      // Pages read only the feeds they show; health reads the rest this release uses too, and says which wait on a
      // setting. source is the commit deployed (wrangler deploy --var SOURCE_SHA:...), so a URL can be matched to its code.
      const names = Object.keys(FEEDS).filter((n) => !FEEDS[n].members || isFull(env));
      const rest = await Promise.all(names.filter((n) => !(n in feeds)).map(async (n) => [n, await readFeed(env, n)]));
      const all = { ...feeds, ...Object.fromEntries(rest) };
      const status = Object.fromEntries(names.map((n) => [n, configured(env, n) ? feedState(n, all[n], now) : { state: "not configured" }]));
      if (feeds.weather?.sources) status.weather.sources = feeds.weather.sources;
      const ok = Object.entries(status).every(([n, s]) => FEEDS[n].optional || s.state === "live");
      const source = /^[0-9a-f]{40}$/.test(env.SOURCE_SHA ?? "") ? env.SOURCE_SHA : null;
      return json({ ok, release: isFull(env) ? "full" : "public", source, feeds: status, checkedAt: new Date(now).toISOString() }, ok ? 200 : 503, "no-store");
    }
    default:
      return json({ error: "not found" }, 404, "no-store");
  }
}

const ALLOWED = new Set(["GET", "HEAD", "POST"]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const canonical = canonicalRedirect(url);
    if (canonical) return respond(null, 301, "text/plain; charset=utf-8", { location: canonical, "cache-control": "public, max-age=3600" });
    if (pathname === "/.well-known/security.txt") return securityTxt();
    if (pathname === "/api/live-usage") {
      const status = await usage(request, env, ctx);
      return respond(null, status, "text/plain", { "cache-control": "no-store" });
    }
    if (pathname === "/app/live/") {
      if (!fieldAccessEnabled(env)) return closed(request, env);
      return fieldAccess(request, env, respond);
    }
    if (pathname.startsWith("/api/")) {
      if (!ALLOWED.has(request.method)) return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "GET, HEAD, POST" });
      return api(request, url, env, ctx);
    }
    if (pathname === "/app" || pathname.startsWith("/app/") || pathname === "/argo/") {
      if (!isFull(env)) return closed(request, env);
      if (pathname === "/argo/") return env.ASSETS.fetch(request);
    }
    if (pathname === "/app" || pathname.startsWith("/app/")) {
      if (!ALLOWED.has(request.method)) return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "GET, HEAD, POST" });
      if (pathname === "/app") return new Response(null, { status: 307, headers: { location: "/app/" } });
      return handleApp(request, env, url, { respond, fillPage: pageFiller(request, env), fetchImpl: fetch });
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return respond("Method not allowed\n", 405, "text/plain; charset=utf-8", { allow: "GET, HEAD" });
    if (Object.hasOwn(LIVE_PAGES, pathname)) {
      const feeds = NEEDS_FEEDS.has(pathname) ? await readAll(env, ctx, request) : {};
      const now = Date.now();
      const renders = Object.fromEntries(Object.entries(LIVE_PAGES[pathname]()).map(([k, r]) => [k, () => r(feeds, now, url, env)]));
      const extra = pathname.endsWith("/apply/") || url.searchParams.has("feedback") ? { "cache-control": "no-store, no-transform" } : undefined;
      return pageFiller(request, env)(pathname, renders, 200, extra);
    }
    if (/^\/assets\/media\/storms\/[\w-]+\.mp4$/.test(pathname)) return film(request, env);
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(refreshFeeds(env).then((r) => console.log(`refresh ${JSON.stringify(r)}`)));
  },
};
