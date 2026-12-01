import assert from "node:assert/strict";
import test from "node:test";
import { tagGateEvidence, validateGateEvidence } from "./gate-evidence.ts";

const sha = "a".repeat(40), tree = "b".repeat(40);
const evidence = () => ({ sha, tree, platform: "darwin", at: "2026-12-01T10:00:00Z", passed: true,
  test_ops: { exit: 0, pass: 99, fail: 0, go_ok: 1 }, test: { exit: 0, tests: 10, pass: 10, fail: 0 },
  build: { exit: 0 }, quality: { exit: 0 }, ui: { exit: 0 },
  verify: { exit: 0, passed_at: sha.slice(0, 7), vcrm: "84/84", fmea: "20/20" } });

test("deployment policy accepts a complete local Mac record for the exact commit and tree", () => {
  assert.equal(validateGateEvidence(evidence(), sha, tree), true);
  assert.equal(tagGateEvidence(`Release v1.0.0\nGauss-Gate-Record: ${JSON.stringify(evidence())}`, sha, tree), true);
});
test("deployment policy rejects stale, same-tree/different-commit, malformed and merge-only evidence", () => {
  for (const record of [null, {}, { ...evidence(), sha: "c".repeat(40) }, { ...evidence(), tree: "c".repeat(40) },
    { ...evidence(), platform: "linux" }, { ...evidence(), at: "bad" }, { ...evidence(), passed: false },
    { ...evidence(), verify: { ...evidence().verify, passed_at: "unrelated" } },
    { ...evidence(), verify: { ...evidence().verify, vcrm: "83/84" } },
    { ...evidence(), test: { exit: 0, tests: 10, pass: 9, fail: 0 } },
    { ...evidence(), test_ops: { exit: 0, pass: 10, fail: 0, go_ok: 0 } }]) {
    assert.equal(validateGateEvidence(record, sha, tree), false, JSON.stringify(record));
  }
  for (const key of ["test_ops", "test", "build", "quality", "ui", "verify"]) {
    for (const value of [undefined, {}, { exit: 1 }, { exit: null }]) assert.equal(validateGateEvidence({ ...evidence(), [key]: value }, sha, tree), false);
  }
  for (const notes of ["VERIFY PASSED at unrelated-commit", "", "Gauss-Gate-Record: {", "Gauss-Gate-Record: null",
    `Gauss-Gate-Record: ${JSON.stringify(evidence())}\nGauss-Gate-Record: {}`]) assert.equal(tagGateEvidence(notes, sha, tree), false);
});
