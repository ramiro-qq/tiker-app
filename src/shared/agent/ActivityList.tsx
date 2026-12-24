import { ActivitySpinner } from "./ActivitySpinner";
import { CircleCheck, CircleAlert, Square } from "lucide-react";
import type { ProgressEvent } from "./progress";

type Item = Pick<ProgressEvent, "id" | "label" | "state" | "detail"> & {
  startedAt?: number;
  updatedAt?: number;
};

function Activity({ step }: { step: Item }) {
  const Marker =
    step.state === "done"
      ? CircleCheck
      : step.state === "stopped"
        ? Square
        : CircleAlert;
  const elapsed = (step.updatedAt ?? 0) - (step.startedAt ?? 0);
  return (
    <li data-state={step.state}>
      <span className="tz-trace-marker">
        {step.state === "running" ? <ActivitySpinner /> : <Marker size={16} />}
      </span>
      <div>
        <div className="tz-trace-step-title">
          <span>{step.label}</span>
          {elapsed >= 1000 && <small>{Math.round(elapsed / 1000)} 秒</small>}
        </div>
        {step.detail && <p>{step.detail}</p>}
      </div>
    </li>
  );
}

export function ActivityList({ steps }: { steps: Item[] }) {
  const groups: Item[][] = [];
  for (const step of steps) {
    const last = groups[groups.length - 1];
    if (
      last &&
      last[0].label === step.label &&
      last[0].state === "done" &&
      step.state === "done"
    )
      last.push(step);
    else groups.push([step]);
  }
  return (
    <ol className="tz-trace-steps">
      {groups.map((group) =>
        group.length === 1 ? (
          <Activity key={group[0].id} step={group[0]} />
        ) : (
          <li key={group[0].id}>
            <details>
              <summary>
                {group[0].label} · {group.length} 次
              </summary>
              <ol className="tz-trace-steps">
                {group.map((step) => (
                  <Activity key={step.id} step={step} />
                ))}
              </ol>
            </details>
          </li>
        ),
      )}
    </ol>
  );
}
