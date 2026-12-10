import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { auth } from "./better-auth.js";
import { isAllowedOrigin, startBackend, stopBackend } from "./server.ts";

function withNodeEnv(value: string | undefined, fn: () => void) {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

// The dev bypass is honoured only in an explicit development or test run (backend/auth.ts authRequired), so these
// tests say which they are, and put both settings back afterwards.
const NODE_ENV_BEFORE = process.env.NODE_ENV;
function devBypass(): void {
  process.env.AUTH_REQUIRED = "false";
  process.env.NODE_ENV = "test";
}
function endDevBypass(): void {
  delete process.env.AUTH_REQUIRED;
  if (NODE_ENV_BEFORE === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = NODE_ENV_BEFORE;
}

test("production only allows explicitly configured origins", () => {
  withNodeEnv("production", () => {
    assert.equal(isAllowedOrigin("http://127.0.0.1:5173"), true); // in default ALLOWED_ORIGINS
    assert.equal(isAllowedOrigin("http://127.0.0.1:9999"), false);
    assert.equal(isAllowedOrigin("http://localhost:9999"), false);
    assert.equal(isAllowedOrigin("http://127.0.0.1.evil.com"), false);
    assert.equal(isAllowedOrigin("https://evil.com/?x=127.0.0.1"), false);
  });
});

test("VC-007: development allows only the listed dev origins, not any loopback port", () => {
  withNodeEnv("development", () => {
    for (const origin of ["http://localhost:8080", "http://127.0.0.1:8080", "http://localhost:5173", "http://127.0.0.1:3001"]) {
      assert.equal(isAllowedOrigin(origin), true, origin);
    }
    assert.equal(isAllowedOrigin("http://localhost:3000"), false);
    assert.equal(isAllowedOrigin("http://127.0.0.1:4000"), false);
    assert.equal(isAllowedOrigin("http://[::1]:5173"), false);
    assert.equal(isAllowedOrigin("https://localhost:8080"), false, "scheme must match too");
    assert.equal(isAllowedOrigin("http://localhost.evil.com"), false);
    assert.equal(isAllowedOrigin("http://evil-localhost.com"), false);
    assert.equal(isAllowedOrigin("http://127.0.0.1.evil.com"), false);
    assert.equal(isAllowedOrigin("http://evil.com#localhost"), false);
    assert.equal(isAllowedOrigin("not a url"), false);
  });
});

/** Open a feed socket and report its first message and whether it was still open after `holdMs`. */
function feedSocket(url: string, origin?: string, holdMs = 300) {
  return new Promise<{ first: string | null; status: number | null; closeCode: number | null; openAfter: boolean }>((resolve) => {
    const result = { first: null as string | null, status: null as number | null, closeCode: null as number | null, openAfter: false };
    const ws = new WebSocket(url, origin ? { origin } : {});
    ws.on("message", (data) => (result.first ??= String(data)));
    ws.on("unexpected-response", (_req, res) => {
      result.status = res.statusCode ?? null;
      res.resume();
      ws.terminate();
    });
    ws.on("error", () => {});
    ws.on("close", (code) => (result.closeCode = code));
    setTimeout(() => {
      result.openAfter = ws.readyState === WebSocket.OPEN;
      ws.terminate();
      resolve(result);
    }, holdMs);
  });
}

test("feed WebSockets: both paths connect at once and stay open; bad origin and unknown path refused (GAU-201)", async (t) => {
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  const base = `ws://${host}:${port}`;
  t.after(async () => {
    endDevBypass();
    await stopBackend();
  });

  devBypass(); // dev bypass, so the guard admits the socket
  const streams = ["space-weather", "mms-reconnection"];
  const opened = await Promise.all(streams.map((s) => feedSocket(`${base}/ws/feed/${s}`)));
  opened.forEach((r, i) => {
    assert.equal(r.status, null, streams[i]);
    assert.equal(JSON.parse(r.first ?? "{}").payload?.stream, streams[i], `${streams[i]}: its own handler answered`);
    assert.equal(r.openAfter, true, `${streams[i]}: still open`);
  });

  const blocked = await Promise.all(streams.map((s) => feedSocket(`${base}/ws/feed/${s}`, "https://evil.example")));
  // The guard now refuses in the upgrade handler (403, no handshake), so there is no socket to close with 1008.
  blocked.forEach((r, i) => {
    assert.equal(r.status, 403, `${streams[i]}: origin guard`);
    assert.equal(r.first, null, `${streams[i]}: no data to a refused origin`);
  });

  assert.equal((await feedSocket(`${base}/ws/feed/unknown`)).status, 400);
});

test("VC-007: a credentialed CORS preflight from an unlisted localhost port gets no CORS headers", async (t) => {
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  t.after(() => stopBackend());
  const preflight = (origin: string) =>
    fetch(`http://${host}:${port}/api/sso-options`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET" },
    });
  const listed = await preflight("http://localhost:8080");
  assert.equal(listed.headers.get("access-control-allow-origin"), "http://localhost:8080");
  assert.equal(listed.headers.get("access-control-allow-credentials"), "true");
  const other = await preflight("http://localhost:4444");
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  assert.equal(other.headers.get("access-control-allow-credentials"), null);
});

test("VC-011: a WebSocket upgrade from an address CyberTiger blocked is dropped with no response", async (t) => {
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  t.after(async () => {
    endDevBypass();
    await stopBackend();
  });
  devBypass(); // the session check would admit the socket, so only CyberTiger can refuse it
  // A proxied remote client (loopback peer + non-loopback X-Forwarded-For): not direct-local, so blockable.
  const attacker = "203.0.113.77";
  const signature = await fetch(`http://${host}:${port}/api/feed/..%2f..%2fetc%2fpasswd`, { headers: { "x-forwarded-for": attacker } });
  assert.equal(signature.status, 400, "a signature hit blocks the address");
  await signature.body?.cancel();

  const probe = (xff: string) =>
    new Promise<{ status: number | null; opened: boolean; errored: boolean }>((resolve) => {
      const ws = new WebSocket(`ws://${host}:${port}/ws/feed/space-weather`, { headers: { "x-forwarded-for": xff } });
      const out = { status: null as number | null, opened: false, errored: false };
      ws.on("open", () => {
        out.opened = true;
        ws.terminate();
        resolve(out);
      });
      ws.on("unexpected-response", (_req, res) => {
        out.status = res.statusCode ?? null;
        res.resume();
        ws.terminate();
        resolve(out);
      });
      ws.on("error", () => {
        out.errored = true;
        resolve(out);
      });
    });

  assert.deepEqual(await probe(attacker), { status: null, opened: false, errored: true }, "blocked: socket destroyed, no HTTP status or body");
  assert.deepEqual(await probe("198.51.100.5"), { status: null, opened: true, errored: false }, "another address still connects");
});

test("feed WebSockets: an oversize frame closes that socket with 1009 and the backend keeps serving (REQ-SEC-020)", async (t) => {
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  const base = `ws://${host}:${port}`;
  t.after(async () => {
    endDevBypass();
    await stopBackend();
  });
  devBypass(); // dev bypass, so the guard admits the socket
  const code = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`${base}/ws/feed/space-weather`);
    ws.on("open", () => ws.send(Buffer.alloc(2 * 1024 * 1024)));
    ws.on("close", (c) => resolve(c));
    ws.on("error", () => {});
  });
  assert.equal(code, 1009);
  assert.equal((await feedSocket(`${base}/ws/feed/space-weather`)).openAfter, true, "backend still accepts sockets");
});

test("RAG endpoints require a session and never log query text", async (t) => {
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  const base = `http://${host}:${port}/api/rag`;
  t.after(async () => {
    endDevBypass();
    await stopBackend();
  });

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  process.env.AUTH_REQUIRED = "true";
  assert.equal((await fetch(`${base}/status`)).status, 401);
  assert.equal((await post("/index", { dir: "/" })).status, 401);
  assert.equal((await post("/query", { query: "x" })).status, 401);

  // Authenticated (dev bypass): the query runs, but its text must not reach the logs.
  devBypass();
  const secret = "SECRET-OPERATOR-QUERY-7f3a";
  const logged: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const level of Object.keys(originals) as (keyof typeof originals)[]) {
    console[level] = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
  }
  let status: number;
  try {
    status = (await post("/query", { query: secret })).status;
  } finally {
    Object.assign(console, originals);
  }
  assert.notEqual(status, 401);
  assert.ok(!logged.some((line) => line.includes(secret)), `query text leaked into logs:\n${logged.join("\n")}`);
});

test("RAG endpoints are operator-only: a signed-in user gets 403, an operator does not (REQ-SEC-016)", async (t) => {
  const { server, host } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  const base = `http://${host}:${port}/api/rag`;

  // Stand in for the session lookup the guard performs, so the real guard and API policy run.
  const api = auth.api as unknown as { getSession: (...args: unknown[]) => Promise<unknown> };
  const realGetSession = api.getSession;
  let role = "user";
  api.getSession = async () => ({
    session: { token: "test-session" },
    user: { id: "test-user", email: "member@example.com", role },
  });
  t.after(async () => {
    api.getSession = realGetSession;
    endDevBypass();
    await stopBackend();
  });
  process.env.AUTH_REQUIRED = "true";

  const status = (path: string) => fetch(`${base}${path}`).then((r) => r.status);
  const query = () =>
    fetch(`${base}/query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "x" }) }).then(
      (r) => r.status,
    );

  role = "user";
  assert.equal(await status("/status"), 403);
  assert.equal(await query(), 403);

  role = "operator";
  assert.notEqual(await status("/status"), 403);
  assert.notEqual(await status("/status"), 401);
  assert.notEqual(await query(), 403);
  assert.notEqual(await query(), 401);
});
