import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
export function CopyResponse({ text }: { text: string }) {
  const [label, setLabel] = useState("复制回复");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setLabel("已复制");
    } catch {
      setLabel("复制失败，请手动复制");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setLabel("复制回复"), 2200);
  }
  return (
    <button
      type="button"
      className="agent-copy"
      onClick={() => void copy()}
      aria-live="polite"
    >
      {label === "已复制" ? <Check size={13} /> : <Copy size={13} />}
      {label}
    </button>
  );
}
