import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import express, { type Router } from "express";
import type { AuthenticatedRequest } from "../auth.js";
import { DATA_API_SCOPES, GRANTABLE_SCOPES, KEY_SCOPES, MAX_KEY_DAYS, type KeyScope } from "./key-scopes.js";
import { createDataApiRouter, createOrgRouter, type DataProvider } from "./routers.js";
import { CommerceStore, type ApiKeyInfo } from "./store.js";

// GAU-296: organisation API keys expire and carry least-privilege scopes.
const T0 = Date.parse("2026-12-15T08:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const data: DataProvider = {
  latest: async () => ({ kp: 3 }),
  history: async () => ({ source: "memory", points: [] }),
  sources: () => [],
};

/** Every route the data API registers, as "GET /data/…". */
function registeredRoutes(): string[] {
  const router: Router = createDataApiRouter({} as CommerceStore, data);
  return (router.stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>).flatMap((layer) =>
    layer.route ? Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${layer.route!.path}`) : [],
  );
}

async function withApi(
  fn: (call: (route: string, key: string) => Promise<Response>, store: CommerceStore, clock: { t: number }, base: string) => Promise<void>,
  store = new CommerceStore(":memory:"),
) {
  const clock = { t: T0 };
  const app = express();
  app.use(express.json());
  app.use("/api/v1", createDataApiRouter(store, data, () => new Date(clock.t)));
  app.use("/api/orgs", (req: AuthenticatedRequest, _res, next) => {
    req.auth = { userId: "alice", email: null, role: "user", rawRoles: ["user"], token: "t" };
    next();
  });
  app.use("/api/orgs", createOrgRouter(store));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const call = (route: string, key: string) => {
    const [method, p] = route.split(" ");
    return fetch(`${base}/v1${p}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
  };
  try {
    await fn(call, store, clock, base);
  } finally {
    server.close();
  }
}

/** A commerce.db as it was before GAU-296 (no expiry, no scopes), holding one key. */
function legacyDb(): { file: string; key: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-keys-"));
  const file = path.join(dir, "commerce.db");
  // Make a valid key with the current store, then put the table back to its old shape.
  const now = new CommerceStore(file);
  const { key } = now.createKey(now.createOrg("Legacy Co", "pilot").id, "old", "u", { scopes: ["data:read"], expiresInDays: 1 });
  const db = new Database(file);
  db.exec("ALTER TABLE api_keys DROP COLUMN expires_at; ALTER TABLE api_keys DROP COLUMN scopes;");
  db.close();
  return { file, key, dir };
}

test("api keys: a key cannot be created without an expiry or with an unknown scope", async () => {
  const store = new CommerceStore(":memory:");
  const org = store.createOrg("xOrbita", "pilot");
  const make = (options: unknown) => () => store.createKey(org.id, "k", "u", options as { scopes: KeyScope[]; expiresInDays: number });
  for (const bad of [
    undefined,
    {},
    { scopes: ["data:read"] },
    { scopes: ["data:read"], expiresInDays: 0 },
    { scopes: ["data:read"], expiresInDays: 1.5 },
    { scopes: ["data:read"], expiresInDays: "90" },
    { scopes: ["data:read"], expiresInDays: MAX_KEY_DAYS + 1 },
    { scopes: ["data:read"], expiresInDays: Number.POSITIVE_INFINITY },
    { expiresInDays: 90 },
    { scopes: [], expiresInDays: 90 },
    { scopes: "data:read", expiresInDays: 90 },
    { scopes: ["admin"], expiresInDays: 90 },
    { scopes: ["data:read", "admin"], expiresInDays: 90 },
    // Known but reserved: no route uses it, so a key made today must not gain write access when one does (GAU-298).
    { scopes: ["ingest:write"], expiresInDays: 90 },
    { scopes: ["data:read", "ingest:write"], expiresInDays: 90 },
  ]) {
    assert.throws(make(bad), /expiresInDays|scopes/, JSON.stringify(bad));
  }
  assert.equal(store.listKeys(org.id).length, 0, "nothing was stored");

  await withApi(async (_call, s, _clock, base) => {
    const o = s.createOrg("Route Co", "pilot");
    s.addMember(o.id, "alice");
    const post = (body: unknown) => fetch(`${base}/orgs/${o.id}/keys`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const bad of [{ name: "ci" }, { name: "ci", scopes: ["data:read"] }, { name: "ci", scopes: ["admin"], expiresInDays: 90 }, { name: "ci", scopes: ["ingest:write"], expiresInDays: 90 }]) {
      const res = await post(bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.match(((await res.json()) as { error: string }).error, /expiresInDays|scopes/);
    }
    const ok = await post({ name: "ci", scopes: ["records:read", "records:read"], expiresInDays: 90 });
    assert.equal(ok.status, 201);
    const { info } = (await ok.json()) as { info: ApiKeyInfo };
    assert.deepEqual(info.scopes, ["records:read"]);
    assert.equal(Date.parse(info.expiresAt!) - Date.parse(info.createdAt), 90 * DAY);
    assert.deepEqual(s.listKeys(o.id)[0], info, "the list shows the same expiry and scopes");
  });
});

test("api keys: an expired key is refused with 401 on every /api/v1 route", async () => {
  await withApi(async (call, store, clock) => {
    const org = store.createOrg("xOrbita", "pilot");
    const { key } = store.createKey(org.id, "k", "u", { scopes: [...GRANTABLE_SCOPES], expiresInDays: 1 }, new Date(T0));
    clock.t = T0 + DAY - 1;
    for (const route of registeredRoutes()) assert.notEqual((await call(route, key)).status, 401, `${route} just before expiry`);
    clock.t = T0 + DAY;
    for (const route of registeredRoutes()) assert.equal((await call(route, key)).status, 401, `${route} at expiry`);
  });
});

test("api keys: a revoked key is refused on the next request", async () => {
  await withApi(async (call, store) => {
    const org = store.createOrg("xOrbita", "pilot");
    const { key, info } = store.createKey(org.id, "k", "u", { scopes: ["data:read"], expiresInDays: 30 });
    assert.equal((await call("GET /data/sources/status", key)).status, 200);
    store.revokeKey(org.id, info.id);
    assert.equal((await call("GET /data/sources/status", key)).status, 401);
  });
});

test("api keys: deny by default, every /api/v1 route names a known scope", () => {
  const routes = registeredRoutes();
  assert.ok(routes.length >= 4);
  assert.deepEqual(Object.keys(DATA_API_SCOPES).sort(), [...routes].sort(), "DATA_API_SCOPES lists exactly the registered routes");
  for (const scope of Object.values(DATA_API_SCOPES)) assert.ok((KEY_SCOPES as readonly string[]).includes(scope), scope);
});

test("api keys: a route missing from the scope table is refused before its handler runs", async () => {
  const store = new CommerceStore(":memory:");
  const { key } = store.createKey(store.createOrg("xOrbita", "pilot").id, "k", "u", { scopes: [...GRANTABLE_SCOPES], expiresInDays: 30 });
  const router = createDataApiRouter(store, data);
  let ran = false;
  router.get("/data/new-route", (_req, res) => {
    ran = true;
    res.json({});
  });
  const app = express();
  app.use("/api/v1", router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/data/new-route`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 403);
    assert.equal(ran, false);
  } finally {
    server.close();
  }
});

test("api keys: each route refuses a key that has every scope except the one it needs", async () => {
  await withApi(async (call, store) => {
    const org = store.createOrg("xOrbita", "pilot");
    for (const [route, needed] of Object.entries(DATA_API_SCOPES)) {
      const without = store.createKey(org.id, "without", "u", { scopes: GRANTABLE_SCOPES.filter((s) => s !== needed), expiresInDays: 30 }).key;
      const only = store.createKey(org.id, "only", "u", { scopes: [needed], expiresInDays: 30 }).key;
      const refused = await call(route, without);
      assert.equal(refused.status, 403, `${route} without ${needed}`);
      const { error } = (await refused.json()) as { error: string };
      assert.ok(error.includes(needed), "the refusal names the missing scope");
      assert.ok(!error.includes("gk_"), "and never the key");
      assert.notEqual((await call(route, only)).status, 403, `${route} with only ${needed}`);
    }
  });
});

test("api keys: HEAD, a trailing slash and upper case need the same scope as the route they reach", async () => {
  await withApi(async (call, store) => {
    const org = store.createOrg("xOrbita", "pilot");
    const wrong = store.createKey(org.id, "wrong", "u", { scopes: ["records:read"], expiresInDays: 30 }).key;
    const right = store.createKey(org.id, "right", "u", { scopes: ["data:read"], expiresInDays: 30 }).key;
    for (const route of ["HEAD /data/sources/status", "GET /data/sources/status/", "GET /DATA/Sources/Status"]) {
      assert.equal((await call(route, wrong)).status, 403, route);
      assert.equal((await call(route, right)).status, 200, route);
    }
  });
});

test("api keys: keys made before expiry and scopes keep working with read scopes and no cut-off", async () => {
  const { file, key, dir } = legacyDb();
  try {
    const store = new CommerceStore(file);
    const resolved = store.resolveKey(key, new Date(T0 + 3650 * DAY));
    assert.deepEqual(resolved?.scopes, ["data:read", "records:read"], "what old keys could already do; never ingest:write");
    const [info] = store.listKeys(resolved!.org.id);
    assert.equal(info.expiresAt, null);
    assert.equal(new CommerceStore(file).resolveKey(key)?.org.name, "Legacy Co", "opening the file again changes nothing");
    assert.equal(store.revokeKey(resolved!.org.id, info.id), true);
    assert.equal(store.resolveKey(key), undefined, "an old key can still be revoked");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("api keys: the plain key is never stored or logged", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-keys-"));
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const m of Object.keys(original) as Array<keyof typeof original>) console[m] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    const file = path.join(dir, "commerce.db");
    await withApi(async (call, store, clock) => {
      const { key } = store.createKey(store.createOrg("xOrbita", "pilot").id, "k", "u", { scopes: ["data:read"], expiresInDays: 1 }, new Date(T0));
      await call("GET /data/sources/status", key);
      await call("POST /data/trust/records", key);
      clock.t = T0 + 2 * DAY;
      const expired = await (await call("GET /data/sources/status", key)).text();
      assert.ok(!expired.includes(key));
      const secret = key.slice(12);
      for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f)).includes(secret), `${f} does not hold the key`);
      assert.ok(!lines.join("\n").includes(secret));
    }, new CommerceStore(file));
  } finally {
    Object.assign(console, original);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("api keys: the admin command lists only active keys with no expiry, with their last use and never the key", () => {
  const { file, key, dir } = legacyDb();
  const run = () =>
    execFileSync(process.execPath, ["--import", "tsx", "backend/scripts/org.ts", "keys-no-expiry"], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, COMMERCE_DB_PATH: file },
    });
  try {
    const store = new CommerceStore(file);
    const old = store.resolveKey(key)!;
    const legacy = store.listKeys(old.org.id)[0];
    const dated = store.createKey(old.org.id, "has an expiry", "u", { scopes: ["data:read"], expiresInDays: 30 });
    assert.deepEqual(store.keysWithoutExpiry().map((k) => [k.orgName, k.id, k.lastUsedAt]), [["Legacy Co", legacy.id, null]]);

    const before = run();
    for (const want of ["Legacy Co", old.org.id, "old", legacy.prefix, legacy.id, legacy.createdAt.slice(0, 10), "never used"]) assert.ok(before.includes(want), want);
    assert.ok(!before.includes("has an expiry") && !before.includes(dated.info.prefix));

    store.recordUse(legacy.id, "/data/sources/status", new Date("2026-12-14T09:30:00Z"));
    const after = run();
    assert.ok(after.includes("last used 2026-12-14 09:30 UTC"));
    const stored = new Database(file, { readonly: true });
    const { key_hash } = stored.prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(legacy.id) as { key_hash: string };
    stored.close();
    for (const out of [before, after]) assert.ok(!out.includes(key.slice(12)) && !out.includes(key_hash), "neither the key nor its hash is printed");

    store.revokeKey(old.org.id, legacy.id);
    assert.deepEqual(store.keysWithoutExpiry(), []);
    assert.match(run(), /Every active key has an expiry/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("api keys: a key name cannot put control characters on the admin's terminal", () => {
  const { file, key, dir } = legacyDb();
  try {
    const db = new Database(file);
    db.prepare("UPDATE api_keys SET name = ?").run("a\u001b[2Jb\nfake line\u009bc\u202ed");
    db.close();
    assert.ok(new CommerceStore(file).resolveKey(key));
    const out = execFileSync(process.execPath, ["--import", "tsx", "backend/scripts/org.ts", "keys-no-expiry"], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, COMMERCE_DB_PATH: file },
    });
    assert.ok(!/[\p{Cc}\p{Cf}]/u.test(out.replaceAll("\n", "")), JSON.stringify(out));
    assert.ok(!out.split("\n").some((l) => l.startsWith("fake line")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
