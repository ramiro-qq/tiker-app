import { ActivitySpinner } from "./ActivitySpinner";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  Check,
  ListChecks,
  ChevronDown,
  CircleAlert,
  Square,
} from "lucide-react";
import { presentSteps, planLines } from "./presentation";
import { ActivityList } from "./ActivityList";
import type { TraceRun } from "./progress";
import "./ResponseProgress.css";

function duration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + " 秒" : Math.floor(s / 60) + " 分 " + (s % 60) + " 秒";
}

export function ResponseProgress({
  run,
  scene,
  phase,
  children,
  timed = true,
  preview,
}: {
  run: TraceRun;
  scene: string;
  phase?: string;
  children?: ReactNode;
  timed?: boolean;
  preview?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(
    run.state === "error" || (scene === "探知" && run.state === "running"),
  );
  const [issues, setIssues] = useState(false);
  const [now, setNow] = useState(Date.now);
  const running = run.state === "running";
  const [receivedAt, setReceivedAt] = useState<number>();
  useEffect(() => {
    if (preview) setReceivedAt(Date.now());
  }, [preview]);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const {
    warnings,
    diagnostics,
    activities,
    done,
    plan,
    goal,
    action,
    detail,
    recent,
  } = presentSteps(run.steps);
  const lines = planLines(plan?.detail ?? "");
  const [planOpen, setPlanOpen] = useState(scene === "探知" && running);
  const diagnosticLive = diagnostics.some((s) => s.state === "running");
  const latest = run.steps.reduce(
    (t, s) => Math.max(t, s.updatedAt),
    receivedAt ?? run.startedAt,
  );
  useEffect(() => {
    if (run.state === "error") {
      setOpen(true);
      setIssues(false);
      setPlanOpen(true);
    } else if (scene === "探知" && run.state === "done") {
      setOpen(false);
      setPlanOpen(false);
    }
  }, [run.state, scene]);
  const label = running
    ? phase ||
      (scene === "探知" && open && action ? "学习进度" : action) ||
      (diagnosticLive ? "正在等待模型回复" : "") ||
      (run.steps.length ? "正在继续处理" : "正在准备" + scene)
    : run.state === "done"
      ? run.completionLabel || scene + "完成"
      : run.state === "error"
        ? scene + "未完成"
        : "已停止";
  const Icon =
    run.state === "done" ? Check : run.state === "error" ? CircleAlert : Square;
  const showIssues = issues && warnings.length > 0;
  return (
    <section className="tz-trace agent-progress" aria-label={scene + "过程"}>
      {running && goal && <p className="agent-goal">{goal.detail}</p>}
      {plan && lines.length > 0 && (
        <div className="agent-plan">
          <button
            type="button"
            aria-controls={id + "-plan"}
            aria-expanded={planOpen}
            onClick={() => setPlanOpen(!planOpen)}
          >
            <ListChecks size={15} />
            {plan.label === "调整学习计划" ? "已调整学习计划" : "学习计划"}
            {scene === "探知" && <small>共 {lines.length} 节</small>}
            <ChevronDown size={13} />
          </button>
          <ol id={id + "-plan"} hidden={!planOpen}>
            {lines.map((line, i) => (
              <li key={i}>
                {line.optional && <small>选学</small>}
                {line.text}
              </li>
            ))}
          </ol>
        </div>
      )}
      {running && !open && recent && !phase && (
        <div className="agent-recent">
          <Check size={13} />
          {recent}
        </div>
      )}
      <div className="agent-status" data-state={run.state}>
        <button
          type="button"
          className="tz-trace-toggle"
          aria-label={label + "，" + (open ? "收起" : "展开") + "执行过程"}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            setOpen(!open);
            setIssues(false);
          }}
        >
          {running ? <ActivitySpinner /> : <Icon size={16} />}
          <span className="tz-trace-heading" role="status">
            {label}
          </span>
          <span className="tz-trace-time">
            {scene !== "探知" && !running && done.length > 0 && (
              <span>{done.length} 项活动</span>
            )}
            {timed && (
              <span>{duration((run.endedAt ?? now) - run.startedAt)}</span>
            )}
          </span>
          <ChevronDown size={14} className={open ? "is-open" : ""} />
        </button>
        {!!warnings.length && (
          <button
            type="button"
            className="agent-issues"
            aria-pressed={open && showIssues}
            aria-controls={id}
            onClick={() => {
              setIssues(!showIssues);
              setOpen(true);
            }}
          >
            <CircleAlert size={13} />
            {warnings.length} 项提醒
          </button>
        )}
      </div>
      {running && !phase && !open && detail && (
        <div className="agent-current">{detail}</div>
      )}
      {running && scene !== "探知" && now - latest >= 15000 && (
        <p className="tz-trace-wait">
          已等待 {duration(now - latest)}，尚未收到新进度，可随时停止。
        </p>
      )}
      <div id={id} hidden={!open} className="tz-trace-content">
        {open && (
          <>
            {showIssues ? (
              <button
                type="button"
                className="agent-show-all"
                onClick={() => setIssues(false)}
              >
                查看全部过程
              </button>
            ) : (
              children
            )}
            <ActivityList
              steps={
                showIssues ? warnings : activities.filter((s) => s !== plan)
              }
            />
            {scene !== "探知" && !showIssues && diagnostics.length > 0 && (
              <details className="agent-diagnostics">
                <summary>模型请求详情 · {diagnostics.length} 次</summary>
                <ActivityList steps={diagnostics} />
              </details>
            )}
            {run.steps.length === 0 && (
              <p className="tz-trace-count">
                {scene === "探知"
                  ? running
                    ? "正在理解你的学习目标…"
                    : "暂无学习进度"
                  : running
                    ? "等待第一条执行记录…"
                    : "本轮没有执行记录"}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
