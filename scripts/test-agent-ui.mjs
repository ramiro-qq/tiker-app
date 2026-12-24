import test from "node:test";
import assert from "node:assert/strict";
import { runWithUI } from "../src/shared/agent/uiStream.ts";
const step = (id, state = "running", detail = "") => ({
  id,
  label: id,
  detail,
  state,
});

test("parallel activity IDs update in place; completed material stays out of progress", async () => {
  let view;
  const result = await runWithUI(
    "explore",
    new AbortController().signal,
    async (send) => {
      send(step("research"));
      send(step("web"));
      send({
        ...step("research", "done"),
        kind: "material",
        material: { markdown: "unreviewed" },
      });
      send(step("web", "warning", "unable to read"));
      return 12;
    },
    (v) => (view = v),
  );
  assert.equal(result, 12);
  assert.deepEqual(
    view.steps.map((s) => [s.id, s.state]),
    [
      ["research", "done"],
      ["web", "warning"],
    ],
  );
  assert.ok(!JSON.stringify(view).includes("unreviewed"));
});
test("quick read merges cumulative drafts, replaces rewritten text and keeps distinct batches", async () => {
  let view;
  await runWithUI(
    "reading",
    new AbortController().signal,
    async (send) => {
      send(step("read"));
      send(step("read", "running", "second update"));
      send(step("write"));
      send(step("read"));
      for (const response of ["Hello", "Hello UI", "Revised", "Revised text"]) {
        send({ ...step("draft"), kind: "response", response });
        await new Promise((resolve) => setTimeout(resolve, 70));
        assert.equal(view.text, response);
      }
    },
    (v) => (view = v),
    true,
  );
  assert.equal(view.text, "Revised text");
  assert.deepEqual(
    view.steps.map((s) => s.state),
    ["done", "done", "running"],
  );
  assert.equal(view.steps[0].detail, "second update");
});
test("abort ignores late messages and propagates cancellation", async () => {
  const controller = new AbortController();
  let seen = 0,
    late;
  await assert.rejects(
    runWithUI(
      "cancel",
      controller.signal,
      async (send) => {
        late = send;
        controller.abort();
        send(step("late"));
        controller.signal.throwIfAborted();
      },
      () => seen++,
    ),
    { name: "AbortError" },
  );
  late(step("stale"));
  assert.equal(seen, 0);
});

import { presentSteps, planLines } from "../src/shared/agent/presentation.ts";
test("latest plan, parallel evidence and technical requests stay distinct", () => {
  const view = presentSteps([
    { ...step("p1", "done", "old"), label: "学习计划" },
    {
      ...step("p2", "done", "[essential] 应用场景\n[optional] 示例"),
      label: "调整学习计划",
    },
    { ...step("a", "running", "1/3"), label: "核对证据" },
    { ...step("b", "running", "2/3"), label: "核对证据" },
    { ...step("request", "running", "首包 100 ms"), label: "模型响应" },
    { ...step("retry", "warning", "HTTP 503"), label: "模型响应" },
  ]);
  assert.equal(view.action, "核对证据");
  assert.equal(view.detail, "1/3 · 2/3");
  assert.equal(view.diagnostics.length, 2);
  assert.equal(view.warnings.length, 1);
  assert.deepEqual(planLines(view.plan.detail), [
    { text: "应用场景", optional: false },
    { text: "示例", optional: true },
  ]);
});

test("study trace hides transport details and preserves reading counts", async () => {
  const { studySteps, studyError } =
    await import("../src/features/learning/studyProgress.ts");
  const visible = studySteps([
    { id: "legacy", label: "核对证据", detail: "分组 1/5" },
    { id: "model", label: "模型响应", detail: "首包" },
    { id: "study:read", label: "阅读资料", detail: "已读取 3 份资料" },
  ]);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].detail, "已读取 3 份资料");
  assert.doesNotMatch(
    studyError("TypeError: cannot read properties of undefined"),
    /TypeError/,
  );
});
test('public stream limits long activity histories while keeping the last step',async()=>{
 let view;
 await runWithUI('stress',new AbortController().signal,async send=>{
   for(let i=0;i<160;i++)send(step(String(i),'done','a'.repeat(5000)))
 },v=>view=v);
 assert.equal(view.steps.length,96);
 assert.equal(view.steps.at(-1).id,'159');
 assert.ok(view.steps.reduce((n,s)=>n+s.detail.length,0)<=32768);
})
