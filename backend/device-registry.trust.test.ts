import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import express from "express";
import type { AuthenticatedRequest } from "./auth.js";
import router, { MAX_DEVICE_BODY_BYTES, parseDeviceTelemetry } from "./device-registry.js";
import { computeProof, deriveDeviceSecret } from "./services/device-auth.js";
import type { DeviceRecord } from "./types.js";

// VC-008 (no self-attested trust) and VC-009 (bounded device fields), 3 Dec 2026 code catalogue.

type DeviceBody = { ok: boolean; device: DeviceRecord };

const OWNER = "trust-owner";
const app = express();
app.use(express.json({ limit: "2mb" })); // as backend/server.ts
// Test-only: the role comes from a header so one app can act as the owner (staff) or an admin.
app.use((req, _res, next) => {
  const admin = req.headers["x-test-admin"] === "1";
  (req as AuthenticatedRequest).auth = {
    userId: admin ? "trust-admin" : OWNER,
    email: admin ? "admin@example.com" : "owner@example.com",
    role: admin ? "admin" : "staff",
    rawRoles: [admin ? "admin" : "staff"],
    token: "test-token",
  };
  next();
});
app.use("/api/device", router);

const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/device`;
const savedSecret = process.env.DEVICE_AUTH_SECRET;
before(() => {
  process.env.DEVICE_AUTH_SECRET = crypto.randomBytes(32).toString("hex");
});
after(() => {
  server.close();
  if (savedSecret === undefined) delete process.env.DEVICE_AUTH_SECRET;
  else process.env.DEVICE_AUTH_SECRET = savedSecret;
});

const post = (body: unknown, admin = false) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...(admin ? { "x-test-admin": "1" } : {}) },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

async function registered(fingerprintHash: string): Promise<DeviceRecord> {
  const res = await fetch(`${base}/register`, post({ fingerprintHash }));
  assert.equal(res.status, 201);
  return ((await res.json()) as DeviceBody).device;
}

async function statusOf(id: string): Promise<DeviceRecord["status"]> {
  return ((await (await fetch(`${base}/${id}`)).json()) as DeviceBody).device.status;
}

let nonce = 0;
async function prove(device: DeviceRecord): Promise<Response> {
  const current = ((await (await fetch(`${base}/${device.id}`)).json()) as DeviceBody).device;
  const proof = computeProof(deriveDeviceSecret(current.userId, current.id, current.fingerprintHash), `trust-n${(nonce += 1)}`);
  return fetch(`${base}/${device.id}/proof`, post(proof));
}

const okTelemetry = { temperatureC: 40, batteryPercent: 80, powerWatts: 12, computeLoadPercent: 30, networkLatencyMs: 45 };

test("VC-008: low-battery telemetry then re-register does not make a device trusted", async () => {
  const device = await registered("fp-reauth");
  assert.equal((await prove(device)).status, 200);
  assert.equal(await statusOf(device.id), "trusted");

  assert.equal((await fetch(`${base}/${device.id}/telemetry`, post({ ...okTelemetry, batteryPercent: 5 }))).status, 200);
  assert.equal(await statusOf(device.id), "needs_reauth");
  await registered("fp-reauth");
  assert.equal(await statusOf(device.id), "needs_reauth", "re-registering the same fingerprint is not a proof");

  assert.equal((await prove(device)).status, 200, "a verified proof restores trust");
  assert.equal(await statusOf(device.id), "trusted");
});

test("VC-008: an owner cannot leave revoked (by /status, telemetry or proof); an admin can", async () => {
  const device = await registered("fp-revoked");
  assert.equal((await fetch(`${base}/${device.id}/status`, post({ status: "revoked" }))).status, 200);

  for (const status of ["unverified", "untrusted"]) {
    const res = await fetch(`${base}/${device.id}/status`, post({ status }));
    assert.equal(res.status, 403, `owner revoked -> ${status}`);
  }
  await fetch(`${base}/${device.id}/telemetry`, post({ ...okTelemetry, batteryPercent: 1 }));
  assert.equal(await statusOf(device.id), "revoked", "telemetry does not lift a revocation");
  assert.equal((await prove(device)).status, 403, "a proof does not lift a revocation");
  assert.equal(await statusOf(device.id), "revoked");

  const lift = await fetch(`${base}/${device.id}/status`, post({ status: "unverified" }, true));
  assert.equal(lift.status, 200, "admin reinstates");
  assert.equal(await statusOf(device.id), "unverified");
});

test("VC-008: trusted is set only by a proof or an admin, and a new fingerprint resets it", async () => {
  const device = await registered("fp-admin-trust");
  assert.equal((await fetch(`${base}/${device.id}/status`, post({ status: "trusted" }))).status, 400, "owner");
  assert.equal(await statusOf(device.id), "unverified");
  assert.equal((await fetch(`${base}/${device.id}/status`, post({ status: "trusted" }, true))).status, 200, "admin");
  assert.equal(await statusOf(device.id), "trusted");

  const swap = await fetch(`${base}/${device.id}/status`, post({ fingerprintHash: "fp-admin-trust-2" }));
  assert.equal(swap.status, 200);
  assert.equal(await statusOf(device.id), "unverified", "the proof was for the old fingerprint");
});

test("VC-009: register and status reject oversized strings with 400", async () => {
  for (const body of [
    { fingerprintHash: "f".repeat(257) },
    { fingerprintHash: "fp-long-name", name: "n".repeat(121) },
    { fingerprintHash: "fp-bad-name", name: { first: "x" } },
  ]) {
    const res = await fetch(`${base}/register`, post(body));
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await fetch(`${base}/register`, post({ fingerprintHash: "f".repeat(256), name: "n".repeat(120) }))).status, 201);

  const device = await registered("fp-status-len");
  assert.equal((await fetch(`${base}/${device.id}/status`, post({ fingerprintHash: "f".repeat(257) }))).status, 400);
});

test("VC-009: a device route refuses a body over the cap with 413 and stores nothing", async () => {
  const before = await fetch(base).then((r) => r.json() as Promise<{ devices: DeviceRecord[] }>);
  const big = { fingerprintHash: "fp-huge", padding: "x".repeat(MAX_DEVICE_BODY_BYTES) };
  const res = await fetch(`${base}/register`, post(big));
  assert.equal(res.status, 413);
  const afterList = await fetch(base).then((r) => r.json() as Promise<{ devices: DeviceRecord[] }>);
  assert.equal(afterList.devices.length, before.devices.length);
  assert.equal(afterList.devices.some((d) => d.fingerprintHash === "fp-huge"), false);
});

test("VC-009: proof fields are length-checked; a malformed proof leaves the status alone", async () => {
  const device = await registered("fp-proof-len");
  for (const body of [
    { sig: "a".repeat(129), timestamp: String(Date.now()) },
    { sig: "a".repeat(64), timestamp: "1".repeat(33) },
    { sig: "a".repeat(64), timestamp: String(Date.now()), nonce: "n".repeat(129) },
    { sig: "a".repeat(64), timestamp: String(Date.now()), nonce: { a: 1 } },
    { sig: { a: 1 }, timestamp: String(Date.now()) },
  ]) {
    const res = await fetch(`${base}/${device.id}/proof`, post(body));
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal(await statusOf(device.id), "unverified");
});

test("VC-009: telemetry is range-checked (parseDeviceTelemetry)", async () => {
  assert.ok(parseDeviceTelemetry(okTelemetry));
  assert.equal(parseDeviceTelemetry({ ...okTelemetry, signalStrength: -70 })?.signalStrength, -70);
  for (const bad of [
    { ...okTelemetry, batteryPercent: 101 },
    { ...okTelemetry, batteryPercent: -1 },
    { ...okTelemetry, computeLoadPercent: 1e9 },
    { ...okTelemetry, temperatureC: 1e6 },
    { ...okTelemetry, powerWatts: -5 },
    { ...okTelemetry, networkLatencyMs: "50" },
    { ...okTelemetry, signalStrength: 1e9 },
    { ...okTelemetry, temperatureC: undefined },
    [okTelemetry],
    null,
  ]) {
    assert.equal(parseDeviceTelemetry(bad), null, JSON.stringify(bad));
  }
  const device = await registered("fp-telemetry-range");
  assert.equal((await fetch(`${base}/${device.id}/telemetry`, post({ ...okTelemetry, batteryPercent: 1000 }))).status, 400);
  assert.equal((await fetch(`${base}/${device.id}/telemetry`, post(okTelemetry))).status, 200);
});
