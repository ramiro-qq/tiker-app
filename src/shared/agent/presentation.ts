import type { TraceStep } from "./progress.ts";

export function planLines(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => ({
      optional: /^\[optional\]/i.test(line),
      text: line.replace(/^\[(essential|optional)\]\s*/i, ""),
    }));
}

export function presentSteps(steps: TraceStep[]) {
  const warnings = steps.filter(
    (s) => s.state === "warning" || s.state === "error",
  );
  const diagnostics = steps.filter((s) => s.label === "模型响应");
  const activities = steps.filter((s) => s.label !== "模型响应");
  const done = activities.filter((s) => s.state === "done");
  const active = activities.filter((s) => s.state === "running");
  const current = active.slice(-1)[0];
  const plan = done
    .filter((s) => /^(调整|生成)?学习计划$/.test(s.label) && s.detail)
    .slice(-1)[0];
  const goal = done
    .filter((s) => s.label === "学习目标" && s.detail)
    .slice(-1)[0];
  const reads = done.filter((s) =>
    ["读取原文", "读取 GitHub 原文"].includes(s.label),
  );
  const groups = active.filter((s) => s.label === current?.label && s.detail);
  const detail =
    groups.length > 1
      ? groups.map((s) => s.detail).join(" · ")
      : current?.detail;
  const action = current?.label.replace(/^(工具|技能|模型)\s*·\s*/, "");
  const latest = done
    .filter((s) => s !== plan && s !== goal && s.label !== current?.label)
    .slice(-1)[0];
  const recent =
    latest && ["读取原文", "读取 GitHub 原文"].includes(latest.label)
      ? "已完成 " + reads.length + " 次原文读取"
      : (latest?.label.replace(/^(工具|技能|模型)\s*·\s*/, "") ?? "");
  return {
    warnings,
    diagnostics,
    activities,
    done,
    plan,
    goal,
    action,
    detail,
    recent,
  };
}
