import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ORG_CAPS, OrgStorage, OrgStorageError, RETENTION_DAYS, sweepEndedOrgs, type OrgCaps } from "./org-storage.js";
import { CommerceStore, type Org } from "./store.js";

// GAU-297: each organisation's logs and results sit in its own directory, reached only through an
// organisation the server has already resolved (API key or membership).
const NOW = new Date("2026-12-15T08:00:00Z");
const LOG = Buffer.from("time,spacecraft\n2026-12-15T07:00:00Z,SECRET-SAT-9\n");
const repo = fileURLToPath(new URL("../..", import.meta.url));

interface Bench {
  root: string;
  dir: string;
  store: CommerceStore;
  storage: OrgStorage;
  org: (name: string, endsOn?: string) => Org;
}

async function bench(fn: (b: Bench) => void | Promise<void>, caps?: Partial<OrgCaps>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-orgs-"));
  const root = path.join(dir, "orgs");
  const store = new CommerceStore(path.join(dir, "commerce.db"));
  const org = (name: string, endsOn = "2027-01-31") => {
    const { id } = store.createOrg(name, "pilot");
    store.setEndDate(id, endsOn);
    return store.getOrg(id)!;
  };
  try {
    await fn({ root, dir, store, storage: new OrgStorage(root, { ...ORG_CAPS, ...caps }), org });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const filesUnder = (dir: string): string[] =>
  fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : [];
const code = (want: string) => (e: unknown) => e instanceof OrgStorageError && e.code === want;

test("org storage: each organisation's files sit under its own private directory", async () => {
  await bench(({ root, storage, org }) => {
    const [a, b] = [org("A"), org("B")];
    const up = storage.forOrg(a).saveUpload(LOG, "csv", NOW);
    storage.forOrg(a).saveResult(up.id, "report.json", Buffer.from("{}"), NOW);
    storage.forOrg(b).saveUpload(LOG, "csv", NOW);
    assert.deepEqual(fs.readdirSync(root).sort(), [a.id, b.id].sort());
    assert.equal(filesUnder(path.join(root, b.id)).length, 2, "B holds its upload and that upload's details only");
    for (const f of filesUnder(root)) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
    for (const d of [root, path.join(root, a.id), path.dirname(filesUnder(path.join(root, a.id))[0])]) assert.equal(fs.statSync(d).mode & 0o777, 0o700, d);
    assert.deepEqual(storage.forOrg(a).readUpload(up.id), LOG);
    assert.deepEqual(storage.forOrg(a).readResult(up.id, "report.json"), Buffer.from("{}"));
    assert.deepEqual(storage.forOrg(a).list(), [up]);
    assert.equal(up.bytes, LOG.length);
    assert.match(up.sha256, /^[0-9a-f]{64}$/);
  });
});

test("org storage: an id that is not an organisation uuid is refused and touches nothing", async () => {
  await bench(({ root, storage, org }) => {
    const b = org("B");
    const bad = ["", ".", "..", "../B", "%2e%2e", "/etc", `${b.id}/../x`, `../${b.id}`, b.id.toUpperCase(), `${b.id}\n`, `${b.id}\0`, "․․", b.id.slice(1)];
    for (const id of bad) assert.throws(() => storage.forOrg({ ...b, id }), code("bad-id"), JSON.stringify(id));
    for (const id of bad) assert.throws(() => storage.deleteOrg({ ...b, id }), code("bad-id"), JSON.stringify(id));
    assert.equal(fs.existsSync(root), false);
  });
});

test("org storage: a handle for A cannot read, list, write to or delete B's ingests, nor reach them by path", async () => {
  await bench(({ storage, org }) => {
    const [a, b] = [org("A"), org("B")];
    const [ha, hb] = [storage.forOrg(a), storage.forOrg(b)];
    const theirs = hb.saveUpload(LOG, "csv", NOW);
    hb.saveResult(theirs.id, "records.jsonl", Buffer.from("x"), NOW);
    ha.saveUpload(Buffer.from("mine"), "csv", NOW);
    for (const id of [theirs.id, `../../${b.id}/ingests/${theirs.id}`, "..", "", theirs.id.toUpperCase()]) {
      assert.equal(ha.readUpload(id), undefined, id);
      assert.equal(ha.readResult(id, "records.jsonl"), undefined, id);
      assert.equal(ha.remove(id), false, id);
      assert.throws(() => ha.saveResult(id, "report.json", Buffer.from("{}"), NOW), code("not-found"), id);
    }
    assert.ok(!ha.list().some((u) => u.id === theirs.id));
    assert.throws(() => hb.saveResult(theirs.id, "../../evil.json" as never, Buffer.from("x"), NOW), code("bad-name"));
    assert.throws(() => hb.saveUpload(LOG, "../csv" as never, NOW), code("bad-name"));
    assert.throws(() => hb.readResult(theirs.id, "meta.json" as never), code("bad-name"));
    assert.deepEqual(hb.readUpload(theirs.id), LOG, "B's data is untouched");
    assert.equal(hb.list().length, 1);
  });
});

test("org storage: a file over the per-file cap is refused and nothing is written", async () => {
  await bench(({ root, storage, org }) => {
    const h = storage.forOrg(org("A"));
    assert.throws(() => h.saveUpload(Buffer.alloc(101), "csv", NOW), code("file-too-large"));
    assert.deepEqual(filesUnder(root), []);
    h.saveUpload(Buffer.alloc(100), "csv", NOW);
  }, { uploadBytes: 100 });
});

test("org storage: an organisation at its total or upload-count cap is refused while another still writes", async () => {
  await bench(({ root, storage, org }) => {
    const [a, b] = [org("A"), org("B")];
    const first = storage.forOrg(a).saveUpload(Buffer.alloc(900), "csv", NOW);
    const before = filesUnder(root).length;
    assert.throws(() => storage.forOrg(a).saveUpload(Buffer.alloc(900), "csv", NOW), code("storage-full"));
    assert.throws(() => storage.forOrg(a).saveResult(first.id, "records.jsonl", Buffer.alloc(900), NOW), code("storage-full"), "results count too");
    assert.equal(filesUnder(root).length, before, "a refused write leaves nothing behind");
    storage.forOrg(b).saveUpload(Buffer.alloc(900), "csv", NOW);
    assert.equal(storage.forOrg(a).remove(first.id), true);
    storage.forOrg(a).saveUpload(Buffer.alloc(900), "csv", NOW);
  }, { totalBytes: 1_500 });
  await bench(({ storage, org }) => {
    const [a, b] = [org("A"), org("B")];
    for (let i = 0; i < 2; i += 1) storage.forOrg(a).saveUpload(LOG, "csv", NOW);
    assert.throws(() => storage.forOrg(a).saveUpload(LOG, "csv", NOW), code("storage-full"));
    storage.forOrg(b).saveUpload(LOG, "csv", NOW);
  }, { uploads: 2 });
});

test("org storage: nothing is stored for an organisation with no end date, or after its last day", async () => {
  await bench(({ root, store, storage, org }) => {
    const noEnd = store.createOrg("No end", "pilot");
    assert.throws(() => storage.forOrg(noEnd).saveUpload(LOG, "csv", NOW), code("no-end-date"));
    assert.deepEqual(filesUnder(root), []);
    const h = storage.forOrg(org("A", "2026-12-15"));
    const up = h.saveUpload(LOG, "csv", new Date("2026-12-15T23:59:59Z"));
    const after = new Date("2026-12-16T00:00:00Z");
    assert.throws(() => h.saveUpload(LOG, "csv", after), code("ended"));
    assert.throws(() => h.saveResult(up.id, "report.json", LOG, after), code("ended"));
    assert.deepEqual(h.readUpload(up.id), LOG, "reading still works until the data is deleted");
  });
  const store = new CommerceStore(":memory:");
  const { id } = store.createOrg("Dates", "pilot");
  for (const bad of ["", "soon", "2026-02-30", "2026-13-01", "2026-12-15T00:00:00Z"]) assert.throws(() => store.setEndDate(id, bad), /YYYY-MM-DD/, bad);
  assert.equal(store.getOrg(id)?.endsOn, null);
  assert.equal(store.setEndDate("nope", "2026-12-31"), false);
});

test("org storage: data is deleted 30 days after the pilot's last day, and only then", async () => {
  assert.equal(RETENTION_DAYS, 30);
  await bench(({ root, store, storage, org }) => {
    const [ended, running] = [org("Ended", "2026-12-15"), org("Running", "2027-06-30")];
    for (const o of [ended, running]) storage.forOrg(o).saveUpload(LOG, "csv", NOW);
    assert.deepEqual(sweepEndedOrgs(store, storage, new Date("2027-01-13T23:59:59Z")), []);
    assert.deepEqual(sweepEndedOrgs(store, storage, new Date("2027-01-14T00:00:00Z")), [ended.id]);
    assert.deepEqual(fs.readdirSync(root), [running.id]);
    assert.deepEqual(sweepEndedOrgs(store, storage, new Date("2027-01-15T00:00:00Z")), [], "nothing left to delete");
    assert.deepEqual(store.dataEvents(ended.id).map((e) => [e.action, e.files, e.reason]), [["delete-started", 2, "30 days after the pilot ended"], ["delete", 2, "30 days after the pilot ended"]]);
  });
});

test("org storage: one organisation that can't be deleted does not stop the sweep", async () => {
  await bench(({ store, storage, org }) => {
    const [a, b] = [org("A", "2026-12-15"), org("B", "2026-12-15")];
    for (const o of [a, b]) storage.forOrg(o).saveUpload(LOG, "csv", NOW);
    const real = storage.deleteOrg.bind(storage);
    storage.deleteOrg = (o) => {
      if (o.id === a.id) throw new Error("EACCES /private/path");
      return real(o);
    };
    const original = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      assert.deepEqual(sweepEndedOrgs(store, storage, new Date("2027-02-01T00:00:00Z")), [b.id]);
    } finally {
      console.error = original;
    }
    assert.ok(lines.some((l) => l.includes(a.id)), "the failure is logged with the organisation id");
    assert.deepEqual(store.dataEvents(a.id).map((e) => e.action), ["delete-started"], "and not recorded as deleted");
  });
});

test("org storage: delete removes every file of that organisation, temp files included, and no one else's", async () => {
  await bench(({ root, storage, org }) => {
    const [a, b] = [org("A"), org("B")];
    const up = storage.forOrg(a).saveUpload(LOG, "csv", NOW);
    storage.forOrg(a).saveResult(up.id, "pack.json", LOG, NOW);
    fs.writeFileSync(path.join(root, a.id, "tmp", "left-by-a-crash"), LOG);
    storage.forOrg(b).saveUpload(LOG, "csv", NOW);
    const removed = storage.deleteOrg(a);
    assert.equal(removed.files, 4);
    assert.ok(removed.bytes > 3 * LOG.length);
    assert.deepEqual(fs.readdirSync(root), [b.id]);
    assert.deepEqual(storage.forOrg(a).list(), []);
    assert.deepEqual(storage.deleteOrg(a), { files: 0, bytes: 0 });
  });
});

test("org storage: export writes every upload and result of that organisation only, and never over existing files", async () => {
  await bench(({ dir, storage, org }) => {
    const [a, b] = [org("A"), org("B")];
    const up = storage.forOrg(a).saveUpload(LOG, "jsonl", NOW);
    storage.forOrg(a).saveResult(up.id, "records.jsonl", Buffer.from("r"), NOW);
    storage.forOrg(b).saveUpload(Buffer.from("B ONLY"), "csv", NOW);
    const out = path.join(dir, "export");
    const { files } = storage.exportOrg(a, out);
    assert.equal(files, 3);
    const written = filesUnder(out).map((f) => path.relative(out, f)).sort();
    assert.deepEqual(written, ["meta.json", "records.jsonl", "upload.jsonl"].map((f) => path.join(up.id, f)));
    assert.deepEqual(fs.readFileSync(path.join(out, up.id, "upload.jsonl")), LOG);
    assert.equal(fs.statSync(out).mode & 0o777, 0o700);
    assert.throws(() => storage.exportOrg(a, out), code("export-exists"));
  });
});

test("org storage: log lines and the event log hold ids and counts, never file contents", async () => {
  await bench(({ dir, store, storage, org }) => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    for (const m of Object.keys(original) as Array<keyof typeof original>) console[m] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      const a = org("A", "2026-12-15");
      storage.forOrg(a).saveUpload(LOG, "csv", NOW);
      sweepEndedOrgs(store, storage, new Date("2027-02-01T00:00:00Z"));
      assert.ok(lines.some((l) => l.includes(a.id)), "the deletion is logged");
    } finally {
      Object.assign(console, original);
    }
    assert.ok(!lines.join("\n").includes("SECRET-SAT-9"));
    for (const f of fs.readdirSync(dir).filter((n) => n.startsWith("commerce.db"))) assert.ok(!fs.readFileSync(path.join(dir, f)).includes("SECRET-SAT-9"), f);
  });
});

test("org storage: the admin command sets an end date, exports and deletes one organisation's data, and records it", async () => {
  await bench(({ dir, root, store, storage, org }) => {
    const [a, b] = [org("Alpha"), org("Beta")];
    for (const o of [a, b]) storage.forOrg(o).saveUpload(LOG, "csv", NOW);
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ["--import", "tsx", "backend/scripts/org.ts", ...args], { cwd: repo, encoding: "utf8", stdio: "pipe", env: { ...process.env, COMMERCE_DB_PATH: path.join(dir, "commerce.db"), ORG_DATA_ROOT: "" } });
    run("end-date", a.id, "2027-03-31");
    assert.equal(store.getOrg(a.id)?.endsOn, "2027-03-31");
    const out = path.join(dir, "for-alpha");
    run("export-data", a.id, out);
    assert.equal(filesUnder(out).length, 2);
    assert.throws(() => run("delete-data", a.id), /Alpha/, "refused without the organisation's exact name");
    assert.throws(() => run("delete-data", a.id, "Beta"));
    assert.equal(storage.forOrg(a).list().length, 1);
    run("delete-data", a.id, "Alpha");
    assert.deepEqual(fs.readdirSync(root), [b.id]);
    assert.deepEqual(store.dataEvents(a.id).map((e) => e.action), ["export", "delete-started", "delete"]);
    assert.deepEqual(store.dataEvents(b.id), []);
    assert.ok(store.getOrg(a.id), "the organisation and its billing records stay");
  });
});

test("org storage: an end date that would delete data at once needs the organisation's exact name", async () => {
  await bench(({ dir, store, storage, org }) => {
    const a = org("Alpha");
    storage.forOrg(a).saveUpload(LOG, "csv", NOW);
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ["--import", "tsx", "backend/scripts/org.ts", "end-date", a.id, ...args], { cwd: repo, encoding: "utf8", stdio: "pipe", env: { ...process.env, COMMERCE_DB_PATH: path.join(dir, "commerce.db"), ORG_DATA_ROOT: "" } });
    assert.throws(() => run("2020-01-31"), /Alpha.*deleted|deleted.*Alpha/s, "a mistyped year is refused and says what it would do");
    assert.throws(() => run("2020-01-31", "Beta"));
    assert.equal(store.getOrg(a.id)?.endsOn, "2027-01-31", "the old date stays");
    assert.deepEqual(sweepEndedOrgs(store, storage, NOW), []);
    assert.match(run("2099-03-31"), /2099-04-30/, "the day of deletion is shown, so a wrong date is noticed");
    run("2020-01-31", "Alpha");
    assert.equal(store.getOrg(a.id)?.endsOn, "2020-01-31", "a deliberate early end still works");
  });
});

test("org storage: a damaged upload is skipped and reported, still counts to the cap, and can be removed", async () => {
  for (const damage of ["", "{", "null", JSON.stringify({ id: "x", type: "../../csv" })]) {
    await bench(({ root, storage, org }) => {
      const a = org("A");
      const h = storage.forOrg(a);
      const [bad, good] = [h.saveUpload(LOG, "csv", NOW), h.saveUpload(LOG, "csv", NOW)];
      fs.writeFileSync(path.join(root, a.id, "ingests", bad.id, "meta.json"), damage);
      const lines: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
      try {
        assert.deepEqual(h.list(), [good], damage);
        assert.equal(h.readUpload(bad.id), undefined);
        assert.deepEqual(h.readUpload(good.id), LOG);
        assert.throws(() => h.saveUpload(LOG, "csv", NOW), code("storage-full"), "the damaged one still counts");
        assert.equal(h.remove(bad.id), true);
        h.saveUpload(LOG, "csv", NOW);
      } finally {
        console.error = original;
      }
      assert.ok(lines.some((l) => l.includes(bad.id)), "reported by id");
      assert.ok(!lines.join("\n").includes(root), "without a path");
    }, { uploads: 2 });
  }
});

test("org storage: files and their folders are flushed to disk before an upload or result is listed", async (t) => {
  await bench(({ storage, org }) => {
    const h = storage.forOrg(org("A"));
    const steps: string[] = [];
    const { fsyncSync, renameSync } = fs;
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      steps.push(fs.fstatSync(fd).isDirectory() ? "dir" : "file");
      fsyncSync(fd);
    });
    t.mock.method(fs, "renameSync", (from: string, to: string) => {
      steps.push("move");
      renameSync(from, to);
    });
    const up = h.saveUpload(LOG, "csv", NOW);
    assert.deepEqual(steps.splice(0), ["file", "file", "dir", "move", "dir"]);
    h.saveResult(up.id, "report.json", LOG, NOW);
    assert.deepEqual(steps, ["file", "move", "dir"]);
    t.mock.restoreAll();
  });
});

test("org storage: nothing is deleted unless it can be recorded, and an interrupted record is finished later", async () => {
  await bench(({ store, storage, org }) => {
    const a = org("A", "2026-12-15");
    storage.forOrg(a).saveUpload(LOG, "csv", NOW);
    const later = new Date("2027-02-01T00:00:00Z");
    const record = store.recordDataEvent.bind(store);
    let refuse = "delete-started";
    store.recordDataEvent = (...args) => {
      if (args[1] === refuse) throw new Error("SQLITE_BUSY");
      record(...args);
    };
    const original = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(sweepEndedOrgs(store, storage, later), []);
      assert.equal(storage.forOrg(a).list().length, 1, "no record, no deletion");
      refuse = "delete";
      assert.deepEqual(sweepEndedOrgs(store, storage, later), []);
      assert.equal(storage.forOrg(a).list().length, 0);
      assert.deepEqual(store.dataEvents(a.id).map((e) => e.action), ["delete-started"], "the deletion left a trace");
      refuse = "";
      assert.deepEqual(sweepEndedOrgs(store, storage, later), [a.id]);
    } finally {
      console.error = original;
    }
    assert.deepEqual(store.dataEvents(a.id).map((e) => [e.action, e.files]), [["delete-started", 2], ["delete", 2]]);
    assert.deepEqual(sweepEndedOrgs(store, storage, later), [], "and is finished once");
  });
});

test("org storage: every module that opens it is known here, so a new data route needs its cross-organisation tests", () => {
  const users = filesUnder(path.join(repo, "backend"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && /from "[^"]*\/org-storage\.js"/.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(repo, f))
    .sort();
  // server.ts: the retention sweep. org.ts: the admin command. log-ingest.ts and routers.ts: the upload
  // routes, whose cross-organisation tests are in log-ingest.test.ts. Before adding a route module, add tests that
  // organisation A's key or session can't ingest to, list, read, export or delete organisation B's data.
  assert.deepEqual(users, ["backend/commerce/log-ingest.ts", "backend/commerce/routers.ts", "backend/scripts/org.ts", "backend/server.ts"]);
});
