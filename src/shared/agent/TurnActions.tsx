import { ArrowUpRight, CircleAlert, RefreshCw } from "lucide-react";

export function FollowUps({
  questions,
  send,
}: {
  questions: string[];
  send: (question: string) => void;
}) {
  return (
    <div className="agent-followups" aria-label="继续追问">
      {questions.map((q) => (
        <button type="button" key={q} onClick={() => send(q)}>
          {q}
          <ArrowUpRight size={13} />
        </button>
      ))}
    </div>
  );
}
export function TurnError({
  message,
  retry,
  disabled,
}: {
  message: string;
  retry: () => void;
  disabled: boolean;
}) {
  return (
    <div className="tz-error" role="alert">
      <CircleAlert size={16} />
      <p>{message}</p>
      <button type="button" disabled={disabled} onClick={retry}>
        <RefreshCw size={14} />
        重试
      </button>
    </div>
  );
}
