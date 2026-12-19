import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkProvenance, extractRecord, formatReport } from "./change-provenance.ts";

const head = "a".repeat(40), older = "b".repeat(40);
const base = () => ({
  schemaVersion: 1,
  issues: ["GAU-370"],
  repository: "Pallas117/Constellation",
  contributors: [
    { role: "generator", kind: "agent", attribution: "provider-reported", provider: "anthropic", model: "claude-opus-5-5", runId: "run-1", evidence: "https://linear.app/run/1" },
    { role: "committer", kind: "human", attribution: "claimed" },
  ],
  validation: [{ check: "npm run verify", result: "pass", sha: head, evidence: "test-results/verification/vcrm.md" }],
  claims: [{ text: "Stale evidence is reported", status: "verified", evidence: "scripts/ci/change-provenance.test.ts" }],
  unknowns: [],
});
const body = (record: unknown) => `## Summary\n\nText.\n\n## Change Provenance\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n\n## Notes\n`;
const problemsFor = (record: unknown, sha: string | undefined = head) => checkProvenance(body(record), sha).problems;

test("[REQ-PROV-001] a complete record for the head passes with no problems and counts its evidence", () => {
  const summary = checkProvenance(body(base()), head);
  assert.deepEqual(summary.problems, []);
  assert.equal(summary.found, true);
  assert.deepEqual(summary.metrics.validation, { current: 1, stale: 0, failed: 0, notRun: 0 });
  assert.deepEqual(summary.metrics.claims, { verified: 1, unverified: 0, contradicted: 0 });
  assert.equal(summary.metrics.contributors["provider-reported"], 1);
});

test("[REQ-PROV-001] a missing section, missing JSON block, bad JSON or wrong schema is reported", () => {
  assert.match(checkProvenance("## Summary\nNo record", head).problems[0], /missing "## Change Provenance" section/);
  assert.match(checkProvenance("## Change Provenance\nnone", head).problems[0], /no json code block/);
  assert.match(checkProvenance("## Change Provenance\n```json\n{bad\n```", head).problems[0], /not valid JSON/);
  assert.ok(problemsFor({ ...base(), schemaVersion: 2 }).some((p) => /schemaVersion must be 1/.test(p)));
  assert.ok(problemsFor({ ...base(), extra: true }).some((p) => /unknown field "extra"/.test(p)));
  assert.ok(problemsFor({ ...base(), issues: [] }).some((p) => /at least one tracked issue/.test(p)));
  assert.ok(problemsFor({ ...base(), issues: ["gau 370"] }).some((p) => /not an issue identifier/.test(p)));
  assert.ok(problemsFor({ ...base(), issues: ["GAU-000"] }).some((p) => /template placeholder/.test(p)));
  assert.ok(problemsFor({ ...base(), validation: [] }).some((p) => /not-run/.test(p)));
  assert.ok(problemsFor({ ...base(), contributors: [{ role: "owner", kind: "bot", attribution: "unknown" }] }).some((p) => /role must be one of/.test(p)));
});

test("[REQ-PROV-001] the check warns by default and fails only with --enforce", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "provenance-"));
  const file = path.join(dir, "pr.md");
  writeFileSync(file, "## Summary\nNo record\n");
  const script = path.join(import.meta.dirname, "change-provenance.ts");
  const env = { ...process.env };
  delete env.GITHUB_ACTIONS;
  const warn = spawnSync(process.execPath, [script, "--body-file", file, "--head", head], { encoding: "utf8", env });
  const enforce = spawnSync(process.execPath, [script, "--body-file", file, "--head", head, "--enforce"], { encoding: "utf8", env });
  writeFileSync(file, body(base()));
  const clean = spawnSync(process.execPath, [script, "--body-file", file, "--head", head, "--enforce"], { encoding: "utf8", env });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(warn.status, 0, warn.stderr);
  assert.match(warn.stdout, /^WARN missing/m);
  assert.match(warn.stdout, /\(warning only\)/);
  assert.equal(enforce.status, 1);
  assert.match(enforce.stdout, /^FAIL missing/m);
  assert.equal(clean.status, 0, clean.stdout);
  assert.match(clean.stdout, /provenance record OK/);
  assert.match(formatReport(checkProvenance("", head), false, true), /^::warning title=Change provenance::/m);
});

test("[REQ-PROV-002] a pass recorded on another commit is stale, counted apart from current passes", () => {
  const record = { ...base(), validation: [{ check: "npm run verify", result: "pass", sha: older }, { check: "npm test", result: "pass", sha: head }] };
  const summary = checkProvenance(body(record), head);
  assert.deepEqual(summary.metrics.validation, { current: 1, stale: 1, failed: 0, notRun: 0 });
  assert.ok(summary.problems.some((p) => /passed at bbbbbbbbbbbb, but the head is aaaaaaaaaaaa/.test(p)));
});

test("[REQ-PROV-002] with staleOk (a run on the exact head) a stale pass is still counted but only noted", () => {
  const record = { ...base(), validation: [{ check: "npm run verify", result: "pass", sha: older }] };
  const summary = checkProvenance(body(record), head, { staleOk: true });
  assert.deepEqual(summary.problems, []);
  assert.equal(summary.metrics.validation.stale, 1);
  assert.ok(summary.notes.some((n) => /this run on the head supersedes it/.test(n)));
});

test("[REQ-PROV-002] pass and fail results need a full commit; not-run and failed results are counted, not hidden", () => {
  assert.ok(problemsFor({ ...base(), validation: [{ check: "npm test", result: "pass", sha: "abc1234" }] }).some((p) => /full 40-character commit/.test(p)));
  const summary = checkProvenance(body({ ...base(), validation: [{ check: "npm test", result: "fail", sha: head }, { check: "npm run build", result: "not-run" }] }), head);
  assert.deepEqual(summary.metrics.validation, { current: 0, stale: 0, failed: 1, notRun: 1 });
  const unchecked = checkProvenance(body(base()), undefined);
  assert.ok(unchecked.notes.some((n) => /freshness was not checked/.test(n)));
});

test("[REQ-PROV-003] unknown origin is valid, but unknown attribution cannot name a provider or model", () => {
  const unknown = { ...base(), contributors: [{ role: "generator", kind: "unknown", attribution: "unknown" }], unknowns: ["generator not recorded"] };
  assert.deepEqual(problemsFor(unknown), []);
  assert.equal(checkProvenance(body(unknown), head).metrics.unknowns, 1);
  const named = { ...base(), contributors: [{ role: "generator", kind: "agent", attribution: "unknown", provider: "openai", model: "codex" }] };
  assert.ok(problemsFor(named).some((p) => /unknown attribution cannot name provider, model/.test(p)));
});

test("[REQ-PROV-003] a trailer-only claim stays claimed; reported or attested origin and verified claims need evidence", () => {
  const trailer = { ...base(), contributors: [{ role: "generator", kind: "agent", attribution: "claimed", provider: "anthropic", note: "Co-authored-by trailer only" }] };
  const summary = checkProvenance(body(trailer), head);
  assert.deepEqual(summary.problems, []);
  assert.equal(summary.metrics.contributors.claimed, 1);
  assert.equal(summary.metrics.contributors["provider-reported"], 0);
  for (const attribution of ["provider-reported", "attested"]) {
    const record = { ...base(), contributors: [{ role: "generator", kind: "agent", attribution, provider: "openai" }] };
    assert.ok(problemsFor(record).some((p) => p.includes(`${attribution} attribution needs an evidence link`)));
  }
  const attested = checkProvenance(body({ ...base(), contributors: [{ role: "merger", kind: "human", attribution: "attested", evidence: "https://example.test/attestation" }] }), head);
  assert.ok(attested.notes.some((n) => /not verified by this check/.test(n)));
  assert.ok(problemsFor({ ...base(), claims: [{ text: "Tests pass", status: "verified" }] }).some((p) => /verified claim needs an evidence link/.test(p)));
  assert.ok(problemsFor({ ...base(), claims: [{ text: "Fixes GAU-1", status: "contradicted" }] }).some((p) => /contradicted claim/.test(p)));
});

test("[REQ-PROV-003] credential-like strings and email addresses are rejected from the record", () => {
  const leaks = [
    "ghp_" + "x".repeat(30), "sk-" + "y".repeat(30), "AKIA" + "Z".repeat(16), "xoxb-" + "1".repeat(12),
    "password=hunter2", "person@example.com", "-----BEGIN OPENSSH PRIVATE KEY-----",
  ];
  for (const leak of leaks) {
    const record = { ...base(), unknowns: [leak] };
    assert.ok(problemsFor(record).some((p) => /record contains a/.test(p)), leak);
  }
});

test("extractRecord reads only the json block under the Change Provenance heading", () => {
  const text = "```json\n{\"other\":1}\n```\n### Change Provenance\n```json\n{\"schemaVersion\":1}\n```";
  assert.equal(extractRecord(text), "{\"schemaVersion\":1}");
  assert.equal(extractRecord("no heading"), null);
});
