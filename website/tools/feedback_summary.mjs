#!/usr/bin/env node
// Weekly site-feedback summary, as plain text, from a saved list of feedback records (a JSON array of the fb:<id>
// values). Signed-in admins get the same text at /app/admin/feedback/summary.txt; this is for a saved copy.
//   node website/tools/feedback_summary.mjs feedback.json [days]
// Reads only the file it is given; prints no emails.
import { readFile } from "node:fs/promises";
import { feedbackSummary } from "../worker/feedback.js";

const [file, days = "7"] = process.argv.slice(2);
if (!file || !/^\d{1,3}$/.test(days)) {
  console.error("usage: node website/tools/feedback_summary.mjs <records.json> [days]");
  process.exit(2);
}
const items = JSON.parse(await readFile(file, "utf8"));
if (!Array.isArray(items)) {
  console.error("expected a JSON array of feedback records");
  process.exit(2);
}
process.stdout.write(feedbackSummary(items, Date.now(), Number(days)));
