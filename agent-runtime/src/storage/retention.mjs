import { policy, day } from "./policy.mjs";
import { readdir, readFile, lstat, rm, mkdir } from "node:fs/promises";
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
  maxRuns = 30,
  maxAgeDays = 30,
  maxBytes = 1024 ** 3,
  protectedRunIds = [],
}) {
  const protectedId = (id) =>
    protectedRunIds.includes(id) ||
    saver?.db
      .prepare("SELECT 1 FROM active_runs WHERE id=? AND expires>?")
      .get(id, Date.now());
  const folder = join(root, "runs");
  let names;
  try {
    if (!(await lstat(folder)).isDirectory()) throw Error("无效任务目录");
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
    try {
      if (
        !(await lstat(dir)).isDirectory() ||
        !(await lstat(join(dir, "manifest.json"))).isFile()
      )
        continue;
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
  // Published documents, evidence, and SQLite free pages are not cache.
  let logs = 0;
  for (const run of runs) {
    const file = join(run.dir, "events.jsonl");
    const size = await bytes(file);
    if (!size) continue;
    if (
      !protectedId(run.id) &&
      run.manifest.status !== "running" &&
      (logs + size > policy.logs || Date.now() - run.time > policy.logAge)
    )
      await rm(file, { force: true });
    else logs += size;
  }
  const disposable = async (run) =>
    run.manifest.receipt?.state === "complete"
      ? (await bytes(join(run.dir, "drafts"))) +
        (await bytes(join(run.dir, "events.jsonl")))
      : await bytes(run.dir);
  let total = 0;
  for (const run of runs) total += await disposable(run);
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    const protectedRun =
      protectedId(run.id) ||
      ["running", "clarify", "needs_sources"].includes(run.manifest.status) ||
      run.manifest.receipt?.state === "prepared";
    if (protectedRun) continue;
    const age = Date.now() - run.time;
    const interrupted =
      run.manifest.status === "interrupted" ||
      run.manifest.status === "stopped";
    const lifetime = run.manifest.status === "stopped" ? day : 7 * day;
    if (interrupted && age < Math.min(lifetime, maxAgeDays * day)) continue;
    const stale =
      interrupted ||
      i >= maxRuns ||
      Date.now() - run.time > maxAgeDays * 86400000 ||
      total > maxBytes;
    if (!stale) continue;
    const before = await disposable(run);
    if (saver) {
      saver.db
        .prepare("DELETE FROM tool_cache WHERE instr(id,?)=1")
        .run(run.id + ":");
    }
    if (run.manifest.receipt?.state === "complete") {
      for (const expendable of ["events.jsonl", "drafts"])
        await rm(join(run.dir, expendable), { recursive: true, force: true });
    } else if (interrupted) {
      if (
        (await bytes(join(run.dir, "material.json"))) ||
        (await bytes(join(run.dir, "memory-pending.json"))) ||
        protectedId(run.id)
      )
        continue;
      await rm(run.dir, { recursive: true, force: true });
      removed.push(run.id);
      // Avoid materializing all stored articles and checkpoints in the Node heap.
      if (saver)
        saver.db
          .prepare(
            "DELETE FROM sessions WHERE json_extract(value, '$.runId') = ?",
          )
          .run(run.id);
    }
    total -= before - (await disposable(run));
  }
  if (saver) {
    saver.db.exec(
      "PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(1024)",
    );
  }
  if (total > maxBytes)
    throw Error(
      "探知临时数据已达到上限，请结束暂停任务后继续。已保留正式材料和证据。",
    );
  return { bytes: total, removed, maxBytes, maxRuns, maxAgeDays };
}

export async function maintainStorage(libraryRoot) {
  const dir = join(libraryRoot, ".tiker"),
    root = join(dir, "explore");
  const regular = async (path) =>
    lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  if (!(await regular(dir))?.isDirectory()) return {};
  const historyWarning =
    (await regular(join(dir, "library.sqlite")))?.size >= 2 * 1024 ** 3;
  await mkdir(root, { recursive: true });
  if (!(await regular(root))?.isDirectory()) throw Error("无效运行目录");
  const state = await regular(join(root, "state.sqlite"));
  if (state && !state.isFile()) throw Error("无效运行数据库");
  {
    for (const suffix of ["-wal", "-shm", "-journal"])
      if (
        (await regular(join(root, "state.sqlite" + suffix)))?.isSymbolicLink()
      )
        throw Error("无效数据库路径");
    const { SQLiteSaver } = await import("./store.mjs");
    const saver = new SQLiteSaver(join(root, "state.sqlite"));
    try {
      await pruneRuns({ root, saver });
    } finally {
      saver.close();
    }
  }
  return { historyWarning };
}
