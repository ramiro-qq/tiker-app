import { useRef, useState } from "react";
import { Settings } from "lucide-react";
import Modal from "../../components/Modal";
import MultiSelect from "../../components/MultiSelect";
import type { ModelSettings } from "../../services/models";
import "../../features/Settings.css";
import "./AgentPreferences.css";

type ModelPicker = {
  availableModels: ModelSettings[];
  selected: string | null;
  onSelectModel: (id: string) => void;
  onRefreshModels: () => void;
};
export function useAgentPreferences(
  scene: "study" | "reading",
  library: string,
  picker: ModelPicker,
) {
  const key = "tiker." + scene + ".prompt.v2." + library;
  const saved = useRef("");
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  const study = scene === "study";
  const label = study ? "探知设置" : "快读设置";
  const list = picker.availableModels;
  function show() {
    picker.onRefreshModels();
    setModel(picker.selected ?? "");
    setPrompt(saved.current);
    setError("");
    setOpen(true);
  }
  function resolve() {
    try {
      saved.current = localStorage.getItem(key) ?? "";
    } catch {
      /* retain the last readable value */
    }
    return { prompt: saved.current };
  }
  function save() {
    if (model && !list.some((m) => m.id === model)) {
      setError("当前模型已不可用，请重新选择。");
      return;
    }
    try {
      localStorage.setItem(key, prompt);
    } catch {
      setError("偏好未保存，请检查本地存储。");
      return;
    }
    saved.current = prompt;
    picker.onSelectModel(model);
    setOpen(false);
  }
  function control() {
    return (
      <div className="study-preferences">
        <button
          type="button"
          className="icon-button"
          title={label}
          aria-label={label}
          aria-haspopup="dialog"
          onClick={() => {
            resolve();
            show();
          }}
        >
          <Settings size={18} />
        </button>
        {open && (
          <Modal
            title={study ? "学习偏好" : "快读偏好"}
            className="study-dialog"
            onClose={() => setOpen(false)}
          >
            <form
              className="st-model-form"
              onSubmit={(e) => {
                e.preventDefault();
                save();
              }}
            >
              <div className="study-field">
                <span>模型</span>
                <MultiSelect
                  single
                  label="模型"
                  value={model ? [model] : []}
                  disabled={!list.length}
                  options={[
                    {
                      value: "",
                      label: list.length
                        ? "跟随设置 · " + list[0].name
                        : "暂无可用的自定义模型",
                    },
                    ...list.map((m) => ({ label: m.name, value: m.id })),
                  ]}
                  onChange={([id]) => setModel(id ?? "")}
                />
              </div>
              <label>
                偏好 Prompt
                <textarea
                  aria-label="偏好 Prompt"
                  maxLength={4000}
                  rows={7}
                  placeholder={
                    study
                      ? "例如，优先参考官方文档，从实际案例出发，解释难点并给出自测题。"
                      : "例如，先概括核心结论，再列出原文中的关键数据和适用条件。"
                  }
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </label>
              {error && (
                <p className="st-error" role="alert">
                  {error}
                </p>
              )}
              <div className="st-dialog-actions">
                <button
                  className="st-button"
                  type="button"
                  onClick={() => setOpen(false)}
                >
                  取消
                </button>
                <button className="st-button st-primary" type="submit">
                  保存
                </button>
              </div>
            </form>
          </Modal>
        )}
      </div>
    );
  }
  return { resolve, control };
}
