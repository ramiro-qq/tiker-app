import type { TraceStep } from "./progress.ts";

export class BoundedMap<K, V> extends Map<K, V> {
  override set(key: K, value: V) {
    this.delete(key);
    if (this.size >= 128) this.delete(this.keys().next().value!);
    return super.set(key, value);
  }
}

// Keep recent public diagnostics within a per-turn text budget, never trim documents.
export function compactSteps(steps: TraceStep[]) {
  let available = 32768;
  return steps
    .slice(-96)
    .reverse()
    .map((step) => {
      const detail = step.detail.slice(0, Math.min(available, 4096));
      available -= detail.length;
      return { ...step, label: step.label.slice(0, 160), detail };
    })
    .reverse();
}
