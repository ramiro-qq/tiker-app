import {recordActivity,spaceForCache} from "../storage/policy.mjs";
import { studyDocument } from "./study-document.mjs";
import {
  requestModel,
  inPairs,
  evidenceJobs,
  capacityError,
  splitEvidence,
} from "./explore-requests.mjs";
import {
  profileSchema,
  sourcePolicy,
  teachingPlan,
  guidance,
} from "./learning-policy.mjs";
import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";
import { createStore } from "../config/store.mjs";
import { capability, SceneRunner } from "../sdk/runner.mjs";
import { pruneRuns } from "../storage/retention.mjs";
import { SQLiteSaver } from "../storage/store.mjs";
import { createTools } from "../tools/registry.mjs";
const hash = (x) =>
  createHash("sha256")
    .update(typeof x === "string" ? x : JSON.stringify(x))
    .digest("hex");
const PRIMARY_DOMAINS = new Set([
  "redis.io",
  "developer.mozilla.org",
  "react.dev",
  "vuejs.org",
  "vite.dev",
  "pnpm.io",
  "nodejs.org",
  "docs.python.org",
  "docs.langchain.com",
  "reference.langchain.com",
  "langchain-ai.github.io",
  "docs.github.com",
  "docs.aws.amazon.com",
  "kubernetes.io",
  "www.postgresql.org",
  "postgresql.org",
  "docs.docker.com",
  "go.dev",
  "doc.rust-lang.org",
  "docs.rs",
]);
function provenance(claim, chunks, sources) {
  const docs = claim.chunkIds
    .map((id) =>
      sources.find(
        (s) => s.sourceId === chunks.find((c) => c.chunkId === id)?.sourceId,
      ),
    )
    .filter(Boolean);
  const originals = docs.filter((s) => {
    const u = new URL(s.url);
    return (
      PRIMARY_DOMAINS.has(u.hostname) ||
      (u.hostname === "github.com" &&
        /^\/[^/]+\/[^/]+\/(blob|commit)\/[^/]+/.test(u.pathname))
    );
  });
  if (["api", "configuration", "version", "numeric"].includes(claim.kind))
    return (
      !!claim.version &&
      originals.some((s) =>
        (
          s.url +
          " " +
          s.excerpt +
          " " +
          (s.declaredVersion ?? "") +
          " " +
          (s.commit ?? "")
        )
          .toLowerCase()
          .includes(claim.version.toLowerCase()),
      )
    );
  if (claim.kind === "practice")
    return (
      originals.length > 0 ||
      new Set(docs.map((s) => new URL(s.url).hostname)).size >= 2
    );
  return true;
}
const contract = (shape, description) => z.object(shape).describe(description);
const claimSchema = z.object({
  claimId: z.string(),
  text: z.string().min(1),
  essential: z.boolean(),
  chunkIds: z.array(z.string()).min(1),
  status: z.enum(["supported", "missing", "conflicting"]),
  kind: z
    .enum(["concept", "api", "configuration", "version", "practice", "numeric"])
    .default("concept"),
  version: z.string().optional(),
  primaryEvidence: z.boolean().optional(),
});
const schemas = {
  goal: contract(
    {
      learning: z.boolean(),
      goal: z.string(),
      questions: z.array(z.string()).max(3),
    },
    "Return {learning:boolean,goal:string,questions:string[]}; ambiguous/non-learning goals require questions.",
  ),
  tag: contract(
    {
      primaryTagId: z.string(),
      secondaryTagIds: z.array(z.string()),
      score: z.number(),
      margin: z.number(),
      ambiguous: z.boolean(),
      questions: z.array(z.string()).max(3),
    },
    "Classify ONLY existing taxonomy leaves. Return {primaryTagId,secondaryTagIds,score:0..1,margin:0..1,ambiguous,questions}. Ambiguous goals and generic category require explicit user confirmation; a model score does not override ambiguity.",
  ),
  research: contract(
    {
      teachingPlan: teachingPlan.optional(),
      actions: z
        .array(
          z.object({
            tool: z.enum([
              "search_web",
              "fetch_page",
              "read_github",
              "read_skill_resource",
            ]),
            input: z.record(z.string(), z.unknown()),
          }),
        )
        .max(12),
      questions: z.array(z.string()).min(1),
    },
    "Return {actions:[{tool,input}],questions:string[]}. Use skill research methods and resources; actions call real registered tools.",
  ),
  evidence: contract(
    { claims: z.array(claimSchema).min(1), gaps: z.array(z.string()) },
    'Return {claims:[{claimId,text,essential,chunkIds,status:"supported"|"missing"|"conflicting",kind:"concept"|"api"|"configuration"|"version"|"practice"|"numeric",version?,primaryEvidence?}],gaps:[]}. Claims must quote original body facts; every essential learning question must be covered. APIs/configuration/version/numeric claims require version and original official/repository evidence. Mark unresolved gaps.',
  ),
  outline: contract(
    {
      title: z.string().min(1),
      sections: z
        .array(
          z.object({
            sectionId: z.string(),
            title: z.string(),
            claimIds: z.array(z.string()).min(1),
          }),
        )
        .min(1)
        .max(16),
    },
    "Return {title,sections:[{sectionId,title,claimIds}]}; cover every essential claim; evidence-driven teaching outline.",
  ),
  write: contract(
    {
      markdown: z.string().min(20),
      claimMap: z
        .array(
          z.object({
            paragraph: z.string().min(1),
            claimId: z.string(),
            chunkIds: z.array(z.string()).min(1),
          }),
        )
        .min(1),
    },
    "Return {markdown,claimMap:[{paragraph,claimId,chunkIds}]}. Write ONLY the current section: cover ALL scope.requiredClaimIds substantively, not the entire global learning goal. Other chapters cover other claims. Explain this section sufficiently to teach its assigned concepts (definitions, mechanism, a grounded concrete example when evidence allows, boundaries, self-test with answer), without inventing details or padding. STRICT MAPPING: EVERY non-heading Markdown block requires a claimMap entry whose paragraph contains the ENTIRE exact block text, including self-test QUESTIONS, answer paragraphs, source/reference lines, lists, tables, blockquotes and code blocks. A short substring is NOT enough. Separate blocks with a blank line and map each complete block (or a contiguous exact span containing multiple whole blocks) to supported claimId and original chunkIds. Heading-only lines are exempt. Include source link in mapped prose instead of an unmapped references footer. Source metadata and questions must map to the supported claim they reference. Avoid standalone non-factual filler blocks. Repair errors identify paragraph number and text: repair those exact blocks and regenerate the complete claimMap after every rewrite. Cite only provided source URLs; never invent facts or executed tests.",
  ),
  review: contract(
    {
      passed: z.boolean(),
      findings: z.array(
        z.object({
          severity: z.enum(["blocker", "warning"]),
          reason: z.string(),
        }),
      ),
    },
    'Return {passed,findings:[{severity:"blocker"|"warning",reason}]}. This is SECTION review: evaluate only scope.requiredClaimIds and the assigned section goal; the overall goal is context, not a demand that each chapter cover the entire material. Other chapters cover other claims. All section claim original chunks are provided, including claims omitted from the draft: flag those omissions within this section. Independently compare every paragraph, self-test and answer with ORIGINAL evidence. Reject unsupported inference, unexplained terms or invented execution. All non-heading blocks require full exact paragraph mappings, including questions and source lines. Respect Skill/memory constraints. Do not request unrelated chapters or evidence for claims outside this section.',
  ),
};
schemas.final_review = contract(
  {
    passed: z.boolean(),
    findings: z.array(
      z.object({
        severity: z.enum(["blocker", "warning"]),
        reason: z.string(),
      }),
    ),
  },
  'Return {passed,findings:[{severity:"blocker"|"warning",reason}]}. This is FINAL MATERIAL review: assess coverage of the entire learning goal and all essential claims across the combined chapters, grounding every paragraph in supplied original chunks. Check consistency, no omitted essential topics, complete paragraph mappings including self-tests/answers/source lines, source support, teaching quality and memory rules. For scope.kind material_page, check only pageClaimIds against its supplied original chunks; global essential coverage is separately checked deterministically across the full material. Never demand evidence outside the specified review scope.',
);
async function atomic(path, value) {
  const temp = path + "." + randomUUID() + ".tmp";
  await writeFile(temp, JSON.stringify(value, null, 2));
  await rename(temp, path);
}
function deterministic(draft, claims, chunks, sources) {
  const problems = [];
  const claimBy = new Map(claims.map((c) => [c.claimId, c])),
    chunkBy = new Map(chunks.map((c) => [c.chunkId, c]));
  for (const map of draft.claimMap ?? []) {
    const c = claimBy.get(map.claimId);
    if (
      !c ||
      c.status !== "supported" ||
      !draft.markdown.includes(map.paragraph) ||
      map.chunkIds.some((id) => !chunkBy.has(id) || !c.chunkIds.includes(id))
    )
      problems.push("Invalid paragraph/claim/chunk mapping");
  }
  for (const [paragraphIndex, p] of draft.markdown
    .split(/\n\s*\n/)
    .map((p) =>
      p
        .split("\n")
        .filter((line) => !/^\s*#{1,6}\s/.test(line))
        .join("\n")
        .trim(),
    )
    .filter(Boolean)
    .entries()) {
    if (!draft.claimMap.some((m) => m.paragraph.includes(p.trim())))
      problems.push(
        `段落 ${paragraphIndex + 1} 未完整映射（第 ${draft.markdown.slice(0, draft.markdown.indexOf(p)).split("\n").length} 行起）：${JSON.stringify(p.slice(0, 240))}。claimMap.paragraph 必须包含该段完整原文，题干、答案、来源行也不能省略；请提供对应 claimId/chunkIds。`,
      );
  }
  return [...problems, ...validateMarkdown(draft, sources)];
}

function validateMarkdown(draft, sources) {
  const problems = [];
  const urls = [...draft.markdown.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map(
    (m) => m[1],
  );
  if (!urls.length || urls.some((u) => !sources.some((s) => s.url === u)))
    problems.push("Missing or unknown source citation");
  if ((draft.markdown.match(/^```/gm) ?? []).length % 2)
    problems.push("Unclosed code fence");
  if (/<script|javascript:|data:text\/html|<iframe/i.test(draft.markdown))
    problems.push("Unsafe Markdown");
  if (/实测通过|测试通过|tested successfully/i.test(draft.markdown))
    problems.push("Unverified execution claim");
  return problems;
}

export async function runExplore(
  input,
  { host, signal, progress = () => {}, store: providedStore } = {},
) {
  if (!input.sessionId || !input.modelId || !input.text?.trim())
    throw Error("sessionId, modelId and text required");
  signal?.throwIfAborted();
  const profile = profileSchema.parse(input.learningProfile ?? {});
  if (!profile.prompt) delete profile.prompt;
  const policy = sourcePolicy(profile);
  const store = providedStore ?? createStore(input);
  let workflow = await store.loadWorkflow();
  let def = workflow.compiled;
  const root = join(input.libraryRoot, ".tiker/explore");
  await mkdir(root, { recursive: true });
  const saver = new SQLiteSaver(join(root, "state.sqlite"));
  const sessionKey = hash(input.sessionId);
  const previous = saver.read("sessions", sessionKey);
  if (
    input.turnId &&
    previous?.turnId === input.turnId &&
    previous.result?.status === "ready"
  ) {
    saver.close();
    return previous.result;
  }
  if (previous && previous.status !== "ready" && previous.workflowSnapshot) {
    workflow = previous.workflowSnapshot;
    def = workflow.compiled;
  }
  const documentRequest =
    input.output === "study_document" && workflow.text === workflow.initial;
  const continuing = previous && previous.status !== "ready";
  const runId = continuing ? previous.runId : randomUUID();
  saver.db.prepare("INSERT OR REPLACE INTO active_runs VALUES(?,?)").run(runId,Date.now()+24*3600000);
  const dir = join(root, "runs", runId);
  await mkdir(join(dir, "sources"), { recursive: true });
  await mkdir(join(dir, "drafts"), { recursive: true });
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("探知已达到工作流时间上限，可继续执行")),
    (workflow.initial &&
    workflow.text === workflow.initial &&
    def.budgets.active_minutes === 20
      ? 60
      : Math.min(def.budgets.active_minutes ?? 60, 60)) * 60000,
  );
  const activeSignal = controller.signal;
  let state = continuing
    ? previous.state
    : {
        goal: "",
        answers: [],
        sources: [],
        chunks: [],
        claims: [],
        sections: [],
        drafts: [],
        sectionIndex: 0,
        rewrites: 0,
        rounds: 0,
        calls: 0,
        fetches: 0,
        searches: 0,
        gates: {},
        skillIds: [],
        status: "running",
      };
  state = {
    ...state,
    status: "running",
    questions: [],
    answers: [
      ...(input.turnId && previous?.turnId === input.turnId
        ? state.answers.slice(0, -1)
        : state.answers),
      { text: input.text, messages: input.messages ?? [] },
    ],
    sourceUrls: [
      ...new Set([
        ...(state.sourceUrls ?? []),
        ...(input.sourceUrls ?? []),
        ...Array.from(
          [
            input.text,
            ...(input.messages ?? [])
              .filter((m) => m.role === "user")
              .map((m) => m.text),
          ]
            .join(" ")
            .matchAll(/https?:\/\/[^\s<>）)\]，。]+/g),
          (m) => m[0],
        ),
      ]),
    ],
    previousFiles: input.previousFiles ?? state.previousFiles ?? [],
    workflowHash: workflow.hash,
    runId,
  };
  if (continuing) {
    state.attempts = [
      ...(state.attempts ?? []),
      {
        calls: state.calls,
        fetches: state.fetches,
        searches: state.searches,
        rounds: state.rounds,
        at: new Date().toISOString(),
      },
    ];
    state.calls = 0;
    state.tokens = 0;
    state.fetches = 0;
    state.searches = 0;
    state.rounds = 0;
    state.rewrites = 0;
    state.stagnant = 0;
  }
  const changed =
    continuing &&
    (hash(state.learningProfile ?? {}) !== hash(profile) ||
      (previous.cursor !== "evidence" &&
        state.activeModelId &&
        state.activeModelId !== input.modelId));
  if (changed) {
    state.structuredOnly = false;
    state.sources = state.sources.filter(
      (s) => policy.allows(s.url) && policy.allows(s.requestedUrl),
    );
    state.chunks = state.chunks.filter((c) =>
      state.sources.some((s) => s.sourceId === c.sourceId),
    );
    Object.assign(state, {
      gates: {},
      pendingReplan: false,
      claims: [],
      sections: [],
      drafts: [],
      skillIds: [],
      teachingPlan: undefined,
      actions: [],
      questions: [],
      reply: undefined,
    });
  }
  state.learningProfile = profile;
  if (!continuing) state.planVersion = 0;
  const followup =
    !continuing &&
    previous?.status === "ready" &&
    /^(换个例子|出题考我|这部分没看懂)[。？！!?]*$/.test(input.text.trim());
  if (followup && previous.state?.sources?.length) {
    const allowed = previous.state.sources.filter(
      (src) =>
        policy.allows(src.url) &&
        policy.allows(src.requestedUrl) &&
        (!state.sourceUrls.length ||
          src.requestedUrls.some((url) => state.sourceUrls.includes(url))),
    );
    const ids = new Set(allowed.map((src) => src.sourceId));
    const reusable = previous.state.chunks.filter((chunk) =>
      ids.has(chunk.sourceId),
    );
    if (
      reusable.length &&
      state.sourceUrls.every((url) =>
        allowed.some((s) => s.requestedUrls.includes(url)),
      )
    ) {
      state.sources = allowed;
      state.chunks = reusable;
      state.reuse = true;
      state.previousGoal = previous.state.goal;
    }
  }
  const start =
    continuing && !changed ? (previous.cursor ?? def.entry) : def.entry;

  let writingBatch;
  const model = new SceneRunner({
    modelId: input.modelId,
    host: (method, params, signal) =>
      requestModel(
        () =>
          host(
            method,
            writingBatch ? { ...params, writingBatch } : params,
            signal,
          ),
        signal,
        async (seconds, attempt, message) => {
          await emit(
            "model_retry",
            "warning",
            message + " · " + seconds + " 秒后第 " + attempt + " 次重试",
          );
          consumeCall();
        },
        undefined,
        Boolean(writingBatch),
      ),
    signal: activeSignal,
    account: (tokens) => {
      state.tokens = (state.tokens ?? 0) + tokens;
      if (state.tokens > 250000) throw Error("Token budget exhausted");
    },
    consume: consumeCall,
    onRecovery: (detail) => emit("model_retry", "running", detail),
  });
  function consumeCall() {
    if (++state.calls > Math.min(def.budgets.model_calls ?? 60, 60))
      throw Error("Model call budget exhausted");
  }
  // Checkpoints persist skill IDs, never live tool instances or abort signals.
  let tools;
  const currentTools = () =>
    (tools ??= createTools({
      host,
      store,
      skillIds: state.skillIds,
      signal: activeSignal,
      getState: () => state,
      checkMaterial: (draft) =>
        deterministic(draft, state.claims, state.chunks, state.sources),
    }));

  const emit = async (label, s = "running", detail = "", id = randomUUID()) => {
    activeSignal.throwIfAborted();
    const labels = {
      model_retry: "模型重试",
      reuse: "复用学习资料",
      execution_mode: "工具调用方式",
      plan: "学习计划",
      revision: "调整学习计划",
      objective: "学习目标",
      chapters: "学习路线",
      get_evidence: "查阅原始证据",
      read_skill_resource: "读取学习方法",
      load_context: "读取学习配置",
      goal: "确认学习目标",
      tag: "匹配知识类型",
      skills: "读取学习 Skill",
      research_plan: "规划资料检索",
      research: "检索原始资料",
      evidence: "核对证据",
      outline: "规划学习章节",
      memory: "读取学习记忆",
      write: "编写章节",
      review: "复核章节",
      section_next: "推进学习章节",
      integrate: "整理学习材料",
      final_check: "最终证据复核",
      publish: "保存已核验材料",
      remember: "保存纠错经验",
      done: "学习材料已完成",
      search_web: "检索资料",
      fetch_page: "读取原文",
      read_github: "读取 GitHub 原文",
      load_skill: "读取学习 Skill",
      source_unavailable: "来源暂不可读",
      research_channel: "检索渠道状态",
      memory_pending: "经验保存待重试",
      ask_goal: "等待目标补充",
      ask_tag: "等待类别确认",
      await_sources: "等待来源补充",
      await_skill: "等待 Skill 配置",
    };
    const event = {
      id,
      label: labels[label] ?? "执行学习步骤",
      state: s === "failed" ? "warning" : s,
      detail,
    };
    if (!documentRequest) progress(event);
    if(saver.cacheEnabled)await recordActivity(dir,event);
  };
  const ask = async (stage, context) => {
    context = {
      ...context,
      learningProfile: profile,
      teachingPlan: state.teachingPlan,
      learningGuidance: guidance[stage],
      specifiedSources: state.sourceUrls,
      previousGoal: state.previousGoal,
      currentRequest: input.text,
    };

    if (["research", "outline"].includes(stage))
      context = { ...context, chunks: [] };
    if (["write", "review"].includes(stage) && context.draft) {
      const ids = new Set([
        ...context.draft.claimMap.flatMap((m) => m.chunkIds),
        ...(context.claims ?? []).flatMap((c) => c.chunkIds),
      ]);
      context = {
        ...context,
        chunks: context.chunks.filter((c) => ids.has(c.chunkId)),
      };
    }
    if (stage === "evidence") {
      const single =
        context.questions.length <= 4 &&
        Buffer.byteLength(JSON.stringify(context)) <= 150000;
      const pages = [];
      let page = [],
        bytes = 0;
      for (const chunk of context.chunks) {
        const size = Buffer.byteLength(JSON.stringify(chunk));
        if (bytes + size > 70000 && page.length) {
          pages.push(page);
          page = [];
          bytes = 0;
        }
        page.push(chunk);
        bytes += size;
      }
      if (page.length) pages.push(page);
      const groups = [];
      for (let i = 0; i < Math.max(context.questions.length, 1); i += 4)
        groups.push(context.questions.slice(i, i + 4));
      const jobs = single
        ? [context]
        : evidenceJobs(pages, groups).map((part) => ({
            ...context,
            ...part,
            claims: [],
            totalEvidencePages: pages.length,
          }));
      const check = async (job, detail, depth = 0) => {
        activeSignal.throwIfAborted();
        const key =
          runId + ":evidence:" + hash({ workflow: workflow.hash, job });
        const id = randomUUID();
        const cached = saver.read("tool_cache", key);
        if (cached) {
          await emit("evidence", "done", "复用已核对结果 · " + detail, id);
          return [cached];
        }
        await emit("evidence", "running", detail, id);
        try {
          const result = await model.json(stage, job, schemas[stage]);
          activeSignal.throwIfAborted();
          const ids = new Set(job.chunks.map((c) => c.chunkId));
          if (
            result.claims.every((c) => c.chunkIds.every((cid) => ids.has(cid)))
          )
            saver.save("tool_cache",key,result,"evidence");
          await emit("evidence", "done", detail, id);
          return [result];
        } catch (error) {
          activeSignal.throwIfAborted();
          if (capacityError(error) && depth < 3) {
            const parts = splitEvidence(job);
            if (parts.length) {
              await emit(
                "evidence",
                "running",
                detail + " · 缩小分组继续核对",
                id,
              );
              const completed = [];
              for (const [i, part] of parts.entries())
                completed.push(
                  ...(await check(part, detail + "." + (i + 1), depth + 1)),
                );
              await emit("evidence", "done", detail, id);
              return completed;
            }
          }
          await emit("evidence", "warning", detail, id);
          throw error;
        }
      };
      const results = (
        await inPairs(
          jobs,
          (job, i) => check(job, "证据分组 " + (i + 1) + "/" + jobs.length),
          capacityError,
        )
      ).flat();
      if (single && results.length === 1) return results[0];
      const claims = [],
        gaps = [];
      for (const result of results) {
        gaps.push(...result.gaps);
        for (const claim of result.claims) {
          const existing = claims.find(
            (c) =>
              c.text === claim.text &&
              c.status === claim.status &&
              c.kind === claim.kind &&
              c.version === claim.version,
          );
          if (existing)
            existing.chunkIds = [
              ...new Set([...existing.chunkIds, ...claim.chunkIds]),
            ];
          else
            claims.push({
              ...claim,
              claimId:
                "claim-" +
                hash([
                  claim.text,
                  claim.status,
                  claim.kind,
                  claim.version,
                ]).slice(0, 16),
            });
        }
      }
      return { claims, gaps: [...new Set(gaps)] };
    }
    if (
      stage === "final_review" &&
      Buffer.byteLength(JSON.stringify(context)) > 150000
    ) {
      const results = [];
      for (const draft of state.drafts) {
        const ids = new Set(draft.claimMap.flatMap((m) => m.chunkIds));
        results.push(
          await model.json(
            stage,
            {
              ...context,
              draft,
              scope: {
                kind: "material_page",
                sectionId: draft.sectionId,
                pageClaimIds: [
                  ...new Set(draft.claimMap.map((m) => m.claimId)),
                ],
              },
              materialCoverage: {
                checkedDeterministicallyAcrossAllSections: true,
                essentialClaimIds: state.claims
                  .filter((c) => c.essential)
                  .map((c) => c.claimId),
              },
              claims: state.claims.filter((c) =>
                draft.claimMap.some((m) => m.claimId === c.claimId),
              ),
              questions: state.claims
                .filter((c) =>
                  draft.claimMap.some((m) => m.claimId === c.claimId),
                )
                .map((c) => c.text),
              chunks: state.chunks.filter((c) => ids.has(c.chunkId)),
            },
            schemas[stage],
          ),
        );
      }
      return {
        passed: results.every((r) => r.passed),
        findings: results.flatMap((r) => r.findings),
      };
    }
    if (
      stage === "research" &&
      !state.reuse &&
      !state.sourceUrls.length &&
      !state.structuredOnly
    ) {
      let used = false;
      const discover = capability(
        async ({ query }) => {
          used = true;
          const [request] = policy.actions(
            [{ tool: "search_web", input: { query } }],
            state.goal,
            state.rounds + 1,
          );
          const hits = await callTool("search_web", request.input);
          return (Array.isArray(hits) ? hits : (hits.results ?? []))
            .filter((item) => policy.allows(item.url))
            .slice(0, 5)
            .map(({ title, url }) => ({ title, url }));
        },
        {
          name: "discover_sources",
          description:
            "可先检索候选网址，再返回调研计划，使用 fetch_page 读取所选原文。检索摘要不是证据。",
          schema: z.object({ query: z.string().min(1).max(400) }),
        },
      );
      try {
        return await model.json(stage, context, schemas[stage], [
          discover.definition,
        ]);
      } catch (error) {
        if (
          used ||
          (!capacityError(error) && !/HTTP (400|422)\b/.test(error.message))
        )
          throw error;
        state.structuredOnly = true;
        await emit(
          "execution_mode",
          "warning",
          capacityError(error)
            ? "缩小请求后继续调研"
            : "此端点未接受原生工具，改用结构化调研计划。",
        );
      }
    }
    return model.json(stage, context, schemas[stage]);
  };
  const memory = async () => {
    const m = await store.readMemory([
      state.primaryTagId,
      ...(state.secondaryTagIds ?? []),
    ]);
    if (Buffer.byteLength(m.text) > 65536 || m.text.length > 32000)
      throw Error(
        "Applicable memory exceeds model context budget; organize memory before continuing",
      );
    state.memory = m;
    return m;
  };
  const context = () => ({
    goal: state.goal,
    answers: state.answers,
    taxonomy: state.taxonomy,
    tagId: state.primaryTagId,
    skills: state.loadedSkills,
    instructions: state.nodeInstructions,
    memory: state.memory,
    chunks: state.chunks,
    sources: state.sources.map(
      ({ sourceId, title, url, originUrl, declaredVersion, commit }) => ({
        sourceId,
        title,
        url,
        originUrl,
        declaredVersion,
        commit,
      }),
    ),
    previousMaterial: state.previousFiles.map(({ name, title, markdown }) => ({
      name,
      title,
      markdown,
    })),
    skillResources: state.loadedResources ?? [],
    claims: state.claims,
    questions: state.researchQuestions,
    gaps: state.gaps,
  });
  const callTool = async (name, args) => {
    activeSignal.throwIfAborted();
    if (
      ["fetch_page", "read_github"].includes(name) &&
      ++state.fetches > Math.min(def.budgets.fetch_pages ?? 36, 36)
    )
      throw Error("Fetch budget exhausted");
    if (
      name === "search_web" &&
      ++state.searches >
        Math.min(
          (def.budgets.searches_per_round ?? 6) *
            (def.budgets.research_rounds ?? 3),
          18,
        )
    )
      throw Error("Search budget exhausted");
    const key =
      runId +
      ":" +
      hash({
        runId,
        attempt: ["search_web", "fetch_page", "read_github"].includes(name)
          ? (state.attempts?.length ?? 0)
          : 0,
        name,
        args,
      });
    const id = randomUUID();
    const detail = args.url
      ? new URL(args.url).hostname
      : String(args.skillId ?? args.query ?? "").slice(0, 300);
    await emit(name, "running", detail, id);
    try {
      let result = saver.read("tool_cache", key);
      const cached = result !== undefined;
      if (result === undefined) {
        result = await currentTools()
          .get(name)
          .invoke(args, { signal: activeSignal });
        activeSignal.throwIfAborted();
        saver.save("tool_cache",key,result,name==="search_web"?"search":["fetch_page","read_github"].includes(name)?"page":"tool");
      }
      await emit(
        name,
        "done",
        cached ? "复用已有资料 · " + detail : detail,
        id,
      );
      return result;
    } catch (error) {
      await emit(name, "warning", detail, id);
      throw error;
    }
  };
  const visited = new Set();
  const fetchSource = async (url, originUrl = url, depth = 0) => {
    if (
      visited.has(url) ||
      depth > 3 ||
      state.fetches >= Math.min(def.budgets.fetch_pages ?? 36, 36)
    )
      return;
    if (!policy.allows(url)) {
      await emit("source_unavailable", "warning", "已跳过不在允许范围内的资料");
      return;
    }
    visited.add(url);
    const existing = state.sources.find((s) => s.requestedUrl === url);
    if (existing) {
      if (!existing.requestedUrls.includes(originUrl))
        existing.requestedUrls.push(originUrl);
      return;
    }
    try {
      const page = await callTool(
        new URL(url).hostname === "github.com" ? "read_github" : "fetch_page",
        { url, query: state.goal, scoped: policy.restricted },
      );
      if (!policy.allows(page.url ?? url)) throw Error("跳转来源超出学习范围");
      const body = page.body ?? page.excerpt ?? "";
      const readable =
        body.trim().length >= 100 &&
        !page.truncated &&
        !(
          page.notice &&
          /paywall|login|preview only|仅摘要|登录|付费/i.test(page.notice)
        );
      if (readable) {
        if (Buffer.byteLength(body) > 524288)
          throw Error("Source body exceeds safe artifact budget");
        const contentHash = hash(body),
          duplicate = state.sources.find((s) => s.contentHash === contentHash);
        if (duplicate) {
          for (const u of [url, originUrl])
            if (!duplicate.requestedUrls.includes(u))
              duplicate.requestedUrls.push(u);
        } else {
          const sourceId = "source-" + hash(url).slice(0, 16);
          const source = {
            sourceId,
            title: page.title ?? url,
            url: page.url ?? url,
            requestedUrl: url,
            requestedUrls: [...new Set([url, originUrl])],
            excerpt: body,
            originUrl,
            contentHash,
            retrievedAt: new Date().toISOString(),
            links: page.links ?? [],
            declaredVersion: page.version ?? page.declaredVersion,
            commit: page.commit,
          };
          state.sources.push(source);
          await atomic(join(dir, "sources", sourceId + ".json"), source);
          for (let offset = 0; offset < body.length; offset += 4000) {
            const text = body.slice(offset, offset + 4000);
            state.chunks.push({
              chunkId: `${sourceId}-${offset}`,
              sourceId,
              text,
              start: offset,
              end: offset + text.length,
              hash: hash(text),
            });
          }
        }
      } else if (page.notice?.includes("仅摘要")) throw Error(page.notice);
      else state.gaps = [...(state.gaps ?? []), `正文不可读: ${url}`];
      // Follow public document links for navigation-only entries; do not replace a specified root with unrelated search results.
      if (
        depth < (documentRequest ? 1 : 3) &&
        (!readable ||
          (!documentRequest && state.sourceUrls.includes(originUrl)))
      ) {
        for (const link of (page.links ?? []).slice(
          0,
          documentRequest ? 2 : 8,
        )) {
          const raw = typeof link === "string" ? link : link.url;
          if (!raw) continue;
          try {
            const next = new URL(raw, page.url ?? url);
            if (
              !["http:", "https:"].includes(next.protocol) ||
              next.origin !== new URL(originUrl).origin ||
              (next.hash && next.pathname === new URL(url).pathname)
            )
              continue;
            next.hash = "";
            await fetchSource(next.href, originUrl, depth + 1);
          } catch (error) {
            if (activeSignal.aborted) throw error;
          }
        }
      }
    } catch (error) {
      if (activeSignal.aborted) throw error;
      state.gaps = [...(state.gaps ?? []), `${url}: ${error.message}`];
      await emit("source_unavailable", "failed", `${url}: ${error.message}`);
    }
  };

  const replan = async () => {
    state.pendingReplan = true;
    await planResearch();
    delete state.pendingReplan;
  };
  const planResearch = async () => {
    // Replanning needs the unresolved gaps, not a duplicate copy of every
    // claim. Keep the complete ledger in state for evidence and review.
    const research = context();
    if (research.gaps?.length) research.claims = [];
    const r = await ask("research", research);
    state.actions = r.actions;
    state.researchQuestions = r.questions;
    const plan = r.teachingPlan;
    state.teachingPlan = plan ?? state.teachingPlan;
    const revision = state.planVersion ?? 0;
    state.planVersion = revision + 1;
    const summary = plan
      ? [
          plan.revision,
          ...plan.objectives.map((o) => o.skill + " · " + o.check),
          "重点：" + plan.focus,
          "难点：" + plan.difficulty,
          "示例：" + plan.example,
          "资料：" + plan.sourceReason,
        ]
      : r.questions;
    await emit(
      revision ? "revision" : "plan",
      "done",
      summary.filter(Boolean).join("\n"),
    );
  };
  const handlers = {
    load_context: async () => {
      state.taxonomy = await store.getTaxonomy();
      await memory();
      return "loaded";
    },
    classify_goal: async () => {
      const result = await ask("goal", {
        text: input.text,
        answers: state.answers,
        topic: input.topic,
        instructions: state.nodeInstructions,
      });
      state.goal = result.goal;
      if (result.learning) await emit("objective", "done", state.goal);
      state.questions = result.questions;
      state.gates.goal = result.learning && !!result.goal.trim();
      return state.gates.goal ? "learning" : "needs_goal";
    },
    match_tag: async (node) => {
      const r = await ask("tag", {
        goal: state.goal,
        answers: state.answers,
        taxonomy: state.taxonomy,
      });
      const known = state.taxonomy.some((t) => t.id === r.primaryTagId);
      const generic =
        r.primaryTagId === "general.technical-learning" &&
        !state.answers.some((a) =>
          /确认|同意|general\.technical-learning/.test(a.text),
        );
      if (
        !known ||
        generic ||
        r.ambiguous ||
        r.score < (node.params?.auto_score_min ?? 0.8) ||
        r.margin < (node.params?.auto_margin_min ?? 0.15)
      ) {
        state.questions = r.questions.length
          ? r.questions
          : ["请确认学习目标和主类别"];
        return "ambiguous";
      }
      state.primaryTagId = r.primaryTagId;
      state.secondaryTagIds = r.secondaryTagIds.filter((id) =>
        state.taxonomy.some((t) => t.id === id),
      );
      state.gates.tag = true;
      return "confirmed";
    },
    resolve_skills: async () => {
      try {
        let selected = await store.resolveSkills([
          state.primaryTagId,
          ...state.secondaryTagIds,
        ]);
        const counts = {};
        selected = selected.filter((skill) => {
          const max = def.policies.skill_selection[skill.kind + "_max"] ?? 1;
          counts[skill.kind] = (counts[skill.kind] ?? 0) + 1;
          return counts[skill.kind] <= max;
        });
        if (!selected.some((s) => s.kind === "domain"))
          throw Error("Workflow disables all domain Skills");
        state.skillIds = selected.map((s) => s.id);
        state.skillVersions = selected;
        tools = undefined;
        state.loadedSkills = [];
        for (const skillId of state.skillIds)
          state.loadedSkills.push(await callTool("load_skill", { skillId }));
        state.gates.skills = state.skillIds.length > 0;
        return state.gates.skills ? "resolved" : "unavailable";
      } catch (error) {
        state.questions = [`学习 Skill 不可用：${error.message}`];
        return "unavailable";
      }
    },
    await_user: async () => {
      state.status = state.gates.tag ? "needs_sources" : "clarify";
      state.reply = (
        state.questions?.length
          ? state.questions
          : (state.gaps ?? ["请补充可读取的原始来源或明确缩小目标"])
      ).join("\n");
      return "paused";
    },
    plan_research: async () => {
      await planResearch();
      return "planned";
    },
    execute_research: async () => {
      if (++state.rounds > Math.min(def.budgets.research_rounds ?? 3, 3)) {
        state.gaps = ["研究预算已耗尽，请提供原始正文"];
        return "researched";
      }
      if (state.reuse) {
        for (const source of state.sources)
          await atomic(join(dir, "sources", source.sourceId + ".json"), source);
        await emit(
          "reuse",
          "done",
          "沿用本会话 " + state.sources.length + " 个来源，重新核对证据",
        );
        state.reuse = false;
        return "researched";
      }
      state.previousGaps = state.gaps ?? [];
      state.gaps = [];
      if (state.sourceUrls.length) {
        await inPairs(state.sourceUrls, (url) => fetchSource(url));
      } else {
        const actions = [];
        if (
          state.skillIds.includes("general-learning") &&
          !Object.values(profile).some(Boolean) &&
          !state.teachingPlan
        )
          for (const [channel, domains] of [
            ["official", undefined],
            ["juejin", ["juejin.cn"]],
            ["github", ["github.com"]],
            ["baidu", undefined],
            ["toutiao", ["toutiao.com"]],
          ])
            actions.push({
              tool: "search_web",
              input: {
                query: state.goal + " " + (state.previousGaps ?? []).join(" "),
                channel,
                domains,
                limit: 3,
              },
            });
        actions.push(
          ...policy.actions(state.actions ?? [], state.goal, state.rounds),
        );
        if (!actions.length)
          actions.push({
            tool: "search_web",
            input: { query: state.goal + " official documentation", limit: 5 },
          });
        for (const action of actions.slice(
          0,
          Math.min(def.budgets.searches_per_round ?? 6, 6),
        )) {
          try {
            if (action.tool === "search_web") {
              const searchResponse = await callTool(action.tool, action.input);
              const found = Array.isArray(searchResponse)
                ? searchResponse
                : (searchResponse.results ?? []);
              if (!Array.isArray(searchResponse)) {
                state.searchProviders = [
                  ...(state.searchProviders ?? []),
                  {
                    requestedChannel: searchResponse.requestedChannel,
                    actualProvider: searchResponse.actualProvider,
                    degraded: searchResponse.degraded,
                    reason: searchResponse.reason,
                  },
                ];
                if (searchResponse.degraded)
                  await emit(
                    "research_channel",
                    "warning",
                    searchResponse.reason ?? "当前检索渠道通过可用引擎降级查询",
                  );
              }
              const remaining =
                Math.min(def.budgets.readable_sources ?? 20, 20) -
                state.sources.length;
              await inPairs(
                found
                  .filter((item) => policy.allows(item.url))
                  .slice(0, Math.max(0, Math.min(3, remaining))),
                (item) => fetchSource(item.url),
              );
            } else if (["fetch_page", "read_github"].includes(action.tool))
              await fetchSource(action.input.url);
            else if (action.tool === "read_skill_resource") {
              const text = await callTool(action.tool, action.input);
              state.loadedResources = [
                ...(state.loadedResources ?? []),
                { ...action.input, text },
              ];
            }
          } catch (error) {
            if (activeSignal.aborted) throw error;
            await emit("research_channel", "failed", error.message);
          }
        }
      }
      return "researched";
    },
    assess_evidence: async () => {
      // Older checkpoints have no substep marker. Recover only the known
      // post-assessment interruption with the same source selection.
      const legacyReplan =
        previous?.status === "interrupted" &&
        state.interruption?.includes(
          "Cannot read properties of undefined (reading 'get')",
        ) &&
        state.evidenceSize === state.chunks.length &&
        state.gaps?.length;
      if (
        !changed &&
        !state.sourceUrls.length &&
        (state.pendingReplan || legacyReplan)
      ) {
        state.questions = state.gaps;
        delete state.interruption;
        await replan();
        return "retry_with_budget";
      }
      delete state.pendingReplan;
      delete state.interruption;
      const missing = state.sourceUrls.filter(
        (url) => !state.sources.some((s) => s.requestedUrls.includes(url)),
      );
      if (
        !state.chunks.length &&
        !missing.length &&
        state.rounds < Math.min(def.budgets.research_rounds ?? 3, 2) &&
        state.teachingPlan
      ) {
        state.gaps = [
          "尚未取得可读正文，调整关键词或资料类型，遵守原有站点约束",
        ];
        await replan();
        return "retry_with_budget";
      }
      if (!state.chunks.length || missing.length) {
        state.questions = [
          `需要可读取原文：${missing.join(", ") || state.goal}`,
        ];
        return "needs_input";
      }
      const r = await ask("evidence", context());
      const chunkIds = new Set(state.chunks.map((c) => c.chunkId));
      const invalid = r.claims.filter(
        (c) =>
          (c.essential || c.status === "supported") &&
          (c.status !== "supported" ||
            c.chunkIds.some((id) => !chunkIds.has(id)) ||
            !provenance(c, state.chunks, state.sources)),
      );
      const mappedSources = new Set(
        r.claims
          .filter((c) => c.status === "supported")
          .flatMap((c) => c.chunkIds)
          .map((id) => state.chunks.find((c) => c.chunkId === id)?.sourceId),
      );
      for (const rootUrl of state.sourceUrls)
        if (
          !state.sources.some(
            (source) =>
              source.requestedUrls.includes(rootUrl) &&
              mappedSources.has(source.sourceId),
          )
        )
          r.gaps.push("指定入口缺少与目标相关的原文证据：" + rootUrl);
      state.claims = r.claims;
      state.gaps = [
        ...r.gaps,
        ...invalid.map((c) => "缺少原始证据: " + c.text),
      ];
      await atomic(join(dir, "evidence.json"), {
        sources: state.sources,
        chunks: state.chunks,
        claims: state.claims,
        gaps: state.gaps,
      });
      const prior = state.evidenceSize ?? 0;
      state.stagnant =
        state.chunks.length > prior ? 0 : (state.stagnant ?? 0) + 1;
      state.evidenceSize = state.chunks.length;
      if (state.gaps.length) {
        if (state.stagnant >= 2) {
          state.questions = [
            "连续两轮没有新增证据，请补充资料或缩小目标。",
            ...state.gaps,
          ];
          return "needs_input";
        }
        state.questions = state.gaps;
        if (state.rounds < Math.min(def.budgets.research_rounds ?? 3, 3)) {
          await replan();
        }
        return state.rounds < Math.min(def.budgets.research_rounds ?? 3, 3)
          ? "retry_with_budget"
          : "needs_input";
      }
      state.gates.evidence = true;
      return "sufficient";
    },
    plan_sections: async () => {
      const r = await ask("outline", context());
      const ids = new Set(r.sections.flatMap((s) => s.claimIds));
      if (
        state.claims
          .filter((c) => c.essential)
          .some((c) => !ids.has(c.claimId)) ||
        r.sections.some((s) =>
          s.claimIds.some((id) => !state.claims.some((c) => c.claimId === id)),
        )
      )
        throw Error("Outline essential claim coverage incomplete");
      state.title = r.title;
      state.sections = r.sections;
      await emit(
        "chapters",
        "done",
        r.sections.map((section, i) => i + 1 + ". " + section.title).join("\n"),
      );
      state.sectionIndex = 0;
      state.drafts = [];
      return "planned";
    },
    reload_memory: async () => {
      await memory();
      state.gates.memory = true;
      return "loaded";
    },
    write_current_section: async () => {
      await memory();
      const section = state.sections[state.sectionIndex];
      const relevant = state.claims.filter((c) =>
        section.claimIds.includes(c.claimId),
      );
      const ids = new Set(relevant.flatMap((c) => c.chunkIds));
      const original = await callTool("get_evidence", { chunkIds: [...ids] });
      const draft = await ask("write", {
        ...context(),
        section,
        scope: {
          kind: "section",
          sectionId: section.sectionId,
          title: section.title,
          requiredClaimIds: section.claimIds,
        },
        materialPlan: state.sections.map((s) => ({
          sectionId: s.sectionId,
          title: s.title,
        })),
        questions: relevant.map((c) => c.text),
        claims: relevant,
        chunks: original.chunks,
        sources: original.sources,
        previousSections: state.drafts.map((d) => d.markdown.slice(0, 500)),
        repair: state.findings,
      });
      draft.sectionId = section.sectionId;
      draft.memoryRevision = state.memory.revision;
      state.drafts[state.sectionIndex] = draft;
      await atomic(
        join(dir, "drafts", hash(section.sectionId) + ".json"),
        draft,
      );
      progress({
        id: "draft",
        label: "编写中／待核验",
        state: "running",
        kind: "draft",
        detail: `已生成 ${draft.markdown.length} 字符，正在核对原始证据。`,
      });
      return "written";
    },
    review_current_section: async () => {
      const draft = state.drafts[state.sectionIndex];
      const section = state.sections[state.sectionIndex];
      const relevant = state.claims.filter((c) =>
        section.claimIds.includes(c.claimId),
      );
      const ids = new Set(relevant.flatMap((c) => c.chunkIds));
      const original = await callTool("get_evidence", { chunkIds: [...ids] });
      const problems = deterministic(
        draft,
        relevant,
        state.chunks,
        state.sources,
      );
      const mappedClaims = new Set(draft.claimMap.map((m) => m.claimId));
      for (const claimId of section.claimIds)
        if (!mappedClaims.has(claimId))
          problems.push(
            `当前章节缺少已分配知识点 ${claimId} 的正文与映射：${relevant.find((c) => c.claimId === claimId)?.text ?? claimId}；请仅补全本章节范围。`,
          );
      const review = await ask("review", {
        ...context(),
        scope: {
          kind: "section",
          sectionId: section.sectionId,
          title: section.title,
          requiredClaimIds: section.claimIds,
        },
        section,
        questions: relevant.map((c) => c.text),
        claims: relevant,
        chunks: original.chunks,
        sources: original.sources,
        draft,
        deterministicProblems: problems,
      });
      state.findings = [
        ...problems.map((reason) => ({ severity: "blocker", reason })),
        ...review.findings,
      ];
      if (
        !review.passed ||
        state.findings.some((f) => f.severity === "blocker")
      ) {
        state.pendingCorrections = problems;
        if (state.rewrites++ < Math.min(def.budgets.chapter_rewrites ?? 2, 2))
          return "rewrite_with_budget";
        state.questions = state.findings.map((f) => f.reason);
        return "needs_input";
      }
      draft.reviewed = true;
      if (state.pendingCorrections?.length) {
        state.confirmedCorrections = [
          ...(state.confirmedCorrections ?? []),
          ...state.pendingCorrections,
        ];
        state.pendingCorrections = [];
      }
      return "passed";
    },
    advance_section: async () => {
      state.sectionIndex++;
      state.rewrites = 0;
      state.findings = [];
      return state.sectionIndex < state.sections.length
        ? "more_sections"
        : "all_sections";
    },
    integrate_material: async () => {
      await memory();
      state.integrated = {
        markdown:
          "# " +
          state.title +
          "\n\n" +
          state.drafts.map((d) => d.markdown).join("\n\n"),
        claimMap: state.drafts.flatMap((d) => d.claimMap),
      };
      return "integrated";
    },
    final_check: async () => {
      await memory();
      const problems = deterministic(
        state.integrated,
        state.claims,
        state.chunks,
        state.sources,
      );
      const covered = new Set(state.integrated.claimMap.map((m) => m.claimId));
      if (state.claims.some((c) => c.essential && !covered.has(c.claimId)))
        problems.push("Essential coverage incomplete");
      if (state.drafts.some((d) => !d.reviewed))
        problems.push("Unreviewed section");
      if (
        !["goal", "tag", "skills", "memory", "evidence"].every(
          (g) => state.gates[g],
        )
      )
        problems.push("Missing mandatory gate");
      const mappedSourceIds = new Set(
        state.integrated.claimMap
          .flatMap((m) => m.chunkIds)
          .map((id) => state.chunks.find((c) => c.chunkId === id)?.sourceId),
      );
      for (const rootUrl of state.sourceUrls)
        if (
          !state.sources.some(
            (s) =>
              s.requestedUrls.includes(rootUrl) &&
              mappedSourceIds.has(s.sourceId),
          )
        )
          problems.push("指定入口没有已映射的相关证据：" + rootUrl);
      const review = await ask("final_review", {
        ...context(),
        scope: {
          kind: "material",
          requiredClaimIds: state.claims
            .filter((c) => c.essential)
            .map((c) => c.claimId),
        },
        draft: state.integrated,
        deterministicProblems: problems,
      });
      state.quality = {
        deterministic: problems,
        semantic: review,
        memoryRevision: state.memory.revision,
      };
      await atomic(join(dir, "review.json"), state.quality);
      if (
        problems.length ||
        !review.passed ||
        review.findings.some((f) => f.severity === "blocker")
      ) {
        state.questions = [
          ...problems,
          ...review.findings.map((f) => f.reason),
        ];
        return "needs_input";
      }
      state.gates.final = true;
      return "passed";
    },
    publish_material: async () => {
      if (!state.gates.final || !state.integrated?.markdown)
        throw Error("Publication gates incomplete");
      for (const skillId of state.skillIds) await store.loadSkill(skillId);
      const current = await store.readMemory([
        state.primaryTagId,
        ...state.secondaryTagIds,
      ]);
      if (current.revision !== state.quality.memoryRevision)
        throw Error("Memory changed after final review; resume to recheck");
      const receiptId = runId + ":" + hash(state.integrated);
      const receipt = saver.read("receipts", receiptId) ?? {
        id: receiptId,
        state: "prepared",
        runId,
        createdAt: new Date().toISOString(),
      };
      state.files = [
        {
          name: "learning-" + runId.slice(0, 8) + ".md",
          title: state.title,
          markdown: state.integrated.markdown,
        },
      ];
      await atomic(join(dir, "material.json"), {
        files: state.files,
        evidence: "evidence.json",
        receipt,
      });
      receipt.state = "prepared";
      saver.save("receipts", receiptId, receipt);
      state.receipt = receipt;
      state.status = "ready";
      state.reply = state.teachingPlan
        ? "学习材料已就绪。" +
          (state.sections.length > 1
            ? "建议从《" + state.sections[0].title + "》开始。"
            : "") +
          "\n\n学习后可以这样自测：\n" +
          state.teachingPlan.objectives.map((o) => "\n- " + o.check).join("") +
          "\n\n材料已核对来源，代码示例未执行。"
        : "材料已通过来源映射检查与语义复核；代码示例未执行。";
      return "published";
    },
    append_confirmed_memory: async () => {
      state.pendingMemory = [];
      for (const problem of [...new Set(state.confirmedCorrections ?? [])]) {
        const entry = {
          id: "review-" + hash(problem).slice(0, 20),
          tagIds: [state.primaryTagId],
          problem,
          rule: "在交付前强制检查并修复：" + problem,
          basis: "confirmed_review",
          evidenceRef: runId + "/review.json",
        };
        try {
          await store.appendMemory(entry);
        } catch (error) {
          state.pendingMemory.push(entry);
          await emit("memory_pending", "failed", error.message);
        }
      }
      if (state.pendingMemory.length) {
        state.reply += " 纠错经验保存待重试。";
        await atomic(join(dir, "memory-pending.json"), state.pendingMemory);
      }
      return "remembered";
    },
    end: async () => "done",
  };
  const nodes = new Map(def.nodes.map((n) => [n.id, n]));
  let lastMaintenance = Date.now();
  async function step(node) {
    if (!node || !handlers[node.type]) throw Error("Invalid learning action");
    activeSignal.throwIfAborted();
    if (Date.now() - lastMaintenance >= 30 * 60 * 1000) {
      saver.cacheEnabled = await spaceForCache(root);
      await pruneRuns({root, saver, maxBytes: state.storageMaxBytes, protectedRunIds: [runId]});
      lastMaintenance = Date.now();
    }
    for (const id of state.skillIds)
      if (node.type !== "resolve_skills") {
        const current = await store.loadSkill(id);
        if (
          state.skillVersions?.find((s) => s.id === id)?.hash !== current.hash
        )
          throw Error("Skill version changed during run: " + id);
      }
    const activityId = node.id + ":" + randomUUID();
    await emit(node.id, "running", "", activityId);
    if (node.instructions) {
      state.nodeInstructions = def.instructions?.[node.instructions];
    }
    const outcome = await handlers[node.type](node);
    state.outcome = outcome;
    const edges = def.edges.filter((e) => e.from === node.id);
    const edge = edges.find((e) => !e.when || e.when === outcome);
    if (node.type === "await_user") {
      state.cursor = node.id;
    } else state.cursor = edge?.to;
    state.activeModelId = input.modelId;
    await atomic(join(dir, "manifest.json"), {
      runId,
      status: state.status,
      updatedAt: new Date().toISOString(),
      workflowVersion: workflow.revision,
      workflowHash: workflow.hash,
      skillVersions: state.skillVersions,
      primaryTagId: state.primaryTagId,
      budgets: {
        tokens: state.tokens ?? 0,
        calls: state.calls,
        fetches: state.fetches,
        rounds: state.rounds,
      },
      receipt: state.receipt,
      quality: state.quality,
    });
    saver.save("sessions", sessionKey, {
      runId,
      state,
      cursor: state.cursor,
      status: state.status,
      updatedAt: new Date().toISOString(),
      workflowVersion: workflow.revision,
      workflowHash: workflow.hash,
      workflowSnapshot: workflow,
      turnId: input.turnId,
    });
    await emit(node.id, "done", "", activityId);
    if (
      state.status === "clarify" ||
      state.status === "needs_sources" ||
      node.type === "end"
    )
      return;
    if (!edge)
      throw Error("Unhandled learning outcome " + node.id + ":" + outcome);
    return edge.to;
  }
  try {
    const limit = Number(process.env.TIKER_EXPLORE_MAX_BYTES ?? 1024 ** 3);
    const maxBytes =
      Number.isSafeInteger(limit) && limit >= 1048576 ? limit : 1024 ** 3;
    saver.cacheEnabled=await spaceForCache(root);
    state.storageMaxBytes = maxBytes;
    await pruneRuns({ root, saver, maxBytes, protectedRunIds: [runId] });
    const correction = input.text
      .trim()
      .match(
        /^(?:请)?(?:记住|记下|以后请|今后请|纠正(?:一下)?|更正(?:一下)?|我的偏好(?:是)?)[：:\s]*([^\n]+)/,
      );
    if (correction) {
      const rule = correction[1].trim();
      if (!rule || Buffer.byteLength(rule) > 1200)
        throw Error("请将需要记住的纠错规则压缩到 1200 字节以内。");
      await store.appendMemory({
        id: "user-" + hash(rule).slice(0, 20),
        tagIds: ["*"],
        problem: "用户明确要求记住的纠错或偏好",
        rule,
        basis: "user_correction",
        evidenceRef: runId + ":user",
      });
      await memory();
    }
    if (state.sourceUrls.some((url) => !policy.allows(url))) {
      state.status = "clarify";
      state.reply =
        "指定资料与学习偏好冲突。请调整仅限或排除网站，再重新提交。";
      state.cursor = def.entry;
    }
    if (documentRequest && state.status !== "clarify") {
      const checkpoint = () =>
        saver.save("sessions", sessionKey, {
          runId,
          state,
          cursor: def.entry,
          status: "running",
          workflowHash: workflow.hash,
          workflowSnapshot: workflow,
          turnId: input.turnId,
        });
      state.taxonomy = await store.getTaxonomy();
      const ready = await studyDocument({
        state,
        input,
        profile,
        model,
        policy,
        callTool,
        fetchSource,
        checkpoint,
        signal: activeSignal,
        hash,
        limits: def.budgets,
        validate: validateMarkdown,
        report: (id, label, detail, status = "running", range) => {
          activeSignal.throwIfAborted();
          writingBatch = range;
          progress({ id: "study:" + id, label, detail, state: status });
        },
        loadSkills: async () => {
          await memory();
          if ((await handlers.resolve_skills()) !== "resolved")
            throw Error("学习方法暂不可用，请检查探知设置后重试。");
        },
      });
      if (ready) {
        activeSignal.throwIfAborted();
        await atomic(join(dir, "evidence.json"), {
          sources: state.sources,
          chunks: state.chunks,
          sections: state.integrated.references,
        });
        await handlers.publish_material();
        state.reply =
          "《" +
          state.title +
          "》已整理完成，共 " +
          state.sections.length +
          " 节。参考链接附在各节末尾。";
        await atomic(join(dir, "manifest.json"), {
          runId,
          status: state.status,
          updatedAt: new Date().toISOString(),
          receipt: state.receipt,
          workflowVersion: workflow.revision,
        });
      }
    }
    let cursor = documentRequest
      ? undefined
      : nodes.get(start)?.type === "await_user"
        ? def.edges.find((e) => e.from === start && e.when === "resumed")?.to
        : start;
    for (let steps = 0; cursor && state.status !== "clarify"; steps++) {
      if (steps >= 160) throw Error("学习任务超过步骤预算");
      cursor = await step(nodes.get(cursor));
    }
    const result = {
      document: documentRequest,
      status: state.status,
      title: state.title ?? state.goal ?? input.topic,
      reply: state.reply ?? state.questions.join("\n"),
      files: state.status === "ready" ? state.files : [],
      sources: state.sources.map(({ title, url, excerpt, originUrl }) => ({
        title,
        url,
        excerpt: excerpt.slice(0, 1600),
        originUrl,
      })),
      primaryTagId: state.primaryTagId,
      skillIds: state.skillIds,
      sourceUrls: state.sourceUrls,
      runId,
      workflowVersion: workflow.revision,
      turnId: input.turnId,
      publicationReceipt: state.receipt,
    };
    saver.save("sessions", sessionKey, {
      runId,
      state,
      cursor: state.cursor,
      status: state.status,
      workflowHash: workflow.hash,
      workflowSnapshot: workflow,
      turnId: input.turnId,
      result,
    });
    return result;
  } catch (error) {
    state.status = "interrupted";
    state.interruption = error.message;
    saver.save("sessions", sessionKey, {
      runId,
      state,
      cursor: state.cursor ?? start,
      status: "interrupted",
      workflowHash: workflow.hash,
      workflowSnapshot: workflow,
      turnId: input.turnId,
    });
    await atomic(join(dir, "manifest.json"), {
      runId,
      status: signal?.aborted ? "stopped" : "interrupted",
      updatedAt: new Date().toISOString(),
      workflowVersion: workflow.revision,
      workflowHash: workflow.hash,
      receipt: state.receipt,
      error: error.message,
    });
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    saver.db.prepare("DELETE FROM active_runs WHERE id=?").run(runId);
    saver.close();
  }
}

export async function acknowledgeRun({
  libraryRoot,
  sessionId,
  runId,
  turnId,
}) {
  const saver = new SQLiteSaver(
    join(libraryRoot, ".tiker/explore/state.sqlite"),
  );
  try {
    const key = hash(sessionId),
      session = saver.read("sessions", key);
    if (
      !session ||
      session.runId !== runId ||
      session.turnId !== turnId ||
      session.result?.status !== "ready"
    )
      throw Error("Publication acknowledgment does not match prepared turn");
    const receipt = session.state.receipt;
    if (!receipt) throw Error("Missing prepared publication receipt");
    receipt.state = "complete";
    receipt.acknowledgedAt = new Date().toISOString();
    session.result.publicationReceipt = receipt;
    delete session.state.study;
    delete session.state.drafts;
    delete session.state.previousFiles;
    delete session.state.integrated;
    delete session.state.files;
    saver.save("receipts", receipt.id, receipt);
    saver.save("sessions", key, session);
    const manifestPath = join(
      libraryRoot,
      ".tiker/explore/runs",
      runId,
      "manifest.json",
    );
    const { readFile } = await import("node:fs/promises");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await atomic(manifestPath, { ...manifest, receipt });
    await rm(join(libraryRoot,".tiker/explore/runs",runId,"drafts"),{recursive:true,force:true}).catch(()=>{});
    return { acknowledged: true, receipt };
  } finally {
    saver.close();
  }
}
