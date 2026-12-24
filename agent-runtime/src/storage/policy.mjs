import { statfs, lstat, appendFile } from "node:fs/promises";
import { join } from "node:path";
export const MiB = 1024 * 1024,
  day = 86400000;
export const policy = {
  page: [256 * MiB, 7 * day],
  search: [32 * MiB, day],
  tool: [128 * MiB, 3 * day],
  evidence: [64 * MiB, 7 * day],
  task: 64 * MiB,
  drafts: 256 * MiB,
  log: 4 * MiB,
  logs: 64 * MiB,
  logAge: 14 * day,
};
export async function spaceForCache(root) {
  try {
    const fs = await statfs(root);
    return fs.bavail * fs.bsize >= 2048 * MiB;
  } catch {
    return false;
  }
}
// The visible stream contains source text. Keep only operational data on disk.
export async function recordActivity(dir, event) {
  const path = join(dir, "events.jsonl");
  try {
    const file = await lstat(path).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (file && !file.isFile()) return;
    const line =
      JSON.stringify({
        label: event.label,
        state: event.state,
        time: new Date().toISOString(),
      }) + "\n";
    if ((file?.size ?? 0) + Buffer.byteLength(line) <= policy.log)
      await appendFile(path, line);
  } catch {
    /* Diagnostic writes must never interrupt publication. */
  }
}
