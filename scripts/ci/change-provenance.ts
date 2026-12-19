import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Change provenance check (GAU-370). Reads the "## Change Provenance" JSON block from a PR
 * description and reports what it claims, at the evidence level it has. Provider-neutral:
 * humans, Claude, Codex and unknown producers use the same record. Unknown origin is valid;
 * a model name is never inferred from a trailer, branch or account. Warn-only unless --enforce.
 * Schema and rollout: docs/CHANGE_PROVENANCE.md.
 */

export const ROLES = ["generator", "author", "committer", "pusher", "reviewer", "merger"] as const;
export const KINDS = ["human", "agent", "unknown"] as const;
export const ATTRIBUTIONS = ["claimed", "provider-reported", "attested", "unknown"] as const;
export const RESULTS = ["pass", "fail", "skipped", "not-run"] as const;
export const CLAIM_STATUSES = ["verified", "unverified", "contradicted"] as const;

const TOP_KEYS = ["schemaVersion", "issues", "repository", "contributors", "validation", "claims", "unknowns"];
const CONTRIBUTOR_KEYS = ["role", "kind", "attribution", "provider", "model", "runId", "evidence", "note"];
const VALIDATION_KEYS = ["check", "result", "sha", "evidence"];
const CLAIM_KEYS = ["text", "status", "evidence"];

export type ProvenanceSummary = {
  found: boolean;
  problems: string[];
  notes: string[];
  metrics: {
    contributors: Record<string, number>;
    validation: { current: number; stale: number; failed: number; notRun: number };
    claims: { verified: number; unverified: number; contradicted: number };
    unknowns: number;
  };
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const isLink = (v: unknown) => isStr(v) && (/^https:\/\/\S+$/.test(v) || /^[\w./-]+$/.test(v));
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

// Credentials and personal data never belong in a shared record (GAU-370).
const SENSITIVE: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/, "GitHub token"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/, "API key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/, "Slack token"],
  [/\b(password|passwd|secret|token)\s*[:=]\s*\S+/i, "credential assignment"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "email address (use an account handle)"],
];

/** The JSON block that follows the "## Change Provenance" heading, or null when there is none. */
export function extractRecord(body: string): string | null {
  const heading = body.search(/^#{2,3}\s*Change Provenance\s*$/im);
  if (heading < 0) return null;
  const block = body.slice(heading).match(/\n```json[^\n]*\n([\s\S]*?)\n```/);
  return block ? block[1] : "";
}

function unknownKeys(value: Record<string, unknown>, allowed: string[], where: string, problems: string[]) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${where}: unknown field "${key}"`);
}

/**
 * staleOk: a pass recorded on another commit is noted, not a problem. Only for a caller that is itself running
 * the gates on the exact head (the merge train), whose own run is then the evidence for that head.
 */
export function checkProvenance(body: string, headSha?: string, opts: { staleOk?: boolean } = {}): ProvenanceSummary {
  const summary: ProvenanceSummary = {
    found: false, problems: [], notes: [],
    metrics: {
      contributors: Object.fromEntries(ATTRIBUTIONS.map((a) => [a, 0])),
      validation: { current: 0, stale: 0, failed: 0, notRun: 0 },
      claims: { verified: 0, unverified: 0, contradicted: 0 },
      unknowns: 0,
    },
  };
  const { problems, notes, metrics } = summary;
  const text = extractRecord(body);
  if (text === null) { problems.push("missing \"## Change Provenance\" section"); return summary; }
  if (text === "") { problems.push("Change Provenance section has no json code block"); return summary; }
  summary.found = true;

  for (const [pattern, label] of SENSITIVE) if (pattern.test(text)) problems.push(`record contains a ${label}; remove it`);

  let record: unknown;
  try { record = JSON.parse(text); } catch { problems.push("Change Provenance block is not valid JSON"); return summary; }
  if (!isObj(record)) { problems.push("Change Provenance block must be a JSON object"); return summary; }
  unknownKeys(record, TOP_KEYS, "record", problems);
  if (record.schemaVersion !== 1) problems.push("schemaVersion must be 1");

  const issues = record.issues;
  if (!Array.isArray(issues) || issues.length === 0) problems.push("issues must list at least one tracked issue, e.g. GAU-370");
  else for (const id of issues) {
    if (typeof id !== "string" || !/^[A-Z][A-Z0-9]*-\d+$/.test(id)) problems.push(`issues: "${String(id)}" is not an issue identifier`);
    else if (/-0+$/.test(id)) problems.push(`issues: "${id}" is the template placeholder; name the tracked issue`);
  }
  if (record.repository !== undefined && (typeof record.repository !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(record.repository))) problems.push("repository must look like owner/name");

  const contributors = record.contributors;
  if (!Array.isArray(contributors) || contributors.length === 0) problems.push("contributors must list at least one role, even if its producer is unknown");
  else contributors.forEach((c, i) => {
    const where = `contributors[${i}]`;
    if (!isObj(c)) { problems.push(`${where} must be an object`); return; }
    unknownKeys(c, CONTRIBUTOR_KEYS, where, problems);
    if (!oneOf(ROLES, c.role)) problems.push(`${where}.role must be one of ${ROLES.join(", ")}`);
    if (!oneOf(KINDS, c.kind)) problems.push(`${where}.kind must be one of ${KINDS.join(", ")}`);
    if (!oneOf(ATTRIBUTIONS, c.attribution)) { problems.push(`${where}.attribution must be one of ${ATTRIBUTIONS.join(", ")}`); return; }
    metrics.contributors[c.attribution] += 1;
    const names = ["provider", "model", "runId"].filter((k) => c[k] !== undefined);
    for (const k of names) if (!isStr(c[k])) problems.push(`${where}.${k} must be a non-empty string`);
    if (c.attribution === "unknown" && names.length) problems.push(`${where}: unknown attribution cannot name ${names.join(", ")}; record it as claimed with its source, or leave it out`);
    if ((c.attribution === "provider-reported" || c.attribution === "attested") && !isLink(c.evidence)) problems.push(`${where}: ${c.attribution} attribution needs an evidence link`);
    if (c.attribution === "attested") notes.push(`${where}: attestation is recorded, not verified by this check`);
    if (c.evidence !== undefined && !isLink(c.evidence)) problems.push(`${where}.evidence must be an https link or a repository path`);
  });

  const validation = record.validation;
  if (!Array.isArray(validation) || validation.length === 0) problems.push("validation must list at least one check, using result \"not-run\" when none ran");
  else validation.forEach((v, i) => {
    const where = `validation[${i}]`;
    if (!isObj(v)) { problems.push(`${where} must be an object`); return; }
    unknownKeys(v, VALIDATION_KEYS, where, problems);
    if (!isStr(v.check)) problems.push(`${where}.check must name the command or gate`);
    if (!oneOf(RESULTS, v.result)) { problems.push(`${where}.result must be one of ${RESULTS.join(", ")}`); return; }
    if (v.evidence !== undefined && !isLink(v.evidence)) problems.push(`${where}.evidence must be an https link or a repository path`);
    if (v.result === "not-run" || v.result === "skipped") { metrics.validation.notRun += 1; return; }
    if (!isSha(v.sha)) { problems.push(`${where}: a ${v.result} result needs the full 40-character commit it ran on`); return; }
    if (v.result === "fail") { metrics.validation.failed += 1; return; }
    if (!headSha) { notes.push(`${where}: head commit not given, so freshness was not checked`); metrics.validation.current += 1; return; }
    if (v.sha === headSha) metrics.validation.current += 1;
    else {
      metrics.validation.stale += 1;
      const stale = `${where}: passed at ${v.sha.slice(0, 12)}, but the head is ${headSha.slice(0, 12)}`;
      if (opts.staleOk) notes.push(`${stale}; this run on the head supersedes it`);
      else problems.push(`${stale}; rerun on the head or record it as not-run`);
    }
  });

  const claims = record.claims;
  if (claims !== undefined && !Array.isArray(claims)) problems.push("claims must be a list");
  else ((claims ?? []) as unknown[]).forEach((c, i) => {
    const where = `claims[${i}]`;
    if (!isObj(c)) { problems.push(`${where} must be an object`); return; }
    unknownKeys(c, CLAIM_KEYS, where, problems);
    if (!isStr(c.text)) problems.push(`${where}.text must state the claim`);
    if (!oneOf(CLAIM_STATUSES, c.status)) { problems.push(`${where}.status must be one of ${CLAIM_STATUSES.join(", ")}`); return; }
    metrics.claims[c.status] += 1;
    if (c.status === "verified" && !isLink(c.evidence)) problems.push(`${where}: a verified claim needs an evidence link`);
    if (c.status === "contradicted") problems.push(`${where}: contradicted claim; correct the description or the change before merge`);
  });

  const unknowns = record.unknowns;
  if (unknowns !== undefined && (!Array.isArray(unknowns) || !unknowns.every(isStr))) problems.push("unknowns must be a list of short statements");
  else metrics.unknowns = ((unknowns ?? []) as unknown[]).length;
  return summary;
}

export function formatReport(summary: ProvenanceSummary, enforce: boolean, actions = !!process.env.GITHUB_ACTIONS): string {
  const prefix = actions ? `::${enforce ? "error" : "warning"} title=Change provenance::` : enforce ? "FAIL " : "WARN ";
  const lines = summary.problems.map((p) => prefix + p);
  for (const n of summary.notes) lines.push(`NOTE ${n}`);
  lines.push(`provenance metrics ${JSON.stringify(summary.metrics)}`);
  lines.push(summary.problems.length ? `${summary.problems.length} provenance problem(s)${enforce ? "" : " (warning only)"}` : "provenance record OK");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const value = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const file = value("--body-file"), envName = value("--body-env"), head = value("--head") || undefined;
  if (!file && !envName) {
    console.error("usage: change-provenance.ts (--body-file <pr.md> | --body-env <VAR>) [--head <sha>] [--stale-ok] [--enforce] [--json]");
    process.exit(2);
  }
  if (head !== undefined && !isSha(head)) { console.error("--head must be a full 40-character commit"); process.exit(2); }
  const body = file ? readFileSync(file, "utf8") : process.env[envName!] ?? "";
  const enforce = args.includes("--enforce");
  const summary = checkProvenance(body, head, { staleOk: args.includes("--stale-ok") });
  console.log(args.includes("--json") ? JSON.stringify(summary, null, 2) : formatReport(summary, enforce));
  if (enforce && summary.problems.length) process.exit(1);
}
