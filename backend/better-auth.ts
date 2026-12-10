import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import Database from "better-sqlite3";
import { authDbPath } from "./auth-db.js";
import { assertAuthSecret } from "./auth-secret.js";
import { AccountBackoff, backoffHooks } from "./auth-backoff.js";
import { parseAllowedOrigins } from "./lib/allowed-origins.js";
import {
    PASSKEY_MANAGE_PATHS,
    PASSKEY_SIGN_IN_OPTIONS_PATH,
    PASSKEY_SIGN_IN_PATH,
    PASSKEY_STEP_UP_CODE,
    PASSKEY_STEP_UP_MESSAGE,
    USER_VERIFICATION_REQUIRED,
    passkeyConfigFrom,
    passkeyCredentialFrom,
    passkeyStepUpVerdict,
    type StepUpSessionRow,
} from "./passkey-policy.js";
import {
    emailSignUpAllowed,
    isEmailSignUp,
    isSsoCallback,
    signUpEmailsFromEnv,
    ssoEmailAllowed as policyAllows,
    ssoPolicyFromEnv,
    ssoSignUpAllowed,
} from "./sso-policy.js";

// VC-004: in production, refuse to start without a real signing secret (before anything opens).
assertAuthSecret();

// Initialize a local SQLite db for better-auth (.auth.db; tests use a throwaway file)
const sqlite = new Database(authDbPath());

// Same origin list CORS uses; without it better-auth rejects every sign-in
// from the frontend with "Invalid origin".
const trustedOrigins = parseAllowedOrigins();

// Single sign-on. Each provider is enabled only when both of its credentials
// are set (server .env); the login page hides its button otherwise. Callback
// URLs to register with the provider:
//   Google: <BETTER_AUTH_URL>/api/auth/callback/google
//   GitHub: <BETTER_AUTH_URL>/api/auth/callback/github
// Who may create an account through SSO: backend/sso-policy.ts.
const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
const githubClientId = process.env.GITHUB_CLIENT_ID?.trim();
const githubClientSecret = process.env.GITHUB_CLIENT_SECRET?.trim();
export const ssoGoogleEnabled = Boolean(googleClientId && googleClientSecret);
export const ssoGithubEnabled = Boolean(githubClientId && githubClientSecret);
const ssoPolicy = ssoPolicyFromEnv();
export const ssoAllowedDomain = ssoPolicy.domain;
// Email/password sign-up is invite-only: SIGNUP_ALLOWED_EMAILS (backend/sso-policy.ts).
const invitedEmails = signUpEmailsFromEnv();

// Passkeys (GAU-235, backend/passkey-policy.ts): one RP ID per deployment,
// default localhost, so they work at http://localhost:8080 on the Mac. The
// tailnet share is plain HTTP, where browsers refuse WebAuthn.
export const passkeyConfig = passkeyConfigFrom(process.env, trustedOrigins);

/** Per-account pause after repeated failed password sign-ins (in memory; see backend/auth-backoff.ts). */
export const accountBackoff = new AccountBackoff();
const backoff = backoffHooks(accountBackoff);

/** SSO may only create accounts for the allowed domain or listed emails (enforced here, not just hinted). */
export function ssoEmailAllowed(email: string | null | undefined): boolean {
    return policyAllows(email, ssoPolicy);
}

// The client address better-auth rate-limits by. server.ts sets this header on
// every /api/auth request from CyberTiger's extractClientIp (which only trusts
// X-Forwarded-For from a loopback proxy) and overwrites any value a client sent.
export const CLIENT_IP_HEADER = "x-gauss-client-ip";

/** Session lifetime (seconds): ends after 12 h without use; renewed at most every 15 min while in use. */
export const SESSION_POLICY = Object.freeze({ expiresIn: 12 * 60 * 60, updateAge: 15 * 60 });
/** Cookie attributes pinned for every better-auth cookie (Secure follows an https BETTER_AUTH_URL, in better-auth). */
export const COOKIE_ATTRIBUTES = Object.freeze({ httpOnly: true, sameSite: "lax" as const, path: "/" });

export const auth = betterAuth({
    database: sqlite,
    trustedOrigins,
    // better-auth only rate-limits by default when NODE_ENV=production, and the
    // LaunchAgents don't set it; the auth routes are also mounted before
    // CyberTiger. So always on, with tight limits on credential endpoints.
    rateLimit: {
        enabled: true,
        storage: "memory",
        window: 60,
        max: 100,
        customRules: {
            "/sign-in/email": { window: 60, max: 5 },
            "/sign-up/email": { window: 60, max: 5 },
            "/request-password-reset": { window: 300, max: 3 },
            "/reset-password": { window: 300, max: 5 },
            // Passkey ceremonies. better-auth matches these on the cleaned-up path it routes on, so they
            // hold even for a path written to dodge the Express limiter in server.ts (which refuses those too).
            "/passkey/verify-authentication": { window: 60, max: 10 },
            "/passkey/verify-registration": { window: 60, max: 10 },
        },
    },
    // Cookie attributes are pinned here; the session lifetime is combined with passkey metadata below.
    advanced: {
        ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
        // Secure is left to better-auth: it sets Secure (and the __Secure- prefix) when the configured base URL
        // (BETTER_AUTH_URL) is https, or NODE_ENV=production. Plain http on the tailnet (WireGuard encrypts that
        // link) gets no Secure, since browsers drop Secure cookies on http. A host served over https must set an
        // https BETTER_AUTH_URL. SameSite=Lax, not Strict: Strict would drop the state cookie on the return from Google or GitHub and
        // break SSO; better-auth also checks the Origin of every POST.
        defaultCookieAttributes: COOKIE_ATTRIBUTES,
    },
    emailAndPassword: {  
        enabled: true
    },
    // One hooks object: a second `hooks` key would silently drop the first guard.
    hooks: {
        before: createAuthMiddleware(async (ctx) => {
            // Invite-only sign-up (sign-up path only): refuse an address that is not
            // on the list before the endpoint runs, so nothing is created. The same
            // answer for every refused address; the address is neither echoed nor logged.
            if (isEmailSignUp(ctx.path)) {
                if (!emailSignUpAllowed(ctx.body?.email, invitedEmails)) {
                    throw new APIError("FORBIDDEN", { message: "Sign-up is by invitation only." });
                }
                return;
            }
            // Adding, renaming or removing a passkey once the account has one needs a passkey touch in the
            // last 5 minutes on this session (review of #211, BLOCKING 1). Enforced here, server-side, not
            // just in the account page.
            if (PASSKEY_MANAGE_PATHS.has(ctx.path)) {
                await requireFreshPasskeyForChange(ctx);
                return;
            }
            // Failed password sign-ins are also counted per account, so guesses spread over many
            // addresses still slow down (threat model TM-01; backend/auth-backoff.ts). It acts on
            // the password sign-in path only; SSO sign-in and callers on this machine are not paused.
            await backoff.before(ctx);
        }),
        after: createAuthMiddleware(async (ctx) => {
            if (ctx.path === PASSKEY_SIGN_IN_OPTIONS_PATH) {
                // The plugin asks the browser for "preferred"; ask for the
                // biometric or PIN outright (the server enforces it either way).
                const options = ctx.context.returned;
                if (options && typeof options === "object" && "challenge" in options) {
                    return ctx.json({ ...options, userVerification: "required" });
                }
                return;
            }
            if (ctx.path === PASSKEY_SIGN_IN_PATH) {
                // A passkey sign-in (or step-up) replaces this browser's
                // previous session; revoke it rather than leave it valid.
                const fresh = ctx.context.newSession;
                const previous = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
                if (fresh && previous && previous !== fresh.session.token) {
                    await ctx.context.internalAdapter.deleteSession(previous);
                }
                return;
            }
            // Password sign-in outcomes for the per-account pause (acts on /sign-in/email only). Awaited, not
            // returned: a middleware's return value would replace the endpoint's answer.
            await backoff.after(ctx);
        }),
    },
    socialProviders: {
        ...(ssoGoogleEnabled
            ? {
                  google: {
                      clientId: googleClientId!,
                      clientSecret: googleClientSecret!,
                      prompt: "select_account" as const,
                  },
              }
            : {}),
        ...(ssoGithubEnabled
            ? {
                  github: {
                      clientId: githubClientId!,
                      clientSecret: githubClientSecret!,
                  },
              }
            : {}),
    },
    // Keep passkey metadata alongside the shared lifetime policy.
    session: {
        ...SESSION_POLICY,
        additionalFields: {
            // Set only by a verified passkey sign-in (databaseHooks below). Never returned to the browser
            // (get-session); the passkey-change guard reads the session row itself.
            passkeyAt: { type: "date", required: false, input: false, returned: false },
            passkeyCredentialId: { type: "string", required: false, input: false, returned: false },
        },
    },
    plugins: [
        passkey({
            rpID: passkeyConfig.rpID,
            rpName: "Gauss Aurora",
            // Pinned: without it the plugin trusts whatever Origin the request carries.
            origin: passkeyConfig.origins,
            // Discoverable (one touch, no email typed) and always verifying the person.
            authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
            // The plugin verifies with requireUserVerification: false; refuse a
            // touch that did not verify the person before anything is stored or a
            // session is created.
            registration: {
                afterVerification: ({ verification }) => {
                    if (!verification.registrationInfo?.userVerified) {
                        throw new APIError("BAD_REQUEST", { message: USER_VERIFICATION_REQUIRED });
                    }
                },
            },
            authentication: {
                afterVerification: ({ verification }) => {
                    if (!verification.authenticationInfo.userVerified) {
                        throw new APIError("UNAUTHORIZED", { message: USER_VERIFICATION_REQUIRED });
                    }
                },
            },
        }),
    ],
    databaseHooks: {
        session: {
            create: {
                before: async (session, ctx) => {
                    // Only a verified passkey sign-in marks a session. better-auth merges this result OVER the
                    // original data, so leaving a key out keeps whatever was there: every other session gets explicit
                    // nulls (review of #388, I-1), e.g. one copied from an existing session by a later plugin.
                    const credentialId = ctx?.path === PASSKEY_SIGN_IN_PATH ? passkeyCredentialFrom(ctx.body) : null;
                    return {
                        data: credentialId
                            ? { ...session, passkeyAt: new Date(), passkeyCredentialId: credentialId }
                            : { ...session, passkeyAt: null, passkeyCredentialId: null },
                    };
                },
            },
        },
        user: {
            create: {
                before: async (user, ctx) => {
                    // New accounts from Google or GitHub need a provider-verified email
                    // on the allowed domain (or SSO_ALLOWED_EMAILS). Email/password
                    // sign-up is invite-only (checked again here, where the row is
                    // written) and starts as "user".
                    if (isSsoCallback(ctx?.path) && !ssoSignUpAllowed(user, ssoPolicy)) {
                        return false;
                    }
                    if (isEmailSignUp(ctx?.path) && !emailSignUpAllowed(user.email, invitedEmails)) {
                        return false;
                    }
                    return { data: user };
                },
            },
        },
    },
    user: {
        additionalFields: {
            // input: false stops users choosing their own role at sign-up.
            // Change it with `npm run auth:set-role -- <email> <role>`.
            role: { type: "string", required: false, defaultValue: "user", input: false },
        },
    },
});

/** The better-auth middleware context, as the passkey-change guard uses it. */
type AuthHookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * Refuses a passkey add, rename or delete (428 PASSKEY_STEP_UP_REQUIRED) when the account already has a passkey and
 * the calling session was not opened by a passkey touch in the last 5 minutes. The session comes from better-auth's
 * own getSessionFromCtx, the lookup the plugin's sessionMiddleware uses, so "no session" here is the plugin's 401.
 * A session it accepts whose row can't be read back is refused (fail closed; review of #388, I-2).
 */
async function requireFreshPasskeyForChange(ctx: AuthHookContext): Promise<void> {
    const current = await getSessionFromCtx(ctx);
    const verdict = await passkeyStepUpVerdict(
        current?.session,
        (id) => ctx.context.adapter.findOne<StepUpSessionRow>({ model: "session", where: [{ field: "id", value: id }] }),
        (userId) => ctx.context.adapter.count({ model: "passkey", where: [{ field: "userId", value: userId }] }),
    );
    if (verdict === "refused") {
        // 428, not 401/403: CyberTiger counts those against the address, and a stale touch is not an attack.
        throw new APIError("PRECONDITION_REQUIRED", { message: PASSKEY_STEP_UP_MESSAGE, code: PASSKEY_STEP_UP_CODE });
    }
}

/**
 * Adds missing better-auth tables and columns (the passkey table, the session
 * passkey fields). Additive only, safe to re-run; the backend calls it before
 * it listens so a deploy never serves code ahead of its auth schema.
 */
export async function ensureAuthSchema(): Promise<string[]> {
    const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
    const changes = [
        ...toBeCreated.map((table) => `created ${table.table}`),
        ...toBeAdded.map((table) => `added columns to ${table.table}`),
    ];
    if (changes.length > 0) await runMigrations();
    return changes;
}
