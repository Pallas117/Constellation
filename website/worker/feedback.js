// Feedback on the replay and sample-evidence pages (GAU-64): two questions and an optional email, in RELEASE "full" only
// (a public release shows no card and POST /api/feedback answers 404). A plain HTML form, no script, no cookie.
// Stored in the DATA namespace as fb:<id>, deleted after FEEDBACK_DAYS (Josh to confirm the period with the privacy
// notice, GAU-226). Senders are rate limited by a hashed address (data.js rateLimited); the address is never stored.
// The email is kept only when the visitor ticks the consent line.
import { esc } from "./render.js";
import { rateLimited } from "./data.js";
import { readCapped } from "./body.js";
import { sameOrigin } from "./forms.js";

export const FEEDBACK_DAYS = 180;
export const NEED_MAX = 500;
const EMAIL_MAX = 254;
const MAX_BODY = 4 * 1024;
const PER_HOUR = 5;
export const ANSWERS = Object.freeze({ yes: "Yes", partly: "Partly", no: "No" });
/** The pages that carry the card, by the short name posted with it. */
export const FEEDBACK_PAGES = Object.freeze({ gauss: "/gauss/", evidence: "/gauss/evidence/" });

const EMAIL = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]{2,}$/;

/** The card. sent: the thank-you state after a post (post/redirect/get). */
export function renderFeedbackCard(page, values = {}, errors = {}, sent = false) {
  if (sent) return `<div class="sent" id="feedback" role="status"><p class="k">FEEDBACK</p><h2>Thank you.</h2><p class="lead">A person reads every answer.</p></div>`;
  const summary = Object.keys(errors).length ? `<div class="form-errors" role="alert"><p>${Object.values(errors).map(esc).join(" ")}</p></div>` : "";
  const radio = (v) => `<label class="check"><input type="radio" name="answer" value="${v}" required${values.answer === v ? " checked" : ""}> <span>${ANSWERS[v]}</span></label>`;
  return (
    `<form class="form" id="feedback" method="post" action="/api/feedback">${summary}<input type="hidden" name="page" value="${esc(page)}">` +
    `<fieldset class="step"><legend>Does this solve a problem you have?</legend>${Object.keys(ANSWERS).map(radio).join("")}</fieldset>` +
    `<div class="field"><label for="fb-need">What would you need to trial it? (optional)</label><textarea id="fb-need" name="need" rows="3" maxlength="${NEED_MAX}">${esc(values.need ?? "")}</textarea></div>` +
    `<div class="field"><label for="fb-email">Email (optional)</label><input id="fb-email" name="email" type="email" maxlength="${EMAIL_MAX}" autocomplete="email" value="${esc(values.email ?? "")}"></div>` +
    `<label class="check"><input type="checkbox" name="emailConsent" value="yes"${values.emailConsent ? " checked" : ""}> <span>If I give my email, Lightbound may keep it with my answers for up to ${FEEDBACK_DAYS} days and reply about a trial. <a href="/privacy/">Privacy</a></span></label>` +
    `<div class="hp" aria-hidden="true"><label for="fb-website">Leave this empty</label><input id="fb-website" name="website" tabindex="-1" autocomplete="off"></div>` +
    `<p class="actions"><button class="btn" type="submit">Send feedback</button></p></form>`
  );
}

/** Server-side checks: a known answer, the length caps, and consent whenever an email is given. */
export function validateFeedback(form) {
  const values = {};
  const errors = {};
  const answer = String(form.get("answer") ?? "");
  if (Object.hasOwn(ANSWERS, answer)) values.answer = answer;
  else errors.answer = "Please choose yes, partly or no.";
  const need = String(form.get("need") ?? "").replace(/\r\n/g, "\n").trim();
  values.need = need.slice(0, NEED_MAX);
  if (need.length > NEED_MAX) errors.need = `Please keep the answer to ${NEED_MAX} characters.`;
  const email = String(form.get("email") ?? "").trim();
  values.email = email.slice(0, EMAIL_MAX);
  values.emailConsent = form.get("emailConsent") === "yes";
  if (email) {
    if (email.length > EMAIL_MAX || !EMAIL.test(email)) errors.email = "Please enter a valid email address, or leave it empty.";
    else if (!values.emailConsent) errors.emailConsent = "Please tick the consent line to leave your email, or leave the email empty.";
  }
  return { values, errors };
}

const newId = (now) => `${now.toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;

const bytes = (o) => new TextEncoder().encode(JSON.stringify(o)).length;
function fitMetadata(meta) {
  let { need } = meta;
  while (bytes({ ...meta, need, cut: true }) > 1000) need = need.slice(0, -20);
  return need === meta.need ? meta : { ...meta, need, cut: true };
}

export async function saveFeedback(env, { page, answer, need, email }, now = Date.now()) {
  const item = { id: newId(now), page, answer, need, ...(email ? { email: email.toLowerCase() } : {}), at: new Date(now).toISOString() };
  // Metadata stays under KV's 1 KiB (cut flags a shortened need): the list and summary read it without a get per row.
  const metadata = fitMetadata({ page, answer, at: item.at, need, email: !!email });
  await env.DATA.put(`fb:${item.id}`, JSON.stringify(item), { expiration: Math.floor(now / 1000) + FEEDBACK_DAYS * 86_400, metadata });
  return item;
}

/** POST /api/feedback (RELEASE "full" only; index.js answers 404 otherwise). */
export async function handleFeedback(request, env, respond, fillPage) {
  if (!sameOrigin(request)) return respond("Forbidden\n", 403, "text/plain; charset=utf-8");
  if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded"))
    return respond("Unsupported form encoding\n", 415, "text/plain; charset=utf-8");
  const body = await readCapped(request, MAX_BODY);
  if (body === null) return respond("Too large\n", 413, "text/plain; charset=utf-8");
  const form = new URLSearchParams(body);
  const page = String(form.get("page") ?? "");
  if (!Object.hasOwn(FEEDBACK_PAGES, page)) return respond("Unknown page\n", 400, "text/plain; charset=utf-8");
  const path = FEEDBACK_PAGES[page];
  const done = () => new Response(null, { status: 303, headers: { location: `${path}?feedback=sent#feedback`, "cache-control": "no-store" } });
  if (form.get("website")) return done(); // honeypot
  const { values, errors } = validateFeedback(form);
  const noStore = { "cache-control": "no-store" };
  if (Object.keys(errors).length) return fillPage(path, { feedback: () => renderFeedbackCard(page, values, errors) }, 422, noStore);
  if (await rateLimited(env, request.headers.get("cf-connecting-ip") ?? "unknown", PER_HOUR, Date.now(), "feedback"))
    return fillPage(path, { feedback: () => `<div class="form-errors" id="feedback" role="alert"><p>Too much feedback from this connection. Please try again in an hour.</p></div>` }, 429, noStore);
  await saveFeedback(env, { page, answer: values.answer, need: values.need, email: values.email || "" });
  return done();
}

/** Newest first, from list metadata (admin page only; never on a public page load). */
export async function listFeedback(env) {
  const out = [];
  let cursor;
  do {
    const res = await env.DATA.list({ prefix: "fb:", cursor });
    out.push(...res.keys.map((k) => ({ id: k.name.slice(3), ...k.metadata })));
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

export const FEEDBACK_DETAILS = 50;

/** /app/admin/feedback/: the newest FEEDBACK_DETAILS read in full, the rest from their summary. Every value escaped. */
export function renderFeedbackAdmin(items, details = {}) {
  const row = (s) => {
    const d = details[s.id] ?? {};
    const need = d.need ?? s.need ?? "";
    return `<tr><td>${esc(String(s.at ?? "").slice(0, 16).replace("T", " "))}</td><td>${esc(s.page)}</td><td>${esc(ANSWERS[s.answer] ?? s.answer)}</td>` +
      `<td>${esc(need)}</td><td>${d.email ? esc(d.email) : s.email ? "given" : ""}</td></tr>`;
  };
  return `<h2>Site feedback</h2><p class="muted">${items.length} answers, kept ${FEEDBACK_DAYS} days. <a href="/app/admin/feedback/summary.txt">Weekly summary (text)</a> · <a href="/app/admin/">Back to admin</a></p>` +
    (items.length
      ? `<div class="tw"><table class="table"><thead><tr><th>When (UTC)</th><th>Page</th><th>Solves a problem?</th><th>Needs to trial it</th><th>Email</th></tr></thead><tbody>${items.map(row).join("")}</tbody></table></div>`
      : `<p class="muted">No feedback yet.</p>`);
}

/** Plain-text summary of the last `days` days (default a week), for an operator to read or paste. No emails in it. */
export function feedbackSummary(items, now = Date.now(), days = 7) {
  const since = now - days * 86_400_000;
  const recent = items.filter((i) => Date.parse(i.at) >= since);
  const count = (pred) => recent.filter(pred).length;
  const lines = [
    `Lightbound site feedback, ${new Date(since).toISOString().slice(0, 10)} to ${new Date(now).toISOString().slice(0, 10)} (UTC)`,
    `Answers: ${recent.length}`,
    `Solves a problem: ${Object.entries(ANSWERS).map(([k, l]) => `${l.toLowerCase()} ${count((i) => i.answer === k)}`).join(", ")}`,
    `By page: ${Object.keys(FEEDBACK_PAGES).map((p) => `${p} ${count((i) => i.page === p)}`).join(", ")}`,
    `Left an email (with consent): ${count((i) => !!i.email)}`,
    "",
    "What they would need to trial it:",
    ...recent.filter((i) => i.need).map((i) => `- [${ANSWERS[i.answer] ?? "?"}] ${String(i.need).replace(/\s+/g, " ").trim()}${i.cut ? " [...]" : ""}`),
  ];
  if (!recent.some((i) => i.need)) lines.push("- (none)");
  return `${lines.join("\n")}\n`;
}
