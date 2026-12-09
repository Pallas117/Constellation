import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_ALLOWED_ORIGINS, originAllowed, parseAllowedOrigins } from "./allowed-origins.js";

test("VC-007: unset ALLOWED_ORIGINS gives the explicit dev list (8080, vite 5173, backend 3001), no wildcard", () => {
  const origins = parseAllowedOrigins(undefined);
  assert.deepEqual(origins, [...DEFAULT_ALLOWED_ORIGINS]);
  for (const port of ["8080", "5173", "3001"]) {
    assert.ok(origins.includes(`http://localhost:${port}`), port);
    assert.ok(origins.includes(`http://127.0.0.1:${port}`), port);
  }
  assert.equal(origins.some((o) => o.includes("*")), false);
});

test("VC-007: a configured ALLOWED_ORIGINS is used alone, trimmed", () => {
  assert.deepEqual(parseAllowedOrigins(" https://gauss.example , http://127.0.0.1:8080,,"), ["https://gauss.example", "http://127.0.0.1:8080"]);
  assert.deepEqual(parseAllowedOrigins(""), []);
});

test("VC-007: entries are normalised to the browser's origin form; wildcard, null and non-http entries are dropped", () => {
  const warnings: string[] = [];
  const origins = parseAllowedOrigins(
    "https://Gauss.Example/, http://127.0.0.1:8080/app, *, https://*.example.com, null, javascript:alert(1), ftp://x.example, https://u:p@x.example, not a url, https://gauss.example",
    (m) => warnings.push(m),
  );
  assert.deepEqual(origins, ["https://gauss.example", "http://127.0.0.1:8080"]);
  assert.equal(warnings.length, 7);
  assert.ok(warnings.every((w) => w.startsWith("ALLOWED_ORIGINS: ignored")));
  // A default port is dropped the way browsers send it.
  assert.deepEqual(parseAllowedOrigins("https://gauss.example:443", () => undefined), ["https://gauss.example"]);
});

test("VC-007: only exact matches are allowed; no Origin header is allowed", () => {
  const set = new Set(["http://localhost:8080"]);
  assert.equal(originAllowed(undefined, set), true);
  assert.equal(originAllowed(null, set), true);
  assert.equal(originAllowed("http://localhost:8080", set), true);
  for (const origin of ["http://localhost:8081", "http://127.0.0.1:8080", "http://localhost:8080.evil.com", "null"]) {
    assert.equal(originAllowed(origin, set), false, origin);
  }
});
