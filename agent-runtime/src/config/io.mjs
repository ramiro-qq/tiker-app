import {
  mkdir,
  rmdir,
  readFile,
  rename,
  open,
  rm,
  lstat,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
export async function atomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
export async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
export async function json(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}
const orphanGraceMs = 30_000;
async function recoverLock(lock) {
  const marker = lock + ".recovery";
  try {
    await mkdir(marker);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // A crash can leave the recovery guard itself behind. Only retire an
    // old, empty guard. Retry through mkdir before inspecting the main lock.
    try {
      if (Date.now() - (await lstat(marker)).mtimeMs > orphanGraceMs)
        await rmdir(marker);
    } catch (race) {
      if (race.code !== "ENOENT") throw race;
    }
    return;
  }
  try {
    let abandoned = false;
    try {
      const owner = await json(join(lock, "owner.json"));
      abandoned =
        Number.isInteger(owner.pid) &&
        owner.pid > 0 &&
        !processAlive(owner.pid);
    } catch (error) {
      if (error.code === "ENOENT") {
        try {
          abandoned = Date.now() - (await lstat(lock)).mtimeMs > orphanGraceMs;
        } catch {}
      } else throw error;
    }
    if (abandoned) await rm(lock, { recursive: true, force: true });
  } finally {
    await rm(marker, { recursive: true, force: true });
  }
}
export async function locked(roots, fn) {
  const acquired = [];
  try {
    for (const root of [...new Set(roots)].sort()) {
      await mkdir(root, { recursive: true });
      const lock = join(root, ".config.lock"),
        start = Date.now();
      while (true) {
        try {
          await mkdir(lock);
          acquired.push(lock);
          await atomic(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));
          break;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          await recoverLock(lock);
          if (Date.now() - start > 10000)
            throw new Error(
              "探知配置被占用，等待 10 秒后仍无法读取。请稍后重试，若持续出现，请关闭其他使用此资料库的应用实例。",
            );
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
      }
    }
    return await fn();
  } finally {
    for (const lock of acquired.reverse())
      await rm(lock, { recursive: true, force: true });
  }
}
