#!/usr/bin/env node
// agent-doctor: report which AI-agent policy is active on this machine and whether automatic
// (unattended) mode is allowed for a profile. REPORT-ONLY: it changes no setting, starts nothing,
// and never opens a file matching the policy's secret_paths (every read goes through readConfig).
//
//   node scripts/agents/agent-doctor.mjs [--profile inspect|bounded-develop|release-admin]
//        [--json] [--summary] [--require-automatic] [--home DIR] [--root DIR]
//   node scripts/agents/agent-doctor.mjs --can read|write|net|git <target> [--profile P]
//
// Exit: 0 report printed; 2 with --require-automatic when automatic mode is BLOCKED for every
// detected client (a launcher can refuse to start); 3 for --can when the action is denied; 1 on error.
// Policy: .agents/policy.json (versioned, public). Machine specifics: the private local overlay
// named in the policy (GAUSS_AGENT_LOCAL or ~/.config/gauss/agent-local.json). No overlay means the
// halt, checkpoint and budget prerequisites are unknown, so automatic mode is BLOCKED.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function loadPolicy(root = ROOT_DEFAULT) {
  const p = path.join(root, '.agents/policy.json');
  const policy = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (policy.policy !== 'gauss-agent-policy' || !/^\d+\.\d+\.\d+$/.test(policy.version || '')) {
    throw new Error(`${p}: not a gauss-agent-policy with a semver version`);
  }
  return { ...policy, _path: p, _sha: sha(fs.readFileSync(p)) };
}

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12); }

function globRe(g) {
  return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');
}

// A path is secret when any positive pattern matches its basename (or, for patterns with a '/',
// any trailing run of its segments) and no '!' pattern does.
export function isSecretPath(policy, p) {
  const segs = String(p).split(/[\\/]+/).filter(Boolean);
  const hit = (g) => {
    const n = g.split('/').length;
    for (let i = 0; i + n <= segs.length; i++) if (globRe(g).test(segs.slice(i, i + n).join('/'))) return true;
    return false;
  };
  const pats = policy.secret_paths || [];
  if (pats.filter((g) => g.startsWith('!')).some((g) => hit(g.slice(1)))) return false;
  return pats.filter((g) => !g.startsWith('!')).some(hit);
}

export function readConfig(policy, file) {
  if (isSecretPath(policy, file)) throw new Error(`refused: ${file} matches secret_paths`);
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

const expand = (p, home) => (p && p.startsWith('~/') ? path.join(home, p.slice(2)) : p);

export function loadOverlay(policy, home, env = process.env) {
  const ov = policy.local_overlay || {};
  const file = expand(env[ov.env] || ov.default || '', home);
  const text = file ? readConfig(policy, file) : null;
  if (text == null) return { _path: file, _missing: true };
  return { ...JSON.parse(text), _path: file, _sha: sha(text) };
}

// --can: the profile's rule for one action. Pure: no I/O.
export function decide(policy, profileName, kind, target, ctx = {}) {
  const prof = policy.profiles?.[profileName];
  if (!prof) return { allow: false, reason: `unknown profile ${profileName}` };
  if (kind === 'read') {
    return isSecretPath(policy, target) ? { allow: false, reason: 'secret path' } : { allow: true, reason: 'read allowed' };
  }
  if (kind === 'write') {
    if (isSecretPath(policy, target)) return { allow: false, reason: 'secret path' };
    if (prof.write === 'none') return { allow: false, reason: `${profileName} writes nothing` };
    if (prof.write === 'worktree') {
      const wt = ctx.worktree && path.resolve(ctx.worktree);
      const t = path.resolve(ctx.worktree || '.', target);
      return wt && (t === wt || t.startsWith(wt + path.sep))
        ? { allow: true, reason: 'inside the worktree' } : { allow: false, reason: 'outside the worktree' };
    }
    return { allow: true, reason: `${profileName} may write the repo (human approval per action)` };
  }
  if (kind === 'net') {
    const host = String(target).replace(/^[a-z]+:\/\//i, '').split(/[/:]/)[0].toLowerCase();
    if (prof.network === 'none') return { allow: false, reason: `${profileName} has no network` };
    return (policy.egress_allow || []).includes(host)
      ? { allow: true, reason: 'host on egress_allow' } : { allow: false, reason: `${host} not on egress_allow` };
  }
  if (kind === 'git') {
    return (prof.git || []).includes(target) ? { allow: true, reason: 'git action in profile' } : { allow: false, reason: `git ${target} not in ${profileName}` };
  }
  return { allow: false, reason: `unknown action ${kind}` };
}

function parseJsonc(text) {
  if (text == null) return null;
  const stripped = text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n').replace(/,(\s*[}\]])/g, '$1');
  try { return JSON.parse(stripped); } catch { return { _unparsed: true }; }
}

function tomlTop(text, key) { // a top-level key, before the first [table]
  if (text == null) return undefined;
  const head = text.split(/^\[/m)[0];
  const m = head.match(new RegExp(`^${key}\\s*=\\s*"?([^"\\n]+)"?`, 'm'));
  return m ? m[1].trim() : undefined;
}

function source(policy, file) {
  const text = readConfig(policy, file);
  if (text == null) return null;
  const v = text.match(/gauss-agent-policy v?(\d+\.\d+\.\d+)/);
  return { path: file, sha: sha(text), policy_version: v ? v[1] : null, managed_block: text.includes('BEGIN gauss-shared') };
}

function commandOk(cmd, home) {
  if (!cmd) return false;
  const bin = expand(String(cmd).split(/\s+/)[0], home);
  const dirs = bin.includes('/') ? [''] : (process.env.PATH || '').split(':');
  return dirs.some((d) => { try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch { return false; } });
}

export function inspectClients(policy, { home, root, overlay }) {
  const out = [];
  const cl = path.join(home, '.claude');
  if (fs.existsSync(cl)) {
    const settings = parseJsonc(readConfig(policy, path.join(cl, 'settings.json'))) || {};
    const repoSettings = parseJsonc(readConfig(policy, path.join(root, '.claude/settings.json'))) || {};
    const deny = repoSettings.permissions?.deny || [];
    const hookCmds = Object.values(settings.hooks || {}).flat().flatMap((h) => (h.hooks || []).map((x) => x.command || ''));
    const preCmds = (settings.hooks?.PreToolUse || []).flatMap((h) => (h.hooks || []).map((x) => x.command || ''));
    const want = overlay.guard_commands || [];
    const guardOk = want.length ? want.every((g) => preCmds.some((c) => c.includes(g)) && commandOk(g, home)) : false;
    const repoClaude = readConfig(policy, path.join(root, 'CLAUDE.md'));
    out.push({
      client: 'claude',
      sources: [path.join(cl, 'CLAUDE.md'), path.join(cl, 'settings.json'), path.join(cl, 'settings.local.json'), path.join(root, 'CLAUDE.md'), path.join(root, '.claude/settings.json')]
        .map((f) => source(policy, f)).filter(Boolean),
      notes: repoClaude && /^@AGENTS\.md/m.test(repoClaude) && !fs.existsSync(path.join(root, 'AGENTS.md')) ? ['repo CLAUDE.md imports @AGENTS.md, which this checkout does not have'] : [],
      mode: settings.permissions?.defaultMode || 'default',
      automatic_on: ['auto', 'bypassPermissions', 'dontAsk'].includes(settings.permissions?.defaultMode),
      sandbox: settings.sandbox?.enabled ? 'on' : 'off',
      network: settings.sandbox?.enabled ? 'sandbox' : 'not enforced',
      secret_deny: (policy.claude_repo_deny_required || []).every((r) => deny.includes(r)) ? 'enforced' : 'documented',
      guard: guardOk ? 'enforced' : (preCmds.length ? 'hooks present, not the overlay guard set' : 'none'),
      hooks: hookCmds.length,
      memory: fs.existsSync(path.join(cl, 'projects')) ? 'auto-memory dir present' : 'none',
    });
  }
  const cx = path.join(home, '.codex');
  if (fs.existsSync(cx)) {
    const cfg = readConfig(policy, path.join(cx, 'config.toml'));
    const approval = tomlTop(cfg, 'approval_policy');
    const sandbox = tomlTop(cfg, 'sandbox_mode');
    const agents = readConfig(policy, path.join(cx, 'AGENTS.md'));
    const outside = agents && agents.includes('BEGIN gauss-shared')
      ? agents.replace(/<!-- BEGIN gauss-shared[\s\S]*?END gauss-shared -->/, '').trim().length : 0;
    out.push({
      client: 'codex',
      sources: [path.join(cx, 'AGENTS.md'), path.join(cx, 'config.toml'), path.join(root, 'AGENTS.md')].map((f) => source(policy, f)).filter(Boolean),
      notes: outside ? [`~/.codex/AGENTS.md has ${outside} chars outside the shared block (unreviewed instructions)`] : [],
      mode: approval || 'unset (client default)',
      automatic_on: approval === 'never' || sandbox === 'danger-full-access',
      sandbox: sandbox || 'unset (client default)',
      network: sandbox === 'read-only' || sandbox === 'workspace-write' ? 'sandbox' : 'not enforced',
      secret_deny: 'documented',
      guard: 'none',
      memory: 'none',
    });
  }
  const oc = path.join(home, '.config/opencode');
  if (fs.existsSync(oc)) {
    const cfg = parseJsonc(readConfig(policy, path.join(oc, 'opencode.jsonc')) ?? readConfig(policy, path.join(oc, 'opencode.json'))) || {};
    const perm = cfg.permission;
    const ask = perm && ['edit', 'bash', 'webfetch'].every((k) => perm[k] === 'ask' || perm[k] === 'deny');
    out.push({
      client: 'opencode',
      sources: [path.join(oc, 'AGENTS.md'), path.join(oc, 'opencode.jsonc'), path.join(oc, 'opencode.json')].map((f) => source(policy, f)).filter(Boolean),
      notes: [],
      mode: perm ? JSON.stringify(perm) : 'unset (client default)',
      automatic_on: !ask,
      sandbox: 'none',
      network: perm?.webfetch === 'deny' ? 'webfetch denied (shell not covered)' : 'not enforced',
      secret_deny: 'documented',
      guard: 'none',
      memory: 'none',
    });
  }
  const cu = path.join(home, '.cursor');
  if (fs.existsSync(cu)) {
    const cfg = parseJsonc(readConfig(policy, path.join(cu, 'cli-config.json'))) || {};
    out.push({
      client: 'cursor',
      sources: [path.join(cu, 'cli-config.json')].map((f) => source(policy, f)).filter(Boolean),
      notes: [],
      mode: cfg.approvalMode || 'unset (client default)',
      automatic_on: cfg.approvalMode && cfg.approvalMode !== 'allowlist' && cfg.approvalMode !== 'ask',
      sandbox: cfg.sandbox?.mode || 'unset',
      network: cfg.sandbox?.mode && cfg.sandbox.mode !== 'disabled' ? `sandbox (${cfg.sandbox.networkAccess || '?'})` : 'not enforced',
      secret_deny: 'documented',
      guard: 'none',
      memory: 'none',
    });
  }
  const ge = path.join(home, '.gemini');
  if (fs.existsSync(ge)) {
    out.push({
      client: 'gemini', sources: [path.join(ge, 'GEMINI.md'), path.join(ge, 'settings.json')].map((f) => source(policy, f)).filter(Boolean),
      notes: [], mode: 'unknown', automatic_on: false, sandbox: 'unknown', network: 'not enforced', secret_deny: 'documented', guard: 'none', memory: 'none',
    });
  }
  return out;
}

// Machine prerequisites shared by every client (from the overlay).
export function machineChecks(policy, overlay, home) {
  const c = {};
  if (overlay._missing) {
    const why = 'no local overlay'; // its path is printed once, on the overlay line
    for (const k of ['no_halt', 'checkpoint', 'budget', 'no_hold']) c[k] = { ok: false, detail: why };
    c.guard_set = { ok: false, detail: why };
    return c;
  }
  const haltDir = expand(overlay.halt_dir, home);
  if (!haltDir) c.no_halt = { ok: false, detail: 'halt_dir not set' };
  else {
    let halts = [];
    try { halts = fs.readdirSync(haltDir).filter((f) => f.endsWith('.halt')); } catch { /* none yet */ }
    c.no_halt = halts.length ? { ok: false, detail: `halted: ${halts.join(', ')}` } : { ok: true, detail: 'no halt files' };
  }
  c.checkpoint = commandOk(overlay.checkpoint_command, home)
    ? { ok: true, detail: overlay.checkpoint_command } : { ok: false, detail: `checkpoint command missing: ${overlay.checkpoint_command || 'unset'}` };
  const bf = expand(overlay.budget_file, home);
  const bt = bf ? readConfig(policy, bf) : null;
  let b = null; try { b = bt && JSON.parse(bt); } catch { b = null; }
  c.budget = b && typeof b.remaining === 'number'
    ? (b.remaining > 0 ? { ok: true, detail: `${b.remaining} ${b.unit || ''} left`.trim() } : { ok: false, detail: `budget exhausted (${b.remaining})` })
    : { ok: false, detail: `no machine-readable budget (${overlay.budget_file || 'unset'})` };
  const held = (overlay.holds || []).map((h) => expand(h, home)).filter((h) => fs.existsSync(h));
  c.no_hold = held.length ? { ok: false, detail: `hold: ${held.map((h) => path.basename(h)).join(', ')}` } : { ok: true, detail: 'no holds' };
  return c;
}

export function verdict(policy, profileName, client, mc) {
  const prof = policy.profiles[profileName];
  const checks = (prof.requires || []).map((r) => {
    if (r === 'policy') return { name: r, ok: true, detail: `v${policy.version}` };
    if (r === 'secret_deny') return { name: r, ok: client.secret_deny === 'enforced', detail: client.secret_deny };
    if (r === 'guard') return { name: r, ok: client.guard === 'enforced', detail: client.guard };
    if (r === 'human_approval') return { name: r, ok: false, detail: 'a human approves each action' };
    return { name: r, ...(mc[r] || { ok: false, detail: 'unknown' }) };
  });
  const missing = checks.filter((c) => !c.ok);
  const automatic = prof.automatic_allowed && missing.length === 0 ? 'ALLOWED' : 'BLOCKED';
  const reasons = prof.automatic_allowed ? missing.map((m) => `${m.name}: ${m.detail}`) : ['profile never runs automatically'];
  return { client: client.client, profile: profileName, automatic, reasons, checks, conflict: client.automatic_on && automatic === 'BLOCKED' };
}

export function run({ home, root, profile, env }) {
  const policy = loadPolicy(root);
  if (!policy.profiles[profile]) throw new Error(`unknown profile ${profile}`);
  const overlay = loadOverlay(policy, home, env);
  const clients = inspectClients(policy, { home, root, overlay });
  const mc = machineChecks(policy, overlay, home);
  return { policy: { path: policy._path, version: policy.version, sha: policy._sha }, overlay: { path: overlay._path, present: !overlay._missing, sha: overlay._sha || null }, clients, verdicts: clients.map((c) => verdict(policy, profile, c, mc)) };
}

function main(argv) {
  const opt = { profile: 'bounded-develop', home: process.env.HOME, root: ROOT_DEFAULT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') opt.profile = argv[++i];
    else if (a === '--home') opt.home = argv[++i];
    else if (a === '--root') opt.root = path.resolve(argv[++i]);
    else if (a === '--json') opt.json = true;
    else if (a === '--summary') opt.summary = true;
    else if (a === '--require-automatic') opt.require = true;
    else if (a === '--can') { opt.can = [argv[++i], argv[++i]]; }
    else if (a === '--worktree') opt.worktree = argv[++i];
    else { console.error(`unknown option ${a}`); return 1; }
  }
  if (opt.can) {
    const d = decide(loadPolicy(opt.root), opt.profile, opt.can[0], opt.can[1], { worktree: opt.worktree || opt.root });
    console.log(`${d.allow ? 'allow' : 'deny'}: ${opt.can.join(' ')} (${opt.profile}: ${d.reason})`);
    return d.allow ? 0 : 3;
  }
  const r = run({ ...opt, env: process.env });
  const anyAllowed = r.verdicts.some((v) => v.automatic === 'ALLOWED');
  if (opt.json) { console.log(JSON.stringify(r, null, 2)); return opt.require && !anyAllowed ? 2 : 0; }
  const tick = (ok) => (ok ? '✓' : '!');
  const p = (s) => console.log(`  ${s}`);
  p(`✓ policy ${r.policy.version} (${path.relative(opt.root, r.policy.path)}, sha ${r.policy.sha})`);
  p(`${tick(r.overlay.present)} local overlay ${r.overlay.present ? `${r.overlay.path} (sha ${r.overlay.sha})` : `missing: ${r.overlay.path}`}`);
  for (const c of r.clients) {
    const v = r.verdicts.find((x) => x.client === c.client);
    p(`${tick(v.automatic === 'ALLOWED')} ${c.client}: automatic ${v.automatic} for ${v.profile}${v.reasons.length ? ` (${v.reasons.join('; ')})` : ''}`);
    if (!opt.summary) {
      p(`    mode ${c.mode} | sandbox ${c.sandbox} | network ${c.network} | secrets ${c.secret_deny} | guard ${c.guard} | memory ${c.memory}`);
      for (const s of c.sources) p(`    source ${s.path} sha ${s.sha}${s.policy_version ? ` policy v${s.policy_version}` : ''}${s.managed_block ? ' [shared block]' : ''}`);
    }
    for (const n of c.notes) p(`    ! ${n}`);
    if (v.conflict) p(`    ! ${c.client} is configured for automatic mode while its prerequisites are missing (report only; nothing changed)`);
  }
  return opt.require && !anyAllowed ? 2 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`agent-doctor: ${e.message}`); process.exitCode = 1; }
}
