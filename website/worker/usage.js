import { readCapped } from "./body.js";

const actions = new Set(["live_view_opted_in", "live_field_rotated", "pilot_brief_clicked"]);
export function usageEnabled(env) {
  return !!env.POSTHOG_PROJECT_TOKEN && env.POSTHOG_HOST === "https://eu.i.posthog.com";
}

export function usageChoice(env) {
  if (!usageEnabled(env)) return "";
  return `<div class="usage-choice" hidden data-usage>
    <p id="usage-note"><strong>Optional analytics</strong> Share your opt-in, first rotation and pilot click with PostHog EU for this page only. <a href="/privacy/#analytics">Details</a></p>
    <button type="button" aria-pressed="false" aria-describedby="usage-note">Allow analytics</button>
  </div>`;
}

// Build a new Capture request from two bounded fields. Never forward client headers or arbitrary properties.
export async function usage(request, env, ctx, send = fetch) {
  if (!usageEnabled(env)) return 404;
  if (request.method !== "POST") return 405;
  const h = request.headers;
  if (h.get("origin") !== new URL(request.url).origin || h.get("sec-fetch-site") !== "same-origin" ||
      h.get("sec-gpc") === "1" || h.get("dnt") === "1") return 403;
  if (h.get("content-type") !== "application/json") return 415;
  let body;
  try { body = JSON.parse(await readCapped(request, 160)); } catch { return 400; }
  if (body?.consent !== true || Object.keys(body).length !== 3 || !actions.has(body.action) ||
      typeof body.visit !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(body.visit)) return 400;
  const payload = {
    api_key: env.POSTHOG_PROJECT_TOKEN, event: body.action, distinct_id: body.visit,
    properties: { $process_person_profile: false, $geoip_disable: true, surface: "lightbound_live" },
  };
  ctx.waitUntil(send(env.POSTHOG_HOST + "/i/v0/e/", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(2500),
    headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  }).then(res => { if (!res.ok) console.warn("Usage delivery failed", res.status); })
    .catch(() => console.warn("Usage delivery unavailable")));
  return 202;
}
