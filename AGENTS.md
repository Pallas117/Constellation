# Gauss contributor and agent protocol

This protocol applies to every contributor: people, Claude, Codex and any other agent. Tool-specific notes live in their own files (`CLAUDE.md` imports this one). Its goal is to keep prompts, plans, PR descriptions and code in step, and to make unsupported claims visible instead of letting them reach `main`.

## Before changing code

1. Start from a tracked issue (`GAU-NN`). Take the outcome and acceptance criteria from the issue. If acceptance is missing, record it as unknown or ask; do not invent it.
2. Check for existing work on the issue first: open PRs, branches and active sessions. Keep one writer per worktree.
3. Open what you cite. Confirm a file, function, test, command or route exists (`rg`, `git grep`) before naming it in a plan, PR or handoff.

## While changing code

- Keep the change inside the issue's scope. Record unrelated findings as new issues instead of widening the PR.
- Reuse the existing gates (`npm run verify`, `npm run audit:adherence`, `npm test`) and scripts before adding tooling.
- Requirements live in `requirements/requirements.json`; map new behaviour to a requirement and a tagged test (`[REQ-ABC-001] ...`).

## Claims and evidence

- Every claim in a PR description or handoff is one of: **verified** (with an evidence link), **unverified** (said plainly) or **contradicted** (fix it before merge).
- "Tests pass" names the command, the full commit it ran on and the result. A pass on an earlier commit is stale evidence for the current head.
- A merged PR, a closed or Done issue, a workflow definition or a local run alone does not prove deployment, CI success or acceptance.
- Unknown is an acceptable answer. A guess presented as fact is not.

## Provenance

- Fill in the PR's `## Change Provenance` block. Schema, attribution levels and rollout: `docs/CHANGE_PROVENANCE.md`.
- Record origin at the level of evidence you have: a `Co-authored-by` trailer, branch name or signing account is `claimed`; a provider's own run record is `provider-reported`. An unknown generator is valid.
- Never put secrets, tokens, email addresses or machine-specific paths in the record or the PR.
- The merge train will not gate a PR without a valid record, so it cannot merge to `main` until the record is fixed.
- Check it before asking for review:
  `npm run check:provenance -- --body-file <pr-body.md> --head "$(git rev-parse HEAD)"`

## Handoff

End every session, human or agent, with: issue, repository, branch or PR, head commit, checks run with their results and commits, claim status, unknowns and blockers, and one next action.

## Measured, not scored

The provenance check counts stale evidence, unverified and contradicted claims, and unknown origins per PR, so unsupported claims and rework can be tracked over time. These counts measure what was recorded, not whether the code is correct; review and the verification gate still decide.
