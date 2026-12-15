// Usage: npm run auth:reset-passkeys -- <email>
// Break glass (GAU-305, docs/AUTH_RECOVERY.md): deletes every passkey of one account, and ends that account's
// sessions, in the local better-auth DB. Use it when the account's passkeys can no longer be used, for example
// after the hub cutover (passkeys made for RP ID "localhost" do not work on the tailnet host name), which otherwise
// leaves the passkey step-up (passkeyChangeAllowed) refusing every add or delete with 428.
// Ending the sessions matters: with no passkey left, any signed-in session may enrol the first one, so only a
// fresh password or SSO sign-in by the owner should get that chance, not a session that was already open.
// Prints counts only: never credential IDs, public keys, tokens or other rows.
import fs from "node:fs";
import Database from "better-sqlite3";
import { authDbPath } from "../auth-db.js";

const args = process.argv.slice(2);
if (args.length !== 1 || !args[0].trim() || args[0].startsWith("-")) {
  console.error("Usage: npm run auth:reset-passkeys -- <email>");
  process.exit(2);
}
const email = args[0].trim();

const dbPath = authDbPath();
if (!fs.existsSync(dbPath)) {
  // A wrong AUTH_DB_PATH must not silently create an empty database (on the hub: AUTH_DB_PATH from hub.env).
  console.error(`No sign-in database at ${dbPath}. Set AUTH_DB_PATH to the backend's database. Nothing changed.`);
  process.exit(1);
}
const db = new Database(dbPath, { fileMustExist: true });
try {
  db.pragma("secure_delete = ON"); // deleted rows are overwritten, not left in free pages
  const user = db.prepare("SELECT id FROM user WHERE lower(email) = lower(?)").all(email) as Array<{ id: string }>;
  if (user.length !== 1) {
    console.error(`No user with email ${email}. Nothing changed.`);
    process.exit(1);
  }
  const userId = user[0].id;
  const hasPasskeys = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'passkey'").get() as {
    n: number;
  };
  const { passkeys, sessions } = db.transaction(() => ({
    passkeys: hasPasskeys.n === 1 ? db.prepare("DELETE FROM passkey WHERE userId = ?").run(userId).changes : 0,
    sessions: db.prepare("DELETE FROM session WHERE userId = ?").run(userId).changes,
  }))();
  console.log(
    `Removed ${passkeys} passkey(s) and ended ${sessions} session(s) for ${email}. ` +
      "They sign in with their password (or SSO) and register a new passkey on this host, then a second one on another device.",
  );
} finally {
  db.close();
}
