import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Parallel PRs have reused REQ-SEC-022/023 and REQ-WEB-006. A duplicate id makes the VCRM ambiguous.
const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../requirements/requirements.json");

function duplicateIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const id of ids) (seen.has(id) ? dup : seen).add(id);
  return [...dup].sort();
}

test("requirements.json has no duplicate requirement id", () => {
  const doc = JSON.parse(readFileSync(file, "utf8")) as { requirements: { id: string }[] };
  assert.ok(doc.requirements.length > 0);
  assert.deepEqual(duplicateIds(doc.requirements.map((r) => r.id)), []);
});

test("duplicateIds reports each repeated id once", () => {
  assert.deepEqual(duplicateIds(["A", "B", "A", "C", "A", "B"]), ["A", "B"]);
  assert.deepEqual(duplicateIds(["A", "B"]), []);
});
