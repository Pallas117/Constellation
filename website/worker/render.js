// Server-side HTML for the live sections, plus the launch calendar (.ics). Everything is escaped;
// the pages stay script-free. Times are always UTC, and every view says how old its data is.
import { LAUNCH_CREDIT, LUMA, feedState, launchesSource } from "./feeds.js";
import { FEATURES, priceLabel, TIERS } from "./tiers.js";
import { isZone, offsetLabel, wallClock, zoneLabel, zonePicker } from "./timezones.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUS = "\u2212";
const PRECISE = new Set(["SEC", "MIN", "HR"]);
const L1_KM = 1.5e6; // Sun-Earth L1, about 1.5 million km upstream of Earth
const SCALE_NAMES = { G: "geomagnetic storm", S: "solar radiation storm", R: "radio blackout" };

export const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const pad = (n) => String(n).padStart(2, "0");
const hhmm = (d) => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
const dayMon = (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;

export function whenText(netIso, precision) {
  const d = new Date(netIso);
  if (PRECISE.has(precision)) return `${dayMon(d)}, ${precision === "HR" ? "~" : ""}${hhmm(d)} UTC`;
  if (precision === "DAY") return `${dayMon(d)} (time TBC)`;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} (date TBC)`;
}

export function countdown(netIso, precision, now) {
  const ms = Date.parse(netIso) - now;
  if (!PRECISE.has(precision)) {
    if (precision !== "DAY") return `NET ${MONTHS[new Date(netIso).getUTCMonth()]}`;
    const day = (t) => Math.floor(t / 86_400_000); // calendar days, UTC
    const days = Math.max(0, day(Date.parse(netIso)) - day(now));
    return days === 0 ? "Today" : `In ${days} d`;
  }
  if (ms <= 0) return "Due now";
  const m = Math.floor(ms / 60_000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return d > 0 ? `T${MINUS}${d}\u00a0d ${h}\u00a0h` : `T${MINUS}${h}\u00a0h ${m % 60}\u00a0min`;
}

const signed = (v) => (v > 0 ? `+${v}` : v < 0 ? `${MINUS}${Math.abs(v)}` : "0");
const at = (iso) => (iso ? `${dayMon(new Date(iso))} ${hhmm(new Date(iso))} UTC` : "never");

export function chip({ state, fetchedAt, observedAt, effectiveAt }) {
  if (state === "offline") return '<span class="chip">Offline</span>';
  const displayAt = state === "stale" ? effectiveAt ?? observedAt ?? fetchedAt : fetchedAt;
  const t = displayAt ? new Date(displayAt) : null;
  if (state === "stale") return `<span class="chip stale">Stale · as of ${esc(t ? at(displayAt) : "unknown")}</span>`;
  return `<span class="chip live">Live · ${esc(t ? hhmm(t) : "")} UTC</span>`;
}

const head = (label, id, title, status) =>
  `<div class="section-head"><div><p class="label">${esc(label)}</p><h2 id="${esc(id)}">${esc(title)}</h2></div>${chip(status)}</div>`;

// Launch Library writes "Unknown Payload" when a mission isn't public yet; say that in our own words.
const mission = (m) => (/^unknown payload$/i.test(String(m ?? "").trim()) ? "payload not announced" : m);
const title = (l) => (l.vehicle && l.mission ? `${l.vehicle} · ${mission(l.mission)}` : l.name || l.vehicle);
const where = (l) => [l.provider, l.location].filter(Boolean).join(" · ");
const upcoming = (items, now) => (items ?? []).filter((l) => Date.parse(l.windowEnd ?? l.net) >= now - 3_600_000);

function levelClass(n) {
  return n >= 3 ? "lvl-3" : n >= 1 ? "lvl-1" : "";
}

export function weatherSummary(w) {
  const active = ["G", "S", "R"].filter((k) => w?.[k]?.level > 0);
  if (!active.length) return "Quiet: no geomagnetic storm, solar radiation storm or radio blackout in progress.";
  return `In progress: ${active.map((k) => `${k}${w[k].level} ${w[k].text ?? ""} ${SCALE_NAMES[k]}`.replace(/\s+/g, " ")).join(", ")}.`;
}

const scaleText = (w) =>
  ["G", "S", "R"].map((k) => (levelClass(w[k].level) ? `<span class="${levelClass(w[k].level)}">` : "<span>") + `${k}${w[k].level ?? "?"}</span>`).join(" · ");

const NB = "\u00a0"; // keep numbers with their units on one line

function windLine(w) {
  const parts = [];
  if (w.kp) parts.push(`Kp${NB}${w.kp.value.toFixed(1)}`);
  if (w.wind?.speed !== null && w.wind?.speed !== undefined) parts.push(`solar wind ${Math.round(w.wind.speed)}${NB}km/s`);
  if (w.wind?.bz !== null && w.wind?.bz !== undefined) parts.push(`Bz${NB}${signed(w.wind.bz)}${NB}nT`);
  if (w.dst?.value !== null && w.dst?.value !== undefined) parts.push(`Dst${NB}${signed(w.dst.value)}${NB}nT${w.dst.state === "stale" ? " · stale" : ""}`);
  return parts.join(" · ");
}

// Landing page: each door shows its product working instead of describing it. The doors are links,
// so these readouts contain no links; empty string = nothing to show (the door still works).
function readout(label, big, line, s) {
  const asOf = s.state === "stale" ? `<span class="as-of">as of ${esc(at(s.fetchedAt))}</span>` : "";
  return `<span class="door-now"><span class="label">${esc(label)}</span><span class="door-big">${big}</span><span class="door-line">${esc(line)}</span>${asOf}</span>`;
}

export function renderGaussDoor(rec, now = Date.now()) {
  const w = rec?.data;
  return w ? readout("Space weather now", scaleText(w), windLine(w), feedState("weather", rec, now)) : "";
}

/** The Gauss page's live strip: the sky right now, with its age. Nothing to show = nothing drawn, never a guess. */
export function renderGaussNow(rec, now = Date.now()) {
  const w = rec?.data;
  if (!w) return "";
  return `<div class="sky-now"><span class="label">Space weather now</span><span class="door-big">${scaleText(w)}</span><span class="door-line">${esc(windLine(w))}</span>${chip(feedState("weather", rec, now))}<span class="src">Source: NOAA</span></div>`;
}

/** A bounded, server-rendered live view for the public landing page. The geometry is illustrative; the readouts are NOAA data. */
export function renderLiveView(rec, now = Date.now()) {
  const w = rec?.data;
  if (!w) {
    return `<div class="live-frame live-frame-fallback" data-live-view><picture><source media="(max-aspect-ratio: 1/1)" srcset="/assets/media/gauss-live-tall.webp" width="750" height="1300"><img src="/assets/media/gauss-live-wide.webp" alt="Gauss live-view fallback: Earth, field lines and radiation belts." width="2000" height="1250" loading="lazy" decoding="async" fetchpriority="low"></picture><div class="live-frame-status" role="status" aria-live="polite"><span class="chip">Offline · fallback frame</span><span class="src">NOAA unavailable · retrying automatically</span><button class="live-refresh" type="button" data-live-refresh>Try again</button></div></div>`;
  }
  const status = feedState("weather", rec, now);
  const level = (key) => w[key]?.level ?? "?";
  const kp = w.kp?.value == null ? "?" : Number(w.kp.value).toFixed(1);
  const speed = w.wind?.speed == null ? "?" : `${Math.round(w.wind.speed)} km/s`;
  const bz = w.wind?.bz == null ? "?" : `${w.wind.bz > 0 ? "+" : ""}${Number(w.wind.bz).toFixed(0)} nT`;
  const dst = w.dst?.value == null ? "?" : `${w.dst.value > 0 ? "+" : ""}${Number(w.dst.value).toFixed(0)} nT${w.dst.state === "stale" ? " · stale" : ""}`;
  const updated = (status.state === "stale" ? status.effectiveAt ?? status.fetchedAt : status.fetchedAt) ? at(status.state === "stale" ? status.effectiveAt ?? status.fetchedAt : status.fetchedAt) : "unknown";
  const age = status.ageMin == null ? "age unknown" : status.ageMin === 0 ? "updated <1 min" : `${status.ageMin} min old`;
  const kpKind = w.kp?.kind === "estimated-1m" ? "1-minute estimate" : "3-hour planetary";
  const dstKind = w.dst ? `${w.dst.method === "measured" ? "measured" : w.dst.method} · ${w.dst.state}` : "unavailable";
  const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const storm = Math.max(0, Math.min(1, (number(w.kp?.value) - 1) / 8));
  const flow = Math.max(0.75, Math.min(1.6, number(w.wind?.speed, 400) / 450));
  const tilt = Math.max(-14, Math.min(14, number(w.wind?.bz) * 2));
  const flatpackStyle = `--flatpack-storm:${storm.toFixed(2)};--flatpack-flow:${flow.toFixed(2)};--flatpack-tilt:${tilt.toFixed(1)}deg`;
  const descriptor = `Illustrative live view with NOAA readings: G${level("G")}, S${level("S")}, R${level("R")}, Kp ${kp}, solar wind ${speed}, Bz ${bz}, Dst ${dst}.`;
  return `<div class="live-frame live-frame-data" data-live-view>
    <svg class="live-svg" viewBox="0 0 1200 720" role="img" aria-labelledby="live-view-title live-view-desc">
      <title id="live-view-title">Gauss live view · ${esc(status.state)}</title>
      <desc id="live-view-desc">${esc(descriptor)} Geometry is illustrative and not a field model.</desc>
      <defs>
        <radialGradient id="live-earth-glow" cx="50%" cy="45%" r="70%"><stop offset="0" stop-color="#0D1010"/><stop offset="1" stop-color="#050505"/></radialGradient>
        <linearGradient id="live-field-line" x1="0" x2="1"><stop stop-color="#CCFF00" stop-opacity=".12"/><stop offset=".5" stop-color="#F3F0E8" stop-opacity=".72"/><stop offset="1" stop-color="#CCFF00" stop-opacity=".12"/></linearGradient>
        <marker id="live-arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="#CCFF00"/></marker>
      </defs>
      <rect class="live-sky" width="1200" height="720"/>
      <g class="live-stars" aria-hidden="true"><circle cx="90" cy="120" r="2"/><circle cx="170" cy="580" r="1"/><circle cx="1030" cy="130" r="1.5"/><circle cx="1110" cy="560" r="2"/><circle cx="820" cy="90" r="1"/><circle cx="390" cy="650" r="1.5"/></g>
      <g class="live-wind" aria-hidden="true"><path d="M64 270H300M20 360H270M70 450H300" marker-end="url(#live-arrow)"/><text x="64" y="238">SOLAR WIND →</text></g>
      <g class="live-field" aria-hidden="true">
        <path d="M360 360C400 150 800 150 840 360C800 570 400 570 360 360Z"/>
        <path d="M410 360C445 205 755 205 790 360C755 515 445 515 410 360Z"/>
        <path d="M465 360C490 260 710 260 735 360C710 460 490 460 465 360Z"/>
        <path d="M520 360C540 305 660 305 680 360C660 415 540 415 520 360Z"/>
      </g>
      <g class="live-body" transform="translate(600 360)">
        <ellipse class="live-belt live-belt-outer" rx="188" ry="94"/>
        <ellipse class="live-belt live-belt-inner" rx="106" ry="52"/>
        <circle class="live-earth" r="66"/>
        <path class="live-aurora" d="M-34 -57C-16 -69 16 -69 34 -57M-34 57C-16 69 16 69 34 57"/>
        <circle class="live-particle live-particle-p" r="4"><animateMotion dur="3.8s" repeatCount="indefinite" path="M-106 -52C-160 -22 -160 22 -106 52"/></circle>
        <circle class="live-particle live-particle-e" r="3"><animateMotion dur="5.2s" repeatCount="indefinite" path="M188 94C245 48 245 -48 188 -94"/></circle>
      </g>
      <g class="live-readouts">
        <text class="live-kicker" x="64" y="86">GAUSS LIVE VIEW · NOAA</text>
        <text class="live-state" x="64" y="130">G${esc(level("G"))} · S${esc(level("S"))} · R${esc(level("R"))}</text>
        <text class="live-value" x="64" y="600">Kp ${esc(kp)}</text>
        <text class="live-value" x="230" y="600">WIND ${esc(speed)}</text>
        <text class="live-value" x="470" y="600">BZ ${esc(bz)}</text>
        <text class="live-value" x="680" y="600">DST ${esc(dst)}</text>
        <text class="live-note" x="64" y="646">Illustrative geometry · current values and age shown below</text>
      </g>
    </svg>
    <div class="live-flatpack" style="${flatpackStyle}" aria-hidden="true"><span class="flatpack-label">GAUSS // ANALOGUE LINK</span><span class="flatpack-stream flatpack-stream-a"></span><span class="flatpack-stream flatpack-stream-b"></span><span class="flatpack-shell flatpack-shell-a"></span><span class="flatpack-shell flatpack-shell-b"></span><span class="flatpack-scan"></span><span class="flatpack-earth"></span><span class="flatpack-dot flatpack-dot-a"></span><span class="flatpack-dot flatpack-dot-b"></span></div>
    <div class="live-telemetry" aria-label="Current NOAA space-weather readings">
      <div class="live-metric"><span class="label">Kp</span><strong>${esc(kp)}</strong><small>${esc(kpKind)}</small></div>
      <div class="live-metric"><span class="label">Solar wind</span><strong>${esc(speed)}</strong><small>Bz ${esc(bz)}</small></div>
      <div class="live-metric"><span class="label">Dst</span><strong>${esc(dst)}</strong><small>${esc(dstKind)}</small></div>
      <div class="live-metric"><span class="label">Feed age</span><strong>${esc(age)}</strong><small>${status.state === "live" ? "within freshness window" : "kept visible and labelled"}</small></div>
    </div>
    <div class="live-frame-status" role="status" aria-live="polite"><span class="chip${status.state === "live" ? " live" : status.state === "stale" ? " stale" : ""}">${status.state === "live" ? "Live" : status.state === "stale" ? "Stale" : "Offline"} · ${esc(updated)}</span><span class="src">Source: NOAA Space Weather Prediction Center · Kyoto Dst measured via SWPC</span><button class="live-refresh" type="button" data-live-refresh>Refresh</button></div>
  </div>`;
}

export function renderConstellationDoor(rec, now = Date.now()) {
  const next = upcoming(rec?.data, now)[0];
  return next ? readout("Next launch", esc(countdown(next.net, next.precision, now)), title(next), feedState("launches", rec, now)) : "";
}

/** Constellation page: the launch schedule. */
export function renderLaunches(rec, now = Date.now()) {
  const s = feedState("launches", rec, now);
  const items = upcoming(rec?.data, now).slice(0, 10);
  const top = head("01_LAUNCHES", "launches-h", "Upcoming launches, worldwide.", s);
  if (!items.length) return `${top}<p class="muted">Launch data is unavailable right now. It refreshes automatically.</p>`;
  const rows = items
    .map((l) => {
      const tags = [
        l.orbit && l.orbit !== "N/A" ? `<span class="tag">${esc(l.orbit)}</span>` : "",
        l.status ? `<span class="tag${l.status === "Go" ? " go" : l.status === "Hold" ? " hold" : ""}" title="${esc(l.statusName)}">${esc(l.status)}</span>` : "",
      ].join("");
      return (
        `<li class="launch"><div class="when"><b>${esc(countdown(l.net, l.precision, now))}</b><time datetime="${esc(l.net)}">${esc(whenText(l.net, l.precision))}</time></div>` +
        `<div class="what"><b>${esc(title(l))}</b><span>${esc(where(l))}</span></div><div class="tags">${tags}</div></li>`
      );
    })
    .join("");
  return `${top}<ol class="launches">${rows}</ol><p class="src">Source: ${esc(LAUNCH_CREDIT[launchesSource(rec)])} · updated ${esc(at(s.fetchedAt))} · every orbital launch attempt worldwide, times UTC.</p>`;
}

/** Constellation page: events from the Constellation calendar on Luma (titles, times and links only). */
// Built by hand, so every runtime prints the same "Sat 24 Oct 2026" (locale data differs between Node and Workers).
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const eventDay = (iso) => { const d = new Date(iso); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const eventTime = (iso) => `${new Date(iso).toISOString().slice(11, 16)}${NB}UTC`;
// With a zone picked (?tz=, see timezones.js) each event leads with that zone's own date and time, the zone and its
// offset named, and keeps UTC beside it: the feed's times are UTC, so that is the one reference everybody shares.
// With none, times stay UTC and say so. The day is the day in the zone, which can differ from the UTC day.
export function renderEvents(rec, now = Date.now(), tz = "UTC") {
  const local = tz !== "UTC" && isZone(tz);
  const list = Array.isArray(rec?.data) ? rec.data.filter((e) => /^https:\/\/luma\.com\//.test(e.url ?? "")) : [];
  const next = list.filter((e) => Date.parse(e.end) > now).slice(0, 6);
  const past = list.filter((e) => Date.parse(e.end) <= now).slice(-3).reverse();
  const when = (e) => {
    if (!local) return `<b>${esc(eventDay(e.start))}</b><span>${esc(eventTime(e.start))}</span>`;
    const t = Date.parse(e.start), w = wallClock(t, tz), u = new Date(t);
    return `<b>${esc(`${DAYS[w.weekday]} ${w.day} ${MONTHS[w.month]} ${w.year}`)}</b><span>${esc(`${pad(w.hour)}:${pad(w.minute)} in ${zoneLabel(tz)} (${offsetLabel(t, tz)})`)}</span>` +
      `<span>${esc(`${DAYS[u.getUTCDay()]} ${dayMon(u)}, ${eventTime(e.start)}`)}</span>`;
  };
  const item = (e) => `<li class="event"><time datetime="${esc(e.start)}">${when(e)}</time>` +
    `<a href="${esc(e.url)}" rel="noopener">${esc(e.title)}</a></li>`;
  return (next.length || past.length ? zonePicker(local ? tz : "UTC", now) : "") +
    (next.length ? `<ol class="events">${next.map(item).join("")}</ol>`
      : `<p class="muted">No events are scheduled right now. Follow the calendar on Luma to hear about the next one first.</p>`) +
    `<p class="actions"><a class="btn" href="${LUMA.page}" rel="noopener">Follow Constellation on Luma</a></p>` +
    (past.length ? `<h3 class="label events-h">Recently</h3><ol class="events past">${past.map(item).join("")}</ol>` : "") +
    (rec?.fetchedAt ? `<p class="src">Source: the Constellation calendar on Luma · updated ${esc(at(rec.fetchedAt))} · ${local ? `times in ${esc(zoneLabel(tz))}, daylight saving included, and UTC; venues are on each event page` : "times UTC; venues and local times are on each event page"}.</p>` : "");
}

/** What the Kp value covers (GAU-293): the running estimate's minute, or the completed interval and, while NOAA's
 * running estimate is updating, the minute that confirmed it is still the current value. */
export function kpWhen(kp) {
  const t = (v) => `${hhmm(new Date(v))} UTC`;
  if (kp.kind === "estimated-1m") return `Running estimate for the current 3-hour interval, ${t(kp.at)}.`;
  return `3-hour interval from ${t(kp.at)}.${kp.asOf ? ` Still current at ${t(kp.asOf)}.` : ""}`;
}

const DAY_MS = 86_400_000;
// As NOAA labels its own forecasts: 4.67 ("5-") is G1 and 5.67 is G2. Kp 9- (8.67) stays G4; only a full 9 is G5.
export const gOf = (kp) => (kp >= 9 ? 5 : Math.min(4, Math.max(0, Math.floor(kp + 0.34) - 4)));

/** The last three days of Kp as bars, placed by time, so a missing interval stays a gap. Records stored before this existed have no history. */
export function renderKpHistory(w, now = Date.now()) {
  const rows = (w?.kpHistory ?? []).filter((r) => now - Date.parse(r.at) <= 3 * DAY_MS);
  if (rows.length < 2) return "";
  const W = 720, H = 190, L = 30, B = 158, T = 14, from = now - 3 * DAY_MS;
  const x = (t) => L + ((t - from) / (3 * DAY_MS)) * (W - L), y = (kp) => B - (kp / 9) * (B - T);
  const bw = (W - L) / 24 - 5;
  const bars = rows.map((r) => {
    const x0 = Math.max(L, x(Date.parse(r.at))), g = gOf(r.value);
    const width = Math.min(bw, W - x0);
    return width <= 0 ? "" : `<rect class="${g >= 3 ? "b3" : g >= 1 ? "b1" : "b0"}" x="${x0.toFixed(1)}" y="${y(r.value).toFixed(1)}" width="${width.toFixed(1)}" height="${(B - y(r.value) + 1).toFixed(1)}"><title>Kp ${r.value.toFixed(1)}, 3 hours from ${esc(at(r.at))}</title></rect>`;
  }).join("");
  const days = [0, 1, 2, 3].map((i) => (Math.floor(from / DAY_MS) + i) * DAY_MS).filter((t) => t >= from && x(t) < W - 50)
    .map((t) => `<line class="day" x1="${x(t).toFixed(1)}" y1="${T}" x2="${x(t).toFixed(1)}" y2="${B + 6}"/><text x="${(x(t) + 5).toFixed(1)}" y="${B + 22}">${esc(dayMon(new Date(t)))}</text>`).join("");
  const peak = rows.reduce((a, b) => (b.value > a.value ? b : a));
  return `<figure class="kp72"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Kp over the last three days. Highest: ${esc(peak.value.toFixed(1))}, in the 3 hours from ${esc(at(peak.at))}.">` +
    `${days}${bars}<text x="${L - 8}" y="${(y(5) + 4).toFixed(1)}" text-anchor="end">5</text><text x="${L - 8}" y="${B}" text-anchor="end">0</text></svg>` +
    `<figcaption>Kp, last three days. Amber: a geomagnetic storm, G1 or G2. Red: G3 or stronger.</figcaption></figure>`;
}

/** NOAA's outlook for the next three days. An unknown value is "?", never 0. */
export function renderOutlook(w, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const days = (w?.outlook ?? []).filter((d) => d.date >= today);
  if (!days.length) return "";
  const p = (v) => (v === null ? "?" : `${v}%`);
  return `<h3 class="label outlook-h">NOAA's outlook</h3><ol class="outlook">${days.map((d) =>
    `<li><span class="label">${esc(dayMon(new Date(`${d.date}T00:00:00Z`)))}</span><b class="${`big ${levelClass(d.G)}`.trim()}">G${d.G ?? "?"}</b><span class="m">Radiation storm ${p(d.S)}<br>Radio blackout ${p(d.R)}</span></li>`).join("")}</ol><p class="src">Chances are for S1 or more, and R1 to R2, on each day.</p>`;
}

/** Constellation page: space weather in detail. */
export function renderWeather(rec, now = Date.now()) {
  const s = feedState("weather", rec, now);
  const w = rec?.data;
  const top = head("02_SPACE_WEATHER", "weather-h", "Space weather now.", s);
  if (!w) return `${top}<p class="muted">Space-weather data is unavailable right now. It refreshes automatically.</p>`;
  const scale = (k, name) =>
    `<article class="tile"><h3 class="label">${esc(name)}</h3><p class="${`big ${levelClass(w[k].level)}`.trim()}">${k}${w[k].level ?? "?"}</p><p class="m">${esc(w[k].text ?? "unknown")}</p></article>`;
  const kp = w.kp
    ? `<article class="tile"><h3 class="label">Planetary Kp index</h3><p class="big">${esc(w.kp.value.toFixed(1))}</p><p class="m">${esc(kpWhen(w.kp))} Kp 5 or more is a geomagnetic storm.</p></article>`
    : "";
  const speed = w.wind?.speed;
  const travel = speed > 0 ? ` · at this speed it reaches Earth in about ${Math.round(L1_KM / speed / 60)} min` : "";
  const wind = w.wind
    ? `<article class="tile"><h3 class="label">Solar wind at L1</h3><p class="big">${speed !== null ? `${esc(Math.round(speed))} km/s` : "n/a"}</p>` +
      `<p class="m">${w.wind.bz !== null ? `Bz ${esc(signed(w.wind.bz))} nT` : ""}${w.wind.bt !== null ? `, Bt ${esc(w.wind.bt)} nT` : ""}${esc(travel)}</p></article>`
    : "";
  return (
    `${top}<p class="lead">${esc(weatherSummary(w))}</p><div class="scales">${scale("G", "Geomagnetic storms")}${scale("S", "Solar radiation storms")}${scale("R", "Radio blackouts")}</div>` +
    `<div class="tiles">${kp}${wind}</div>${renderKpHistory(w, now)}${renderOutlook(w, now)}` +
    `<p class="src">Source: NOAA Space Weather Prediction Center · scales as of ${esc(at(w.at))} · updated ${esc(at(s.fetchedAt))} · G, S and R are NOAA's storm scales, from 0 (none) to 5 (extreme).</p>`
  );
}

// ---- Calendar feed (RFC 5545) ----
const icsEsc = (v) => String(v ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
const icsUid = (v) => String(v ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) || "event";
const icsTime = (iso) => iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsDate = (iso) => iso.slice(0, 10).replace(/-/g, "");
function fold(line) {
  // Lines longer than 75 octets are folded with CRLF + space (RFC 5545 3.1).
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out = [];
  let cur = "";
  for (const ch of line) {
    if (new TextEncoder().encode(cur + ch).length > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = ch;
    } else cur += ch;
  }
  out.push(cur);
  return out.join("\r\n ");
}

/** One calendar event (group calls, the planner's picked time). Calendar apps show it in local time. */
export function renderEventIcs({ uid, start, minutes, summary, description = "", url = "" }, now = Date.now()) {
  const s0 = new Date(start);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lightbound//Constellation calls//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT", `UID:${icsUid(uid)}@lightbound.uk`, `DTSTAMP:${icsTime(new Date(now).toISOString())}`,
    `DTSTART:${icsTime(s0.toISOString())}`, `DTEND:${icsTime(new Date(s0.getTime() + minutes * 60_000).toISOString())}`,
    `SUMMARY:${icsEsc(summary)}`, ...(description ? [`DESCRIPTION:${icsEsc(description)}`] : []), ...(url ? [`URL:${url}`] : []),
    "END:VEVENT", "END:VCALENDAR"];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

export function renderIcs(rec, now = Date.now()) {
  const stamp = icsTime(new Date(rec?.fetchedAt ? Date.parse(rec.fetchedAt) : now).toISOString());
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lightbound//Constellation launches//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Constellation · upcoming launches", "X-PUBLISHED-TTL:PT1H", "REFRESH-INTERVAL;VALUE=DURATION:PT1H"];
  for (const l of upcoming(rec?.data, now)) {
    if (!PRECISE.has(l.precision) && l.precision !== "DAY") continue; // no date yet: nothing to put in a calendar
    const timed = PRECISE.has(l.precision);
    const start = new Date(l.net);
    const end = timed ? new Date(Math.max(Date.parse(l.windowEnd ?? l.net), start.getTime() + 30 * 60_000)) : null;
    lines.push("BEGIN:VEVENT", `UID:${icsUid(l.id)}@lightbound.uk`, `DTSTAMP:${stamp}`,
      timed ? `DTSTART:${icsTime(start.toISOString())}` : `DTSTART;VALUE=DATE:${icsDate(l.net)}`,
      timed ? `DTEND:${icsTime(end.toISOString())}` : `DTEND;VALUE=DATE:${icsDate(new Date(start.getTime() + 86_400_000).toISOString())}`,
      `SUMMARY:${icsEsc(title(l))}`, `LOCATION:${icsEsc(l.location)}`,
      `DESCRIPTION:${icsEsc(`${l.provider}\nStatus: ${l.statusName || l.status}\nTime precision: ${l.precision}\nSource: ${LAUNCH_CREDIT[l.source === "rocketlaunch" ? "rocketlaunch" : "ll2"]} via lightbound.space/constellation`)}`,
      "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

// ---- Storm alerts anyone can follow without giving us an address: a calendar and an RSS feed, from the weather feed ----
const G_WORD = ["", "Minor", "Moderate", "Strong", "Severe", "Extreme"];
const NOT_A_WARNING = "For awareness only, not an operational warning service. Source: NOAA Space Weather Prediction Center, via lightbound.space.";

/** One entry a day: storms observed in the last three days, and storms NOAA forecasts for the next three. Quiet = none. */
export function stormDays(w, now = Date.now()) {
  const days = new Map(), today = new Date(now).toISOString().slice(0, 10);
  for (const d of w?.outlook ?? []) if (d.G >= 1 && d.date >= today) days.set(d.date, { date: d.date, G: d.G, kind: "forecast" });
  for (const r of w?.kpHistory ?? []) {
    const date = r.at.slice(0, 10), G = gOf(r.value), had = days.get(date);
    if (G < 1 || (had?.kind === "observed" && had.G >= G)) continue;
    days.set(date, { date, G, kind: "observed", kp: r.value, at: r.at }); // what was measured replaces what was forecast
  }
  return [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}
const stormTitle = (d) => (d.kind === "observed" ? `G${d.G} geomagnetic storm (${G_WORD[d.G].toLowerCase()}), observed` : `G${d.G} geomagnetic storm (${G_WORD[d.G].toLowerCase()}), NOAA forecast`);
const stormBody = (d, rec) => (d.kind === "observed" ? `Kp reached ${d.kp.toFixed(1)} in the three hours from ${at(d.at)}.` : "The strongest level NOAA expects that day.") +
  ` Read from NOAA ${at(rec.fetchedAt)}. ${NOT_A_WARNING}`;

export function renderStormsIcs(rec, now = Date.now()) {
  const stamp = icsTime(new Date(rec?.fetchedAt ? Date.parse(rec.fetchedAt) : now).toISOString());
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lightbound//Storm alerts//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Space weather storms", "X-PUBLISHED-TTL:PT1H", "REFRESH-INTERVAL;VALUE=DURATION:PT1H"];
  for (const d of rec ? stormDays(rec.data, now) : []) {
    const day = `${d.date}T00:00:00.000Z`;
    lines.push("BEGIN:VEVENT", `UID:storm-${d.date}@lightbound.uk`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${icsDate(day)}`,
      `DTEND;VALUE=DATE:${icsDate(new Date(Date.parse(day) + DAY_MS).toISOString())}`, "TRANSP:TRANSPARENT",
      `SUMMARY:${icsEsc(stormTitle(d))}`, `DESCRIPTION:${icsEsc(stormBody(d, rec))}`, "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/** A new item when a day's storm is forecast, is observed, or gets stronger (the guid carries the level), and for S and R while they last. */
export function renderStormsRss(rec, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10), w = rec?.data;
  const items = rec ? stormDays(w, now).map((d) => ({ id: `${d.kind}-G${d.G}-${d.date}`, title: `${dayMon(new Date(`${d.date}T00:00:00Z`))}: ${stormTitle(d)}`, body: stormBody(d, rec) })) : [];
  if (feedState("weather", rec, now).state === "live") for (const k of ["S", "R"]) if (w?.[k]?.level >= 1)
    items.push({ id: `now-${k}${w[k].level}-${today}`, title: `${dayMon(new Date(now))}: ${k}${w[k].level} ${SCALE_NAMES[k]} in progress`, body: `As of ${at(w.at)}. ${NOT_A_WARNING}` });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>Space weather storms</title><link>https://lightbound.space/constellation/#weather</link>` +
    `<description>Geomagnetic storms, radiation storms and radio blackouts. ${esc(NOT_A_WARNING)}</description><ttl>60</ttl>` +
    items.map((i) => `<item><title>${esc(i.title)}</title><link>https://lightbound.space/constellation/#weather</link><guid isPermaLink="false">lightbound-storm-${esc(i.id)}</guid><description>${esc(i.body)}</description></item>`).join("") +
    "</channel></rss>\n";
}

// ---- Gauss plans (from tiers.js, priced from the sales plan) ----
// Support Constellation: a Stripe Payment Link (SUPPORT_URL in wrangler.jsonc vars; not a secret). The block
// stays hidden until a well-formed link is set. Contributions go to Lightbound Limited: not a charity donation.
const SUPPORT = /^https:\/\/(buy|donate)\.stripe\.com\/[A-Za-z0-9_-]{6,}$/;
export const supportLink = (url) => (SUPPORT.test(url ?? "") ? url : "");
export function renderSupport(url) {
  const href = supportLink(url);
  return href
    ? `<div class="support"><p class="label">SUPPORT</p><h3>Help keep it free.</h3><p>Constellation is free and non-commercial. If you'd like to help keep it running, chip in whatever you like. ` +
      `It's optional and changes nothing about membership.</p><p class="actions"><a class="btn ghost" href="${esc(href)}" rel="noopener">Support Constellation</a></p></div>`
    : "";
}

// Gauss for Education: three plans; the buttons follow EDU_SALES, and the staff price is TBC until EDU_STAFF_PRICE is set.
export function renderEduActions(mode) {
  return mode === "open"
    ? `<a class="btn" href="/app/?edu=start">Start with your university email</a> <a class="btn ghost" href="/education/apply/">Department licence</a>`
    : `<a class="btn" href="/education/apply/">Register interest</a> <a class="btn ghost" href="#plans">See the plans</a>`;
}
export function renderEduPlans(mode, staffLabel) {
  const open = mode === "open";
  const plan = (stage, name, price, what, cta, now = false) =>
    `<li class="plan${now ? " now" : ""}"><span class="label">${esc(stage)}</span><h3>${esc(name)}</h3><p class="price">${esc(price)}</p><p>${esc(what)}</p><p class="actions">${cta}</p></li>`;
  const start = (label, ghost = true) => (open ? `<a class="btn${ghost ? " ghost" : ""}" href="/app/?edu=start">${esc(label)}</a>` : `<span class="btn ghost" aria-disabled="true">Opening soon</span>`);
  return `<ol class="plans three">` +
    plan("Students", "Student", "Free", "With your university email, for a year at a time. Renew with the same check.", start("Start free", false), true) +
    plan("Staff and research", "Staff and research", staffLabel, "Month to month: cancel any time, and a full refund if you're not satisfied. For lecturers, teaching assistants and research groups.", staffLabel === "Price TBC" ? `<span class="btn ghost" aria-disabled="true">Price TBC</span>` : start("Start")) +
    plan("Departments", "Department licence", "Quoted per year", "Every course in a department, quoted per year.", `<a class="btn ghost" href="/education/apply/">Ask for a quote</a>`) +
    `</ol><p class="note">For teaching and non-commercial research. Gauss is advisory: it shows evidence and never commands a spacecraft.<!--full--> Already signed up? <a href="/app/">Sign in</a>.<!--/full--></p>`;
}

// The public release (release.js) offers pilots only: the later plans are shown, with prices, as in development.
export function renderPlans(full = true) {
  const cards = TIERS.map((t) => {
    const first = t.id === "pilot";
    const cta = first ? "Start with a pilot" : !full ? `Ask about ${t.name}` : t.billing === "invoice" ? `Scope ${t.name.toLowerCase()}` : `Apply for ${t.name}`;
    return `<li class="plan${first ? " now" : ""}"><span class="label">${esc(first || full ? t.stage : "In development")}</span><h3>${esc(t.name)}</h3>` +
      `<p class="price">${esc(priceLabel(t))}</p><p>${esc(t.outcome)}</p>` +
      `<ul class="ticks">${t.features.map((id) => `<li>${esc(FEATURES[id])}</li>`).join("")}</ul><p class="m">${esc(t.entry)}</p>` +
      `<p class="actions"><a class="btn${first ? "" : " ghost"}" href="/gauss/apply/?plan=${esc(t.id)}">${esc(cta)}</a></p></li>`;
  }).join("");
  return `<ol class="plans">${cards}</ol>` +
    `<p class="note">Your price is a fixed quote inside the range, agreed from your scope before you pay. Project work is billed by milestone. ` +
    `Every plan is advisory: Gauss shows evidence and never commands a spacecraft. ` +
    (full ? `Already a customer? <a href="/app/">Sign in</a>.</p>` : `Today we take on design-partner pilots; the later plans are in development and follow a pilot.</p>`) +
    `<p class="note"><strong>Later, a strategic option:</strong> Federated Bridge Node, a hosted-payload or in-orbit demonstration, considered only after the stages before it. Future work, not on sale.</p>`;
}
