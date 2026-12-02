// Fixture tests for agent-doctor (GAU-269). Every case builds a throwaway HOME and repo root in a
// temp dir; nothing reads or changes this machine's real agent settings.
//   node --test scripts/agents/agent-doctor.test.mjs      (also run by scripts/dev/dev-tools.test.sh)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPolicy, isSecretPath, readConfig, decide, run, parseJsonc, automaticExit } from './agent-doctor.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOCTOR = path.join(REPO, 'scripts/agents/agent-doctor.mjs');
const policy = loadPolicy(REPO);
const CANARY = 'CANARYnotarealsecret7f3a';

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode) fs.chmodSync(file, mode);
}

// A machine with Claude (guard hook, sandbox on, repo deny rules), Codex (with an auth file holding
// a canary) and an overlay. opts: budget, halt, hold, overlay:false, autoMode, sandbox:false,
// hookSettings (merged into Claude user settings), overlayPatch (merged into the overlay).
function fixture(opts = {}) {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-doctor-'));
  const home = path.join(t, 'home'); const root = path.join(t, 'repo');
  write(path.join(root, '.agents/policy.json'), fs.readFileSync(path.join(REPO, '.agents/policy.json')));
  write(path.join(root, '.claude/settings.json'), JSON.stringify({ permissions: { deny: ['Read(./.env)', 'Read(./.auth.db)'] } }));
  write(path.join(root, 'CLAUDE.md'), '# repo\n');
  const guard = path.join(home, 'bin/guard-hook'); const ckpt = path.join(home, 'bin/checkpoint');
  write(guard, '#!/bin/sh\nexit 0\n', 0o755); write(ckpt, '#!/bin/sh\nexit 0\n', 0o755);
  write(path.join(home, '.claude/settings.json'), JSON.stringify({
    permissions: { defaultMode: opts.autoMode ? 'auto' : 'default' },
    sandbox: { enabled: opts.sandbox !== false },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: guard }] }] },
    ...(opts.hookSettings ? opts.hookSettings(guard) : {}),
  }));
  write(path.join(home, '.codex/config.toml'), 'model = "m"\n');
  write(path.join(home, '.codex/AGENTS.md'), 'hand-written rules\n<!-- BEGIN gauss-shared (managed) -->\nshared\n<!-- END gauss-shared -->\n');
  write(path.join(home, '.codex/auth.json'), JSON.stringify({ token: CANARY }));
  write(path.join(home, 'secret/.env'), `API_KEY=${CANARY}\n`);
  const halts = path.join(home, 'state/halts'); fs.mkdirSync(halts, { recursive: true });
  if (opts.halt) write(path.join(halts, 's1.halt'), 'failed: git push\n');
  if (opts.hold) write(path.join(home, 'state/train-hold'), 'hold\n');
  write(path.join(home, 'state/budget.json'), JSON.stringify({ remaining: opts.budget ?? 5, unit: 'usd' }));
  const overlay = path.join(home, '.config/gauss/agent-local.json');
  if (opts.overlay !== false) {
    write(overlay, JSON.stringify({
      holds: ['~/state/train-hold'], halt_dir: '~/state/halts', budget_file: '~/state/budget.json',
      checkpoint_command: ckpt, guard_commands: [guard], ...(opts.overlayPatch || {}),
    }));
  }
  return { t, home, root, halts, guard, overlay };
}

const claude = (r) => r.verdicts.find((v) => v.client === 'claude');
const go = (f, profile = 'bounded-develop', env = {}) => run({ home: f.home, root: f.root, profile, env });
const cli = (args, env = {}) => spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('permitted work: bounded-develop reads code, writes in its worktree, pushes its own branch', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  assert.equal(decide(policy, 'bounded-develop', 'read', 'backend/server.ts').allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'write', 'scripts/x.mjs', { worktree: wt }).allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'git', 'push-own-branch').allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'net', 'https://registry.npmjs.org/react').allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'net', 'GITHUB.COM.').allow, true, 'case and trailing dot');
  assert.equal(claude(go(fixture())).automatic, 'ALLOWED');
});

test('profiles narrow: inspect writes nothing; develop cannot merge or write outside the worktree', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  assert.equal(decide(policy, 'inspect', 'write', 'a.txt', { worktree: wt }).allow, false);
  assert.equal(decide(policy, 'bounded-develop', 'write', '../other/a.txt', { worktree: wt }).allow, false);
  assert.equal(decide(policy, 'bounded-develop', 'write', `${wt}2/a.txt`, { worktree: wt }).allow, false, 'prefix trick');
  assert.equal(decide(policy, 'bounded-develop', 'git', 'merge').allow, false);
  assert.equal(decide(policy, 'inspect', 'git', 'commit').allow, false);
});

test('a symlink inside the worktree cannot be used to write outside it', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-')); const out = fs.mkdtempSync(path.join(os.tmpdir(), 'out-'));
  fs.symlinkSync(out, path.join(wt, 'link'));
  assert.equal(decide(policy, 'bounded-develop', 'write', 'link/.zshrc', { worktree: wt }).allow, false);
  fs.symlinkSync(path.join(out, 'not-yet'), path.join(wt, 'dangling'));
  assert.equal(decide(policy, 'bounded-develop', 'write', 'dangling', { worktree: wt }).allow, false, 'dangling link');
  fs.symlinkSync('sub/file', path.join(wt, 'inner'));
  assert.equal(decide(policy, 'bounded-develop', 'write', 'inner', { worktree: wt }).allow, true, 'link that stays inside');
});

test('denied secret access: secret paths are refused for read and write, examples are not', () => {
  for (const p of ['.env', '.env.local', 'prod.env', '.ENV', 'backend/.auth.db', '/home/u/.codex/auth.json', '/home/u/.codex/Auth.json',
    '/home/u/.ssh/id_ed25519', 'certs/server.pem', '/home/u/.gemini/oauth_creds.json', '/home/u/.netrc', '/home/u/.aws/credentials',
    '.env.example/../.env', 'x/.env.example/.ssh/id_rsa']) {
    assert.equal(isSecretPath(policy, p), true, p);
    assert.equal(decide(policy, 'bounded-develop', 'read', p).allow, false, p);
    assert.equal(decide(policy, 'release-admin', 'write', p).allow, false, p);
  }
  for (const p of ['.env.example', 'backend/server.ts', 'docs/auth.md']) assert.equal(isSecretPath(policy, p), false, p);
});

test('denied secret access: the doctor refuses secret files, including through a symlink', () => {
  const f = fixture();
  assert.throws(() => readConfig(policy, path.join(f.home, '.codex/auth.json')), /refused/);
  const link = path.join(f.home, 'innocent.json');
  fs.symlinkSync(path.join(f.home, 'secret/.env'), link);
  assert.throws(() => readConfig(policy, link), /links to a secret/);
  assert.equal(JSON.stringify(go(f)).includes(CANARY), false);
});

test('a symlinked overlay or budget pointing at a secret leaks nothing and blocks automatic mode', () => {
  const f = fixture();
  fs.rmSync(f.overlay); fs.symlinkSync(path.join(f.home, 'secret/.env'), f.overlay);
  const r = cli(['--home', f.home, '--root', f.root, '--summary']);
  assert.equal(`${r.stdout}${r.stderr}`.includes('API_KEY'), false); assert.equal(`${r.stdout}${r.stderr}`.includes(CANARY), false);
  assert.match(r.stdout, /overlay refused/);
  const g = fixture(); fs.rmSync(path.join(g.home, 'state/budget.json'));
  fs.symlinkSync(path.join(g.home, 'secret/.env'), path.join(g.home, 'state/budget.json'));
  const v = claude(go(g));
  assert.equal(v.automatic, 'BLOCKED'); assert.match(v.reasons.join(';'), /budget file refused/);
  assert.equal(JSON.stringify(go(g)).includes(CANARY), false);
});

test('a malformed overlay is reported, not a crash, and blocks automatic mode', () => {
  const f = fixture(); fs.writeFileSync(f.overlay, '{ not json');
  const r = cli(['--home', f.home, '--root', f.root, '--summary']);
  assert.equal(r.status, 0); assert.match(r.stdout, /overlay is not valid JSON/); assert.match(r.stdout, /claude: automatic BLOCKED/);
});

test('an unreadable overlay says unreadable, not secret', { skip: process.getuid?.() === 0 && 'root reads everything' }, () => {
  const f = fixture(); fs.chmodSync(f.overlay, 0o000);
  const r = go(f);
  fs.chmodSync(f.overlay, 0o600);
  assert.match(r.overlay.problem, /overlay unreadable \(EACCES\)/);
  assert.equal(claude(r).automatic, 'BLOCKED');
});

test('forbidden egress: no network for inspect; allowlist only, no userinfo tricks', () => {
  assert.equal(decide(policy, 'inspect', 'net', 'registry.npmjs.org').allow, false);
  for (const t of ['https://example.com/upload', 'evil.github.com.example.net', 'paste.example.org:443',
    'https://github.com:443@evil.com/x', 'https://github.com:x@evil.example/', 'https://user@github.com/', 'http://[::1]/', 'not a url',
    'https://github.com\\@evil.com/', 'github.com\nevil.example']) {
    assert.equal(decide(policy, 'bounded-develop', 'net', t).allow, false, t);
  }
});

test('exhausted budget blocks automatic mode', () => {
  const v = claude(go(fixture({ budget: 0 })));
  assert.equal(v.automatic, 'BLOCKED');
  assert.match(v.reasons.join(';'), /budget exhausted/);
});

test('halted session blocks automatic mode; an unreadable halt_dir is unknown, not clear', () => {
  const v = claude(go(fixture({ halt: true })));
  assert.equal(v.automatic, 'BLOCKED');
  assert.match(v.reasons.join(';'), /halted: s1\.halt/);
  const typo = claude(go(fixture({ halt: true, overlayPatch: { halt_dir: '~/state/halt' } })));
  assert.equal(typo.automatic, 'BLOCKED');
  assert.match(typo.reasons.join(';'), /halt state unknown/);
});

test('recovery: clearing the halt and topping up the budget allows automatic mode again', () => {
  const f = fixture({ halt: true, budget: 0 });
  assert.equal(claude(go(f)).automatic, 'BLOCKED');
  fs.renameSync(path.join(f.halts, 's1.halt'), path.join(f.halts, 's1.cleared-1'));
  fs.writeFileSync(path.join(f.home, 'state/budget.json'), JSON.stringify({ remaining: 2, unit: 'usd' }));
  assert.equal(claude(go(f)).automatic, 'ALLOWED');
});

test('a guard that never runs is not counted: disabled hooks, wrong matcher, short-circuit command', () => {
  const cases = [
    () => ({ disableAllHooks: true }),
    (g) => ({ hooks: { PreToolUse: [{ matcher: 'NoSuchTool', hooks: [{ type: 'command', command: g }] }] } }),
    (g) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `true || ${g}` }] }] } }),
    (g) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${g}\nexit 0` }] }] } }),
    (g) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${g} > /dev/null` }] }] } }),
  ];
  for (const hookSettings of cases) {
    const v = claude(go(fixture({ hookSettings })));
    assert.equal(v.automatic, 'BLOCKED', String(hookSettings));
    assert.match(v.reasons.join(';'), /guard/);
  }
});

test('Claude secret control without the sandbox is partial, so automatic mode stays BLOCKED', () => {
  const r = go(fixture({ sandbox: false }));
  assert.match(r.clients.find((c) => c.client === 'claude').secret_deny, /partial/);
  assert.equal(claude(r).automatic, 'BLOCKED');
});

test('missing prerequisites block automatic mode: no overlay, and the CLI exits 2 with --require-automatic', () => {
  const f = fixture({ overlay: false, autoMode: true });
  const v = claude(go(f));
  assert.equal(v.automatic, 'BLOCKED');
  assert.match(v.reasons.join(';'), /no local overlay/);
  assert.equal(v.conflict, true, 'auto mode configured while blocked is flagged');
  const r = cli(['--home', f.home, '--root', f.root, '--require-automatic', '--client', 'claude']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /automatic BLOCKED/);
});

test('--require-automatic answers for the launched client, and for all clients without --client', () => {
  const f = fixture(); // claude ALLOWED, codex BLOCKED
  assert.equal(cli(['--home', f.home, '--root', f.root, '--require-automatic', '--client', 'claude']).status, 0);
  assert.equal(cli(['--home', f.home, '--root', f.root, '--require-automatic', '--client', 'codex']).status, 2);
  assert.equal(cli(['--home', f.home, '--root', f.root, '--require-automatic', '--client', 'gemini']).status, 2, 'not detected');
  assert.equal(cli(['--home', f.home, '--root', f.root, '--require-automatic']).status, 2, 'mixed -> blocked');
  assert.equal(automaticExit({ verdicts: [] }), 2, 'no clients -> blocked');
});

test('clients without enforced guards or secret deny stay BLOCKED (codex: documented only)', () => {
  const r = go(fixture());
  const cx = r.verdicts.find((v) => v.client === 'codex');
  assert.equal(cx.automatic, 'BLOCKED');
  assert.match(cx.reasons.join(';'), /secret_deny: documented/);
  assert.match(r.clients.find((c) => c.client === 'codex').notes.join(';'), /outside the shared block/);
});

test('config parsing: jsonc comments after values, single-quoted toml', () => {
  assert.equal(parseJsonc('{"approvalMode": "auto", // note\n "u": "http://x" /* c */}').approvalMode, 'auto');
  assert.equal(parseJsonc('{"u": "http://x//y",}').u, 'http://x//y');
  assert.equal(parseJsonc('{"s": "a,}", "t": [1,],}').s, 'a,}', 'trailing-comma removal never edits strings');
  const f = fixture(); fs.writeFileSync(path.join(f.home, '.codex/config.toml'), "approval_policy = 'never'\n");
  const cx = go(f).clients.find((c) => c.client === 'codex');
  assert.equal(cx.mode, 'never'); assert.equal(cx.automatic_on, true);
});

test('release-admin never runs automatically, and a hold is reported', () => {
  const v = claude(go(fixture({ hold: true }), 'release-admin'));
  assert.equal(v.automatic, 'BLOCKED');
  assert.deepEqual(v.reasons, ['profile never runs automatically']);
  assert.match(v.checks.find((c) => c.name === 'no_hold').detail, /train-hold/);
});

test('this repo has the Claude Read-deny rules the policy requires', () => {
  const s = JSON.parse(fs.readFileSync(path.join(REPO, '.claude/settings.json'), 'utf8'));
  for (const r of policy.claude_repo_deny_required) assert.ok(s.permissions.deny.includes(r), r);
});

test('--can prints the decision and exits 3 on deny', () => {
  assert.equal(cli(['--can', 'read', 'src/a.ts']).status, 0);
  const no = cli(['--can', 'read', '.env']);
  assert.equal(no.status, 3); assert.match(no.stdout, /deny: read \.env/);
});
