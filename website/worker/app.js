// The signed-in side: /app/ (a customer's Gauss workspace, and Constellation membership) and
// /app/admin/ (applications, quotes, billing, invitations; for the emails in ADMIN_EMAILS); /app/admin/feedback/ (site feedback).
// Every request is checked: a valid Cloudflare Access token for who, the account record for what.
// Paying happens on Stripe's own pages (checkout, or an invoice where an admin allows it); this side starts it and reads the result.
// Staff (STAFF_EMAILS) also get a link to the staff operations and training site (OPS_URL), which has its own Access application.
import { accessIdentity, isAdmin, isStaff } from "./auth.js";
import { deleteAccount, getAccount, getApplication, latestApplication, listAccounts, listApplications, putAccount, setApplicationStatus } from "./data.js";
import { readCapped, readCappedBytes } from "./body.js";
import { EVIDENCE_ERRORS, EVIDENCE_MAX_BYTES, addEvidence, deleteAllEvidence, deleteEvidence, downloadResponse, evidenceAdmin, evidenceCard, getEvidence, listEvidence } from "./evidence.js";
import { clientLink, sameOrigin } from "./forms.js";
import { FEEDBACK_DETAILS, feedbackSummary, listFeedback, renderFeedbackAdmin } from "./feedback.js";
import { configured, feedState, readFeed } from "./feeds.js";
import { BRIEF_FEEDS, assembleBrief, renderBrief } from "./brief.js";
import { chip, esc, renderEventIcs, renderGaussDoor, supportLink } from "./render.js";
import { deleteCall, getCall, listCalls, renderCalls, renderCallsAdmin, rsvp, saveCall } from "./calls.js";
import { isZone, zonedToUtc } from "./timezones.js";
import { APP_CSP } from "./headers.js";
import { createCheckout, createEduCheckout, createEduInvoice, createInvoice, createPortal, customerOf, eduInvoiceable, invoiceable, payable } from "./stripe.js";
import { renderClassroom } from "./classroom.js";
import { cleanTags, renderOpportunities } from "./opportunities.js";
import { ARGO, BILLING, EDU, FEATURES, INVOICE_DAYS, PILOT_STEPS, TIERS, billingStatus, isOperator, eduEligible, eduMode, eduStaffLabel, eduStaffPrice, usd, isAcademicEmail, priceLabel, quoteInRange, tierById, unlocked } from "./tiers.js";

export const APP_HEADERS = { "cache-control": "private, no-store", "x-robots-tag": "noindex", "Content-Security-Policy": APP_CSP };

// The customer's workspace says where the reading came from and how fresh it is (the Gauss page promises "every value
// carries its source and age"); the landing-page door stays a bare readout.
function spaceTile(weather) {
  const door = renderGaussDoor(weather);
  if (!door) return `<article class="tile"><h2 class="label">Space environment</h2><p class="m">Space-weather data is unavailable right now.</p></article>`;
  return `<article class="tile"><div class="tile-head"><h2 class="label">Space environment</h2>${chip(feedState("weather", weather))}</div>${door}` +
    `<p class="m src">NOAA Space Weather Prediction Center</p></article>`;
}

const day = (iso) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "");
const EMAIL = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]{2,}$/;

function pilotTrack(step) {
  const at = PILOT_STEPS.indexOf(step);
  return `<ol class="track">${PILOT_STEPS.map((s, i) => `<li class="${i < at ? "done" : i === at ? "here" : ""}"${i === at ? ' aria-current="step"' : ""}>${esc(s)}</li>`).join("")}</ol>`;
}

// The offline pilot, step by step, worked out from the account record (nothing extra to keep in step):
// brief received (an account exists) → approved with a quote → paid → logs received → evidence ready.
// Dates: approvedAt, billing.updatedAt, logsAt and evidenceAt; older records without a date show the step without one.
export const OFFLINE_STEPS = Object.freeze(["Brief received", "Approved (quote)", "Paid", "Logs received", "Evidence ready"]);
export function offlinePilot(account, brief) {
  const done = [true, !!account?.tier && (!!account.quote || account.tier !== "pilot"), unlocked(billingStatus(account)), !!account?.logsAt, !!account?.evidenceAt];
  const dates = [brief?.at, account?.approvedAt, done[2] ? account?.billing?.updatedAt : null, account?.logsAt, account?.evidenceAt];
  const here = done.indexOf(false);
  return OFFLINE_STEPS.map((label, i) => ({ label, done: done[i], current: i === (here === -1 ? done.length - 1 : here), at: done[i] ? dates[i] ?? null : null }));
}
const LOGS_MAIL = `mailto:jzwnathan@lightbound.uk?subject=${encodeURIComponent("Gauss pilot: inference logs")}`;
function pilotCard(account, brief) {
  const steps = offlinePilot(account, brief);
  const li = (s) => `<li class="${s.done && !s.current ? "done" : s.current ? "here" : ""}"${s.current ? ' aria-current="step"' : ""}>${esc(s.label)}${s.at ? ` <span class="muted">· ${esc(day(s.at))}</span>` : ""}</li>`;
  const now = steps.find((s) => s.current);
  const sendLogs = account.logsAt ? "" : `<p class="m">Send your logs by email to <a href="${LOGS_MAIL}">jzwnathan@lightbound.uk</a> from the address you signed in with. ` +
    `Inference logs as CSV, JSON or JSONL (one record per line) work; remove personal data and credentials first. There is no upload form yet. ` +
    `See what you get back in the <a href="/gauss/evidence/">sample evidence report</a>.</p>`;
  return `<article class="tile"><h2 class="label">Pilot</h2><p class="t">Now: ${esc(now.label)}</p><ol class="track">${steps.map(li).join("")}</ol>${sendLogs}` +
    `<p class="m">This pilot runs offline: you send inference logs, and we return a signed evidence pack.</p></article>`;
}

const postButton = (action, label, cls = "btn") => `<form method="post" action="${action}" class="inline"><button class="${cls}">${esc(label)}</button></form>`;
// Stripe's hosted invoice page (https), or a same-origin path (the local stand-in); anything else is not shown.
const linkable = (u) => /^(https:\/\/[^\s"<>]*|\/(?![\/\\])[^\s"<>]*)$/.test(u ?? "");

function billingCard(account, tier) {
  const status = billingStatus(account);
  const b = account.billing ?? {};
  const quote = account.quote ? `${usd(account.quote)} ${tier.billing === "subscription" ? "a year" : "one-off"}` : priceLabel(tier);
  const portal = customerOf(account) ? postButton("/app/billing", "Manage billing", "btn ghost") : "";
  const invoice = linkable(b.invoiceUrl) ? `<p class="actions"><a class="btn" href="${esc(b.invoiceUrl)}" rel="noopener noreferrer">View invoice</a></p>` : "";
  let body;
  if (tier.billing === "invoice") body = `<p class="m">Billed by milestone, as agreed in your scope.</p>${portal}`;
  else if (status === "due" || status === "canceled")
    body = payable(account)
      ? `<p class="m">${status === "canceled" ? "Your plan was cancelled. You can start it again any time." : b.paidUntil ? "Your year is up. Renew to keep going." : "Your quote is ready."}</p>` +
        `<div class="pay">${postButton("/app/checkout", status === "canceled" ? "Restart plan" : b.paidUntil ? "Renew now" : "Pay now")}` +
        `${invoiceable(account) ? postButton("/app/invoice", "Request an invoice", "btn ghost") : ""}</div>` +
        (invoiceable(account) ? `<p class="m">An invoice gives you ${INVOICE_DAYS} days to pay, and your workspace opens straight away.</p>` : "")
      : `<p class="m">We're preparing your quote. You'll see it here.</p>`;
  else if (status === "invoice_open") body = `<p class="m">Sent to ${esc(account.email)}${b.dueAt ? `; due ${esc(day(b.dueAt))}` : ""}. Your workspace is open meanwhile.</p>${invoice}`;
  else if (status === "overdue") body = `<p class="m warn">Your invoice was due on ${esc(day(b.dueAt))}. The workspace reopens when it's paid.</p>${invoice}`;
  else if (status === "processing") body = `<p class="m">Payment processing. This can take a few working days.</p>`;
  else if (status === "past_due") body = `<p class="m warn">Your last payment failed. Please update your payment details.</p>${portal}`;
  else body = `<p class="m">${status === "active" ? "Renews yearly." : `Paid${b.updatedAt ? ` on ${esc(day(b.updatedAt))}` : ""}.${b.paidUntil ? ` Covers you until ${esc(day(b.paidUntil))}.` : ""}`}</p>${portal}`;
  return `<article class="tile billing"><h2 class="label">Billing</h2><p class="big">${esc(quote)}</p><p class="t">${esc(BILLING[status] ?? status)}</p>${body}</article>`;
}

/** Gauss Argo, included for operators (a paid, active Gauss plan) and staff: what it does, then a setup request we answer by email. */
export function argoCard(account, { staff = false, now = Date.now() } = {}) {
  if (!staff && !isOperator(account, now)) return "";
  const a = account?.argo ?? {};
  const state = a.sentAt ? "Setup sent" : a.requestedAt ? "Setup requested" : "Ready to set up";
  const body = a.sentAt ? `<p class="m">We emailed your install link and setup steps on ${esc(day(a.sentAt))}. Need them again? <a href="mailto:jzwnathan@lightbound.uk?subject=Gauss%20Argo%20setup">Email us</a>.</p>`
    : a.requestedAt ? `<p class="m">Requested on ${esc(day(a.requestedAt))}. We'll email your install link and setup steps.</p>`
    : `<p class="m">Finds and fixes Wi-Fi sign-in pages, DNS, proxy and blocked-port faults on your Mac or Linux machines, and tells you what it changed. It also carries files between your devices through drop-outs, encrypted end to end.</p>` +
      `<div class="pay">${postButton("/app/argo/setup", "Request setup")}</div>`;
  return `<article class="tile"><h2 class="label">${esc(ARGO.name)}</h2><p class="big">Included</p><p class="t">${esc(state)}</p>` +
    `<p class="m">${staff && !isOperator(account, now) ? "For the Lightbound team." : "Included with your Gauss plan: nothing extra to pay."}</p>${body}` +
    `<p class="m"><a href="/argo/">How ${esc(ARGO.name)} works</a></p></article>`;
}

const YEAR_MS = 365 * 86_400_000;
const LEAVE = "Cancel any time from Manage billing. Not satisfied? Ask within 30 days of a payment for a full refund.";
const AGREE = `Starting means you agree to the <a href="/terms/">terms</a>: use it for discovery and resilience. Month to month, cancel any time.`;
const ADMIN_DETAILS = 50; // the admin page reads full details for the newest 50 waiting applications; older ones show their summary
/** Education access is open: a free student year, a staff subscription, or a department licence (paid, or invoiced and not overdue). */
export const eduOpen = (account, now = Date.now()) => !!account?.edu?.billing && unlocked(billingStatus({ billing: account.edu.billing }, now));

/** Gauss for Education in the workspace: start (free student year or staff plan), or the department licence and its invoice. */
export function eduCard(env, account, email, start = false) {
  const e = account?.edu;
  const mode = eduMode(env);
  if (!e && !(mode === "open" && (start || isAcademicEmail(email)))) return "";
  const b = e?.billing;
  const status = b ? billingStatus({ billing: b }) : null;
  const classroom = `<p class="actions"><a class="btn" href="/app/edu/">Open the classroom</a></p>`;
  const invoiceLink = linkable(b?.invoiceUrl) ? `<p class="actions"><a class="btn ghost" href="${esc(b.invoiceUrl)}" rel="noopener noreferrer">View invoice</a></p>` : "";
  let price = "", state, body;
  if (e?.plan === "department") {
    price = e.quote ? `${usd(e.quote)} a year` : "Quoted per year";
    state = status === "paid" ? "Licence active" : BILLING[status] ?? "Payment due";
    if (status === "paid") body = `<p class="m">Department licence until ${esc(day(b.paidUntil))}.</p>${classroom}`;
    else if (status === "invoice_open") body = `<p class="m">Invoice sent to ${esc(account.email)}${b.dueAt ? `; due ${esc(day(b.dueAt))}` : ""}. The classroom is open meanwhile.</p>${classroom}${invoiceLink}`;
    else if (status === "overdue") body = `<p class="m warn">Your invoice was due on ${esc(day(b.dueAt))}. The classroom reopens when it's paid.</p>${invoiceLink}`;
    else body = `<p class="m">Your department licence is approved. Ask for the invoice to start; you'll have ${INVOICE_DAYS} days to pay.</p><div class="pay">${postButton("/app/edu/invoice", "Request the invoice")}</div>`;
  } else if (status && unlocked(status)) {
    const student = e.plan === "student";
    price = student ? "Free" : eduStaffLabel(env);
    state = student ? "Student" : BILLING[status] ?? status;
    body = (status === "past_due" ? `<p class="m warn">Your last payment failed. Please update your payment details.</p>`
      : `<p class="m">${student ? `Free until ${esc(day(b.paidUntil))}; renew then with the same check.` : `Renews monthly. ${LEAVE}`}</p>`) +
      classroom + (student || !customerOf(account) ? "" : postButton("/app/billing", "Manage billing", "btn ghost"));
  } else if (mode !== "open") {
    state = "Opening soon";
    body = `<p class="m">We'll email you when it opens.</p>`;
  } else if (!eduEligible(account, email)) {
    state = "University email needed";
    body = `<p class="m">Sign in with your university email to start, or <a href="/education/apply/">ask us to review</a> your request.</p>`;
  } else {
    const staff = eduStaffPrice(env);
    state = status === "due" && e?.plan === "student" ? "Renew your student year" : status === "canceled" ? "Cancelled" : "Ready to start";
    body = `<form method="post" action="/app/edu/student" class="edu-start"><label class="check"><input type="checkbox" name="student" value="yes" required> <span>I'm a student at this university, using it to study.</span></label>` +
      `<p class="actions"><button class="btn">Start free as a student</button></p></form>` +
      `<div class="pay">${staff ? postButton("/app/edu/checkout", `Staff and research · ${eduStaffLabel(env)}`, "btn ghost") : `<span class="btn ghost" aria-disabled="true">Staff and research: price TBC</span>`}</div><p class="m">${AGREE}</p>`;
  }
  return `<article class="tile billing"><h2 class="label">${esc(EDU.name)}</h2>${price ? `<p class="big">${esc(price)}</p>` : ""}<p class="t">${esc(state)}</p>${body}<p class="m"><a href="/education/">About ${esc(EDU.name)}</a></p></article>`;
}

function memberCard(supportUrl = "") {
  // Wears Constellation's own navy and gold (Brand Book), so membership never reads as part of Gauss.
  return `<article class="tile brand-constellation"><div class="tile-head"><h2 class="label">Constellation</h2><img src="/assets/marks/constellation-icon-colour-dark-v2.svg" alt="" width="32" height="32"></div><p class="big">Member</p><p class="t">Free, by invitation.</p>` +
    `<p class="m">Community channels are shared with members directly. Launch calendar: <a href="/api/launches.ics">subscribe</a>.</p>` +
    `<p class="m"><a href="/app/brief/">This week's Constellation Brief</a></p>` +
    (supportLink(supportUrl) ? `<p class="m"><a href="${esc(supportUrl)}" rel="noopener">Support Constellation</a> (optional)</p>` : "") +
    `<p class="m"><a href="/constellation/">Constellation</a></p></article>`;
}

/** Staff only, and only once OPS_URL is an https address: the way into the operations and training site. */
export function staffCard(opsUrl) {
  if (!/^https:\/\/[^\s"<>]+$/.test(opsUrl ?? "")) return "";
  return `<article class="tile"><h2 class="label">Staff</h2><p class="big">Operations and training</p><p class="t">Missions, check-ins and the training academy.</p>` +
    `<p class="m">For the Lightbound team. It signs you in with the same email.</p><p class="m"><a href="${esc(opsUrl)}" rel="noopener">Open operations and training</a></p></article>`;
}

/**
 * GAUSS_APP_URL, the Gauss console a paid account opens from its workspace. Only an https address (or a loopback http
 * one, for the local preview beside `scripts/ops/gauss-services.sh dev`) counts; anything else hides the button, so a
 * mistyped or hostile value can never become a javascript: or off-scheme link. The console has its own sign-in.
 */
export function consoleLink(url) {
  const v = String(url ?? "").trim();
  if (!/^[^\s"<>]+$/.test(v)) return "";
  try {
    const u = new URL(v);
    if (u.username || u.password || u.search || u.hash) return ""; // nothing about a person or a secret rides in the link
    if (u.protocol === "https:") return u.href;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ? u.href : "";
  } catch { return ""; }
}

export function renderWorkspace({ email, account, admin, weather, consoleUrl, supportUrl = "", argo = "", edu = "", staff = "", evidence = "", applications = [], notice = "" }) {
  const tier = tierById(account?.tier);
  const who = esc(account?.name || email);
  const adminLink = admin ? `<p class="actions"><a class="btn ghost" href="/app/admin/">Applications and accounts</a></p>` : "";
  const member = account?.community === "member";
  const confirmed = unlocked(account?.billing?.status);
  const banner = {
    success: confirmed ? "Payment received. Thank you." : "Thank you. We're confirming your payment; refresh this page in a minute.",
    cancelled: "Checkout cancelled. Nothing was charged.",
    invoice: `Invoice sent to ${email}.`,
    argo: `Thanks. We'll email your ${ARGO.name} install link and setup steps.`,
    "edu-started": `Thank you. Your ${EDU.name} staff plan is starting; refresh this page in a minute if it doesn't show as active.`,
    "edu-student": `Welcome. Your free student year of ${EDU.name} has started: open the classroom below.`,
    "full-edu": "We're full for now. Ask to join Gauss for Education and we'll email you when a place opens.",
  }[notice];
  const bannerHtml = banner ? `<p class="banner" role="status">${esc(banner)}</p>` : "";
  if (!tier) {
    const pending = applications.filter((a) => a.status === "new");
    const status = pending.length
      ? `<p class="lead">Your application from ${esc(day(pending[0].at))} is with the Lightbound team. You'll hear from us by email.</p>`
      : `<p class="lead">You're signed in as ${esc(email)}.${member || argo || edu || staff || evidence ? "" : " This account has no Gauss plan yet."}</p>`;
    return `<p class="k">00_WORKSPACE</p><h1 id="hero-h">Welcome, ${who}.</h1>${bannerHtml}${status}` +
      (member || argo || edu || staff || evidence ? `<div class="tiles">${staff}${member ? memberCard(supportUrl) : ""}${evidence}${argo}${edu}</div>` : "") +
      (member || argo || edu || staff || evidence ? "" : `<p class="actions"><a class="btn" href="/gauss/#plans">See the Gauss plans</a>${pending.length ? "" : ` <a class="btn ghost" href="/gauss/apply/">Apply</a>`}</p>`) + adminLink;
  }
  const open = unlocked(billingStatus(account));
  const next = TIERS[TIERS.indexOf(tier) + 1];
  const list = (ids) => ids.map((f) => `<li>${esc(FEATURES[f])}</li>`).join("");
  const appUrl = consoleLink(consoleUrl);
  const consoleBtn = !open ? "" : appUrl
    ? `<a class="btn" href="${esc(appUrl)}">Open the Gauss console</a> <span class="m">Sign in there with ${esc(email)}.</span>`
    : `<span class="m">Your Gauss console link is coming by email.</span>`; // a line, not a dead button
  return (
    `<div class="section-head"><div><p class="k">00_WORKSPACE</p><h1 id="hero-h">Welcome, ${who}.</h1></div><span class="chip tier">${esc(tier.name)}</span></div>${bannerHtml}` +
    `<p class="lead">${esc(account.org ? `${account.org} · ` : "")}${esc(tier.outcome)}</p>` +
    (consoleBtn ? `<p class="actions">${consoleBtn}</p>` : "") +
    `<div class="tiles">${billingCard(account, tier)}` +
    (tier.id === "pilot" ? pilotCard(account, applications.find((a) => a.kind === "gauss")) : open ? `<article class="tile"><h2 class="label">Pilot</h2>${account.pilot ? pilotTrack(account.pilot) : `<p class="m">Not started. We'll set this up with you.</p>`}</article>` : "") +
    spaceTile(weather) +
    (member ? memberCard(supportUrl) : "") + evidence + argo + edu + staff + `</div>` +
    `<div class="two plan-lists"><div><h2 class="label">${open ? "Included" : "What you get"}: ${esc(tier.name)}</h2><ul class="ticks">${list(tier.features)}</ul></div>` +
    (next ? `<div><h2 class="label">Next: ${esc(next.name)}</h2><ul class="locked">${list(next.features.filter((f) => !tier.features.includes(f)))}</ul><p class="m">${esc(next.entry)} Planning range: ${esc(priceLabel(next))}.</p></div>` : "") +
    `</div><p class="actions"><a class="btn ghost" href="mailto:jzwnathan@lightbound.uk?subject=${encodeURIComponent(`Gauss ${tier.name}`)}">Email Josh, the founder</a></p>` +
    `<p class="note">Gauss is advisory: it shows evidence and never commands a spacecraft.</p>${adminLink}`
  );
}

// ---- Admin ----
const opt = (v, label, cur) => `<option value="${esc(v)}"${v === (cur ?? "") ? " selected" : ""}>${esc(label)}</option>`;
const tierSelect = (cur) => `<select name="tier" aria-label="Gauss plan">${opt("", "No Gauss plan", cur)}${TIERS.map((t) => opt(t.id, `${t.name} (${priceLabel(t)})`, cur)).join("")}</select>`;
const quoteInput = (cents) => `<label class="money"><span>$</span><input name="quote" type="number" inputmode="numeric" min="0" step="500" aria-label="Quote in dollars" placeholder="Quote" value="${cents ? cents / 100 : ""}"></label>`;
// Defaults to "automatic" (keep, or reset to due when the plan or quote changes); the current state shows as a tag.
const billingSelect = () => `<select name="billing" aria-label="Billing override">${opt("", "Billing: automatic", "")}${Object.entries(BILLING).map(([k, l]) => opt(k, `Set: ${l}`, null)).join("")}</select>`;
const pilotSelect = (cur) => `<select name="pilot" aria-label="Pilot step">${opt("", "No pilot", cur)}${PILOT_STEPS.map((s) => opt(s, s, cur)).join("")}</select>`;
const stepCheck = (on, name, label, id) => `<label class="check" for="${id}"><input id="${id}" type="checkbox" name="${name}" value="yes"${on ? " checked" : ""}> ${label}</label>`;
const invoiceCheck = (on, id) => `<label class="check" for="${id}"><input id="${id}" type="checkbox" name="invoice" value="yes"${on ? " checked" : ""}> Allow invoice</label>`;
const communitySelect = (cur) => `<select name="community" aria-label="Constellation">${opt("", "Not a member", cur)}${opt("member", "Constellation member", cur)}</select>`;

const inviteDraft = (email, name) => {
  const body = `Hello${name ? ` ${name}` : ""},\n\nYou're invited to Constellation, Lightbound's space community group. Membership is free.\n\nSign in with this email address at https://lightbound.space/app/ (we'll email you a one-time code; there's no password).\n\nJoshua`;
  return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent("Your invitation to Constellation")}&body=${encodeURIComponent(body)}`;
};

/** One ready link per plan, as plain text to copy; add &src=<campaign> (lowercase letters, digits, hyphens) to see where a lead came from. */
export function renderClientLinks(origin) {
  return `<h2>Links to send a client</h2><p class="muted">Copy one into your email. It opens the pilot brief with that plan chosen. Add <code>&amp;src=</code> and a short lowercase tag (for example <code>&amp;src=acme-intro</code>) and the tag shows on the application.</p>` +
    `<ul class="links">${TIERS.map((t) => `<li><span class="label">${esc(t.short)}</span> <code>${esc(clientLink(origin, t.id))}</code></li>`).join("")}</ul>`;
}

export function renderAdmin({ applications, accounts, details, invited, error, cap = 50, evidence = {}, origin = "https://lightbound.space" }) {
  const open = applications.filter((a) => a.status === "new");
  const done = applications.filter((a) => a.status !== "new");
  const card = (a) => {
    const d = details[a.id] ?? {};
    const planId = tierById(a.plan) ? a.plan : "pilot";
    const facts = [d.org, d.role, d.topic, d.format, d.groupSize ? `group: ${d.groupSize}` : "", d.institution, d.eduRole, d.course, d.seats ? `${d.seats} (people)` : "", d.missionType, d.stage, d.groundStack, d.dataAccess, d.timeline, d.interest, d.platform, d.devices ? `${d.devices} devices` : "",
      d.referrer ? `referred by ${d.referrer}` : "", d.link, d.src ? `from link: ${d.src}` : ""].filter(Boolean).join(" · ");
    const decide = a.status === "new"
      ? `<form method="post" action="/app/admin/decide" class="inline"><input type="hidden" name="id" value="${esc(a.id)}">` +
        (a.kind === "gauss" ? `${tierSelect(planId)} ${quoteInput(0)} ${invoiceCheck(false, `inv-${esc(a.id)}`)}` : a.kind === "constellation" ? `<input type="hidden" name="community" value="member">` : a.kind === "edu" ? `${quoteInput(0)} ` : "") +
        `<button class="btn" name="decision" value="approve">${{ gauss: "Approve with quote", constellation: "Invite", argo: "Mark handled", edu: "Approve for self-serve", workshop: "Mark contacted" }[a.kind] ?? "Approve"}</button> ` +
        (a.kind === "edu" ? `<button class="btn ghost" name="decision" value="department">Department licence at this yearly quote</button> ` : "") +
        `<button class="btn ghost" name="decision" value="decline">Decline</button></form>`
      : `<span class="tag${a.status === "approved" ? " go" : ""}">${esc(a.status)}</span>`;
    const kicker = { gauss: `GAUSS · ${tierById(a.plan)?.name ?? a.plan ?? ""}`, constellation: "CONSTELLATION · INVITATION REQUEST", argo: "ARGO · EARLY-ACCESS LIST (CLOSED)", edu: `EDUCATION · ${d.eduRole ?? ""}`, workshop: `WORKSHOP · ${d.topic ?? ""}` }[a.kind] ?? a.kind;
    return `<li class="app-card"><div class="app-head"><span class="label">${esc(kicker)}</span><time datetime="${esc(a.at)}">${esc(day(a.at))}</time></div>` +
      `<h3>${esc(a.name)} <span class="muted">${esc(a.email)}</span></h3>${facts ? `<p class="m">${esc(facts)}</p>` : ""}` +
      (d.message || d.note ? `<p class="msg">${esc(d.message || d.note)}</p>` : "") + decide + `</li>`;
  };
  const rows = accounts.map((u, i) => {
    const status = u.billing ? billingStatus({ tier: u.tier, billing: { status: u.billing, dueAt: u.dueAt, paidUntil: u.paidUntil } }) : null;
    return `<tr><td>${esc(u.email)}<br><span class="muted">${esc(u.org ?? "")}</span></td><td><form method="post" action="/app/admin/account" class="inline">` +
      `<input type="hidden" name="email" value="${esc(u.email)}">${tierSelect(u.tier)} ${quoteInput(u.quote)} ${billingSelect()} ${invoiceCheck(u.invoice, `acct-inv-${i}`)} ${pilotSelect(u.pilot)} ${stepCheck(u.logsAt, "logs", "Logs received", `acct-logs-${i}`)} ${stepCheck(u.evidenceAt, "evidence", "Evidence ready", `acct-ev-${i}`)} ${communitySelect(u.community)} ` +
      `<button class="btn ghost" name="action" value="save">Save</button> <button class="btn ghost" name="action" value="delete">Remove</button></form>` +
      `${status ? `<span class="tag${status === "overdue" || status === "past_due" ? " warn" : ""}">${esc(BILLING[status] ?? status)}</span>` : ""}` +
      `${u.argo === "requested" ? `<form method="post" action="/app/admin/argo" class="inline"><input type="hidden" name="email" value="${esc(u.email)}"> <span class="tag warn">Argo: setup requested</span> <button class="btn ghost">Mark Argo setup sent</button></form>` : u.argo === "sent" ? ` <span class="tag">Argo: setup sent</span>` : ""}` +
      `${u.edu ? ` <span class="tag">Education: ${esc(u.edu)}</span>` : ""}${evidenceAdmin(u.email, evidence[u.email] ?? [], i)}</td></tr>`;
  }).join("");
  const banner = EVIDENCE_ERRORS[error] ? `<p class="banner warn" role="alert">${esc(EVIDENCE_ERRORS[error])}</p>`
    : error === "quote" || error === "edu"
    ? `<p class="banner warn" role="alert">${error === "edu" ? "Not approved: enter the department licence's yearly quote in dollars." : "Not approved: enter a quote inside the plan's range."}</p>`
    : invited ? `<p class="banner" role="status">${esc(invited.email)} is now a Constellation member. <a href="${esc(inviteDraft(invited.email, invited.name))}">Draft the invitation email</a> (opens your mail app; nothing is sent automatically).</p>` : "";
  return (
    `<p class="k">00_ADMIN</p><h1 id="hero-h">Applications and accounts.</h1>${banner}` +
    `<h2>New (${open.length})</h2>${open.length ? `<ul class="apps">${open.map(card).join("")}</ul>` : `<p class="muted">Nothing waiting.</p>`}` +
    renderClientLinks(origin) +
    `<h2>Invite to Constellation</h2><p class="muted">Free and invite-only. This creates the membership; you send the invitation yourself.</p>` +
    `<form method="post" action="/app/admin/invite" class="inline add"><label class="sr" for="inv-email">Email</label><input id="inv-email" name="email" type="email" placeholder="email@example.com" required> ` +
    `<label class="sr" for="inv-name">Name</label><input id="inv-name" name="name" placeholder="Name" maxlength="100"> <button class="btn">Invite</button></form>` +
    (accounts.some((u) => u.argo === "requested") ? `<p class="banner" role="status">Gauss Argo setup requested by ${accounts.filter((u) => u.argo === "requested").length}: email each their install link, then press "Mark Argo setup sent" below.</p>` : "") +
    `<h2>Accounts (${accounts.length} of ${cap})</h2><div class="tw"><table class="table"><thead><tr><th>Email</th><th>Plan, quote ($), billing, invoice, pilot, logs and evidence, membership</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<form method="post" action="/app/admin/account" class="inline add"><label class="sr" for="new-email">Email</label><input id="new-email" name="email" type="email" placeholder="email@company.com" required> ` +
    `${tierSelect("")} ${quoteInput(0)} ${billingSelect()} ${invoiceCheck(false, "new-inv")} ${pilotSelect("")} ${stepCheck(false, "logs", "Logs received", "new-logs")} ${stepCheck(false, "evidence", "Evidence ready", "new-ev")} ${communitySelect("")} <button class="btn" name="action" value="add">Add account</button></form>` +
    `<h2>Decided (${done.length})</h2>${done.length ? `<ul class="apps">${done.map(card).join("")}</ul>` : `<p class="muted">None yet.</p>`}` +
    `<p class="note">Quotes must sit inside the plan's published range. Paid plans move to Active or Paid when Stripe confirms; "Billing" overrides that by hand. ` +
    `"Allow invoice" lets that customer ask for a Stripe invoice (${INVOICE_DAYS} days to pay) instead of paying by card: their workspace opens at once and locks if the invoice goes overdue. ` +
    `Applications delete themselves 180 days after they arrive.</p>`
  );
}

const MAX_FORM = 16 * 1024;
// USER_CAP (wrangler vars, default 50 = Cloudflare Zero Trust's free sign-in seats): once there are that many accounts,
// new self-serve sign-ups wait on the list. People who already have an account are never blocked.
export const userCap = (env) => { const n = Number(env.USER_CAP ?? 50); return Number.isInteger(n) && n > 0 ? n : 50; };
const atCap = async (env) => (await listAccounts(env)).length >= userCap(env);
// A Checkout Session is kept on the account (id, link, expiry, amount). Clicking again reuses it while it has more than
// 10 minutes left at the same amount, so repeated clicks don't create sessions; and only that session's payment counts.
const keep = (session, amount) => ({ id: session.id, url: session.url, amount, expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null });
const reusable = (c, amount) => (c?.url && c.amount === amount && c.expiresAt && Date.parse(c.expiresAt) > Date.now() + 600_000 ? c : null);
/** Hand an email to the next admin page without putting it in a URL: a random token that expires in 10 minutes. */
async function flash(env, email) {
  const token = crypto.randomUUID();
  await env.DATA.put(`flash:${token}`, email, { expirationTtl: 600 });
  return token;
}

const signedOut = (respond) =>
  respond(`<!doctype html><meta charset="utf-8"><title>Sign in · Lightbound</title><link rel="stylesheet" href="/assets/site.css"><main class="vault wrap"><div><p class="k">401_SIGN_IN</p><h1>Please sign in.</h1><p class="muted">The workspace is for approved accounts and Constellation members.</p><p class="actions"><a class="btn" href="/app/">Sign in</a> <a class="btn ghost" href="/gauss/apply/">Apply</a></p></div></main>`,
    401, "text/html; charset=utf-8", APP_HEADERS);

// A new plan or quote starts billing afresh: no earlier invoice, paid year or event can count towards it.
const FRESH = { eventAt: null, invoice: null, invoiceUrl: null, dueAt: null, paidUntil: null, checkout: null };

/** Quote from the form, in cents, only if it sits inside the plan's range. */
function quoteFrom(form, tier) {
  const dollars = Number(form.get("quote"));
  return tier && quoteInRange(tier, dollars) ? Math.round(dollars * 100) : null;
}

async function memberOpportunities(env, account, latest) {
  const [programmes, ukri, uksa, news] = await Promise.all(["programmes", "ukri", "uksa", "news"].map((n) => readFeed(env, n)));
  const application = !Array.isArray(account?.interests) && latest?.kind === "constellation" ? await getApplication(env, latest.id) : null;
  return renderOpportunities({ feeds: { programmes, ukri, uksa, news }, account, application });
}

/** Everything under /app/. */
export async function handleApp(request, env, url, { respond, fillPage, fetchImpl }) {
  const id = await accessIdentity(request, env, { fetchImpl });
  if (!id) return signedOut(respond);
  const admin = isAdmin(env, id.email);
  const back = (to) => new Response(null, { status: 303, headers: { location: to, ...APP_HEADERS } });
  const fail = (status, text) => respond(`${text}\n`, status, "text/plain; charset=utf-8", APP_HEADERS);
  const billingDown = () => respond(`<!doctype html><meta charset="utf-8"><title>Billing unavailable · Lightbound</title><link rel="stylesheet" href="/assets/site.css"><main class="vault wrap"><div><p class="k">503_BILLING</p><h1>Billing is unavailable right now.</h1><p class="muted">Nothing was charged. Please try again shortly, or email jzwnathan@lightbound.uk.</p><p class="actions"><a class="btn" href="/app/">Back to your workspace</a></p></div></main>`,
    503, "text/html; charset=utf-8", APP_HEADERS);

  if (request.method === "POST") {
    if (!sameOrigin(request)) return fail(403, "Forbidden");
    // Evidence upload (admin only): the one multipart form, read through its own byte cap, one file at a time.
    if (url.pathname === "/app/admin/evidence") {
      if (!admin) return fail(403, "Forbidden");
      const type = request.headers.get("content-type") ?? "";
      if (!/^multipart\/form-data;/i.test(type)) return back("/app/admin/?error=evidence-type");
      const bytes = await readCappedBytes(request, EVIDENCE_MAX_BYTES + 64 * 1024);
      if (bytes === null) return back("/app/admin/?error=evidence-size");
      let form;
      try { form = await new Request(request.url, { method: "POST", headers: { "content-type": type }, body: bytes }).formData(); } catch { return back("/app/admin/?error=evidence-type"); }
      const email = String(form.get("email") ?? "").trim().toLowerCase();
      if (!EMAIL.test(email) || !(await getAccount(env, email))) return back("/app/admin/?error=evidence-none");
      const error = await addEvidence(env, email, form.get("file"), id.email);
      return back(error ? `/app/admin/?error=${error}` : "/app/admin/");
    }
    // Every form here is small: the body is read once, through a byte cap.
    const raw = await readCapped(request, MAX_FORM);
    if (raw === null) return fail(413, "Too large");
    // Customer actions: start checkout or open the billing portal (both on Stripe's own pages), or ask for an invoice.
    if (url.pathname === "/app/checkout" || url.pathname === "/app/billing" || url.pathname === "/app/invoice") {
      const account = await getAccount(env, id.email);
      try {
        const canPay = payable(account) && ["due", "canceled"].includes(billingStatus(account));
        if (url.pathname === "/app/invoice") {
          if (!canPay || !invoiceable(account)) return back("/app/");
          const inv = await createInvoice(env, account, fetchImpl);
          await putAccount(env, { ...account, billing: { ...(account.billing ?? {}), status: "invoice_open", customer: inv.customer ?? account.billing?.customer ?? null, invoice: inv.id,
            invoiceUrl: inv.hosted_invoice_url ?? null, dueAt: inv.due_date ? new Date(inv.due_date * 1000).toISOString() : null } }, id.email);
          return back("/app/?invoice=sent");
        }
        if (url.pathname === "/app/checkout") {
          if (!canPay) return back("/app/");
          const open = reusable(account.billing?.checkout, account.quote);
          const session = open ?? (await createCheckout(env, account, url.origin, fetchImpl));
          if (!session?.url) return back("/app/");
          if (!open) await putAccount(env, { ...account, billing: { ...(account.billing ?? {}), checkout: keep(session, account.quote) } }, id.email);
          return new Response(null, { status: 303, headers: { location: session.url, ...APP_HEADERS } });
        }
        const session = customerOf(account) ? await createPortal(env, account, url.origin, fetchImpl) : null;
        if (!session?.url) return back("/app/");
        return new Response(null, { status: 303, headers: { location: session.url, ...APP_HEADERS } });
      } catch {
        return billingDown();
      }
    }
    if (url.pathname.startsWith("/app/edu/")) {
      const existing = await getAccount(env, id.email);
      if (!existing && url.pathname !== "/app/edu/invoice" && (await atCap(env))) return back("/app/?full=edu");
      const account = existing ?? { email: id.email };
      const form = new URLSearchParams(raw);
      const ready = eduMode(env) === "open" && eduEligible(account, id.email) && !eduOpen(account);
      try {
        if (url.pathname === "/app/edu/student") {
          // Students need their own university address: an approval for review or a department licence doesn't count.
          if (!ready || form.get("student") !== "yes" || !isAcademicEmail(id.email) || account.edu?.plan === "department") return back("/app/");
          const now = new Date();
          await putAccount(env, { ...account, edu: { ...(account.edu ?? {}), plan: "student", studentConfirmedAt: now.toISOString(),
            billing: { status: "paid", free: true, paidUntil: new Date(now.getTime() + YEAR_MS).toISOString() } } }, id.email);
          return back("/app/?edu=student");
        }
        if (url.pathname === "/app/edu/checkout") {
          const price = eduStaffPrice(env);
          if (!ready || !price) return back("/app/");
          const open = reusable(account.edu?.checkout, price);
          const session = open ?? (await createEduCheckout(env, account, url.origin, price, fetchImpl));
          if (!session?.url) return back("/app/");
          if (!open) await putAccount(env, { ...account, edu: { ...(account.edu ?? {}), checkout: keep(session, price) } }, id.email);
          return new Response(null, { status: 303, headers: { location: session.url, ...APP_HEADERS } });
        }
        if (url.pathname === "/app/edu/invoice") {
          if (!eduInvoiceable(account) || !["due", "canceled"].includes(billingStatus({ billing: account.edu.billing }))) return back("/app/");
          const inv = await createEduInvoice(env, account, fetchImpl);
          await putAccount(env, { ...account, edu: { ...account.edu, customer: inv.customer ?? account.edu.customer ?? null, billing: { ...(account.edu.billing ?? {}), status: "invoice_open",
            invoice: inv.id, invoiceUrl: inv.hosted_invoice_url ?? null, dueAt: inv.due_date ? new Date(inv.due_date * 1000).toISOString() : null } } }, id.email);
          return back("/app/?invoice=sent");
        }
      } catch {
        return billingDown();
      }
      return fail(404, "Not found");
    }
    if (url.pathname === "/app/argo/setup") {
      // Included for operators and staff; a request we answer by email (nothing is paid or installed from here).
      const account = await getAccount(env, id.email);
      const staff = isStaff(env, id.email);
      if (!staff && !isOperator(account)) return fail(403, "Forbidden");
      if (!account?.argo?.requestedAt) await putAccount(env, { ...(account ?? { email: id.email }), argo: { ...(account?.argo ?? {}), requestedAt: new Date().toISOString() } }, id.email);
      return back("/app/?argo=requested");
    }
    const isMember = admin || (await getAccount(env, id.email))?.community === "member";
    if (url.pathname === "/app/prefs") {
      const form = new URLSearchParams(raw);
      const account = await getAccount(env, id.email);
      if (form.get("what") === "interests") {
        // Members' matching interests: known tags only; an empty choice is kept (it means "none", not "suggest again").
        if (!(account?.community === "member" || admin)) return fail(403, "Forbidden");
        const interests = cleanTags(form.getAll("interest"));
        if (JSON.stringify(account?.interests) !== JSON.stringify(interests)) await putAccount(env, { ...(account ?? { email: id.email }), interests }, id.email);
        return back("/app/#opps-h");
      }
      const tz = form.get("tz");
      if (isZone(tz) && (account || admin) && account?.tz !== tz) await putAccount(env, { ...(account ?? { email: id.email }), tz }, id.email);
      return back("/app/#calls-h");
    }
    if (url.pathname === "/app/calls/rsvp") {
      if (!isMember) return fail(403, "Forbidden");
      const f = new URLSearchParams(raw);
      const result = await rsvp(env, f.get("id") ?? "", id.email, f.get("want") === "yes");
      return back(`/app/?call=${result}#calls-h`);
    }
    if (!admin) return fail(403, "Forbidden");
    const form = new URLSearchParams(raw);
    if (url.pathname === "/app/admin/calls") {
      if (form.get("action") === "delete") {
        if (await getCall(env, form.get("id") ?? "")) await deleteCall(env, form.get("id"));
        return back("/app/admin/#calls");
      }
      const title = String(form.get("title") ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
      const start = zonedToUtc(form.get("start"), form.get("zone"));
      const minutes = [30, 45, 60, 90].includes(Number(form.get("minutes"))) ? Number(form.get("minutes")) : 60;
      const capacity = Math.min(200, Math.max(2, Number.parseInt(form.get("capacity") ?? "20", 10) || 20));
      const link = String(form.get("link") ?? "").trim();
      const notes = String(form.get("notes") ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
      if (!title || start === null || start < Date.now() || (link && !/^https:\/\/[^\s<>"]+\.[^\s<>"]+$/i.test(link)) || link.length > 300)
        return back("/app/admin/?error=call#calls");
      await saveCall(env, { title, start: new Date(start).toISOString(), minutes, capacity, link, notes });
      return back("/app/admin/#calls");
    }
    const tier = tierById(form.get("tier"));
    const pilot = PILOT_STEPS.includes(form.get("pilot")) ? form.get("pilot") : null;
    const community = form.get("community") === "member" ? "member" : null;
    if (url.pathname === "/app/admin/decide") {
      const app = await getApplication(env, form.get("id") ?? "");
      if (!app || app.status !== "new") return back("/app/admin/");
      const department = app.kind === "edu" && form.get("decision") === "department";
      const approve = form.get("decision") === "approve" || department;
      const dollars = Number(form.get("quote"));
      if (department && !(Number.isFinite(dollars) && dollars > 0 && dollars <= 1_000_000)) return back("/app/admin/?error=edu");
      if (approve && app.kind === "gauss" && (!tier || (tier.billing !== "invoice" && quoteFrom(form, tier) === null))) return back("/app/admin/?error=quote");
      await setApplicationStatus(env, app, approve ? "approved" : "declined", id.email);
      if (approve && app.kind === "edu") { // self-serve eligibility, or a department licence at a yearly quote (cents)
        const prev = (await getAccount(env, app.email)) ?? { email: app.email };
        const edu = { ...(prev.edu ?? {}), approvedAt: new Date().toISOString(),
          ...(department ? { plan: "department", quote: Math.round(dollars * 100), institution: app.institution ?? null, seats: app.seats ?? null, billing: { status: "due" } } : {}) };
        await putAccount(env, { ...prev, name: prev.name ?? app.name, org: prev.org ?? app.institution ?? null, edu }, id.email);
      } else if (approve && !["workshop", "argo"].includes(app.kind)) { // workshop requests and old Argo list entries are leads: no account change
        const prev = (await getAccount(env, app.email)) ?? { email: app.email };
        const base = { ...prev, name: prev.name ?? app.name, org: prev.org ?? app.org ?? null };
        await putAccount(env, app.kind === "gauss"
          ? { ...base, tier: tier.id, quote: quoteFrom(form, tier), invoice: form.get("invoice") === "yes", billing: { ...(prev.billing ?? {}), ...FRESH, status: tier.billing === "invoice" ? "invoiced" : "due" }, pilot: prev.pilot ?? (tier.id === "pilot" ? "Scoping" : null), approvedAt: prev.approvedAt ?? new Date().toISOString() }
          : { ...base, community: "member", invitedAt: new Date().toISOString() }, id.email);
        if (app.kind === "constellation") return back(`/app/admin/?invited=${await flash(env, app.email)}`);
      }
      return back("/app/admin/");
    }
    if (url.pathname === "/app/admin/invite") {
      const email = String(form.get("email") ?? "").trim().toLowerCase();
      if (!EMAIL.test(email)) return back("/app/admin/");
      const prev = (await getAccount(env, email)) ?? { email };
      const name = String(form.get("name") ?? "").trim().slice(0, 100) || prev.name || null;
      await putAccount(env, { ...prev, name, community: "member", invitedAt: new Date().toISOString() }, id.email);
      return back(`/app/admin/?invited=${await flash(env, email)}`);
    }
    if (url.pathname === "/app/admin/evidence/delete") {
      const email = String(form.get("email") ?? "").trim().toLowerCase();
      if (EMAIL.test(email)) await deleteEvidence(env, email, form.get("id") ?? "", id.email);
      return back("/app/admin/");
    }
    if (url.pathname === "/app/admin/argo") {
      const account = await getAccount(env, String(form.get("email") ?? ""));
      if (account?.argo?.requestedAt && !account.argo.sentAt) await putAccount(env, { ...account, argo: { ...account.argo, sentAt: new Date().toISOString() } }, id.email);
      return back("/app/admin/");
    }
    if (url.pathname === "/app/admin/account") {
      const email = String(form.get("email") ?? "").trim().toLowerCase();
      if (!EMAIL.test(email)) return back("/app/admin/");
      if (form.get("action") === "delete") {
        await deleteAccount(env, email);
        await deleteAllEvidence(env, email);
        return back("/app/admin/");
      }
      const existing = await getAccount(env, email);
      // The add form is a full overwrite, so for an address that already has an account it refuses; the account's own row edits it.
      if (form.get("action") === "add" && existing) return fail(409, "That address already has an account. Change it from its row in the account list (Save there); nothing was changed.");
      const prev = existing ?? { email };
      const quote = quoteFrom(form, tier);
      const changed = (tier?.id ?? null) !== (prev.tier ?? null) || (quote ?? null) !== (prev.quote ?? null);
      const override = Object.hasOwn(BILLING, form.get("billing") ?? "") ? form.get("billing") : null;
      const status = override ?? (changed ? (tier?.billing === "invoice" ? "invoiced" : tier ? "due" : null) : prev.billing?.status ?? null);
      const billing = status ? { ...(prev.billing ?? {}), ...(changed ? FRESH : override ? { eventAt: null } : {}), status } : prev.billing ?? null;
      await putAccount(env, { ...prev, tier: tier?.id ?? null, quote, invoice: form.get("invoice") === "yes", billing, pilot, community,
        // Dates are kept once set; ticking sets today, unticking clears. Approval is dated the first time a plan is set.
        approvedAt: prev.approvedAt ?? (tier ? new Date().toISOString() : null), logsAt: form.get("logs") === "yes" ? prev.logsAt ?? new Date().toISOString() : null, evidenceAt: form.get("evidence") === "yes" ? prev.evidenceAt ?? new Date().toISOString() : null }, id.email);
      return back("/app/admin/");
    }
    return fail(404, "Not found");
  }

  const ics = /^\/app\/calls\/([a-z0-9-]{3,40})\.ics$/.exec(url.pathname);
  if (ics) {
    const account = await getAccount(env, id.email);
    if (!admin && account?.community !== "member") return fail(403, "Forbidden");
    const call = await getCall(env, ics[1]);
    if (!call) return fail(404, "Not found");
    const booked = admin || !!(await env.DATA.get(`rsvp:${call.id}:${id.email}`));
    const body = renderEventIcs({ uid: `call-${call.id}`, start: call.start, minutes: call.minutes, summary: `Constellation: ${call.title}`,
      description: [call.notes, booked && call.link ? `Join: ${call.link}` : "Book a seat at https://lightbound.space/app/ to get the link."].filter(Boolean).join("\n"),
      url: booked && call.link ? call.link : "" });
    return respond(body, 200, "text/calendar; charset=utf-8", { ...APP_HEADERS, "content-disposition": 'attachment; filename="constellation-call.ics"' });
  }
  const evidenceFile = /^\/app\/evidence\/([a-z0-9]{6,30})$/.exec(url.pathname);
  if (evidenceFile) {
    // Only the signed-in account's own files: the key is built from who they are, so another account's id is simply not found.
    const file = await getEvidence(env, id.email, evidenceFile[1]);
    return file ? downloadResponse(file, APP_HEADERS) : fail(404, "Not found");
  }
  // The weekly Constellation Brief: members and admins only. Read-only: seven cached feeds and the member's own
  // account (for their time zone, taken from the signed-in email); nothing is written, listed or fetched upstream.
  if (url.pathname === "/app/brief") return back("/app/brief/");
  if (url.pathname === "/app/brief/") {
    const account = await getAccount(env, id.email);
    if (!admin && account?.community !== "member") return back("/app/");
    const records = await Promise.all(BRIEF_FEEDS.map((n) => readFeed(env, n)));
    const brief = assembleBrief(Object.fromEntries(BRIEF_FEEDS.map((n, i) => [n, records[i]])), { isConfigured: (n) => configured(env, n) });
    return fillPage("/app/", { workspace: () => renderBrief(brief, { tz: isZone(account?.tz) ? account.tz : "UTC" }) }, 200, APP_HEADERS);
  }
  if (url.pathname === "/app/edu/") {
    const account = await getAccount(env, id.email);
    if (!admin && !eduOpen(account)) return back("/app/");
    return fillPage("/app/", { workspace: () => renderClassroom() }, 200, APP_HEADERS);
  }
  // Site feedback (feedback.js): admins only, read-only; the list is read here, never on a public page.
  if (url.pathname === "/app/admin/feedback/" || url.pathname === "/app/admin/feedback/summary.txt") {
    if (!admin) return fail(403, "Forbidden");
    const items = await listFeedback(env).catch(() => null);
    if (!items) return fail(503, "Feedback is unavailable right now");
    if (url.pathname.endsWith(".txt")) return respond(feedbackSummary(items), 200, "text/plain; charset=utf-8", APP_HEADERS); // list metadata only
    const details = Object.fromEntries(await Promise.all(items.slice(0, FEEDBACK_DETAILS).map(async (i) => [i.id, (await env.DATA.get(`fb:${i.id}`, { type: "json" })) ?? {}])));
    return fillPage("/app/admin/", { admin: () => renderFeedbackAdmin(items, details) }, 200, APP_HEADERS);
  }
  if (url.pathname === "/app/admin/") {
    if (!admin) return fail(403, "Forbidden");
    const applications = await listApplications(env);
    const details = Object.fromEntries(await Promise.all(applications.filter((a) => a.status === "new").slice(0, ADMIN_DETAILS).map(async (a) => [a.id, (await getApplication(env, a.id)) ?? {}])));
    const accounts = await listAccounts(env);
    const token = url.searchParams.get("invited");
    const invitedEmail = /^[0-9a-f-]{36}$/.test(token ?? "") ? await env.DATA.get(`flash:${token}`) : null;
    const invited = invitedEmail ? await getAccount(env, invitedEmail) : null;
    const error = ["quote", "call", "edu", ...Object.keys(EVIDENCE_ERRORS)].includes(url.searchParams.get("error")) ? url.searchParams.get("error") : null;
    const evidence = Object.fromEntries(await Promise.all(accounts.map(async (a) => [a.email, await listEvidence(env, a.email, a.evidenceCount)])));
    const calls = await listCalls(env);
    return fillPage("/app/admin/", { admin: () => renderAdmin({ applications, accounts, details, invited: invited?.community === "member" ? invited : null, error, cap: userCap(env), evidence, origin: url.origin }) +
      `<div id="calls">${error === "call" ? `<p class="banner warn" role="alert">Not scheduled: give a title, a future start time and an https link (or none).</p>` : ""}` +
      `${renderCallsAdmin(calls, accounts.filter((a) => a.community === "member").map((a) => a.email), url.origin)}</div>` +
      `<p class="actions"><a class="btn ghost" href="/app/admin/feedback/">Site feedback</a></p>` }, 200, APP_HEADERS);
  }
  if (url.pathname === "/app/") {
    const accountP = getAccount(env, id.email);
    const [account, weather, latest, files] = await Promise.all([accountP, readFeed(env, "weather"), latestApplication(env, id.email), accountP.then((a) => listEvidence(env, id.email, a?.evidenceCount))]);
    const mine = latest ? [latest] : [];
    const eduNotice = { started: "edu-started", student: "edu-student" }[url.searchParams.get("edu")];
    const full = { edu: "full-edu" }[url.searchParams.get("full")];
    const notice = full ?? eduNotice ?? (url.searchParams.get("argo") === "requested" ? "argo" : url.searchParams.get("invoice") === "sent" ? "invoice" : ["success", "cancelled"].includes(url.searchParams.get("checkout")) ? url.searchParams.get("checkout") : "");
    const member = admin || account?.community === "member";
    const calls = member ? await listCalls(env) : [];
    const callNotice = url.searchParams.get("call") ?? "";
    // Members' opportunities: four cached feeds, plus their own application only while no interests are saved.
    const opps = member ? await memberOpportunities(env, account, latest) : "";
    return fillPage("/app/", { workspace: () => renderWorkspace({ email: id.email, account, admin, weather, consoleUrl: env.GAUSS_APP_URL || "", supportUrl: env.SUPPORT_URL || "", argo: argoCard(account, { staff: isStaff(env, id.email) }), edu: eduCard(env, account ?? { email: id.email }, id.email, url.searchParams.get("edu") === "start"), staff: isStaff(env, id.email) ? staffCard(env.OPS_URL) : "", evidence: evidenceCard(files), applications: mine, notice }) +
      (member ? renderCalls({ calls, email: id.email, tz: isZone(account?.tz) ? account.tz : "UTC", notice: callNotice }) : "") + opps }, 200, APP_HEADERS);
  }
  return fail(404, "Not found");
}
