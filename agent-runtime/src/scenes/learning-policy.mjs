import { z } from "zod";

const field = z.string().trim().max(120).optional();
export const profileSchema = z.object({
  prompt: z.string().trim().max(4000).optional(),
  level: field,
  purpose: field,
  direction: field,
  strategy: field,
  format: field,
  duration: field,
  preferred: z.string().max(1500).optional(),
  only: z.string().max(1500).optional(),
  excluded: z.string().max(1500).optional(),
});
export function sourcePolicy(profile) {
  const parse = (value) =>
    [...new Set((value ?? "").split(/[\s,，]+/).filter(Boolean))].map(
      (item) => {
        let url;
        try {
          url = new URL(item.includes("://") ? item : "https://" + item);
        } catch {
          throw Error("请检查学习偏好中的网站地址");
        }
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.pathname !== "/" ||
          url.search ||
          url.hash ||
          url.port
        )
          throw Error("学习网站请填写域名，具体文章链接请放在问题中");
        return url.hostname.toLowerCase().replace(/\.$/, "");
      },
    );
  const only = parse(profile.only),
    excluded = parse(profile.excluded),
    preferred = parse(profile.preferred);
  const matches = (domain, host) =>
    host === domain || host.endsWith("." + domain);
  const allowedHost = (host) =>
    !excluded.some((d) => matches(d, host)) &&
    (!only.length || only.some((d) => matches(d, host)));
  const scoped = only.filter(allowedHost);
  if (only.length && !scoped.length)
    throw Error("仅限网站均已被排除，请调整学习偏好");
  return {
    restricted: !!(only.length || excluded.length),
    allows(url) {
      try {
        const u = new URL(url);
        return (
          ["http:", "https:"].includes(u.protocol) &&
          allowedHost(u.hostname.replace(/\.$/, ""))
        );
      } catch {
        return false;
      }
    },
    actions(plan, goal, round) {
      const candidates = plan.filter(
        (a) => a.tool !== "search_web" || a.input.query?.trim?.(),
      );
      const query =
        candidates.find((a) => a.tool === "search_web")?.input.query ?? goal;
      const searches = (domains) =>
        Array.from({ length: Math.ceil(domains.length / 8) }, (_, i) => ({
          tool: "search_web",
          input: { query, domains: domains.slice(i * 8, i * 8 + 8), limit: 5 },
        }));
      const priority =
        round === 1 ? searches(preferred.filter(allowedHost)) : [];
      if (scoped.length)
        return [
          ...priority,
          ...(candidates.some((a) => a.tool === "search_web")
            ? candidates.flatMap((a) =>
                a.tool === "search_web"
                  ? searches(scoped).map((s) => ({
                      ...s,
                      input: { ...s.input, query: a.input.query },
                    }))
                  : [a],
              )
            : [...candidates, ...searches(scoped)]),
        ];
      return [...priority, ...candidates];
    },
  };
}

export const teachingPlan = z.object({
  objectives: z
    .array(z.object({ skill: z.string().min(1), check: z.string().min(1) }))
    .min(1)
    .max(8),
  focus: z.string(),
  difficulty: z.string(),
  example: z.string(),
  sourceReason: z.string(),
  approach: z.enum(["case", "concept", "comparison", "practice", "diagnosis"]),
  revision: z.string().optional(),
});
export const guidance = {
  goal: "结合学习偏好和当前问题（当前明确指示优先于默认偏好，站点限制始终有效），给出可检验的学习目标。“换个例子”“出题考我”沿用 previousGoal，聚焦指定练习而非重新讲解全部内容。目标足够明确就开始，仅在关键方向不清时追问一个问题。",
  research:
    '给出 teachingPlan:{objectives:[{skill,check}],focus,difficulty,example,sourceReason,approach:"case"|"concept"|"comparison"|"practice"|"diagnosis",revision?}。从用户希望独立完成的任务反推验收方法、前置知识、重点、易错点和迁移案例。解释每类候选资料的用途。可从案例、对比或排障入手。优先采用已给资料，证据充分时不搜索。若有缺口只补查缺口并说明修订原因。search_web 输入 {query}，fetch_page/read_github 输入 {url}。',
  outline:
    "按学习目标、可用学习时长和前置依赖设计最短主线。快速理解可只写一页，排障可用决策树，实践从示例任务入手。按需提供选读。",
  write:
    "围绕 teachingPlan 和偏好选择表达方式。用户要求出题时先给题目和判分要点，将答案放到最后；要求换例子时换一个实际场景。第一部分说明学完能做什么。解释重点，针对难点提供对照或反例，设计贴合用户场景的输入、预期结果和验证方法，给出一道迁移练习和判分依据。构造案例须标注，避免重复各章相同模板。不能声称用户已掌握。",
  review:
    "检查本单元的前置知识、难点讲解、例子与自测是否支撑分配的学习目标。若缺失则给出可操作的定向修改意见。",
  final_review:
    "核对每个必需目标是否有证据、讲解和检验理解的方法。不可只以资料篇数判断质量。",
};
