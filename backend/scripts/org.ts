// Admin CLI for organisations, plans and usage (pilots are sales-led, so these
// stay out of the web UI for now).
//
//   npm run org -- list
//   npm run org -- create "<name>" <free|pilot|enterprise>
//   npm run org -- plan <org-id> <free|pilot|enterprise>
//   npm run org -- add-member <org-id> <email>      (they must have signed in once)
//   npm run org -- remove-member <org-id> <email>
//   npm run org -- usage <org-id> [YYYY-MM]          (for invoicing / pilot evidence)
//   npm run org -- usage-csv <org-id> <from YYYY-MM> [to YYYY-MM] > usage.csv
//                                                    (trust records per spacecraft-month, GAU-70)
//   npm run org -- end-date <org-id> <YYYY-MM-DD>    (last day; needed before any log is stored, data deleted 30 days after)
//   npm run org -- export-data <org-id> <new folder> (every stored log and result, for the customer)
//   npm run org -- delete-data <org-id> "<name>"     (deletes every stored log and result now; billing records stay)
//   npm run org -- keys-no-expiry                    (active keys made before expiry existed, to replace; never the key itself)
//   npm run org -- leads                             ("Request a pilot" submissions)
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { authDbPath } from "../auth-db.js";
import { isPlan, PLANS } from "../commerce/plans.js";
import { OrgStorage, orgDataRoot, RETENTION_DAYS } from "../commerce/org-storage.js";
import { CommerceStore } from "../commerce/store.js";
import { summarise, trustUsageCsv } from "../commerce/usage-export.js";

const commerceDb = path.resolve(process.env.COMMERCE_DB_PATH ?? "data/commerce/commerce.db");
const store = new CommerceStore(commerceDb);
const storage = new OrgStorage(orgDataRoot(commerceDb));
const [cmd, ...args] = process.argv.slice(2);

function userIdFor(email: string): string {
  // Same file the server uses: AUTH_DB_PATH when set (e.g. /var/lib/gauss on the VPS, GAU-282), else .auth.db at the repo root.
  const authDb = new Database(authDbPath(), { readonly: true, fileMustExist: true });
  let row: { id: string } | undefined;
  try {
    row = authDb.prepare("SELECT id FROM user WHERE lower(email) = lower(?)").get(email) as { id: string } | undefined;
  } finally {
    authDb.close();
  }
  if (!row) fail(`No user with email ${email}. They must sign in to Gauss once first.`);
  return row!.id;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Organisation members choose key names: keep control and text-direction characters off the admin's terminal. */
const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");

function org(id: string) {
  return store.getOrg(id) ?? fail(`No organisation with id ${id}. See: npm run org -- list`);
}

switch (cmd) {
  case "list":
    for (const o of store.listOrgs()) console.log(`${o.id}  ${o.plan.padEnd(10)}  ${o.endsOn ? `ends ${o.endsOn}` : "no end date    "}  ${o.name}`);
    break;
  case "create": {
    const [name, plan] = args;
    if (!name || !isPlan(plan)) fail('Usage: npm run org -- create "<name>" <free|pilot|enterprise>');
    const created = store.createOrg(name, plan);
    console.log(`Created ${created.name} (${created.plan}): ${created.id}`);
    break;
  }
  case "plan": {
    const [id, plan] = args;
    if (!isPlan(plan)) fail("Usage: npm run org -- plan <org-id> <free|pilot|enterprise>");
    org(id);
    store.setPlan(id, plan);
    const limits = PLANS[plan];
    console.log(`${id} is now ${plan}: API ${limits.api ? `on, ${limits.requestsPerMinute}/min per key, ${limits.requestsPerDay}/day, ${limits.pointsPerDay} points/day` : "off"}.`);
    break;
  }
  case "add-member":
  case "remove-member": {
    const [id, email] = args;
    if (!id || !email) fail(`Usage: npm run org -- ${cmd} <org-id> <email>`);
    const o = org(id);
    const userId = userIdFor(email);
    if (cmd === "add-member") store.addMember(o.id, userId);
    else store.removeMember(o.id, userId);
    console.log(`${email} ${cmd === "add-member" ? "added to" : "removed from"} ${o.name}.`);
    break;
  }
  case "usage": {
    const [id, month = new Date().toISOString().slice(0, 7)] = args;
    const o = org(id);
    if (!/^\d{4}-\d{2}$/.test(month)) fail("Month must be YYYY-MM");
    const rows = store.usage(o.id, `${month}-01`, `${month}-31`);
    const byEndpoint = new Map<string, number>();
    for (const r of rows) byEndpoint.set(r.endpoint, (byEndpoint.get(r.endpoint) ?? 0) + r.count);
    console.log(`${o.name} (${o.plan}) API usage for ${month}: ${rows.reduce((n, r) => n + r.count, 0)} requests`);
    for (const [endpoint, n] of [...byEndpoint].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(8)}  ${endpoint}`);
    const trust = summarise(store.trustUsage(o.id, month, month));
    console.log(`Trust records issued: ${trust.records} across ${trust.spacecraftMonths} spacecraft (npm run org -- usage-csv for the invoice lines)`);
    break;
  }
  case "usage-csv": {
    const [id, from, to = from] = args;
    const o = org(id);
    if (!from || !/^\d{4}-\d{2}$/.test(from) || !/^\d{4}-\d{2}$/.test(to) || to < from) fail("Usage: npm run org -- usage-csv <org-id> <from YYYY-MM> [to YYYY-MM]");
    const rows = store.trustUsage(o.id, from, to);
    process.stdout.write(trustUsageCsv(o.name, rows));
    const s = summarise(rows);
    console.error(`${o.name}: ${s.records} trust records, ${s.spacecraftMonths} spacecraft-months, ${from} to ${to}`);
    break;
  }
  case "keys-no-expiry": {
    const keys = store.keysWithoutExpiry();
    if (keys.length === 0) console.log("Every active key has an expiry.");
    for (const k of keys) {
      console.log(`${printable(k.orgName)} (${k.orgId})  "${printable(k.name)}"  ${k.prefix}…  created ${k.createdAt.slice(0, 10)}  ${k.lastUsedAt ? `last used ${k.lastUsedAt.slice(0, 16).replace("T", " ")} UTC` : "never used"}  key id ${k.id}`);
    }
    break;
  }
  case "end-date": {
    const [id, day] = args;
    const o = org(id);
    try {
      store.setEndDate(o.id, day ?? "");
    } catch {
      fail("Usage: npm run org -- end-date <org-id> <YYYY-MM-DD>");
    }
    console.log(`${o.name}: last day ${day}; stored data is deleted ${RETENTION_DAYS} days after it`);
    break;
  }
  case "export-data": {
    const [id, folder] = args;
    const o = org(id);
    if (!folder || fs.existsSync(folder)) fail("Usage: npm run org -- export-data <org-id> <new folder>   (the folder must not exist yet)");
    const { files, bytes } = storage.exportOrg(o, path.resolve(folder));
    store.recordDataEvent(o.id, "export", files, bytes, "admin command");
    console.log(`${o.name}: exported ${files} files (${bytes} bytes)`);
    break;
  }
  case "delete-data": {
    const [id, name] = args;
    const o = org(id);
    if (name !== o.name) fail(`This deletes every stored log and result of ${o.name} for good. To go ahead: npm run org -- delete-data ${o.id} "${o.name}"`);
    const { files, bytes } = storage.deleteOrg(o);
    store.recordDataEvent(o.id, "delete", files, bytes, "admin command");
    console.log(`${o.name}: deleted ${files} files (${bytes} bytes). Billing records are kept.`);
    break;
  }
  case "leads": {
    const leads = store.listPilotRequests();
    if (leads.length === 0) console.log("No pilot requests yet.");
    for (const l of leads) {
      console.log(`${l.createdAt.slice(0, 16).replace("T", " ")}  ${l.interest.padEnd(12)}  ${l.company} — ${l.name} <${l.email}>`);
      if (l.useCase) console.log(`    ${l.useCase.replace(/\s+/g, " ").slice(0, 300)}`);
    }
    break;
  }
  default:
    fail("Usage: npm run org -- <list|create|plan|add-member|remove-member|usage|usage-csv|end-date|export-data|delete-data|keys-no-expiry|leads> …");
}
