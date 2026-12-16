/**
 * Verified-tag-only deploys with a health check and automatic rollback (GAU-123).
 * NASA SP-2016-6105 Rev 2 §6.5 configuration management, §5.5 transition.
 *
 *   npm run deploy -- v1.2.3 [--checkout PATH] [--dry-run]
 *   npm run rollback -- [--checkout PATH]
 *
 * The checkout defaults to $GAUSS_LIVE_CHECKOUT. Commands can be overridden for tests or other hosts:
 *   GAUSS_INSTALL_CMD  (default: npm ci)
 *   GAUSS_RESTART_CMD  (default: bash scripts/ops/gauss-services.sh restart)
 *   GAUSS_HEALTH_CMD   (default: npm run --silent tpm). Exit 0/1 healthy (green/amber); 2 red or 3 unreachable fail.
 *   GAUSS_HEALTH_WAIT_MS (default 20000) before the health check.
 *   GAUSS_EVENTS_LOG   (default ~/Library/Logs/gauss/events.jsonl): deploy/rollback events in the
 *                      same format as scripts/ops/gauss-services.sh's event() (GAU-164).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { tagGateEvidence } from "./gate-evidence.ts";

export interface DeployOptions {
  checkout: string;
  installCmd: string;
  restartCmd: string;
  healthCmd: string;
  healthWaitMs: number;
  dryRun?: boolean;
  log?: (msg: string) => void;
  /** events.jsonl to append deploy/rollback events to; none when unset (tests). */
  eventsLog?: string;
}

export interface HistoryEntry {
  action: "deploy" | "rollback" | "auto-rollback";
  ref: string;
  commit: string;
  from: string;
  at: string;
  result: "ok" | "failed";
}

export function defaultOptions(checkout: string): DeployOptions {
  return {
    checkout,
    installCmd: process.env.GAUSS_INSTALL_CMD ?? "npm ci",
    restartCmd: process.env.GAUSS_RESTART_CMD ?? "bash scripts/ops/gauss-services.sh restart",
    healthCmd: process.env.GAUSS_HEALTH_CMD ?? "npm run --silent tpm",
    healthWaitMs: Number(process.env.GAUSS_HEALTH_WAIT_MS ?? 20_000),
    eventsLog: process.env.GAUSS_EVENTS_LOG ?? path.join(os.homedir(), "Library/Logs/gauss/events.jsonl"),
  };
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const gitOk = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd }).status === 0;
const sh = (cwd: string, cmd: string) => spawnSync("sh", ["-c", cmd], { cwd, stdio: "inherit" }).status ?? 1;
// Keep the protection code in memory: activating an older release can remove its file.
const protectedCheckout = readFileSync(new URL("./protected-checkout.sh", import.meta.url), "utf8");
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function historyPath(checkout: string): string {
  // Inside .git: per-checkout, never committed.
  return path.join(git(checkout, "rev-parse", "--absolute-git-dir"), "gauss-deploy-history.jsonl");
}

export function readHistory(checkout: string): HistoryEntry[] {
  const p = historyPath(checkout);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as HistoryEntry);
}

function record(o: DeployOptions, e: HistoryEntry) {
  appendFileSync(historyPath(o.checkout), JSON.stringify(e) + "\n");
  if (!o.eventsLog) return;
  const event = e.action === "deploy" ? "deploy" : "rollback";
  appendEvent(o.eventsLog, o.checkout, {
    event, label: e.ref, reason: `${e.action} ${e.from} -> ${e.ref}: ${e.result}`,
    from: e.from, to: e.commit, result: e.result, via: "npm run deploy",
  });
}

const out = (cmd: string, ...args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5_000 });
  return r.status === 0 ? r.stdout : "";
};
const int = (s: string | undefined) => (s !== undefined && /^-?\d+$/.test(s) ? Number(s) : null);
/** Same rule as the shell's redact(): no credentials in URLs, query strings or key=/token= values in a log. */
export const redact = (s: string) =>
  s.replace(/(:\/\/)[^/@ ]+@/g, "$1")
    .replace(/(https?:\/\/[^ ?"]*)\?[^ "]*/g, "$1?<redacted>")
    .replace(/([A-Za-z_]*(token|secret|password|key))=[^ &"]+/gi, "$1=<redacted>");

export interface OpsEvent {
  event: "deploy" | "rollback";
  label: string;
  reason: string;
  [extra: string]: string | number | boolean | null;
}

/** Append one line to events.jsonl in gauss-services.sh's format; never throws (a log must not fail a deploy). */
export function appendEvent(file: string, checkout: string, e: OpsEvent, maxKb = Number(process.env.GAUSS_EVENTS_MAX_KB ?? 5120)) {
  try {
    const live = spawnSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" });
    const ready = path.join(os.homedir(), "Library/Application Support/Gauss/fallback/ready");
    const fb = existsSync(ready) ? readFileSync(ready, "utf8").split(" ")[0] : "";
    const batt = out("pmset", "-g", "batt");
    const swap = /used = ([\d.]+)M/.exec(out("sysctl", "-n", "vm.swapusage"))?.[1];
    const fields: Record<string, unknown> = {
      ts: new Date().toISOString().slice(0, 19) + "Z",
      host: os.hostname().split(".")[0],
      event: e.event, label: e.label, reason: redact(e.reason),
      live_sha: live.status === 0 ? live.stdout.trim() : null,
      fallback_sha: /^[0-9a-f]{7,40}$/.test(fb) ? fb : null,
      pressure: int(out("sysctl", "-n", "kern.memorystatus_vm_pressure_level").trim()),
      swap_mb: swap ? Math.trunc(Number(swap)) : null,
      battery: int(/(\d+)%/.exec(batt)?.[1]),
      on_ac: batt.includes("'AC Power'"),
    };
    for (const [k, v] of Object.entries(e)) if (!(k in fields)) fields[k] = typeof v === "string" ? redact(v) : v;
    mkdirSync(path.dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size >= maxKb * 1024) renameSync(file, `${file}.1`);
    appendFileSync(file, JSON.stringify(fields) + "\n");
  } catch {
    /* best effort */
  }
}

/** Resolve once: annotation, ancestry and activation must refer to the same immutable object. */
function releaseTarget(o: DeployOptions, tag: string): { problems: string[]; commit: string } {
  const problems: string[] = [];
  if (!/^v\d+\.\d+\.\d+([.-][0-9A-Za-z.-]+)?$/.test(tag)) return { problems: [`not a release tag: ${tag}`], commit: "" };
  if (!gitOk(o.checkout, "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`)) {
    return { problems: [`tag ${tag} not found (fetch tags first)`], commit: "" };
  }
  const object = git(o.checkout, "rev-parse", `refs/tags/${tag}`);
  if (git(o.checkout, "cat-file", "-t", object) !== "tag") return { problems: [`${tag} carries no verify evidence (annotated tag required)`], commit: "" };
  if (!gitOk(o.checkout, "rev-parse", "--verify", "--quiet", `${object}^{commit}`)) {
    return { problems: [`${tag} does not resolve to a commit`], commit: "" };
  }
  const commit = git(o.checkout, "rev-parse", `${object}^{commit}`);
  if (!gitOk(o.checkout, "merge-base", "--is-ancestor", commit, "origin/main")) problems.push(`${tag} is not on origin/main`);
  const notes = git(o.checkout, "cat-file", "tag", object);
  const tree = git(o.checkout, "rev-parse", `${commit}^{tree}`);
  if (!tagGateEvidence(notes, commit, tree)) problems.push(`${tag} carries no verify evidence matching its full commit/tree and mandatory local Mac gates (tag with scripts/release/create-tag.sh)`);
  if (hasCodeChanges(o.checkout)) problems.push("live checkout has local changes");
  return { problems, commit };
}

/** Reasons a tag may not be deployed to this checkout; empty when it may. */
export function preflight(o: DeployOptions, tag: string): string[] {
  return releaseTarget(o, tag).problems;
}

function hasCodeChanges(checkout: string): boolean {
  // Runtime data may be dirty; the protected checkout handles its tracking transitions.
  return !!git(checkout, "status", "--porcelain", "--untracked-files=no", "--", ".", ":(exclude)data", ":(exclude)ml/models");
}

/** Switch the checkout to `ref`, install, restart, wait, health-check. True when healthy. */
function activate(o: DeployOptions, ref: string): boolean {
  const log = o.log ?? console.log;
  const checkout = spawnSync("bash", ["-s", "--", o.checkout, ref], { input: protectedCheckout, encoding: "utf8" });
  if (checkout.status !== 0) {
    throw new Error(`protected checkout refused ${ref}: ${checkout.stderr}`);
  }
  if (sh(o.checkout, o.installCmd) !== 0) return (log(`install failed at ${ref}`), false);
  if (sh(o.checkout, o.restartCmd) !== 0) return (log(`restart failed at ${ref}`), false);
  if (o.healthWaitMs > 0) sleep(o.healthWaitMs);
  const health = sh(o.checkout, o.healthCmd);
  log(`health check at ${ref}: exit ${health}`);
  return health === 0 || health === 1; // green/insufficient or amber
}

function currentRef(checkout: string): { ref: string; commit: string } {
  const commit = git(checkout, "rev-parse", "HEAD");
  const tag = spawnSync("git", ["describe", "--tags", "--exact-match", "HEAD"], { cwd: checkout, encoding: "utf8" });
  return { ref: tag.status === 0 ? tag.stdout.trim() : commit, commit };
}

export function deploy(o: DeployOptions, tag: string): { ok: boolean; problems: string[] } {
  const log = o.log ?? console.log;
  if (!gitOk(o.checkout, "fetch", "--quiet", "--tags", "origin", "+refs/heads/main:refs/remotes/origin/main")) {
    return { ok: false, problems: ["fetch failed; refusing cached main/tag evidence"] };
  }
  const { problems, commit } = releaseTarget(o, tag);
  if (problems.length) return { ok: false, problems };
  const from = currentRef(o.checkout);
  if (o.dryRun) {
    log(`dry run: would deploy ${tag} (from ${from.ref}) in ${o.checkout}`);
    return { ok: true, problems: [] };
  }
  let healthy: boolean;
  try { healthy = activate(o, commit); }
  catch (e) { return { ok: false, problems: [String(e)] }; }
  record(o, { action: "deploy", ref: tag, commit, from: from.ref, at: new Date().toISOString(), result: healthy ? "ok" : "failed" });
  if (healthy) {
    log(`deployed ${tag}`);
    return { ok: true, problems: [] };
  }
  log(`${tag} unhealthy: rolling back to ${from.ref}`);
  let back = false, checkoutFailed = false;
  try { back = activate(o, from.commit); }
  catch (e) { checkoutFailed = true; log(String(e)); }
  record(o, { action: "auto-rollback", ref: from.ref, commit: from.commit, from: tag, at: new Date().toISOString(), result: back ? "ok" : "failed" });
  if (checkoutFailed) return { ok: false, problems: [`${tag} failed; protected rollback to ${from.ref} refused. Inspect checkout and preserved .gauss-keep files before recovery.`] };
  return { ok: false, problems: [`${tag} failed its health check; rolled back to ${from.ref}${back ? "" : " (rollback ALSO unhealthy)"}`] };
}

/**
 * The release to go back to. The history is read as a stack: a healthy deploy pushes, a rollback drops
 * everything above its target, so a release that was rolled away from is never a target again (GAU-335).
 */
function previousRelease(history: HistoryEntry[], nowCommit: string): HistoryEntry | undefined {
  const stack: HistoryEntry[] = [];
  for (const e of history) {
    if (e.action === "deploy" && e.result === "ok") stack.push(e);
    if (e.action === "rollback") {
      const at = stack.findLastIndex((s) => s.commit === e.commit);
      if (at >= 0) stack.length = at + 1;
    }
  }
  return stack.findLast((e) => e.commit !== nowCommit);
}

/** Return to the release deployed before the current one. */
export function rollback(o: DeployOptions): { ok: boolean; problems: string[] } {
  const log = o.log ?? console.log;
  if (hasCodeChanges(o.checkout)) return { ok: false, problems: ["live checkout has local changes"] };
  const now = currentRef(o.checkout);
  const target = previousRelease(readHistory(o.checkout), now.commit);
  if (!target) return { ok: false, problems: ["no earlier healthy deploy in history"] };
  if (o.dryRun) {
    log(`dry run: would roll back ${now.ref} → ${target.ref}`);
    return { ok: true, problems: [] };
  }
  let healthy: boolean;
  try { healthy = activate(o, target.commit); }
  catch (e) { return { ok: false, problems: [String(e)] }; }
  record(o, { action: "rollback", ref: target.ref, commit: target.commit, from: now.ref, at: new Date().toISOString(), result: healthy ? "ok" : "failed" });
  return healthy ? { ok: true, problems: [] } : { ok: false, problems: [`rolled back to ${target.ref} but it is unhealthy`] };
}

if (import.meta.main ?? process.argv[1]?.endsWith("deploy.ts")) {
  const args = process.argv.slice(2);
  const flag = (n: string) => args.includes(n);
  const value = (n: string) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : undefined);
  const checkout = value("--checkout") ?? process.env.GAUSS_LIVE_CHECKOUT;
  if (!checkout) {
    console.error("set --checkout PATH or GAUSS_LIVE_CHECKOUT");
    process.exit(2);
  }
  const o = { ...defaultOptions(path.resolve(checkout)), dryRun: flag("--dry-run") };
  const tag = args.find((a) => /^v\d/.test(a));
  const result = flag("--rollback") ? rollback(o) : tag ? deploy(o, tag) : { ok: false, problems: ["usage: deploy vX.Y.Z | --rollback"] };
  result.problems.forEach((p) => console.error(`✗ ${p}`));
  process.exit(result.ok ? 0 : 1);
}
