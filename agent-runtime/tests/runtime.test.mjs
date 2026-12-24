import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SceneRunner, HostModel } from "../src/sdk/runner.mjs";
import { runExplore } from "../src/scenes/explore.mjs";
import { createStore } from "../src/config/store.mjs";

test("model retains native tool IDs and rejects malformed structured output", async () => {
  const model = new HostModel({
    modelId: "custom",
    host: async () => ({
      content: "",
      toolCalls: [
        { id: "a", name: "fetch_page", args: { url: "https://example.org" } },
      ],
    }),
  });
  const answer = await model.getResponse({ input: "research" });
  assert.equal(answer.output[0].callId, "a");
  await assert.rejects(
    new SceneRunner({
      modelId: "custom",
      host: async () => ({ content: "invalid" }),
    }).json("goal", {}, { parse: JSON.parse }),
    /structured/,
  );
});
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "explore-runtime-"));
  return { appDataRoot: join(root, "app"), libraryRoot: join(root, "library") };
}
const input = {
  sessionId: "session",
  text: "学习 Redis 缓存机制",
  topic: "Redis",
  modelId: "custom",
  messages: [],
};
function fixture({ empty = false, badReview = false, clarify = false } = {}) {
  const calls = [];
  return {
    calls,
    host: async (method, p) => {
      calls.push({ method, p });
      if (method === "host.search")
        return [{ title: "Redis", url: "https://redis.io/docs/latest/" }];
      if (method === "host.fetch" || method === "host.github")
        return {
          title: "Redis documentation",
          url: p.url,
          excerpt: empty
            ? ""
            : "Redis stores keys and values. Cache expiration removes expired keys. ".repeat(
                12,
              ),
        };
      const prompt = JSON.parse(p.messages.at(-1).content),
        stage = prompt.stage;
      const chunk = prompt.context.chunks?.[0]?.chunkId ?? "chunk-missing";
      const values = {
        goal: {
          learning: !clarify,
          goal: "学习 Redis 缓存机制",
          questions: ["请明确学习目标"],
        },
        tag: {
          primaryTagId: "database.redis",
          secondaryTagIds: [],
          score: 0.96,
          margin: 0.3,
          ambiguous: false,
          questions: [],
        },
        research: { actions: [], questions: ["Redis 缓存的工作机制"] },
        evidence: {
          claims: [
            {
              claimId: "c1",
              text: "Redis stores keys and values.",
              essential: true,
              chunkIds: [chunk],
              status: "supported",
              kind: "concept",
            },
          ],
          gaps: [],
        },
        outline: {
          title: "Redis 学习",
          sections: [{ sectionId: "s1", title: "缓存机制", claimIds: ["c1"] }],
        },
        write: {
          markdown:
            "## 缓存机制\n\nRedis stores keys and values. [证据](https://redis.io/docs/latest/)\n\n自测：Redis 存储什么？答案：键和值。",
          claimMap: [
            {
              paragraph:
                "Redis stores keys and values. [证据](https://redis.io/docs/latest/)\n\n自测：Redis 存储什么？答案：键和值。",
              claimId: "c1",
              chunkIds: [chunk],
            },
          ],
        },
        review: {
          passed: !badReview,
          findings: badReview
            ? [{ severity: "blocker", reason: "not supported" }]
            : [],
        },
        final_review: { passed: !badReview, findings: [] },
      };
      return { content: JSON.stringify(values[stage] ?? {}) };
    },
  };
}
test("readable source absence pauses and retains previous material", async () => {
  const roots = await setup();
  const f = fixture({ empty: true });
  const result = await runExplore(
    {
      ...roots,
      ...input,
      previousFiles: [{ name: "old.md", title: "Old", markdown: "Old" }],
    },
    { host: f.host },
  );
  assert.equal(result.status, "needs_sources");
  assert.deepEqual(result.files, []);
  assert.ok(f.calls.some((c) => c.method === "host.fetch"));
});
test("grounded fixture produces reviewed material with persisted evidence and receipts", async () => {
  const roots = await setup();
  const f = fixture();
  const result = await runExplore({ ...roots, ...input }, { host: f.host });
  assert.equal(result.status, "ready");
  assert.ok(result.files[0].markdown.includes("Redis"));
  const manifest = JSON.parse(
    await readFile(
      join(
        roots.libraryRoot,
        ".tiker/explore/runs",
        result.runId,
        "manifest.json",
      ),
      "utf8",
    ),
  );
  assert.equal(manifest.status, "ready");
  assert.ok(manifest.receipt);
});
test("semantic blockers never publish", async () => {
  const roots = await setup();
  const f = fixture({ badReview: true });
  const result = await runExplore({ ...roots, ...input }, { host: f.host });
  assert.equal(result.status, "needs_sources");
  assert.deepEqual(result.files, []);
});
test("clarification persists and cancellation halts host calls", async () => {
  const roots = await setup();
  const f = fixture({ clarify: true });
  assert.equal(
    (await runExplore({ ...roots, ...input }, { host: f.host })).status,
    "clarify",
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runExplore(
      { ...roots, ...input },
      { host: f.host, signal: controller.signal },
    ),
    /abort|cancel/i,
  );
});
test("clarification resumes from disk without losing original goal", async () => {
  const roots = await setup();
  const first = fixture({ clarify: true });
  const paused = await runExplore({ ...roots, ...input }, { host: first.host });
  assert.equal(paused.status, "clarify");
  const resumed = fixture();
  const result = await runExplore(
    { ...roots, ...input, text: "我想理解缓存机制" },
    { host: resumed.host },
  );
  assert.equal(result.status, "ready");
  const goalCall = resumed.calls.find((c) => c.method === "host.model");
  const context = JSON.parse(goalCall.p.messages.at(-1).content).context;
  assert.equal(context.answers.length, 2);
  assert.equal(context.answers[0].text, input.text);
});
test("fallback invokes all four channels and official source discovery", async () => {
  const roots = await setup();
  await createStore(roots).dispatch("skill.toggle", {
    id: "database-learning",
    enabled: false,
  });
  const f = fixture();
  await runExplore({ ...roots, ...input }, { host: f.host });
  assert.deepEqual(
    new Set(
      f.calls.filter((c) => c.method === "host.search").map((c) => c.p.channel),
    ),
    new Set(["official", "juejin", "github", "baidu", "toutiao"]),
  );
});
test("skill disabled during a paused run blocks resume", async () => {
  const roots = await setup();
  const paused = await runExplore(
    { ...roots, ...input },
    { host: fixture({ empty: true }).host },
  );
  const store = createStore(roots);
  await store.dispatch("skill.toggle", {
    id: paused.skillIds[0],
    enabled: false,
  });
  await assert.rejects(
    runExplore(
      { ...roots, ...input, text: "这是补充来源" },
      { host: fixture().host },
    ),
    /Skill unavailable/,
  );
});
test("runtime reports the actual goal, plan and completed tools", async () => {
  const roots = await setup();
  const events = [];
  await runExplore(
    { ...roots, ...input },
    { host: fixture().host, progress: (e) => events.push(e) },
  );
  assert.ok(
    events.some((e) => e.label === "学习计划" && e.detail.includes("Redis")),
  );
});
test("links in user input are required sources and nav roots crawl readable children", async () => {
  const roots = await setup();
  const f = fixture();
  const host = async (method, p) =>
    method === "host.fetch" && p.url === "https://redis.io/start"
      ? {
          title: "Index",
          url: p.url,
          excerpt: "Navigation",
          links: ["https://redis.io/docs/latest/"],
        }
      : f.host(method, p);
  const result = await runExplore(
    { ...roots, ...input, text: "学习 https://redis.io/start" },
    { host },
  );
  assert.equal(result.status, "ready");
  assert.equal(f.calls.filter((c) => c.method === "host.search").length, 0);
  assert.ok(
    result.sources.some((s) => s.originUrl === "https://redis.io/start"),
  );
});
test("planner saturation cannot exclude required fallback channels", async () => {
  const roots = await setup();
  await createStore(roots).dispatch("skill.toggle", {
    id: "database-learning",
    enabled: false,
  });
  const f = fixture();
  const host = async (method, p) => {
    if (
      method === "host.model" &&
      JSON.parse(p.messages.at(-1).content).stage === "research"
    )
      return {
        content: JSON.stringify({
          actions: Array.from({ length: 12 }, (_, i) => ({
            tool: "search_web",
            input: { query: "query" + i },
          })),
          questions: ["Redis"],
        }),
      };
    return f.host(method, p);
  };
  await runExplore({ ...roots, ...input }, { host });
  assert.ok(
    f.calls.some(
      (c) => c.method === "host.search" && c.p.channel === "toutiao",
    ),
  );
});
test("AI primaryEvidence flag cannot upgrade community API evidence", async () => {
  const roots = await setup();
  const f = fixture();
  const host = async (method, p) => {
    if (method === "host.search")
      return [{ title: "Blog", url: "https://blog.example.org/redis" }];
    if (
      method === "host.model" &&
      JSON.parse(p.messages.at(-1).content).stage === "evidence"
    ) {
      const ctx = JSON.parse(p.messages.at(-1).content).context;
      return {
        content: JSON.stringify({
          claims: [
            {
              claimId: "c1",
              text: "Redis API parameter",
              essential: true,
              chunkIds: [ctx.chunks[0].chunkId],
              status: "supported",
              kind: "api",
              version: "latest",
              primaryEvidence: true,
            },
          ],
          gaps: [],
        }),
      };
    }
    return f.host(method, p);
  };
  const result = await runExplore({ ...roots, ...input }, { host });
  assert.equal(result.status, "needs_sources");
  assert.equal(
    f.calls.some(
      (c) =>
        c.method === "host.model" &&
        JSON.parse(c.p.messages.at(-1).content).stage === "write",
    ),
    false,
  );
});
test("writer receives resolved source URLs and bounded previous material", async () => {
  const roots = await setup();
  const f = fixture();
  let writerContext;
  const host = async (method, p) => {
    if (
      method === "host.model" &&
      JSON.parse(p.messages.at(-1).content).stage === "write"
    )
      writerContext = JSON.parse(p.messages.at(-1).content).context;
    return f.host(method, p);
  };
  await runExplore(
    {
      ...roots,
      ...input,
      previousFiles: [
        { name: "old.md", markdown: "需要改写的原章节", title: "旧材料" },
      ],
    },
    { host },
  );
  assert.equal(writerContext.sources[0].url, "https://redis.io/docs/latest/");
  assert.equal(writerContext.previousMaterial[0].markdown, "需要改写的原章节");
});
test("one-character map cannot cover factual paragraphs", async () => {
  const roots = await setup();
  const f = fixture();
  const host = async (method, p) => {
    if (method === "host.model") {
      const prompt = JSON.parse(p.messages.at(-1).content);
      if (prompt.stage === "write")
        return {
          content: JSON.stringify({
            markdown:
              "## Title\n\nRedis invented an unsupported assertion. [source](https://redis.io/docs/latest/)",
            claimMap: [
              {
                paragraph: "R",
                claimId: "c1",
                chunkIds: [prompt.context.chunks[0].chunkId],
              },
            ],
          }),
        };
    }
    return f.host(method, p);
  };
  assert.equal(
    (await runExplore({ ...roots, ...input }, { host })).status,
    "needs_sources",
  );
});
test("same turn publication replays prepared result until host acknowledges durable save", async () => {
  const roots = await setup();
  const result = await runExplore(
    { ...roots, ...input, turnId: "turn1" },
    { host: fixture().host },
  );
  assert.equal(result.publicationReceipt.state, "prepared");
  const replay = await runExplore(
    { ...roots, ...input, turnId: "turn1" },
    {
      host: async () => {
        throw Error("must not rerun");
      },
    },
  );
  assert.deepEqual(replay, result);
});
test("every specified entry needs mapped evidence rather than merely readable navigation", async () => {
  const roots = await setup();
  const f = fixture();
  const host = async (method, p) =>
    method === "host.fetch" && p.url === "https://other.test/required"
      ? {
          title: "Navigation",
          url: p.url,
          excerpt: "Home News Contact Directory Menu ".repeat(10),
          links: [],
        }
      : f.host(method, p);
  assert.equal(
    (
      await runExplore(
        {
          ...roots,
          ...input,
          sourceUrls: [
            "https://redis.io/docs/latest/",
            "https://other.test/required",
          ],
        },
        { host },
      )
    ).status,
    "needs_sources",
  );
});
test("large original source sets are paged without dropping evidence or exceeding context", async () => {
  const roots = await setup();
  const f = fixture();
  const host = async (method, p) =>
    method === "host.fetch"
      ? {
          title: p.url,
          url: p.url,
          excerpt: (p.url + "原始正文证据").repeat(700),
          links: [],
        }
      : f.host(method, p);
  const result = await runExplore(
    {
      ...roots,
      ...input,
      sourceUrls: Array.from(
        { length: 7 },
        (_, i) => "https://redis.io/page" + i,
      ),
    },
    { host },
  );
  assert.equal(result.status, "needs_sources");
  assert.ok(
    f.calls.filter(
      (c) =>
        c.method === "host.model" &&
        JSON.parse(c.p.messages.at(-1).content).stage === "evidence",
    ).length > 1,
  );
});
test("SDK structured output adapter validates typed values", async () => {
  const { z } = await import("zod");
  const model = new SceneRunner({
    modelId: "m",
    host: async () => ({ content: '{"value":42}' }),
  });
  assert.deepEqual(
    await model.json("answer", {}, z.object({ value: z.number() })),
    { value: 42 },
  );
});
test("publication ack completes exactly the matching prepared turn", async () => {
  const { acknowledgeRun } = await import("../src/scenes/explore.mjs");
  const roots = await setup();
  const result = await runExplore(
    { ...roots, ...input, turnId: "turn1" },
    { host: fixture().host },
  );
  await assert.rejects(
    acknowledgeRun({
      ...roots,
      sessionId: input.sessionId,
      runId: result.runId,
      turnId: "wrong",
    }),
    /does not match/,
  );
  const ack = await acknowledgeRun({
    ...roots,
    sessionId: input.sessionId,
    runId: result.runId,
    turnId: "turn1",
  });
  assert.equal(ack.receipt.state, "complete");
});
test("registered evidence tool returns original chunks with provenance", async () => {
  const { createTools } = await import("../src/tools/registry.mjs");
  const tools = createTools({
    host: async () => {},
    store: {},
    skillIds: [],
    getState: () => ({
      chunks: [{ chunkId: "x", sourceId: "s", text: "original body" }],
      sources: [{ sourceId: "s", url: "https://example.org" }],
      claims: [{ claimId: "c", chunkIds: ["x"] }],
    }),
  });
  const evidence = await tools.get("get_evidence").invoke({ claimId: "c" });
  assert.equal(evidence.chunks[0].text, "original body");
  assert.equal(evidence.sources[0].url, "https://example.org");
});
test("only explicit remember/correction requests persist user memory before generation", async () => {
  const roots = await setup();
  const f = fixture();
  await runExplore(
    { ...roots, ...input, text: "请记住：教学示例必须解释预期输出" },
    { host: f.host },
  );
  const entries = (await createStore(roots).readMemory(["database.redis"]))
    .entries;
  assert.ok(
    entries.some(
      (e) => e.basis === "user_correction" && e.rule.includes("预期输出"),
    ),
  );
  const roots2 = await setup();
  await runExplore({ ...roots2, ...input }, { host: fixture().host });
  assert.equal(
    (await createStore(roots2).readMemory(["database.redis"])).entries.length,
    0,
  );
});
test("aggregate model token budget halts before evidence or publishing", async () => {
  const roots = await setup();
  const f = fixture();
  const host = async (method, p) => {
    const result = await f.host(method, p);
    return method === "host.model"
      ? { ...result, usage: { total_tokens: 300000 } }
      : result;
  };
  await assert.rejects(
    runExplore({ ...roots, ...input }, { host }),
    /Token budget/,
  );
  assert.equal(
    f.calls.some((c) => c.method === "host.fetch"),
    false,
  );
});
test("chapter review receives only its section claims and full section evidence; final review retains global scope", async () => {
  const roots = await setup();
  const f = fixture();
  const seen = [];
  const host = async (method, p) => {
    if (method === "host.fetch")
      return {
        title: "Redis",
        url: p.url,
        excerpt:
          "Redis stores keys and values. ".repeat(170) +
          "Cache expiration removes expired keys. ".repeat(170),
      };
    if (method !== "host.model") return f.host(method, p);
    const prompt = JSON.parse(p.messages.at(-1).content),
      ctx = prompt.context;
    if (prompt.stage === "evidence")
      return {
        content: JSON.stringify({
          claims: ctx.chunks.slice(0, 2).map((c, i) => ({
            claimId: "c" + i,
            text: i ? "Cache expiration" : "Key storage",
            essential: true,
            chunkIds: [c.chunkId],
            status: "supported",
            kind: "concept",
          })),
          gaps: [],
        }),
      };
    if (prompt.stage === "outline")
      return {
        content: JSON.stringify({
          title: "Redis",
          sections: [
            { sectionId: "one", title: "Keys", claimIds: ["c0"] },
            { sectionId: "two", title: "Expiration", claimIds: ["c1"] },
          ],
        }),
      };
    if (prompt.stage === "write") {
      const c = ctx.claims[0],
        paragraph = c.text + "。 [来源](https://redis.io/docs/latest/)";
      return {
        content: JSON.stringify({
          markdown: "## " + ctx.section.title + "\n\n" + paragraph,
          claimMap: [{ paragraph, claimId: c.claimId, chunkIds: c.chunkIds }],
        }),
      };
    }
    if (prompt.stage === "review") {
      seen.push(ctx);
      return {
        content: JSON.stringify({
          passed: ctx.claims.length === 1 && ctx.scope?.kind === "section",
          findings:
            ctx.claims.length === 1 && ctx.scope?.kind === "section"
              ? []
              : [
                  {
                    severity: "blocker",
                    reason: "Review scope includes unrelated claims",
                  },
                ],
        }),
      };
    }
    if (prompt.stage === "final_review") {
      assert.equal(ctx.scope.kind, "material");
      assert.equal(ctx.claims.length, 2);
      return { content: '{"passed":true,"findings":[]}' };
    }
    return f.host(method, p);
  };
  assert.equal(
    (await runExplore({ ...roots, ...input }, { host })).status,
    "ready",
  );
  assert.equal(seen.length, 2);
  for (const ctx of seen) {
    assert.equal(ctx.claims.length, 1);
    assert.ok(
      ctx.claims[0].chunkIds.every((id) =>
        ctx.chunks.some((c) => c.chunkId === id),
      ),
    );
  }
});
test("repair feedback identifies the unmapped paragraph text and position", async () => {
  const roots = await setup();
  const f = fixture();
  let feedback;
  const host = async (method, p) => {
    if (method === "host.model") {
      const prompt = JSON.parse(p.messages.at(-1).content);
      if (prompt.stage === "write") {
        if (prompt.context.repair?.length) feedback = prompt.context.repair;
        const c = prompt.context.claims[0];
        return {
          content: JSON.stringify({
            markdown:
              "## 缓存\n\nRedis stores keys and values. [来源](https://redis.io/docs/latest/)\n\n自测：Redis 存储什么？",
            claimMap: [
              {
                paragraph:
                  "Redis stores keys and values. [来源](https://redis.io/docs/latest/)",
                claimId: c.claimId,
                chunkIds: c.chunkIds,
              },
            ],
          }),
        };
      }
    }
    return f.host(method, p);
  };
  assert.equal(
    (await runExplore({ ...roots, ...input }, { host })).status,
    "needs_sources",
  );
  assert.ok(
    feedback.some(
      (f) =>
        f.reason.includes("自测：Redis 存储什么？") &&
        f.reason.includes("段落 2"),
    ),
  );
});
test("large final review pages pair only page claims with page original chunks", async () => {
  const roots = await setup();
  const f = fixture();
  const pages = [];
  const host = async (method, p) => {
    if (method === "host.fetch")
      return {
        title: "Redis original",
        url: p.url,
        excerpt: "原始证据".repeat(15000),
      };
    if (method !== "host.model") return f.host(method, p);
    const prompt = JSON.parse(p.messages.at(-1).content),
      ctx = prompt.context;
    let value;
    if (prompt.stage === "evidence")
      value = {
        claims: ctx.chunks.map((c) => ({
          claimId: "c-" + c.chunkId,
          text: "原文知识点 " + c.chunkId,
          essential: true,
          chunkIds: [c.chunkId],
          status: "supported",
          kind: "concept",
        })),
        gaps: [],
      };
    else if (prompt.stage === "outline")
      value = {
        title: "Redis 分章",
        sections: ctx.claims.map((c, i) => ({
          sectionId: "s" + i,
          title: "章节" + i,
          claimIds: [c.claimId],
        })),
      };
    else if (prompt.stage === "write") {
      const c = ctx.claims[0],
        paragraph = c.text + "。 [来源](https://redis.io/docs/latest/)";
      value = {
        markdown: "## " + ctx.section.title + "\n\n" + paragraph,
        claimMap: [{ paragraph, claimId: c.claimId, chunkIds: c.chunkIds }],
      };
    } else if (prompt.stage === "review")
      value = { passed: true, findings: [] };
    else if (prompt.stage === "final_review") {
      pages.push(ctx);
      assert.equal(ctx.scope.kind, "material_page");
      assert.deepEqual(
        ctx.scope.pageClaimIds,
        ctx.claims.map((c) => c.claimId),
      );
      assert.equal(ctx.claims.length, 1);
      assert.ok(
        ctx.claims.every((c) =>
          c.chunkIds.every((id) =>
            ctx.chunks.some((chunk) => chunk.chunkId === id),
          ),
        ),
      );
      value = { passed: true, findings: [] };
    } else {
      const result = await f.host(method, p);
      return { ...result, usage: { total_tokens: 1 } };
    }
    return { content: JSON.stringify(value), usage: { total_tokens: 1 } };
  };
  const result = await runExplore({ ...roots, ...input }, { host });
  assert.equal(result.status, "ready");
  assert.ok(pages.length > 1);
  assert.equal(
    new Set(pages.flatMap((p) => p.claims.map((c) => c.claimId))).size,
    pages.length,
  );
});

test("SDK uses the chosen model for tool continuations and restricts source discovery", async () => {
  const roots = await setup(),
    f = fixture(),
    events = [],
    calls = [];
  const host = async (method, p) => {
    if (method === "host.search") {
      assert.deepEqual(p.domains, ["redis.io"]);
      return [
        { url: "https://evilredis.io/" },
        { url: "https://redis.io/docs/latest/" },
      ];
    }
    if (method === "host.model") {
      calls.push(p);
      assert.equal(p.modelId, "custom");
      if (p.tools) {
        assert.equal(p.tools[0].function.name, "discover_sources");
        if (!p.messages.some((m) => m.role === "tool"))
          return {
            content: "",
            toolCalls: [
              {
                id: "native-1",
                name: "discover_sources",
                args: { query: "Redis" },
              },
            ],
          };
        const last = p.messages.at(-1);
        assert.equal(last.tool_call_id, "native-1");
        assert.match(last.content, /redis.io/);
        assert.doesNotMatch(last.content, /evilredis/);
        return {
          content: JSON.stringify({
            actions: [
              {
                tool: "fetch_page",
                input: { url: "https://redis.io/docs/latest/" },
              },
            ],
            questions: ["键值"],
            teachingPlan: {
              objectives: [{ skill: "查询键值", check: "解释结果" }],
              focus: "缓存",
              difficulty: "过期",
              sourceReason: "参考手册",
              example: "购物车",
              approach: "case",
            },
          }),
        };
      }
    }
    return f.host(method, p);
  };
  const result = await runExplore(
    {
      ...roots,
      ...input,
      learningProfile: { only: "redis.io", purpose: "项目实战" },
    },
    { host, progress: (e) => events.push(e) },
  );
  assert.equal(result.status, "ready");
  assert.ok(
    events.some((e) => e.label === "学习计划" && e.detail.includes("购物车")),
  );
  assert.ok(calls.some((c) => c.messages[1].content.includes("项目实战")));
  assert.ok(
    f.calls
      .filter((c) => c.method === "host.fetch")
      .every((c) => c.p.url.startsWith("https://redis.io/")),
  );
});
test("blocked input URL pauses before sending any content to tools or models", async () => {
  const f = fixture();
  const result = await runExplore(
    {
      ...(await setup()),
      ...input,
      sourceUrls: ["https://blocked.org"],
      learningProfile: { excluded: "blocked.org" },
    },
    { host: f.host },
  );
  assert.equal(result.status, "clarify");
  assert.equal(f.calls.length, 0);
});

test("a new example reuses evidence without external requests and still receives final review", async () => {
  const roots = await setup();
  const first = await runExplore(
    { ...roots, ...input, turnId: "first" },
    { host: fixture().host },
  );
  const next = fixture();
  const second = await runExplore(
    {
      ...roots,
      ...input,
      text: "换个例子",
      turnId: "second",
      previousFiles: first.files,
    },
    { host: next.host },
  );
  assert.equal(second.status, "ready");
  assert.ok(next.calls.every((c) => c.method === "host.model"));
  assert.ok(
    next.calls.some(
      (c) => JSON.parse(c.p.messages[1].content).stage === "final_review",
    ),
  );
});

test("a model without native tools falls back once and honors preferred and excluded sites", async () => {
  const roots = await setup(),
    f = fixture(),
    calls = [];
  const host = async (method, p) => {
    calls.push([method, p]);
    if (p.tools) throw Error("模型服务返回 HTTP 400");
    if (method === "host.search")
      return [
        { url: "https://ads.redis.io/" },
        { url: "https://redis.io/docs/latest/" },
      ];
    return f.host(method, p);
  };
  const result = await runExplore(
    {
      ...roots,
      ...input,
      learningProfile: { preferred: "redis.io", excluded: "ads.redis.io" },
    },
    { host },
  );
  assert.equal(result.status, "ready");
  assert.equal(calls.filter(([, p]) => p.tools).length, 1);
  assert.deepEqual(
    calls.find(([method]) => method === "host.search")[1].domains,
    ["redis.io"],
  );
  assert.ok(
    calls
      .filter(([method]) => method === "host.fetch")
      .every(([, p]) => new URL(p.url).hostname === "redis.io" && p.scoped),
  );
});

test("failed evidence group resumes on another model without rerunning completed groups", async () => {
  const roots = await setup(),
    f = fixture(),
    seen = [];
  const args = {
    ...roots,
    ...input,
    turnId: "resume-test",
    learningProfile: { prompt: "按案例讲解\n解释关键词" },
  };
  const host = async (method, p) => {
    if (method === "host.model") {
      const { stage, context } = JSON.parse(p.messages.at(-1).content);
      assert.equal(p.stream, true);
      assert.equal(context.learningProfile.prompt, args.learningProfile.prompt);
      if (stage === "research")
        return {
          content: JSON.stringify({
            actions: [],
            questions: Array.from({ length: 9 }, (_, i) => "问题" + i),
          }),
        };
      if (stage === "evidence") {
        seen.push([p.modelId, context.questionGroup, context.questions.length]);
        if (context.questionGroup === 2 && p.modelId === "custom")
          throw Error("HTTP 401");
      }
      if (stage === "outline") throw Error("reached outline");
    }
    return f.host(method, p);
  };
  await assert.rejects(runExplore(args, { host }), /HTTP 401/);
  await assert.rejects(
    runExplore({ ...args, modelId: "other" }, { host }),
    /reached outline/,
  );
  assert.deepEqual(seen, [
    ["custom", 1, 4],
    ["custom", 2, 4],
    ["other", 2, 4],
    ["other", 3, 1],
  ]);
});
test("model retry waits only for transient failures and respects cancellation", async () => {
  const { requestModel } = await import("../src/scenes/explore-requests.mjs");
  const c = new AbortController(),
    waits = [];
  let calls = 0;
  const request = () =>
    requestModel(
      async () => {
        if (++calls < 3) throw Error("HTTP 503");
        return "ok";
      },
      c.signal,
      () => {},
      (ms) => waits.push(ms),
    );
  assert.equal(await request(), "ok");
  assert.deepEqual(waits, [5000, 10000]);
  c.abort();
  await assert.rejects(request(), /abort/i);
  assert.equal(calls, 3);
});
test("many questions and long papers retain every chunk without a cartesian product", async () => {
  const { evidenceJobs } = await import("../src/scenes/explore-requests.mjs");
  const pages = Array.from({ length: 6 }, (_, i) => [
    { text: "正文".repeat(3000) + i },
  ]);
  const groups = Array.from({ length: 5 }, (_, i) => ["问题" + i]);
  const jobs = evidenceJobs(pages, groups);
  assert.ok(jobs.length <= pages.length + groups.length);
  assert.deepEqual(
    new Set(jobs.flatMap((j) => j.chunks)),
    new Set(pages.flat()),
  );
  assert.deepEqual(
    new Set(jobs.flatMap((j) => j.questions)),
    new Set(groups.flat()),
  );
});

test("provider context rejection compacts history without changing source evidence", async () => {
  const original = {
    previousMaterial: [{ markdown: "原".repeat(5000) }],
    chunks: [{ chunkId: "c", text: "证据" }],
  };
  const calls = [];
  const model = new SceneRunner({
    modelId: "custom",
    host: async (_, p) => {
      calls.push(JSON.parse(p.messages.at(-1).content).context);
      if (calls.length === 1) throw Error("模型上下文超过传输预算");
      return { content: "{}" };
    },
  });
  await model.json("review", original);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].previousMaterial[0].markdown.length < 900);
  assert.deepEqual(calls[1].chunks, original.chunks);
  assert.equal(original.previousMaterial[0].markdown.length, 5000);
});

test("evidence overflow splits questions, completes all children and reaches outline", async () => {
  const roots = await setup(),
    f = fixture(),
    seen = [];
  const host = async (method, p) => {
    if (method === "host.model") {
      const { stage, context } = JSON.parse(p.messages.at(-1).content);
      if (stage === "research")
        return {
          content: JSON.stringify({
            actions: [],
            questions: ["a", "b", "c", "d"],
          }),
        };
      if (stage === "evidence") {
        seen.push(context.questions);
        if (context.questions.length > 2) throw Error("模型输出超过传输预算");
      }
      if (stage === "outline") throw Error("reached outline");
    }
    return f.host(method, p);
  };
  await assert.rejects(
    runExplore({ ...roots, ...input }, { host }),
    /reached outline/,
  );
  assert.deepEqual(seen, [
    ["a", "b", "c", "d"],
    ["a", "b"],
    ["c", "d"],
  ]);
});

test("unrecoverable capacity errors allow independent work but never publish partial results", async () => {
  const { inPairs, capacityError } =
    await import("../src/scenes/explore-requests.mjs");
  const done = [];
  await assert.rejects(
    inPairs(
      [1, 2, 3],
      async (n) => {
        if (n === 1) throw Error("模型上下文超过传输预算");
        done.push(n);
      },
      capacityError,
    ),
    /传输预算/,
  );
  assert.deepEqual(done, [2, 3]);
});

test("resuming evidence can discover sources after a gap without replaying completed checks", async () => {
  const roots = await setup(),
    f = fixture();
  const args = {
    ...roots,
    ...input,
    turnId: "resume-search",
    learningProfile: { only: "redis.io" },
  };
  let checks = 0,
    searches = 0,
    resume = false;
  const host = async (method, p) => {
    if (method === "host.search" && resume) searches++;
    if (method === "host.model") {
      if (p.tools) {
        if (!checks)
          return {
            content: JSON.stringify({
              actions: [
                {
                  tool: "fetch_page",
                  input: { url: "https://redis.io/docs/latest/" },
                },
              ],
              questions: ["redis"],
            }),
          };
        if (!resume) throw Error("interrupted research");
        if (p.messages.some((m) => m.role === "tool"))
          throw Error("search completed");
        return {
          content: "",
          toolCalls: [
            {
              id: "resume",
              name: "discover_sources",
              args: { query: "Redis" },
            },
          ],
        };
      }
      if (JSON.parse(p.messages.at(-1).content).stage === "evidence") {
        checks++;
        const r = await f.host(method, p);
        return {
          content: JSON.stringify({
            ...JSON.parse(r.content),
            gaps: ["need sources"],
          }),
        };
      }
    }
    return f.host(method, p);
  };
  await assert.rejects(runExplore(args, { host }), /interrupted research/);
  resume = true;
  await assert.rejects(runExplore(args, { host }), /search completed/);
  assert.equal(searches, 1);
  assert.equal(checks, 1);
});

test("study document plans and writes in two calls, keeps real citations and resumes without repeating work", async () => {
  const roots = await setup(),
    f = fixture(),
    stages = [],
    events = [];
  const args = {
    ...roots,
    ...input,
    output: "study_document",
    turnId: "doc",
    learningProfile: { only: "redis.io" },
  };
  let fail = true;
  const host = async (method, p) => {
    if (method !== "host.model") return f.host(method, p);
    const { stage, context } = JSON.parse(p.messages.at(-1).content);
    stages.push(stage);
    if (stage === "study_plan")
      return {
        content: JSON.stringify({
          title: "Redis 学习",
          sections: ["缓存机制", "实践"],
          queries: ["Redis", "Redis cache"],
          tagId: "database.redis",
        }),
      };
    assert.equal(stage, "study_write");
    if (fail) throw Error("HTTP 401");
    assert.match(context.passages[0].text, /Redis/);
    return {
      content: JSON.stringify({
        sections: context.topics.map((t) => ({
          markdown:
            t +
            " Redis stores keys and values. Cache expiration removes expired keys.",
          refs: [1],
        })),
      }),
    };
  };
  await assert.rejects(runExplore(args, { host }), /401/);
  fail = false;
  const result = await runExplore(args, {
    host,
    progress: (e) => events.push(e),
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(stages, ["study_plan", "study_write", "study_write"]);
  assert.equal(f.calls.filter((c) => c.method === "host.fetch").length, 1);
  assert.match(result.files[0].markdown, /https:\/\/redis.io/);
  assert.ok(events.some((e) => e.id === "study:write" && e.state === "done"));
  assert.equal((await runExplore(args, { host })).runId, result.runId);
  assert.equal(stages.length, 3);
});

test("study document pauses before writing when no readable source is available", async () => {
  const f = fixture({ empty: true });
  const roots = await setup();
  const result = await runExplore(
    { ...roots, ...input, output: "study_document" },
    {
      host: async (method, p) => {
        if (method !== "host.model") return f.host(method, p);
        assert.equal(JSON.parse(p.messages.at(-1).content).stage, "study_plan");
        return {
          content: JSON.stringify({
            title: "缓存",
            sections: ["学习缓存"],
            queries: ["Redis"],
          }),
        };
      },
    },
  );
  assert.equal(result.status, "needs_sources");
  assert.deepEqual(result.files, []);
});

test("study document uses only supplied pages, splits a big batch, and keeps the final chapter", async () => {
  const f = fixture(),
    roots = await setup(),
    topics = ["概念", "实践", "比较", "自测"],
    events = [];
  let overflow = true;
  const result = await runExplore(
    {
      ...roots,
      ...input,
      output: "study_document",
      sourceUrls: ["https://redis.io/docs/latest/"],
    },
    {
      progress: (e) => events.push(e),
      host: async (method, p) => {
        if (method !== "host.model") return f.host(method, p);
        const { stage, context } = JSON.parse(p.messages.at(-1).content);
        if (stage === "study_plan")
          return {
            content: JSON.stringify({
              title: "缓存",
              sections: topics,
              queries: [],
            }),
          };
        if (overflow) {
          overflow = false;
          throw Error("模型上下文超过传输预算");
        }
        return {
          content: JSON.stringify({
            sections: context.topics.map((title) => ({
              markdown:
                title +
                " Redis stores keys and values. Cache expiration removes expired keys.",
              refs: [1],
            })),
          }),
        };
      },
    },
  );
  assert.equal(result.status, "ready");
  for (const topic of topics)
    assert.ok(result.files[0].markdown.includes("## " + topic));
  assert.ok(!f.calls.some((c) => c.method === "host.search"));
  assert.ok(events.every((e) => e.id.startsWith("study:")));
});

test("stalled writing splits immediately and keeps completed sections", async () => {
  const roots = await setup(),
    f = fixture(),
    batches = [];
  const result = await runExplore(
    {
      ...roots,
      ...input,
      output: "study_document",
      sourceUrls: ["https://redis.io/docs/latest/"],
    },
    {
      host: async (method, p) => {
        if (method !== "host.model") return f.host(method, p);
        const { stage, context } = JSON.parse(p.messages.at(-1).content);
        if (stage === "study_plan") {
          assert.equal(p.writingBatch, undefined);
          return {
            content: JSON.stringify({
              title: "Redis",
              sections: ["基础", "用法", "案例", "练习", "答案"],
              queries: [],
            }),
          };
        }
        batches.push(p.writingBatch);
        if (context.topics.length === 2) throw Error("模型输出停滞（180 秒）");
        return {
          content: JSON.stringify({
            sections: context.topics.map((topic) => ({
              markdown: topic + " Redis stores keys and values.",
              refs: [1],
            })),
          }),
        };
      },
    },
  );
  assert.deepEqual(batches, [
    "第 1–3 节 / 共 5 节",
    "第 4–5 节 / 共 5 节",
    "第 4 节 / 共 5 节",
    "第 5 节 / 共 5 节",
  ]);
  assert.equal(result.status, "ready");
});

test("single short section stalls only once before compact retry even when passages are unchanged", async () => {
  const roots = await setup(),
    f = fixture();
  let writes = 0;
  const result = await runExplore(
    {
      ...roots,
      ...input,
      output: "study_document",
      sourceUrls: ["https://redis.io/docs/latest/"],
    },
    {
      host: async (method, p) => {
        if (method !== "host.model") return f.host(method, p);
        if (!p.writingBatch)
          return {
            content: JSON.stringify({
              title: "缓存",
              sections: ["基础"],
              queries: [],
            }),
          };
        if (++writes === 1) throw Error("模型首包超时（180 秒）");
        return {
          content: JSON.stringify({
            sections: [
              { markdown: "Redis stores keys and values.", refs: [1] },
            ],
          }),
        };
      },
    },
  );
  assert.equal(result.status, "ready");
  assert.equal(writes, 2);
});
