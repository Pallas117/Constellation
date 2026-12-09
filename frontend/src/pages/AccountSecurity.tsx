import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Fingerprint, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { apiBase } from "@/lib/api/base-url";
import { addPasskey, authClient, deletePasskey, useSession } from "@/lib/auth-client";
import { passkeySupport, type PasskeySupport } from "@/lib/passkey-support";
import { hasRole, roleOf } from "@/lib/roles";

/** The fields of the plugin's passkey list this page shows (public data only). */
interface PasskeyRow {
  id: string;
  name?: string | null;
  createdAt?: string | Date | null;
  backedUp?: boolean;
}

function fmt(value: PasskeyRow["createdAt"]): string {
  const ms = Date.parse(String(value ?? ""));
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : "—";
}

function usePasskeySupport(): PasskeySupport | null {
  const [support, setSupport] = useState<PasskeySupport | null>(null);
  useEffect(() => {
    fetch(`${apiBase()}/api/sso-options`)
      .then((res) => (res.ok ? res.json() : null))
      .then((options) =>
        setSupport(
          passkeySupport({
            rpId: typeof options?.passkey?.rpId === "string" ? options.passkey.rpId : null,
            location: window.location,
            secure: window.isSecureContext,
            webauthn: typeof window.PublicKeyCredential === "function",
          }),
        ),
      )
      .catch(() => undefined);
  }, []);
  return support;
}

/** Passkeys on this account: add one for this device or a phone, remove old ones (GAU-235). */
function PasskeysCard({ selfId, support }: { selfId: string; support: PasskeySupport | null }) {
  const [passkeys, setPasskeys] = useState<PasskeyRow[] | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<"device" | "phone" | "remove" | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // Loaded once and after each change; never polled.
  const load = useCallback(() => {
    authClient.passkey
      .listUserPasskeys()
      .then(({ data }) => setPasskeys(((data ?? []) as PasskeyRow[]).filter((p) => typeof p?.id === "string")))
      .catch(() => setMessage("Could not load your passkeys."));
  }, []);
  useEffect(load, [load]);

  const add = async (where: "device" | "phone") => {
    setBusy(where);
    setMessage(null);
    const error = await addPasskey(selfId, where, name);
    setBusy(null);
    if (error) {
      setMessage(error);
      return;
    }
    setName("");
    setMessage(
      where === "phone"
        ? "Phone passkey added. To sign in, choose Sign in with passkey, then scan the code with that phone."
        : "Passkey added. Next time, sign in with one touch.",
    );
    load();
  };

  const remove = async (id: string) => {
    setConfirming(null);
    setBusy("remove");
    const error = await deletePasskey(selfId, id);
    setBusy(null);
    setMessage(error ?? "Passkey removed.");
    load();
  };

  const hasPasskey = (passkeys?.length ?? 0) > 0;

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>Passkeys</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-muted-foreground">
          A passkey signs you in with one touch: Touch ID on a Mac, Face ID or a fingerprint on a phone, or the device's PIN when
          those aren't set up. Your fingerprint or face never leaves the device; Gauss stores the passkey's public key only.
        </p>
        {hasPasskey && (
          <p className="text-muted-foreground">
            Adding or removing a passkey asks for one of your passkeys first (a touch in the last 5 minutes counts), so a session left
            open can't swap them.
          </p>
        )}
        {passkeys && passkeys.length > 0 && (
          <ul className="divide-y divide-border/60">
            {passkeys.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <p className="truncate font-medium">{p.name || "Passkey"}</p>
                  <p className="text-xs text-muted-foreground">
                    Added {fmt(p.createdAt)}
                    {p.backedUp ? " · synced across your devices" : " · this device only"}
                  </p>
                </div>
                {confirming === p.id ? (
                  <div className="flex gap-1">
                    <Button size="sm" variant="destructive" disabled={busy !== null} onClick={() => void remove(p.id)}>
                      Remove
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
                      Keep
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirming(p.id)}>
                    Remove…
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {passkeys && passkeys.length === 0 && <p>No passkeys yet.</p>}
        {support?.ok ? (
          <div className="flex flex-col gap-2 border-t border-border/60 pt-4 sm:flex-row">
            <Input placeholder="name, e.g. work MacBook" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            <Button onClick={() => void add("device")} disabled={busy !== null}>
              <Fingerprint className="h-4 w-4" aria-hidden="true" />
              {busy === "device" ? "Waiting for your touch…" : "Add this device"}
            </Button>
            <Button variant="outline" onClick={() => void add("phone")} disabled={busy !== null}>
              <Smartphone className="h-4 w-4" aria-hidden="true" />
              {busy === "phone" ? "Scan the code with your phone…" : "Add a phone"}
            </Button>
          </div>
        ) : (
          support && (
            <p className="border-t border-border/60 pt-4 text-muted-foreground">
              {support.hint}{" "}
              {support.href && (
                <a href={support.href} className="underline underline-offset-2 hover:text-foreground">
                  Open this page there
                </a>
              )}
            </p>
          )
        )}
        {message && <p role="status">{message}</p>}
      </CardContent>
    </Card>
  );
}

/** Passkeys for the signed-in account (GAU-235). */
const AccountSecurity = () => {
  useDocumentTitle("Passkeys and sign-in");
  const { data: session } = useSession();
  const support = usePasskeySupport();
  const role = roleOf(session?.user);
  const selfId = session?.user?.id ?? "";

  return (
    <main className="min-h-screen w-full bg-background text-foreground">
      <section className="px-4 py-6 sm:px-8">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="brand-label">00_ACCOUNT_SECURITY</p>
            <h1 className="mt-2 text-3xl font-semibold tracking-tight">Passkeys and sign-in</h1>
            <p className="mt-3 max-w-2xl text-sm text-muted-foreground">Sign in with one touch instead of typing a password.</p>
          </div>
          <Button asChild variant="outline">
            <Link to={hasRole(role, "operator") ? "/operator" : "/"}>Back to the console</Link>
          </Button>
        </div>
      </section>
      <section className="grid gap-6 px-4 pb-10 sm:px-8 xl:grid-cols-2">{selfId && <PasskeysCard selfId={selfId} support={support} />}</section>
    </main>
  );
};

export default AccountSecurity;
