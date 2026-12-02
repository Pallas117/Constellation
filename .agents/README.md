# Agent policy (gauss-agent-policy v1.0.0)

One set of rules for every AI coding agent in this repo: Claude Code, Codex, opencode, Cursor,
Gemini and local models. `policy.json` is the source; this page explains it. It is public, so it
names no device, network, person or credential.

Check a machine: `npm run dev:doctor` (section "AI agents") or
`node scripts/agents/agent-doctor.mjs [--profile inspect|bounded-develop|release-admin] [--json]`.
Ask the policy about one action: `node scripts/agents/agent-doctor.mjs --can read .env` (exit 3 = deny).

## Precedence
1. **Holds** on the machine win over everything (no merges or releases while one exists).
2. **Private machine policy** (the owner's global instructions and the local overlay). This repo never overwrites it.
3. **`policy.json`**.
4. **Client adapters** (CLAUDE.md, AGENTS.md blocks, client config) may only narrow what the policy allows.

## Profiles
| Profile | Writes | Network | Git | Automatic? |
|---|---|---|---|---|
| Inspect | none | none | status, log, diff, show, fetch | yes, when prerequisites hold |
| Bounded Develop | one worktree, own branch | egress allowlist only | + commit, push own branch, draft PR | yes, when prerequisites hold |
| Release/Admin | repo | egress allowlist only | merge, deploy, tag | **never**: a named human approves each action |

Secret paths (`.env*` except `.env.example`, `.auth.db`, keys, `auth.json`, OAuth and token files) are
denied to every profile for read and write.

## Automatic mode needs every prerequisite
`policy`, `secret_deny` and `guard` enforced by the client; plus, from the machine's local overlay,
`no_halt` (no halted session), `checkpoint` (a checkpoint command exists) and `budget` (machine-readable,
above zero). Release/Admin also needs `no_hold` and `human_approval`, so it is never automatic. A
missing **or unverifiable** prerequisite (no overlay, unreadable halt dir, invalid budget) reports
**BLOCKED**. `--require-automatic --client <name>` exits 2 unless that client is ALLOWED (without
`--client`: unless every detected client is), so a launcher can refuse to start.

## Local overlay (private, per machine; never committed)
`$GAUSS_AGENT_LOCAL` or `~/.config/gauss/agent-local.json`:
```json
{ "holds": ["~/path/to/hold-file"], "halt_dir": "~/path/to/halts",
  "budget_file": "~/path/to/budget.json", "checkpoint_command": "your-checkpoint-command",
  "guard_commands": ["/abs/path/to/pre-tool-guard"] }
```
`budget.json` is `{"remaining": <number>, "unit": "usd|runs"}`.

## Documented vs technically enforced (v1)
| Control | Claude Code | Codex | opencode / Cursor / Gemini |
|---|---|---|---|
| Secret paths | **partial**: `.claude/settings.json` denies the Read tool on `.env*` and `.auth.db` only (test-checked); Bash (`cat .env`) and the other patterns are not covered. agent-doctor counts it as enforced only with Claude's sandbox on; that the sandbox blocks such Bash reads is UNVERIFIED | documented only | documented only |
| Egress allowlist | documented (enforced only with the sandbox on) | enforced only when `sandbox_mode` is `read-only` or `workspace-write` | Cursor: when its sandbox is on; others documented |
| Pre-tool guard | whatever the machine's hooks do; agent-doctor only checks that the named guard really runs on Bash (not disabled, matcher covers Bash, command is the guard) | none | none |
| Halt, budget, holds | read by agent-doctor from the overlay; enforced only by the machine's own hooks and launchers, not by this repo | same | same |
| Automatic-mode gate | **reported**; enforced only where a launcher calls `--require-automatic --client <name>` (nothing does yet) | same | same |
| Profiles | documented; `--can` answers per action (advisory until a hook calls it) | same | same |

agent-doctor is report-only: it changes no client setting, and it never opens a file that matches
`secret_paths`, directly or through a symlink; a config it cannot parse is reported without echoing
its content.
