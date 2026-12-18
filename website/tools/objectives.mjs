// Public website evidence only. No credentials, raw responses, visitor identifiers or model writes.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { feedState, weatherSources } from "../worker/feeds.js";

export const plan = {
  feeds: ["GAU-212", "GAU-293", "GAU-301", "GAU-353"],
  scene: ["GAU-12", "GAU-137", "GAU-353"],
  pilot: ["GAU-72", "GAU-73", "P-GAU-18"],
};

const timestamp = v => Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const number = v => Number.isFinite(v) ? v : null;
const sha = v => /^[a-f0-9]{40}$/.test(v) ? v : null;

// Restrict the replay input to the numeric observations and their clocks.
export function snapshot(view) {
  const w = view?.data;
  const scale = key => ({ level: number(w[key]?.level) });
  return {
    fetchedAt: timestamp(view?.fetchedAt),
    via: ["live", "kv"].includes(view?.via) ? view.via : "unknown",
    error: view?.error ? "upstream failure" : null,
    data: !w ? null : {
      at: timestamp(w.at), G: scale("G"), S: scale("S"), R: scale("R"),
      wind: { speed: number(w.wind?.speed), at: timestamp(w.wind?.at), bz: number(w.wind?.bz), bzAt: timestamp(w.wind?.bzAt) },
      kp: { value: number(w.kp?.value), at: timestamp(w.kp?.at), kind: ["estimated-1m","planetary-3h"].includes(w.kp?.kind) ? w.kp.kind : null },
      dst: { value: number(w.dst?.value), at: timestamp(w.dst?.at), method: w.dst?.method === "measured" ? "measured" : "unknown" },
    },
  };
}

export function replay(input, now) {
  const sources = weatherSources(input.data, now);
  const state = feedState("weather", input, now).state;
  const failures = Object.entries(sources).filter(([, s]) => s.state !== "live").map(([k,s]) => k + " " + s.state);
  if (state !== "live") failures.push("weather " + state);
  if (input.error) failures.push(input.error);
  return { sources, state, failures };
}

const logDir = fileURLToPath(new URL("../logs/", import.meta.url));
const hashInput = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");

export function replaySaved(entry) {
  assert.equal(hashInput(entry.input), entry.inputHash, "replay input changed");
  const actual = replay(entry.input, Date.parse(entry.checkedAt));
  assert.deepEqual(actual, entry.replay, "source verdict changed since the original run");
  return actual;
}

export function remember(report, dir = logDir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, report.mode + "-objectives.json");
  let history = [];
  try { history = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const previous = history.at(-1);
  const failed = Object.keys(plan).filter(k => report.checks[k].length);
  const recovered = (previous?.failed ?? []).filter(k => !failed.includes(k));
  const entry = { ...report, failed, recovered, id: randomUUID(),
    inputHash: hashInput(report.input),
    reviewer: "deterministic-v1", model: null, asep: "unconfirmed",
    review: failed.length ? "Replay locally. Compare source ages and delivery failures. Propose a fixture and correction for human review." : null,
  };
  const tmp = file + "." + entry.id;
  writeFileSync(tmp, JSON.stringify([...history.slice(-29), entry], null, 2), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
  return { file, failed, recovered };
}

export async function checkObjectives(browser, base, production, out) {
  const start = Date.now();
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", cwd: fileURLToPath(new URL("../../", import.meta.url)) }).trim();
  const revision = git("rev-parse", "HEAD");
  const dirty = !!git("status", "--porcelain", "--", "website", "package.json", "shared/policy");
  const checks = { feeds: [], scene: [], pilot: [] };
  const report = { mode: production ? "production" : "fixture", revision, dirty, plan, checks,
    unverified: ["GAU-295 hub", "GAU-293 hub latency", "GAU-72 paid pilot", "Search impressions", "GAU-353 model review"] };
  const get = async (path, json = true) => {
    const res = await fetch(base + path, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw Error("HTTP " + res.status);
    return json ? res.json() : res.text();
  };
  const [health, view, robots, sitemap] = await Promise.allSettled([
    get("/api/health"), get("/api/space-weather/view"), get("/robots.txt", false), get("/sitemap.xml", false),
  ]);
  const now = Date.now();
  report.checkedAt = new Date(now).toISOString();
  report.deployed = sha(health.value?.source);
  report.input = snapshot(view.value);
  report.replay = replay(report.input, now);
  checks.feeds.push(...report.replay.failures);
  if (!health.value?.ok || health.value.release !== "public" || health.value.feeds?.weather?.state !== "live") checks.feeds.push("health");
  if (production && (report.deployed !== revision || dirty)) checks.feeds.push("release differs from checkout");
  if (production && report.input.via !== "live") checks.feeds.push("edge fallback");
  if (view.value?.state !== "live" || !view.value?.html?.includes("data-live-view")) checks.feeds.push("view endpoint");
  for (const [key, source] of Object.entries(report.replay.sources)) {
    if (view.value?.sources?.[key]?.state !== source.state) checks.feeds.push(key + " label mismatch");
  }
  if (!robots.value?.includes("Sitemap: https://lightbound.space/sitemap.xml") ||
      /^Disallow:\s*\/(?:gauss\/?|)\s*$/im.test(robots.value)) checks.pilot.push("robots");
  for (const path of ["/", "/gauss/", "/gauss/apply/"]) {
    if (!sitemap.value?.includes("<loc>https://lightbound.space" + path + "</loc>")) checks.pilot.push("sitemap " + path);
  }
  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 810 }, hasTouch: width === 375, isMobile: width === 375 });
    page.setDefaultTimeout(5000);
    try {
      report.field ??= {};
      report.field[width] = await auditScene(page, base, width, out, production);
      console.log("field", width, report.field[width]);
    } catch (e) {
      checks.scene.push("scene " + width + " " + e.name);
      console.error(e.message.slice(0, 240));
    }
    try {
      report.funnel ??= {};
      report.funnel[width] = await auditPilot(page, base, production);
    } catch (e) {
      checks.pilot.push("pilot " + width + " " + e.name);
      console.error(e.message.slice(0, 240));
    } finally { await page.close(); }
  }
  report.elapsedMs = Date.now() - start;
  report.runnerPeakKiB = process.resourceUsage().maxRSS;
  const result = remember(report);
  for (const [key, issues] of Object.entries(checks)) console.log(key, plan[key].join(", "), issues.length ? issues.join(", ") : "OK");
  console.log(report.mode, result.file, "recovered", result.recovered, "unverified", report.unverified);
  return result.failed.length;
}

async function auditScene(page, base, width, out, production) {
  const errors = [];
  // Intercept before the first navigation. Synthetic consent never reaches the Worker.
  const captured = [];
  await page.route("**/api/live-usage", async route => {
    const headers = await route.request().allHeaders();
    if (headers.cookie || headers.referer || headers.authorization) errors.push("unexpected analytics headers");
    captured.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  page.on("request", request => {
    if (new URL(request.url()).origin !== new URL(base).origin) errors.push("external resource");
  });
  page.on("pageerror", () => errors.push("runtime error"));
  page.on("console", m => { if (/content security policy/i.test(m.text())) errors.push("CSP violation"); });
  const endpoint = "**/api/space-weather/view*";
  const [ready] = await Promise.all([page.waitForResponse(endpoint), page.goto(base + "/")]);
  assert.equal(ready.status(), 200);
  const root = page.locator("[data-live-view]");
  const refresh = root.locator("[data-live-refresh]");
  const inputs = (await ready.json()).field;
  assert.ok(inputs?.drivers, "Earth arrival missing from view");
  const stream = root.locator(".orbit-wind");
  await page.locator(".jump-live").click();
  await root.locator("[data-orbit]").waitFor();
  await page.locator(".field-pilot").click({ trial: true });
  await stream.waitFor();
  await page.waitForFunction(() => document.querySelector(".hero .film").paused);
  assert.equal(await root.locator(".live-flatpack").isVisible(), false);
  assert.equal(await root.locator(".live-flatpack").evaluate(el => el.getAnimations({ subtree: true }).length), 0);
  assert.equal(await root.locator(".projection").count(), 1);
  await refresh.click({ trial: true });
  assert.equal(await root.locator(".live-metric").count(), 4);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // Capture the actual viewport. A tall element screenshot places the fixed header in the middle of the field.
  await page.locator("#enter").evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
  assert.equal(await page.locator(".field-pilot").evaluate(el => getComputedStyle(el).color), "rgb(5, 5, 5)", "pilot label must stay dark after hover");
  await page.screenshot({ path: join(out, "live-" + width + ".png") });
  const path = root.locator(".orbit-closed");
  const initial = await path.getAttribute("d");
  assert.match(await root.locator(".field-estimate").innerText(), /Estimated at Earth/);
  assert.ok(await root.locator(".field-estimate b").evaluateAll(cells =>
    cells.length === 4 && cells.every(cell => cell.scrollWidth <= cell.clientWidth &&
      cell.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(cell).lineHeight)))), "split or clipped field units");
  assert.match(await root.locator(".live-telemetry").innerText(), /Bz at L1/i);
  const tilt = root.getByRole("button", { name: "Tilt up" });
  if (width === 375) await tilt.tap();
  else await tilt.press("ArrowUp");
  await page.waitForFunction(() => document.querySelector("[data-orbit] output").textContent.includes("19°"));
  await root.locator('[data-turn="reset"]').click();
  await page.waitForFunction(d => document.querySelector(".orbit-closed").getAttribute("d") === d, initial);
  const right = root.locator('[data-turn="15"]');
  if (width === 375) await right.tap();
  else await right.press("ArrowRight");
  await page.waitForFunction(d => document.querySelector(".orbit-closed").getAttribute("d") !== d, initial);
  const stats = await root.evaluate(async el => {
    const button = el.querySelector('[data-turn="15"]');
    const intervals = [];
    let last;
    for (let i = 0; i <= 30; i++) {
      const now = await new Promise(requestAnimationFrame);
      if (i) intervals.push(now - last);
      last = now;
      button.click();
    }
    intervals.sort((a,b) => a - b);
    return { mode: el.dataset.model, traceMs: Number(el.dataset.traceMs), lines: Number(el.dataset.lines),
      medianFrameMs: +intervals[15].toFixed(1), p95FrameMs: +intervals[28].toFixed(1) };
  });
  await root.locator('[data-turn="reset"]').click();
  await page.waitForFunction(d => document.querySelector(".orbit-closed").getAttribute("d") === d, initial);
  const node = await stream.elementHandle();
  const poll = async () => {
    await Promise.all([page.waitForRequest(endpoint), refresh.click()]);
    await root.locator("[data-live-refresh]:enabled").waitFor();
  };
  await poll();
  assert.ok(await node.evaluate(el => el.isConnected), "refresh restarted the scene");
  assert.equal(await stream.evaluate(el => el.getAnimations().length), 1);
  assert.ok(await stream.evaluate(el => Math.abs(el.getAnimations()[0].playbackRate -
    Math.max(0.5, Math.min(2, Number(el.closest("[data-live-view]").dataset.arrivalSpeed) / 450))) < 0.01), "wind speed not applied");
  const phase = () => stream.evaluate(el => getComputedStyle(el).strokeDashoffset);
  const before = await phase();
  await page.waitForFunction(previous => getComputedStyle(document.querySelector(".orbit-wind")).strokeDashoffset !== previous, before);
  await root.locator("[data-live-motion]").click();
  assert.equal(await stream.evaluate(el => el.getAnimations()[0].playState), "paused");
  await root.locator("[data-live-motion]").click();
  assert.equal(await stream.evaluate(el => el.getAnimations()[0].playState), "running");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await stream.evaluate(el => el.getAnimations().length), 0);
  // Intercept only this isolated browser. Never disrupt production traffic.
  await page.route(endpoint, route => route.abort(), { times: 1 });
  await poll();
  assert.equal(await root.getAttribute("data-flow"), "still");
  assert.equal(await root.getAttribute("data-model"), null);
  assert.ok(await root.locator(".live-telemetry").isHidden());
  assert.ok(await root.locator("[data-field-detail]").isHidden());
  assert.match(await root.locator(".chip").innerText(), /offline/i);
  if (production) await poll();
  else {
    await Promise.all([page.waitForResponse(endpoint), page.evaluate(() => window.dispatchEvent(new Event("online")))]);
    await root.locator("[data-live-refresh]:enabled").waitFor();
    await root.locator("[data-orbit]").waitFor();
    // Simulate returning from sleep. No stale values may be visible during the new request.
    const resumed = page.waitForResponse(endpoint);
    assert.ok(await root.evaluate(el => {
      const clock = Date.now;
      Date.now = () => clock() + 20 * 60_000;
      try {
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        return !el.dataset.model && el.querySelector(".live-telemetry").hidden && !el.querySelector(".chip.live");
      } finally { Date.now = clock; }
    }), "old readings visible on resume");
    await resumed;
    await root.locator("[data-live-refresh]:enabled").waitFor();
    await root.locator("[data-orbit]").waitFor();
    // An otherwise valid fixture can expire in transit, or arrive with the wrong media type.
    const fixture = await ready.json();
    for (const [response, label] of [
      [{ json: { ...fixture, validForMs: 0 } }, /expired/i],
      [{ contentType: "text/plain", body: JSON.stringify(fixture) }, /offline/i],
    ]) {
      await page.route(endpoint, route => route.fulfill(response), { times: 1 });
      await poll();
      assert.match(await root.locator(".chip").innerText(), label);
      assert.ok(await root.locator(".live-telemetry").isHidden());
      assert.equal(await root.getAttribute("data-model"), null);
      await poll();
      await root.locator("[data-orbit]").waitFor();
    }
  }
  assert.ok(await root.locator(".live-telemetry").isVisible());
  assert.equal(await root.locator(".chip.live").count(), 1);
  await root.locator("[data-orbit]").waitFor();
  assert.equal(captured.length, 0, "analytics before opt-in");
  const consent = page.locator("[data-usage] button");
  const storm = page.locator(".storm-link");
  assert.equal(await storm.getAttribute("href"), "/gauss/storms/#pick");
  for (const target of [storm, ...(await consent.count() ? [consent] : [])]) {
    await target.click({ trial: true });
    const style = await target.evaluate(el => ({ height: el.offsetHeight, background: getComputedStyle(el).backgroundColor }));
    assert.ok(style.height >= 44 && style.background !== "rgb(255, 255, 255)");
  }
  if (await consent.count()) {
    // A navigation can discard the synthetic response. Check the outgoing request and the intercepted body.
    const act = async trigger => Promise.all([page.waitForRequest("**/api/live-usage"), trigger()]);
    await act(() => consent.click());
    assert.equal(await consent.getAttribute("aria-pressed"), "true");
    await act(() => right.click());
    await right.click();
    await consent.click();
    assert.equal(await consent.getAttribute("aria-pressed"), "false");
    await right.click();
    await act(() => consent.click());
    await act(() => page.locator(".field-pilot").click({ timeout: 10000 }));
    assert.deepEqual(captured.map(c => c.action), ["live_view_opted_in","live_field_rotated","live_view_opted_in","pilot_brief_clicked"]);
    assert.equal(captured[0].visit, captured[1].visit);
    assert.notEqual(captured[0].visit, captured[2].visit);
    assert.ok(captured.every(c => c.consent && Object.keys(c).length === 3));
    stats.consent = "intercepted";
  }
  if (!production) {
    const signal = width === 375 ? "globalPrivacyControl" : "doNotTrack";
    // A different document keeps this simulated signal out of the subsequent pilot checks.
    const privatePage = await page.context().browser().newPage({ viewport: { width, height: 810 } });
    privatePage.setDefaultTimeout(5000);
    try {
      await privatePage.addInitScript(key => Object.defineProperty(navigator, key,
        { value: key === "doNotTrack" ? "1" : true }), signal);
      await privatePage.route("**/api/live-usage", route => { errors.push("privacy signal ignored"); return route.abort(); });
      await Promise.all([privatePage.waitForResponse(endpoint), privatePage.goto(base + "/")]);
      assert.equal(await privatePage.locator("[data-usage]").count(), 1);
      assert.ok(await privatePage.locator("[data-usage]").isHidden());
      assert.equal(await privatePage.evaluate(() => localStorage.length + sessionStorage.length), 0);
      stats.privacy = signal;
    } finally { await privatePage.close(); }
  }
  assert.deepEqual(errors, []);
  return stats;
}

// PostHog event names for a synthetic journey only. No SDK, user IDs, contact details or network writes.
async function auditPilot(page, base, production) {
  const events = [];
  async function verify(path) {
    assert.equal(new URL(page.url()).pathname, path);
    assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"), "https://lightbound.space" + path);
    assert.ok((await page.title()).trim());
    assert.ok((await page.locator('meta[name="description"]').getAttribute("content")).trim());
    assert.doesNotMatch(await page.locator('meta[name="robots"]').first().getAttribute("content", { timeout: 200 }).catch(() => ""), /noindex/i);
  }
  await page.goto(base + "/");
  await verify("/");
  if (!production) {
    assert.equal(await page.locator("[data-usage] button").getAttribute("aria-pressed"), "false");
    await page.context().addCookies([{ name: "dev_access", value: "viewer%40example.test", url: base }]);
    await page.locator('a[href="/app/live/"]').click();
    await page.getByRole("button", { name: "Send request" }).click();
    await page.getByRole("button", { name: "Withdraw request" }).click();
    await page.getByRole("button", { name: "Send request" }).waitFor();
    await page.goto(base + "/");
  }
  await page.locator(".jump-live").click();
  await page.locator(".field-replay").click();
  await verify("/gauss/replay/");
  await page.locator("#row-3 summary").click();
  assert.match(await page.locator("#row-3 .row-proof").innerText(), /No trust record/);
  await page.locator("#row-4 summary").press("Enter");
  assert.match(await page.locator("#row-4 .row-proof").innerText(), /GOES-.*UTC/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator("#row-4 a").click();
  assert.equal(new URL(page.url()).hash, "#pack");
  await page.locator('a[href="/#enter"]').click();
  await page.locator(".field-pilot").click({timeout:10000});
  await verify("/gauss/apply/");
  assert.equal(new URL(page.url()).searchParams.get("plan"), "pilot");
  await page.goto(base + "/");
  await page.locator('a[href="/gauss/"]:visible').first().click();
  await verify("/gauss/");
  events.push("gauss_viewed");
  const menu = page.locator(".top nav");
  for (const button of await menu.locator("a").all()) {
    const bounds = await button.boundingBox();
    assert.ok(bounds && bounds.height >= 44 && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width, "menu button clipped");
  }
  await page.locator('.subnav a[href="#api"]').click();
  assert.equal(await page.locator('#api a').first().getAttribute("href"), "/api/space-weather");
  assert.match(await page.locator('#api a[href^="mailto:"]').getAttribute("href"), /Gauss%20API%20pilot/);
  await page.locator('.subnav a[href="#connectivity"]').click();
  assert.match(await page.locator('#connectivity a[href^="mailto:"]').getAttribute("href"), /Connectivity%20pilot/);
  await page.locator('a[href="/gauss/apply/?plan=pilot"]').first().click();
  await verify("/gauss/apply/");
  assert.equal(new URL(page.url()).searchParams.get("plan"), "pilot");
  events.push("pilot_brief_viewed");
  assert.ok(await page.locator('main a[href^="mailto:"]:visible').count(), "Missing email route");
  assert.equal(await page.locator("form").count(), 0);
  events.push("pilot_contact_available");
  return events;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , mode = "fixture", id] = process.argv;
  assert.ok(["production", "fixture"].includes(mode));
  const runs = JSON.parse(readFileSync(join(logDir, mode + "-objectives.json"), "utf8"));
  const entry = id ? runs.find(run => run.id === id) : runs.at(-1);
  assert.ok(entry, "Unknown run");
  console.log(entry.id, entry.mode, entry.checkedAt, entry.revision, replaySaved(entry));
  if (entry.failed.length) {
    console.log(entry.checks, entry.review);
    process.exitCode = 1;
  }
}
