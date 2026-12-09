import assert from "node:assert/strict";
import test from "node:test";
import {
  STEP_UP_MAX_AGE_MS,
  isPasskeyAuthRequest,
  passkeyChangeAllowed,
  passkeyConfigFrom,
  passkeyWarnings,
  passkeyCredentialFrom,
  passkeyOriginAllowed,
  passkeyStepUpVerdict,
  stepUpFresh,
  toMillis,
} from "./passkey-policy.js";

const DEFAULT_CORS = ["http://localhost:8080", "http://localhost:5173", "http://127.0.0.1:5173", "http://127.0.0.1:8080"];

test("passkeys default to RP ID localhost and only its secure origins", () => {
  const config = passkeyConfigFrom({}, DEFAULT_CORS);
  assert.equal(config.rpID, "localhost");
  assert.deepEqual(config.origins, ["http://localhost:8080", "http://localhost:5173"]);
  // 127.0.0.1 is a secure context, but an IP address can't use RP ID "localhost".
  assert.deepEqual(config.rejected, ["http://127.0.0.1:5173", "http://127.0.0.1:8080"]);
});

test("passkey origins must be https (or http on localhost) and on the RP ID's host", () => {
  const rp = "gauss.example.ts.net";
  assert.equal(passkeyOriginAllowed("https://gauss.example.ts.net", rp), true);
  assert.equal(passkeyOriginAllowed("https://ops.gauss.example.ts.net", rp), true, "a subdomain may use its parent's RP ID");
  assert.equal(passkeyOriginAllowed("http://gauss.example.ts.net", rp), false, "plain HTTP on the tailnet is not a secure context");
  assert.equal(passkeyOriginAllowed("https://gauss.example.ts.net.evil.com", rp), false);
  assert.equal(passkeyOriginAllowed("https://evilgauss.example.ts.net", rp), false);
  assert.equal(passkeyOriginAllowed("https://gauss.example.ts.net/", rp), false, "an origin has no trailing slash");
  assert.equal(passkeyOriginAllowed("https://gauss.example.ts.net/login", rp), false);
  assert.equal(passkeyOriginAllowed("https://user:pw@gauss.example.ts.net", rp), false);
  assert.equal(passkeyOriginAllowed("not a url", rp), false);
  assert.equal(passkeyOriginAllowed("http://localhost:8080", "localhost"), true);
  assert.equal(passkeyOriginAllowed("http://localhost.evil.com", "localhost"), false);
});

test("PASSKEY_RP_ID and PASSKEY_ORIGINS move passkeys to an HTTPS host, dropping origins that can't work", () => {
  const config = passkeyConfigFrom(
    { PASSKEY_RP_ID: " Gauss.Example.ts.net ", PASSKEY_ORIGINS: "https://gauss.example.ts.net, http://gauss.example.ts.net,http://localhost:8080" },
    DEFAULT_CORS,
  );
  assert.equal(config.rpID, "gauss.example.ts.net");
  assert.deepEqual(config.origins, ["https://gauss.example.ts.net"]);
  assert.deepEqual(config.rejected, ["http://gauss.example.ts.net", "http://localhost:8080"]);
  assert.deepEqual(passkeyConfigFrom({ PASSKEY_RP_ID: "127.0.0.1" }, DEFAULT_CORS).origins, [], "an IP RP ID turns passkeys off");
});

test("the signed-in credential is read from the verified response id, bounded", () => {
  assert.equal(passkeyCredentialFrom({ response: { id: "cred-abc" } }), "cred-abc");
  assert.equal(passkeyCredentialFrom({ response: { id: "" } }), null);
  assert.equal(passkeyCredentialFrom({ response: { id: 42 } }), null);
  assert.equal(passkeyCredentialFrom({ response: { id: "x".repeat(1025) } }), null);
  assert.equal(passkeyCredentialFrom(null), null);
  assert.equal(passkeyCredentialFrom("response"), null);
});

test("step-up is fresh only for a passkey touch within 5 minutes", () => {
  const now = Date.parse("2026-11-02T08:00:00Z");
  assert.equal(stepUpFresh(now - 1000, now), true);
  assert.equal(stepUpFresh(now - STEP_UP_MAX_AGE_MS, now), true);
  assert.equal(stepUpFresh(now - STEP_UP_MAX_AGE_MS - 1, now), false);
  assert.equal(stepUpFresh(now + 10 * 60_000, now), false, "a touch from the future is not trusted");
  assert.equal(stepUpFresh(null, now), false);
  assert.equal(stepUpFresh(undefined, now), false);
  assert.equal(toMillis(new Date(now)), now);
  assert.equal(toMillis(new Date(now).toISOString()), now);
  assert.equal(toMillis(now), now);
  assert.equal(toMillis("not a date"), null);
  assert.equal(toMillis(new Date(Number.NaN)), null);
  assert.equal(toMillis(null), null);
});

test("passkey start-up warnings name every host where passkeys won't work, and say when none can (TM-03)", () => {
  const none = passkeyWarnings(passkeyConfigFrom({ PASSKEY_RP_ID: "gauss.example.ts.net" }, ["http://gauss.example.ts.net"]));
  assert.equal(none.length, 2);
  assert.match(none[0], /can't be used anywhere/);
  assert.match(none[1], /http:\/\/gauss\.example\.ts\.net/);
  const ok = passkeyWarnings(passkeyConfigFrom({}, ["http://localhost:8080"]));
  assert.deepEqual(ok, [], "localhost on its own: nothing to warn about");
  const some = passkeyWarnings(passkeyConfigFrom({}, ["http://localhost:8080", "http://127.0.0.1:8080"]));
  assert.equal(some.length, 1);
  assert.match(some[0], /127\.0\.0\.1:8080/);
});

test("the first passkey needs only a session; later passkey changes need a touch in the last 5 minutes", () => {
  const now = Date.parse("2026-12-03T08:00:00Z");
  assert.equal(passkeyChangeAllowed(0, null, now), true, "the account's first passkey");
  assert.equal(passkeyChangeAllowed(1, null, now), false, "a password or SSO session");
  assert.equal(passkeyChangeAllowed(1, new Date(now - 60_000), now), true);
  assert.equal(passkeyChangeAllowed(3, new Date(now - 60_000).toISOString(), now), true, "the row may hold an ISO string");
  assert.equal(passkeyChangeAllowed(1, new Date(now - STEP_UP_MAX_AGE_MS - 1), now), false, "a stale touch");
  assert.equal(passkeyChangeAllowed(1, "not a date", now), false);
});

test("the step-up guard fails closed when an accepted session's row can't be read back (review of #388, I-2)", async () => {
  const now = Date.parse("2026-12-03T08:00:00Z");
  const session = { id: "s1", userId: "u1" };
  const live = { userId: "u1", expiresAt: new Date(now + 3_600_000) };
  const count = (n: number) => async () => n;
  const rowOf = (row: unknown) => async () => row as never;

  assert.equal(await passkeyStepUpVerdict(null, rowOf(live), count(1), now), "no-session", "the plugin answers 401");
  assert.equal(await passkeyStepUpVerdict({ id: "", userId: "u1" }, rowOf(live), count(1), now), "no-session");
  // better-auth found a session but its row is gone, expired, unreadable or someone else's: refused, even with no passkey yet.
  assert.equal(await passkeyStepUpVerdict(session, rowOf(null), count(0), now), "refused");
  assert.equal(await passkeyStepUpVerdict(session, rowOf(undefined), count(0), now), "refused");
  assert.equal(await passkeyStepUpVerdict(session, rowOf({ ...live, expiresAt: new Date(now - 1) }), count(0), now), "refused");
  assert.equal(await passkeyStepUpVerdict(session, rowOf({ ...live, expiresAt: "not a date" }), count(0), now), "refused");
  assert.equal(await passkeyStepUpVerdict(session, rowOf({ ...live, userId: "u2" }), count(0), now), "refused");
  // The normal rules once the row is there.
  assert.equal(await passkeyStepUpVerdict(session, rowOf(live), count(0), now), "allowed", "the first passkey");
  assert.equal(await passkeyStepUpVerdict(session, rowOf(live), count(1), now), "refused", "no passkey touch");
  assert.equal(await passkeyStepUpVerdict(session, rowOf({ ...live, passkeyAt: new Date(now - 60_000) }), count(1), now), "allowed");
  assert.equal(
    await passkeyStepUpVerdict(session, rowOf({ ...live, passkeyAt: new Date(now - STEP_UP_MAX_AGE_MS - 1) }), count(1), now),
    "refused",
    "a stale touch",
  );
});

test("the passkey limiter judges /api/auth paths as better-auth routes them, and flags rewritten ones", () => {
  assert.deepEqual(isPasskeyAuthRequest("/api/auth/passkey/verify-authentication"), {
    passkey: true,
    canonical: true,
    path: "/api/auth/passkey/verify-authentication",
  });
  assert.deepEqual(isPasskeyAuthRequest("/api/auth/get-session?x=1"), { passkey: false, canonical: true, path: "/api/auth/get-session" });
  // Written to dodge a raw-path mount, yet served as a passkey route after clean-up: flagged.
  for (const raw of [
    "/api/auth/sign-in/../passkey/verify-authentication",
    "/api/auth/sign-in/%2e%2e/passkey/verify-authentication",
    "/api/auth/sign-in/..%2fpasskey/verify-authentication",
    "/api/auth/sign-in\\..\\passkey\\verify-authentication",
    "/api/auth/pass%6bey/verify-authentication",
    "/api/auth//passkey/verify-authentication",
    "/api/auth/PASSKEY/verify-authentication",
  ]) {
    const verdict = isPasskeyAuthRequest(raw);
    assert.equal(verdict.passkey, true, raw);
    if (raw !== "/api/auth/PASSKEY/verify-authentication") assert.equal(verdict.canonical, false, raw);
  }
  // A rewritten path that doesn't reach a passkey route is better-auth's business, not this limiter's.
  assert.equal(isPasskeyAuthRequest("/api/auth/sign-in/../get-session").passkey, false);
});
