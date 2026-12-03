import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { getMigrations } from "better-auth/db/migration";
import { auth } from "./better-auth.js";
import { startBackend, stopBackend } from "./server.ts";

// Threat model TM-04 / TM-12: operator and admin sessions end on the server after 30 min without a request. The
// dashboard left open then gets 401s with `x-gauss-session: ended`, and CyberTiger must not count those against
// the operator's own address (or they'd be blocked when they come back).
test("an operator session idle for 30 min is ended on the server; the 401s that follow don't trip CyberTiger", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  const base = `http://${host}:${port}`;

  // Stand in for the session lookup and revoke, so the real guard, idle check and API policy run.
  const api = auth.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = { getSession: api.getSession, revokeSession: api.revokeSession };
  const revoked: unknown[] = [];
  api.getSession = async () => ({
    session: { token: "idle-test-session-token" },
    user: { id: "op-1", email: "op@example.com", role: "operator" },
  });
  api.revokeSession = async (input: unknown) => {
    revoked.push((input as { body?: { token?: string } }).body?.token);
    return { status: true };
  };
  t.after(async () => {
    Object.assign(api, real);
    t.mock.timers.reset();
    await stopBackend();
  });

  // An outside address (X-Forwarded-For from the loopback proxy), so CyberTiger would count its failures.
  const headers = { "x-forwarded-for": "203.0.113.90" };
  const status = () => fetch(`${base}/api/rag/status`, { headers });

  const first = await status();
  assert.notEqual(first.status, 401, "active operator session is accepted");
  t.mock.timers.tick(29 * 60_000);
  assert.notEqual((await status()).status, 401, "29 min later: still active, and the clock restarts");

  t.mock.timers.tick(31 * 60_000);
  const ended = await status();
  assert.equal(ended.status, 401, "31 min idle: ended on the server");
  assert.equal(ended.headers.get("x-gauss-session"), "ended");
  assert.match(JSON.stringify(await ended.json()), /30 minutes without activity/);
  assert.deepEqual(revoked, ["idle-test-session-token"], "the session row is revoked too");

  // The open dashboard keeps polling with the dead cookie: refused, never blocked.
  const after: number[] = [];
  for (let i = 0; i < 12; i++) after.push((await status()).status);
  assert.deepEqual(after, Array(12).fill(401), "still ended (not 429): CyberTiger didn't block the operator");
  assert.equal((await fetch(`${base}/api/sso-options`, { headers })).status, 200, "the address is not blocked");
});

// Review of #354 (BLOCKING 1): better-auth's own routes under /api/auth must refuse an idle-ended session too, or a
// copied cookie could renew it (get-session) or change the account. Signing in again must still work.
test("an idle operator session is refused on /api/auth routes too; sign-in stays open", async (t) => {
  // Requests the idle check lets through reach better-auth's real handler, so its (temp) database needs the schema.
  await (await getMigrations(auth.options)).runMigrations();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  const base = `http://${host}:${port}`;

  const api = auth.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = { getSession: api.getSession, revokeSession: api.revokeSession };
  const revoked: unknown[] = [];
  api.getSession = async () => ({
    session: { token: "idle-auth-route-token" },
    user: { id: "op-2", email: "op2@example.com", role: "operator" },
  });
  api.revokeSession = async (input: unknown) => {
    revoked.push((input as { body?: { token?: string } }).body?.token);
    return { status: true };
  };
  t.after(async () => {
    Object.assign(api, real);
    t.mock.timers.reset();
    await stopBackend();
  });

  const headers = { cookie: "better-auth.session_token=idle-auth-route-token.signature" };
  const getSession = () => fetch(`${base}/api/auth/get-session`, { headers });

  const fresh = await getSession();
  assert.notEqual(fresh.status, 401, "fresh session: /api/auth/get-session is not refused");
  assert.equal(fresh.headers.get("x-gauss-session"), null);

  t.mock.timers.tick(31 * 60_000);
  const ended = await getSession();
  assert.equal(ended.status, 401, "31 min idle: refused on the better-auth route as well");
  assert.equal(ended.headers.get("x-gauss-session"), "ended");
  assert.deepEqual(revoked, ["idle-auth-route-token"], "the session row is revoked");
  const listed = await fetch(`${base}/api/auth/list-sessions`, { headers });
  assert.equal(listed.status, 401, "other better-auth endpoints refuse the ended cookie too");

  // The browser still holds the dead cookie when its owner signs in again: that must reach better-auth.
  const signIn = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", origin: base },
    body: JSON.stringify({ email: "op2@example.com", password: "not-the-password" }),
  });
  assert.equal(signIn.headers.get("x-gauss-session"), null, "sign-in is not blocked by the idle check");

  // Review of #377 (BLOCKING 1): better-auth serves the cleaned-up path, so a sign-in path that resolves elsewhere
  // must not skip the check. Sent with http.request because fetch cleans the path before sending it.
  const rawGet = (path: string) =>
    new Promise<{ status: number; session: unknown }>((resolve, reject) => {
      const req = http.request({ host, port, path, method: "GET", headers }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, session: res.headers["x-gauss-session"] });
      });
      req.on("error", reject);
      req.end();
    });
  for (const path of [
    "/api/auth/sign-in/../get-session",
    "/api/auth/sign-in/%2e%2e/update-user",
    "/api/auth/sign-in/%2E%2E/get-session",
    "/api/auth/sign-in/..%5cget-session",
  ]) {
    // Since #352 CyberTiger also guards /api/auth, so its path-traversal signature may refuse first (400);
    // otherwise the idle check must (401, ended). Either way it is never served.
    const res = await rawGet(path);
    const refusedByCyberTiger = res.status === 400 && res.session === undefined;
    const refusedAsIdle = res.status === 401 && res.session === "ended";
    assert.ok(refusedByCyberTiger || refusedAsIdle, `${path}: refused, not served as a sign-in path (got ${res.status})`);
  }
});
