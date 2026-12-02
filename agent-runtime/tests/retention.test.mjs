import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneRuns } from "../src/graph/retention.mjs";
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
