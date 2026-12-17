import test from "node:test";
import assert from "node:assert/strict";
import { snapshot, replay } from "../tools/objectives.mjs";
import { weatherAt, normaliseWeather } from "../worker/feeds.js";
import { renderLiveView } from "../worker/render.js";
import { fixture, makeFetch, RECORDED_AT as now } from "./fixtures/fetch.mjs";
import { memoryKV } from "./fixtures/kv.mjs";
import { refreshFeeds, readFeed } from "../worker/feeds.js";
import { publicField } from "../worker/field.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("public worker follows the Gauss tracer and entry source", () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("../tools/build-field.mjs", import.meta.url)), "--check"]);
});

test("GAU-12: pair by spacecraft, propagate the five-minute mean, and expire the cached field", async () => {
  const env = { RELEASE: "public", LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch(), now });
  const rec = await readFeed(env, "weather");
  rec.data.wind.at = rec.data.wind.bzAt = new Date(now - 60_000).toISOString();
  const weather = weatherAt(rec, now);
  assert.equal(weather.data.field, undefined);
  const field = publicField(rec, weather, now);
  assert.equal(field.l1.bz, 2);
  assert.equal(field.arriving.samples, 5);
  assert.equal(field.drivers.bz, -4);
  assert.equal(field.drivers.by, 3);
  assert.ok(Math.abs(field.drivers.pdyn - 2.5089) < 1e-5);
  assert.equal(field.arriving.arrivedAt, new Date(now).toISOString());
  assert.equal(publicField(rec, weather, field.expiresAt), null);
  assert.equal(publicField(rec, weather, now - 1), null);
  assert.equal(publicField({ ...rec, error: "upstream" }, weather, now), null);
  rec.data.field.arriving.dynamicPressure = NaN;
  assert.equal(publicField(rec, weather, now), null);
});

test("GAU-293: lost magnetometer history leaves the independent weather summary usable", async () => {
  const env = { RELEASE: "public", LIVE: memoryKV() };
  await refreshFeeds(env, { fetchImpl: makeFetch({ rtswMag: 503 }), now });
  const rec = await readFeed(env, "weather");
  assert.equal(publicField(rec, weatherAt(rec, now), now), null);
  assert.ok(rec.data.wind.speed > 0);
  assert.equal(rec.error, null);
});

function sample() {
  return { fetchedAt: new Date(now).toISOString(), via: "live",
    data: normaliseWeather(Object.fromEntries(["scales","wind","mag","kyoto","kp"].map(k => [k, fixture(k)])), now) };
}

test("GAU-353: a cached Dst ages independently even while NOAA stays fresh", () => {
  const rec = sample();
  rec.data.dst.at = new Date(now - 121 * 60000).toISOString();
  assert.equal(rec.data.dst.state, "live");
  const current = weatherAt(rec, now);
  assert.equal(current.data.dst.state, "stale");
  assert.equal(current.data.dst.ageMin, 121);
  assert.deepEqual(replay(snapshot(rec), now).failures, ["dst stale"]);
  assert.match(renderLiveView(rec, now), /data-flow="still"[\s\S]*Kyoto · 121 min · stale[\s\S]*chip partial/);
  assert.equal(rec.data.dst.state, "live", "no mutation of a cached record");
});

test("GAU-353: missing, malformed and future observations cannot drive motion", () => {
  for (const key of ["wind", "dst", "kp", "bz", "scales"]) {
    for (const bad of [null, "bad", new Date(now + 60000).toISOString()]) {
      const rec = sample();
      if (key === "scales") rec.data.at = bad;
      else if (key === "bz") rec.data.wind.bzAt = bad;
      else rec.data[key].at = bad;
      assert.equal(replay(snapshot(rec), now).sources[key].state, "offline");
      assert.match(renderLiveView(rec, now), /data-flow="still"/);
    }
  }
  assert.equal(replay(snapshot(null), now).state, "offline");
});

test("GAU-293: fixture changes drive wind, tail and polar bands without inline styles", () => {
  const rec = sample();
  const initial = renderLiveView(rec, now);
  assert.match(initial, /data-flow="steady"/);
  assert.doesNotMatch(initial, / style=|animateMotion/);
  rec.data.wind.speed = 700;
  rec.data.wind.bz = -20;
  rec.data.kp.value = 8;
  const storm = renderLiveView(rec, now);
  assert.match(storm, /data-flow="fast"[\s\S]*rotate\(-10 470 190\)[\s\S]*polar-band" stroke-width="15"/);
  rec.error = "timeout";
  assert.match(renderLiveView(rec, now), /data-flow="still"[\s\S]*Cached fallback/);
});

test("GAU-353: only allowlisted public inputs are retained and replay is deterministic", () => {
  const rec = sample();
  const safe = snapshot({ ...rec, error: "secret", html: "secret", via: "secret", data: { ...rec.data, private: "secret" } });
  assert.doesNotMatch(JSON.stringify(safe), /secret/);
  assert.deepEqual(replay(safe, now), replay(JSON.parse(JSON.stringify(safe)), now));
  assert.deepEqual(replay(snapshot(rec), now).failures, []);
});
