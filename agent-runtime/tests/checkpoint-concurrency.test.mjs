import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteSaver } from "../src/graph/checkpoint.mjs";

test(
  "a second process waits for the same library SQLite writer then persists its checkpoint",
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "explore-sqlite-contention-"));
    const path = join(root, "state.sqlite");
    const owner = new SQLiteSaver(path);
    owner.db.exec("BEGIN IMMEDIATE");
    owner.save("sessions", "first", { saved: true });
    const moduleUrl = new URL("../src/graph/checkpoint.mjs", import.meta.url)
      .href;
    const code = `import {SQLiteSaver} from ${JSON.stringify(moduleUrl)};process.stdout.write('attempt\\n');const started=Date.now();const saver=new SQLiteSaver(process.argv[1]);saver.save('sessions','second',{saved:true});await saver.put({configurable:{thread_id:'second',checkpoint_ns:''}},{v:4,id:'checkpoint-1',ts:new Date().toISOString(),channel_values:{value:'persisted'},channel_versions:{value:1},versions_seen:{},pending_sends:[]},{source:'update',step:1,parents:{}});saver.close();process.stdout.write(JSON.stringify({elapsed:Date.now()-started})+'\\n');`;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", code, path],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "",
      release;
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes("attempt\n") && !release)
        release = setTimeout(() => owner.db.exec("COMMIT"), 250);
    });
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    try {
      const exit = await new Promise((resolve) => child.once("exit", resolve));
      assert.equal(exit, 0, stderr);
      const result = JSON.parse(stdout.trim().split("\n").at(-1));
      assert.ok(
        result.elapsed >= 180,
        "second process must encounter the held writer",
      );
      assert.equal(owner.read("sessions", "second").saved, true);
      assert.equal(
        (await owner.getTuple({ configurable: { thread_id: "second" } }))
          .checkpoint.channel_values.value,
        "persisted",
      );
    } finally {
      clearTimeout(release);
      try {
        owner.db.exec("ROLLBACK");
      } catch {}
      owner.close();
      child.kill();
    }
  },
);
