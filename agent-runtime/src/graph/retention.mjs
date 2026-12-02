import { readdir, readFile, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
async function bytes(path) {
  let stat;
  try {
    stat = await lstat(path);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  for (const entry of await readdir(path))
    total += await bytes(join(path, entry));
  return total;
}
/** Published source/evidence bundles are durable. Only ended diagnostics/checkpoints are expendable. */
export async function pruneRuns({
  root,
  saver,
  maxRuns = 20,
  maxAgeDays = 30,
  maxBytes = 1024 ** 3,
  protectedRunIds = [],
}) {
  const folder = join(root, "runs");
  let names;
  try {
    names = await readdir(folder);
  } catch (error) {
    if (error.code === "ENOENT")
      return { bytes: await bytes(root), removed: [] };
    throw error;
  }
  const runs = [];
  for (const id of names) {
    if (!/^[\w-]+$/.test(id)) continue;
    const dir = join(folder, id);
    if ((await lstat(dir)).isSymbolicLink()) continue;
    try {
      const manifest = JSON.parse(
        await readFile(join(dir, "manifest.json"), "utf8"),
      );
      const stat = await lstat(join(dir, "manifest.json"));
      runs.push({
        id,
        dir,
        manifest,
        time: Date.parse(manifest.updatedAt ?? "") || stat.mtimeMs,
      });
    } catch {}
  }
  runs.sort((a, b) => b.time - a.time);
  const removed = [];
  let total = await bytes(root);
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    const protectedRun =
      protectedRunIds.includes(run.id) ||
      ["running", "clarify", "needs_sources"].includes(run.manifest.status) ||
      run.manifest.receipt?.state === "prepared";
    if (protectedRun) continue;
    const stale =
      i >= maxRuns ||
      Date.now() - run.time > maxAgeDays * 86400000 ||
      total > maxBytes;
    if (!stale) continue;
    if (saver) {
      saver.db
        .prepare("DELETE FROM writes WHERE thread LIKE ?")
        .run(run.id + "-%");
      saver.db
        .prepare("DELETE FROM checkpoints WHERE thread LIKE ?")
        .run(run.id + "-%");
      saver.db
        .prepare("DELETE FROM tool_cache WHERE id LIKE ?")
        .run(run.id + ":%");
    }
    if (run.manifest.receipt?.state === "complete") {
      for (const expendable of [
        "events.jsonl",
        "drafts",
        "memory-pending.json",
      ])
        await rm(join(run.dir, expendable), { recursive: true, force: true });
    } else {
      await rm(run.dir, { recursive: true, force: true });
      removed.push(run.id);
      if (saver)
        for (const row of saver.db
          .prepare("SELECT id,value FROM sessions")
          .all()) {
          const session = JSON.parse(row.value);
          if (session.runId === run.id)
            saver.db.prepare("DELETE FROM sessions WHERE id=?").run(row.id);
        }
    }
    total = await bytes(root);
  }
  if (saver) {
    saver.db.exec(
      "PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(1024)",
    );
    total = await bytes(root);
  }
  if (total > maxBytes)
    throw Error(
      "探知本地证据与活跃任务已达到存储上限，请整理已发布材料或结束暂停任务后继续；已保留证据。",
    );
  return { bytes: total, removed, maxBytes, maxRuns, maxAgeDays };
}
