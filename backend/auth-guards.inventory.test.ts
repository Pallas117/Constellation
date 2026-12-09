import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { getMigrations } from "better-auth/db/migration";
import { rawPathVariants, rawRequest, type RawReply } from "./test-helpers/raw-path.js";

// GAU-292: every auth guard, proven in ONE running backend (the real better-auth config from backend/better-auth.ts
// behind the real server middleware), so a merge that drops or shadows a guard fails here even if each guard's own
// test still passes in isolation. Guards: invite-only sign-up (#359), the per-account sign-in pause (#352), the idle
// end of operator sessions (#354, #377) and the passkey step-up (#388). Then every /api/auth route better-auth
// mounts, and the passkey and auth rate limiters, against raw rewritten paths (#211 item 6, #377).
// In process only: a throwaway auth database (never .auth.db) and an ephemeral loopback port (never :3001).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-auth-inventory-"));
const ORIGIN = "http://localhost:8080"; // trusted by CORS and better-auth's origin check
process.env.AUTH_DB_PATH = path.join(tmp, "auth.db");
process.env.AUTH_REQUIRED = "true";
process.env.ALLOWED_ORIGINS = ORIGIN;
process.env.BETTER_AUTH_SECRET = "test-only-secret-inventory-0123456789abcdef";
process.env.SIGNUP_ALLOWED_EMAILS = "op@example.com,pk@example.com";

// Both read the environment above when first imported.
const { auth } = await import("./better-auth.js");
const { PASSKEY_STEP_UP_CODE } = await import("./passkey-policy.js");
const { startBackend, stopBackend } = await import("./server.js");

const PASSWORD = "a-long-test-password";
let port = 0;
let base = "";
let db: Database.Database;
const cookies: Record<string, string> = {};

// A fresh outside address per request (benchmarking range 198.18.0.0/15), sent as X-Forwarded-For from the loopback
// peer the way the local proxy does. CyberTiger blocks an address after a suspicious path, so none is reused.
let nextIp = 0;
const freshIp = () => {
  nextIp += 1;
  return `198.18.${nextIp >> 8}.${nextIp & 255}`;
};

function call(method: string, route: string, opts: { from?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN, "content-type": "application/json" };
  if (opts.from) headers["x-forwarded-for"] = opts.from;
  if (opts.cookie) headers.cookie = opts.cookie;
  return fetch(`${base}${route}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

const signIn = (email: string, password: string, from?: string) => call("POST", "/api/auth/sign-in/email", { from, body: { email, password } });

before(async () => {
  await (await getMigrations(auth.options)).runMigrations();
  db = new Database(process.env.AUTH_DB_PATH);
  ({ port } = await startBackend({ host: "127.0.0.1", port: 0 }));
  base = `http://127.0.0.1:${port}`;

  // Invited accounts, made from the machine itself (a direct local caller), like the owner's console.
  for (const name of ["op", "pk"]) {
    const signUp = await call("POST", "/api/auth/sign-up/email", { body: { email: `${name}@example.com`, password: PASSWORD, name } });
    assert.equal(signUp.status, 200, `sign-up ${name}: ${await signUp.text()}`);
  }
  // The same UPDATE `npm run auth:set-role` runs: idle sign-out applies to operator and admin sessions.
  assert.equal(db.prepare("UPDATE user SET role = 'operator' WHERE email = ?").run("op@example.com").changes, 1);
  for (const name of ["op", "pk"]) {
    const r = await signIn(`${name}@example.com`, PASSWORD);
    assert.equal(r.status, 200, `sign-in ${name}: ${await r.text()}`);
    cookies[name] = r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    assert.match(cookies[name], /session_token=/, `sign-in ${name} set no session cookie`);
  }
});

after(async () => {
  await stopBackend();
  db?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * The keys at the top level of the `betterAuth({ ... })` call in backend/better-auth.ts, read from the source text.
 * TypeScript accepts a duplicate key in an object literal when the types match, and the later one silently replaces
 * the earlier (a second `hooks` would drop every guard in the first), so this counts what is written, not what runs.
 * Strings and comments are skipped; nested objects (e.g. databaseHooks.session) are not top level.
 */
function topLevelAuthConfigKeys(source: string): string[] {
  const start = source.indexOf("betterAuth({");
  assert.ok(start >= 0, "backend/better-auth.ts calls betterAuth({ ... })");
  let depth = 0;
  let topLevel = "";
  for (let i = start + "betterAuth(".length; i < source.length; i++) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "/") {
      i = source.indexOf("\n", i) - 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < source.length && source[i] !== c; i++) if (source[i] === "\\") i++;
      continue;
    }
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) break;
    } else if (depth === 1) topLevel += c;
    if (depth === 1 && (c === "{" || c === ",")) topLevel += "\n";
  }
  return [...topLevel.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)].map((m) => m[1]);
}

test("[REQ-SEC-025][REQ-SEC-027][REQ-SEC-024][REQ-SEC-003] every auth guard fires in one backend: invite-only sign-up, account pause, idle end, passkey step-up", async (t) => {
  // 0. One `hooks` and one `session` key in the better-auth config, counted in the source text.
  const source = fs.readFileSync(fileURLToPath(new URL("./better-auth.ts", import.meta.url)), "utf8");
  const keys = topLevelAuthConfigKeys(source);
  assert.ok(keys.includes("plugins") && keys.includes("databaseHooks"), `config keys read from source: ${keys.join(", ")}`);
  assert.equal(keys.filter((k) => k === "hooks").length, 1, "exactly one top-level hooks key in backend/better-auth.ts");
  assert.equal(keys.filter((k) => k === "session").length, 1, "exactly one top-level session key in backend/better-auth.ts");
  assert.equal(new Set(keys).size, keys.length, `no duplicate top-level key: ${keys.join(", ")}`);

  // 1. Invite-only sign-up (#359): a stranger is refused with 403 and no account row is written.
  const stranger = await call("POST", "/api/auth/sign-up/email", {
    from: freshIp(),
    body: { email: "stranger@example.com", password: PASSWORD, name: "stranger" },
  });
  assert.equal(stranger.status, 403, "sign-up off the invite list is refused");
  assert.match(JSON.stringify(await stranger.json()), /invitation only/);
  const rows = db.prepare("SELECT COUNT(*) AS n FROM user WHERE email = ?").get("stranger@example.com") as { n: number };
  assert.equal(rows.n, 0, "no account row");

  // 2. Account pause (#352): five wrong passwords for one email (spread over addresses), then 429 with Retry-After.
  const victim = "paused@example.com";
  for (let i = 0; i < 5; i++) assert.equal((await signIn(victim, `guess-${i}`, freshIp())).status, 401, `guess ${i + 1}`);
  const paused = await signIn(victim, PASSWORD, freshIp());
  assert.equal(paused.status, 429, "the sixth try is paused, from a new address too");
  assert.match(paused.headers.get("retry-after") ?? "", /^[1-9]\d*$/, "Retry-After in whole seconds");
  assert.match(JSON.stringify(await paused.json()), /Too many failed sign-ins/);

  // 3. Passkey step-up (#388): the account has a passkey; its password-only session can't start adding another.
  const pkUser = db.prepare("SELECT id FROM user WHERE email = ?").get("pk@example.com") as { id: string };
  db.prepare(
    "INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt) VALUES (?, ?, ?, ?, ?, 0, 'singleDevice', 0, 'internal', ?)",
  ).run(randomUUID(), "existing", "test-public-key", pkUser.id, randomUUID(), new Date().toISOString());
  const second = await call("GET", "/api/auth/passkey/generate-register-options", { cookie: cookies.pk });
  assert.equal(second.status, 428, "a second passkey needs a fresh passkey touch");
  assert.equal(((await second.json()) as { code?: string }).code, PASSKEY_STEP_UP_CODE);

  // 4. Idle end (#354): the operator session, quiet for 31 min, is refused with x-gauss-session: ended.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const active = await call("GET", "/api/auth/get-session", { cookie: cookies.op });
  assert.equal(active.status, 200, "an active operator session is accepted");
  t.mock.timers.tick(31 * 60_000);
  for (const route of ["/api/auth/get-session", "/api/auth/list-sessions"]) {
    const ended = await call("GET", route, { cookie: cookies.op });
    assert.equal(ended.status, 401, `${route}: 31 min idle is refused`);
    assert.equal(ended.headers.get("x-gauss-session"), "ended", route);
  }
});

/** Why a raw-path request was not served as the cleaned-up route, or null if nothing refused it. */
function refusal(reply: RawReply): string | null {
  if (reply.status === 404) return "not found (taken as the literal path)";
  if (reply.status === 400 && /Suspicious request signature/.test(reply.body)) return "CyberTiger signature";
  if (reply.status === 400 && /Bad request path/.test(reply.body)) return "passkey path guard";
  if (reply.status === 401 && reply.headers["x-gauss-session"] === "ended") return "idle check";
  return null;
}

/** Every route better-auth's router serves under /api/auth (server-only endpoints have no path), params filled in. */
function mountedAuthRoutes(): Array<{ route: string; method: string }> {
  const fill: Record<string, string> = { ":id": "google", ":token": "not-a-real-token" };
  return Object.values(auth.api as Record<string, { path?: string; options?: { method?: string | string[] } }>)
    .filter((endpoint) => typeof endpoint?.path === "string" && endpoint.path.startsWith("/"))
    .map((endpoint) => {
      const method = endpoint.options?.method;
      return {
        route: (endpoint.path as string).replace(/:[A-Za-z]+/g, (param) => fill[param] ?? "x"),
        method: (Array.isArray(method) ? method[0] : method) ?? "GET",
      };
    });
}

const send = (route: string, method: string, from: string) =>
  rawRequest({
    port,
    method,
    path: route,
    headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": from },
    body: method === "GET" ? undefined : "{}",
  });

test("[REQ-SEC-023][REQ-SEC-003][REQ-SEC-019] raw rewritten paths (.., %2e%2e, %2E%2E, ..%5c, //) never serve an /api/auth route or dodge the passkey and auth limiters", async () => {
  const routes = mountedAuthRoutes();
  for (const expected of ["/sign-in/email", "/sign-up/email", "/get-session", "/passkey/verify-authentication", "/passkey/generate-register-options"]) {
    assert.ok(routes.some((r) => r.route === expected), `better-auth's router lists ${expected}`);
  }

  const served: string[] = [];
  for (const { route, method } of routes) {
    // The canonical path is mounted (not 404), so a 404 on a rewritten path means it was not routed there.
    const canonical = await send(`/api/auth${route}`, method, freshIp());
    assert.notEqual(canonical.status, 404, `${method} /api/auth${route} is mounted`);
    for (const variant of rawPathVariants("/api/auth", route)) {
      const reply = await send(variant.path, method, freshIp());
      if (refusal(reply) === null) served.push(`${method} ${variant.path} -> ${reply.status} ${reply.body.slice(0, 120)}`);
    }
  }
  assert.deepEqual(served, [], "every rewritten path is refused or taken literally, never served as the route");

  // The limiters: for each rewritten path, a fresh address uses up the canonical path's budget, then sends that path.
  // Sign-in: better-auth's rule, 5 a minute (an empty body is a 400 the limiter still counts, so no wrong password
  // trips the account pause). Passkey verify: server.ts, 10 a minute. One address per path, because CyberTiger blocks
  // an address after a suspicious signature and would answer every later path with its own 429 (#401 review, F1).
  // CyberTiger's path-traversal signature (cybertiger/daemon.ts) answers the dot-segment spellings before any limiter;
  // every other spelling must get past it and meet the route's own refusal: the passkey path guard (server.ts) for
  // passkey routes, a 404 (not routed, so no budget to find) for better-auth's.
  const signatureKinds = new Set(["dot-dot", "pct-dot-lower", "pct-dot-upper", "pct-slash"]);
  const wrong: string[] = [];
  for (const { route, max, message, guard } of [
    { route: "/sign-in/email", max: 5, message: /too many requests/i, guard: null },
    { route: "/passkey/verify-authentication", max: 10, message: /Too many passkey attempts/, guard: /Bad request path/ },
  ]) {
    for (const variant of rawPathVariants("/api/auth", route)) {
      const ip = freshIp();
      for (let i = 0; i < max; i++) assert.notEqual((await send(`/api/auth${route}`, "POST", ip)).status, 429, `${route} try ${i + 1}`);
      const limited = await send(`/api/auth${route}`, "POST", ip);
      assert.equal(limited.status, 429, `${route}: limited after ${max}`);
      assert.match(limited.body, message, route);
      const reply = await send(variant.path, "POST", ip);
      const got = `${variant.kind} ${variant.path} -> ${reply.status} ${reply.body.slice(0, 120)}`;
      assert.doesNotMatch(reply.body, /Nadia|CyberTiger/, `${got}: CyberTiger's address block answered, not the route`);
      const [status, body] = signatureKinds.has(variant.kind)
        ? [400, /Suspicious request signature/]
        : guard
          ? [400, guard]
          : [404, /^$/];
      if (reply.status !== status || !body.test(reply.body)) wrong.push(got);
    }
  }
  assert.deepEqual(wrong, [], "each rewritten path from a spent address gets its expected refusal");
});
