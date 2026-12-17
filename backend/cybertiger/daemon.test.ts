import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { Request } from "express";
import { CyberTigerDaemon, MAX_BLOCK_SECONDS, MAX_TRACKED_IPS, parseAdminBlock, parseAdminUnblock } from "./daemon.js";

function mockRequest(input: {
  method?: string;
  url?: string;
  ip?: string;
  forwarded?: string;
  headers?: Record<string, string>;
}): Request {
  return {
    method: input.method ?? "GET",
    originalUrl: input.url ?? "/api/feed/sources/status",
    url: input.url ?? "/api/feed/sources/status",
    headers: { ...(input.forwarded ? { "x-forwarded-for": input.forwarded } : {}), ...(input.headers ?? {}) },
    ip: input.ip ?? "127.0.0.1",
    socket: { remoteAddress: input.ip ?? "127.0.0.1" },
  } as unknown as Request;
}

test("blocks malicious signature and places IP on blocklist", () => {
  const daemon = new CyberTigerDaemon({
    rateLimitMax: 1000,
    autoBlockSeconds: 60,
    maxEvents: 1000,
  });

  const req = mockRequest({
    method: "GET",
    url: "/api/feed/space-weather/5s?query=union%20select%201",
    ip: "10.0.0.5",
  });

  const decision = daemon.inspectRequest(req);
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 400);

  const status = daemon.getStatus();
  assert.equal(status.counters.signatureHits, 1);
  assert.equal(status.counters.activeBlocks, 1);
});

test("rate limits after max requests within configured window", () => {
  const daemon = new CyberTigerDaemon({
    rateLimitWindowMs: 60_000,
    rateLimitMax: 2,
    maxEvents: 1000,
  });

  const req = mockRequest({ ip: "10.0.0.10", method: "GET", url: "/api/feed/sources/status" });
  assert.equal(daemon.inspectRequest(req).allowed, true);
  assert.equal(daemon.inspectRequest(req).allowed, true);

  const third = daemon.inspectRequest(req);
  assert.equal(third.allowed, false);
  assert.equal(third.status, 429);
});

test("auth failure threshold auto-blocks IP", () => {
  const daemon = new CyberTigerDaemon({
    authFailureWindowMs: 60_000,
    authFailureThreshold: 3,
    autoBlockSeconds: 120,
    rateLimitMax: 1000,
    maxEvents: 1000,
  });
  const req = mockRequest({ ip: "10.0.0.21", method: "GET", url: "/api/feed/sources/status" });
  const inspected = daemon.inspectRequest(req);
  assert.equal(inspected.allowed, true);

  for (let i = 0; i < 3; i += 1) {
    daemon.recordResponse({
      requestId: `req-${i}`,
      ip: "10.0.0.21",
      method: "GET",
      path: "/api/feed/sources/status",
      status: 401,
    });
  }

  const later = daemon.inspectRequest(req);
  assert.equal(later.allowed, false);
  assert.equal(later.status, 429);
});

test("[REQ-SEC-018] refusals of a real API key are logged, not counted; the same statuses without the flag still block", () => {
  const daemon = new CyberTigerDaemon({ authFailureWindowMs: 60_000, authFailureThreshold: 3, autoBlockSeconds: 120, rateLimitMax: 1000, maxEvents: 1000 });
  const req = mockRequest({ ip: "10.0.0.22", method: "POST", url: "/api/v1/data/trust/records" });
  const base = { ip: "10.0.0.22", method: "POST", path: "/api/v1/data/trust/records" };
  for (let i = 0; i < 10; i += 1) daemon.recordResponse({ ...base, requestId: `k-${i}`, status: i % 2 ? 401 : 403, keyHolderDenied: true });
  assert.equal(daemon.inspectRequest(req).allowed, true, "ten key-holder refusals do not block");
  assert.equal(daemon.getEvents(1000).filter((e) => e.type === "auth.key_denied").length, 10, "each one is still logged");

  for (let i = 0; i < 3; i += 1) daemon.recordResponse({ ...base, requestId: `p-${i}`, status: 401 });
  assert.equal(daemon.inspectRequest(req).allowed, false, "unflagged 401s still block");
});

test("X-Forwarded-For is trusted only from the local proxy, and only its last non-loopback hop", () => {
  const daemon = new CyberTigerDaemon({ rateLimitMax: 1000 });
  // Remote client trying to pick its own address: ignored.
  assert.equal(daemon.extractClientIp(mockRequest({ ip: "203.0.113.9", forwarded: "1.2.3.4" })), "203.0.113.9");
  // Via the local proxy: the entry the proxy appended, not the client-supplied first one.
  assert.equal(daemon.extractClientIp(mockRequest({ ip: "127.0.0.1", forwarded: "6.6.6.6, 100.64.1.5" })), "100.64.1.5");
  assert.equal(daemon.extractClientIp(mockRequest({ ip: "::ffff:127.0.0.1", forwarded: "100.64.1.7" })), "100.64.1.7");
  // tailscale serve -> vite preview (xfwd appends its loopback peer) -> backend.
  assert.equal(daemon.extractClientIp(mockRequest({ ip: "127.0.0.1", forwarded: "100.64.1.5, 127.0.0.1" })), "100.64.1.5");
  assert.equal(
    daemon.extractClientIp(mockRequest({ ip: "127.0.0.1", forwarded: "6.6.6.6, 127.0.0.1, 100.64.1.5, ::ffff:127.0.0.1" })),
    "100.64.1.5",
  );
  // A browser on this Mac through vite: only loopback hops.
  assert.equal(daemon.extractClientIp(mockRequest({ ip: "127.0.0.1", forwarded: "127.0.0.1" })), "127.0.0.1");
});

test("a browser on this machine through vite (:8080) is a direct local caller; proxied remote clients are not", () => {
  const daemon = new CyberTigerDaemon({ rateLimitMax: 1000 });
  // No XFF, or an all-loopback chain (vite xfwd appends its loopback peer): direct local.
  assert.equal(daemon.isDirectLocal(mockRequest({ ip: "127.0.0.1" })), true);
  assert.equal(daemon.isDirectLocal(mockRequest({ ip: "127.0.0.1", forwarded: "127.0.0.1" })), true);
  assert.equal(daemon.isDirectLocal(mockRequest({ ip: "::ffff:127.0.0.1", forwarded: "::1, 127.0.0.1" })), true);
  // ...unless tailscale vouches for a tailnet user.
  assert.equal(
    daemon.isDirectLocal(mockRequest({ ip: "127.0.0.1", forwarded: "127.0.0.1", headers: { "tailscale-user-login": "x@lightbound.uk" } })),
    false,
  );
  // [remote, 127.0.0.1] via a local proxy: keyed by the remote address, not local.
  const proxied = mockRequest({ ip: "127.0.0.1", forwarded: "203.0.113.9, 127.0.0.1" });
  assert.equal(daemon.extractClientIp(proxied), "203.0.113.9");
  assert.equal(daemon.isDirectLocal(proxied), false);
  // A remote peer's XFF is ignored, even an all-loopback one.
  const remote = mockRequest({ ip: "203.0.113.9", forwarded: "1.2.3.4" });
  assert.equal(daemon.extractClientIp(remote), "203.0.113.9");
  assert.equal(daemon.isDirectLocal(remote), false);
  const fakeLocal = mockRequest({ ip: "203.0.113.9", forwarded: "127.0.0.1, 127.0.0.1" });
  assert.equal(daemon.extractClientIp(fakeLocal), "203.0.113.9");
  assert.equal(daemon.isDirectLocal(fakeLocal), false);
  // Trailing fake 127.0.0.1 entries from a remote client, appended to by the local proxy: still the remote address.
  const spoofed = mockRequest({ ip: "127.0.0.1", forwarded: "127.0.0.1, 127.0.0.1, 100.64.1.5" });
  assert.equal(daemon.extractClientIp(spoofed), "100.64.1.5");
  assert.equal(daemon.isDirectLocal(spoofed), false);
});

test("a local browser through vite is never auto-blocked", () => {
  const daemon = new CyberTigerDaemon({ authFailureWindowMs: 60_000, authFailureThreshold: 3, autoBlockSeconds: 120, rateLimitMax: 1000 });
  const viaVite = mockRequest({ ip: "127.0.0.1", forwarded: "127.0.0.1" });
  for (let i = 0; i < 10; i += 1) {
    const d = daemon.inspectRequest(viaVite);
    assert.equal(d.allowed, true, `local request ${i} allowed`);
    assert.equal(d.local, true);
    daemon.recordResponse({ requestId: d.requestId, ip: d.ip, local: d.local, method: "GET", path: "/api/x", status: 401 });
  }
  assert.equal(daemon.inspectRequest(viaVite).allowed, true);
});

test("direct local requests are never auto-blocked; proxied tailnet clients still are", () => {
  const daemon = new CyberTigerDaemon({ authFailureWindowMs: 60_000, authFailureThreshold: 3, autoBlockSeconds: 120, rateLimitMax: 1000 });
  const local = mockRequest({ ip: "127.0.0.1" });
  for (let i = 0; i < 10; i += 1) {
    const d = daemon.inspectRequest(local);
    assert.equal(d.allowed, true, `local request ${i} allowed`);
    assert.equal(d.local, true);
    daemon.recordResponse({ requestId: d.requestId, ip: d.ip, local: d.local, method: "GET", path: "/api/feed/aurora/map", status: 401 });
  }
  assert.equal(daemon.inspectRequest(local).allowed, true, "a stale local tab must not take Gauss down");

  const viaProxy = mockRequest({ ip: "127.0.0.1", forwarded: "100.64.1.5", headers: { "tailscale-user-login": "x@lightbound.uk" } });
  for (let i = 0; i < 3; i += 1) {
    const d = daemon.inspectRequest(viaProxy);
    assert.equal(d.local, false);
    daemon.recordResponse({ requestId: d.requestId, ip: d.ip, local: d.local, method: "GET", path: "/api/x", status: 401 });
  }
  assert.equal(daemon.inspectRequest(viaProxy).allowed, false, "tailnet client blocked under its own address");
  assert.equal(daemon.inspectRequest(local).allowed, true, "and that block does not affect this machine");
});

function authFailure(daemon: CyberTigerDaemon, ip: string) {
  daemon.recordResponse({ requestId: "r", ip, method: "GET", path: "/api/admin", status: 401 });
}

test("expired rate and auth-failure windows are forgotten; live ones keep counting (GAU-209)", () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-27T12:00:00Z") });
  try {
    const daemon = new CyberTigerDaemon({
      rateLimitWindowMs: 60_000,
      rateLimitMax: 2,
      authFailureWindowMs: 300_000,
      authFailureThreshold: 3,
      autoBlockSeconds: 60,
      maxEvents: 1000,
    });
    for (let i = 0; i < 200; i += 1) {
      daemon.inspectRequest(mockRequest({ ip: `10.1.${Math.floor(i / 250)}.${i % 250}` }));
      authFailure(daemon, `10.1.${Math.floor(i / 250)}.${i % 250}`);
    }
    assert.deepEqual(daemon.trackedWindowCounts(), { rate: 200, authFailures: 200 });

    // A live address mid-window: two requests and two auth failures.
    const live = mockRequest({ ip: "10.9.9.9" });
    mock.timers.tick(290_000);
    assert.equal(daemon.inspectRequest(live).allowed, true);
    authFailure(daemon, "10.9.9.9");
    authFailure(daemon, "10.9.9.9");

    // Past the rate window the sweep drops the 200 stale buckets; their
    // auth-failure windows (5 min) are still live and kept.
    assert.deepEqual(daemon.trackedWindowCounts(), { rate: 1, authFailures: 201 });
    assert.equal(daemon.inspectRequest(live).allowed, true);
    assert.equal(daemon.inspectRequest(live).allowed, false, "rate limit unchanged across a sweep");

    mock.timers.tick(20_000);
    daemon.inspectRequest(mockRequest({ ip: "10.8.8.8" }));
    assert.equal(daemon.trackedWindowCounts().authFailures, 1, "only the live auth window survives");
    authFailure(daemon, "10.9.9.9");
    assert.equal(daemon.getStatus().counters.activeBlocks, 1, "third failure in the window still auto-blocks");
  } finally {
    mock.timers.reset();
  }
});

test("rate windows are capped at MAX_TRACKED_IPS, dropping the oldest first (GAU-209)", () => {
  const daemon = new CyberTigerDaemon({ rateLimitWindowMs: 60_000, rateLimitMax: 1000, maxEvents: 10 });
  const ipFor = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
  for (let i = 0; i <= MAX_TRACKED_IPS; i += 1) {
    daemon.inspectRequest(mockRequest({ ip: ipFor(i) }));
  }
  assert.equal(daemon.trackedWindowCounts().rate, MAX_TRACKED_IPS);
  // The newest address kept its window; the oldest one starts a new window.
  const newest = mockRequest({ ip: ipFor(MAX_TRACKED_IPS) });
  for (let i = 0; i < 999; i += 1) daemon.inspectRequest(newest);
  assert.equal(daemon.inspectRequest(newest).allowed, false, "newest window kept its count");
});

test("a remote client rotating X-Forwarded-For is still counted, and blocked, under its own address", () => {
  const daemon = new CyberTigerDaemon({ authFailureWindowMs: 60_000, authFailureThreshold: 3, autoBlockSeconds: 120, rateLimitMax: 1000 });
  for (let i = 0; i < 3; i += 1) {
    const d = daemon.inspectRequest(mockRequest({ ip: "203.0.113.9", forwarded: `10.0.0.${i}` }));
    assert.equal(d.ip, "203.0.113.9", "the spoofed header is ignored from a non-loopback peer");
    assert.equal(d.local, false);
    daemon.recordResponse({ requestId: d.requestId, ip: d.ip, local: d.local, method: "GET", path: "/api/rag/status", status: 401 });
  }
  assert.equal(daemon.inspectRequest(mockRequest({ ip: "203.0.113.9", forwarded: "10.9.9.9" })).allowed, false);
  // Nobody else was blocked on its say-so.
  assert.equal(daemon.getStatus().activeBlocks.map((b) => b.ip).join(","), "203.0.113.9");
  assert.equal(daemon.inspectRequest(mockRequest({ ip: "203.0.113.10" })).allowed, true);
});

test("encoded path-traversal and script probes are refused (400) whichever way they are encoded", () => {
  const daemon = new CyberTigerDaemon({ rateLimitMax: 1000 });
  for (const url of [
    "/api/../etc/passwd",
    "/api/%2e%2e/%2e%2e/etc/passwd",
    "/api/..%2f..%2fetc/passwd",
    "/api/%2E%2E%2Fsecrets",
    "/api/%252e%252e%252fsecrets", // double-encoded: decoded once it is %2e%2e%2f
    "/api/feed?q=%3Cscript%3E",
  ]) {
    const d = daemon.inspectRequest(mockRequest({ ip: "198.51.100.1", url }));
    assert.equal(d.allowed, false, url);
    assert.equal(d.status, 400, url);
    daemon.unblockIp("198.51.100.1");
  }
  // A malformed escape must not throw or let the request through unchecked.
  const bad = daemon.inspectRequest(mockRequest({ ip: "198.51.100.2", url: "/api/%E0%A4%A/../x" }));
  assert.equal(bad.allowed, false);
});

test("admin block input: a real IP, short reason and bounded duration; bad input is a 400, never a throw (REQ-SEC-022)", () => {
  assert.deepEqual(parseAdminBlock({ ip: " 203.0.113.9 " }), { ok: true, ip: "203.0.113.9", reason: "manual-admin-action" });
  assert.deepEqual(parseAdminBlock({ ip: "2001:DB8::1", reason: "probe", seconds: 60 }), { ok: true, ip: "2001:db8::1", reason: "probe", seconds: 60 });
  for (const body of [undefined, null, [], "1.2.3.4", {}, { ip: 1234 }, { ip: "" }, { ip: "not-an-ip" }, { ip: "1.2.3.4; drop" }, { ip: "1".repeat(100) }]) {
    const parsed = parseAdminBlock(body);
    assert.equal(parsed.ok, false, JSON.stringify(body));
  }
  assert.equal(parseAdminBlock({ ip: "1.2.3.4", reason: 42 }).ok, false);
  for (const seconds of [0, -5, "soon", Number.NaN]) assert.equal(parseAdminBlock({ ip: "1.2.3.4", seconds }).ok, false, String(seconds));
  const long = parseAdminBlock({ ip: "1.2.3.4", reason: "x".repeat(10_000), seconds: 1e300 });
  assert.ok(long.ok);
  assert.equal(long.reason.length, 200, "reason is capped");
  assert.equal(long.seconds, MAX_BLOCK_SECONDS, "duration is capped");

  assert.deepEqual(parseAdminUnblock({ ip: " UNKNOWN " }), { ok: true, ip: "unknown" }, "odd entries can still be removed");
  assert.equal(parseAdminUnblock({ ip: 7 }).ok, false);
  assert.equal(parseAdminUnblock({}).ok, false);
});

test("a block longer than any valid date is capped, so status and events keep working (REQ-SEC-022)", () => {
  const daemon = new CyberTigerDaemon({ rateLimitMax: 1000 });
  // Before the cap: the expiry was past the largest valid Date, toISOString threw in blockIp
  // (after the entry was stored) and then in every getStatus call.
  assert.doesNotThrow(() => daemon.blockIp("203.0.113.50", "manual", 1e13));
  const status = daemon.getStatus();
  const block = status.activeBlocks.find((b) => b.ip === "203.0.113.50");
  assert.ok(block);
  const days = (Date.parse(block.until) - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days <= 30.0001, `capped at 30 days, got ${days}`);
  assert.equal(daemon.inspectRequest(mockRequest({ ip: "203.0.113.50" })).allowed, false);
});
