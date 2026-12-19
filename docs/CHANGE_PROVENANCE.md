# Change provenance

GAU-370 · Requirements REQ-PROV-001 to REQ-PROV-003 and REQ-OPS-055 · Check: `scripts/ci/change-provenance.ts` · Tests: `scripts/ci/change-provenance.test.ts`, `scripts/ops/gauss-services.test.sh`

Every PR carries a small, provider-neutral record of who or what produced the change and what was actually checked. The same record works for people, Claude, Codex and producers nobody recorded. The shared protocol is in `AGENTS.md`.

## Why

Prompts, plans, PR descriptions and code drifted apart: descriptions said fixes were unpushed after they merged, passing checks were quoted for earlier commits, and model origin was read from commit trailers. The record separates what is claimed from what is evidenced, and binds validation to the exact commit under review.

## The record

Add a `## Change Provenance` heading to the PR description, followed by a `json` code block:

```json
{
  "schemaVersion": 1,
  "issues": ["GAU-370"],
  "repository": "Pallas117/Constellation",
  "contributors": [
    { "role": "generator", "kind": "agent", "attribution": "claimed", "provider": "anthropic", "note": "Co-authored-by trailer only" },
    { "role": "committer", "kind": "human", "attribution": "claimed" }
  ],
  "validation": [
    { "check": "npm run verify", "result": "pass", "sha": "<full 40-character head commit>", "evidence": "test-results/verification/vcrm.md" }
  ],
  "claims": [
    { "text": "Stale passes are reported", "status": "verified", "evidence": "scripts/ci/change-provenance.test.ts" }
  ],
  "unknowns": ["generator run record not available"]
}
```

| Field | Rule |
|---|---|
| `schemaVersion` | `1` |
| `issues` | At least one tracked issue identifier, such as `GAU-370`. `GAU-000` is the template placeholder and is reported. |
| `repository` | Optional, `owner/name`. |
| `contributors` | At least one. `role`: generator, author, committer, pusher, reviewer or merger. `kind`: human, agent or unknown. `attribution`: see below. Optional `provider`, `model`, `runId`, `evidence`, `note`. |
| `validation` | At least one. `result`: pass, fail, skipped or not-run. A pass or fail needs the full 40-character `sha` it ran on. Optional `evidence`. |
| `claims` | Optional. `status`: verified (needs `evidence`), unverified or contradicted (reported until fixed). |
| `unknowns` | Optional list of what is not known, such as a missing run record. |

Unknown fields are reported, so typos do not pass silently. Evidence is an `https` link or a repository path.

## Attribution levels

| Level | Means | Needs |
|---|---|---|
| `unknown` | Nobody recorded who or what produced it. Valid. | Must not name a provider, model or run. |
| `claimed` | Someone said so: a commit trailer, branch name, signing account or note. | Nothing more; it never counts as stronger evidence. |
| `provider-reported` | The producing system's own record, such as a coding-session or run link. | An evidence link. |
| `attested` | A signed statement verified by standard tooling. | An evidence link. This check records it but does not verify it. |

A verified commit signature identifies the signing key and binds the commit contents. It does not establish which model or tool wrote the change.

## Exact-revision evidence

A passing result counts as current only when its `sha` equals the PR head. Any other pass is reported and counted as stale. Failed, skipped and not-run results are counted separately, never hidden.

## Running the check

```sh
npm run check:provenance -- --body-file pr-body.md --head "$(git rev-parse HEAD)"
npm run check:provenance -- --body-file pr-body.md --head "$(git rev-parse HEAD)" --json
```

The default mode prints `WARN` lines and exits 0. `--enforce` exits 1 when any problem is found. The check reads only the PR description; it runs no candidate code and calls no network service. `.github/workflows/change-provenance.yml` runs it in warning mode when GitHub Actions is available; the local gate remains the primary check.

## Metrics

Each run prints one `provenance metrics` line:

- `contributors`: count per attribution level, including unknown origin;
- `validation`: current, stale, failed and not-run results;
- `claims`: verified, unverified and contradicted claims;
- `unknowns`: recorded unknowns.

Tracked across PRs, stale evidence and unverified or contradicted claims show where handoffs drift from the code. They measure what was recorded, not whether the change is correct.

## Rollout

1. **PR check, warning only.** The PR template carries the record. `npm run check:provenance` and `.github/workflows/change-provenance.yml` report problems without blocking.
2. **Merge train, enforced by default.** Before gating a train PR (`gates enqueue <sha> --pr N`), the runner reads the PR description and checks the record with the checker from its own control revision (`runner.src`), never the candidate's copy. With `GAUSS_PROVENANCE=enforce`, the default, a missing or invalid record is `SKIPPED` before any run. Problems the runner can't settle, such as no Node, no checker at the control revision or no reply from GitHub, also skip: it fails closed.
3. **Required on main.** Only the runner posts `gauss/gates`, and ruleset 25709236 requires it on `main` with strict current-base. A head the train skipped never gets that status, so GitHub refuses its merge, by the train or by hand.

`GAUSS_PROVENANCE=warn` logs problems and gates the PR as before; `off` turns the check off. In the train, a pass recorded on an earlier commit is counted as stale but does not stop the run (`--stale-ok`): the gate run on the exact head is the evidence for that head. Each check writes one `train_provenance` event with its metrics to `events.jsonl`.

The train enforces it once its control revision includes this change: after it merges to `main`, or with `gates pin`. Open PRs need a valid record in their description before the train will gate them.

## Not covered yet

- A description edited after its gate run is not checked again at merge time;
- ruleset bypass actors are not visible through the public API (the train only merges while its own login cannot bypass the ruleset);
- ingesting GitHub and Linear events with idempotent event IDs;
- recording the source-head to merge-commit mapping for squash and rebase merges;
- verifying attestations;
- adapters that read provider run records automatically.

These stay open under GAU-370.
