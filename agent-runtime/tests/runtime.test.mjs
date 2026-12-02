import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TikerChatModel } from "../src/models/tiker.mjs";
import { runExplore } from "../src/graph/runtime.mjs";
import { createStore } from "../src/config/store.mjs";

test("model retains native tool IDs and rejects malformed structured output", async () => {
  const model = new TikerChatModel({
    modelId: "custom",
    host: async () => ({
      content: "",
      toolCalls: [
        { id: "a", name: "fetch_page", args: { url: "https://example.org" } },
      ],
    }),
  });
  const answer = await model.invoke("research");
  assert.equal(answer.tool_calls[0].id, "a");
  await assert.rejects(
    new TikerChatModel({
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
test("runtime explicitly labels structured compatibility mode", async () => {
  const roots = await setup();
  const events = [];
  await runExplore(
    { ...roots, ...input },
    { host: fixture().host, progress: (e) => events.push(e) },
  );
  assert.ok(
    events.some((e) => e.id === "execution_mode" && e.detail.includes("兼容")),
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
test("standard LangChain structured output adapter validates typed values", async () => {
  const { z } = await import("zod");
  const model = new TikerChatModel({
    modelId: "m",
    host: async () => ({ content: '{"value":42}' }),
  });
  assert.deepEqual(
    await model
      .withStructuredOutput(z.object({ value: z.number() }))
      .invoke("answer"),
    { value: 42 },
  );
});
test("publication ack completes exactly the matching prepared turn", async () => {
  const { acknowledgeRun } = await import("../src/graph/runtime.mjs");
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
