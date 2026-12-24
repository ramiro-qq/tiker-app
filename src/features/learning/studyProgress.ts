import type { TraceStep } from "../../shared/agent/progress.ts";

// Historical and customized workflows may still produce low-level events.
const stageNames: Record<string, string> = {
  确认学习目标: "理解学习目标",
  学习计划: "学习计划",
  调整学习计划: "调整学习计划",
  检索原始资料: "搜索资料",
  读取原文: "阅读资料",
  "读取 GitHub 原文": "阅读资料",
  核对证据: "整理资料",
  规划学习章节: "制定大纲",
  编写章节: "编写学习文档",
  整理学习材料: "整理学习文档",
  最终证据复核: "检查引用",
  处理正文配图: "整理插图",
};
export function studySteps(steps: TraceStep[]) {
  const current = steps.filter((s) => s.id.startsWith("study:"));
  if (current.length) return current;
  const visible = new Map<string, TraceStep>();
  for (const step of steps) {
    const label = stageNames[step.label];
    if (!label || step.state === "warning") continue;
    visible.set(label, {
      ...step,
      label,
      detail: label.includes("计划") ? step.detail : "",
    });
  }
  return Array.from(visible.values());
}

export function studyError(message: string) {
  if (/401|403|认证失败/.test(message))
    return "无法使用当前模型，请检查模型权限或更换模型。";
  if (/429/.test(message))
    return "模型服务繁忙或额度不足，请稍后重试或更换模型。";
  if (/超时|连接|HTTP 5/.test(message))
    return "暂时无法连接服务，请检查网络后重试。";
  if (
    /保存|资料库|磁盘|目录|归档/.test(message) &&
    /[\u4e00-\u9fff]/.test(message)
  )
    return message;
  if (/预算|上限|budget|context length/i.test(message))
    return "这次资料较多，请重试或缩小学习范围。";
  if (
    /^[\u4e00-\u9fff]/.test(message) &&
    !/(模型流|JSON|Skill|节点|工具调用)/.test(message)
  )
    return message;
  return "这次没能完成学习文档，请重试。";
}
