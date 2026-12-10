import assert from "node:assert/strict";
import test from "node:test";
import {
  listDevices,
  MAX_DEVICES_PER_USER,
  MAX_SIGNAL_KEYS,
  MAX_SIGNAL_VALUE_LENGTH,
  MAX_DEVICE_NAME_CHARS,
  registerDevice,
  statusChangeAllowed,
  updateDeviceStatus,
  updateDeviceTelemetry,
  type DeviceStatus,
  type StatusActor,
} from "./device-registry.js";
import type { DeviceTelemetry } from "../types.js";

const owned = (userId: string) => listDevices().filter((device) => device.userId === userId);

test("logging in again from the same browser reuses its device record (GAU-209)", () => {
  const first = registerDevice("u-relogin", "fp-a", { ua: "Safari" }, "Laptop");
  for (let i = 0; i < 25; i += 1) registerDevice("u-relogin", "fp-a", { ua: "Safari" });
  const again = registerDevice("u-relogin", "fp-a", { ua: "Safari 2" }, "Work laptop");
  assert.equal(again.id, first.id);
  assert.equal(owned("u-relogin").length, 1);
  assert.equal(again.name, "Work laptop");
  assert.deepEqual(again.fingerprintSignals, { ua: "Safari 2" });
  assert.equal(again.registeredAt, first.registeredAt);

  // Another user with the same fingerprint gets their own record.
  assert.notEqual(registerDevice("u-other", "fp-a").id, first.id);
});

const telemetry = (over: Partial<DeviceTelemetry> = {}): DeviceTelemetry => ({
  temperatureC: 40,
  batteryPercent: 80,
  powerWatts: 10,
  computeLoadPercent: 20,
  networkLatencyMs: 50,
  lastReportedAt: new Date().toISOString(),
  ...over,
});

test("REQ-SEC-017 / VC-008: signing in again never raises trust (needs_reauth and untrusted stay)", () => {
  const device = registerDevice("u-status", "fp-s");
  updateDeviceStatus(device.id, { status: "trusted" }, "proof");
  updateDeviceTelemetry(device.id, telemetry({ batteryPercent: 5 }));
  assert.equal(device.status, "needs_reauth");
  assert.equal(registerDevice("u-status", "fp-s").status, "needs_reauth", "re-register is not a proof");
  updateDeviceStatus(device.id, { status: "untrusted" }, "proof");
  assert.equal(registerDevice("u-status", "fp-s").status, "untrusted");
});

test("VC-008: health telemetry only moves a trusted device to needs_reauth", () => {
  for (const from of ["unverified", "untrusted", "revoked"] as const) {
    const device = registerDevice("u-health", `fp-health-${from}`);
    updateDeviceStatus(device.id, { status: from }, "admin");
    updateDeviceTelemetry(device.id, telemetry({ temperatureC: 95, batteryPercent: 2 }));
    assert.equal(device.status, from, `${from} keeps its status`);
  }
  const trusted = registerDevice("u-health", "fp-health-trusted");
  updateDeviceStatus(trusted.id, { status: "trusted" }, "proof");
  updateDeviceTelemetry(trusted.id, telemetry({ temperatureC: 95 }));
  assert.equal(trusted.status, "needs_reauth");
});

test("VC-008: a fingerprint change resets trust to unverified", () => {
  const device = registerDevice("u-fp", "fp-old");
  updateDeviceStatus(device.id, { status: "trusted" }, "proof");
  updateDeviceStatus(device.id, { fingerprintHash: "fp-old" }, "owner");
  assert.equal(device.status, "trusted", "the same fingerprint keeps it");
  updateDeviceStatus(device.id, { fingerprintHash: "fp-new" }, "owner");
  assert.equal(device.status, "unverified");
  assert.equal(device.fingerprintHash, "fp-new");
});

test("VC-008: only a proof or an admin raises trust; only an admin lifts a revocation", () => {
  const cases: Array<[DeviceStatus, DeviceStatus, StatusActor, boolean]> = [
    ["unverified", "trusted", "owner", false],
    ["unverified", "trusted", "system", false],
    ["needs_reauth", "trusted", "owner", false],
    ["unverified", "trusted", "proof", true],
    ["needs_reauth", "trusted", "proof", true],
    ["unverified", "trusted", "admin", true],
    ["revoked", "unverified", "owner", false],
    ["revoked", "trusted", "proof", false],
    ["revoked", "untrusted", "proof", false],
    ["revoked", "needs_reauth", "system", false],
    ["revoked", "unverified", "admin", true],
    ["trusted", "revoked", "owner", true],
    ["trusted", "unverified", "owner", true],
    ["unverified", "needs_reauth", "system", false],
    ["trusted", "needs_reauth", "system", true],
  ];
  for (const [from, to, actor, allowed] of cases) {
    assert.equal(statusChangeAllowed(from, to, actor), allowed, `${actor}: ${from} -> ${to}`);
  }
  // The service enforces it too, not only the routes.
  const device = registerDevice("u-revoke", "fp-revoke");
  updateDeviceStatus(device.id, { status: "revoked" }, "owner");
  updateDeviceStatus(device.id, { status: "unverified" }, "owner");
  updateDeviceStatus(device.id, { status: "trusted" }, "proof");
  assert.equal(device.status, "revoked");
});

test("VC-009: device names are capped in the service as well as the route", () => {
  const device = registerDevice("u-name", "fp-name", undefined, "n".repeat(10_000));
  assert.equal(device.name?.length, MAX_DEVICE_NAME_CHARS);
  registerDevice("u-name", "fp-name", undefined, "m".repeat(10_000));
  assert.equal(device.name?.length, MAX_DEVICE_NAME_CHARS);
});

test("devices per user are capped, evicting the least recently seen (GAU-209)", () => {
  const first = registerDevice("u-cap", "fp-0");
  for (let i = 1; i <= MAX_DEVICES_PER_USER + 5; i += 1) registerDevice("u-cap", `fp-${i}`);
  const devices = owned("u-cap");
  assert.equal(devices.length, MAX_DEVICES_PER_USER);
  assert.equal(devices.some((device) => device.id === first.id), false, "oldest evicted");
  assert.equal(devices.some((device) => device.fingerprintHash === `fp-${MAX_DEVICES_PER_USER + 5}`), true);
  assert.equal(owned("u-relogin").length <= 1, true, "other users untouched");
});

test("stored fingerprint signals are bounded (GAU-209)", () => {
  const huge: Record<string, unknown> = { nested: { a: 1 }, nan: Number.NaN, big: "x".repeat(1_000_000) };
  for (let i = 0; i < 10_000; i += 1) huge[`k${i}`] = i;
  const device = registerDevice("u-signals", "fp-big", huge as Record<string, string | number>);
  const signals = device.fingerprintSignals!;
  assert.equal(Object.keys(signals).length, MAX_SIGNAL_KEYS);
  assert.equal((signals.big as string).length, MAX_SIGNAL_VALUE_LENGTH);
  assert.equal("nested" in signals || "nan" in signals, false);

  updateDeviceStatus(device.id, { fingerprintSignals: huge as Record<string, string | number> }, "owner");
  assert.equal(Object.keys(device.fingerprintSignals!).length, MAX_SIGNAL_KEYS);
});

test("rebalance does not refresh lastSeen or status of a healthy device (bug sweep 2026-12-09 #1)", async () => {
  const { rebalanceDeviceNetwork } = await import("./device-swap-manager.js");
  const device = registerDevice("u-rebalance", "fp-rebalance");
  updateDeviceStatus(device.id, { status: "trusted" }, "proof");
  updateDeviceTelemetry(device.id, telemetry());
  const stale = "2026-01-01T00:00:00.000Z";
  device.lastSeen = stale;
  const { plan } = rebalanceDeviceNetwork();
  const assignment = plan.assignments.find((a) => a.deviceId === device.id);
  assert.ok(assignment, "the device is assigned");
  assert.ok(assignment.score >= 45, `healthy telemetry scores >= 45 (got ${assignment.score})`);
  assert.equal(device.lastSeen, stale, "an unchanged status must not look like a fresh sighting");
  assert.equal(device.status, "trusted");
});
