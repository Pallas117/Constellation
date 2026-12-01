# Onboarding

Welcome to Gauss. This page plus your system card and your starter issue are all you need. If something here is wrong, that is a finding: tell your reviewer.

## 1. Confirm your role
- Your role, your first system and your reviewer are in your starter issue in Linear (team GAU; the first one is GAU-262). If any of them is missing, stop and ask in the issue.
- Your access matches your role, not your title. Ask for what the issue needs, nothing more.

## 2. Access request status (what has to be true first)
| Step | Owner | Evidence | Done when |
|---|---|---|---|
| Agreement (NDA) returned and countersigned | Josh | Kept in the restricted folder, never in a repo or page | Josh confirms in the issue (not the document itself) |
| Your own accounts: GitHub, Linear (member, not admin) | You + Josh | Usernames in the issue | Josh confirms |
| Least-privilege grant for the starter task | Josh | Which repo, and read or write | Listed in the issue |
A signed agreement does not grant access by itself. No shared accounts. Never paste keys, tokens, `.env*`, `.auth.db` or `data/` contents anywhere, prompts included.

## 3. Set up (public repo Pallas117/Constellation)
```bash
git clone https://github.com/Pallas117/Constellation.git && cd Constellation
npm ci            # Node 26
npm test          # backend + frontend/lib + scripts tests
npm run quality:full && npm run build
```
Ops shell tests: `bash scripts/ops/gauss-services.test.sh`. It is written for macOS; on Linux, record what fails (that is useful).

## 4. The loop
Linear issue → branch named by the issue's git branch name → small PR that links the issue → tests you ran, pasted in the PR → independent review by the named reviewer → the reviewer (or Josh) merges. Merge and deploy are separate decisions; you do neither on your own. GitHub Actions are billing-locked, so local test output in the PR is the evidence.

## 5. Do not change
Live services, the merge train's queue or hold, Talos/gatebox installs, DNS, Cloudflare, credentials, branch protection, anything under `private/`, and other people's open PRs. If a task seems to need one of these, stop and ask.

## 6. Help
Ask in your issue first (it keeps the record), then the Monday team status thread. Blocked for more than half a day: say so in the issue with what you tried.

## 7. Feedback (5 minutes, at the end of your starter task)
In the issue: (1) where did you get stuck? (2) what was missing or wrong here? (3) how long did setup take?
