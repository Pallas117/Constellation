import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { ArchiveProvider, ArchiveWindow } from "../trust/archive-history.js";
import { EnvironmentHistory } from "../trust/environment.js";
import { ReplayBusy } from "../trust/replay-queue.js";
import type { CanonicalSpaceWeatherPoint } from "../types.js";
import type { KeyScope } from "./key-scopes.js";
import { MAX_INGEST_ROWS, MAX_MAPPING_BYTES, type IngestResult } from "./log-ingest.js";
import { ORG_CAPS, OrgStorage, type OrgCaps } from "./org-storage.js";
import { PLANS, type Plan, type PlanLimits } from "./plans.js";
import { createDataApiRouter, type DataProvider } from "./routers.js";
import { CommerceStore, type Org } from "./store.js";

// GAU-298: a pilot sends its inference log to the API and gets scored records back.
const NOW = Date.parse("2026-12-16T03:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const reading = (label: string) => ({ level: 0, label, basis: "quiet", observedAt: iso(NOW - 3_600_000) });
const quiet = {
  timestamp: iso(NOW - 30_000),
  observedAt: iso(NOW - 90_000),
  alerts: { stormTier: "quiet", reason: "", radiation: reading("S0"), geomagnetic: reading("G0"), radioBlackout: reading("R0") },
  particles: { protons: null, electrons: null },
  indices: { kp: 1.67, dst: -12, dstMethod: "measured", dstDerivedFrom: [], kpKind: "planetary-3h", kpObservedAt: iso(NOW - 3_600_000), dstObservedAt: iso(NOW - 3_600_000) },
  quality: { outlier: false, stale: false, interpolated: false, extrapolated: false, lowConfidence: false, tier: 0 },
  senseChecks: [],
} as unknown as CanonicalSpaceWeatherPoint;

const MAPPING = { schema: "gauss.log-mapping/0.1", id: "acme", version: "1", format: "csv", timeFormat: "iso", columns: { time: "t", spacecraftId: "sat", modelId: "model", output: "out" } };
const csv = (...rows: string[]) => ["t,sat,model,out", ...rows].join("\n") + "\n";
const row = (i: number, sat = "SECRET-SAT-9") => `${iso(NOW - 20_000 + i)},${sat},atlas,clear`;
const LOG = csv(row(0), row(1));

interface Bench {
  store: CommerceStore;
  storage: OrgStorage;
  root: string;
  org: (name: string, scopes?: KeyScope[]) => { org: Org; key: string };
  post: (key: string, body: unknown) => Promise<Response>;
  get: (key: string, id: string) => Promise<Response>;
}

async function bench(fn: (b: Bench) => Promise<void>, o: { caps?: Partial<OrgCaps>; plan?: Partial<PlanLimits>; data?: Partial<DataProvider> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-ingest-"));
  const root = path.join(dir, "orgs");
  const store = new CommerceStore(path.join(dir, "commerce.db"));
  const storage = new OrgStorage(root, { ...ORG_CAPS, ...o.caps });
  const plans: Record<Plan, PlanLimits> = { ...PLANS, pilot: { ...PLANS.pilot, ...o.plan } };
  const data: DataProvider = {
    latest: async () => null,
    history: async () => ({ source: "memory", points: [] }),
    sources: () => [],
    environment: () => new EnvironmentHistory([quiet], "live feed"),
    orgStorage: storage,
    ...o.data,
  };
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/api/v1", createDataApiRouter(store, data, () => new Date(NOW), plans));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/data/trust/ingest`;
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  try {
    await fn({
      store,
      storage,
      root,
      org: (name, scopes = ["ingest:write"]) => {
        const { id } = store.createOrg(name, "pilot");
        store.setEndDate(id, "2027-01-31");
        return { org: store.getOrg(id)!, key: store.createKey(id, "k", "u", { scopes, expiresInDays: 30 }, new Date(NOW)).key };
      },
      post: (key, body) => fetch(url, { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify(body) }),
      get: (key, id) => fetch(`${url}/${id}`, { headers: auth(key) }),
    });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface Result {
  data: { id: string; file: { rows: number; sha256: string }; scored: number; rejected: Array<{ row: number; errors: string[] }>; records: Array<{ recordId: string; inference: { spacecraftId: string } }> };
}
const json = async (res: Response) => (await res.json()) as Result;
const uploads = (b: Bench, org: Org) => b.storage.forOrg(org).list().length;

test("log ingest: a log with a mapping is stored, scored, metered once and can be read back", async () => {
  await bench(async (b) => {
    const { org, key } = b.org("A");
    const res = await b.post(key, { log: LOG, mapping: MAPPING });
    assert.equal(res.status, 200, await res.clone().text());
    const { data } = await json(res);
    assert.equal(data.scored, 2);
    assert.equal(data.file.rows, 2);
    assert.deepEqual(data.rejected, []);
    assert.equal(data.records[0].inference.spacecraftId, "SECRET-SAT-9");
    assert.equal(b.storage.forOrg(org).readUpload(data.id)?.toString(), LOG, "the stored log is the bytes that were sent");
    assert.deepEqual(b.store.trustUsage(org.id, "2026-12", "2026-12"), [{ month: "2026-12", spacecraftId: "SECRET-SAT-9", records: 2 }]);
    assert.equal(b.store.orgPointsOn(org.id, "2026-12-16"), 2);
    const again = await b.get(key, data.id);
    assert.equal(again.status, 200);
    assert.deepEqual((await json(again)).data, data);
    assert.equal(b.store.trustUsage(org.id, "2026-12", "2026-12")[0].records, 2, "reading back is not invoiced again");
  });
});

test("log ingest: the built-in Jetson and the Yamcs mappings work through the API", async () => {
  await bench(async (b) => {
    const { key } = b.org("A");
    const fixture = (f: string) => fs.readFileSync(new URL(`../trust/fixtures/${f}`, import.meta.url), "utf8");
    const jetson = await json(await b.post(key, { log: fixture("jetson-orin-inferences.jsonl"), mappingId: "jetson-orin-jsonl" }));
    const yamcs = await json(await b.post(key, { log: fixture("yamcs-synthetic-inferences.csv"), mapping: JSON.parse(fixture("yamcs-synthetic-mapping.json")) }));
    for (const { data } of [jetson, yamcs]) {
      assert.ok(data.file.rows > 0);
      assert.equal(data.scored, 0, "the samples are older than the plan's lookback");
      assert.equal(data.rejected.length, data.file.rows, "and every row says why");
      assert.ok(data.rejected.some((r) => /older than this plan's lookback/.test(r.errors[0])));
    }
  });
});

test("log ingest: only ingest:write reaches it; keys made before expiry existed, and read keys, do not", async () => {
  await bench(async (b) => {
    const { key } = b.org("A");
    const { data } = await json(await b.post(key, { log: LOG, mapping: MAPPING }));
    const reader = b.org("B", ["data:read", "records:read"]).key;
    assert.equal((await b.post(reader, { log: LOG, mapping: MAPPING })).status, 403);
    assert.equal((await b.get(reader, data.id)).status, 403);
    assert.equal((await b.post("gk_00000000_" + "x".repeat(43), {})).status, 401);
  });
});

test("log ingest: one organisation can't read, list or write into another's uploads, whatever the request says", async () => {
  await bench(async (b) => {
    const [a, o] = [b.org("A"), b.org("B")];
    const { data } = await json(await b.post(a.key, { log: LOG, mapping: MAPPING }));
    for (const id of [data.id, data.id.toUpperCase(), `..%2F..%2F${a.org.id}%2Fingests%2F${data.id}`, "..%2F", "%00"]) {
      const res = await b.get(o.key, id);
      assert.ok([400, 404].includes(res.status), `${id}: ${res.status}`);
      assert.ok(!(await res.text()).includes("SECRET-SAT-9"));
    }
    const sneaky = await b.post(o.key, { log: LOG, mapping: MAPPING, orgId: a.org.id, org: a.org.id, organisation: a.org.id });
    assert.equal(sneaky.status, 200);
    assert.deepEqual([uploads(b, a.org), uploads(b, o.org)], [1, 1], "it went to the key's own organisation");
    assert.equal(b.store.trustUsage(a.org.id, "2026-12", "2026-12")[0].records, 2, "and to its own invoice");
  });
});

test("log ingest: a bad body, mapping or file is refused with a reason and nothing is stored or metered", async () => {
  await bench(async (b) => {
    const { org, key } = b.org("A");
    const cases: Array<[unknown, number, RegExp]> = [
      [{}, 400, /log/],
      [[], 400, /log/],
      [{ log: "", mapping: MAPPING }, 400, /log/],
      [{ log: { a: 1 }, mapping: MAPPING }, 400, /log/],
      [{ log: LOG }, 400, /mapping/],
      [{ log: LOG, mapping: MAPPING, mappingId: "generic-csv" }, 400, /mapping/],
      [{ log: LOG, mappingId: "../../secrets" }, 400, /mappingId/],
      [{ log: LOG, mapping: null }, 400, /mapping/],
      [{ log: LOG, mapping: [] }, 400, /Mapping not usable/],
      [{ log: LOG, mapping: { ...MAPPING, columns: null } }, 400, /Mapping not usable/],
      [{ log: LOG, mapping: { ...MAPPING, id: "x".repeat(129) } }, 400, /128/],
      [{ log: LOG, mapping: { ...MAPPING, version: "x".repeat(129) } }, 400, /128/],
      [{ log: LOG, mapping: { ...MAPPING, note: "x".repeat(MAX_MAPPING_BYTES) } }, 400, /mapping/],
      [{ log: LOG, mapping: { ...MAPPING, columns: { ...MAPPING.columns, output: "nope" } } }, 400, /no column .*nope/],
      [{ log: 't,sat\n"open', mapping: MAPPING }, 400, /never closes/],
      [{ log: "t,sat,model,out\n", mapping: MAPPING }, 400, /no rows/],
      [{ log: csv(...Array.from({ length: MAX_INGEST_ROWS + 1 }, (_, i) => row(i))), mapping: MAPPING }, 400, new RegExp(`${MAX_INGEST_ROWS} rows`)],
      [{ log: "é".repeat(ORG_CAPS.uploadBytes / 2 + 1), mapping: MAPPING }, 413, /over/],
    ];
    for (const [body, status, want] of cases) {
      const res = await b.post(key, body);
      const text = await res.text();
      assert.equal(res.status, status, `${JSON.stringify(body).slice(0, 120)}: ${text.slice(0, 200)}`);
      assert.match(text, want);
      assert.ok(!text.includes(b.root));
    }
    assert.equal(uploads(b, org), 0);
    assert.deepEqual(b.store.trustUsage(org.id, "2026-12", "2026-12"), []);
  });
});

test("log ingest: rows that can't be scored come back with their reasons beside the scored ones", async () => {
  await bench(async (b) => {
    const { key } = b.org("A");
    const { data } = await json(await b.post(key, { log: csv(`${iso(NOW - 25 * 3_600_000)},s,m,x`, "not-a-time,s,m,x", row(0), row(0)), mapping: MAPPING }));
    assert.equal(data.scored, 1);
    assert.deepEqual(data.rejected.map((r) => r.row), [1, 2, 4], "in file order");
    assert.match(data.rejected[0].errors[0], /older than this plan's lookback/);
    assert.match(data.rejected[2].errors[0], /duplicate of row 3/);
  });
});

test("log ingest: an organisation with no end date, or at its storage cap, is refused and another is not", async () => {
  await bench(async (b) => {
    const [a, o] = [b.org("A"), b.org("B")];
    const noEnd = b.store.createOrg("No end", "pilot");
    const noEndKey = b.store.createKey(noEnd.id, "k", "u", { scopes: ["ingest:write"], expiresInDays: 30 }, new Date(NOW)).key;
    assert.equal((await b.post(noEndKey, { log: LOG, mapping: MAPPING })).status, 409);
    assert.equal((await b.post(a.key, { log: LOG, mapping: MAPPING })).status, 200);
    const full = await b.post(a.key, { log: LOG, mapping: MAPPING });
    assert.equal(full.status, 409);
    assert.match(await full.text(), /already has 1 uploads/);
    assert.equal((await b.post(o.key, { log: LOG, mapping: MAPPING })).status, 200);
    assert.equal(b.store.trustUsage(a.org.id, "2026-12", "2026-12")[0].records, 2, "the refused upload was not invoiced");
  }, { caps: { uploads: 1 } });
});

test("log ingest: a log with more rows than today's data budget is refused before anything is stored", async () => {
  await bench(async (b) => {
    const { org, key } = b.org("A");
    const res = await b.post(key, { log: LOG, mapping: MAPPING });
    assert.equal(res.status, 429);
    assert.equal(uploads(b, org), 0);
    assert.deepEqual(b.store.trustUsage(org.id, "2026-12", "2026-12"), []);
  }, { plan: { pointsPerDay: 1 } });
});

test("log ingest: if the results or the usage log can't be written, nothing is issued and no upload is left", async () => {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await bench(async (b) => {
      const { org, key } = b.org("A");
      const record = b.store.recordTrustIssued.bind(b.store);
      b.store.recordTrustIssued = () => {
        throw new Error("SQLITE_FULL");
      };
      const res = await b.post(key, { log: LOG, mapping: MAPPING });
      assert.equal(res.status, 500);
      assert.ok(!(await res.text()).includes("SQLITE"));
      assert.equal(uploads(b, org), 0);
      b.store.recordTrustIssued = record;
      assert.equal((await b.post(key, { log: LOG, mapping: MAPPING })).status, 200, "a retry works");
    });
    await bench(async (b) => {
      const { org, key } = b.org("A");
      const res = await b.post(key, { log: LOG, mapping: MAPPING });
      assert.equal(res.status, 409, "the records don't fit beside the log");
      assert.equal(uploads(b, org), 0);
      assert.deepEqual(b.store.trustUsage(org.id, "2026-12", "2026-12"), []);
    }, { caps: { totalBytes: 2_000 } });
  } finally {
    console.error = original;
  }
  assert.ok(!lines.join("\n").includes("SECRET-SAT-9"), "no customer rows in the log");
});

test("log ingest: a server without customer storage or an environment history says so", async () => {
  for (const missing of [{ orgStorage: undefined }, { environment: undefined }]) {
    await bench(async (b) => {
      assert.equal((await b.post(b.org("A").key, { log: LOG, mapping: MAPPING })).status, 503);
    }, { data: missing });
  }
});

// ---- rows older than the live lookback (GAU-299) ----

const STORM: ArchiveWindow = { id: "storm-a", start: "2024-05-10T12:00:00.000Z", end: "2024-05-11T06:00:00.000Z" };
const OTHER: ArchiveWindow = { id: "storm-b", start: "2024-10-10T12:00:00.000Z", end: "2024-10-11T03:00:00.000Z" };
/** A stored window with one reading at 18:00 on its first day; `gate` holds the replay back. */
function archives(gate: () => Promise<void> = async () => {}): ArchiveProvider & { runs: string[] } {
  const runs: string[] = [];
  return {
    runs,
    windows: () => [STORM, OTHER],
    history: async (id) => {
      runs.push(id);
      await gate();
      return new EnvironmentHistory([{ ...quiet, timestamp: "2024-05-10T18:00:00.000Z" }], `replay ${id}`);
    },
  };
}
const past = (time: string) => `${time},sat-1,atlas,x`;

test("past logs: old rows are scored against the stored window that covers them, recent rows from the live feed, the rest say why not", async () => {
  const a = archives();
  await bench(async (b) => {
    const { org, key } = b.org("A");
    const log = csv(past("2023-01-01T00:00:00Z"), past("2024-05-10T18:01:00Z"), past("2024-05-10T18:02:00Z"), past("2024-10-10T13:00:00Z"), row(0));
    const res = await b.post(key, { log, mapping: MAPPING });
    assert.equal(res.status, 200, await res.clone().text());
    const { data } = (await res.json()) as { data: IngestResult };
    assert.deepEqual(data.pastWindow, STORM, "the window covering most old rows");
    assert.deepEqual(data.records.map((r) => [r.inference.ingest?.row, r.environmentSource]), [[2, "replay storm-a"], [3, "replay storm-a"], [5, "live feed"]]);
    assert.equal(data.records[0].generatedAt, STORM.end, "dated at the window's end, as the pilot command does");
    assert.deepEqual(data.rejected.map((r) => r.row), [1, 4]);
    assert.match(data.rejected[0].errors[0], /no stored space-weather window/);
    assert.match(data.rejected[1].errors[0], /storm-b.*own log/);
    assert.deepEqual(a.runs, ["storm-a"]);
    assert.equal(b.store.trustUsage(org.id, "2026-12", "2026-12").reduce((n, r) => n + r.records, 0), 3, "invoiced in the month it was sent");
    assert.deepEqual(((await (await b.get(key, data.id)).json()) as { data: IngestResult }).data, data);
  }, { data: { archives: a } });
});

test("past logs: a daily limit per organisation, taken only when a replay is used and given back when it fails", async () => {
  let fail: Error | undefined;
  const a = archives(async () => {
    if (fail) throw fail;
  });
  const original = console.error;
  console.error = () => {};
  try {
    await bench(async (b) => {
      const [x, y] = [b.org("A"), b.org("B")];
      const send = (key: string, log = csv(past("2024-05-10T18:01:00Z"))) => b.post(key, { log, mapping: MAPPING });
      fail = new ReplayBusy("full");
      const busy = await send(x.key);
      assert.equal(busy.status, 503);
      assert.ok(Number(busy.headers.get("retry-after")) > 0);
      fail = new Error("/srv/secret/path");
      const broken = await send(x.key);
      assert.equal(broken.status, 500);
      assert.ok(!(await broken.text()).includes("secret"));
      assert.equal(uploads(b, x.org), 0);
      fail = undefined;
      assert.equal((await send(x.key, LOG)).status, 200, "a recent log takes none");
      assert.equal((await send(x.key)).status, 200, "the failed ones were given back");
      const over = await send(x.key);
      assert.equal(over.status, 429);
      assert.match(await over.text(), /limit of logs scored against past space weather/);
      assert.equal(uploads(b, x.org), 2, "the refused log was not stored");
      assert.equal((await send(y.key)).status, 200, "another organisation has its own limit");
    }, { data: { archives: a }, plan: { replaysPerDay: 1 } });
  } finally {
    console.error = original;
  }
});

test("past logs: no replay is spent on a log that can't be stored or is over the data budget", async () => {
  const a = archives();
  const log = csv(past("2024-05-10T18:01:00Z"), past("2024-05-10T18:02:00Z"));
  await bench(async (b) => assert.equal((await b.post(b.org("A").key, { log, mapping: MAPPING })).status, 409), { data: { archives: a }, caps: { uploads: 0 } });
  await bench(async (b) => assert.equal((await b.post(b.org("A").key, { log, mapping: MAPPING })).status, 429), { data: { archives: a }, plan: { pointsPerDay: 1 } });
  assert.deepEqual(a.runs, []);
});

test("past logs: one log at a time per organisation, and what changed during the replay counts", async () => {
  let release = () => {};
  let entered = () => {};
  const running = new Promise<void>((r) => (entered = r));
  const a = archives(() => {
    entered();
    return new Promise<void>((r) => (release = r));
  });
  await bench(async (b) => {
    const [x, y] = [b.org("A"), b.org("B")];
    const first = b.post(x.key, { log: csv(past("2024-05-10T18:01:00Z")), mapping: MAPPING });
    await running;
    const second = await b.post(x.key, { log: LOG, mapping: MAPPING });
    assert.equal(second.status, 429);
    assert.match(await second.text(), /Another log/);
    assert.equal((await b.post(y.key, { log: LOG, mapping: MAPPING })).status, 200, "another organisation is not held up");
    b.store.setEndDate(x.org.id, "2026-12-01");
    release();
    assert.equal((await first).status, 409, "the pilot ended while the replay ran");
    assert.equal(uploads(b, x.org), 0);
    b.store.setEndDate(x.org.id, "2027-01-31");
    assert.equal((await b.post(x.key, { log: LOG, mapping: MAPPING })).status, 200, "the lock is released after a refusal");
  }, { data: { archives: a } });
});
