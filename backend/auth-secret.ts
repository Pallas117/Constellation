/**
 * VC-004 (GAU-280): in production the backend must not start without its own signing secret.
 * better-auth falls back to a built-in default secret outside production, and a short secret is
 * guessable, so `NODE_ENV=production` requires BETTER_AUTH_SECRET of at least 32 characters.
 * Never echoes the value, only what is wrong with it.
 */
export const MIN_AUTH_SECRET_LENGTH = 32;

/** What is wrong with the secret for this environment, or null when it may start. */
export function authSecretProblem(env: Record<string, string | undefined>): string | null {
  if (env.NODE_ENV !== "production") return null;
  const secret = env.BETTER_AUTH_SECRET?.trim() ?? "";
  if (!secret) return "BETTER_AUTH_SECRET is not set";
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    return `BETTER_AUTH_SECRET is shorter than ${MIN_AUTH_SECRET_LENGTH} characters`;
  }
  return null;
}

/** Throws a clear start-up error (so the process exits non-zero) when the secret is unfit. */
export function assertAuthSecret(env: Record<string, string | undefined> = process.env): void {
  const problem = authSecretProblem(env);
  if (problem) {
    throw new Error(
      `[backend] refusing to start: ${problem} (NODE_ENV=production). ` +
        "Generate one with `openssl rand -hex 32` into the service's environment file (VC-004).",
    );
  }
}
