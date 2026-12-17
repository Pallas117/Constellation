import { accessIdentity } from "./auth.js";
import { readCapped } from "./body.js";
import { esc } from "./render.js";

// The dedicated Access audience is separate from the paid workspace. Requests convey no roles.
export const fieldAccessEnabled = env => !!(env.FIELD_REQUESTS && env.FIELD_ACCESS_AUD &&
  env.FIELD_ACCESS_AUD !== env.ACCESS_AUD && /^[a-z0-9-]+\.cloudflareaccess\.(com|local)$/.test(env.ACCESS_TEAM_DOMAIN ?? ""));

export async function fieldAccess(request, env, respond) {
  const headers = { "cache-control": "private, no-store, no-transform", "x-robots-tag": "noindex, nofollow" };
  const error = code => respond("Request unavailable", code, "text/plain; charset=utf-8", headers);
  if (!["GET", "HEAD", "POST"].includes(request.method)) return error(405);
  const id = await accessIdentity(request, { ...env, ACCESS_AUD: env.FIELD_ACCESS_AUD });
  if (!id) return error(403);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id.email));
  const key = "field:" + Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, "0")).join("");
  const url = new URL(request.url);
  try {
    if (request.method === "POST") {
      if (request.headers.get("origin") !== url.origin ||
          request.headers.get("content-type") !== "application/x-www-form-urlencoded") return error(403);
      const body = await readCapped(request, 32);
      if (body === "action=withdraw") await env.FIELD_REQUESTS.delete(key);
      else if (body === "action=request") {
        if (!await env.FIELD_REQUESTS.get(key)) await env.FIELD_REQUESTS.put(key,
          JSON.stringify({ email: id.email, requestedAt: new Date().toISOString() }), { expirationTtl: 30 * 86400 });
      } else return error(400);
      return respond(null, 303, "text/plain", { ...headers, location: "/app/live/" });
    }
    const pending = !!await env.FIELD_REQUESTS.get(key);
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><title>Live access · Gauss</title>
      <link rel="stylesheet" href="/assets/site.css"></head><body class="page"><main class="wrap">
      <section><p class="label">Gauss · Verified email</p><h1>${pending ? "Request received" : "Request workspace access"}</h1>
      <p>${esc(id.email)}</p>
      <p>${pending ? "Your request is awaiting review." : "We’ll keep your verified email for up to 30 days to review your request and contact you."}
      The live view is public. This request starts no subscription.</p>
      <form method="post" action="/app/live/"><button class="btn" name="action" value="${pending ? "withdraw" : "request"}">${pending ? "Withdraw request" : "Send request"}</button></form>
      <p class="actions"><a href="/#enter">Return to live view</a><a href="/privacy/">Privacy</a><a href="/cdn-cgi/access/logout">Sign out</a></p>
      </section></main></body></html>`;
    return respond(request.method === "HEAD" ? null : html, 200, "text/html; charset=utf-8", headers);
  } catch { return error(503); }
}
