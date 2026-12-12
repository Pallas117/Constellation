# Sign-in recovery (break glass)

What to do when someone can't sign in, a device is lost, or the sign-in database is damaged.

- **Threat model:** TM-20. **FMEA:** FM-29.
- **The break glass** is a shell on the machine that runs the backend. Everything below needs one, so keep that machine's own login safe: FileVault, a strong account password, and Remote Login keys-only.
- **Secrets stay out of this file.** Where the sealed copy of the recovery details is kept, and who holds it, is written down privately, not here.

## Every day (automatic)

- `scripts/ops/auth-backup.sh backup` takes a consistent copy of `.auth.db` while the backend runs. It checks the copy (`integrity_check` and the sign-in tables), keeps the newest 14 copies, and writes a counts-only line to `manifest.jsonl` (no emails).
  - **Where copies go:** `~/Library/Application Support/Gauss/backups/auth` on a Mac, or `~/.local/state/gauss/backups/auth` on Linux. The folder is 0700 and each file is 0600.
- `scripts/ops/auth-backup.sh verify` is the restore test. It opens the newest copy in a temporary folder and runs the same checks. It warns when:
  - no admin account exists;
  - an admin or operator has fewer than two passkeys;
  - the newest copy is over 36 h old.
- **Off-device copies are a person's decision.** The copies hold emails and password hashes. If you move one off this machine, encrypt it first (for example `age -p`), and never put it in the repo, chat or email.

## Someone forgot their password or lost their only device

1. If they have a second passkey or SSO, they sign in with that. Password sign-in pauses after 5 failures for that email, up to 15 min; passkey and SSO don't pause.
2. If not, an admin, or anyone with the break glass, sets a new role or account:
   - `npm run auth:set-role -- <email> <user|staff|operator|admin>` changes a role;
   - a fresh sign-up with the same email is not possible while the old account exists: delete it only with the owner's confirmation.
3. Once they're in again, they **add a second passkey on a different device** straight away. The restore test warns about every admin or operator who has fewer than two.

## A device was lost or stolen

1. Revoke that device's passkey from another device signed in with a passkey (account settings). If the owner has no other passkey, use the break glass:
   - `npm run auth:set-role -- <email> user` takes operator and admin powers away at once (a stolen session keeps only the viewer role); the role goes back once the person has signed in again on a device they trust;
   - `npm run auth:reset-passkeys -- <email>` deletes all of that account's passkeys and ends all its sessions (prints counts only), so the stolen device's passkey and any session it holds stop working. The owner signs in with their password or SSO and registers new passkeys.
   - **Order matters (review of #421, 12 Dec 2026):** with no passkeys left, the next fresh sign-in may enrol the first passkey without a passkey check. If the lost device may hold the saved password, a thief could enrol theirs first. So: (1) lower the role with `auth:set-role` first; (2) change the account's password from a trusted device (account settings), or for SSO sign the account out of all sessions at the identity provider; (3) only then run `auth:reset-passkeys`; (4) give the role back only after the owner has registered a new passkey on a device they trust.
2. Remove its Tailscale node (admin console) and expire its key.
3. If it held an Argo device token, revoke the device on `/mesh` (staff or admin) and enrol it again with a new token.
4. Check the CyberTiger log for sign-ins from that device after the loss.

## Passkeys that can't be used (host name changed, GAU-305)

A passkey works only on the host name it was made for (its WebAuthn RP ID). Passkeys made on Judith (`localhost`) can't sign in on the hub (`gauss-hub.<tailnet>.ts.net`). Worse, an account that still holds one is refused every passkey add or delete (HTTP 428, "Confirm with one of your passkeys first"), because that needs a fresh touch of a passkey it can no longer use.

- **During a move:** `migrate-data.sh restore <file.age> <sha256> --drop-passkeys` deletes every passkey from the incoming sign-in database before it goes live (scripts/ops/vps/README.md §9 step 7). Use it whenever the new host name differs from the old one.
- **Afterwards, per account (break glass):** on the machine that runs the backend, `npm run auth:reset-passkeys -- <email>`. It deletes that account's passkeys and ends its sessions, prints how many, and refuses an unknown email. It never prints credential IDs or keys, and refuses to run when `AUTH_DB_PATH` names no file. On the hub the database is not `.env`'s: `sudo -u gauss env AUTH_DB_PATH=/var/lib/gauss/auth/auth.db npm --prefix /opt/gauss/src run auth:reset-passkeys -- <email>`. The person signs in with their password or SSO, registers a new passkey on this host, then a second on another device.

## Every admin is locked out

On the backend machine (the break glass):

```sh
npm run auth:set-role -- <your email> admin
```

Then sign in and repair the other accounts. If the account itself is gone, restore the database (next section).

## The sign-in database is lost or damaged

```sh
scripts/ops/gauss-services.sh uninstall            # stops both services (install brings them back)
scripts/ops/auth-backup.sh verify                  # pick a copy that passes
scripts/ops/auth-backup.sh restore "<backup dir>/auth-<time>.db"
scripts/ops/gauss-services.sh install              # start again
```

- `restore` refuses a copy that fails the checks.
- Stop the backend before restoring: a running backend keeps the old file open and keeps honouring its sessions until it restarts, so a restore only ends every session if the backend is stopped first.
- It never deletes the current file: that file moves aside as `.auth.db.before-restore-<time>`.
- Afterwards, check `/health`, sign in, and expect anyone who signed up after that copy to need their account again.
- Copies hold no sessions or one-time tokens (they are deleted and the file vacuumed), and a restore ends every session, including ones from older copies: everyone signs in again, and nothing signed out, idle-ended or revoked comes back. OAuth provider tokens (Google access, refresh and ID tokens on SSO accounts) are cleared too; SSO gets fresh ones at the next sign-in. Accounts, password hashes, SSO links, passkeys and roles are kept.

## After any recovery

- Note what happened and when in the ops log (`scripts/ops/gauss-services.sh events`).
- Run `scripts/ops/auth-backup.sh backup` once things are right, so the next copy is a good one.
