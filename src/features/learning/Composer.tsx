import { ArrowUp, ChevronDown, Sparkles, Square } from "lucide-react";
import type { ModelSettings } from "../../services/models";

export default function Composer({
  value,
  setValue,
  onSend,
  busy,
  onStop,
  modelId,
  availableModels,
  modelsLoading,
  modelError,
  onSelectModel,
  onRefreshModels,
  home = false,
  inputRef,
  label = "学习问题",
  modelLabel = "探知模型",
  inputPlaceholder,
  maxLength = 4000,
  enterToSend = false,
  allowQueue = true,
  sendLabel = "开始探索",
  leading,
}: {
  label?: string;
  modelLabel?: string;
  inputPlaceholder?: string;
  maxLength?: number;
  enterToSend?: boolean;
  allowQueue?: boolean;
  sendLabel?: string;
  value: string;
  setValue: (v: string) => void;
  onSend: () => void;
  busy: boolean;
  onStop?: () => void;
  modelId: string | null;
  availableModels: ModelSettings[];
  modelsLoading: boolean;
  modelError: string;
  onSelectModel: (id: string) => void;
  onRefreshModels: () => void;
  home?: boolean;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  leading?: React.ReactNode;
}) {
  return (
    <form
      className={`tz-composer${home ? " home-composer" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        onSend();
      }}
    >
      <textarea
        ref={inputRef}
        aria-label={label}
        placeholder={inputPlaceholder ?? (home ? "说说想学的知识、已有基础，或遇到的困惑…" : "继续提问，或补充你想了解的细节…")}
        value={value}
        maxLength={maxLength}
        disabled={busy && !allowQueue}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (enterToSend || e.ctrlKey) && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSend();
          }
        }}
      />
      {modelError && <p className="tz-model-error" role="alert">{modelError}</p>}
      <div>
        {leading}
        {!enterToSend && <span className="tz-send-hint">Ctrl + Enter 发送</span>}
        <label className="tz-model-picker">
          <Sparkles className="tz-model-icon" size={14} aria-hidden="true" />
          <select aria-label={modelLabel} value={modelId ?? ""}
            title={availableModels.find((model) => model.id === modelId)?.name ?? "请在设置模块中添加自定义模型"}
            disabled={modelsLoading || availableModels.length === 0 || (busy && !allowQueue)}
            onFocus={onRefreshModels}
            onChange={(e) => onSelectModel(e.target.value)}>
            {!modelId && <option value="" disabled>{modelsLoading ? "正在读取模型…" : availableModels.length ? "请选择模型" : "暂无自定义模型"}</option>}
            {modelId && !availableModels.some((model) => model.id === modelId) &&
              <option value={modelId} disabled>模型已不可用</option>}
            {availableModels.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </label>
        {busy && (
          <button
            type="button"
            className="tz-stop"
            aria-label="停止当前任务"
            title="停止当前任务，保留排队问题"
            key="stop"
            onClick={event => { event.preventDefault(); onStop?.(); }}
          >
            <Square size={14} fill="currentColor" />
          </button>
        )}
        {(!busy || (allowQueue && !!value.trim())) && <button
          key="send" type="submit"
          className="tz-send"
          aria-label={busy ? "加入队列" : sendLabel}
          title={enterToSend ? "发送（Enter）" : "发送学习问题（Ctrl + Enter）"}
          aria-keyshortcuts={enterToSend ? "Enter" : "Control+Enter"}
          disabled={!value.trim() || !availableModels.some((model) => model.id === modelId)}
        >
          <ArrowUp size={18} />
        </button>}
      </div>
    </form>
  );
}
