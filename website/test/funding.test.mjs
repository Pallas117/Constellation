// The public funding list on /constellation/ (GAU-174, GAU-251): open in both releases, honest about its age,
// and limited to what each source lets us republish.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../worker/index.js";
import { refreshFeeds } from "../worker/feeds.js";
import { renderFunding } from "../worker/opportunities.js";
import { makeFetch } from "./fixtures/fetch.mjs";
import { PROGRAMMES_URL } from "./fixtures/opportunities.mjs";
import { memoryKV } from "./fixtures/kv.mjs";

const pub = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const ASSETS = {
  async fetch(input) {
    const { pathname } = new URL(input.url ?? input);
    const file = join(pub, pathname.endsWith("/") ? `${pathname}index.html` : pathname);
    if (!existsSync(file) || !statSync(file).isFile()) return new Response("not found", { status: 404 });
    return new Response(await readFile(file), { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};
async function get(env, path) {
  const pending = [];
  const res = await worker.fetch(new Request(`https://lightbound.space${path}`), env, { waitUntil: (p) => pending.push(p), passThroughOnException() {} });
  await Promise.all(pending);
  return res;
}
const fundingOf = (html) => html.match(/<section id="funding"[\s\S]*?<\/section>/)[0];

const NOW = Date.parse("2026-12-16T08:00:00Z");
const day = (n) => new Date(NOW + n * 86_400_000).toISOString();
const rec = (data, fetchedAt = new Date(NOW - 3_600_000).toISOString()) => ({ data, fetchedAt, attemptAt: fetchedAt, error: null });
const prog = (name, deadline, extra = {}) => ({ name, type: "Grant", funder: "Example Agency", deadline, amount: "Up to £50k", eligibility: "UK companies", region: "UK", offer: "", tags: "", url: "https://p.example.test/", ...extra });
const call = { title: "Example flood call", url: "https://www.ukri.org/opportunity/example/", funder: "Innovate UK", summary: "SUMMARY-MUST-NOT-APPEAR", at: day(-2) };
const notice = { title: "Example student call", url: "https://www.gov.uk/government/publications/example", kind: "Guidance", at: day(-1) };

for (const RELEASE of ["public", "full"]) {
  test(`funding: the ${RELEASE} release shows programmes and calls on /constellation/ without a sign-in`, async () => {
    const env = { ASSETS, LIVE: memoryKV(), DATA: memoryKV(), RELEASE, PROGRAMMES_CSV_URL: PROGRAMMES_URL };
    const done = await refreshFeeds(env, { fetchImpl: makeFetch({}, { shiftTo: Date.now() }) });
    assert.deepEqual([done.programmes, done.ukri, done.uksa], ["updated", "updated", "updated"]);
    assert.equal(done.news, RELEASE === "full" ? "updated" : "not configured", "headlines stay members-only");
    const html = fundingOf(await (await get(env, "/constellation/")).text());
    for (const want of [/Example Space Accelerator/, /Example Business Incubation Centre/, /satellite data for flood resilience/, /Example student hackathon call/]) assert.match(html, want);
    assert.doesNotMatch(html, /Example closed grant|Example bad link|Example without a link|javascript:/);
    const health = await (await get(env, "/api/health")).json();
    assert.equal(health.feeds.programmes.state, "live", "health covers the public funding feeds");
    assert.equal(health.ok, true);
  });
}

test("funding: works before the tracker's CSV link is set, and unsetting it takes the programmes down at once", async () => {
  const LIVE = memoryKV();
  const env = { ASSETS, LIVE, RELEASE: "public" };
  const f = makeFetch({}, { shiftTo: Date.now() });
  assert.equal((await refreshFeeds({ ...env, PROGRAMMES_CSV_URL: PROGRAMMES_URL }, { fetchImpl: f })).programmes, "updated");
  const html = fundingOf(await (await get(env, "/constellation/")).text());
  assert.match(html, /satellite data for flood resilience/);
  assert.doesNotMatch(html, /Example Space Accelerator|Programmes we track/);
});

test("funding: nearest deadline first, then rolling, then undated; closed ones are gone", () => {
  const html = renderFunding({ programmes: rec([prog("Undated", null), prog("Rolling one", "rolling"), prog("Later", "2027-03-01"), prog("Soon", "2026-12-20"), prog("Closed", "2026-12-15")]) }, NOW);
  assert.deepEqual([...html.matchAll(/<h3><a [^>]*>([^<]+)</g)].map((m) => m[1]), ["Soon", "Later", "Rolling one", "Undated"]);
  assert.match(html, /Closes 20 Dec 2026 \(4 days\)/);
});

test("funding: UKRI's text is never republished, only title, funder, date and link", () => {
  const html = renderFunding({ ukri: rec([call]), uksa: rec([notice]) }, NOW);
  assert.match(html, /Example flood call/);
  assert.match(html, /Innovate UK/);
  assert.match(html, /Posted 14 Dec 2026/);
  assert.doesNotMatch(html, /SUMMARY-MUST-NOT-APPEAR/);
  assert.match(html, /Open Government Licence v3\.0/);
});

test("funding: says when it was updated, flags old data, and is calm when there is nothing", () => {
  const fresh = renderFunding({ programmes: rec([prog("A", "rolling")]), ukri: rec([call], day(-0.5)) }, NOW);
  assert.match(fresh, /last read 15 Dec 2026/, "the oldest source's date, never the newest");
  assert.doesNotMatch(fresh, /chip stale/);
  assert.match(renderFunding({ programmes: rec([prog("A", "rolling")], day(-5)) }, NOW), /chip stale[^>]*>Stale/);
  for (const none of [{}, { ukri: rec([]) }, { programmes: { data: null, fetchedAt: null, error: "HTTP 500" } }]) {
    const html = renderFunding(none, NOW);
    assert.match(html, /No open calls to show right now/);
    assert.doesNotMatch(html, /undefined|null|HTTP 500|NaN/);
  }
});

test("funding: listing text is escaped", () => {
  assert.doesNotMatch(renderFunding({ programmes: rec([prog("<script>x</script>", "rolling", { eligibility: '"><img src=x>' })]) }, NOW), /<script>|<img/);
});
