import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function launch(modelDelay = 0) {
  const args = [fileURLToPath(new URL("../dist/main.mjs", import.meta.url))];
  if (modelDelay) {
    // 在宿主回包交给运行时之前推进计时器，不需要真实等待数分钟。
    const setup = `
      import { mock } from 'node:test';
      mock.timers.enable({ apis: ['setTimeout'] });
      process.stdin.prependListener('data', chunk => {
        if (chunk.toString().includes('"id":"host-')) mock.timers.tick(${modelDelay});
      });
    `;
    args.unshift(
      "--import",
      "data:text/javascript," + encodeURIComponent(setup),
    );
  }
  const child = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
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
  "bundled process accepts a 150-second model callback and continues handling requests",
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "tiker-rpc-"));
    const roots = {
      appDataRoot: join(root, "app"),
      libraryRoot: join(root, "lib"),
    };
    const rpc = launch(150_000);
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
          assert.equal(m.error, undefined, m.error?.message);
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
  "model watchdog rejects overdue calls and ignores late replies",
  { timeout: 15000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "tiker-rpc-timeout-"));
    const rpc = launch(931_000);
    try {
      const roots = { appDataRoot: root + "/app", libraryRoot: root + "/lib" };
      rpc.send({
        id: 1,
        method: "run",
        params: { ...roots, sessionId: "s", text: "你好", modelId: "m" },
      });
      for (;;) {
        const m = await rpc.next();
        if (m.method === "progress") continue;
        if (m.method === "host.model") {
          rpc.send({ id: m.id, result: { content: "{}" } });
          continue;
        }
        assert.equal(m.id, 1);
        assert.match(m.error.message, /等待模型响应超时/);
        break;
      }
      rpc.send({
        id: 2,
        method: "config",
        params: { ...roots, action: "get" },
      });
      assert.equal((await rpc.next()).id, 2);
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

test(
  "bundled quick read reuses the selected model for successive batches",
  { timeout: 10000 },
  async () => {
    const child = launch();
    try {
      for (const id of ["group", "final"]) {
        child.send({
          id,
          method: "quick-read",
          params: {
            modelId: "reading-model",
            messages: [
              { role: "system", content: "整理" },
              { role: "user", content: id },
            ],
          },
        });
        const call = await child.next();
        assert.equal(call.method, "host.model");
        assert.equal(call.params.modelId, "reading-model");
        assert.equal(call.params.messages.at(-1).content, id);
        child.send({ id: call.id, result: { content: "笔记" + id } });
        const reply = await child.next();
        assert.equal(reply.result, "笔记" + id);
      }
    } finally {
      child.stop();
    }
  },
);

test("reading passes multiline preferences as user data and ignores retired fields", async () => {
  const { readingInput } = await import("../src/scenes/quick-read.mjs");
  assert.equal(readingInput("body", { depth: "旧配置" }), "body");
  assert.deepEqual(
    JSON.parse(readingInput("body", { prompt: "先写结论\n保留数据" })),
    { preference: "先写结论\n保留数据", source: "body" },
  );
});
