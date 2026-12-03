import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { startBackend, stopBackend } from "./server.ts";

// Review of #211, item 6: Express matches `app.use(...)` mounts on the raw path, while better-auth routes on the
// cleaned-up one. A raw `/api/auth/sign-in/../passkey/verify-authentication` (curl --path-as-is) used to skip the
// passkey limiter and still be served as verify-authentication. fetch() would clean the path before sending, so these
// requests go out through http.request exactly as written.

function rawPost(port: number, path: string, ip: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: { "content-type": "application/json", origin: "http://localhost:8080", "x-forwarded-for": ip },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
}

test("passkey limiter: a raw path written to dodge it is refused, and the cleaned path is limited", async (t) => {
  const { server } = await startBackend({ port: 0 });
  const { port } = server.address() as { port: number };
  t.after(async () => {
    await stopBackend();
  });

  // Rewritten paths that better-auth would serve as a passkey route never reach it. CyberTiger's request-signature
  // check already refuses some (literal "../"); the passkey guard refuses the rest. Either way a 400, never served.
  // One address per path: CyberTiger blocks an address after a suspicious signature.
  const refusals: string[] = [];
  const rewritten = [
    "/api/auth/sign-in/../passkey/verify-authentication",
    "/api/auth/sign-in/%2e%2e/passkey/verify-authentication",
    "/api/auth/sign-in/.%2e/passkey/verify-authentication",
    "/api/auth/pass%6bey/verify-authentication",
    "/api/auth//passkey/verify-authentication",
  ];
  for (const [i, path] of rewritten.entries()) {
    const refused = await rawPost(port, path, `203.0.113.${60 + i}`);
    assert.equal(refused.status, 400, `${path}: ${refused.body}`);
    assert.match(refused.body, /Bad request path|Suspicious request signature/, path);
    refusals.push(refused.body.includes("Bad request path") ? "passkey guard" : "CyberTiger");
  }
  assert.ok(refusals.includes("passkey guard"), `some reach the passkey guard: ${refusals.join(", ")}`);

  // The canonical path: 10 verify attempts a minute per client address, then 429 from this limiter.
  const ip = "203.0.113.51";
  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) statuses.push((await rawPost(port, "/api/auth/passkey/verify-authentication", ip)).status);
  assert.ok(statuses.every((s) => s !== 429), `first ten reach better-auth: ${statuses.join(",")}`);
  const limited = await rawPost(port, "/api/auth/passkey/verify-authentication", ip);
  assert.equal(limited.status, 429);
  assert.match(limited.body, /Too many passkey attempts/);
  // The same address can't get round it by rewriting the path, and another address has its own window.
  const dodge = await rawPost(port, "/api/auth/pass%6bey/verify-authentication", ip);
  assert.equal(dodge.status, 400);
  assert.match(dodge.body, /Bad request path/);
  assert.notEqual((await rawPost(port, "/api/auth/passkey/verify-authentication", "203.0.113.52")).status, 429);
});
