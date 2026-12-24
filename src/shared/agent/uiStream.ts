import { compactSteps } from "./cache.ts";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import type { ProgressEvent, TraceStep } from "./progress.ts";

type AgentMessage = UIMessage<
  unknown,
  { activity: TraceStep[]; digest: string }
>;
export interface AgentView {
  steps: TraceStep[];
  text: string;
  digest: string;
}

// One SDK stream per desktop request. Tauri owns cancellation and the final result.
export async function runWithUI<T>(
  id: string,
  signal: AbortSignal,
  request: (receive: (event: ProgressEvent) => void) => Promise<T>,
  publish: (view: AgentView) => void,
  sequential = false,
): Promise<T> {
  signal.throwIfAborted();
  let writer!: ReadableStreamDefaultController<UIMessageChunk>;
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      writer = controller;
    },
  });
  const messages = readUIMessageStream<AgentMessage>({
    stream,
    terminateOnError: true,
  });
  const drain = (async () => {
    for await (const message of messages) {
      if (signal.aborted) continue;
      const view: AgentView = { steps: [], text: "", digest: "" };
      for (const part of message.parts) {
        if (part.type === "data-activity") view.steps = part.data;
        if (part.type === "data-digest") view.digest = part.data;
        if (part.type === "text") view.text = part.text;
      }
      publish(view);
    }
  })();
  void drain.catch(() => {}); // Observed after closing even if the host is still busy.
  writer.enqueue({ type: "start", messageId: id });
  let last: TraceStep | undefined,
    sequence = 0,
    text = "",
    segment = 0,
    closed = false;
  // Replace one bounded data part so the SDK never retains an unlimited event list.
  let activities: TraceStep[] = [];
  function push(step: TraceStep) {
    const index = activities.findIndex((s) => s.id === step.id);
    const updated = activities.slice();
    if (index < 0) updated.push(step);
    else updated[index] = step;
    activities = compactSteps(updated);
    writer.enqueue({
      type: "data-activity",
      id: "activities",
      data: activities,
    });
  }
  // Batch cumulative snapshots before the SDK clones the whole message.
  let pending: ProgressEvent | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (pending) write(pending);
    pending = undefined;
  }
  function receive(event: ProgressEvent) {
    if (closed || signal.aborted) return;
    if (event.kind === "response" || event.kind === "thinking") {
      if (pending && pending.kind !== event.kind) flush();
      pending = event;
      timer ??= setTimeout(flush, 50);
    } else {
      flush();
      write(event);
    }
  }
  function write(event: ProgressEvent) {
    if (closed || signal.aborted) return;
    if (event.kind === "thinking") {
      writer.enqueue({
        type: "data-digest",
        id: "digest",
        data: (event.response ?? "").slice(-16384),
      });
      return;
    }
    if (event.kind === "response") {
      // Host sends cumulative snapshots. A rewritten prefix means a new generation.
      const next = event.response ?? "";
      if (next === text) return;
      if (!segment || !next.startsWith(text)) {
        if (segment) writer.enqueue({ type: "text-end", id: String(segment) });
        writer.enqueue({ type: "text-start", id: String(++segment) });
        text = "";
      }
      writer.enqueue({
        type: "text-delta",
        id: String(segment),
        delta: next.slice(text.length),
      });
      text = next;
      return;
    }
    const now = Date.now();
    // Quick Read reuses host IDs across batches. Explore can run tools in parallel.
    if (
      sequential &&
      last?.state === "running" &&
      (last.label !== event.label || last.id !== event.id + "-" + sequence)
    ) {
      push({ ...last, state: "done", updatedAt: now });
      last = undefined;
    }
    if (sequential && last?.state !== "running") sequence++;
    const key = sequential ? event.id + "-" + sequence : event.id;

    last = {
      id: key,
      label: event.label,
      detail: event.detail,
      state: event.state,
      startedAt: activities.find((s) => s.id === key)?.startedAt ?? now,
      updatedAt: now,
    };
    push(last);
  }
  try {
    return await request(receive);
  } finally {
    flush();
    closed = true;
    if (segment) writer.enqueue({ type: "text-end", id: String(segment) });
    writer.close();
    await drain;
  }
}
