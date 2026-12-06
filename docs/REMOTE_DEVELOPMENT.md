# Remote development

Codespaces, local dev containers, and Mac or Linux checkouts all use `npm run dev:setup`, `npm run dev:doctor`,
and the same Git hooks. See [contributing](CONTRIBUTING.md) for review expectations.

**This repository is public.** Keep secrets, `.env` files with local settings, `.auth.db`, `data/mesh/`, customer or
partner data, and internal documents out of Git and public PRs.

When changing machines or tools, [verify the checkout and revision](WORKTREE_ARCHITECTURE.md#verify-the-checkout-and-revision)
before running setup. Carry setup and check results forward in the [private checkout checkpoint](WORKTREE_ARCHITECTURE.md#record-evidence-and-hand-off-work).

## Pick a way to work

| | Codespaces (recommended) | Dev container on your machine | Your own machine |
| --- | --- | --- | --- |
| You need | a browser or VS Code, a GitHub account | Docker + VS Code (Dev Containers extension) | Node from [`.nvmrc`](../.nvmrc), Git, TruffleHog 3, and Go for `tools/argo` |
| Setup | post-create hook, may require a Node switch | post-create hook, may require a Node switch | `npm run dev:setup` |
| Internet | GitHub's datacentre (fast, stable) | yours | yours |
| Cost | your GitHub account's free monthly Codespaces quota | none | none |

The [container image](../.devcontainer/Dockerfile) starts with Node 22, while [`.nvmrc`](../.nvmrc) currently
pins Node 26. If the post-create setup stops at the version check, run `nvm install` and `nvm use` from the
checkout root in a terminal with [nvm](https://github.com/nvm-sh/nvm#installing-and-updating) loaded, then
rerun `npm run dev:setup`.

## GitHub Codespaces

1. On https://github.com/Pallas117/Constellation: **Code → Codespaces → Create codespace on main**
   (or `gh codespace create -R Pallas117/Constellation`). The build installs Go, the GitHub CLI, TruffleHog 3,
   and pre-commit, then attempts `npm run dev:setup`.
2. In the terminal, run `npm run dev:doctor` and address any ✗ entries. Entries marked ! are optional or task-specific.
   Check the Ports tab directly if the doctor could not read visibility.
3. Add your development email to `SIGNUP_ALLOWED_EMAILS` in the local `.env`, then run `npm run dev:all`.
   Open port **8080** from the Ports tab and sign up in the app. Grant admin only if your task requires it
   using `npm run auth:set-role -- <your-email> admin`. The account is local to your codespace.

Keep in mind:

- **Ports stay Private.** Forwarded ports are private by default: "Visible only to you", signed in to GitHub
  ([forwarding ports](https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace)).
  Keep ports private so the app and API stay off the open internet. Share sanitized screenshots or recordings
  in the PR. When `npm run dev:doctor` can read port visibility, it fails if a port is public.
- **Who pays.** A codespace is billed to the personal account that creates it, from its monthly included usage
  (GitHub Free: 120 core hours and 15 GB-month of storage, so about 60 hours a month on the default 2-core machine).
  If your account has no payment method, GitHub blocks Codespaces use once the quota is used up.
  Source: [GitHub Codespaces billing](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces).
  Stop your codespace when you're done (it also stops after 30 idle minutes by default,
  [timeout](https://docs.github.com/en/codespaces/setting-your-user-preferences/setting-your-timeout-period-for-github-codespaces))
  and delete it once your PR has merged.
- **Secrets.** The app runs without any API keys. If a feature needs one, add it as your own Codespaces secret
  (GitHub → Settings → Codespaces → Secrets, for this repository only), never in a file you commit. Ask Josh before
  using any shared key.
- **Pushing.** Codespaces signs you in to Git and the GitHub CLI as yourself, so `git push` and `gh pr create`
  just work.

## Dev container on your own machine

Install Docker and VS Code with the Dev Containers extension, clone the repository, and run **Dev Containers:
Reopen in Container**. Follow the Node and setup guidance above, run `npm run dev:doctor`, then
`npm run dev:all`. Open the app on http://localhost:8080.

## Your own machine

1. Install Git, [nvm](https://github.com/nvm-sh/nvm#installing-and-updating), the GitHub CLI (`gh auth login`), TruffleHog 3 and, for `tools/argo`,
   Go 1.26 or newer.
   - macOS: `brew install trufflehog gh go`
   - Linux: TruffleHog 3 from its [releases page](https://github.com/trufflesecurity/trufflehog/releases) (check the
     download against the release's `checksums.txt`), or the version pinned in `.devcontainer/Dockerfile`.
   - `pip install trufflehog` is **not** TruffleHog 3. It's an old, different tool; `npm run dev:doctor` tells you
     if it's the one on your PATH.
2. `git clone https://github.com/Pallas117/Constellation.git && cd Constellation`
3. Run `nvm install` and `nvm use` from the checkout root to select the pinned Node version. Run
   `npm run dev:setup`, then `npm run dev:doctor`, then `npm run dev:all` (app http://127.0.0.1:8080, API :3001).

## What `npm run dev:setup` does

It's safe to re-run, and it never overwrites settings you changed.

- Checks the running Node major version against [`.nvmrc`](../.nvmrc) and installs dependencies from
  `package-lock.json` when they're missing or out of date.
- Creates `.env` from `.env.example`, private to you (mode 600), with fresh development-only keys
  for device proofs and sign-in sessions. It adds the address you open the app on to `ALLOWED_ORIGINS`;
  sign-in rejects any other origin.
- Creates the local sign-in database (`.auth.db`).
- Installs the git hooks (`npm run security:setup-hooks`). Skip them with `npm run dev:setup -- --no-hooks`.

## Security tooling

These checks run locally. Follow the [worktree workflow](WORKTREE_ARCHITECTURE.md#while-you-work) for local gates
and check the current PR for any hosted results.

| When | What | Blocks |
| --- | --- | --- |
| every commit | TruffleHog 3 on the staged files | secrets that work, or that it couldn't check |
| every commit | detect-secrets (known false positives in `.secrets.baseline`) | high-entropy strings, password-like assignments |
| every commit | never-commit check | `.env*` (except `.env.example`), `.auth.db`, `data/mesh/` |
| every commit | ESLint, JSON/YAML, merge markers, files over 2 MB | broken or oversized files |
| every commit message | Conventional Commits | messages like `fix stuff` (use `fix(api): …`) |
| before review | `npm run security:secrets` | secrets anywhere in files git would commit |
| before review | `npm run security:audit` | known-vulnerable npm dependencies |

GitHub also scans every push for provider tokens and blocks the push (secret scanning with push protection is on
for this repository).

If a hook flags a real secret: don't commit it. If it was already pushed, deleting it isn't enough; it has to be
revoked and replaced. Tell Josh straight away. If a hook flags something that isn't a secret, add a `pragma: allowlist secret`
comment on that line (detect-secrets), or explain it in your PR. Don't skip hooks with `--no-verify`.

Also:

- Turn on two-factor authentication for your GitHub account.
- Don't put tokens in URLs, logs or commit messages, and never weaken TLS or certificate checks.
- Don't let the UI poll an API route your role can't use: CyberTiger counts 401/403 responses and blocks the IP.

## Access

- **Constellation** (this repository): write access. `main` takes pull requests only (no direct pushes, force
  pushes or deletion). Josh reviews and merges.
- **Private repositories** (for example `gauss-ops`): by invitation from Josh. Accept it at
  https://github.com/notifications or in the invitation email.
- **Linear** (workspace gausstalos, team GAU): where work is planned. Name branches with the issue's git branch
  name.
- **The always-on demo** on Josh's Mac isn't shared with the team. Develop against your own local or codespace
  copy; ask Josh if you need to see the demo.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `npm run dev:doctor` shows ✗ | do what its `fix:` line says |
| `better-sqlite3` "was compiled against a different Node.js version" | run `nvm use` from the checkout root, then `npm rebuild better-sqlite3` |
| Codespaces: "Blocked request. This host is not allowed" | restart `npm run dev:all`; the dev server allows `*.app.github.dev` only inside a codespace |
| Sign-in fails with "Invalid origin" | `npm run dev:setup -- --env-only`, then restart the backend |
| Port 8080 or 3001 already in use | stop the other dev server (`npm run dev:tailscale:doctor:fix` frees them on a Mac) |
| The TruffleHog hook fails on every commit | install TruffleHog 3 and make sure it comes first on your PATH |
