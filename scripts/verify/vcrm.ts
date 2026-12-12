/**
 * Verification cross-reference matrix (VCRM) for the Constellation requirements baseline (GAU-120).
 * NASA SP-2016-6105 Rev 2 §5.3: every requirement has a verification method and evidence.
 */

export type Method = "T" | "A" | "I" | "D";
export type TestOutcome = "pass" | "fail" | "skipped";

export interface Requirement {
  id: string;
  title: string;
  statement: string;
  rationale: string;
  parent: string;
  method: Method;
  owner: string;
  /** Exact test names (method T). */
  verifiedBy?: string[];
  /** Repo-relative paths (methods A, I, D). */
  evidence?: string[];
}

export interface Baseline {
  version: string;
  requirements: Requirement[];
}

export interface RowResult {
  id: string;
  title: string;
  method: Method;
  parent: string;
  status: "verified" | "failed" | "unverified";
  evidence: Array<{ ref: string; outcome: TestOutcome | "missing" | "present" }>;
  problems: string[];
}

const ENTITIES: Record<string, string> = { "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&" };
const unescapeXml = (s: string) => s.replace(/&(quot|apos|lt|gt|amp);/g, (m) => ENTITIES[m]);
const rank: Record<TestOutcome, number> = { pass: 0, skipped: 1, fail: 2 };

/**
 * Test outcomes by name from a JUnit report: Node's test runner, or the bash ops tests
 * (scripts/ops/junit.sh). A name seen more than once keeps its worst outcome.
 */
export function parseJunit(xml: string): Map<string, TestOutcome> {
  const out = new Map<string, TestOutcome>();
  // Node's reporter leaves ">" unescaped inside attribute values (e.g. "L1 -> Earth"), so read
  // attributes as quoted strings instead of stopping at the first ">".
  const re = /<testcase\b((?:[^>"]|"[^"]*")*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const name = /\bname="([^"]*)"/.exec(m[1])?.[1];
    if (name === undefined) continue;
    const body = m[3] ?? "";
    const outcome: TestOutcome = /<failure\b|<error\b/.test(body) ? "fail" : /<skipped\b/.test(body) ? "skipped" : "pass";
    const key = unescapeXml(name);
    const prev = out.get(key);
    if (!prev || rank[outcome] > rank[prev]) out.set(key, outcome);
  }
  return out;
}

/**
 * Test outcomes by Go test name from `go test -json` output (tools/argo). Lines that are not JSON
 * (build chatter) are ignored; only per-test pass/fail/skip events count, so package events and
 * output lines never become outcomes. A name seen twice (a rerun) keeps its worst outcome.
 */
export function parseGoTestJson(text: string): Map<string, TestOutcome> {
  const out = new Map<string, TestOutcome>();
  const actions: Record<string, TestOutcome> = { pass: "pass", fail: "fail", skip: "skipped" };
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let ev: { Action?: string; Test?: string };
    try {
      ev = JSON.parse(line) as { Action?: string; Test?: string };
    } catch {
      continue;
    }
    const outcome = ev.Action ? actions[ev.Action] : undefined;
    if (!ev.Test || !outcome) continue;
    const prev = out.get(ev.Test);
    if (!prev || rank[outcome] > rank[prev]) out.set(ev.Test, outcome);
  }
  return out;
}

/** Outcomes from several reports (node's, the bash ops tests'): a name in more than one keeps its worst outcome. */
export function mergeOutcomes(...reports: Map<string, TestOutcome>[]): Map<string, TestOutcome> {
  const out = new Map<string, TestOutcome>();
  for (const report of reports) {
    for (const [name, outcome] of report) {
      const prev = out.get(name);
      if (!prev || rank[outcome] > rank[prev]) out.set(name, outcome);
    }
  }
  return out;
}

/** A verifiedBy entry such as "[REQ-SEC-003]" or "[FM-07]": a tag, not a test name. */
const TAG_REF = /^\[[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+\]$/;

/**
 * The tests one verifiedBy entry points at. An exact name matches that test only. A tag entry
 * ("[REQ-SEC-003]") matches every test whose name contains the tag, brackets included, so
 * "[REQ-SEC-0031]" is not a match and a test can be reworded without breaking traceability
 * (GAU-292). An empty list means nothing matched.
 */
export function resolveRef(ref: string, outcomes: Map<string, TestOutcome>): Array<{ name: string; outcome: TestOutcome }> {
  if (!TAG_REF.test(ref)) {
    const outcome = outcomes.get(ref);
    return outcome ? [{ name: ref, outcome }] : [];
  }
  return [...outcomes].filter(([name]) => name.includes(ref)).map(([name, outcome]) => ({ name, outcome }));
}

const missingRef = (ref: string) =>
  TAG_REF.test(ref) ? `no test carries the tag "${ref}"` : `test not found (renamed or removed?): "${ref}"`;

export function validateBaseline(baseline: Baseline): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of baseline.requirements) {
    if (!/^REQ-[A-Z]+-\d{3}$/.test(r.id)) problems.push(`${r.id}: id must look like REQ-ABC-001`);
    if (seen.has(r.id)) problems.push(`${r.id}: duplicate id`);
    seen.add(r.id);
    if (!/\bshall\b/.test(r.statement)) problems.push(`${r.id}: statement must use "shall"`);
    for (const f of ["title", "rationale", "parent", "owner"] as const) if (!r[f]) problems.push(`${r.id}: missing ${f}`);
    if (!["T", "A", "I", "D"].includes(r.method)) problems.push(`${r.id}: method must be T, A, I or D`);
    if (r.method === "T" && !(r.verifiedBy?.length)) problems.push(`${r.id}: method T needs verifiedBy tests`);
    if (r.method !== "T" && !(r.evidence?.length)) problems.push(`${r.id}: method ${r.method} needs evidence paths`);
  }
  return problems;
}

/** One row per requirement. `exists` answers whether an A/I/D evidence path is present. */
export function buildMatrix(
  baseline: Baseline,
  outcomes: Map<string, TestOutcome>,
  exists: (path: string) => boolean,
): RowResult[] {
  return baseline.requirements.map((r) => {
    const problems: string[] = [];
    const evidence: RowResult["evidence"] = [];
    if (r.method === "T") {
      for (const ref of r.verifiedBy ?? []) {
        const matches = resolveRef(ref, outcomes);
        if (!matches.length) {
          evidence.push({ ref, outcome: "missing" });
          problems.push(missingRef(ref));
        }
        for (const { name, outcome } of matches) {
          evidence.push({ ref: name === ref ? name : `${ref} → ${name}`, outcome });
          if (outcome === "fail") problems.push(`test failed: "${name}"`);
          else if (outcome === "skipped") problems.push(`test skipped: "${name}"`);
        }
      }
    } else {
      for (const path of r.evidence ?? []) {
        const present = exists(path);
        evidence.push({ ref: path, outcome: present ? "present" : "missing" });
        if (!present) problems.push(`evidence missing: ${path}`);
      }
    }
    const anyFail = evidence.some((e) => e.outcome === "fail");
    return {
      id: r.id,
      title: r.title,
      method: r.method,
      parent: r.parent,
      status: problems.length === 0 ? "verified" : anyFail ? "failed" : "unverified",
      evidence,
      problems,
    };
  });
}

export function renderMarkdown(rows: RowResult[], meta: { version: string; commit: string; generatedAt: string }): string {
  const verified = rows.filter((r) => r.status === "verified").length;
  const icon = { verified: "✅", failed: "❌", unverified: "⚠️" } as const;
  const lines = [
    `# Verification matrix (VCRM)`,
    ``,
    `Baseline ${meta.version} · commit \`${meta.commit}\` · ${meta.generatedAt}`,
    ``,
    `**${verified}/${rows.length} requirements verified.** Methods: T test, A analysis, I inspection, D demonstration.`,
    ``,
    `| Requirement | Method | Parent | Status | Evidence |`,
    `|---|---|---|---|---|`,
    ...rows.map((r) => {
      const ev = r.evidence.map((e) => `${e.outcome === "pass" || e.outcome === "present" ? "✓" : "✗"} ${e.ref.replace(/\|/g, "\\|")}`).join("<br>");
      return `| ${r.id} ${r.title} | ${r.method} | ${r.parent} | ${icon[r.status]} ${r.status} | ${ev} |`;
    }),
  ];
  const problems = rows.filter((r) => r.problems.length);
  if (problems.length) {
    lines.push("", "## Problems", "", ...problems.flatMap((r) => r.problems.map((p) => `- **${r.id}**: ${p}`)));
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------
// FMEA (GAU-121, NASA SP-2016-6105 §6.4): rows link failure modes to fault-injection tests.

export interface FmeaRow {
  id: string;
  item: string;
  failureMode: string;
  effect: string;
  detection: string;
  mitigation: string;
  severity: number;
  likelihood: number;
  residualLikelihood: number;
  verifiedBy: string[];
  gap?: string;
}

export interface FmeaResult {
  id: string;
  item: string;
  failureMode: string;
  risk: number;
  residualRisk: number;
  status: "mitigated" | "gap" | "broken";
  problems: string[];
  gap?: string;
}

/** Residual risk at or above this (S x L on the 5x5 matrix) is reported as high. */
export const HIGH_RESIDUAL_RISK = 12;

export function buildFmea(rows: FmeaRow[], outcomes: Map<string, TestOutcome>): FmeaResult[] {
  return rows.map((r) => {
    const problems: string[] = [];
    for (const ref of r.verifiedBy) {
      const matches = resolveRef(ref, outcomes);
      if (!matches.length) problems.push(missingRef(ref));
      for (const { name, outcome } of matches) if (outcome !== "pass") problems.push(`test ${outcome}: "${name}"`);
    }
    for (const [k, v] of [["severity", r.severity], ["likelihood", r.likelihood], ["residualLikelihood", r.residualLikelihood]] as const) {
      if (!Number.isInteger(v) || v < 1 || v > 5) problems.push(`${k} must be an integer 1-5`);
    }
    if (!r.verifiedBy.length && !r.gap) problems.push("no verifying test and no gap recorded");
    return {
      id: r.id,
      item: r.item,
      failureMode: r.failureMode,
      risk: r.severity * r.likelihood,
      residualRisk: r.severity * r.residualLikelihood,
      status: problems.length ? "broken" : r.gap ? "gap" : "mitigated",
      problems,
      gap: r.gap,
    };
  });
}

export function renderFmeaMarkdown(rows: FmeaResult[]): string {
  const icon = { mitigated: "✅", gap: "⚠️", broken: "❌" } as const;
  const lines = [
    "",
    "## FMEA (ingest pipeline and operations)",
    "",
    `${rows.filter((r) => r.status === "mitigated").length}/${rows.length} failure modes mitigated with passing evidence; ` +
      `${rows.filter((r) => r.status === "gap").length} open gaps; ` +
      `${rows.filter((r) => r.residualRisk >= HIGH_RESIDUAL_RISK).length} with high residual risk (≥ ${HIGH_RESIDUAL_RISK}).`,
    "",
    "| ID | Item: failure mode | Risk → residual | Status | Gap |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.item}: ${r.failureMode} | ${r.risk} → ${r.residualRisk}${r.residualRisk >= HIGH_RESIDUAL_RISK ? " **HIGH**" : ""} | ${icon[r.status]} ${r.status} | ${r.gap ?? ""} |`),
  ];
  return lines.join("\n") + "\n";
}
