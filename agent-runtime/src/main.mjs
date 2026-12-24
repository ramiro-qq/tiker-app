import { maintainStorage } from "./storage/retention.mjs";
import { quickRead } from "./scenes/quick-read.mjs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { acknowledgeRun, runExplore } from "./scenes/explore.mjs";
import { compileWorkflow, createStore } from "./config/store.mjs";
import { SceneRunner } from "./sdk/runner.mjs";
const scenes = new Map([
  ["run", runExplore],
  ["quick-read", quickRead],
]);
const pending = new Map(),
  running = new Map(),
  sessions = new Set();
const send = (value) => {
  const line = JSON.stringify(value);
  if (Buffer.byteLength(line) > 1048576)
    throw Error("Protocol message exceeds 1 MiB");
  process.stdout.write(line + "\n");
};
function host(method, params, signal) {
  signal?.throwIfAborted();
  if (pending.size >= 16) throw Error("Host request queue limit");
  const id = "host-" + randomUUID();
  return new Promise((resolve, reject) => {
    // Writing is governed by the host idle watchdog and the workflow deadline.
    const isModel = method === "host.model";
    const timer = setTimeout(
      () => {
        pending.delete(id);
        signal?.removeEventListener("abort", abort);
        reject(
          Error(
            isModel ? "等待模型响应超时，请重试" : "读取外部资料超时，请重试",
          ),
        );
      },
      isModel ? (params.writingBatch ? 3_630_000 : 930_000) : 120_000,
    );
    const abort = () => {
      clearTimeout(timer);
      pending.delete(id);
      reject(signal.reason ?? Error("Cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(error);
      },
    });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
async function request(message) {
  const { id, method, params = {} } = message;
  if (method === "cancel") {
    running.get(String(params.requestId))?.abort(Error("Cancelled"));
    if (id !== undefined)
      send({ jsonrpc: "2.0", id, result: { cancelled: true } });
    return;
  }
  if (!scenes.has(method) && method !== "config") throw Error("Unknown method");
  if (method !== "quick-read" && (!params.appDataRoot || !params.libraryRoot))
    throw Error("Host roots required");
  if (running.size >= 2) throw Error("Runtime concurrency limit");
  const controller = new AbortController();
  running.set(String(id), controller);
  const session = params.libraryRoot + "\0" + params.sessionId;
  try {
    let result;
    if (scenes.has(method)) {
      if (sessions.has(session)) throw Error("Session already running");
      sessions.add(session);
      result = await scenes.get(method)(params, {
        host,
        signal: controller.signal,
        progress: (progress) =>
          send({
            jsonrpc: "2.0",
            method: "progress",
            params: { ...progress, requestId: id },
          }),
      });
    } else {
      const store = createStore(params);
      if(params.action==="storage.maintain")result=await maintainStorage(params.libraryRoot);
      else if (params.action === "run.ack") {
        result = await acknowledgeRun({
          libraryRoot: params.libraryRoot,
          sessionId: params.payload?.sessionId,
          runId: params.payload?.runId,
          turnId: params.payload?.turnId,
        });
      } else if (params.action === "workflow.propose") {
        const snapshot = await store.dispatch("get");
        const model = new SceneRunner({
          modelId: params.payload?.modelId,
          host,
          signal: controller.signal,
        });
        const proposed = await model.json("workflow_proposal", {
          instruction: params.payload?.instruction,
          workflow: snapshot.workflow.text,
          contract:
            "Return {text: complete proposed workflow Markdown, explanation: summary of differences}. Preserve all mandatory gates, whitelist nodes and bounded budgets.",
        });
        if (typeof proposed.text !== "string")
          throw Error("Invalid workflow proposal");
        compileWorkflow(proposed.text);
        result = {
          text: proposed.text,
          summary: proposed.summary ?? proposed.explanation,
        };
      } else result = await store.dispatch(params.action, params.payload);
    }
    send({ jsonrpc: "2.0", id, result });
  } finally {
    running.delete(String(id));
    if (scenes.has(method)) sessions.delete(session);
  }
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (Buffer.byteLength(line) > 1048576) {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Message exceeds 1 MiB" },
    });
    return;
  }
  let m;
  try {
    m = JSON.parse(line);
    if (m.jsonrpc !== "2.0") throw Error("Invalid JSON-RPC version");
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: error.message },
    });
    return;
  }
  if (!m.method && typeof m.id === "string" && m.id.startsWith("host-")) {
    const p = pending.get(m.id);
    if (!p) return; // 忽略超时或取消后才到达的回包。
    pending.delete(m.id);
    if (m.error) p.reject(Error(m.error.message ?? "Host error"));
    else p.resolve(m.result);
    return;
  }
  void request(m).catch((error) =>
    send({
      jsonrpc: "2.0",
      id: m.id ?? null,
      error: { code: -32000, message: error.message },
    }),
  );
});
rl.on("close", () => {
  for (const c of running.values()) c.abort(Error("Host disconnected"));
  for (const p of pending.values()) p.reject(Error("Host disconnected"));
});
