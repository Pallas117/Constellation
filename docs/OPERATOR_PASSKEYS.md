# Operator passkeys (GAU-235, part 1)

Sign in to the Gauss console with one touch: Touch ID on a Mac, Face ID or a fingerprint on a phone. This is part 1 of
the split of #211 (review: `review-211.md`, 3 Dec 2026): passkey sign-in and passkey management only. Step-up for admin
routes, the operator pattern and phone pad, the browser idle timer and the polling change come in later parts.
Requirement: `REQ-SEC-003` in `requirements/requirements.json`.

## What it is

- **Passkeys (WebAuthn)** through better-auth's own passkey plugin (`@better-auth/passkey`, the same version as
  `better-auth`). Configuration: `backend/better-auth.ts`. Policy and constants: `backend/passkey-policy.ts`.
- **User verification is required.** Registration asks for a discoverable credential with
  `userVerification: "required"`, and sign-in options are rewritten from the plugin's `"preferred"` to `"required"`.
  The plugin itself verifies with `requireUserVerification: false`, so `better-auth.ts` refuses any registration or
  sign-in whose authenticator did not verify the person, before anything is stored or a session is created.
- **Biometrics never leave the device.** The server only learns that the check passed (the UV flag) and checks a
  signature over a fresh challenge. Gauss stores a credential ID, the public key, a signature counter, the AAGUID, a
  device type, a "backed up" flag, transports, a name and a date. Nothing biometric.
- **Origin and RP ID are pinned.** Without an `origin` setting the plugin trusts whatever Origin header a request
  carries; here it is the configured list, so a ceremony from any other site fails.
- **Replays fail.** Each challenge is single-use, and an assertion whose signature counter did not increase is
  refused (tested). Synced passkeys (iCloud Keychain, Google Password Manager) report counter 0, so the counter check
  does not apply to them; the single-use challenge still does.

## What it is not

- **Not post-quantum.** Passkeys sign with ECDSA P-256 or Ed25519.
- **Not the only way in.** Password and Google sign-in still work. Making the console passkey-only is a separate
  decision.

## Actions

| Action | How | Server side |
|---|---|---|
| Add the first passkey | Console header fingerprint, or `/account/security` → *Add this device* (Touch ID) or *Add a phone* (QR code, Face ID) | Any signed-in session less than a day old (the plugin's fresh-session check) |
| Add another, rename or remove one | Same page. The page asks for a passkey touch first, then retries once | Needs a passkey sign-in in the last 5 minutes on this session, else **428 `PASSKEY_STEP_UP_REQUIRED`** |
| Sign in | Login page → *Sign in with passkey*, one touch, no email typed | New session stamped with `passkeyAt` and `passkeyCredentialId`; the browser's previous session is revoked |

**Why the fresh touch.** Without it, a stolen session cookie or an unattended signed-in browser could enrol the
attacker's own phone and then sign in with it, or delete the owner's passkeys (review of #211, BLOCKING 1). The
check runs in better-auth's `hooks.before` for `/passkey/generate-register-options`, `/passkey/verify-registration`,
`/passkey/update-passkey` and `/passkey/delete-passkey`. It finds the session the same way the plugin does
(better-auth's `getSessionFromCtx`), then reads that session's row for `passkeyAt`; if the row can't be read back,
has expired or names another user, the change is refused (fails closed). Password and SSO sessions never carry
`passkeyAt`: only a verified passkey sign-in sets it, and `databaseHooks.session.create` writes explicit nulls on every
other new session (better-auth merges the hook's result over its input, so leaving the keys out would keep them). The
fields are `input: false`, so nothing a client sends can set them. The answer is 428, not 401/403, because CyberTiger counts 401/403 answers and blocks the address.

The session fields are stored with `returned: false`, so `get-session` never hands them to the browser.

## Hosts

WebAuthn runs only in a secure context (https, or http on `localhost`), and a passkey belongs to one relying-party ID
(the host name).

- Default: RP ID `localhost`. Passkeys work at `http://localhost:8080` (always-on install) and `http://localhost:5173`
  (dev). Not at `127.0.0.1`: the login page links to the same page at `localhost`.
- The tailnet share is plain HTTP, so browsers refuse WebAuthn there and the login page says so. To use passkeys over
  the tailnet, serve it over HTTPS and set `PASSKEY_RP_ID=<host>.<tailnet>.ts.net` and
  `PASSKEY_ORIGINS=https://<host>.<tailnet>.ts.net` in the backend `.env`. One RP ID per deployment.
- Origins come from `PASSKEY_ORIGINS`, else from `ALLOWED_ORIGINS`, keeping only those that can use the RP ID. The
  backend logs the result at start (`[backend] passkeys: RP ID …`), and `/api/sso-options` tells the login page
  (`passkey.rpId`, or `null` when off).

## Rate limits

- In front of better-auth (`backend/server.ts`), per client address (CyberTiger's address logic): 60 requests a minute
  across passkey routes and 10 a minute for the two verify routes. Over the limit the answer is 429 with
  `Retry-After`.
- The limiter decides on the cleaned-up path that better-auth routes on, not the raw path an Express mount matches
  (review of #211, item 6). A passkey path written with dot segments, percent-encoding, backslashes or empty segments
  (`/api/auth/sign-in/../passkey/verify-authentication`, `/api/auth/pass%6bey/...`) is refused with 400 before
  better-auth sees it. CyberTiger's request-signature check also refuses literal `../`.
- better-auth's own limiter also caps the two verify routes at 10 a minute, and its default (100 a minute) covers the
  rest.

## Deploying

The backend adds the `passkey` table and the session columns `passkeyAt` and `passkeyCredentialId` at start
(`ensureAuthSchema()`, additive only, the same as `npm run auth:migrate`). If that fails, the backend doesn't start, and
`gauss-services.sh deploy` rolls back.

## Privacy

Passkeys add, per account: the passkey's name, public key, credential ID, counter, AAGUID, device type, backed-up
flag, transports and date added, plus each session's passkey time and credential ID. No biometric data.
