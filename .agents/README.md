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
missing prerequisite (including a missing overlay) reports **BLOCKED**, and
`--require-automatic` exits 2 so a launcher can refuse to start.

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
| Secret paths | **enforced** in this repo by `.claude/settings.json` deny rules (test-checked) | documented only | documented only |
| Egress allowlist | documented (no sandbox) | enforced only when `sandbox_mode` is `read-only` or `workspace-write` | Cursor: when its sandbox is on; others documented |
| Pre-tool guard, halt, budget | enforced by machine hooks when the overlay names them | none | none |
| Automatic-mode gate | **reported** by agent-doctor; enforced only where a launcher calls `--require-automatic` | same | same |
| Profiles | documented; `--can` answers per action | same | same |

agent-doctor is report-only: it changes no client setting, and it never opens a file that matches
`secret_paths`.
