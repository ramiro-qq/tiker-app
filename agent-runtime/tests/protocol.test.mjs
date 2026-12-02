import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function launch() {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../dist/main.mjs", import.meta.url))],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const queue = [],
    waiters = [];
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", (b) => (stderr += b));
  lines.on("line", (line) => {
    const m = JSON.parse(line);
    if (waiters.length) waiters.shift()(m);
    else queue.push(m);
  });
  return {
    send: (m) =>
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"),
    next: () =>
      queue.length
        ? Promise.resolve(queue.shift())
        : new Promise((resolve) => waiters.push(resolve)),
    stop: () => child.kill(),
    stderr: () => stderr,
  };
}
test(
  "standalone bundled process exchanges config, model callback, progress and recoverable errors",
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "tiker-rpc-"));
    const roots = {
      appDataRoot: join(root, "app"),
      libraryRoot: join(root, "lib"),
    };
    const rpc = launch();
    try {
      rpc.send({
        id: 1,
        method: "config",
        params: { ...roots, action: "get" },
      });
      const cfg = await rpc.next();
      assert.ok(cfg.result.skills.length);
      rpc.send({
        id: 2,
        method: "run",
        params: {
          ...roots,
          sessionId: "s",
          text: "你好",
          modelId: "m",
          messages: [],
        },
      });
      let gotHost = false,
        gotProgress = false;
      for (;;) {
        const m = await rpc.next();
        if (m.method === "host.model") {
          gotHost = true;
          assert.equal(m.params.modelId, "m");
          assert.ok(!JSON.stringify(m.params).includes("apiKey"));
          rpc.send({
            id: m.id,
            result: {
              content: JSON.stringify({
                learning: false,
                goal: "",
                questions: ["想学习什么？"],
              }),
            },
          });
        } else if (m.method === "progress") gotProgress = true;
        else if (m.id === 2) {
          assert.equal(m.result.status, "clarify");
          assert.deepEqual(m.result.files, []);
          break;
        }
      }
      assert.ok(gotHost && gotProgress);
      rpc.send({ id: 3, method: "unknown", params: {} });
      assert.equal((await rpc.next()).error.code, -32000);
      rpc.send({
        id: 4,
        method: "config",
        params: { ...roots, action: "get" },
      });
      assert.ok((await rpc.next()).result.memory);
    } finally {
      rpc.stop();
    }
  },
);
test(
  "process accepts cancellation while model response is pending",
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "tiker-rpc-cancel-"));
    const rpc = launch();
    try {
      rpc.send({
        id: "run",
        method: "run",
        params: {
          appDataRoot: root + "/app",
          libraryRoot: root + "/lib",
          sessionId: "s",
          text: "学习 Redis",
          modelId: "m",
        },
      });
      for (;;) {
        const m = await rpc.next();
        if (m.method === "host.model") break;
      }
      rpc.send({
        id: "cancel",
        method: "cancel",
        params: { requestId: "run" },
      });
      let cancelled = false,
        aborted = false;
      while (!cancelled || !aborted) {
        const m = await rpc.next();
        if (m.id === "cancel") cancelled = m.result.cancelled;
        if (m.id === "run") {
          assert.match(m.error.message, /cancel/i);
          aborted = true;
        }
      }
    } finally {
      rpc.stop();
    }
  },
);
