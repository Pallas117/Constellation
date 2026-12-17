// Live feeds for lightbound.space: upcoming launches (The Space Devs Launch Library 2), space weather
// (NOAA SWPC) and Constellation's events (its public Luma calendar). A cron trigger runs every minute and refreshes each feed into KV when it is due (space weather every 2 minutes; launches every 30 minutes, within Launch Library 2's rate limit; a failed feed is retried at its own cadence, so failures never add writes). Pages and the API read
// KV, so visitor traffic never reaches the upstream services (LL2 allows 15 anonymous calls an hour; see ll2Auth).
// The one exception is space weather (GAU-293, ≤ ~90 s behind the hub): liveWeather fetches NOAA on request at most
// once per WEATHER_EDGE_TTL_S per Cloudflare location, through the Workers Cache API, with the cron's KV record as
// the fallback. Cache entries are not KV writes, so the free plan's 1,000 writes a day still hold.
// A failed refresh keeps the last good data and records the error; /api/health reports both.
//
// For Constellation members (signed in): space news (Spaceflight News API, also run by The Space Devs).
// For the public funding list on /constellation/, ranked for members in /app/: UKRI's funding opportunities (RSS) and the UK Space Agency's GOV.UK feed (Atom), plus the programmes in the Gauss
// Funding Tracker, read from the one tab published as CSV (PROGRAMMES_CSV_URL, a secret). Only titles, dates,
// short summaries and official links are kept, never article text.
import { modelInputs } from "./field.js";
import { readCapped } from "./body.js";
import { isFull } from "./release.js";
import FRESHNESS from "../../shared/policy/freshness.json" with { type: "json" };

// Constellation's events: the public Luma calendar. Luma publishes an iCal feed for every public calendar
// (it says to refresh every 12 hours). Only titles, times and public event links are kept: not organisers,
// descriptions, addresses or coordinates.
export const LUMA = Object.freeze({ page: "https://luma.com/constellation", id: "cal-JlCHo35H2rXUzYN" });

export const SOURCES = Object.freeze({
  events: `https://api.lu.ma/ics/get?entity=calendar&id=${LUMA.id}`,
  launches: "https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=12&mode=normal&hide_recent_previous=true",
  // Fallback when LL2 answers 429 (shared Cloudflare egress IPs, no key): RocketLaunch.Live's free "next five" shortcut
  // (rocketlaunch.live/api, no key; its one ask is the credit "Data by RocketLaunch.Live", which the page shows).
  launchesFallback: "https://fdo.rocketlaunch.live/json/launches/next/5",
  scales: "https://services.swpc.noaa.gov/products/noaa-scales.json",
  kp: "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json",
  // The running estimate for the current 3-hour interval, one row a minute (GAU-293: Kp's "as of" time).
  kp1m: "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json",
  rtswWind: "https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json",
  rtswMag: "https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json",
  wind: "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json",
  mag: "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json",
  kyoto: "https://services.swpc.noaa.gov/products/kyoto-dst.json",
  news: "https://api.spaceflightnewsapi.net/v4/articles/?limit=12&ordering=-published_at",
  ukri: "https://www.ukri.org/opportunity/feed/",
  uksa: "https://www.gov.uk/government/organisations/uk-space-agency.atom",
});

// refreshMin: how often to call upstream. staleMin: when the page starts saying "stale".
export const FEEDS = Object.freeze({
  launches: { key: "feed:launches", refreshMin: 30, staleMin: 120 },
  weather: { key: "feed:weather", refreshMin: 2, staleMin: 20 },
  // Optional: Luma being down never makes /api/health fail.
  events: { key: "feed:events", refreshMin: 180, staleMin: 1440, optional: true },
  // members: for signed-in members only, so a public release (release.js) doesn't fetch it.
  news: { key: "feed:news", refreshMin: 60, staleMin: 720, optional: true, members: true },
  // Funding calls: public on /constellation/ and ranked for members in /app/ (opportunities.js).
  ukri: { key: "feed:ukri", refreshMin: 360, staleMin: 2880, optional: true },
  uksa: { key: "feed:uksa", refreshMin: 360, staleMin: 2880, optional: true },
  // Only once PROGRAMMES_CSV_URL is set; until then it is "not configured", not failing.
  programmes: { key: "feed:programmes", refreshMin: 180, staleMin: 2880, optional: true, needs: "PROGRAMMES_CSV_URL" },
});

const UA = "lightbound.space-site/1 (+https://lightbound.space)";
const MIN = 60_000;

const clean = (v, max = 140) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
// NOAA time tags often have no offset; they are UTC. Without the Z, Date.parse would use local time.
const utc = (v) => {
  if (typeof v !== "string" || !v) return null;
  const s = /(?:[zZ]|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const iso = (ms) => new Date(ms).toISOString();

export function normaliseLaunches(json) {
  if (!Array.isArray(json?.results)) throw new Error("LL2: no results array");
  const items = json.results
    .map((r) => ({
      id: clean(r?.id, 64),
      name: clean(r?.name),
      vehicle: clean(r?.rocket?.configuration?.full_name || r?.rocket?.configuration?.name, 80),
      mission: clean(r?.mission?.name),
      orbit: clean(r?.mission?.orbit?.abbrev, 16),
      provider: clean(r?.launch_service_provider?.name, 80),
      location: clean(r?.pad?.location?.name, 100),
      net: utc(r?.net),
      precision: clean(r?.net_precision?.abbrev, 8) || "DAY", // unknown precision: show the date only
      windowEnd: utc(r?.window_end),
      status: clean(r?.status?.abbrev, 16),
      statusName: clean(r?.status?.name, 40),
    }))
    .filter((l) => l.id && l.net && (l.name || l.vehicle));
  if (!items.length) throw new Error("LL2: no usable launches");
  return items;
}

/** RocketLaunch.Live "next five" -> the same item shape as LL2, marked source: "rocketlaunch". */
export function normaliseRocketLaunch(json) {
  if (!Array.isArray(json?.result)) throw new Error("RocketLaunch.Live: no result array");
  const items = json.result
    .map((r) => {
      const t0 = utc(r?.t0) || utc(r?.win_open);
      const est = r?.est_date ?? {};
      let net = t0;
      let precision = "MIN";
      if (!net && est.year && est.month) {
        net = utc(new Date(Date.UTC(+est.year, +est.month - 1, +est.day || 1)).toISOString());
        precision = est.day ? "DAY" : "MON";
      }
      const country = clean(r?.pad?.location?.country, 40);
      const place = clean(r?.pad?.location?.name, 100);
      return {
        id: r?.id == null ? "" : `rl-${clean(String(r.id), 32)}`,
        name: clean(r?.name),
        vehicle: clean(r?.vehicle?.name, 80),
        mission: clean(r?.missions?.[0]?.name) || clean(r?.name),
        orbit: "",
        provider: clean(r?.provider?.name, 80),
        location: place && country && !place.includes(country) ? `${place}, ${country}` : place || country,
        net,
        precision,
        windowEnd: utc(r?.win_close),
        status: "",
        statusName: "",
        source: "rocketlaunch",
      };
    })
    .filter((l) => l.id && l.net && (l.name || l.vehicle));
  if (!items.length) throw new Error("RocketLaunch.Live: no usable launches");
  return items;
}

// The hub's bounds, read from shared/policy/freshness.json (GAU-212): a completed interval describes now for 6 h
// after its start; a running estimate older than 15 min has stopped updating.
const KP_3H_MAX_AGE_MS = FRESHNESS.kp_planetary_3h.maxAgeMin * MIN;
const KP_1M_MAX_AGE_MS = FRESHNESS.kp_estimated_1m.maxAgeMin * MIN;
const DST_MAX_AGE_MS = FRESHNESS.dst_kyoto.maxAgeMin * MIN;

/** Newest valid running estimate in planetary_k_index_1m.json, or null. */
function latestKp1m(rows) {
  if (!Array.isArray(rows)) return null;
  let best = null;
  for (const r of rows) {
    const value = num(r?.estimated_kp ?? r?.kp_index);
    const at = utc(r?.time_tag);
    if (value === null || value < 0 || value > 9 || !at) continue;
    if (!best || Date.parse(at) > Date.parse(best.at)) best = { value, at };
  }
  return best;
}

/**
 * Kp now, by the hub's rule (backend/adapters/noaa-swpc.ts currentKp): the higher of the running estimate and the
 * last completed interval. `at` keeps its meaning (the interval start, or the estimate's minute); `asOf` is the
 * newest running-estimate minute while that estimate is updating, so a current Kp isn't read as 3 h old (GAU-293).
 */
export function pickKp(completed, estimate, now) {
  const recent = completed && Date.parse(completed.at) <= now && now - Date.parse(completed.at) <= KP_3H_MAX_AGE_MS ? completed : null;
  const updating = estimate && Date.parse(estimate.at) <= now && now - Date.parse(estimate.at) <= KP_1M_MAX_AGE_MS ? estimate : null;
  const asOf = updating?.at ?? null;
  if (!estimate) return completed ? { ...completed, kind: "planetary-3h", asOf: null } : null;
  if (!recent) return { ...estimate, kind: "estimated-1m", asOf };
  if (!updating) return { ...recent, kind: "planetary-3h", asOf: null };
  return estimate.value > recent.value ? { ...estimate, kind: "estimated-1m", asOf } : { ...recent, kind: "planetary-3h", asOf };
}

const KP_HISTORY_MS = 72 * 3_600_000;

/** Completed 3-hour Kp intervals from the last 72 h, oldest first: [{ value, at }]. A bad row is left out, never filled in. */
function kpHistory(rows, now) {
  if (!Array.isArray(rows)) return [];
  const byStart = new Map();
  for (const r of rows) {
    const value = num(Array.isArray(r) ? r[1] : r?.Kp);
    const at = utc(Array.isArray(r) ? r[0] : r?.time_tag);
    if (value === null || value < 0 || value > 9 || !at) continue;
    const age = now - Date.parse(at);
    if (age >= 0 && age <= KP_HISTORY_MS) byStart.set(at, { value, at });
  }
  return [...byStart.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Latest valid Kyoto quicklook Dst. Keep a stale measured value for diagnosis, but never label it live. */
export function normaliseDst(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return null;
  let best = null;
  for (const row of rows) {
    const value = num(row?.dst);
    const at = utc(row?.time_tag);
    if (value === null || !at) continue;
    const age = now - Date.parse(at);
    if (age < 0) continue;
    if (!best || Date.parse(at) > Date.parse(best.at)) best = { value, at };
  }
  if (!best) return null;
  const ageMin = Math.max(0, Math.round((now - Date.parse(best.at)) / MIN));
  return { ...best, method: "measured", ageMin, state: now - Date.parse(best.at) <= DST_MAX_AGE_MS ? "live" : "stale" };
}

/** NOAA's three-day outlook, from the scales file: the highest G level forecast, and the chance (%) of S1+ and R1-R2. */
function outlook(scales) {
  const pct = (v) => { const n = num(v); return n !== null && n >= 0 && n <= 100 ? n : null; };
  return ["1", "2", "3"].flatMap((k) => {
    const d = scales?.[k];
    if (!/^\d{4}-\d\d-\d\d$/.test(d?.DateStamp ?? "")) return [];
    const g = Number.parseInt(d.G?.Scale, 10);
    return [{ date: d.DateStamp, G: g >= 0 && g <= 5 ? g : null, S: pct(d.S?.Prob), R: pct(d.R?.MinorProb) }];
  });
}

export function normaliseWeather({ scales, kp, kp1m = null, wind, mag, kyoto = null }, now = Date.now()) {
  const current = scales?.["0"];
  if (!current?.G || !current?.S || !current?.R) throw new Error("NOAA scales: no current entry");
  const level = (o) => {
    const n = Number.parseInt(o?.Scale, 10);
    return Number.isInteger(n) && n >= 0 && n <= 5 ? n : null;
  };
  const scale = (o) => ({ level: level(o), text: clean(o?.Text, 20) || null });
  const out = { at: utc(`${current.DateStamp}T${current.TimeStamp}`), G: scale(current.G), S: scale(current.S), R: scale(current.R), kp: null, wind: null, dst: normaliseDst(kyoto, now) };
  const last = Array.isArray(kp) ? kp.at(-1) : null;
  const kpValue = num(Array.isArray(last) ? last[1] : last?.Kp);
  const kpAt = utc(Array.isArray(last) ? last[0] : last?.time_tag);
  const completed = kpValue !== null && kpValue >= 0 && kpValue <= 9 && kpAt ? { value: kpValue, at: kpAt } : null;
  out.kp = pickKp(completed, latestKp1m(kp1m), now);
  const w = Array.isArray(wind) ? wind[0] : null;
  const m = Array.isArray(mag) ? mag[0] : null;
  const speed = num(w?.proton_speed);
  const bz = num(m?.bz_gsm);
  if (speed !== null || bz !== null) out.wind = { speed, bz, bt: num(m?.bt), at: utc(w?.time_tag), bzAt: utc(m?.time_tag) };
  out.kpHistory = kpHistory(kp, now);
  out.outlook = outlook(scales);
  return out;
}

/** Luma's iCal feed -> [{ title, start, end, url }], soonest first. Unfolds lines; ignores everything else. */
export function normaliseEvents(ics) {
  if (typeof ics !== "string" || !ics.includes("BEGIN:VCALENDAR")) throw new Error("not a calendar");
  const text = ics.replace(/\r?\n[ \t]/g, "");
  const when = (v) => {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v ?? "");
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toISOString() : null;
  };
  const unescape = (v) => v.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");
  const events = [];
  for (const block of text.split("BEGIN:VEVENT").slice(1)) {
    const field = (k) => (new RegExp(`^${k}(?:;[^:\\n]*)?:(.*)$`, "m").exec(block) ?? [])[1]?.trim() ?? "";
    const id = /^UID:(evt-[A-Za-z0-9]+)@/m.exec(block)?.[1];
    const page = /https:\/\/luma\.com\/[a-z0-9]{4,20}\b/.exec(field("DESCRIPTION"))?.[0];
    const start = when(field("DTSTART"));
    const title = clean(unescape(field("SUMMARY")), 120);
    if (!start || !title || (!page && !id)) continue;
    if (/^CANCELLED$/i.test(field("STATUS"))) continue;
    events.push({ title, start, end: when(field("DTEND")) ?? start, url: page ?? `https://luma.com/event/${id}` });
  }
  return events.sort((a, b) => (a.start < b.start ? -1 : 1)).slice(-60);
}

const https = (v) => {
  try {
    const u = new URL(String(v ?? ""));
    return u.protocol === "https:" ? u.href : "";
  } catch {
    return "";
  }
};
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", pound: "£", euro: "€", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…" };
/** Feed markup -> plain text: CDATA unwrapped, tags dropped, entities decoded. Pages escape it again when they render it. */
const plain = (v) => String(v ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, " ")
  .replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]+);/gi, (m, e) => {
    const code = e[0] !== "#" ? null : e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code === null ? (NAMED[e.toLowerCase()] ?? m) : code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
const inner = (block, tag) => new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i").exec(block)?.[1] ?? "";
const rfc = (v) => {
  const t = Date.parse(String(v ?? "").trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const DAY = 86_400_000;
/** This refresh's items plus earlier ones, all under 60 days old, newest first, so a call doesn't vanish when the feed moves on. */
function keepRecent(items, prev, now, cap = 30) {
  const seen = new Set(items.map((i) => i.url));
  const old = (Array.isArray(prev) ? prev : []).filter((i) => i?.url && !seen.has(i.url));
  return [...items, ...old].filter((i) => Date.parse(i.at) > now - 60 * DAY).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, cap);
}

/** Spaceflight News API -> [{ title, url, site, at }], newest first. Titles and links only. */
export function normaliseNews(json) {
  if (!Array.isArray(json?.results)) throw new Error("news: no results array");
  return json.results
    .map((r) => ({ title: clean(r?.title, 160), url: https(r?.url), site: clean(r?.news_site, 60), at: utc(r?.published_at) }))
    .filter((n) => n.title && n.url && n.at)
    .slice(0, 10);
}

// UKRI lists every council's calls; keep the ones near our field. Matching for each member happens later (opportunities.js).
const NEAR_SPACE = /\b(space|satellites?|orbit(?:al)?|earth observation|remote sensing|launch\w*|aerospace|astronom\w*|planetary|lunar|cislunar|rockets?|telecommunications?|navigation|pnt|artificial intelligence|ai|machine learning|quantum|cyber ?security|resilien\w*)\b/i;

/** UKRI opportunities RSS -> [{ title, url, funder, summary, at }]. */
export function normaliseUkri(xml, prev = null, now = Date.now()) {
  if (typeof xml !== "string" || !/<rss[\s>]/.test(xml)) throw new Error("UKRI: not an RSS feed");
  const items = xml.split(/<item>/i).slice(1).map((b) => ({
    title: clean(plain(inner(b, "title")), 160),
    url: https(plain(inner(b, "link")).trim()),
    funder: clean(plain(inner(b, "category")), 60) || "UKRI",
    // The description ends with a coloured badge naming the council, which is already the funder.
    summary: clean(plain(inner(b, "description").replace(/<p[^>]*aria-label="Councils"[^>]*>[\s\S]*?<\/p>/gi, "")), 240),
    at: rfc(plain(inner(b, "pubDate"))),
  })).filter((i) => i.title && i.url.startsWith("https://www.ukri.org/") && i.at && NEAR_SPACE.test(`${i.title} ${i.summary}`));
  return keepRecent(items, prev, now);
}

// GOV.UK titles start with their document type ("Guidance: ..."); keep the ones about money or calls.
const CALLISH = /\b(fund\w*|grants?|calls?|competitions?|tenders?|apply|opportunit\w*|challenges?|prizes?|hackathons?|accelerat\w*|incubat\w*|programmes?)\b/i;

/** UK Space Agency Atom feed -> [{ title, url, kind, at }]. */
export function normaliseUksa(xml, prev = null, now = Date.now()) {
  if (typeof xml !== "string" || !/<feed[\s>]/.test(xml)) throw new Error("UKSA: not an Atom feed");
  const items = xml.split(/<entry>/i).slice(1).map((b) => {
    const kind = clean(plain(/<category[^>]*label="([^"]*)"/i.exec(b)?.[1]), 40);
    const title = clean(plain(inner(b, "title")), 200);
    return {
      title: clean(kind && title.startsWith(`${kind}: `) ? title.slice(kind.length + 2) : title, 160),
      url: https(plain(/<link[^>]*href="([^"]+)"/i.exec(b)?.[1])),
      kind,
      at: utc(plain(inner(b, "updated")).trim()),
    };
  }).filter((i) => i.title && i.url.startsWith("https://www.gov.uk/") && i.at && CALLISH.test(i.title));
  return keepRecent(items, prev, now);
}

/** Only a Google Sheets "Publish to web" CSV link: https://docs.google.com/spreadsheets/d/e/<id>/pub?...output=csv */
export const programmesUrl = (env) => {
  const u = String(env?.PROGRAMMES_CSV_URL ?? "").trim();
  return /^https:\/\/docs\.google\.com\/spreadsheets\/d\/e\/[A-Za-z0-9_-]{20,200}\/pub\?[A-Za-z0-9_=&-]*\boutput=csv\b[A-Za-z0-9_=&-]*$/.test(u) ? u : "";
};

/** RFC 4180 CSV -> rows of cells (quoted fields, doubled quotes, CRLF or LF). */
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// The published tab's headers, matched loosely so the sheet can keep its own wording.
const COLUMNS = {
  name: /^(name|programme|program|opportunity)$/i,
  type: /^(type|category|kind)$/i,
  funder: /^(funder|organi[sz]er|organisation|organization|provider|run by)\b/i,
  deadline: /^(deadline|closes|closing date|due|due date)$/i,
  amount: /^(amount|funding|value|prize|award|indicative value)\b/i,
  eligibility: /^(eligibility|who can apply|eligible)\b/i,
  offer: /^what you get\b/i,
  tags: /^(tags|topics|keywords)$/i,
  region: /^(region|country|where)$/i,
  url: /^(link|url|website|apply|official (?:link|url))$/i,
};
/** YYYY-MM-DD, "4 Nov 2026" or "rolling"; slashed dates are refused (04/11 means different days in the UK and US). */
const deadlineOf = (v) => {
  const s = clean(v, 40);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s))) return s;
  if (/^(rolling|open|ongoing|always open)$/i.test(s)) return "rolling";
  if (/^\d{1,2} [A-Za-z]{3,9} \d{4}$/.test(s) && Number.isFinite(Date.parse(`${s} UTC`))) return new Date(Date.parse(`${s} UTC`)).toISOString().slice(0, 10);
  return null;
};

/** The tracker's published "Public programmes" tab -> [{ name, type, funder, deadline, amount, eligibility, offer, tags, region, url }]. */
export function normaliseProgrammes(csv) {
  if (typeof csv !== "string" || /^\s*<(?:!doctype|html)/i.test(csv)) throw new Error("programmes: not CSV (is the tab published as CSV?)");
  const [head = [], ...rows] = parseCsv(csv.replace(/^\uFEFF/, ""));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, re]) => [k, head.findIndex((h) => re.test(h.trim()))]));
  if (at.name < 0 || at.url < 0) throw new Error("programmes: needs a Name and a Link column");
  const cell = (r, k, max) => (at[k] < 0 ? "" : clean(r[at[k]], max));
  return rows.map((r) => ({
    name: cell(r, "name", 140), type: cell(r, "type", 40), funder: cell(r, "funder", 80), deadline: deadlineOf(at.deadline < 0 ? "" : r[at.deadline]),
    amount: cell(r, "amount", 60), eligibility: cell(r, "eligibility", 200), offer: cell(r, "offer", 200), tags: cell(r, "tags", 200), region: cell(r, "region", 60), url: https(at.url < 0 ? "" : r[at.url]?.trim()),
  })).filter((p) => p.name && p.url).slice(0, 150);
}

// No upstream answer we use is near this size; anything bigger is refused rather than read into memory
// (the body is read through a byte cap, so a reply without a Content-Length can't get past it either).
const MAX_FEED_BYTES = 2 * 1024 * 1024;

// LL2 allows 15 anonymous calls an hour, and the Worker shares Cloudflare's outbound IPs with other users, who can
// use them up first (HTTP 429 on every refresh, seen 24 Oct 2026). An API key (The Space Devs' Patreon) lifts that.
// It's the optional Worker secret LL2_API_KEY, sent only to LL2, in its documented header `Authorization: Token <key>`
// (the 2.3.0 OpenAPI schema). Anything that isn't a plain token is ignored, so a pasted newline can't add a header.
const LL2_HOST = "ll.thespacedevs.com";
export function ll2Auth(env, url) {
  const key = typeof env?.LL2_API_KEY === "string" ? env.LL2_API_KEY.trim() : "";
  if (!/^[A-Za-z0-9]{20,100}$/.test(key) || new URL(url).host !== LL2_HOST) return null;
  return { authorization: `Token ${key}` };
}

// auth: extra headers for this one upstream. Such a request never follows a redirect, so the key can't reach
// another host; a redirect fails like any other non-2xx answer.
async function fetchText(url, fetchImpl, timeoutMs = 10_000, accept = "text/calendar", auth = null) {
  const init = { headers: { accept, "user-agent": UA, ...auth }, signal: AbortSignal.timeout(timeoutMs) };
  if (auth) init.redirect = "manual";
  const res = await fetchImpl(url, init);
  if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
  const series = url === SOURCES.rtswWind || url === SOURCES.rtswMag;
  const text = await readCapped(res, series ? 4 * 1024 * 1024 : MAX_FEED_BYTES);
  if (text === null) throw new Error(`${new URL(url).host} response too large`);
  return text;
}

async function fetchJson(url, fetchImpl, timeoutMs = 10_000, auth = null) {
  return JSON.parse(await fetchText(url, fetchImpl, timeoutMs, "application/json", auth));
}

const LOADERS = {
  events: async (f) => normaliseEvents(await fetchText(SOURCES.events, f)),
  news: async (f) => normaliseNews(await fetchJson(SOURCES.news, f)),
  ukri: async (f, env, prev, now) => normaliseUkri(await fetchText(SOURCES.ukri, f, 15_000, "application/rss+xml"), prev, now),
  uksa: async (f, env, prev, now) => normaliseUksa(await fetchText(SOURCES.uksa, f, 15_000, "application/atom+xml"), prev, now),
  programmes: async (f, env) => normaliseProgrammes(await fetchText(programmesUrl(env), f, 15_000, "text/csv")),
  // LL2's full-detail query can take ~20 s (measured 18 s on 2026-10-18); the cron can afford to wait.
  launches: async (f, env) => {
    try {
      return normaliseLaunches(await fetchJson(SOURCES.launches, f, 30_000, ll2Auth(env, SOURCES.launches)));
    } catch (err) {
      // LL2 down or rate-limited: the free RocketLaunch.Live list keeps the page live (fewer launches, credited).
      try {
        return normaliseRocketLaunch(await fetchJson(SOURCES.launchesFallback, f, 15_000));
      } catch {
        throw err; // report LL2's error; the fallback failing too keeps the previous data
      }
    }
  },
  weather: async (f, env, prev, now = Date.now(), timeoutMs = 10_000) => {
    // The storm scales are required; Kp and solar wind are extras that may be missing.
    const names = ["scales", "kp", "kp1m", "wind", "mag", "kyoto"];
    const got = await Promise.allSettled(names.map((k) => fetchJson(SOURCES[k], f, timeoutMs)));
    if (got[0].status === "rejected") throw got[0].reason;
    const [scales, kp, kp1m, wind, mag, kyoto] = got.map((r) => (r.status === "fulfilled" ? r.value : null));
    return normaliseWeather({ scales, kp, kp1m, wind, mag, kyoto }, now);
  },
};

export async function readFeed(env, name) {
  try {
    return (await env.LIVE.get(FEEDS[name].key, { type: "json", cacheTtl: KV_CACHE_TTL_S })) ?? null;
  } catch {
    return null;
  }
}

// ---- Space weather on request (GAU-293) ----
// How long one NOAA answer is served from the edge cache. With the browser's max-age=30 on /api/space-weather the
// worst case is about 60 s behind NOAA's files, against the hub's 20 s poll: within the ~90 s target.
export const WEATHER_EDGE_TTL_S = 30;
// A visitor's page waits for this at most; past it the cron's KV record is served instead.
export const WEATHER_LIVE_TIMEOUT_MS = 4_000;
// A cache key only (Workers Cache API), never a route: nothing answers this path, and assets 404 it.
const WEATHER_CACHE_PATH = "/__cache/feed-weather-v1";

let weatherMemo = null; // { rec, until }: this isolate's last answer, so a busy isolate doesn't even ask the cache
let weatherInflight = null; // one NOAA fetch per isolate at a time
/** For tests: forget this isolate's memo. */
export const resetLiveWeather = () => {
  weatherMemo = null;
  weatherInflight = null;
};

/**
 * The space-weather record for a visitor: NOAA fetched at most once per WEATHER_EDGE_TTL_S per location (isolate
 * memo, then caches.default), else the cron's KV record. Without an edge cache (tests, local dev) it is the KV
 * record, as before. The record is honest about where it came from: via "live" (fetchedAt = the NOAA fetch) or via
 * "kv" (the cron's fetchedAt, and the live attempt's error).
 */
export async function liveWeather(env, { origin, ctx, fetchImpl = fetch, now = Date.now(), cache = globalThis.caches?.default } = {}) {
  if (!cache || !origin) return readFeed(env, "weather");
  if (weatherMemo && now < weatherMemo.until) return weatherMemo.rec;
  const key = new Request(new URL(WEATHER_CACHE_PATH, origin).toString());
  try {
    const hit = await cache.match(key);
    if (hit) {
      const rec = await hit.json();
      const until = Date.parse(rec?.fetchedAt ?? "") + WEATHER_EDGE_TTL_S * 1000;
      if (rec?.data && Number.isFinite(until) && now < until) {
        weatherMemo = { rec, until };
        return rec;
      }
    }
  } catch {
    // a cache fault only costs a NOAA fetch
  }
  weatherInflight ??= (async () => {
    let rec;
    try {
      const data = await LOADERS.weather(fetchImpl, env, null, now, WEATHER_LIVE_TIMEOUT_MS);
      rec = { data, fetchedAt: iso(now), attemptAt: iso(now), error: null, via: "live" };
      const body = new Response(JSON.stringify(rec), { headers: { "content-type": "application/json", "cache-control": `max-age=${WEATHER_EDGE_TTL_S}` } });
      const put = cache.put(key, body).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(put);
      else await put;
    } catch (err) {
      const kv = await readFeed(env, "weather");
      rec = kv ? { data: kv.data ?? null, fetchedAt: kv.fetchedAt ?? null, attemptAt: iso(now), error: errorText(err), via: "kv" } : null;
    }
    // A failure is remembered as long as a success, so a NOAA outage costs one timeout per isolate per period.
    weatherMemo = { rec, until: now + WEATHER_EDGE_TTL_S * 1000 };
    return rec;
  })().finally(() => {
    weatherInflight = null;
  });
  return weatherInflight;
}

// KV's minimum edge cache (Cloudflare KV docs): visitors see a write within about 30 s instead of the 60 s default.
export const KV_CACHE_TTL_S = 30;
// The cron fires every minute, a few seconds late at most: count a feed due slightly early so it never skips a run.
const CRON_JITTER_MS = 20_000;

/** Due when the last attempt (good or failed) is a refresh period old. A failed feed is retried at its own cadence,
 * not on every run, so an upstream outage never multiplies KV writes. A record with no attempt time is due. */
export function isDue(rec, feed, now) {
  const last = Date.parse(rec?.error ? rec?.attemptAt ?? "" : rec?.fetchedAt ?? "");
  if (!Number.isFinite(last)) return true;
  return now - last >= feed.refreshMin * MIN - CRON_JITTER_MS;
}

const errorText = (err) => clean(err?.name === "TimeoutError" ? "upstream timed out" : String(err?.message ?? err), 200);

/** False for a members' feed in a public release, and for a feed that waits on a setting (PROGRAMMES_CSV_URL) that
 * isn't set, or isn't a valid published-CSV link. */
export const configured = (env, name) => (FEEDS[name].members && !isFull(env) ? false : name === "programmes" ? !!programmesUrl(env) : true);

/** Called by the cron trigger. Returns what happened to each feed, for the log. */
export async function refreshFeeds(env, { fetchImpl = fetch, now = Date.now(), force = false } = {}) {
  const results = {};
  for (const [name, feed] of Object.entries(FEEDS)) {
    if (!configured(env, name)) {
      results[name] = "not configured";
      continue;
    }
    const prev = await readFeed(env, name);
    if (!force && !isDue(prev, feed, now)) {
      results[name] = "fresh";
      continue;
    }
    try {
      // Only the scheduled refresh downloads RTSW. Never block an edge view on the history.
      const history = name === "weather" && Promise.all([SOURCES.rtswWind, SOURCES.rtswMag]
        .map(url => fetchJson(url, fetchImpl)))
        .then(([wind, mag]) => modelInputs(wind, mag, now)).catch(() => null);
      const data = await LOADERS[name](fetchImpl, env, prev?.data ?? null, now);
      if (history) data.field = await history;
      await env.LIVE.put(feed.key, JSON.stringify({ data, fetchedAt: iso(now), attemptAt: iso(now), error: null }));
      results[name] = "updated";
    } catch (err) {
      const error = errorText(err);
      await env.LIVE.put(feed.key, JSON.stringify({ data: prev?.data ?? null, fetchedAt: prev?.fetchedAt ?? null, attemptAt: iso(now), error }));
      results[name] = `failed: ${error}`;
    }
  }
  return results;
}

/** live = fresh data; stale = older than staleMin (still shown, labelled); offline = nothing to show. */
// GAU-212 / GAU-353. Re-evaluate each clock on every read, including memo and KV hits.
// Kp.asOf dates the comparison with an estimate, not the selected observation.
export function weatherSources(w, now = Date.now()) {
  const measure = (value, at, policy) => {
    const age = now - Date.parse(at ?? "");
    const valid = Number.isFinite(value) && Number.isFinite(age) && age >= 0;
    const maxAgeMin = FRESHNESS[policy].maxAgeMin;
    return { observedAt: at ?? null, ageMin: valid ? Math.round(age / MIN) : null, maxAgeMin,
      state: !valid ? "offline" : age > maxAgeMin * MIN ? "stale" : "live" };
  };
  return {
    scales: measure(["G", "S", "R"].every(k => Number.isInteger(w?.[k]?.level)) ? 1 : null, w?.at, "noaa_scales"),
    wind: measure(w?.wind?.speed > 0 ? w.wind.speed : null, w?.wind?.at, "l1_solar_wind"),
    bz: measure(w?.wind?.bz, w?.wind?.bzAt, "l1_solar_wind"),
    kp: measure(["estimated-1m", "planetary-3h"].includes(w?.kp?.kind) && w.kp.value >= 0 && w.kp.value <= 9 ? w.kp.value : null,
      w?.kp?.at, w?.kp?.kind === "estimated-1m" ? "kp_estimated_1m" : "kp_planetary_3h"),
    dst: measure(w?.dst?.method === "measured" ? w.dst.value : null, w?.dst?.at, "dst_kyoto"),
  };
}

export function weatherAt(rec, now) {
  const w = rec?.data;
  if (!w) return rec;
  const sources = weatherSources(w, now);
  const dst = w.dst ? { ...w.dst, state: sources.dst.state, ageMin: sources.dst.ageMin } : null;
  // Only /view exposes projected inputs, through publicField's independent clock checks.
  const { field, ...summary } = w;
  return { ...rec, data: { ...summary, dst }, sources };
}

export function feedState(name, rec, now = Date.now()) {
  const fetched = rec?.fetchedAt ? Date.parse(rec.fetchedAt) : NaN;
  // A successful fetch can still contain an old upstream observation (for example a static NOAA file during an
  // outage). Weather must be judged by the observation timestamps inside the record, not only by when KV was written.
  const weather = name === "weather" && rec?.data;
  const observed = weather ? Date.parse(weather.at ?? "") : NaN;
  // The required scales anchor the feed. Faster or optional readings cannot refresh that clock.
  const boundaries = [fetched, observed].filter(Number.isFinite);
  const basis = boundaries.length ? Math.min(...boundaries) : NaN;
  const ageMin = Number.isFinite(basis) ? Math.round((now - basis) / MIN) : null;
  const invalid = !Number.isFinite(fetched) || fetched > now || (weather && (!Number.isFinite(observed) || observed > now));
  const state = !rec?.data ? "offline" : invalid || ageMin > FEEDS[name].staleMin ? "stale" : "live";
  return { state, ageMin, fetchedAt: rec?.fetchedAt ?? null, observedAt: Number.isFinite(observed) ? iso(observed) : null, effectiveAt: Number.isFinite(basis) ? iso(basis) : null, attemptAt: rec?.attemptAt ?? null, error: rec?.error ?? null };
}

/** Where a launches record's items came from: "ll2" (default) or "rocketlaunch". */
export const launchesSource = (rec) => (rec?.data?.[0]?.source === "rocketlaunch" ? "rocketlaunch" : "ll2");
export const LAUNCH_CREDIT = Object.freeze({ ll2: "The Space Devs Launch Library 2", rocketlaunch: "Data by RocketLaunch.Live" });
