import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { preview } from "vite";

// The live :8080 install is `vite preview` proxying /api to the backend. Without
// X-Forwarded-For the backend sees a loopback peer with no proxy headers and
// CyberTiger treats every browser as a direct local caller (never blocked, no
// account pause, TM-01). This runs the real config against a stub backend.
test("vite preview forwards /api with X-Forwarded-For", async () => {
  const seen: IncomingHttpHeaders[] = [];
  const backend = createServer((req, res) => {
    seen.push(req.headers);
    res.end("ok");
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as AddressInfo).port;

  const previousTarget = process.env.GAUSS_API_TARGET;
  process.env.GAUSS_API_TARGET = `http://127.0.0.1:${backendPort}`;
  const outDir = mkdtempSync(path.join(tmpdir(), "gauss-vite-proxy-"));
  writeFileSync(path.join(outDir, "index.html"), "<!doctype html><title>t</title>");

  const server = await preview({
    configFile: path.resolve(import.meta.dirname, "../../frontend/vite.config.ts"),
    logLevel: "silent",
    build: { outDir },
    preview: { port: 0, strictPort: false, open: false },
  });
  try {
    const port = (server.httpServer.address() as AddressInfo).port;

    // A browser on this Mac.
    const direct = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(direct.status, 200);
    assert.match(String(seen[0]?.["x-forwarded-for"] ?? ""), /127\.0\.0\.1/);

    // Via tailscale serve, which already sent the tailnet address: kept first.
    const tailnet = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { "x-forwarded-for": "100.64.1.5" },
    });
    assert.equal(tailnet.status, 200);
    assert.match(String(seen[1]?.["x-forwarded-for"] ?? ""), /^100\.64\.1\.5,\s*(::ffff:)?127\.0\.0\.1$/);
  } finally {
    await server.close();
    backend.close();
    if (previousTarget === undefined) delete process.env.GAUSS_API_TARGET;
    else process.env.GAUSS_API_TARGET = previousTarget;
    rmSync(outDir, { recursive: true, force: true });
  }
});
