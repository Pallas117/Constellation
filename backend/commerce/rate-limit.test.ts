import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import express from "express";
import { PLANS, type Plan, type PlanLimits } from "./plans.js";
import { createDataApiRouter, type DataProvider } from "./routers.js";
import { CommerceStore } from "./store.js";
import { ALL_SCOPES } from "./test-keys.js";

// GAU-296: the per-key minute limit lives in commerce.db, so a restart or a second process can't reset it.
const LIMIT = 3;
const plans: Record<Plan, PlanLimits> = { ...PLANS, pilot: { ...PLANS.pilot, requestsPerMinute: LIMIT } };
const T0 = Date.parse("2026-12-15T08:00:20Z");
let served = 0;
const data: DataProvider = {
  latest: async () => null,
  history: async () => ({ source: "memory", points: [] }),
  sources: () => {
    served += 1;
    return [];
  },
};

/** Serves one store on its own app, as a separate backend process would. */
async function serve(store: CommerceStore, clock: { t: number }) {
  const app = express();
  app.use("/api/v1", createDataApiRouter(store, data, () => new Date(clock.t), plans));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/data/sources/status`;
  return { get: (key: string) => fetch(url, { headers: { authorization: `Bearer ${key}` } }), close: () => server.close() };
}

async function withFile(fn: (file: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-rate-"));
  try {
    await fn(path.join(dir, "commerce.db"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const newKey = (store: CommerceStore, org = "xOrbita") => store.createKey(store.createOrg(org, "pilot").id, "k", "u", ALL_SCOPES).key;

test("rate limit: two servers on one database share the per-key minute window", async () => {
  await withFile(async (file) => {
    const clock = { t: T0 };
    const [a, b] = [new CommerceStore(file), new CommerceStore(file)];
    const [one, two] = [await serve(a, clock), await serve(b, clock)];
    try {
      const key = newKey(a);
      const statuses = [];
      for (const s of [one, two, one, two, one]) statuses.push((await s.get(key)).status);
      assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
    } finally {
      one.close();
      two.close();
    }
  });
});

test("rate limit: the window survives a restart, then resets after a minute", async () => {
  await withFile(async (file) => {
    const clock = { t: T0 };
    const before = new CommerceStore(file);
    const key = newKey(before);
    const first = await serve(before, clock);
    try {
      for (let i = 0; i < LIMIT; i += 1) assert.equal((await first.get(key)).status, 200);
    } finally {
      first.close();
    }

    const second = await serve(new CommerceStore(file), clock);
    try {
      clock.t = T0 + 59_999;
      const refused = await second.get(key);
      assert.equal(refused.status, 429);
      assert.equal(refused.headers.get("retry-after"), "1");
      clock.t = T0 + 60_000;
      assert.equal((await second.get(key)).status, 200);
    } finally {
      second.close();
    }
  });
});

test("rate limit: one key at its limit does not slow another", async () => {
  const store = new CommerceStore(":memory:");
  const api = await serve(store, { t: T0 });
  try {
    const [a, b] = [newKey(store, "A"), newKey(store, "B")];
    for (let i = 0; i <= LIMIT; i += 1) await api.get(a);
    assert.equal((await api.get(a)).status, 429);
    assert.equal((await api.get(b)).status, 200);
  } finally {
    api.close();
  }
});

test("rate limit: a limiter that cannot count fails closed with 503", async () => {
  const store = new CommerceStore(":memory:");
  const key = newKey(store);
  store.countMinute = () => {
    throw new Error("SQLITE_BUSY: /private/path/commerce.db");
  };
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  const api = await serve(store, { t: T0 });
  const before = served;
  try {
    const res = await api.get(key);
    assert.equal(res.status, 503);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.ok(!(await res.text()).includes("SQLITE"), "the cause goes to the log, not the caller");
    assert.equal(served, before, "the route did not run");
    assert.ok(lines.some((l) => l.includes("SQLITE_BUSY")));
    assert.ok(!lines.join("\n").includes(key));
  } finally {
    console.error = original;
    api.close();
  }
});

test("rate limit: the table holds one row per key however many requests arrive", async () => {
  await withFile(async (file) => {
    const store = new CommerceStore(file);
    const org = store.createOrg("xOrbita", "pilot");
    const id = store.createKey(org.id, "k", "u", ALL_SCOPES).info.id;
    for (let minute = 0; minute < 50; minute += 1) store.countMinute(id, new Date(T0 + minute * 60_000));
    const db = new Database(file, { readonly: true });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM rate_windows").get() as { n: number }).n, 1);
    db.close();
  });
});

test("rate limit: a small clock difference between servers does not reset the window; a large step back does", () => {
  const store = new CommerceStore(":memory:");
  const id = store.createKey(store.createOrg("xOrbita", "pilot").id, "k", "u", ALL_SCOPES).info.id;
  assert.equal(store.countMinute(id, new Date(T0)).count, 1);
  assert.equal(store.countMinute(id, new Date(T0 - 500)).count, 2, "the other server's clock is 0.5 s behind");
  assert.equal(store.countMinute(id, new Date(T0 - 3_600_000)).count, 1, "a corrected clock can't lock a key out for an hour");
  assert.equal(store.countMinute(id, new Date(T0 - 3_600_000)).count, 2, "and counting carries on from the corrected time");
});
