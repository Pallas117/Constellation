import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { checkTestResults } from "./check-test-results.ts";

const passing = `TAP version 13
ok 1 - fixture
1..1
# tests 1
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0
`;
const report = `# start of coverage report
# source.ts | 90.00 | 85.00 | 80.00 |
# all files | 90.00 | 85.00 | 80.00 |
# end of coverage report
`;
test("requires complete native test and numeric coverage results", () => {
  assert.doesNotThrow(() => checkTestResults(passing));
  assert.doesNotThrow(() => checkTestResults(passing + report, true));
  for (const text of ["", "PASS", "FAIL", passing.replace("# tests 1", "# tests 0"), passing.replace("# fail 0", "# fail 1"),
    passing.replace("# cancelled 0", "# cancelled 1"), passing.replace("# pass 1", ""), passing + "# pass 1\n"]) {
    assert.throws(() => checkTestResults(text));
  }
  for (const coverage of ["", report.replace("# end of coverage report", ""), report.replaceAll("85.00", "bad"),
    report.replaceAll("85.00", "79.99"), report.replaceAll("80.00", "101.00")]) {
    assert.throws(() => checkTestResults(passing + coverage, true));
  }
});
test("native failing Node tests fail on process outcome and report validation", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "node-failure-"));
  const file = path.join(dir, "failure.test.mjs");
  writeFileSync(file, 'import { test } from "node:test"; test("deliberate failure", () => { throw Error("fixture"); });');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { encoding: "utf8", env });
  rmSync(dir, { recursive: true, force: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /not ok/);
  assert.throws(() => checkTestResults(result.stdout));
});

test("Node enforces numeric coverage thresholds and emits a verifiable report", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coverage-outcomes-"));
  const source = path.join(dir, "source.mjs"), file = path.join(dir, "coverage.test.mjs");
  writeFileSync(source, 'export function fixture(x) {\n if (x) {\n return 1;\n } else {\n return 2;\n }\n}\n');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  writeFileSync(file, "import {test} from 'node:test'; import {fixture} from './source.mjs'; test('coverage fixture',()=>{ fixture(true); fixture(false); });");
  const result = spawnSync(process.execPath, ["--experimental-test-coverage", "--test-coverage-lines=80", "--test-coverage-branches=80", "--test-coverage-functions=80", `--test-coverage-include=${source}`, "--test-reporter=tap", "--test", file], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotThrow(() => checkTestResults(result.stdout, true));
  rmSync(dir, { recursive: true, force: true });
});
