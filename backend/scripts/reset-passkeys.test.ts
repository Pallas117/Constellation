// Tests for the break-glass `npm run auth:reset-passkeys -- <email>` (GAU-305). Runs the real script as a child
// process against a throwaway sign-in database; never the real .auth.db.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { passkeyChangeAllowed } from "../passkey-policy.js";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "reset-passkeys.ts");
const PUBKEY = "PUBLICKEYBYTES-should-never-print";
const CRED = "CREDENTIALID-should-never-print";

function makeDb(withPasskeyTable = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-reset-passkeys-"));
  const file = path.join(dir, "auth.db");
  const db = new Database(file);
  db.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT, role TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT, token TEXT, passkeyAt INTEGER);
    CREATE TABLE account (id TEXT PRIMARY KEY, userId TEXT, password TEXT);
    INSERT INTO user VALUES ('u1','Admin@Example.test','admin'),('u2','other@example.test','operator');
    INSERT INTO session VALUES ('s1','u1','tok-u1',NULL),('s2','u2','tok-u2',NULL);
    INSERT INTO account VALUES ('a1','u1','hash-a1'),('a2','u2','hash-a2');
  `);
  if (withPasskeyTable) {
    db.exec(`
      CREATE TABLE passkey (id TEXT PRIMARY KEY, userId TEXT, publicKey TEXT, credentialID TEXT, counter INTEGER);
      INSERT INTO passkey VALUES ('p1','u1','${PUBKEY}-1','${CRED}-1',0),('p2','u1','${PUBKEY}-2','${CRED}-2',0),
                                 ('p3','u2','${PUBKEY}-3','${CRED}-3',0);
    `);
  }
  db.close();
  return file;
}

function run(dbFile: string, ...args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
    env: { ...process.env, AUTH_DB_PATH: dbFile },
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const count = (file: string, sql: string, ...params: string[]) => {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare(sql).get(...params) as { n: number }).n;
  } finally {
    db.close();
  }
};

test("auth:reset-passkeys removes only that user's passkeys and sessions, prints counts, never credential data", () => {
  const file = makeDb();
  const r = run(file, "admin@example.test"); // case-insensitive, like auth:set-role
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Removed 2 passkey\(s\) and ended 1 session\(s\) for admin@example\.test/);
  assert.doesNotMatch(r.out, /PUBLICKEYBYTES|CREDENTIALID|tok-u|hash-a/);
  const left = count(file, "SELECT count(*) AS n FROM passkey WHERE userId = ?", "u1");
  assert.equal(left, 0);
  assert.equal(count(file, "SELECT count(*) AS n FROM session WHERE userId = ?", "u1"), 0);
  // Other users, accounts and credentials are untouched.
  assert.equal(count(file, "SELECT count(*) AS n FROM passkey WHERE userId = ?", "u2"), 1);
  assert.equal(count(file, "SELECT count(*) AS n FROM session WHERE userId = ?", "u2"), 1);
  assert.equal(count(file, "SELECT count(*) AS n FROM account"), 2);
  assert.equal(count(file, "SELECT count(*) AS n FROM user"), 2);
  // The step-up lockout is gone: with no passkey left, a fresh sign-in may enrol the first passkey again.
  assert.equal(passkeyChangeAllowed(left, null), true);
  // Deleted rows are not left in free pages (secure_delete).
  assert.doesNotMatch(fs.readFileSync(file).toString("latin1"), /CREDENTIALID-should-never-print-1/);
});

test("auth:reset-passkeys refuses an unknown email and changes nothing", () => {
  const file = makeDb();
  const r = run(file, "nobody@example.test");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /No user with email nobody@example\.test/);
  assert.equal(count(file, "SELECT count(*) AS n FROM passkey"), 3);
  assert.equal(count(file, "SELECT count(*) AS n FROM session"), 2);
});

test("auth:reset-passkeys works on a database without a passkey table and needs exactly one email", () => {
  const file = makeDb(false);
  const r = run(file, "other@example.test");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Removed 0 passkey\(s\) and ended 1 session\(s\) for other@example\.test/);
  assert.equal(run(file).code, 2);
  assert.equal(run(file, "a@example.test", "b@example.test").code, 2);
  assert.equal(count(file, "SELECT count(*) AS n FROM session"), 1);
});

test("auth:reset-passkeys refuses a missing database and never creates one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauss-reset-passkeys-"));
  const missing = path.join(dir, "nope.db");
  const r = run(missing, "admin@example.test");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /No sign-in database at .*nope\.db/);
  assert.equal(fs.existsSync(missing), false);
});
