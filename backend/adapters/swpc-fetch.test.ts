import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { SWPC_VALIDATED_MAX, clearSwpcValidators, fetchSwpcJsonConditional } from "./swpc-fetch.js";

// Conditional GET for the 20 s NOAA/GOES polls (GAU-293): a 304 reuses the last parsed body, so polling three
// times as often adds no downloads while the file is unchanged.
const URL_A = "https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json";
const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
  clearSwpcValidators();
});

type Seen = { url: string; headers: Record<string, string> };
function stub(answers: Array<() => Response>): Seen[] {
  const seen: Seen[] = [];
  let i = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
    return answers[Math.min(i++, answers.length - 1)]();
  }) as typeof fetch;
  return seen;
}
const ok = (body: unknown, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status: 200, headers });
const notModified = () => new Response(null, { status: 304 });

test("SWPC conditional GET: sends the validators back and reuses the parsed body on 304", async () => {
  const seen = stub([ok([{ v: 1 }], { etag: '"abc"', "last-modified": "Thu, 10 Dec 2026 15:22:17 GMT" }), notModified]);
  const first = await fetchSwpcJsonConditional(URL_A, "NOAA SWPC rtsw_wind_1m.json");
  assert.deepEqual(seen[0].headers, {}, "nothing to validate on the first request");
  const second = await fetchSwpcJsonConditional(URL_A, "NOAA SWPC rtsw_wind_1m.json");
  assert.deepEqual(seen[1].headers, { "if-none-match": '"abc"', "if-modified-since": "Thu, 10 Dec 2026 15:22:17 GMT" });
  assert.equal(second, first, "the 304 returns the body parsed from the 200");
});

test("SWPC conditional GET: a changed file (200) replaces the stored body and validators", async () => {
  const seen = stub([ok([1], { etag: '"v1"' }), ok([2], { etag: '"v2"' }), notModified]);
  await fetchSwpcJsonConditional(URL_A, "x");
  assert.deepEqual(await fetchSwpcJsonConditional(URL_A, "x"), [2]);
  assert.deepEqual(await fetchSwpcJsonConditional(URL_A, "x"), [2]);
  assert.equal(seen[2].headers["if-none-match"], '"v2"');
});

test("SWPC conditional GET: no validators, nothing stored; errors name the product; other hosts refused", async () => {
  const seen = stub([ok([1]), ok([1]), () => new Response("down", { status: 503 })]);
  await fetchSwpcJsonConditional(URL_A, "x");
  await fetchSwpcJsonConditional(URL_A, "x");
  assert.deepEqual(seen[1].headers, {}, "without ETag/Last-Modified every poll is a plain GET");
  await assert.rejects(fetchSwpcJsonConditional(URL_A, "NOAA SWPC rtsw_wind_1m.json"), /^Error: NOAA SWPC rtsw_wind_1m\.json returned HTTP 503$/);
  // A 304 with nothing stored (e.g. after a restart, from a proxy) is an error, never an empty body.
  stub([notModified]);
  await assert.rejects(fetchSwpcJsonConditional(URL_A, "x"), /HTTP 304/);
  await assert.rejects(fetchSwpcJsonConditional("https://example.com/x.json", "x"), /Refused a feed outside/);
});

test("SWPC conditional GET: the stored set is capped", async () => {
  stub([ok([1], { etag: '"e"' })]);
  for (let i = 0; i < SWPC_VALIDATED_MAX + 5; i++) await fetchSwpcJsonConditional(`https://services.swpc.noaa.gov/json/f${i}.json`, "x");
  const seen = stub([notModified]);
  // The oldest entries were evicted: a 304 for the first URL now has nothing to reuse.
  await assert.rejects(fetchSwpcJsonConditional("https://services.swpc.noaa.gov/json/f0.json", "x"), /HTTP 304/);
  assert.deepEqual(seen[0].headers, {}, "evicted: no validators sent");
  assert.ok(await fetchSwpcJsonConditional(`https://services.swpc.noaa.gov/json/f${SWPC_VALIDATED_MAX + 4}.json`, "x"));
});
