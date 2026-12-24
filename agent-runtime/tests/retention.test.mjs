import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneRuns } from "../src/storage/retention.mjs";
test("retention preserves paused, prepared and published evidence while pruning old diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "explore-retention-"));
  for (const [id, status, receipt] of [
    ["old", "interrupted"],
    ["paused", "needs_sources"],
    ["prepared", "ready", "prepared"],
    ["published", "ready", "complete"],
  ]) {
    const dir = join(root, "runs", id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({
        runId: id,
        status,
        updatedAt: "2020-01-01",
        receipt: receipt ? { state: receipt } : undefined,
      }),
    );
    await writeFile(join(dir, "events.jsonl"), "trace");
    await writeFile(join(dir, "evidence.json"), "original");
  }
  await pruneRuns({ root, maxRuns: 0, maxAgeDays: 0, maxBytes: 10000 });
  await assert.rejects(access(join(root, "runs/old")));
  for (const id of ["paused", "prepared", "published"])
    await access(join(root, "runs", id, "evidence.json"));
  await assert.rejects(access(join(root, "runs/published/events.jsonl")));
});
test("storage buckets expire independently and failed quota checks preserve checkpoints", async () => {
  const { SQLiteSaver } = await import("../src/storage/store.mjs");
  const db = new SQLiteSaver(":memory:");
  try {
    db.save("tool_cache", "a", { hit: true }, "search");
    db.save("tool_cache", "b", { hit: true }, "page");
    db.db.exec("UPDATE cache_info SET expires=0 WHERE kind='search'");
    assert.equal(db.read("tool_cache", "a"), undefined);
    assert.ok(db.read("tool_cache", "b").hit);
    for (let i = 0; i < 30; i++)
      db.save("sessions", "s" + i, { status: "running" });
    assert.throws(
      () => db.save("sessions", "other", { status: "running" }),
      /草稿/,
    );
    assert.equal(db.read("sessions", "other"), undefined);
    assert.equal(db.read("sessions", "s1").status, "running");
  } finally {
    db.close();
  }
});
test("startup maintenance protects resumed work and expires abandoned drafts", async () => {
  const { maintainStorage } = await import("../src/storage/retention.mjs");
  const { SQLiteSaver } = await import("../src/storage/store.mjs");
  const library = await mkdtemp(join(tmpdir(), "maintenance-"));
  const root = join(library, ".tiker", "explore");
  const dir = join(root, "runs", "active");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ status: "interrupted", updatedAt: "2020-01-01" }),
  );
  const saver = new SQLiteSaver(join(root, "state.sqlite"));
  try {
    saver.db
      .prepare("INSERT INTO active_runs VALUES(?,?)")
      .run("active", Date.now() + 60000);
    await maintainStorage(library);
    await access(dir);
    saver.db.exec("DELETE FROM active_runs");
    await maintainStorage(library);
    await assert.rejects(access(dir));
  } finally {
    saver.close();
  }
});
