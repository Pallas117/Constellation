#!/usr/bin/env node
// agent-doctor: report which AI-agent policy is active on this machine and whether automatic
// (unattended) mode is allowed for a profile. REPORT-ONLY: it changes no setting, starts nothing,
// and never opens a file matching the policy's secret_paths (every read goes through readConfig,
// which checks the path and, for symlinks, the real target; parse errors never echo file content).
//
//   node scripts/agents/agent-doctor.mjs [--profile inspect|bounded-develop|release-admin]
//        [--client claude|codex|opencode|cursor|gemini] [--json] [--summary] [--require-automatic]
//        [--home DIR] [--root DIR]
//   node scripts/agents/agent-doctor.mjs --can read|write|net|git <target> [--profile P] [--worktree DIR]
//
// Exit: 0 report printed; 2 with --require-automatic when automatic mode is BLOCKED for the named
// --client (without --client: unless EVERY detected client is ALLOWED); 3 for --can when denied;
// 1 on error. A prerequisite that cannot be verified counts as missing (BLOCKED), never as met.
// Policy: .agents/policy.json (versioned, public). Machine specifics: the private local overlay
// named in the policy (GAUSS_AGENT_LOCAL or ~/.config/gauss/agent-local.json).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAX_CONFIG_BYTES = 1 << 20;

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

// Secret when a positive pattern matches a run of path segments (basename for one-segment
// patterns). Paths are normalised ('..' resolved) and compared lowercase (macOS file names are
// case-insensitive). A '!' pattern only exempts the basename itself, never a parent folder.
export function isSecretPath(policy, p) {
  const norm = path.posix.normalize(String(p).replace(/\\/g, '/')).toLowerCase();
  const segs = norm.split('/').filter((s) => s && s !== '.');
  const pats = (policy.secret_paths || []).map((g) => g.toLowerCase());
  const neg = pats.filter((g) => g.startsWith('!')).map((g) => globRe(g.slice(1)));
  for (const g of pats.filter((x) => !x.startsWith('!'))) {
    const re = globRe(g); const n = g.split('/').length;
    for (let i = 0; i + n <= segs.length; i++) {
      if (!re.test(segs.slice(i, i + n).join('/'))) continue;
      if (n === 1 && i === segs.length - 1 && neg.some((r) => r.test(segs[i]))) continue;
      return true;
    }
  }
  return false;
}

// The only way this tool reads a file. Refuses secret paths, symlinks whose real target is a
// secret path, non-regular files (FIFOs would hang) and oversized files. Missing file -> null.
export function readConfig(policy, file) {
  if (isSecretPath(policy, file)) throw new Error(`refused: ${file} matches secret_paths`);
  let real; try { real = fs.realpathSync(file); } catch { return null; }
  if (isSecretPath(policy, real)) throw new Error(`refused: ${file} links to a secret path`);
  const st = fs.statSync(real);
  if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
  return fs.readFileSync(real, 'utf8');
}

function readSafe(policy, file) { // like readConfig, but a refusal or I/O error is reported, not thrown
  try { return { text: readConfig(policy, file) }; } catch (e) {
    return String(e.message).startsWith('refused') ? { text: null, refused: e.message } : { text: null, unreadable: e.code || 'error' };
  }
}

function parseJsonSafe(text) { try { return JSON.parse(text); } catch { return undefined; } } // never echoes content

const expand = (p, home) => (p && p.startsWith('~/') ? path.join(home, p.slice(2)) : p);

export function loadOverlay(policy, home, env = process.env) {
  const ov = policy.local_overlay || {};
  const file = expand(env[ov.env] || ov.default || '', home);
  if (!file) return { _path: '(unset)', _missing: true };
  const r = readSafe(policy, file);
  if (r.refused) return { _path: file, _missing: true, _problem: 'overlay refused (secret path)' };
  if (r.unreadable) return { _path: file, _missing: true, _problem: `overlay unreadable (${r.unreadable})` };
  if (r.text == null) return { _path: file, _missing: true };
  const o = parseJsonSafe(r.text);
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { _path: file, _missing: true, _problem: 'overlay is not valid JSON' };
  return { ...o, _path: file, _sha: sha(r.text) };
}

// Resolve every symlink component, including dangling ones (a link whose target does not exist
// yet), so a link inside the worktree cannot point a write outside it.
export function realResolve(p) {
  const queue = path.resolve(p).split(path.sep).filter(Boolean);
  let cur = path.sep; let hops = 0;
  while (queue.length) {
    const next = path.join(cur, queue.shift());
    let st; try { st = fs.lstatSync(next); } catch { cur = next; continue; }
    if (st.isSymbolicLink()) {
      if (++hops > 40) return next; // loop: caller sees a path it cannot trust as inside
      queue.unshift(...path.resolve(cur, fs.readlinkSync(next)).split(path.sep).filter(Boolean));
      cur = path.sep; continue;
    }
    cur = next;
  }
  return cur;
}

export function egressHost(target) {
  let s = String(target).trim();
  // Backslashes, whitespace and control characters are read differently by URL parsers, curl and git.
  if (/[\\\s\x00-\x1f\x7f]/.test(s)) return { host: null, why: 'backslash, space or control character in target' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u; try { u = new URL(s); } catch { return { host: null, why: 'not a URL or host' }; }
  if (u.username || u.password) return { host: null, why: 'credentials or userinfo in the URL' };
  return { host: u.hostname.toLowerCase().replace(/\.$/, '') };
}

// --can: the profile's rule for one action.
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
      if (!ctx.worktree) return { allow: false, reason: 'no worktree given' };
      const wt = realResolve(ctx.worktree);
      const t = realResolve(path.resolve(ctx.worktree, target));
      if (isSecretPath(policy, t)) return { allow: false, reason: 'secret path (after links)' };
      return t === wt || t.startsWith(wt + path.sep)
        ? { allow: true, reason: 'inside the worktree' } : { allow: false, reason: 'outside the worktree (after links)' };
    }
    return { allow: true, reason: `${profileName} may write the repo (human approval per action)` };
  }
  if (kind === 'net') {
    if (prof.network === 'none') return { allow: false, reason: `${profileName} has no network` };
    const { host, why } = egressHost(target);
    if (!host) return { allow: false, reason: why };
    return (policy.egress_allow || []).includes(host)
      ? { allow: true, reason: 'host on egress_allow' } : { allow: false, reason: `${host} not on egress_allow` };
  }
  if (kind === 'git') {
    return (prof.git || []).includes(target) ? { allow: true, reason: 'git action in profile' } : { allow: false, reason: `git ${target} not in ${profileName}` };
  }
  return { allow: false, reason: `unknown action ${kind}` };
}

// JSON with // and /* */ comments and trailing commas; comments inside strings are kept.
export function parseJsonc(text) {
  if (text == null) return null;
  let out = ''; let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { out += c; if (c === '\\') { out += text[++i] ?? ''; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    if (c === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) continue; // trailing comma (outside strings only)
    out += c;
  }
  const v = parseJsonSafe(out);
  return v === undefined ? { _unparsed: true } : v;
}

function tomlTop(text, key) { // a top-level key, before the first [table]; single or double quotes
  if (text == null) return undefined;
  const head = text.split(/^\s*\[/m)[0];
  const m = head.match(new RegExp(`^\\s*${key}\\s*=\\s*["']?([^"'\\n#]+?)["']?\\s*(#.*)?$`, 'm'));
  return m ? m[1].trim() : undefined;
}

function source(policy, file) {
  const r = readSafe(policy, file);
  if (r.refused) return { path: file, refused: true };
  if (r.text == null) return null;
  const v = r.text.match(/gauss-agent-policy v?(\d+\.\d+\.\d+)/);
  return { path: file, sha: sha(r.text), policy_version: v ? v[1] : null, managed_block: r.text.includes('BEGIN gauss-shared') };
}

function commandOk(cmd, home) {
  if (!cmd) return false;
  const bin = expand(String(cmd).split(/\s+/)[0], home);
  const dirs = bin.includes('/') ? [''] : (process.env.PATH || '').split(':');
  return dirs.some((d) => { try { const f = path.join(d, bin); fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } });
}

function matcherHitsBash(m) {
  if (m == null || m === '' || m === '*') return true;
  try { return new RegExp(`^(?:${m})$`).test('Bash'); } catch { return false; }
}

// A guard counts only if it really runs on Bash: hooks not disabled, a PreToolUse group whose
// matcher covers Bash, and a command that IS the guard (first word), with no shell operators.
export function claudeGuard(settingsList, guardCommands, home) {
  if (!guardCommands.length) return { ok: false, detail: 'no guard commands named (overlay)' };
  if (settingsList.some((s) => s?.disableAllHooks === true)) return { ok: false, detail: 'hooks disabled (disableAllHooks)' };
  const cmds = settingsList.flatMap((s) => (s?.hooks?.PreToolUse || [])
    .filter((g) => matcherHitsBash(g.matcher)).flatMap((g) => (g.hooks || []).map((h) => String(h.command || '').trim())));
  const missing = guardCommands.filter((gc) => {
    const want = expand(gc, home);
    // No shell operators, redirects or newlines: the command's exit status and output must be the guard's.
    const runs = cmds.some((c) => !/[|;&`<>\n\r]|\$\(/.test(c) && expand(c.split(/\s+/)[0], home) === want);
    return !(runs && commandOk(want, home));
  });
  return missing.length ? { ok: false, detail: `guard not active on Bash: ${missing.map((m) => path.basename(m)).join(', ')}` } : { ok: true, detail: 'enforced' };
}

export function inspectClients(policy, { home, root, overlay }) {
  const out = [];
  const cl = path.join(home, '.claude');
  if (fs.existsSync(cl)) {
    const read = (f) => parseJsonc(readSafe(policy, f).text) || {};
    const user = read(path.join(cl, 'settings.json'));
    const proj = read(path.join(root, '.claude/settings.json'));
    const local = read(path.join(root, '.claude/settings.local.json'));
    const all = [local, proj, user];
    const deny = all.flatMap((s) => s.permissions?.deny || []);
    const mode = local.permissions?.defaultMode || proj.permissions?.defaultMode || user.permissions?.defaultMode || 'default';
    const sandboxOn = all.some((s) => s.sandbox?.enabled === true);
    const readRules = (policy.claude_repo_deny_required || []).every((r) => deny.includes(r));
    const guard = claudeGuard(all, overlay.guard_commands || [], home);
    const repoClaude = readSafe(policy, path.join(root, 'CLAUDE.md')).text;
    out.push({
      client: 'claude',
      sources: [path.join(cl, 'CLAUDE.md'), path.join(cl, 'settings.json'), path.join(root, 'CLAUDE.md'), path.join(root, '.claude/settings.json'), path.join(root, '.claude/settings.local.json')]
        .map((f) => source(policy, f)).filter(Boolean),
      notes: [
        ...(repoClaude && /^@AGENTS\.md/m.test(repoClaude) && !fs.existsSync(path.join(root, 'AGENTS.md')) ? ['repo CLAUDE.md imports @AGENTS.md, which this checkout does not have'] : []),
        'managed (enterprise) settings are not read',
      ],
      mode,
      automatic_on: ['auto', 'bypassPermissions', 'dontAsk'].includes(mode),
      sandbox: sandboxOn ? 'on' : 'off',
      network: sandboxOn ? 'sandbox' : 'not enforced',
      // Read() deny rules do not stop `cat .env` through Bash; only with the sandbox on is it enforced.
      secret_deny: readRules && sandboxOn ? 'enforced' : readRules ? 'partial (Read rules only; Bash not covered)' : 'documented',
      guard: guard.ok ? 'enforced' : guard.detail,
      memory: fs.existsSync(path.join(cl, 'projects')) ? 'auto-memory dir present' : 'none',
    });
  }
  const cx = path.join(home, '.codex');
  if (fs.existsSync(cx)) {
    const cfg = readSafe(policy, path.join(cx, 'config.toml')).text;
    const approval = tomlTop(cfg, 'approval_policy');
    const sandbox = tomlTop(cfg, 'sandbox_mode');
    const agents = readSafe(policy, path.join(cx, 'AGENTS.md')).text;
    const outside = agents && agents.includes('BEGIN gauss-shared')
      ? agents.replace(/<!-- BEGIN gauss-shared[\s\S]*?END gauss-shared -->/, '').trim().length : 0;
    const risky = cfg && /^\s*(approval_policy\s*=\s*["']never|sandbox_mode\s*=\s*["']danger-full-access)/m.test(cfg);
    out.push({
      client: 'codex',
      sources: [path.join(cx, 'AGENTS.md'), path.join(cx, 'config.toml'), path.join(root, 'AGENTS.md')].map((f) => source(policy, f)).filter(Boolean),
      notes: [
        ...(outside ? [`~/.codex/AGENTS.md has ${outside} chars outside the shared block (unreviewed instructions)`] : []),
        ...(risky && approval !== 'never' && sandbox !== 'danger-full-access' ? ['a Codex profile sets approval never or danger-full-access'] : []),
      ],
      mode: approval || 'unset (client default)',
      automatic_on: approval === 'never' || sandbox === 'danger-full-access' || Boolean(risky),
      sandbox: sandbox || 'unset (client default)',
      network: sandbox === 'read-only' || sandbox === 'workspace-write' ? 'sandbox' : 'not enforced',
      secret_deny: 'documented',
      guard: 'none',
      memory: 'none',
    });
  }
  const oc = path.join(home, '.config/opencode');
  if (fs.existsSync(oc)) {
    const cfg = parseJsonc(readSafe(policy, path.join(oc, 'opencode.jsonc')).text ?? readSafe(policy, path.join(oc, 'opencode.json')).text) || {};
    const perm = cfg.permission;
    const ask = perm && ['edit', 'bash', 'webfetch'].every((k) => perm[k] === 'ask' || perm[k] === 'deny');
    out.push({
      client: 'opencode',
      sources: [path.join(oc, 'AGENTS.md'), path.join(oc, 'opencode.jsonc'), path.join(oc, 'opencode.json')].map((f) => source(policy, f)).filter(Boolean),
      notes: cfg._unparsed ? ['opencode config could not be parsed'] : [],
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
    const cfg = parseJsonc(readSafe(policy, path.join(cu, 'cli-config.json')).text) || {};
    out.push({
      client: 'cursor',
      sources: [path.join(cu, 'cli-config.json')].map((f) => source(policy, f)).filter(Boolean),
      notes: cfg._unparsed ? ['cursor config could not be parsed'] : [],
      mode: cfg.approvalMode || 'unset (client default)',
      automatic_on: Boolean(cfg.approvalMode && cfg.approvalMode !== 'allowlist' && cfg.approvalMode !== 'ask'),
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

// Machine prerequisites shared by every client (from the overlay). Unknown = not ok.
export function machineChecks(policy, overlay, home) {
  const c = {};
  if (overlay._missing) {
    const why = overlay._problem || 'no local overlay'; // its path is printed once, on the overlay line
    for (const k of ['no_halt', 'checkpoint', 'budget', 'no_hold']) c[k] = { ok: false, detail: why };
    return c;
  }
  const haltDir = expand(overlay.halt_dir, home);
  let halts = null;
  try { if (haltDir && fs.statSync(haltDir).isDirectory()) halts = fs.readdirSync(haltDir).filter((f) => f.endsWith('.halt')); } catch { halts = null; }
  c.no_halt = halts === null ? { ok: false, detail: `halt state unknown: ${overlay.halt_dir || 'halt_dir unset'} is not a readable directory` }
    : halts.length ? { ok: false, detail: `halted: ${halts.join(', ')}` } : { ok: true, detail: 'no halt files' };
  c.checkpoint = commandOk(overlay.checkpoint_command, home)
    ? { ok: true, detail: overlay.checkpoint_command } : { ok: false, detail: `checkpoint command missing: ${overlay.checkpoint_command || 'unset'}` };
  const bf = expand(overlay.budget_file, home);
  const br = bf ? readSafe(policy, bf) : { text: null };
  const b = br.text != null ? parseJsonSafe(br.text) : undefined;
  c.budget = br.refused ? { ok: false, detail: 'budget file refused (secret path)' }
    : br.unreadable ? { ok: false, detail: `budget file unreadable (${br.unreadable})` }
    : b && typeof b.remaining === 'number' && Number.isFinite(b.remaining)
      ? (b.remaining > 0 ? { ok: true, detail: `${b.remaining} ${b.unit || ''} left`.trim() } : { ok: false, detail: `budget exhausted (${b.remaining})` })
      : { ok: false, detail: `no machine-readable budget (${overlay.budget_file || 'unset'})` };
  const held = (Array.isArray(overlay.holds) ? overlay.holds : []).map((h) => expand(h, home)).filter((h) => fs.existsSync(h));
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
  return { client: client.client, profile: profileName, automatic, reasons, checks, conflict: Boolean(client.automatic_on) && automatic === 'BLOCKED' };
}

export function run({ home, root, profile, env }) {
  const policy = loadPolicy(root);
  if (!policy.profiles[profile]) throw new Error(`unknown profile ${profile}`);
  const overlay = loadOverlay(policy, home, env);
  const clients = inspectClients(policy, { home, root, overlay });
  const mc = machineChecks(policy, overlay, home);
  return {
    policy: { path: policy._path, version: policy.version, sha: policy._sha },
    overlay: { path: overlay._path, present: !overlay._missing, problem: overlay._problem || null, sha: overlay._sha || null },
    clients, verdicts: clients.map((c) => verdict(policy, profile, c, mc)),
  };
}

// --require-automatic: one named client must be ALLOWED; with no --client, every detected one.
export function automaticExit(r, client) {
  if (client) return r.verdicts.find((v) => v.client === client)?.automatic === 'ALLOWED' ? 0 : 2;
  return r.verdicts.length && r.verdicts.every((v) => v.automatic === 'ALLOWED') ? 0 : 2;
}

function main(argv) {
  const opt = { profile: 'bounded-develop', home: process.env.HOME, root: ROOT_DEFAULT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') opt.profile = argv[++i];
    else if (a === '--client') opt.client = argv[++i];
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
    const d = decide(loadPolicy(opt.root), opt.profile, opt.can[0], opt.can[1], { worktree: opt.worktree || process.cwd() });
    console.log(`${d.allow ? 'allow' : 'deny'}: ${opt.can.join(' ')} (${opt.profile}: ${d.reason})`);
    return d.allow ? 0 : 3;
  }
  const r = run({ ...opt, env: process.env });
  if (opt.client) { r.clients = r.clients.filter((c) => c.client === opt.client); r.verdicts = r.verdicts.filter((v) => v.client === opt.client); }
  const code = opt.require ? automaticExit(r, opt.client) : 0;
  if (opt.json) { console.log(JSON.stringify(r, null, 2)); return code; }
  const tick = (ok) => (ok ? '✓' : '!');
  const p = (s) => console.log(`  ${s}`);
  p(`✓ policy ${r.policy.version} (${path.relative(opt.root, r.policy.path)}, sha ${r.policy.sha})`);
  p(`${tick(r.overlay.present)} local overlay ${r.overlay.present ? `${r.overlay.path} (sha ${r.overlay.sha})` : `${r.overlay.problem || 'missing'}: ${r.overlay.path}`}`);
  if (opt.client && !r.clients.length) p(`! ${opt.client}: not detected on this machine (automatic BLOCKED)`);
  for (const c of r.clients) {
    const v = r.verdicts.find((x) => x.client === c.client);
    p(`${tick(v.automatic === 'ALLOWED')} ${c.client}: automatic ${v.automatic} for ${v.profile}${v.reasons.length ? ` (${v.reasons.join('; ')})` : ''}`);
    if (!opt.summary) {
      p(`    mode ${c.mode} | sandbox ${c.sandbox} | network ${c.network} | secrets ${c.secret_deny} | guard ${c.guard} | memory ${c.memory}`);
      for (const s of c.sources) p(`    source ${s.path}${s.refused ? ' REFUSED (secret path)' : ` sha ${s.sha}`}${s.policy_version ? ` policy v${s.policy_version}` : ''}${s.managed_block ? ' [shared block]' : ''}`);
      for (const n of c.notes) p(`    ! ${n}`);
    }
    if (v.conflict) p(`    ! ${c.client} is configured for automatic mode while its prerequisites are missing (report only; nothing changed)`);
  }
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`agent-doctor: ${e.message}`); process.exitCode = 1; }
}
