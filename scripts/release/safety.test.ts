import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const ops = readFileSync(path.join(root, "scripts/ops/gauss-services.sh"), "utf8");
const fn = (name: string) => ops.match(new RegExp(`^${name}\\(\\)[\\s\\S]*?^}`, "m"))![0];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("merge boundary: a concurrent base advance must never be accepted as MERGED", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "train-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "fixture"); git(dir, "config", "user.email", "fixture@example.invalid");
  writeFileSync(path.join(dir, "code"), "base"); git(dir, "add", "."); git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(path.join(dir, "feature"), "tested"); git(dir, "add", "."); git(dir, "commit", "-qm", "tested");
  const sha = git(dir, "rev-parse", "HEAD"), tree = git(dir, "rev-parse", "HEAD^{tree}");
  git(dir, "checkout", "-q", "--detach", base);
  writeFileSync(path.join(dir, "other"), "concurrent"); git(dir, "add", "."); git(dir, "commit", "-qm", "concurrent");
  const moved = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/main", base);
  const script = `
${fn("train_merge")}
TRAIN_REPO=fixture/repo; TRAIN_HOLD='never-match'; GATES_DIR=${dir}
train_pr() { echo 'OPEN ${sha} feature main false CLEAN'; }
gates_result() { echo "$@"; }
train_note() { :; }; train_requeue() { :; }; phone() { :; }
git() {
  case " $* " in
    *' fetch '*) [ "\${FETCH_FAIL:-0}" = 0 ]; return $? ;;
  esac
  command git "$@"
}
gh() {
  if [ "$1 $2" = 'pr merge' ]; then
    command git --git-dir=${dir}/.git update-ref refs/remotes/origin/main ${moved}
    echo unsafe-merge-called >>${dir}/calls
  fi
  return 0
}
train_merge 7 ${sha} ${tree} ${dir}/.git
`;
  for (const fetchFail of ["0", "1"]) {
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, FETCH_FAIL: fetchFail } });
    assert.notEqual(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stdout, / MERGED /);
    assert.match(r.stdout, /HELD/);
    assert.equal(existsSync(path.join(dir, "calls")), false, "unsafe merge endpoint is never called");
  }
  const stale = spawnSync("bash", ["-c", script.replace(`train_merge 7 ${sha} ${tree}`, `train_merge 7 ${sha} ${"f".repeat(40)}`)], { encoding: "utf8" });
  assert.notEqual(stale.status, 0);
  assert.match(stale.stdout, /stale or mismatched tree evidence/);
});

// Read the actual workflow run blocks; execute them with substituted GitHub inputs.
function runBlock(file: string, step: string): string {
  const y = readFileSync(path.join(root, ".github/workflows", file), "utf8");
  const after = y.split(`- name: ${step}\n`)[1];
  assert.ok(after, step);
  const run = after.match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/);
  assert.ok(run, step);
  return run[1].replace(/^ {10}/gm, "");
}
for (const [file, step, jobs] of [
  ["type-safety-lint.yml", "Check all results", ["typescript-strict", "eslint", "unused-imports", "bundle-size-check"]],
  ["test-coverage.yml", "Check test results", ["unit-tests", "e2e-tests", "coverage-check"]],
  ["release-pipeline.yml", "Check pipeline status", ["build", "auto-version", "database-migration-check", "health-check", "validate-release-readiness"]],
] as const) {
  test(`${file}: every applicable prerequisite must succeed`, () => {
    for (const [event, ref] of [["push", "refs/heads/main"], ["push", "refs/heads/feature"], ["push", "refs/tags/v1.0.0"], ["pull_request", "refs/pull/7/merge"], ["workflow_dispatch", "refs/heads/main"]]) {
      const applicable = (job: string) => job === "validate-release-readiness" ? ref.startsWith("refs/tags/v") : job === "auto-version" ? event === "push" && ref === "refs/heads/main" : true;
      const execute = (bad?: string, result = "success") => {
        const script = runBlock(file, step).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expr: string) => {
          const match = expr.match(/^needs\.(.*?)\.result$/);
          if (match) return match[1] === bad ? result : applicable(match[1]) ? "success" : "skipped";
          return expr === "github.ref" ? ref : event;
        });
        return spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd: root, env: { ...process.env, RELEASE_REF: ref, RELEASE_EVENT: event } }).status;
      };
      assert.equal(execute(), 0, ref);
      for (const job of jobs.filter(applicable)) {
        for (const result of ["failure", "", "skipped", "cancelled"]) assert.notEqual(execute(job, result), 0, `${ref}: ${job}=${result}`);
      }
    }
  });
}

test("ESLint's actual process failure propagates", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lint-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "npx"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", runBlock("type-safety-lint.yml", "Run ESLint")], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.notEqual(r.status, 0);
});

test("unit, PR E2E, and coverage steps preserve process failures and reject missing reports", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "verification-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "npm"), '#!/bin/sh\nprintf "not ok 1 - native failure\\n# fail 1\\n"\nexit "${FIXTURE_EXIT:-1}"\n', { mode: 0o755 });
  for (const step of ["Run unit tests", "Run E2E tests", "Run tests with coverage"]) {
    const script = runBlock("test-coverage.yml", step).replace("node scripts/ci/check-test-results.ts", 'node "$CHECK_RESULTS"');
    for (const exit of step === "Run E2E tests" ? ["1"] : ["0", "1"]) {
      const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FIXTURE_EXIT: exit, CHECK_RESULTS: path.join(root, "scripts/ci/check-test-results.ts") } });
      assert.notEqual(r.status, 0, `${step}: exit ${exit}`);
    }
  }
});
