// A fetch() stand-in that answers the upstream URLs: five responses recorded on 17 Oct 2026 (plus a synthetic
// three-row running-Kp file, swpc-kp1m.json, in the same window), a synthetic
// Luma calendar (luma-constellation.ics: example events only, no real names or places) and synthetic
// opportunity feeds (opportunities.mjs).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCES } from "../../worker/feeds.js";
import { PROGRAMMES_URL, newsJson, programmesCsv, ukriXml, uksaAtom } from "./opportunities.mjs";

const dir = dirname(fileURLToPath(import.meta.url));
const FILES = { launches: "ll-upcoming.json", launchesFallback: "rl-next5.json", scales: "swpc-scales.json", kp: "swpc-kp.json", kp1m: "swpc-kp1m.json", wind: "swpc-wind.json", mag: "swpc-mag.json", kyoto: "swpc-kyoto.json", events: "luma-constellation.ics" };
export const RECORDED_AT = Date.parse("2026-10-17T13:00:00Z");

export const fixture = (name) => (name === "events" ? readFileSync(join(dir, FILES[name]), "utf8") : JSON.parse(readFileSync(join(dir, FILES[name]), "utf8")));

// Moves the example events by the same amount as the launches.
const shiftEvents = (ics, to) => ics.replace(/^(DT(?:START|END|STAMP)):(\d{8}T\d{6}Z)$/gm, (m, k, v) => {
  const t = Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8), +v.slice(9, 11), +v.slice(11, 13), +v.slice(13, 15)) + (to - RECORDED_AT);
  return `${k}:${new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`;
});

// Moves every launch time by the same amount, so "upcoming" stays upcoming whenever the tests run.
function shiftLaunches(json, to) {
  const d = to - RECORDED_AT;
  const move = (v) => (v ? new Date(Date.parse(v) + d).toISOString() : v);
  for (const r of json.results) Object.assign(r, { net: move(r.net), window_start: move(r.window_start), window_end: move(r.window_end) });
  return json;
}

function shiftWeather(name, json, to) {
  const d = to - RECORDED_AT;
  const move = (v) => {
    const raw = String(v ?? "");
    const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`);
    return Number.isFinite(t) ? new Date(t + d).toISOString() : v;
  };
  if (name === "scales") {
    const out = structuredClone(json);
    for (const row of Object.values(out)) {
      if (!row?.DateStamp || !row?.TimeStamp) continue;
      const t = Date.parse(`${row.DateStamp}T${row.TimeStamp}Z`);
      if (!Number.isFinite(t)) continue;
      const iso = new Date(t + d).toISOString();
      row.DateStamp = iso.slice(0, 10);
      row.TimeStamp = iso.slice(11, 19);
    }
    return out;
  }
  if (!Array.isArray(json)) return json;
  return json.map((row, i) => {
    if (Array.isArray(row)) return i === 0 ? row : [move(row[0]), ...row.slice(1)];
    return row?.time_tag ? { ...row, time_tag: move(row.time_tag) } : row;
  });
}

/**
 * makeFetch({ launches: 429 }) makes that upstream fail with the status;
 * makeFetch({}, { shiftTo: Date.now() }) replays the launches as if recorded now.
 */
export function makeFetch(failures = {}, { shiftTo } = {}) {
  const calls = [];
  const requests = []; // what each upstream was sent: url, headers, redirect mode
  const f = async (url, init = {}) => {
    const name = String(url) === PROGRAMMES_URL ? "programmes" : Object.keys(SOURCES).find((k) => SOURCES[k] === String(url));
    calls.push(name ?? String(url));
    requests.push({ url: String(url), headers: { ...init.headers }, redirect: init.redirect ?? "follow" });
    if (!name) return new Response("unexpected URL", { status: 599 });
    if (failures[name]) return new Response("upstream error", { status: failures[name] });
    const now = shiftTo ?? RECORDED_AT;
    if (name === "rtswWind" || name === "rtswMag") {
      // Synthetic paired records. At 500 km/s the first five samples reach Earth now.
      const rows = [54, 53, 52, 51, 50, 2].map(age => ({
        active: true, source: "fixture", time_tag: new Date(now - age * 60_000).toISOString(),
        ...(name === "rtswWind" ? { proton_speed: 500, proton_density: 6 } :
          { bx_gse: 1, by_gse: 3, bz_gse: -4, bx_gsm: 1, by_gsm: 3, bz_gsm: age === 2 ? 2 : -4 }),
      }));
      return Response.json(rows);
    }
    const made = { news: () => JSON.stringify(newsJson(now)), ukri: () => ukriXml(now), uksa: () => uksaAtom(now), programmes: () => programmesCsv(now) }[name];
    if (made) return new Response(made());
    if (name === "events") return new Response(shiftTo ? shiftEvents(fixture(name), shiftTo) : fixture(name), { headers: { "content-type": "text/calendar; charset=utf-8" } });
    let body = fixture(name);
    if (name === "launches" && shiftTo) body = shiftLaunches(body, shiftTo);
    // The recorded wind is exactly at expiry. Give the running preview a fresh sample, with room for browser startup.
    if (shiftTo && ["scales", "kp", "kp1m", "wind", "mag", "kyoto"].includes(name)) {
      body = shiftWeather(name, body, shiftTo + (["wind", "mag"].includes(name) ? 12 * 60_000 : 0));
    }
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  f.calls = calls;
  f.requests = requests;
  return f;
}

export const fixtureFetch = makeFetch({}, { shiftTo: Date.now() });
