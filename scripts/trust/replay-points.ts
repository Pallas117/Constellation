/**
 * Replays one stored space-weather window and writes every minute's reading to a file:
 *   node --import tsx scripts/trust/replay-points.ts <event id> <out.json>
 * Run by backend/trust/archive-history.ts. A separate process because a replay swaps the global
 * `fetch` (backend/replay/replay.ts), which must never happen inside the live server.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadArchive, replayArchive } from "../../backend/replay/replay.js";
import { archivePathFor } from "../../backend/trust/archive-window.js";
import type { CanonicalSpaceWeatherPoint } from "../../backend/types.js";

const [id, out] = process.argv.slice(2);
if (!id || !out) {
  console.error("usage: replay-points.ts <event id> <out.json>");
  process.exit(2);
}
const points: CanonicalSpaceWeatherPoint[] = [];
await replayArchive(loadArchive(archivePathFor(join(dirname(fileURLToPath(import.meta.url)), "../.."), id, undefined)), { points });
writeFileSync(out, JSON.stringify(points), { mode: 0o600 });
