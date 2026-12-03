import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";
import { apiOrigin } from "@/lib/api/base-url";
import { passkeyErrorMessage, type PasskeyAction } from "@/lib/passkey-support";

export const authClient = createAuthClient({
  baseURL: apiOrigin(),
  // Passkeys (GAU-235): sign-in and registration with Touch ID, Face ID or a fingerprint.
  plugins: [passkeyClient()],
});

export const { signIn, useSession } = authClient;

/** The server's answer when a passkey change needs a fresh passkey touch first (backend/passkey-policy.ts). */
const PASSKEY_STEP_UP_CODE = "PASSKEY_STEP_UP_REQUIRED";

type AuthError = { code?: string; message?: string; status?: number } | null | undefined;

const needsStepUp = (error: AuthError) => error?.code === PASSKEY_STEP_UP_CODE || error?.status === 428;

/**
 * One passkey touch: the browser asks for Touch ID, Face ID or a fingerprint
 * and the server opens a fresh session (sign-in, or a re-confirmation when
 * already signed in). Resolves to the signed-in user, or an error message to show.
 */
export async function passkeyTouch(
  action: Exclude<PasskeyAction, "add"> = "sign-in",
): Promise<{ userId: string; user: unknown } | { error: string }> {
  const result = await authClient.signIn.passkey();
  if (result.error || !result.data) return { error: passkeyErrorMessage(result.error as AuthError, action) };
  const { user } = result.data as { user?: { id?: string } };
  return user?.id ? { userId: user.id, user } : { error: passkeyErrorMessage(null, action) };
}

/**
 * Runs a passkey change. Once the account has a passkey the server wants a touch from the last 5 minutes; when it
 * says so, ask for one (it must be this account's) and try once more. Resolves to the final error, or null.
 */
async function withPasskeyStepUp(selfId: string, change: () => Promise<{ error: AuthError }>): Promise<{ error: AuthError; message?: string }> {
  const first = await change();
  if (!needsStepUp(first.error)) return first;
  const touch = await passkeyTouch("confirm");
  if ("error" in touch) return { error: null, message: touch.error };
  if (touch.userId !== selfId) return { error: null, message: "That passkey belongs to another account. Nothing was changed." };
  return change();
}

/**
 * Adds a passkey. "device" asks for this computer's own authenticator (Touch ID); without that,
 * Chrome may offer only a phone. "phone" asks for another device: the browser shows a QR code,
 * the phone must be near (Bluetooth), and its Face ID or fingerprint makes the passkey.
 * Resolves to null on success, else a message to show.
 */
export async function addPasskey(selfId: string, where: "device" | "phone", name?: string): Promise<string | null> {
  const { error, message } = await withPasskeyStepUp(selfId, () =>
    authClient.passkey.addPasskey({
      name: name?.trim() || (where === "phone" ? "Phone" : undefined),
      authenticatorAttachment: where === "phone" ? "cross-platform" : "platform",
    }) as Promise<{ error: AuthError }>,
  );
  if (message) return message;
  if (!error) return null;
  if (needsStepUp(error)) return "Confirm with one of your passkeys first, then try again.";
  return /fresh|session/i.test(error.message ?? "")
    ? "Sign out and in again, then add the passkey: adding one needs a recent sign-in."
    : passkeyErrorMessage(error, "add");
}

/** Removes one of the account's passkeys (with a fresh passkey touch). Resolves to null on success, else a message. */
export async function deletePasskey(selfId: string, id: string): Promise<string | null> {
  const { error, message } = await withPasskeyStepUp(selfId, () => authClient.passkey.deletePasskey({ id }) as Promise<{ error: AuthError }>);
  if (message) return message;
  if (!error) return null;
  return needsStepUp(error) ? "Confirm with one of your passkeys first, then try again." : error.message || "Could not remove the passkey.";
}
