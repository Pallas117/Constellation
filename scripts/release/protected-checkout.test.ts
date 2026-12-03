import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const helper = path.join(import.meta.dirname, "protected-checkout.sh");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "carry-safety-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q"); git(dir, "config", "user.name", "fixture"); git(dir, "config", "user.email", "fixture@example.invalid");
  const rel = "data/bedrock/telemetry.jsonl", file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "baseline\n"); writeFileSync(path.join(dir, "code"), "old");
  git(dir, "add", "."); git(dir, "commit", "-qm", "tracked");
  const tracked = git(dir, "rev-parse", "HEAD");
  git(dir, "rm", "--cached", rel); writeFileSync(path.join(dir, ".gitignore"), rel + "\n");
  writeFileSync(path.join(dir, "code"), "new"); git(dir, "add", "."); git(dir, "commit", "-qm", "ignored");
  const ignored = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "--detach", tracked);
  writeFileSync(file, "runtime\n");
  const run = (to: string) => spawnSync("bash", [helper, dir, to], { encoding: "utf8" });
  return { dir, rel, file, tracked, ignored, run };
}

test("protected checkout carries dirty runtime data both ways and preserves inode", (t) => {
  const f = fixture(t), inode = statSync(f.file).ino;
  assert.equal(f.run(f.ignored).status, 0);
  writeFileSync(f.file, "new runtime\n");
  assert.equal(f.run(f.tracked).status, 0);
  assert.equal(readFileSync(f.file, "utf8"), "new runtime\n");
  assert.equal(statSync(f.file).ino, inode);
});
test("refused checkout restores the index without changing runtime data; retry can recover", (t) => {
  const f = fixture(t), inode = statSync(f.file).ino;
  writeFileSync(path.join(f.dir, "code"), "local code");
  const before = git(f.dir, "status", "--porcelain");
  assert.notEqual(f.run(f.ignored).status, 0);
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.tracked);
  assert.equal(git(f.dir, "status", "--porcelain"), before);
  assert.equal(readFileSync(f.file, "utf8"), "runtime\n");
  assert.equal(statSync(f.file).ino, inode);
  git(f.dir, "checkout", "--", "code");
  assert.equal(f.run(f.ignored).status, 0);
});
test("interrupted recovery restores the kept inode; conflicting recovery copies remain intact", (t) => {
  const f = fixture(t), inode = statSync(f.file).ino;
  renameSync(f.file, `${f.file}.gauss-keep`);
  assert.equal(f.run(f.ignored).status, 0);
  assert.equal(statSync(f.file).ino, inode);
  writeFileSync(`${f.file}.gauss-keep`, "other runtime\n");
  assert.notEqual(f.run(f.tracked).status, 0);
  assert.equal(readFileSync(f.file, "utf8"), "runtime\n");
  assert.equal(readFileSync(`${f.file}.gauss-keep`, "utf8"), "other runtime\n");
});
test("symlink and directory transitions are refused before data is modified", (t) => {
  const f = fixture(t);
  git(f.dir, "checkout", "--", f.rel);
  rmSync(f.file); symlinkSync("../../../outside", f.file);
  git(f.dir, "add", f.rel); git(f.dir, "commit", "-qm", "unsafe symlink");
  const symlink = git(f.dir, "rev-parse", "HEAD");
  git(f.dir, "checkout", "-q", "--detach", f.tracked);
  writeFileSync(f.file, "runtime\n");
  assert.notEqual(f.run(symlink).status, 0);
  assert.equal(readFileSync(f.file, "utf8"), "runtime\n");
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.tracked);
  assert.equal(existsSync(`${f.file}.gauss-keep`), false);
  git(f.dir, "checkout", "--", f.rel); rmSync(f.file); mkdirSync(f.file);
  writeFileSync(path.join(f.file, "child"), "new subtree"); git(f.dir, "add", "."); git(f.dir, "commit", "-qm", "unsafe directory");
  const directory = git(f.dir, "rev-parse", "HEAD");
  git(f.dir, "checkout", "-q", "--detach", f.tracked); writeFileSync(f.file, "runtime\n");
  assert.notEqual(f.run(directory).status, 0);
  assert.equal(readFileSync(f.file, "utf8"), "runtime\n");
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.tracked);
});
test("staged changes are refused without rewriting the index or data", (t) => {
  const f = fixture(t);
  git(f.dir, "add", f.rel);
  const index = git(f.dir, "write-tree");
  assert.notEqual(f.run(f.ignored).status, 0);
  assert.equal(git(f.dir, "write-tree"), index);
  assert.equal(readFileSync(f.file, "utf8"), "runtime\n");
});

test("service checkout bridge keeps protection available when the target predates the helper", (t) => {
  const f = fixture(t), inode = statSync(f.file).ino;
  const ops = readFileSync(path.join(import.meta.dirname, "../ops/gauss-services.sh"), "utf8");
  const bridge = ops.match(/^carry_checkout\(\)[\s\S]*?^}/m)![0];
  const opsDir = path.join(f.dir, "scripts/ops"), releaseDir = path.join(f.dir, "scripts/release");
  mkdirSync(opsDir, { recursive: true }); mkdirSync(releaseDir, { recursive: true });
  const entry = path.join(opsDir, "gauss-services.sh");
  writeFileSync(entry, bridge);
  writeFileSync(path.join(releaseDir, "protected-checkout.sh"), readFileSync(helper));
  git(f.dir, "add", "scripts"); git(f.dir, "commit", "-qm", "protected tooling");
  const tooling = git(f.dir, "rev-parse", "HEAD");
  const result = spawnSync("bash", ["-euc", `source "$1"; carry_checkout "$2" "$3"; test ! -e "$2/scripts/release/protected-checkout.sh"; carry_checkout "$2" "$4"`, "fixture", entry, f.dir, f.ignored, tooling], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.dir, "rev-parse", "HEAD"), tooling);
  assert.equal(readFileSync(f.file, "utf8"), "runtime\n");
  assert.equal(statSync(f.file).ino, inode);
});
