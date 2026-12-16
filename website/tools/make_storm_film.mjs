// Records a real storm from the Gauss app's own 3D walkthrough, for /gauss/storms/. One frame per step of the replay clock.
// Everything on screen is the app drawing the archived storm: nothing is drawn here, and no account or live data is used
// (every /api call is answered in the browser, as in tests/e2e/helpers/mockUiApis.ts).
//
//   APP=http://127.0.0.1:8080 node website/tools/make_storm_film.mjs may-2024 <frames dir>   (any running build of the app)
//   <venv>/bin/python website/tools/encode_film.py <frames dir> may-2024
//   node website/tools/make_storm.mjs
//
// Any storm in backend/replay/events/ works. The app ships one storm; the others are replayed here and handed to it in place of that file.
//
// From a worktree without node_modules, point REPO at a checkout that has them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const root = join(import.meta.dirname, "..", "..");
const repo = process.env.REPO ?? root;
const require = createRequire(join(repo, "package.json"));
const { chromium } = require("playwright");
const APP = process.env.APP ?? "http://127.0.0.1:8080", [, , ID, OUT] = process.argv;
if (!OUT || !/^[a-z0-9-]+$/.test(ID)) throw new Error("usage: make_storm_film.mjs <event id> <frames dir>");
const STOP = process.env.STOP ?? "The shield is pushed in"; // whose camera to use: side on, the Sun to the right
const STEP_MS = Number(process.env.STEP_MIN ?? 5) * 60_000;
mkdirSync(OUT, { recursive: true });

// The same replay the app's own file comes from (scripts/replay/walkthrough-data.ts).
(await import(pathToFileURL(require.resolve("tsx/esm/api")).href)).register();
const { loadArchive, replayArchive } = await import(pathToFileURL(join(repo, "backend", "replay", "replay.ts")).href);
const { walkthroughData } = await import(pathToFileURL(join(repo, "backend", "replay", "walkthrough.ts")).href);
const file = join(root, "backend", "replay", "events", `${ID}.json.gz`);
const archive = loadArchive(file), points = [];
const { records, summary } = await replayArchive(archive, { points });
const data = walkthroughData(archive, { records, points, summary });
// The film must show the storm the tests vouch for, not a changed or half-built replay.
const golden = JSON.parse(readFileSync(join(root, "backend", "replay", "golden", `${ID}.json`), "utf8"));
if (data.recordsSha256 !== golden.recordsSha256) throw new Error(`${ID}: this replay does not match backend/replay/golden`);
// The app orders its camera stops by the ring-current minimum, which the scene itself never draws (sceneDrivers). In a storm
// that starts inside an older one that minimum is the first reading, and the camera goes to the wrong stop: put it last.
data.samples.forEach((s, i) => { s.dst = -i; });
const { kp } = JSON.parse(gunzipSync(readFileSync(file)));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// The stamp: the moment, and the Kp NOAA gave for the three hours it falls in (as in the chart on the page).
const stamp = (ms) => {
  const d = new Date(ms), k = kp.find(([a, b]) => Date.parse(a) <= ms && ms < Date.parse(b)) ?? kp.at(-1);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.toISOString().slice(11, 16)} UT  ·  Kp ${k[2]}`;
};

const now = new Date().toISOString(), later = new Date(Date.now() + 3_600_000).toISOString();
const session = { session: { id: "film", userId: "film", token: "film", createdAt: now, updatedAt: now, expiresAt: later, ipAddress: null, userAgent: null },
  user: { id: "film", email: "film@example.test", emailVerified: true, createdAt: now, updatedAt: now, name: "Film", image: null, role: "operator" } };

const browser = await chromium.launch({ args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  await page.route((u) => /^\/(api|ws|functions)\//.test(u.pathname), (r) => {
    const auth = /get-session/.test(r.request().url());
    return r.fulfill({ status: auth ? 200 : 404, contentType: "application/json", body: JSON.stringify(auth ? session : { error: "not used" }) });
  });
  await page.route(/\/may-2024[^/]*\.js(on)?(\?.*)?$/, (r) => r.fulfill({ contentType: "text/javascript", body: `export default ${JSON.stringify(data)};` }));
  await page.goto(`${APP}/heliophysics`);
  await page.getByRole("button", { name: /Storm walkthrough/ }).click({ timeout: 60_000 });
  await page.getByRole("button", { name: new RegExp(STOP) }).click();
  await page.waitForTimeout(Number(process.env.SETTLE_MS ?? 9000)); // scene layers load and the camera glides into place
  await page.getByRole("button", { name: new RegExp(STOP) }).click(); // again: a camera asked for while layers load can stop short
  await page.waitForTimeout(4000);
  const slider = page.locator('section[aria-label="Storm walkthrough"] input[type=range], [aria-label="Storm walkthrough"] input[type=range]').first();
  const { min, max } = await slider.evaluate((e) => ({ min: Number(e.min), max: Number(e.max) }));
  if (process.env.DEBUG) { await page.screenshot({ path: join(OUT, "ui.png") }); console.log(await page.evaluate(() => ({ canvas: [...document.querySelectorAll("canvas")].map((c) => [c.width, c.height]), gl: (() => { const g = document.createElement("canvas").getContext("webgl2"); return g && g.getParameter(g.getExtension("WEBGL_debug_renderer_info")?.UNMASKED_RENDERER_WEBGL ?? 7937); })() }))); }
  await page.addStyleTag({ content: "body *{visibility:hidden!important}canvas,#stamp{visibility:visible!important}#stamp{position:fixed;left:32px;top:28px;z-index:99;font:700 22px 'JetBrains Mono',monospace;color:#F3F0E8;background:#050505b3;padding:6px 10px;border-radius:4px;white-space:pre}" });
  await page.evaluate(() => document.body.append(Object.assign(document.createElement("div"), { id: "stamp" })));
  const times = [];
  const limit = Number(process.env.LIMIT ?? Infinity);
  for (let ms = min; ms <= max && times.length < limit; ms += process.env.LIMIT ? (max - min) / (limit - 1) : STEP_MS) {
    // React listens for the native setter plus an input event.
    await slider.evaluate((e, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, String(v)); e.dispatchEvent(new Event("input", { bubbles: true })); }, ms);
    await page.evaluate((t) => { document.getElementById("stamp").textContent = t; }, stamp(ms));
    await page.waitForTimeout(Number(process.env.FRAME_MS ?? 250)); // field lines are re-traced for each moment
    await page.screenshot({ path: join(OUT, `f${String(times.length).padStart(4, "0")}.png`) });
    times.push(new Date(ms).toISOString());
  }
  writeFileSync(join(OUT, "times.json"), JSON.stringify(times));
  console.log(`${times.length} frames, ${times[0]} to ${times.at(-1)}`);
} finally { await browser.close(); }
