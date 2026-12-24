import { studySteps } from "./studyProgress";
import { Bot, Check } from "lucide-react";
import type { TraceRun } from "../../shared/agent/progress";
import { ResponseProgress } from "../../shared/agent/ResponseProgress";
import type { Material } from "./model";

export default function Trace({
  run,
  summary,
  files = [],
}: {
  run: TraceRun;
  summary?: string;
  files?: Material[];
}) {
  return (
    <div className="tz-message assistant tz-trace-message">
      <span className="tz-avatar">
        <Bot size={15} />
      </span>
      <ResponseProgress
        run={{ ...run, steps: studySteps(run.steps) }}
        scene="探知"
      >
        {summary && <p className="tz-trace-summary">{summary}</p>}
        {files.length > 0 &&
          !run.steps.some((step) => step.id.startsWith("file:")) && (
            <div className="tz-trace-files" aria-label="文件生成结果">
              <span>{files.length} 份学习文档</span>
              {files.map((file) => (
                <p key={file.id}>
                  <Check size={12} />
                  {file.title}
                </p>
              ))}
            </div>
          )}
      </ResponseProgress>
    </div>
  );
}
