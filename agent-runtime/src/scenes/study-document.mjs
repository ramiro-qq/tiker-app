import { z } from "zod";
import { capacityError, writingTimeout } from "./explore-requests.mjs";

const title = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^<>\r\n]*$/);
const planSchema = z
  .object({
    title,
    tagId: z.string().optional(),
    sections: z.array(title).min(1).max(6),
    queries: z.array(z.string().trim().min(1).max(180)).max(3),
  })
  .describe(
    "Return {title:string,tagId:string,sections:string[],queries:string[]}. 用用户语言制定最短学习路线。选一个已有分类。简单问题 1–2 节，常规 3–4 节，最多 6 节，每节只给标题。给出 1–3 个不同的检索词，优先官方文档和实践案例。指定来源时 queries 为空。结合上文解释追问。只规划学习材料，不执行外部操作。",
  );

function selectExcerpts(state, topics, budget) {
  const terms = [
    ...new Set(
      topics
        .join(" ")
        .toLowerCase()
        .match(/[a-z0-9_]+|[\p{Script=Han}]{2}/gu) ?? [],
    ),
  ];
  const score = (c) =>
    terms.reduce((n, t) => n + Number(c.text.toLowerCase().includes(t)), 0);
  const groups = state.sources.map((source) =>
    state.chunks
      .filter((c) => c.sourceId === source.sourceId)
      .map((c) => ({ c, score: score(c) }))
      .sort((a, b) => b.score - a.score),
  );
  const records = [];
  const perSource = Math.max(
    500,
    Math.floor(budget / Math.max(groups.length, 1)),
  );
  // Take one passage from each source before adding more from any one page.
  for (let i = 0; groups.some((g) => g[i]) && budget > 0; i++) {
    for (const group of groups) {
      const chunk = group[i]?.c;
      if (!chunk || budget <= 0) continue;
      const text = chunk.text.slice(0, Math.min(budget, perSource));
      budget -= text.length;
      records.push({ id: records.length + 1, chunk, text });
    }
  }
  return records;
}

export async function studyDocument({
  state,
  input,
  profile,
  model,
  policy,
  callTool,
  fetchSource,
  report,
  checkpoint,
  signal,
  loadSkills,
  validate,
  hash,
  limits,
}) {
  const key = hash([input.text, profile, state.sourceUrls, input.modelId]);
  if (state.study?.key !== key) state.study = { key, parts: {} };
  const study = state.study;
  // Migrate interrupted writes saved before split decisions were checkpointed.
  let resumeTimeout =
    !!study.plan &&
    study.read &&
    !study.split &&
    writingTimeout({ message: state.interruption ?? "" });
  study.split ??= {};
  const common = {
    learningProfile: profile,
    request: input.text,
    topic: input.topic,
    previous: state.previousFiles
      ?.map((f) => f.markdown.slice(0, 1600))
      .slice(-2),
  };
  report("plan", "正在制定学习计划", input.text.slice(0, 100));
  if (!study.plan) {
    study.plan = await model.json(
      "study_plan",
      {
        ...common,
        history: input.messages?.slice(-6),
        sources: state.sourceUrls,
        tags: state.taxonomy.map(({ id, label }) => ({ id, label })),
      },
      planSchema,
    );
    checkpoint();
  }
  const plan = study.plan;
  state.goal = state.title = plan.title;
  state.primaryTagId =
    state.taxonomy.find((t) => t.id === plan.tagId)?.id ??
    "general.technical-learning";
  state.secondaryTagIds = [];
  state.sections = plan.sections.map((title) => ({ title }));
  report("plan", "学习计划", plan.sections.join("\n"), "done");
  await loadSkills();
  const roots = state.sourceUrls;
  const missing = () =>
    roots.filter(
      (url) => !state.sources.some((s) => s.requestedUrls.includes(url)),
    );
  if (!study.read && !state.reuse) {
    let urls = missing();
    if (!roots.length && !state.sources.length) {
      report("search", "正在搜索资料", plan.title);
      const queries = [
        ...new Set(plan.queries.length ? plan.queries : [plan.title]),
      ];
      const jobs = policy
        .actions(
          queries.map((query) => ({
            tool: "search_web",
            input: { query, limit: 4 },
          })),
          plan.title,
          1,
        )
        .slice(0, Math.min(4, limits.searches_per_round ?? 4));
      const results = await Promise.allSettled(
        jobs.map((j) => callTool("search_web", j.input)),
      );
      signal.throwIfAborted();
      const lists = results.map((r) =>
        r.status === "fulfilled" ? (r.value.results ?? r.value) : [],
      );
      urls = [
        ...new Set(
          [0, 1, 2, 3]
            .flatMap((i) => lists.map((list) => list[i]?.url))
            .filter((u) => u && policy.allows(u)),
        ),
      ].slice(0, Math.min(6, limits.readable_sources ?? 6));
      report(
        "search",
        "搜索资料",
        "筛选出 " + urls.length + " 个候选网页",
        "done",
      );
    }
    let finished = 0;
    if (urls.length) {
      report("read", "正在阅读资料", "0 / " + urls.length);
      const queue = urls.values();
      const readNext = async () => {
        for (const url of queue) {
          signal.throwIfAborted();
          await fetchSource(url);
          signal.throwIfAborted();
          const page = state.sources.find((s) => s.requestedUrls.includes(url));
          report(
            "read",
            "正在阅读资料",
            ++finished +
              " / " +
              urls.length +
              " · " +
              (page?.title || "已跳过无法读取的页面").slice(0, 90),
          );
        }
      };
      const workers = await Promise.allSettled(
        Array.from(
          { length: Math.min(urls.length, limits.tool_concurrency ?? 3, 3) },
          readNext,
        ),
      );
      const failed = workers.find((w) => w.status === "rejected");
      if (failed) throw failed.reason;
    }
    signal.throwIfAborted();
    study.read = state.chunks.length > 0 && !missing().length;
    checkpoint();
  }
  report(
    "read",
    "阅读资料",
    "已读取 " + state.sources.length + " 份资料",
    "done",
  );
  if (!state.chunks.length || missing().length) {
    state.status = "needs_sources";
    state.reply = missing().length
      ? "以下链接没有可读正文，请检查链接或提供可访问的原文。\n" +
        missing().join("\n")
      : "没有找到可读取的原文。请补充资料链接，或调整搜索范围。";
    return false;
  }
  const sections = plan.sections;

  async function write(topics, start, compact = false) {
    signal.throwIfAborted();
    const passages = selectExcerpts(state, topics, compact ? 5500 : 20000);
    const cacheKey = hash([
      topics,
      start,
      passages.map((p) => [p.chunk.chunkId, p.text.length, p.chunk.hash]),
      state.memory.revision,
      state.skillVersions?.map((s) => s.hash),
      ...(compact ? ["compact"] : []),
    ]);
    const range =
      (topics.length === 1
        ? "第 " + (start + 1) + " 节"
        : "第 " + (start + 1) + "–" + (start + topics.length) + " 节") +
      " / 共 " +
      sections.length +
      " 节";
    report(
      "write",
      "正在编写学习文档",
      range + " · " + topics.join("、"),
      "running",
      range,
    );
    if (study.parts[cacheKey]) {
      return study.parts[cacheKey];
    }
    async function smallerBatch() {
      study.split[cacheKey] = true;
      checkpoint();
      if (topics.length === 1) {
        return write(topics, start, true);
      }
      const mid = Math.ceil(topics.length / 2);
      return [
        ...(await write(topics.slice(0, mid), start, true)),
        ...(await write(topics.slice(mid), start + mid, true)),
      ];
    }
    if (study.split[cacheKey] || resumeTimeout) {
      resumeTimeout = false;
      return smallerBatch();
    }
    const schema = z
      .object({
        sections: z
          .array(
            z.object({
              markdown: z.string().trim().min(20),
              refs: z
                .array(z.number().int().min(1).max(passages.length))
                .min(1),
            }),
          )
          .length(topics.length),
      })
      .superRefine(({ sections }, ctx) => {
        for (const section of sections) {
          if (
            /<script|javascript:|data:text\/html|<iframe|实测通过|测试通过|tested successfully|\\?\]\(https?:/i.test(
              section.markdown,
            ) ||
            (section.markdown.match(/^```/gm) ?? []).length % 2
          )
            ctx.addIssue({
              code: "custom",
              message: "请保证代码块完整，不添加链接、脚本或运行声明。",
            });
        }
      })
      .describe(
        "Return {sections:[{markdown:string,refs:number[]}]}. 直接开始输出第一节的 markdown，每节先输出 markdown 再输出 refs。仅按 topics 顺序逐节写正文，数量必须与 topics 相同。每节用清晰的解释、必要的例子和操作步骤帮助读者学会。按需用 Markdown 表格、Mermaid、可阅读的代码示例。不要重复标题、链接、来源列表。refs 填写实际支持本节的原文编号。只依据提供的资料，不推测版本或运行结果，证据不足时说明局限。" +
          (compact ? "每节精简到 400 字以内。" : ""),
      );
    try {
      const result = await model.json(
        "study_write",
        {
          ...common,
          outline: sections,
          topics,
          memory: state.memory.text.slice(0, 3000),
          methods: state.loadedSkills
            ?.filter((s) => s.kind === "writing" || s.kind === "domain")
            .map((s) => s.text?.slice(0, 800)),
          passages: passages.map(({ id, text, chunk }) => ({
            id,
            text,
            source: state.sources
              .find((s) => s.sourceId === chunk.sourceId)
              ?.title?.slice(0, 150),
          })),
        },
        schema,
      );
      signal.throwIfAborted();
      const parts = result.sections.map((s, i) => ({
        title: topics[i],
        markdown: s.markdown,
        ids: [...new Set(s.refs.map((n) => passages[n - 1].chunk.chunkId))],
      }));
      study.parts[cacheKey] = parts;
      checkpoint();

      return parts;
    } catch (error) {
      signal.throwIfAborted();
      if (
        !capacityError(error) &&
        !writingTimeout(error) &&
        !/Invalid structured output/.test(error.message)
      )
        throw error;
      if (topics.length === 1 && compact) throw error;
      return smallerBatch();
    }
  }
  const parts = [];
  for (let i = 0; i < sections.length; i += 3)
    parts.push(...(await write(sections.slice(i, i + 3), i)));
  const references = [],
    body = [],
    used = new Set();
  for (const [i, part] of parts.entries()) {
    const ids = new Set(
      state.chunks
        .filter((c) => part.ids.includes(c.chunkId))
        .map((c) => c.sourceId),
    );
    const sources = state.sources.filter((s) => ids.has(s.sourceId));
    sources.forEach((s) => used.add(s.sourceId));
    const citations = sources
      .map((s) => "[" + new URL(s.url).hostname + "](" + s.url + ")")
      .join(" ");
    const paragraph = part.markdown + "\n\n参考资料 " + citations;
    if (!sources.length)
      throw Error("本节缺少可核对的原文，请补充资料后继续。");
    references.push({ title: part.title, chunkIds: part.ids });
    body.push("## " + part.title + "\n\n" + paragraph);
  }
  const draft = {
    markdown: "# " + plan.title + "\n\n" + body.join("\n\n"),
    references,
  };
  if (validate(draft, state.sources).length)
    throw Error("文档存在无法核实的引用或格式问题，请重试。");
  if (
    roots.some(
      (url) =>
        !state.sources.some(
          (s) => used.has(s.sourceId) && s.requestedUrls.includes(url),
        ),
    )
  ) {
    state.status = "needs_sources";
    state.reply =
      "部分指定资料没有支持当前主题的引用，请调整学习范围或补充相关原文。";
    return false;
  }
  state.claims = [];
  state.integrated = draft;
  state.quality = { memoryRevision: state.memory.revision, deterministic: [] };
  state.gates.final = true;
  report("write", "编写学习文档", "已完成 " + parts.length + " 节", "done");
  return true;
}
