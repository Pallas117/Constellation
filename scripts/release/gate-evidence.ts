/** Deployment evidence is a full local Mac gate record, never a remote merge-only pass.
 * Exact commits are required; same-tree commits do not inherit release annotations.
 */
export function validateGateEvidence(value: unknown, commit: string, tree: string): boolean {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (!/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{40}$/.test(tree)
    || r.sha !== commit || r.tree !== tree || r.passed !== true || r.platform !== "darwin"
    || typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at))) return false;
  const section = (name: string) => r[name] as Record<string, unknown> | undefined;
  for (const name of ["test_ops", "test", "build", "quality", "ui", "verify"]) {
    if (section(name)?.exit !== 0) return false;
  }
  const tests = section("test")!, ops = section("test_ops")!, verify = section("verify")!;
  const positive = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const complete = (v: unknown) => typeof v === "string" && /^([1-9]\d*)\/\1$/.test(v);
  return positive(tests.tests) && tests.pass === tests.tests && tests.fail === 0
    && positive(ops.pass) && ops.fail === 0 && positive(ops.go_ok)
    && typeof verify.passed_at === "string" && /^[a-f0-9]{7,40}$/.test(verify.passed_at)
    && commit.startsWith(verify.passed_at) && complete(verify.vcrm) && complete(verify.fmea);
}

export function tagGateEvidence(notes: string, commit: string, tree: string): boolean {
  const lines = notes.split("\n").filter((line) => line.startsWith("Gauss-Gate-Record:"));
  if (lines.length !== 1) return false;
  try { return validateGateEvidence(JSON.parse(lines[0].slice("Gauss-Gate-Record:".length)), commit, tree); }
  catch { return false; }
}
