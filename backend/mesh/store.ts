import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { keyFingerprint, type DeviceKeys } from "./bundles.js";

// Mirrors Argo's classes (tools/argo/classify.go).
export const MESH_CLASSES = [
  "OK",
  "OFFLINE",
  "CAPTIVE",
  "DNS",
  "DEAD_PROXY",
  "STALE_DAEMON",
  "TLS_INTERCEPT",
  "PORT_BLOCK",
  "REGION",
  "WPAD_RISK",
  "WIFI_RISK",
] as const;
export type MeshClass = (typeof MESH_CLASSES)[number];

export interface MeshReport {
  class: MeshClass;
  reason: string;
  loc: string;
  network: string;
  tailscale: boolean;
  exitNode: string;
  breakerOpen: boolean;
  argoVersion: string;
  checkedAt: string;
  receivedAt: string;
  host?: MeshHost;
  platform?: MeshPlatform;
  battery?: MeshBattery;
  net?: MeshNet;
  link?: MeshLink;
  guard?: MeshGuard;
  lowSignal?: MeshLowSignal;
  clock?: MeshClock;
  linkSample?: MeshLinkSample;
  powerSave?: MeshPowerSave;
  posture?: MeshPosture;
}

/**
 * Argo's power-save mode (tools/argo/powersave.go): on while the power budget is negative (battery, a
 * charger that can't keep up, plain 5 V USB), on the iPhone hotspot while the phone's battery is low (hotspot-low,
 * tools/argo/energy.go: data-using work waits too), or when forced by hand. since and reason are only present while on.
 */
export const MESH_POWER_SAVE_REASONS = ["battery", "charger-short", "no-pd", "manual", "hotspot-low"] as const;
export interface MeshPowerSave {
  on: boolean;
  since?: string; // ISO time it started
  reason?: (typeof MESH_POWER_SAVE_REASONS)[number];
}

/**
 * Device security posture from `argo posture` (tools/argo/posture.go, GAU-238):
 * one status per baseline item (docs/DEVICE_SECURITY_BASELINE.md) and when it
 * was checked. Statuses only: no detail text, no identifiers. Argo sends it
 * about hourly, so the store keeps the last one between reports.
 */
export const POSTURE_ITEMS = ["disk", "firewall", "updates", "integrity", "tailkey", "argo", "sharing"] as const;
export type PostureItem = (typeof POSTURE_ITEMS)[number];
export const POSTURE_STATUSES = ["ok", "warn", "fail", "unknown"] as const;
export type PostureStatus = (typeof POSTURE_STATUSES)[number];
export interface MeshPosture {
  at: string;
  items: Partial<Record<PostureItem, PostureStatus>>;
}
/** A posture older than this no longer describes the device and is dropped. */
export const POSTURE_MAX_AGE_MS = 3 * 60 * 60 * 1000;

/**
 * Link stability from Argo's incident log (tools/argo/linkstats.go), for the
 * last 24 h and 7 days. availability is 0-1; -1 anywhere means not measured.
 */
export interface MeshLinkWindow {
  observedSec: number;
  availability: number;
  outages: number;
  downSec: number;
  mttrP50Sec: number;
  mttrP95Sec: number;
  mtbfSec: number;
}
export interface MeshLink {
  d1: MeshLinkWindow;
  d7: MeshLinkWindow;
  /** Round trip to this hub over the tailnet right after the device's last network change (tools/argo/tailnet.go); absent when it did not answer. */
  tailnetMs?: number;
  tailnetVia?: "direct" | "relay";
}

const WEEK_SEC = 7 * 24 * 3600;

function parseLinkWindow(value: unknown): MeshLinkWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const w = value as Record<string, unknown>;
  const secs = (v: unknown) => int(v, -1, WEEK_SEC);
  const availability =
    typeof w.availability === "number" && Number.isFinite(w.availability) && (w.availability === -1 || (w.availability >= 0 && w.availability <= 1))
      ? Math.round(w.availability * 10_000) / 10_000
      : null;
  const out = {
    observedSec: secs(w.observedSec),
    availability,
    outages: int(w.outages, 0, 100_000),
    downSec: secs(w.downSec),
    mttrP50Sec: secs(w.mttrP50Sec),
    mttrP95Sec: secs(w.mttrP95Sec),
    mtbfSec: secs(w.mtbfSec),
  };
  return Object.values(out).some((v) => v === null) ? undefined : (out as MeshLinkWindow);
}

/** Both windows or nothing; any field out of range drops the block. */
export function parseLink(value: unknown): MeshLink | undefined {
  if (!value || typeof value !== "object") return undefined;
  const l = value as Record<string, unknown>;
  const d1 = parseLinkWindow(l.d1);
  const d7 = parseLinkWindow(l.d7);
  if (!d1 || !d7) return undefined;
  const out: MeshLink = { d1, d7 };
  const tailnetMs = int(l.tailnetMs, 1, 60_000);
  if (tailnetMs !== null && (l.tailnetVia === "direct" || l.tailnetVia === "relay")) {
    out.tailnetMs = tailnetMs;
    out.tailnetVia = l.tailnetVia;
  }
  return out;
}

/**
 * Network scores computed by Argo from what it measured (tools/argo/netscore.go):
 * privacy 0-100 with a reason per point lost, round-trip latency and Wi-Fi signal.
 * -1 / "not measured" means Argo couldn't measure it; it is never a guess.
 */
export const NET_GRADES = ["excellent", "good", "fair", "poor", "not measured"] as const;
export type NetGrade = (typeof NET_GRADES)[number];
export interface MeshNet {
  privacy: number; // -1 not measured
  privacyWhy: string[];
  rttMs: number; // -1 not measured
  speed: NetGrade;
  signal: NetGrade | "n/a";
  rssi?: number;
  noise?: number;
  radio?: MeshRadio;
}

/**
 * Argo's radio profile and link quality (GAU-188): counts and grades only, never a
 * network name. "path" says where loss comes from: the Wi-Fi hop ("local") or past it.
 */
export const RADIO_BANDS = ["2.4", "5", "6"] as const;
export const LINK_PATHS = ["ok", "local", "upstream", "not measured"] as const;
export interface MeshRadio {
  band?: (typeof RADIO_BANDS)[number];
  channel?: number;
  widthMHz?: number;
  phy?: string;
  mcs?: number;
  txMbps?: number;
  coChannel?: number;
  overlapping?: number;
  gwLossPct?: number;
  gwJitterMs?: number;
  netLossPct?: number;
  netJitterMs?: number;
  netRttMs?: number;
  path?: (typeof LINK_PATHS)[number];
}

/** Argo's low-signal mode (tools/argo/lowsignal.go): on, and the relay chunk size it currently uses. */
export const LOW_CHUNK_BYTES = [4096, 65536, 1048576] as const;
export interface MeshLowSignal {
  on: boolean;
  chunkBytes: (typeof LOW_CHUNK_BYTES)[number];
}

/** Clock cross-check (tools/argo/timeintegrity.go): a fault is "time source disagreement". Argo never sets the clock. */
export interface MeshClock {
  fault: boolean;
  skewSecs: number; // median skew of the sources; the sign says which way
  sources: number;
}

/**
 * One link measurement for the shared signal map (tools/argo/linksample.go). No SSIDs, no GPS: the
 * network is the same 12-hex hash as `network`; `place` is a short label the owner chose.
 */
export const LINK_CLASSES = ["usb", "wifi", "ethernet", "other"] as const;
export const LINK_BEARERS = ["https", "meshtastic", "sms", "satellite", "cellular"] as const;
export const LINK_BANDS = ["2.4", "5", "6"] as const;
export interface MeshLinkSample {
  class: (typeof LINK_CLASSES)[number];
  bearer: (typeof LINK_BEARERS)[number];
  network?: string;
  place?: string;
  band?: (typeof LINK_BANDS)[number];
  channel?: number;
  signalDbm?: number;
  noiseDbm?: number;
  lossPct: number; // 0-100
  rttMs: number; // -1 not measured
  low: boolean;
}

/** Reported by Argo (macOS, Linux) or by a phone Shortcut/automation (iOS, Android). */
export const MESH_PLATFORMS = ["macos", "linux", "windows", "ios", "android"] as const;
export type MeshPlatform = (typeof MESH_PLATFORMS)[number];
const PHONES: ReadonlySet<string> = new Set(["ios", "android"]);

export interface MeshBattery {
  level: number; // percent, 0-100
  charging: boolean;
  lowPower: boolean;
  external?: boolean; // on mains power (Argo sends it; phones don't)
  power?: MeshPower; // Argo's power budget (tools/argo/power.go); phones don't send it
  charger?: MeshCharger; // what the charger negotiated (tools/argo/charger.go); phones don't send it
}

/**
 * What the charger negotiated with the machine (tools/argo/charger.go). no-pd = 5 V USB or less and at most
 * 15 W, no USB-C Power Delivery; pd-low = Power Delivery but too few watts for a heavy job. Argo sends nothing
 * when the host reports no negotiation (unknown is never guessed).
 */
export interface MeshCharger {
  state: "no-pd" | "pd-low" | "ok";
  volts: number;
  watts: number;
}
const CHARGER_STATES: readonly MeshCharger["state"][] = ["no-pd", "pd-low", "ok"];

/**
 * Argo's SWaP power budget: the charger's derated supply, what the machine draws and the margin.
 * negative = plugged in but the battery still covers part of the load; eclipse = on battery.
 */
export interface MeshPower {
  mode: "positive" | "negative" | "eclipse";
  sourceW: number;
  loadW: number;
  marginW: number;
}
const POWER_MODES: readonly MeshPower["mode"][] = ["positive", "negative", "eclipse"];
/** Below this margin a device takes light work only: one more worker would put it in deficit. */
export const MIN_POWER_MARGIN_W = 5;

/**
 * Argo's resource guard (tools/argo/guard.go, GAU-195): the host's own risk
 * level, whether it admits new work, how many agent slots it offers after
 * its autoscaler's cool-down, and finding codes. The codes are an allowlist
 * with the plain words the page shows; unknown codes are dropped.
 */
export const GUARD_CODE_TEXT = {
  "mem-critical": "memory pressure critical",
  "mem-warn-sustained": "memory at warn for 30+ of the last 60 min",
  "mem-paging": "swapping out fast: memory short",
  "mem-warn-coping": "memory at warn but coping",
  "mem-warn": "memory pressure at warn",
  "pressure-unknown": "memory pressure unknown",
  "swap-rising": "swap climbing at warn",
  "swap-high": "swap over 4 GB",
  "no-headroom": "no spare RAM",
  "battery-floor": "battery at the 10% floor",
  "battery-low": "battery low",
  "battery-draining": "under an hour to the battery floor",
  "battery-low-pressure": "low battery with memory at warn",
  "on-battery": "on battery power",
  "charger-behind": "charger can't keep up",
  "charger-weak": "charger weaker than the draw",
  "power-save": "power-save on: heavy work waits",
  "disk-critical": "disk nearly full",
  "disk-low": "disk low",
  "disk-tight": "disk under 20 GB free",
  "cpu-throttled": "CPU throttled",
  "cpu-saturated": "CPU saturated",
  "cpu-busy": "CPU busy",
  "owner-busy": "its owner is using it",
  "mem-recovered": "memory recovered after a busy spell",
} as const;
export type GuardCode = keyof typeof GUARD_CODE_TEXT;
export const GUARD_LEVELS = ["ok", "watch", "risk", "block"] as const;
export const GUARD_ADMISSIONS = ["open", "full", "limited", "closed"] as const;
export interface MeshGuard {
  at: string;
  level: (typeof GUARD_LEVELS)[number];
  admission: (typeof GUARD_ADMISSIONS)[number];
  slots: number;
  headroomGB: number;
  reasons: GuardCode[];
  warnMin: number;
  swapRiseGB: number;
  minToFloor: number; // -1 unknown or on mains
}

/** Reports older than this say nothing about the device now (the page marks them stale too). */
export const MESH_STALE_MS = 15 * 60_000;

/** Host capacity from Argo (tools/argo/capacity.go): sizes and kernel pressure only. */
export interface MeshHost {
  ramGB: number;
  pressure: "normal" | "warn" | "critical" | "";
  swapUsedGB: number;
  diskFreeGB: number;
  cpus: number;
  os: string;
}

/**
 * Where a device can take mesh work. agents: room for agent runtimes and a
 * shared-memory replica; light: Argo, monitoring and small local models;
 * no: already under pressure or short of RAM/disk; unknown: older Argo or no
 * recent report.
 */
export type HostingVerdict = "agents" | "light" | "no" | "unknown";
const VERDICT_RANK: Record<HostingVerdict, number> = { unknown: -1, no: 0, light: 1, agents: 2 };

export interface HostingContext {
  battery?: MeshBattery;
  guard?: MeshGuard;
  receivedAt?: string;
  now?: Date;
}

/**
 * The verdict and the plain reasons behind it, for the device list. The
 * hardware floor comes first, then each newer signal can only lower it:
 * a stale report, battery power, swap, and Argo's own guard (which also
 * holds a new or recovered host back for its 10-minute cool-down).
 */
export function assessHosting(host?: MeshHost, platform?: MeshPlatform, ctx: HostingContext = {}): { verdict: HostingVerdict; why: string[] } {
  if (platform && PHONES.has(platform)) return { verdict: "no", why: ["phones report status only"] }; // they never host mesh work
  const now = ctx.now ?? new Date();
  const age = ctx.receivedAt ? now.getTime() - Date.parse(ctx.receivedAt) : 0;
  if (age > MESH_STALE_MS) return { verdict: "unknown", why: [`no report for ${Math.round(age / 60_000)} min`] };
  if (!host || !host.pressure) return { verdict: "unknown", why: ["no capacity reading yet: update Argo on the device"] };
  const why: string[] = [];
  let verdict: HostingVerdict = "no";
  if (host.ramGB >= 16 && host.diskFreeGB >= 20) verdict = "agents";
  else if (host.ramGB >= 8 && host.diskFreeGB >= 10) verdict = "light";
  else why.push(`needs 8 GB RAM and 10 GB free disk (has ${host.ramGB} GB, ${host.diskFreeGB} GB free)`);
  const cap = (max: HostingVerdict, reason: string) => {
    if (VERDICT_RANK[max] < VERDICT_RANK[verdict]) verdict = max;
    if (VERDICT_RANK[max] < VERDICT_RANK.agents) why.push(reason);
  };
  if (host.pressure !== "normal") cap("no", `memory pressure ${host.pressure}`);
  if (host.swapUsedGB >= 4) cap("no", `${host.swapUsedGB} GB of swap in use`);
  const b = ctx.battery;
  const onBattery = b ? (b.external ?? b.charging) === false : false;
  if (b && onBattery && b.level <= 20) cap("no", `battery ${b.level}% on battery power`);
  else if (b && onBattery) cap("light", "on battery power: light work only");
  else if (b?.power?.mode === "negative") cap("light", `the charger can't carry the load: drawing ${b.power.loadW} W from ${b.power.sourceW} W`);
  else if (b?.power?.mode === "positive" && b.power.marginW < MIN_POWER_MARGIN_W) cap("light", `only ${b.power.marginW} W of power margin`);
  const g = ctx.guard;
  const guardFresh = g && ctx.receivedAt && Math.abs(Date.parse(ctx.receivedAt) - Date.parse(g.at)) <= MESH_STALE_MS;
  if (g && guardFresh) {
    const codes = g.reasons.filter((c) => c !== "no-headroom" || g.admission === "full").map((c) => GUARD_CODE_TEXT[c]);
    const detail = codes.length ? `: ${codes.join(", ")}` : "";
    if (g.admission === "closed") cap("no", `Argo guard closed to new work${detail}`);
    else if (g.admission === "full") cap("no", "Argo guard: no spare RAM for new work");
    else if (g.admission === "limited") cap("light", `Argo guard: light work only${detail}`);
    else if (g.slots === 0) cap("light", "Argo guard: cooling down (10 calm minutes before taking work)");
    else if (g.slots === 1) cap("light", "Argo guard: 1 agent slot free");
  }
  return { verdict, why: [...new Set(why)] };
}

export function hostingVerdict(host?: MeshHost, platform?: MeshPlatform, ctx: HostingContext = {}): HostingVerdict {
  return assessHosting(host, platform, ctx).verdict;
}

export interface MeshDevice {
  name: string;
  owner: string; // user id of the admin who enrolled it
  tokenHash: string;
  enrolledAt: string;
  last?: MeshReport;
  keys?: DeviceKeys; // public keys for end-to-end encrypted delivery (bundles.ts)
  /** When Gauss last refused a report from this device as invalid (e.g. a class it doesn't know yet). */
  rejectedAt?: string;
}

export type MeshDeviceView = Omit<MeshDevice, "tokenHash" | "keys"> & {
  hosting: HostingVerdict;
  hostingWhy: string[];
  memory: MemoryState;
  memoryWhy: string[];
  keyFingerprint?: string;
};

/**
 * Fleet memory watch (GAU-240): where each device's memory stands, from what its Argo already
 * reports (guard finding codes, kernel pressure). Nothing is inferred: a stale report, a phone or
 * an Argo without a memory reading is "unknown", never "ok".
 * critical = the device may freeze or kill processes soon; risk = it is heading there.
 */
export const MEMORY_STATES = ["ok", "watch", "risk", "critical", "unknown"] as const;
export type MemoryState = (typeof MEMORY_STATES)[number];
const MEMORY_RANK: Record<MemoryState, number> = { unknown: -1, ok: 0, watch: 1, risk: 2, critical: 3 };
const MEM_CRITICAL: readonly GuardCode[] = ["mem-critical", "mem-paging"];
const MEM_RISK: readonly GuardCode[] = ["mem-warn-sustained", "swap-rising", "swap-high"];
const MEM_WATCH: readonly GuardCode[] = ["mem-warn", "mem-warn-coping", "no-headroom"];

export function assessMemory(last: MeshReport | undefined, now = new Date()): { state: MemoryState; why: string[] } {
  if (!last) return { state: "unknown", why: ["no report yet"] };
  if (last.platform && PHONES.has(last.platform)) return { state: "unknown", why: ["phones don't report memory"] };
  const age = now.getTime() - Date.parse(last.receivedAt);
  if (!(age <= MESH_STALE_MS)) return { state: "unknown", why: [`no report for ${Math.round(age / 60_000)} min`] };
  const g = last.guard && Math.abs(Date.parse(last.receivedAt) - Date.parse(last.guard.at)) <= MESH_STALE_MS ? last.guard : undefined;
  const pressure = last.host?.pressure ?? "";
  if (!g && !pressure) return { state: "unknown", why: ["no memory reading in the report"] };
  const codes = g?.reasons ?? [];
  const texts = (set: readonly GuardCode[]) => codes.filter((c) => set.includes(c)).map((c) => GUARD_CODE_TEXT[c]);
  const critical = texts(MEM_CRITICAL);
  if (pressure === "critical" && critical.length === 0) critical.push("memory pressure critical");
  if (critical.length > 0) return { state: "critical", why: critical };
  const risk = texts(MEM_RISK);
  // "No spare RAM" alone is a full machine, not a failing one, unless Argo itself rates the host at risk.
  if (codes.includes("no-headroom") && (g?.level === "risk" || g?.level === "block")) risk.push(GUARD_CODE_TEXT["no-headroom"]);
  if (risk.length > 0) return { state: "risk", why: risk };
  const watch = texts(MEM_WATCH);
  if (pressure === "warn" && watch.length === 0) watch.push("memory pressure at warn");
  if (watch.length > 0) return { state: "watch", why: watch };
  return { state: "ok", why: [] };
}

/** One line per device in the derived file a local watcher reads (scripts/ops/gauss-services.sh, awake guard). */
export interface FleetMemoryEntry {
  name: string;
  state: MemoryState;
  why: string[];
  reportedAt: string | null;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_TEXT = 200;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const text = (value: unknown, max = MAX_TEXT) => (typeof value === "string" ? value.slice(0, max) : "");

const num = (value: unknown, max: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value * 10) / 10 : null;

/** Low-signal block: a wrong type or an unknown chunk size drops it. */
export function parseLowSignal(value: unknown): MeshLowSignal | undefined {
  if (!value || typeof value !== "object") return undefined;
  const l = value as Record<string, unknown>;
  const chunk = LOW_CHUNK_BYTES.find((c) => c === l.chunkBytes);
  return typeof l.on === "boolean" && chunk !== undefined ? { on: l.on, chunkBytes: chunk } : undefined;
}

/** Clock block: the skew is limited to a week, sources to 8; anything else drops the block. */
export function parseClock(value: unknown): MeshClock | undefined {
  if (!value || typeof value !== "object") return undefined;
  const c = value as Record<string, unknown>;
  const skewSecs = int(c.skewSecs ?? 0, -WEEK_SEC, WEEK_SEC);
  const sources = int(c.sources ?? 0, 0, 8);
  return typeof c.fault === "boolean" && skewSecs !== null && sources !== null ? { fault: c.fault, skewSecs, sources } : undefined;
}

const PLACE_RE = /^[A-Za-z0-9 _-]{1,24}$/;

/** Link sample: required fields are range-checked and enum-checked, optional ones drop alone; a bad required field drops the block. */
export function parseLinkSample(value: unknown): MeshLinkSample | undefined {
  if (!value || typeof value !== "object") return undefined;
  const s = value as Record<string, unknown>;
  const cls = LINK_CLASSES.find((c) => c === s.class);
  const bearer = LINK_BEARERS.find((b) => b === s.bearer);
  const lossPct = int(s.lossPct, 0, 100);
  const rttMs = int(s.rttMs, -1, 60_000);
  if (!cls || !bearer || lossPct === null || rttMs === null || typeof s.low !== "boolean") return undefined;
  const network = typeof s.network === "string" && /^[0-9a-f]{12}$/.test(s.network) ? s.network : undefined;
  const place = typeof s.place === "string" && PLACE_RE.test(s.place) ? s.place.trim() : undefined;
  const band = LINK_BANDS.find((b) => b === s.band);
  const channel = int(s.channel, 1, 233);
  const sig = int(s.signalDbm, -130, 0);
  const noise = int(s.noiseDbm, -130, 0);
  return {
    class: cls,
    bearer,
    lossPct,
    rttMs,
    low: s.low,
    ...(network ? { network } : {}),
    ...(place ? { place } : {}),
    ...(band ? { band } : {}),
    ...(channel !== null ? { channel } : {}),
    ...(sig !== null && noise !== null ? { signalDbm: sig, noiseDbm: noise } : {}),
  };
}

/** Argo's power block; a bad mode or number drops it (the battery block itself stays). */
export function parsePower(value: unknown): MeshPower | undefined {
  if (!value || typeof value !== "object") return undefined;
  const p = value as Record<string, unknown>;
  const mode = POWER_MODES.includes(p.mode as MeshPower["mode"]) ? (p.mode as MeshPower["mode"]) : null;
  const watts = (v: unknown) => (v === undefined ? 0 : num(v, 1000)); // omitted means 0 (Go's omitempty)
  const sourceW = watts(p.sourceW);
  const loadW = watts(p.loadW);
  const marginW = typeof p.marginW === "number" && Number.isFinite(p.marginW) && Math.abs(p.marginW) <= 1000 ? Math.round(p.marginW * 10) / 10 : null;
  if (!mode || sourceW === null || loadW === null || marginW === null) return undefined;
  return { mode, sourceW, loadW, marginW };
}

/** Argo's power-save block; a bad value drops it. Off carries no since or reason; on needs both. */
export function parsePowerSave(value: unknown): MeshPowerSave | undefined {
  if (!value || typeof value !== "object") return undefined;
  const p = value as Record<string, unknown>;
  if (typeof p.on !== "boolean") return undefined;
  if (!p.on) return { on: false };
  const reason = MESH_POWER_SAVE_REASONS.includes(p.reason as MeshPowerSave["reason"] & string) ? (p.reason as MeshPowerSave["reason"]) : null;
  const since = text(p.since, 40);
  const t = Date.parse(since);
  if (!reason || Number.isNaN(t) || t > Date.now() + 5 * 60_000 || t < Date.now() - 365 * 86_400_000) return undefined;
  return { on: true, since: new Date(t).toISOString(), reason };
}

/** Argo's charger block; a bad state or number drops it (the battery block itself stays). */
export function parseCharger(value: unknown): MeshCharger | undefined {
  if (!value || typeof value !== "object") return undefined;
  const c = value as Record<string, unknown>;
  const state = CHARGER_STATES.includes(c.state as MeshCharger["state"]) ? (c.state as MeshCharger["state"]) : null;
  const volts = num(c.volts, 60);
  const watts = num(c.watts, 500);
  if (!state || volts === null || watts === null || volts === 0 || watts === 0) return undefined;
  return { state, volts, watts };
}

/** Battery from a phone reporter: integer percent 0-100 and two flags; anything else drops the block. */
export function parseBattery(value: unknown): MeshBattery | undefined {
  if (!value || typeof value !== "object") return undefined;
  const b = value as Record<string, unknown>;
  // Shortcuts' "Battery Level" can arrive as a fraction (0.83) or a percent (83).
  const raw = typeof b.level === "number" && Number.isFinite(b.level) ? b.level : NaN;
  const level = raw > 0 && raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  if (!(level >= 0 && level <= 100)) return undefined;
  if (typeof b.charging !== "boolean") return undefined;
  const power = parsePower(b.power);
  const charger = parseCharger(b.charger);
  return {
    level,
    charging: b.charging,
    lowPower: b.lowPower === true,
    ...(typeof b.external === "boolean" ? { external: b.external } : {}),
    ...(power ? { power } : {}),
    ...(charger ? { charger } : {}),
  };
}

const isGuardCode = (c: unknown): c is GuardCode => typeof c === "string" && Object.hasOwn(GUARD_CODE_TEXT, c);

/** Argo's guard decision; a bad level, admission or number drops the block, unknown codes are dropped alone. */
export function parseGuard(value: unknown): MeshGuard | undefined {
  if (!value || typeof value !== "object") return undefined;
  const g = value as Record<string, unknown>;
  const level = GUARD_LEVELS.includes(g.level as MeshGuard["level"]) ? (g.level as MeshGuard["level"]) : null;
  const admission = GUARD_ADMISSIONS.includes(g.admission as MeshGuard["admission"]) ? (g.admission as MeshGuard["admission"]) : null;
  const slots = int(g.slots, 0, 1024);
  const headroomGB = num(g.headroomGB, 4096);
  const warnMin = int(g.warnMin, 0, 60);
  const swapRiseGB = num(g.swapRiseGB, 4096);
  const minToFloor = int(g.minToFloor, -1, 100_000);
  const at = text(g.at, 40);
  if (level === null || admission === null || slots === null || headroomGB === null || warnMin === null || swapRiseGB === null || minToFloor === null || Number.isNaN(Date.parse(at))) {
    return undefined;
  }
  const reasons = (Array.isArray(g.reasons) ? g.reasons : []).filter(isGuardCode).slice(0, 6);
  return { at, level, admission, slots, headroomGB, reasons, warnMin, swapRiseGB, minToFloor };
}

/**
 * Argo's posture block: only known items with known statuses are kept; an
 * unknown item or status is dropped alone. A bad, future (over 10 min) or
 * stale check time, or no valid item at all, drops the block.
 */
export function parsePosture(value: unknown, now = new Date()): MeshPosture | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  const at = typeof p.at === "string" && p.at.length <= 40 ? p.at : "";
  const t = Date.parse(at);
  if (Number.isNaN(t) || t > now.getTime() + 10 * 60 * 1000 || t < now.getTime() - POSTURE_MAX_AGE_MS) return undefined;
  if (!p.items || typeof p.items !== "object" || Array.isArray(p.items)) return undefined;
  const raw = p.items as Record<string, unknown>;
  const items: MeshPosture["items"] = {};
  for (const id of POSTURE_ITEMS) {
    const s = Object.hasOwn(raw, id) ? raw[id] : undefined;
    if (POSTURE_STATUSES.includes(s as PostureStatus)) items[id] = s as PostureStatus;
  }
  if (Object.keys(items).length === 0) return undefined;
  return { at: new Date(t).toISOString(), items };
}

const WHY_RE = /^[A-Za-z0-9 ()/,.-]{1,80}$/;
const int = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;

/** Allowlisted network scores; a bad score or grade drops the block, a bad reason is dropped alone. */
export function parseNet(value: unknown): MeshNet | undefined {
  if (!value || typeof value !== "object") return undefined;
  const n = value as Record<string, unknown>;
  const privacy = int(n.privacy, -1, 100);
  const rttMs = int(n.rttMs, -1, 60_000);
  const speed = NET_GRADES.includes(n.speed as NetGrade) ? (n.speed as NetGrade) : null;
  const signal = n.signal === "n/a" || NET_GRADES.includes(n.signal as NetGrade) ? (n.signal as MeshNet["signal"]) : null;
  if (privacy === null || rttMs === null || speed === null || signal === null) return undefined;
  const why = Array.isArray(n.privacyWhy) ? n.privacyWhy : [];
  const privacyWhy = why.filter((w): w is string => typeof w === "string" && WHY_RE.test(w)).slice(0, 8);
  const rssi = int(n.rssi, -120, 0);
  const noise = int(n.noise, -120, 0);
  const measured = signal !== "n/a" && signal !== "not measured" && rssi !== null && noise !== null;
  const radio = parseRadio(n.radio);
  return { privacy, privacyWhy, rttMs, speed, signal, ...(measured ? { rssi, noise } : {}), ...(radio ? { radio } : {}) };
}

const WIDTHS: ReadonlySet<number> = new Set([20, 40, 80, 160, 320]);

/**
 * The optional radio block: every field allowlisted or range-checked. A bad field drops
 * the whole block (never the report), so a confused probe can't half-describe a link.
 */
export function parseRadio(value: unknown): MeshRadio | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  const out: MeshRadio = {};
  const nums: [keyof MeshRadio, number, number][] = [
    ["channel", 1, 233], ["mcs", 0, 15], ["txMbps", 1, 10_000], ["coChannel", 0, 500], ["overlapping", 0, 500],
    ["gwLossPct", 0, 100], ["gwJitterMs", 0, 60_000], ["netLossPct", 0, 100], ["netJitterMs", 0, 60_000], ["netRttMs", 0, 60_000],
  ];
  for (const [key, min, max] of nums) {
    if (r[key] === undefined) continue;
    const v = int(r[key], min, max);
    if (v === null) return undefined;
    (out as Record<string, number>)[key] = v;
  }
  if (r.widthMHz !== undefined) {
    if (typeof r.widthMHz !== "number" || !WIDTHS.has(r.widthMHz)) return undefined;
    out.widthMHz = r.widthMHz;
  }
  if (r.band !== undefined) {
    if (!RADIO_BANDS.includes(r.band as MeshRadio["band"] & string)) return undefined;
    out.band = r.band as MeshRadio["band"];
  }
  if (r.phy !== undefined) {
    if (typeof r.phy !== "string" || !/^[a-z]{1,3}$/.test(r.phy)) return undefined;
    out.phy = r.phy;
  }
  if (r.path !== undefined) {
    if (!LINK_PATHS.includes(r.path as MeshRadio["path"] & string)) return undefined;
    out.path = r.path as MeshRadio["path"];
  }
  return Object.keys(out).length ? out : undefined;
}

/** Allowlisted, range-checked host capacity; anything outside the ranges drops the whole block. */
export function parseHost(value: unknown): MeshHost | undefined {
  if (!value || typeof value !== "object") return undefined;
  const h = value as Record<string, unknown>;
  const ramGB = num(h.ramGB, 4096);
  const swapUsedGB = num(h.swapUsedGB, 4096);
  const diskFreeGB = num(h.diskFreeGB, 1_000_000);
  const cpus = typeof h.cpus === "number" && Number.isInteger(h.cpus) && h.cpus >= 1 && h.cpus <= 1024 ? h.cpus : null;
  const pressure = ["normal", "warn", "critical", ""].includes(h.pressure as string) ? (h.pressure as MeshHost["pressure"]) : null;
  if (ramGB === null || swapUsedGB === null || diskFreeGB === null || cpus === null || pressure === null) return undefined;
  const os = text(h.os, 10);
  return { ramGB, pressure, swapUsedGB, diskFreeGB, cpus, os: /^[a-z]+$/.test(os) ? os : "" };
}

/**
 * Validates an Argo report against an allowlist of fields. Anything else the
 * agent sends (or an attacker adds) is dropped, never stored.
 */
export function parseReport(body: unknown, now = new Date()): MeshReport | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (!MESH_CLASSES.includes(b.class as MeshClass)) return null;
  const loc = text(b.loc, 2).toUpperCase();
  return {
    class: b.class as MeshClass,
    reason: text(b.reason),
    loc: /^[A-Z]{2}$/.test(loc) ? loc : "",
    network: /^[0-9a-f]{12}$/.test(text(b.network, 12)) ? text(b.network, 12) : "",
    tailscale: b.tailscale === true,
    exitNode: NAME_RE.test(text(b.exitNode, 63)) ? text(b.exitNode, 63) : "",
    breakerOpen: b.breakerOpen === true,
    argoVersion: text(b.argoVersion, 20),
    checkedAt: Number.isNaN(Date.parse(text(b.checkedAt, 40))) ? "" : text(b.checkedAt, 40),
    receivedAt: now.toISOString(),
    ...(parseHost(b.host) ? { host: parseHost(b.host) } : {}),
    ...(MESH_PLATFORMS.includes(b.platform as MeshPlatform) ? { platform: b.platform as MeshPlatform } : {}),
    ...(parseBattery(b.battery) ? { battery: parseBattery(b.battery) } : {}),
    ...(parseNet(b.net) ? { net: parseNet(b.net) } : {}),
    ...(parseLink(b.link) ? { link: parseLink(b.link) } : {}),
    ...(parseGuard(b.guard) ? { guard: parseGuard(b.guard) } : {}),
    ...(parseLowSignal(b.lowSignal) ? { lowSignal: parseLowSignal(b.lowSignal) } : {}),
    ...(parseClock(b.clock) ? { clock: parseClock(b.clock) } : {}),
    ...(parseLinkSample(b.linkSample) ? { linkSample: parseLinkSample(b.linkSample) } : {}),
    ...(parsePowerSave(b.powerSave) ? { powerSave: parsePowerSave(b.powerSave) } : {}),
    ...(parsePosture(b.posture, now) ? { posture: parsePosture(b.posture, now) } : {}),
  };
}

/** enroll()/revoke() refuse with this while the devices file won't parse: the change could not be saved (PR #399). */
export const DEVICES_FILE_UNREADABLE = "devices file unreadable; fix it before enrolling or revoking";

/** Device tokens are stored only as SHA-256 hashes; the plain token is shown once at enrollment. */
export class MeshStore {
  private devices = new Map<string, MeshDevice>();
  private loadedMtimeMs = -1;
  /** Set while the devices file won't parse; persist() refuses to write so a bad hand edit is never overwritten (PR #399 B1). */
  private fileUnreadable = false;
  private refusalLogged = false;

  constructor(private readonly file: string | null) {
    this.reloadIfChanged();
  }

  /**
   * `npm run mesh:enroll` writes the same file from another process while the
   * server runs; reload it when it changed so new devices work immediately and
   * the server's next write doesn't drop them.
   */
  private reloadIfChanged(): void {
    if (!this.file || !fs.existsSync(this.file)) return;
    const mtime = fs.statSync(this.file).mtimeMs;
    if (mtime === this.loadedMtimeMs) return;
    // Parse before touching the map: a half-written or corrupt file keeps the fleet we have
    // (clearing first left every later call throwing, so byToken answered 500, not 401).
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed)) {
      // Remember this mtime so the warning is logged once; the next good write reloads.
      this.loadedMtimeMs = mtime;
      this.fileUnreadable = true;
      console.warn("[mesh] devices file unreadable; keeping the devices already loaded");
      return;
    }
    this.fileUnreadable = false;
    this.refusalLogged = false;
    this.devices.clear();
    for (const d of parsed as MeshDevice[]) {
      this.devices.set(d.name, d);
    }
    this.loadedMtimeMs = mtime;
  }

  enroll(name: string, owner: string): { device: MeshDevice; token: string } | { error: string } {
    this.reloadIfChanged();
    // An unsaved token would vanish once the file is fixed.
    if (this.fileUnreadable) return { error: DEVICES_FILE_UNREADABLE };
    if (!NAME_RE.test(name)) return { error: "Device name must be lowercase letters, digits and dashes" };
    if (this.devices.has(name)) return { error: "Device already enrolled; revoke it first" };
    const token = `argo_${randomBytes(32).toString("base64url")}`;
    const device: MeshDevice = { name, owner, tokenHash: hashToken(token), enrolledAt: new Date().toISOString() };
    this.devices.set(name, device);
    this.persist();
    return { device, token };
  }

  revoke(name: string): boolean | { error: string } {
    this.reloadIfChanged();
    // An unsaved revocation would be undone by a fixed file that still lists the device.
    if (this.fileUnreadable) return { error: DEVICES_FILE_UNREADABLE };
    const removed = this.devices.delete(name);
    if (removed) this.persist();
    return removed;
  }

  byToken(token: string): MeshDevice | undefined {
    this.reloadIfChanged();
    const h = hashToken(token);
    for (const d of this.devices.values()) {
      if (d.tokenHash === h) return d;
    }
    return undefined;
  }

  /**
   * Stores the report. Returns the device's memory state when this report made it worse and it is
   * now at risk or critical, so the caller can log it once per change, not once per report.
   */
  record(device: MeshDevice, report: MeshReport, now = new Date()): { state: MemoryState; why: string[] } | undefined {
    const before = assessMemory(device.last, now).state;
    // In low-signal mode Argo leaves the 24 h / 7 d history out; keep the last full block instead of blanking it.
    if (!report.link && device.last?.link) report.link = device.last.link;
    // Argo sends posture about hourly: carry the last one forward until it is too old to stand for the device.
    const prev = device.last?.posture;
    if (!report.posture && prev && Date.parse(report.receivedAt) - Date.parse(prev.at) <= POSTURE_MAX_AGE_MS) report.posture = prev;
    device.last = report;
    delete device.rejectedAt;
    this.persist();
    this.writeFleetMemory(now);
    const after = assessMemory(report, now);
    return MEMORY_RANK[after.state] >= MEMORY_RANK.risk && MEMORY_RANK[after.state] > MEMORY_RANK[before] ? after : undefined;
  }

  /** Every device's memory state now, worst first. */
  fleetMemory(now = new Date()): FleetMemoryEntry[] {
    this.reloadIfChanged();
    return [...this.devices.values()]
      .map((d) => ({ name: d.name, ...assessMemory(d.last, now), reportedAt: d.last?.receivedAt ?? null }))
      .sort((a, b) => MEMORY_RANK[b.state] - MEMORY_RANK[a.state] || a.name.localeCompare(b.name));
  }

  /**
   * fleet-memory.json beside the device store: states and reasons only (no tokens, no network
   * details), so the Mac's watchdog can text about a device at risk without an API session. The
   * reader must check reportedAt itself: a file nobody rewrites says nothing about now.
   */
  private writeFleetMemory(now: Date): void {
    if (!this.file) return;
    const out = path.join(path.dirname(this.file), "fleet-memory.json");
    const tmp = `${out}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: now.toISOString(), staleAfterMs: MESH_STALE_MS, devices: this.fleetMemory(now) }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, out);
  }

  /**
   * Remember that a report from this device was refused, so the page can say
   * why it looks silent. At most one write a minute per device: a broken
   * agent must not turn into a write loop.
   */
  reject(device: MeshDevice, now = new Date()): void {
    if (device.rejectedAt && now.getTime() - Date.parse(device.rejectedAt) < 60_000) return;
    device.rejectedAt = now.toISOString();
    this.persist();
  }

  list(now = new Date()): MeshDeviceView[] {
    this.reloadIfChanged();
    return [...this.devices.values()]
      .map(({ tokenHash: _hidden, keys, ...rest }) => {
        const l = rest.last;
        const { verdict, why } = assessHosting(l?.host, l?.platform, { battery: l?.battery, guard: l?.guard, receivedAt: l?.receivedAt, now });
        const memory = assessMemory(l, now);
        return { ...rest, hosting: verdict, hostingWhy: why, memory: memory.state, memoryWhy: memory.why, ...(keys ? { keyFingerprint: keyFingerprint(keys) } : {}) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  has(name: string): boolean {
    this.reloadIfChanged();
    return this.devices.has(name);
  }

  /**
   * The first key set a device publishes is kept. A different one later is
   * refused: replacing it would let whoever holds the token read files meant
   * for the old key. An admin revokes and re-enrolls the device instead.
   */
  setKeys(device: MeshDevice, keys: DeviceKeys): "created" | "same" | "conflict" {
    this.reloadIfChanged();
    const d = this.devices.get(device.name);
    if (!d) return "conflict";
    if (d.keys) return keyFingerprint(d.keys) === keyFingerprint(keys) ? "same" : "conflict";
    d.keys = keys;
    this.persist();
    return "created";
  }

  directory(): Array<{ node: string; sign: string; kem_id: number; kem: string }> {
    this.reloadIfChanged();
    return [...this.devices.values()]
      .filter((d) => d.keys)
      .map((d) => ({ node: d.name, sign: d.keys!.sign, kem_id: d.keys!.kem_id, kem: d.keys!.kem }))
      .sort((a, b) => a.node.localeCompare(b.node));
  }

  private persist(): void {
    if (!this.file) return;
    if (this.fileUnreadable) {
      // Writing now would replace the operator's (broken) edit with the stale fleet: undo a revocation, lose the evidence.
      if (!this.refusalLogged) console.warn("[mesh] devices file unreadable; not saving device changes until it is fixed");
      this.refusalLogged = true;
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.devices.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.loadedMtimeMs = fs.statSync(this.file).mtimeMs;
  }
}
