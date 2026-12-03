# Merge train and release safety review

Baseline: `604625e952713796f460bc15d04cfb79ae8215ae` (fetched `origin/main`).
The working branch started at that exact commit. Local fixture regressions reproduced
the merge-boundary race, deleted telemetry, unrelated tag evidence, swallowed lint
failure, and three passing aggregates with failed mandatory prerequisites before
implementation. Fixtures use temporary repositories and mock external operations.

## Implemented behavior

- **Merge train containment:** fetch errors and mismatched tree arguments are refused.
  A passing request is **HELD**, never sent to the head-only merge endpoint and never
  recorded as MERGED. Syncing main into PR branches and gate recording remain intact.
  This deliberately stops automatic merging; it does **not** establish server-side
  serialization or authorize another merge path. Draft, sensitive-file and remote
  trust boundaries remain in place. Remote merge-only passes cannot deploy code.
- **Runtime data:** both deployers and npm rollback use the same protected checkout.
  Runtime files retain their contents and inode through tracked/ignored transitions.
  Staged changes, symlink/directory replacements and conflicting recovery copies are
  refused. Refused checkouts restore the index; saved copies remain recoverable.
  The protection code is retained in memory across switches to older releases.
- **Workflow outcomes:** lint, native Node unit tests, PR E2E, coverage and mandatory
  aggregate dependencies fail closed. Native TAP must contain complete, consistent,
  nonzero test counts. Coverage uses Node's real process thresholds (at least 80%
  lines, branches and functions) plus report validation. The scope is exercised
  TypeScript application source under backend, frontend/src/lib and scripts,
  excluding tests and test setup; it does not claim coverage of unexercised files.
  The previous workflow documented an 80% critical-path target but enforced none.
  No coverage waiver or lower threshold is introduced.
- **Release prerequisites:** build, migration validation and health validation are
  mandatory on every run. Readiness must succeed on release tags and be skipped
  elsewhere. Auto-version must succeed on main pushes and be skipped elsewhere.
  These jobs validate repository checks; they do not verify a live deployment.
- **npm release evidence:** tag creation records the full existing local gate set,
  including ops/platform, quality, UI and verify gates. A single structured annotated
  tag record must match the exact full commit and tree, contain successful gate exits,
  complete test/requirements counts and Mac platform evidence. Tag annotations and
  activation use the same immutable object. Missing, malformed, remote-only and
  different-commit records fail. Npm release tags deliberately do not inherit evidence
  from same-tree commits. The existing service deployer's tree-keyed gate records
  retain their same-tree behavior; npm consumes that record format with the stricter
  exact-release binding. Older tags need a new verified release tag; do not rewrite
  published tags to retrofit evidence.

## Verification and remaining requirements

Targeted commands (run from the repository root):

```sh
node --import tsx --test backend/lib/deploy.test.ts scripts/release/safety.test.ts scripts/release/protected-checkout.test.ts scripts/release/gate-evidence.test.ts scripts/ci/check-test-results.test.ts
npx tsc --noEmit -p tsconfig.tooling.json
npx eslint scripts/release/*.ts scripts/ci/*.ts backend/lib/deploy.test.ts
bash -n scripts/ops/gauss-services.sh scripts/ops/gauss-services.test.sh scripts/release/protected-checkout.sh scripts/release/create-tag.sh
mise exec actionlint@1.7.11 -- actionlint .github/workflows/type-safety-lint.yml .github/workflows/test-coverage.yml .github/workflows/release-pipeline.yml
```

Deliberate-failure fixtures cover concurrent-base movement at the old merge boundary,
fetch failure, stale tree evidence, runtime transition/refusal/recovery, unrelated
or incomplete release evidence, native test failure, absent/malformed test reports,
below-threshold coverage, lint failure, and failed/missing/skipped/cancelled mandatory
job results. Event applicability covers main/branch/tag pushes, PRs and manual runs.

**Still required before automatic merging or release-readiness claims:** provision and
independently verify server-side current-base/tested-tree enforcement, required checks,
bypass permissions, and checks for the resulting merge tree, including mandatory Mac
platform gates. The available repository-scoped tools do not expose ruleset inspection
or configuration. No rules or secrets were changed. The train stays held rather than
trusting a local lock. Run the full Mac gate set and real Actions checks on the review
commit; focused fixtures do not replace them. Application-wide coverage percentages
have not been measured by these focused tests. No services, Judith/Talos jobs, guard
configuration, merges or deployments were exercised. Argo memory-guard work remains
separate in GAU-259. Use least-privilege credentials and retain restricted SSH access.

The PR validation record identifies the tested commit and tree. Implementation and
local regression results are review evidence, not deployed or runtime-verified outcomes.

## Server-side enforcement (3 Dec 2026)

Ruleset 25709236 ("main: pull requests only") on the default branch now also has
`required_status_checks`: context `gauss/gates`, with `strict_required_status_checks_policy: true`
(the PR head must contain the current main), and the bypass list stays empty. The gate runner posts
`gauss/gates` for merge-train requests (`gates enqueue <sha> --pr N`): `pending` at enqueue,
`success` or `failure` with the tested tree. Snapshots of the ruleset before and after the change,
and the refusal-test results, are recorded in GAU-256. Roll back by PUTting the "before" snapshot.

Limits: the status is posted with the owner's own `gh` login, so it guards against mistakes and
stale bases, not against someone who holds a write token (one other collaborator has write access).
Pinning the check to a GitHub App (`integration_id`) would close that, at the cost of a new app and key.
