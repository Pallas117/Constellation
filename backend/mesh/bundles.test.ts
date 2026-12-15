import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { AuthenticatedRequest, AuthRole } from "../auth.js";
import { BundleStore, MAX_QUEUE_BUNDLES, MAX_QUEUE_BYTES, crc32c, crcX25, keyFingerprint, parseKeys, parsePrimary } from "./bundles.js";
import { createMeshRouters } from "./router.js";
import { MeshStore, parseLink, parseReport } from "./store.js";

// Golden bundles written by Argo's Go encoder (tools/argo/fixtures_test.go).
const FIXTURES = path.resolve("tools/argo/testdata/bundles");
interface Manifest {
  bundles: Array<{ file: string; valid: boolean; id?: string; source?: string; dest?: string; createdMs?: number; seq?: number; lifetimeMs?: number }>;
  keys: Array<{ node: string; sign: string; kem_id: number; kem: string; fingerprint: string }>;
}
const manifest = JSON.parse(readFileSync(path.join(FIXTURES, "manifest.json"), "utf8")) as Manifest;
const fixture = (file: string) => readFileSync(path.join(FIXTURES, file));
const keyOf = (node: string) => manifest.keys.find((k) => k.node === node)!;
// Fixtures were created 2026-10-23 09:00 UTC with a 48 h lifetime.
const FIXTURE_NOW = new Date("2026-10-23T10:00:00Z");

test("CRC check values match the standard ones", () => {
  const msg = new TextEncoder().encode("123456789");
  assert.equal(crc32c(msg), 0xe3069283);
  assert.equal(crcX25(msg), 0x906e);
});

test("the hub parses Argo's bundles to the same ids, endpoints and times as Argo", () => {
  for (const f of manifest.bundles) {
    if (!f.valid) {
      assert.throws(() => parsePrimary(fixture(f.file)), /CRC/, f.file);
      continue;
    }
    const p = parsePrimary(fixture(f.file));
    assert.equal(p.id, f.id, f.file);
    assert.equal(p.source, f.source, f.file);
    assert.equal(p.dest, f.dest, f.file);
    assert.equal(p.createdMs, f.createdMs, f.file);
    assert.equal(p.lifetimeMs, f.lifetimeMs, f.file);
  }
  assert.throws(() => parsePrimary(Buffer.from([0x82, 0x01, 0x02])), /not a BPv7 bundle/);
  assert.throws(() => parsePrimary(fixture("file-chunk.bundle").subarray(0, 20)));
});

test("key fingerprints match `argo keys`, and only well-formed key sets are accepted", () => {
  for (const k of manifest.keys) {
    assert.equal(keyFingerprint(k), k.fingerprint);
    assert.ok(parseKeys(k));
  }
  const k = keyOf("judith");
  assert.equal(parseKeys({ ...k, kem_id: 0x20 }), null, "only the post-quantum hybrid KEM");
  assert.equal(parseKeys({ ...k, sign: k.sign.slice(8) }), null, "Ed25519 keys are 32 bytes");
  assert.equal(parseKeys({ ...k, kem: "not base64!" }), null);
});

test("link stability is range-checked; a bad window drops the whole block", () => {
  const w = { observedSec: 86400, availability: 0.843, outages: 24, downSec: 13565, mttrP50Sec: 180, mttrP95Sec: 3780, mtbfSec: 3034 };
  assert.deepEqual(parseLink({ d1: w, d7: { ...w, observedSec: 604800 } })?.d1, w);
  assert.equal(parseLink({ d1: w }), undefined);
  assert.equal(parseLink({ d1: { ...w, availability: 1.5 }, d7: w }), undefined);
  assert.equal(parseLink({ d1: { ...w, outages: -2 }, d7: w }), undefined);
  const notMeasured = { observedSec: 0, availability: -1, outages: 0, downSec: 0, mttrP50Sec: -1, mttrP95Sec: -1, mtbfSec: -1 };
  assert.ok(parseLink({ d1: notMeasured, d7: notMeasured }));
  const report = parseReport({ class: "OK", checkedAt: "2026-10-23T09:00:00Z", link: { d1: w, d7: w, extra: "dropped" } });
  assert.equal(JSON.stringify(report?.link).includes("extra"), false);
  // The tailnet answer after a switch: kept only when both the latency and the path are in range.
  assert.deepEqual(parseLink({ d1: w, d7: w, tailnetMs: 123, tailnetVia: "relay" }), { d1: w, d7: w, tailnetMs: 123, tailnetVia: "relay" });
  assert.deepEqual(parseLink({ d1: w, d7: w, tailnetMs: -1 }), { d1: w, d7: w }, "no answer: no tailnet fields");
  assert.deepEqual(parseLink({ d1: w, d7: w, tailnetMs: 12, tailnetVia: "DERP(sin)" }), { d1: w, d7: w }, "unknown path dropped");
  assert.deepEqual(parseLink({ d1: w, d7: w, tailnetMs: 70_000, tailnetVia: "direct" }), { d1: w, d7: w }, "latency out of range dropped");
});

test("the mailbox enforces source, destination, lifetime and dedup, and keeps tombstones", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauss-bundles-"));
  try {
    let now = FIXTURE_NOW;
    const store = new BundleStore(dir, () => now);
    const enrolled = (d: string) => d === "judith" || d === "ground-1";
    const chunk = fixture("file-chunk.bundle");
    const id = manifest.bundles.find((b) => b.file === "file-chunk.bundle")!.id!;

    assert.deepEqual(store.put("ground-1", chunk, enrolled), { ok: false, status: 403, error: "Bundle source is not this device" });
    assert.equal(store.put("judith", chunk, () => false).ok, false, "unknown destination");
    assert.equal(store.put("judith", fixture("bad-crc.bundle"), enrolled).ok, false);
    assert.deepEqual(store.put("judith", chunk, enrolled), { ok: true, status: 201, id, duplicate: false });
    assert.deepEqual(store.put("judith", chunk, enrolled), { ok: true, status: 200, id, duplicate: true });
    assert.equal(statSync(path.join(dir, "ground-1", `${id}.bundle`)).mode & 0o777, 0o600);

    assert.equal(store.list("judith").length, 0, "only the destination sees it");
    assert.deepEqual(store.list("ground-1").map((b) => [b.id, b.from]), [[id, "judith"]]);
    assert.equal(store.get("judith", id), null);
    assert.deepEqual(store.get("ground-1", id), chunk);
    assert.deepEqual(store.status("judith", [id]), { [id]: "queued" });
    assert.deepEqual(store.status("ground-1", [id]), { [id]: "unknown" }, "status is only for the sender");
    assert.equal(store.queueStats().get("ground-1")?.queued, 1);

    assert.equal(store.ack("judith", id), false);
    assert.equal(store.ack("ground-1", id), true);
    assert.deepEqual(store.status("judith", [id]), { [id]: "picked-up" });
    assert.deepEqual(store.put("judith", chunk, enrolled), { ok: true, status: 200, id, duplicate: true }, "a tombstone stops redelivery");

    // A restart reads the index back.
    const again = new BundleStore(dir, () => now);
    assert.deepEqual(again.status("judith", [id]), { [id]: "picked-up" });

    now = new Date("2026-10-26T00:00:00Z"); // past the 48 h lifetime
    again.sweep();
    assert.deepEqual(again.status("judith", [id]), { [id]: "unknown" });
    assert.equal(again.put("judith", chunk, enrolled).ok, false, "expired bundles are refused");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// FM-27: a destination's queue is capped by count and by bytes. Filling it with
// real uploads would need 512 MiB, so the queue is seeded through the index the
// store reads at start (only the index sizes count toward the cap).
function seededMailbox(count: number, sizeOf: (i: number) => number) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauss-bundles-quota-"));
  const queued = Array.from({ length: count }, (_, i) => ({
    id: `seed-${i}`,
    dest: "ground-1",
    from: "judith",
    size: sizeOf(i),
    receivedAt: "2026-10-23T09:10:00.000Z",
    expiresAt: "2026-10-24T00:00:00.000Z",
  }));
  writeFileSync(path.join(dir, "index.json"), JSON.stringify({ queued, taken: [] }));
  // 09:30: crc16.bundle has a 1 h lifetime from 09:00, so it is still live.
  return { dir, store: new BundleStore(dir, () => new Date("2026-10-23T09:30:00Z")) };
}
const FULL = { ok: false, status: 429, error: "Destination mailbox is full; retry later" };
const enrolledBoth = (d: string) => d === "judith" || d === "ground-1";
const idOf = (file: string) => manifest.bundles.find((b) => b.file === file)!.id!;

test("[FM-27] a destination's queue at 2048 bundles refuses more with 429 and keeps what it holds", () => {
  const { dir, store } = seededMailbox(MAX_QUEUE_BUNDLES - 1, () => 1);
  try {
    const small = fixture("crc16.bundle");
    assert.equal(store.put("judith", small, enrolledBoth).status, 201, "the last free slot is taken");
    assert.deepEqual(store.put("judith", fixture("file-chunk.bundle"), enrolledBoth), FULL);
    assert.equal(store.list("ground-1").length, MAX_QUEUE_BUNDLES, "nothing was dropped to make room");
    assert.equal(store.queueStats().get("ground-1")?.queued, MAX_QUEUE_BUNDLES);
    assert.deepEqual(store.get("ground-1", idOf("crc16.bundle")), small, "a queued bundle is still readable");
    assert.deepEqual(store.status("judith", [idOf("file-chunk.bundle")]), { [idOf("file-chunk.bundle")]: "unknown" }, "the refused one was not stored");
    assert.equal(store.put("ground-1", fixture("receipt.bundle"), enrolledBoth).status, 201, "another destination is unaffected");
    assert.equal(store.ack("ground-1", "seed-0"), true);
    assert.equal(store.put("judith", fixture("file-chunk.bundle"), enrolledBoth).status, 201, "accepted again once a slot drains");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[FM-27] a destination's queue at 512 MiB refuses a bundle that would pass it with 429 and keeps what it holds", () => {
  const small = fixture("crc16.bundle");
  const chunk = fixture("file-chunk.bundle");
  const room = 1000; // left after the small bundle: less than the chunk's size
  assert.ok(chunk.length > room);
  const seeds = 300; // far below the 2048 count cap: only bytes can refuse
  const seeded = MAX_QUEUE_BYTES - small.length - room;
  const each = Math.floor(seeded / seeds);
  const { dir, store } = seededMailbox(seeds, (i) => (i === 0 ? seeded - each * (seeds - 1) : each));
  try {
    assert.equal(store.put("judith", small, enrolledBoth).status, 201, "a bundle that still fits is accepted");
    assert.equal(store.queueStats().get("ground-1")?.bytes, MAX_QUEUE_BYTES - room);
    assert.deepEqual(store.put("judith", chunk, enrolledBoth), FULL);
    assert.equal(store.list("ground-1").length, seeds + 1, "nothing was dropped to make room");
    assert.equal(store.queueStats().get("ground-1")?.bytes, MAX_QUEUE_BYTES - room, "the refused bundle used no quota");
    assert.deepEqual(store.get("ground-1", idOf("crc16.bundle")), small, "a queued bundle is still readable");
    assert.equal(store.ack("ground-1", "seed-1"), true);
    assert.equal(store.put("judith", chunk, enrolledBoth).status, 201, "accepted again once bytes drain");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// VC-010: the per-destination quota alone lets one uploader fill many
// destinations and so the whole store. Small caps are injected so the test
// needs only a few KiB; the index is seeded as above.
function seededStore(queued: Array<{ id: string; dest: string; from: string; size: number }>, limits: ConstructorParameters<typeof BundleStore>[2]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauss-bundles-relay-"));
  const rows = queued.map((b) => ({ ...b, receivedAt: "2026-10-23T09:10:00.000Z", expiresAt: "2026-10-24T00:00:00.000Z" }));
  writeFileSync(path.join(dir, "index.json"), JSON.stringify({ queued: rows, taken: [] }));
  return { dir, store: new BundleStore(dir, () => new Date("2026-10-23T09:30:00Z"), limits) };
}
const UPLOADER_FULL = { ok: false, status: 429, error: "This device's relay quota is full; retry later" };
const STORE_FULL = { ok: false, status: 429, error: "Relay store is full; retry later" };
const enrolledThree = (d: string) => d === "judith" || d === "ground-1" || d === "ground-2";

test("[FM-27] one uploader that fills two destinations past its own byte cap is refused with 429 (VC-010)", () => {
  const small = fixture("crc16.bundle");
  const chunk = fixture("file-chunk.bundle");
  const room = 1000; // left for judith after the small bundle: less than the chunk
  assert.ok(chunk.length > room);
  const uploaderBytes = 10_000;
  const seeded = uploaderBytes - small.length - room;
  const half = Math.floor(seeded / 2);
  const { dir, store } = seededStore(
    [
      { id: "seed-a", dest: "ground-1", from: "judith", size: half },
      { id: "seed-b", dest: "ground-2", from: "judith", size: seeded - half },
    ],
    { uploaderBytes },
  );
  try {
    assert.equal(store.put("judith", small, enrolledThree).status, 201, "a bundle within judith's cap is accepted");
    assert.deepEqual(store.put("judith", chunk, enrolledThree), UPLOADER_FULL, "same 429 as a full destination mailbox");
    assert.equal(store.queueStats().get("ground-1")?.bytes, half + small.length, "the refused bundle used no quota");
    assert.deepEqual(store.status("judith", [idOf("file-chunk.bundle")]), { [idOf("file-chunk.bundle")]: "unknown" }, "the refused one was not stored");
    assert.equal(store.put("ground-1", fixture("receipt.bundle"), enrolledThree).status, 201, "another uploader is unaffected");
    assert.equal(store.ack("ground-2", "seed-b"), true);
    assert.equal(store.put("judith", chunk, enrolledThree).status, 201, "accepted again once judith's bytes drain");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[FM-27] the whole store at its total byte cap refuses any uploader with 429 (VC-010)", () => {
  const receipt = fixture("receipt.bundle");
  const chunk = fixture("file-chunk.bundle");
  const room = 1000; // left in the store after the receipt: less than the chunk
  assert.ok(chunk.length > room);
  const totalBytes = 20_000;
  const seeded = totalBytes - receipt.length - room;
  const half = Math.floor(seeded / 2);
  // Neither uploader is near its own cap (default 512 MiB): only the total can refuse.
  const { dir, store } = seededStore(
    [
      { id: "seed-a", dest: "ground-1", from: "judith", size: half },
      { id: "seed-b", dest: "judith", from: "ground-1", size: seeded - half },
    ],
    { totalBytes },
  );
  try {
    assert.equal(store.put("ground-1", receipt, enrolledThree).status, 201, "a bundle that still fits is accepted");
    assert.deepEqual(store.put("judith", chunk, enrolledThree), STORE_FULL, "same 429 as a full destination mailbox");
    assert.equal(store.list("ground-1").length, 1, "nothing was dropped to make room");
    assert.equal(store.queueStats().get("ground-1")?.bytes, half, "the refused bundle used no quota");
    assert.equal(store.ack("judith", "seed-b"), true);
    assert.equal(store.put("judith", chunk, enrolledThree).status, 201, "accepted again once the store drains");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withHub(fn: (base: string) => Promise<void>) {
  const mesh = createMeshRouters(new MeshStore(null), new BundleStore(null, () => FIXTURE_NOW));
  const app = express();
  app.use(express.json());
  app.use("/api/mesh", mesh.agent);
  app.use("/api", (req: AuthenticatedRequest, _res, next) => {
    const role = req.header("x-test-role") as AuthRole | undefined;
    if (role) req.auth = { userId: req.header("x-test-user") ?? `u-${role}`, email: null, role, rawRoles: [role], token: "t" };
    next();
  });
  app.use("/api/mesh", mesh.ui);
  const server = app.listen(0);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mesh`);
  } finally {
    server.close();
  }
}

const post = (body: unknown, token: string, type = "application/json") => ({
  method: "POST",
  headers: { "content-type": type, authorization: `Bearer ${token}` },
  body: type === "application/json" ? JSON.stringify(body) : (body as Buffer),
});

test("two devices exchange a sealed bundle and a receipt through the hub routes", async () => {
  await withHub(async (base) => {
    const enroll = async (name: string, user: string) => {
      const res = await fetch(`${base}/devices`, { method: "POST", headers: { "content-type": "application/json", "x-test-role": "staff", "x-test-user": user }, body: JSON.stringify({ name }) });
      return ((await res.json()) as { token: string }).token;
    };
    const judith = await enroll("judith", "u-josh");
    const ground = await enroll("ground-1", "u-ops");
    const auth = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });

    // Keys: first publish wins; the same again is fine; a different set is refused.
    assert.equal((await fetch(`${base}/keys`, post(keyOf("judith"), judith))).status, 201);
    assert.equal((await fetch(`${base}/keys`, post(keyOf("judith"), judith))).status, 200);
    assert.equal((await fetch(`${base}/keys`, post(keyOf("ground-1"), judith))).status, 400, "node must be the caller");
    const { node: _n, ...groundKeys } = keyOf("ground-1");
    assert.equal((await fetch(`${base}/keys`, post({ ...groundKeys, node: "judith" }, judith))).status, 409, "a different key set never replaces the first");
    assert.equal((await fetch(`${base}/keys`, post(groundKeys, ground))).status, 201);
    assert.equal((await fetch(`${base}/keys`, post(keyOf("judith"), ground))).status, 400);
    const dir = (await (await fetch(`${base}/directory`, auth(ground))).json()) as { keys: Array<{ node: string }> };
    assert.deepEqual(dir.keys.map((k) => k.node), ["ground-1", "judith"]);
    assert.equal((await fetch(`${base}/directory`)).status, 401);

    // judith → ground-1
    const chunk = fixture("file-chunk.bundle");
    const id = manifest.bundles.find((b) => b.file === "file-chunk.bundle")!.id!;
    assert.equal((await fetch(`${base}/bundles`, post(chunk, ground, "application/octet-stream"))).status, 403, "ground-1 can't upload judith's bundle");
    assert.equal((await fetch(`${base}/bundles`, post(chunk, judith, "application/octet-stream"))).status, 201);
    const list = (await (await fetch(`${base}/bundles`, auth(ground))).json()) as { bundles: Array<{ id: string; from: string }> };
    assert.deepEqual(list.bundles.map((b) => [b.id, b.from]), [[id, "judith"]]);
    assert.equal((await fetch(`${base}/bundles/${id}`, auth(judith))).status, 404, "only the destination downloads");
    const got = await fetch(`${base}/bundles/${id}`, auth(ground));
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), chunk);
    assert.equal((await fetch(`${base}/bundles/${id}`, { method: "DELETE", ...auth(ground) })).status, 204);
    const status = (await (await fetch(`${base}/bundles/status`, post({ ids: [id] }, judith))).json()) as { status: Record<string, string> };
    assert.equal(status.status[id], "picked-up");
    assert.equal((await fetch(`${base}/bundles/status`, post({ ids: ["../etc"] }, judith))).status, 400);

    // The relay column on /mesh shows counts only.
    await fetch(`${base}/bundles`, post(fixture("receipt.bundle"), ground, "application/octet-stream"));
    const devices = (await (await fetch(`${base}/devices`, { headers: { "x-test-role": "operator" } })).json()) as {
      devices: Array<{ name: string; relay: { queued: number }; keyFingerprint?: string }>;
    };
    const j = devices.devices.find((d) => d.name === "judith")!;
    assert.equal(j.relay.queued, 1);
    assert.equal(j.keyFingerprint, keyOf("judith").fingerprint);
    assert.equal(JSON.stringify(devices).includes(keyOf("judith").kem), false, "public keys stay off the page; fingerprints are enough");

    // Revoking a device drops its mailbox and what it sent.
    assert.equal((await fetch(`${base}/devices/judith`, { method: "DELETE", headers: { "x-test-role": "admin" } })).status, 204);
    assert.equal((await fetch(`${base}/bundles`, auth(judith))).status, 401);
  });
});

test("an expired bundle is never served or acked, even before list() sweeps (bug sweep 2026-12-09 #7)", () => {
  let now = FIXTURE_NOW;
  const store = new BundleStore(null, () => now);
  const enrolled = (d: string) => d === "judith" || d === "ground-1";
  const chunk = fixture("file-chunk.bundle");
  const id = manifest.bundles.find((b) => b.file === "file-chunk.bundle")!.id!;
  assert.equal(store.put("judith", chunk, enrolled).ok, true);
  assert.deepEqual(store.get("ground-1", id), chunk);
  now = new Date(FIXTURE_NOW.getTime() + 72 * 3_600_000); // past the 48 h lifetime
  assert.equal(store.get("ground-1", id), null);
  assert.equal(store.ack("ground-1", id), false);
});

test("a corrupt or wrongly shaped relay index is set aside and the store starts empty (GAU-335)", () => {
  const q = { id: "a".repeat(32), dest: "ground-1", from: "judith", size: 10, receivedAt: "2026-10-23T09:00:00Z", expiresAt: "2026-10-25T09:00:00Z" };
  const bad: Record<string, string> = {
    "cut short": '{"queued":[',
    empty: "",
    null: "null",
    "no taken": JSON.stringify({ queued: [] }),
    "queued not a list": JSON.stringify({ queued: {}, taken: [] }),
    "dest escapes the folder": JSON.stringify({ queued: [{ ...q, dest: "../../etc" }], taken: [] }),
    "id escapes the folder": JSON.stringify({ queued: [{ ...q, id: "../x" }], taken: [] }),
    "negative size": JSON.stringify({ queued: [{ ...q, size: -1 }], taken: [] }),
    "bad date": JSON.stringify({ queued: [], taken: [{ id: q.id, from: "judith", takenAt: q.receivedAt, expiresAt: "never" }] }),
  };
  for (const [name, text] of Object.entries(bad)) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gauss-index-"));
    try {
      writeFileSync(path.join(dir, "index.json"), text);
      const store = new BundleStore(dir, () => FIXTURE_NOW);
      assert.deepEqual(store.list("ground-1"), [], name);
      const aside = readdirSync(dir).filter((f) => f.startsWith("index.json.corrupt-"));
      assert.equal(aside.length, 1, `${name}: kept for inspection`);
      assert.equal(readFileSync(path.join(dir, aside[0]), "utf8"), text);
      assert.equal(store.put("judith", fixture("file-chunk.bundle"), () => true).ok, true, `${name}: still accepts bundles`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a valid relay index survives a restart (GAU-335)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gauss-index-"));
  try {
    assert.equal(new BundleStore(dir, () => FIXTURE_NOW).put("judith", fixture("file-chunk.bundle"), () => true).ok, true);
    assert.equal(new BundleStore(dir, () => FIXTURE_NOW).list("ground-1").length, 1);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes("corrupt")), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
