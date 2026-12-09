import assert from "node:assert/strict";
import test from "node:test";
import { envNumber, envPort } from "./env-number.js";

test("envNumber: unset, empty, NaN and out-of-range values give the fallback (bug sweep 2026-12-09 #2)", () => {
  assert.equal(envNumber(undefined, 45_000), 45_000);
  assert.equal(envNumber("", 45_000, { min: 1_000 }), 45_000);
  assert.equal(envNumber("  ", 45_000, { min: 1_000 }), 45_000);
  assert.equal(envNumber("4500O", 45_000, { min: 1_000 }), 45_000);
  assert.equal(envNumber("Infinity", 45_000), 45_000);
  assert.equal(envNumber("5", 45_000, { min: 1_000 }), 45_000);
  assert.equal(envNumber("60000", 45_000, { min: 1_000 }), 60_000);
  assert.equal(envNumber("2.5", 1, { integer: true }), 1);
});

test("envPort: only 1-65535 integers", () => {
  assert.equal(envPort(undefined, 3001), 3001);
  assert.equal(envPort("", 3001), 3001);
  assert.equal(envPort("0", 3001), 3001);
  assert.equal(envPort("70000", 3001), 3001);
  assert.equal(envPort("3002", 3001), 3002);
});
