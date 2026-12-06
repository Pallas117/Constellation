# Worktree workflow

Several people and agents work on this repo in parallel, each in their own git worktree. This page covers where checkouts live, how to start and finish a piece of work, and the rules that keep parallel work from colliding.

## Where checkouts live

| Kind | Location | Rules |
| -- | -- | -- |
| Main checkout | the repo folder | Integration only. Don't commit here, and don't touch its uncommitted files. |
| Worktrees | `<main checkout>.worktrees/<branch>`, with `/` in the branch written as `__` | Create with `npm run wt:create`; one branch per worktree. |
| Live deploy | `<main checkout>.worktrees/live` | Detached at the deployed commit and changed only through the deploy runbook (`scripts/ops/gauss-services.sh`). Never pruned. |
| Claude desktop sessions | `<main checkout>/.claude/worktrees/<random-name>` | Created by the app, one per session, on a placeholder `claude/<name>` branch; the work branch is checked out inside. The app removes them when the session is archived. |

On the dev Mac, if `gauss-where` is installed, use `gauss-where constellation` and `gauss-where constellation-live` to find the main and live checkouts. Quote paths that contain spaces. Use Git to verify the checkout you will actually work in.

## Verify the checkout and revision

Run these commands in the intended checkout before editing, running a check, or resuming a handoff:

```sh
git worktree list --porcelain
git rev-parse --show-toplevel
git status --short --branch
git rev-parse HEAD 'HEAD^{tree}'
```

Match the checkout path and branch (or detached HEAD) to the task. The last command prints the commit SHA and then its tree SHA. Both describe the committed state, so record any staged, unstaged, or untracked files used by a run.

From the checkout root, confirm a path is tracked with `git ls-files -- README.md`, and inspect its committed contents with `git show HEAD:README.md`. Substitute the path you need. For a historical claim, use its cited commit in place of `HEAD`. Use `git diff HEAD -- README.md` to see changes to the tracked file in the current checkout. Check script names and arguments against the current implementation before copying commands from a note.

## Start work

1. **Pick the Linear issue and use its branch name** (`jzwnathan/gau-<n>-…`), so the PR links to it automatically. Without an issue, use `<type>/<name>` (`fix/`, `chore/`, `docs/`, `ops/`).
2. **Create the worktree:** `npm run wt:create -- <branch>`. It fetches first and branches from `origin/main`, not from your local `main`, which may be stale. The new branch has no upstream until its first push.
3. **Install:** Use the Node version in [`.nvmrc`](../.nvmrc), then run `npm ci`. That also builds the native MHD module. See [remote development](REMOTE_DEVELOPMENT.md) for environment setup.

## While you work

- **Push shareable changes early and open a draft PR.** The Linear branch name links the issue automatically. For GitHub issues you intend to close, give each issue its own closing keyword.
- **In a shared folder, run `git pull --ff-only` before committing.**
- **Run the local gate** before asking for review: `npm test` and `npm run build`, plus `go test ./...` in `tools/argo` if you touched it. Record the results with the revision they cover.
- **Keep work in progress small:** about 8 open PRs at a time. Stack PRs only when you have to, and merge stacks bottom-up. When a base merges, retarget the next PR to `main` and merge `main` into it. Don't rebase branches you've already pushed.

## Record evidence and hand off work

- **Documented:** A source describes the result or expected behavior. Cite the file and commit or the versioned artifact.
- **Observed:** A person or agent ran the check and recorded what happened on a specific checkout and revision.
- **Independently reproduced:** A second person or agent reran the check from a separate checkout at the recorded revision, with the relevant inputs and setup, and obtained the same result. Reading the first run's log is a review of that observation.

For each run, record who ran it and when (UTC), the checkout path, branch, commit and tree, any local changes used, the exact command and working directory, relevant tool versions and input or fixture identifiers, the exit status, and the actual result. Link to the supporting log, report, screenshot, or recording. Record failures and blocked attempts with the same context. If a command includes sensitive arguments, redact their values and give the authorized recipient a safe way to supply them.

Keep one current Markdown checkpoint per active checkout in access-controlled storage outside the repository. Update it before pausing, switching sessions or tools, or handing off. Include the task or PR, checkout identity and local changes, completed work, evidence with its status, open questions or blockers, and the next action. Share the checkpoint location privately with the next person or agent. On resume, verify the checkout and revision again and check whether the evidence still applies.

Keep secrets, customer or partner data, and raw private artifacts out of Git, including branches, diffs, and commit messages. Keep private evidence in its approved location and reference it from the checkpoint. Use sanitized summaries or artifacts in public PRs. If a claim lacks support, correct or qualify it in the Markdown that makes it, and record what evidence is still needed.

## Finish

- **After the PR merges, remove the worktree:** `npm run wt:remove -- <branch>`. On the dev Mac, `gauss-wt-prune --apply` removes every worktree whose PR is merged or closed, provided it's clean, fully pushed and not in use. It dry-runs without `--apply`.
- **Delete merged branches** locally and on GitHub, with the maintainer's OK.
- **Check the state:** `gauss-wt-prune --report` (dev Mac) lists every worktree with its uncommitted files, unpushed commits, how far it is behind its GitHub branch and `main`, its PR, and whether it's in use.

## Commands

| Command | What it does |
| -- | -- |
| `npm run wt:create -- <branch> [base]` | Fetch, then create `<main checkout>.worktrees/<branch>` from `origin/main` (or `base`). Reuses the branch if it already exists locally or on GitHub. |
| `npm run wt:list` | List worktrees. |
| `npm run wt:status` | Show each worktree's branch, number of changed files and upstream. |
| `npm run wt:sync` | Fetch once (worktrees share one repository), then show status. |
| `npm run wt:remove -- <branch\|path>` | Remove a worktree (refuses if it has changes). |
| `npm run wt:prune` | Drop metadata for worktrees whose folders are gone. |
| `npm run wt:doctor` | Show the repo root, worktree home and any stale metadata. |

## Safety rules

- Never remove the main checkout or the live worktree.
- One branch per worktree; git refuses to check out the same branch twice.
- No force pushes, and no `git reset --hard` on shared branches.
- Never commit build output (`build/`, `dist/`, `*.o`), `.env*`, `.auth.db` or `data/mesh/`.
