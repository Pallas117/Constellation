import express from "express";
import { roleSatisfies, type AuthenticatedRequest } from "./auth.js";
import {
  getDevice,
  listDevices,
  registerDevice,
  heartbeatDevice,
  updateDeviceQuality,
  updateDeviceStatus,
  updateDeviceTelemetry,
  statusChangeAllowed,
  DEVICE_STATUSES,
  MAX_DEVICE_NAME_CHARS,
  MAX_FINGERPRINT_HASH_CHARS,
  type DeviceStatus,
} from "./services/device-registry.js";
import { deviceProofsEnabled, verifyProof } from "./services/device-auth.js";
import { createSwapPlan, rebalanceDeviceNetwork } from "./services/device-swap-manager.js";
import type { DeviceTelemetry } from "./types.js";

const router = express.Router();

/** Fingerprint signals are client-supplied: a small flat object of short strings and finite numbers. */
const MAX_SIGNAL_ENTRIES = 32;
const MAX_SIGNAL_KEY_CHARS = 64;
const MAX_SIGNAL_STRING_CHARS = 256;
/** Proof fields: sig is a 32-byte HMAC in hex (64), timestamp epoch ms (up to 16 digits), nonce a short client token. */
const MAX_PROOF_SIG_CHARS = 128;
const MAX_PROOF_TIMESTAMP_CHARS = 32;
const MAX_PROOF_NONCE_CHARS = 128;
/**
 * Largest JSON body a device route accepts (VC-009). The biggest legitimate body is a register
 * with 32 signals of up to 64 + 256 characters (about 11 KB); the app-wide parser allows 2 MB.
 */
export const MAX_DEVICE_BODY_BYTES = 16 * 1024;

/** Statuses an owner may set by hand: downgrades only. "trusted" comes only from a verified proof or an admin. */
const OWNER_SETTABLE_STATUSES: ReadonlySet<unknown> = new Set(["unverified", "untrusted", "revoked"]);
const ALL_STATUSES: ReadonlySet<unknown> = new Set(DEVICE_STATUSES);

/**
 * Refuse oversized bodies with 413 before any handler stores a field. The body is already parsed
 * (express.json, 2 MB) by the time this router runs, so check the declared length and, for a
 * chunked body, the parsed size.
 */
router.use((req, res, next) => {
  const declared = Number(req.headers["content-length"] ?? 0);
  const parsed = req.body && typeof req.body === "object" ? Buffer.byteLength(JSON.stringify(req.body)) : 0;
  if (declared > MAX_DEVICE_BODY_BYTES || parsed > MAX_DEVICE_BODY_BYTES) {
    res.status(413).json({ ok: false, error: `Request body over ${MAX_DEVICE_BODY_BYTES} bytes` });
    return;
  }
  next();
});

/** A finite number within [min, max], else null (the mesh parseReport range-check style). */
const inRange = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;

/**
 * Device telemetry, range-checked at the boundary (VC-009). Out-of-range or non-numeric required
 * fields make the whole report invalid; an out-of-range optional signalStrength is rejected too.
 */
export function parseDeviceTelemetry(body: unknown, now = new Date()): DeviceTelemetry | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const temperatureC = inRange(b.temperatureC, -100, 200); // °C, die/battery temperature
  const batteryPercent = inRange(b.batteryPercent, 0, 100); // %
  const powerWatts = inRange(b.powerWatts, 0, 10_000); // W
  const computeLoadPercent = inRange(b.computeLoadPercent, 0, 100); // %
  const networkLatencyMs = inRange(b.networkLatencyMs, 0, 600_000); // ms, up to 10 min (satellite links)
  if (temperatureC === null || batteryPercent === null || powerWatts === null || computeLoadPercent === null || networkLatencyMs === null) {
    return null;
  }
  let signalStrength: number | undefined;
  if (b.signalStrength !== undefined && b.signalStrength !== null) {
    // Unitless on the wire: dBm (-200..0) or percent (0..100) both fit.
    const value = inRange(b.signalStrength, -200, 200);
    if (value === null) return null;
    signalStrength = value;
  }
  return { temperatureC, batteryPercent, powerWatts, computeLoadPercent, networkLatencyMs, signalStrength, lastReportedAt: now.toISOString() };
}

const boundedText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

type SignalsResult = { ok: true; value: Record<string, string | number> | undefined } | { ok: false };

function parseFingerprintSignals(raw: unknown): SignalsResult {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const entries = Object.entries(raw);
  if (entries.length > MAX_SIGNAL_ENTRIES) return { ok: false };
  const value: Record<string, string | number> = {};
  for (const [key, item] of entries) {
    if (key.length > MAX_SIGNAL_KEY_CHARS) return { ok: false };
    if (typeof item === "string" && item.length <= MAX_SIGNAL_STRING_CHARS) value[key] = item;
    else if (typeof item === "number" && Number.isFinite(item)) value[key] = item;
    else return { ok: false };
  }
  return { ok: true, value };
}

/** A request to a "/:id…" route; Express 4 always gives route params as strings. */
type DeviceRequest = AuthenticatedRequest<{ id: string }>;

function isAdmin(req: AuthenticatedRequest): boolean {
  return req.auth ? roleSatisfies(req.auth.role, "admin") : false;
}

/**
 * Only the device's owner (or an admin) may touch it. Responds 404 rather than
 * 403 for other users' devices so device ids can't be probed.
 */
function requireOwnedDevice(req: DeviceRequest, res: express.Response): boolean {
  const userId = req.auth?.userId;
  if (!userId) {
    res.status(401).json({ ok: false, error: "Authentication required" });
    return false;
  }
  const device = getDevice(req.params.id);
  if (!device || (device.userId !== userId && !isAdmin(req))) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return false;
  }
  return true;
}

router.get("/", (req: AuthenticatedRequest, res) => {
  const userId = req.auth?.userId;
  if (!userId) {
    res.status(401).json({ ok: false, error: "Authentication required" });
    return;
  }
  const devices = listDevices();
  res.json({ ok: true, devices: isAdmin(req) ? devices : devices.filter((device) => device.userId === userId) });
});

router.post("/register", (req: AuthenticatedRequest, res) => {
  const userId = req.auth?.userId;
  if (!userId) {
    res.status(401).json({ ok: false, error: "Authentication required" });
    return;
  }

  const { fingerprintHash, fingerprintSignals, name } = req.body ?? {};
  if (!fingerprintHash || typeof fingerprintHash !== "string") {
    res.status(400).json({ ok: false, error: "Missing fingerprintHash" });
    return;
  }
  // Same bound as /:id/status. Unbounded, any new account could park 2 MB strings in up to
  // MAX_DEVICES_PER_USER records held in memory.
  if (fingerprintHash.length > MAX_FINGERPRINT_HASH_CHARS) {
    res.status(400).json({ ok: false, error: "Invalid fingerprintHash" });
    return;
  }
  if (name !== undefined && name !== null && (typeof name !== "string" || name.length > MAX_DEVICE_NAME_CHARS)) {
    res.status(400).json({ ok: false, error: `name must be text of up to ${MAX_DEVICE_NAME_CHARS} characters` });
    return;
  }

  const signals = parseFingerprintSignals(fingerprintSignals);
  if (!signals.ok) {
    res.status(400).json({ ok: false, error: "Invalid fingerprintSignals" });
    return;
  }

  const device = registerDevice(userId, fingerprintHash, signals.value, typeof name === "string" ? name : undefined);
  res.status(201).json({ ok: true, device });
});

router.post("/:id/heartbeat", (req: DeviceRequest, res) => {
  if (!requireOwnedDevice(req, res)) return;
  const device = heartbeatDevice(req.params.id);
  if (!device) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return;
  }
  res.json({ ok: true, device });
});

router.post("/:id/status", (req: DeviceRequest, res) => {
  if (!requireOwnedDevice(req, res)) return;
  const { status, fingerprintHash, fingerprintSignals } = req.body ?? {};
  const admin = isAdmin(req);
  if (status !== undefined && !(admin ? ALL_STATUSES : OWNER_SETTABLE_STATUSES).has(status)) {
    res.status(400).json({
      ok: false,
      error: admin
        ? `status must be one of: ${DEVICE_STATUSES.join(", ")}`
        : "status must be one of: unverified, untrusted, revoked (trusted is set only by a verified proof or an admin)",
    });
    return;
  }
  const current = getDevice(req.params.id);
  // An owner can't lift an admin's revocation, even to a lower status (VC-008).
  if (current && status !== undefined && !statusChangeAllowed(current.status, status as DeviceStatus, admin ? "admin" : "owner")) {
    res.status(403).json({ ok: false, error: "Only an admin can change a revoked device's status" });
    return;
  }
  if (fingerprintHash !== undefined && (typeof fingerprintHash !== "string" || fingerprintHash.length === 0 || fingerprintHash.length > MAX_FINGERPRINT_HASH_CHARS)) {
    res.status(400).json({ ok: false, error: "Invalid fingerprintHash" });
    return;
  }
  const signals = parseFingerprintSignals(fingerprintSignals);
  if (!signals.ok) {
    res.status(400).json({ ok: false, error: "Invalid fingerprintSignals" });
    return;
  }
  const device = updateDeviceStatus(req.params.id, { status, fingerprintHash, fingerprintSignals: signals.value }, admin ? "admin" : "owner");
  if (!device) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return;
  }
  res.json({ ok: true, device });
});

router.post("/:id/telemetry", (req: DeviceRequest, res) => {
  if (!requireOwnedDevice(req, res)) return;
  const telemetry = parseDeviceTelemetry(req.body);
  if (!telemetry) {
    res.status(400).json({
      ok: false,
      error: "Telemetry payload requires temperatureC, batteryPercent, powerWatts, computeLoadPercent, and networkLatencyMs as numbers in range",
    });
    return;
  }

  const device = updateDeviceTelemetry(req.params.id, telemetry);
  if (!device) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return;
  }
  res.json({ ok: true, device });
});

router.get("/swap/plan", (_req, res) => {
  const plan = createSwapPlan();
  res.json({ ok: true, plan });
});

router.post("/swap/rebalance", (req, res) => {
  const { requiredComputePercent, requiredPowerWatts, thermalThresholdC } = req.body ?? {};
  const response = rebalanceDeviceNetwork({ requiredComputePercent, requiredPowerWatts, thermalThresholdC });
  res.json({ ok: true, ...response });
});

router.post("/:id/quality", (req: DeviceRequest, res) => {
  const { score, sampleCount, networkStabilityMs } = req.body ?? {};
  if (typeof score !== "number" || typeof networkStabilityMs !== "number") {
    res.status(400).json({ ok: false, error: "Invalid payload" });
    return;
  }
  const device = updateDeviceQuality(req.params.id, { score, sampleCount: Number(sampleCount ?? 1), networkStabilityMs });
  if (!device) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return;
  }
  res.json({ ok: true, device });
});

router.post("/:id/proof", (req: DeviceRequest, res) => {
  // Otherwise anyone could send bad proofs to mark another user's device untrusted.
  if (!requireOwnedDevice(req, res)) return;
  const { sig, timestamp, nonce } = req.body ?? {};
  if (!sig || !timestamp) {
    res.status(400).json({ ok: false, error: "Missing proof fields" });
    return;
  }
  if (
    !boundedText(sig, MAX_PROOF_SIG_CHARS) ||
    !boundedText(String(timestamp), MAX_PROOF_TIMESTAMP_CHARS) ||
    (nonce !== undefined && nonce !== null && (typeof nonce !== "string" || nonce.length > MAX_PROOF_NONCE_CHARS))
  ) {
    res.status(400).json({ ok: false, error: "Invalid proof fields" });
    return;
  }

  const device = getDevice(req.params.id);
  if (!device) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return;
  }
  // A revoked device stays revoked: a proof can't lift an admin's revocation (VC-008).
  if (device.status === "revoked") {
    res.status(403).json({ ok: false, error: "Device is revoked; an admin must reinstate it" });
    return;
  }

  // No usable DEVICE_AUTH_SECRET: proofs are disabled. Say so, and leave the device's status
  // alone instead of marking it untrusted for the server's own misconfiguration (GAU-97).
  if (!deviceProofsEnabled()) {
    res.status(503).json({ ok: false, error: "Device proofs are not configured on this server" });
    return;
  }

  const valid = verifyProof(device, sig, timestamp, typeof nonce === "string" ? nonce : "");
  if (!valid) {
    updateDeviceStatus(req.params.id, { status: "untrusted" }, "proof");
    res.status(401).json({ ok: false, error: "Proof verification failed" });
    return;
  }

  updateDeviceStatus(req.params.id, { status: "trusted" }, "proof");
  res.json({ ok: true, device });
});

router.get("/:id", (req: DeviceRequest, res) => {
  if (!requireOwnedDevice(req, res)) return;
  const device = getDevice(req.params.id);
  if (!device) {
    res.status(404).json({ ok: false, error: "Device not found" });
    return;
  }
  res.json({ ok: true, device });
});

export default router;
