import test from "node:test";
import assert from "node:assert/strict";
import { snapshot, replay } from "../tools/objectives.mjs";
import { weatherAt, normaliseWeather } from "../worker/feeds.js";
import { renderLiveView } from "../worker/render.js";
import { fixture, RECORDED_AT as now } from "./fixtures/fetch.mjs";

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
