#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "${ROOT}" ]]; then
  echo "Error: run from inside a git repository." >&2
  exit 1
fi
cd "${ROOT}"

if [[ $# -lt 1 ]]; then
  echo "Usage: bash scripts/release/create-tag.sh vX.Y.Z"
  exit 1
fi

TAG="$1"
if [[ ! "${TAG}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
  echo "Error: tag must be semantic version style (example: v1.2.3 or v1.2.3-rc.1)." >&2
  exit 1
fi

CURRENT_BRANCH="$(git branch --show-current)"
DEFAULT_BRANCH="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || echo main)"

if [[ "${CURRENT_BRANCH}" != "${DEFAULT_BRANCH}" ]]; then
  echo "Error: create release tags from ${DEFAULT_BRANCH}. Current: ${CURRENT_BRANCH}" >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Error: working tree is not clean. Commit or stash before tagging." >&2
  exit 1
fi

if git rev-parse "${TAG}" >/dev/null 2>&1; then
  echo "Error: tag already exists locally: ${TAG}" >&2
  exit 1
fi

if git ls-remote --tags origin "refs/tags/${TAG}" | grep -c "${TAG}" >/dev/null; then
  echo "Error: tag already exists on origin: ${TAG}" >&2
  exit 1
fi

# Release records (GAU-69): every tag has its CHANGELOG entry, and its SBOM passes the licence check.
if ! awk -v h="## [${TAG#v}]" 'index($0, h) == 1 {f = 1} END {exit !f}' CHANGELOG.md 2>/dev/null; then
  echo "Error: CHANGELOG.md has no '## [${TAG#v}]' entry. Add one (move the Unreleased entries under it) before tagging." >&2
  exit 1
fi

# Deployment policy: full local Mac gates, exact commit and tree. Remote merge-only
# results deliberately cannot become release evidence.
RELEASE_SHA="$(git rev-parse HEAD)"
RELEASE_TREE="$(git rev-parse 'HEAD^{tree}')"
bash scripts/ops/gauss-services.sh gates record "$ROOT"
GATE_RECORD="$(bash scripts/ops/gauss-services.sh gates evidence "$RELEASE_SHA")"
export GATE_RECORD RELEASE_SHA RELEASE_TREE
node --import tsx --input-type=module -e '
  import { validateGateEvidence } from "./scripts/release/gate-evidence.ts";
  if (!validateGateEvidence(JSON.parse(process.env.GATE_RECORD), process.env.RELEASE_SHA, process.env.RELEASE_TREE)) {
    console.error("Release needs full passing local Mac gate evidence for its exact commit/tree"); process.exit(1);
  }
'

echo "Writing the SBOM and checking third-party licences (npm run release:sbom)..."
if ! npm run -s release:sbom; then
  echo "Error: the licence check failed; not tagging ${TAG}." >&2
  exit 1
fi

[ "$(git rev-parse HEAD)" = "$RELEASE_SHA" ] && [ -z "$(git status --porcelain)" ] || {
  echo "Checkout changed during release preparation; not tagging." >&2; exit 1;
}
MESSAGE="Release ${TAG}

Gauss-Gate-Record: ${GATE_RECORD}"

git tag -a "${TAG}" "$RELEASE_SHA" -m "${MESSAGE}"
git push origin "${TAG}"

echo "Created and pushed tag: ${TAG}"
echo "Attach the release records: gh release create ${TAG} --verify-tag --notes-from-tag build/sbom/*"
