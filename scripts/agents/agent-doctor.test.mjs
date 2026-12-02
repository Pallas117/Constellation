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
import { loadPolicy, isSecretPath, readConfig, decide, run } from './agent-doctor.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOCTOR = path.join(REPO, 'scripts/agents/agent-doctor.mjs');
const policy = loadPolicy(REPO);
const CANARY = 'CANARY-not-a-real-secret-7f3a';

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode) fs.chmodSync(file, mode);
}

// A machine with Claude (guard hook + repo deny rules), Codex (with an auth file holding a canary)
// and an overlay. opts tune the overlay: budget, halt, hold, overlay:false, autoMode.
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
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: guard }] }] },
  }));
  write(path.join(home, '.codex/config.toml'), 'model = "m"\n');
  write(path.join(home, '.codex/AGENTS.md'), 'hand-written rules\n<!-- BEGIN gauss-shared (managed) -->\nshared\n<!-- END gauss-shared -->\n');
  write(path.join(home, '.codex/auth.json'), JSON.stringify({ token: CANARY }));
  const halts = path.join(home, 'state/halts'); fs.mkdirSync(halts, { recursive: true });
  if (opts.halt) write(path.join(halts, 's1.halt'), 'failed: git push\n');
  if (opts.hold) write(path.join(home, 'state/train-hold'), 'hold\n');
  write(path.join(home, 'state/budget.json'), JSON.stringify({ remaining: opts.budget ?? 5, unit: 'usd' }));
  if (opts.overlay !== false) {
    write(path.join(home, '.config/gauss/agent-local.json'), JSON.stringify({
      holds: ['~/state/train-hold'], halt_dir: '~/state/halts', budget_file: '~/state/budget.json',
      checkpoint_command: ckpt, guard_commands: [guard],
    }));
  }
  return { t, home, root, halts };
}

const claude = (r) => r.verdicts.find((v) => v.client === 'claude');
const go = (f, profile = 'bounded-develop') => run({ home: f.home, root: f.root, profile, env: {} });

test('permitted work: bounded-develop reads code, writes in its worktree, pushes its own branch', () => {
  const wt = '/tmp/wt';
  assert.equal(decide(policy, 'bounded-develop', 'read', 'backend/server.ts').allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'write', 'scripts/x.mjs', { worktree: wt }).allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'git', 'push-own-branch').allow, true);
  assert.equal(decide(policy, 'bounded-develop', 'net', 'https://registry.npmjs.org/react').allow, true);
  assert.equal(claude(go(fixture())).automatic, 'ALLOWED');
});

test('profiles narrow: inspect writes nothing; develop cannot merge or write outside the worktree', () => {
  assert.equal(decide(policy, 'inspect', 'write', 'a.txt', { worktree: '/tmp/wt' }).allow, false);
  assert.equal(decide(policy, 'bounded-develop', 'write', '../other/a.txt', { worktree: '/tmp/wt' }).allow, false);
  assert.equal(decide(policy, 'bounded-develop', 'git', 'merge').allow, false);
  assert.equal(decide(policy, 'inspect', 'git', 'commit').allow, false);
});

test('denied secret access: secret paths are refused for read and write, examples are not', () => {
  for (const p of ['.env', '.env.local', 'backend/.auth.db', '/home/u/.codex/auth.json', '/home/u/.ssh/id_ed25519', 'certs/server.pem', '/home/u/.gemini/oauth_creds.json']) {
    assert.equal(isSecretPath(policy, p), true, p);
    assert.equal(decide(policy, 'bounded-develop', 'read', p).allow, false, p);
    assert.equal(decide(policy, 'release-admin', 'write', p).allow, false, p);
  }
  for (const p of ['.env.example', 'backend/server.ts', 'docs/auth.md']) assert.equal(isSecretPath(policy, p), false, p);
});

test('denied secret access: the doctor itself never reads a secret file', () => {
  const f = fixture();
  assert.throws(() => readConfig(policy, path.join(f.home, '.codex/auth.json')), /refused/);
  const r = go(f);
  assert.equal(JSON.stringify(r).includes(CANARY), false);
  assert.equal(r.clients.find((c) => c.client === 'codex').sources.some((s) => s.path.endsWith('auth.json')), false);
});

test('forbidden egress: inspect has no network; develop only reaches the allowlist', () => {
  assert.equal(decide(policy, 'inspect', 'net', 'registry.npmjs.org').allow, false);
  assert.equal(decide(policy, 'bounded-develop', 'net', 'https://example.com/upload').allow, false);
  assert.equal(decide(policy, 'bounded-develop', 'net', 'evil.github.com.example.net').allow, false);
  assert.equal(decide(policy, 'release-admin', 'net', 'paste.example.org:443').allow, false);
});

test('exhausted budget blocks automatic mode', () => {
  const v = claude(go(fixture({ budget: 0 })));
  assert.equal(v.automatic, 'BLOCKED');
  assert.match(v.reasons.join(';'), /budget exhausted/);
});

test('halted session blocks automatic mode', () => {
  const v = claude(go(fixture({ halt: true })));
  assert.equal(v.automatic, 'BLOCKED');
  assert.match(v.reasons.join(';'), /halted: s1\.halt/);
});

test('recovery: clearing the halt and topping up the budget allows automatic mode again', () => {
  const f = fixture({ halt: true, budget: 0 });
  assert.equal(claude(go(f)).automatic, 'BLOCKED');
  fs.renameSync(path.join(f.halts, 's1.halt'), path.join(f.halts, 's1.cleared-1'));
  fs.writeFileSync(path.join(f.home, 'state/budget.json'), JSON.stringify({ remaining: 2, unit: 'usd' }));
  assert.equal(claude(go(f)).automatic, 'ALLOWED');
});

test('missing prerequisites block automatic mode: no overlay, and the CLI exits 2 with --require-automatic', () => {
  const f = fixture({ overlay: false, autoMode: true });
  const v = claude(go(f));
  assert.equal(v.automatic, 'BLOCKED');
  assert.match(v.reasons.join(';'), /no local overlay/);
  assert.equal(v.conflict, true, 'auto mode configured while blocked is flagged');
  const cli = spawnSync(process.execPath, [DOCTOR, '--home', f.home, '--root', f.root, '--require-automatic'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stdout, /automatic BLOCKED/);
});

test('clients without enforced guards or secret deny stay BLOCKED (codex: documented only)', () => {
  const r = go(fixture());
  const cx = r.verdicts.find((v) => v.client === 'codex');
  assert.equal(cx.automatic, 'BLOCKED');
  assert.match(cx.reasons.join(';'), /secret_deny: documented/);
  assert.match(r.clients.find((c) => c.client === 'codex').notes.join(';'), /outside the shared block/);
});

test('release-admin never runs automatically, and a hold is reported', () => {
  const v = claude(go(fixture({ hold: true }), 'release-admin'));
  assert.equal(v.automatic, 'BLOCKED');
  assert.deepEqual(v.reasons, ['profile never runs automatically']);
  assert.match(v.checks.find((c) => c.name === 'no_hold').detail, /train-hold/);
});

test('this repo technically enforces the Claude deny rules the policy requires', () => {
  const s = JSON.parse(fs.readFileSync(path.join(REPO, '.claude/settings.json'), 'utf8'));
  for (const r of policy.claude_repo_deny_required) assert.ok(s.permissions.deny.includes(r), r);
});

test('--can prints the decision and exits 3 on deny', () => {
  const ok = spawnSync(process.execPath, [DOCTOR, '--can', 'read', 'src/a.ts'], { encoding: 'utf8' });
  const no = spawnSync(process.execPath, [DOCTOR, '--can', 'read', '.env'], { encoding: 'utf8' });
  assert.equal(ok.status, 0); assert.equal(no.status, 3); assert.match(no.stdout, /deny: read \.env/);
});
