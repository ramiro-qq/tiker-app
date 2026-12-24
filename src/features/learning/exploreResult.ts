import type { ExploreResult } from "../../shared/agent/exploreContracts.ts";
import type { ExploreRunInfo, LearningSession } from "./model.ts";

// A draft never replaces published files; only a successfully gated ready result does.
export function applyExploreResult(
  session: LearningSession,
  result: ExploreResult,
  responseId: string,
): LearningSession {
  if (
    result.status === "ready" &&
    (!result.files?.length ||
      result.files.some((file) => !file.markdown?.trim()))
  ) {
    throw new Error("探知未返回通过校验的学习材料，已保留原材料。");
  }
  const published = result.status === "ready";
  const run: ExploreRunInfo = {
    engineVersion: 2,
    primaryTagId: result.primaryTagId,
    skillIds: result.skillIds,
    workflowVersion: result.workflowVersion,
    runId: result.runId,
  };
  const previousReply = session.messages
    .filter((m) => m.role === "assistant")
    .slice(-1)[0]?.id;
  const history = session.files
    .filter(
      (f) => f.responseId !== responseId && (f.responseId || previousReply),
    )
    .map((f) => ({ ...f, responseId: f.responseId ?? previousReply }));
  const files = published
    ? result.files.map((file) => ({
        ...file,
        responseId,
        ...(result.document && result.runId
          ? { archived: true, libraryNodeId: "learning-" + result.runId }
          : {}),
        id:
          session.files.find(
            (old) =>
              old.name === file.name &&
              (!previousReply || old.responseId === responseId),
          )?.id ?? crypto.randomUUID(),
        status: "ready" as const,
      }))
    : session.files;
  const response = {
    id: responseId,
    role: "assistant" as const,
    text: result.reply,
  };
  return {
    ...session,
    title: result.title || session.title,
    status:
      result.status === "ready"
        ? "ready"
        : result.status === "outside"
          ? "outside"
          : "clarify",
    stage: result.status === "ready" ? 3 : session.stage,
    files: published ? [...files, ...history] : files,
    sources: published ? result.sources : session.sources,
    sourceUrls: result.sourceUrls ?? session.sourceUrls,
    selectedId:
      !published && files.some((file) => file.id === session.selectedId)
        ? session.selectedId
        : (files[0]?.id ?? null),
    messages: session.messages.some((item) => item.id === responseId)
      ? session.messages.map((item) =>
          item.id === responseId ? response : item,
        )
      : [...session.messages, response],
    explore: published ? run : session.explore,
    pendingExplore:
      published || result.status === "outside"
        ? undefined
        : {
            ...run,
            waitingForSources: result.status === "needs_sources",
            sourceCount: result.sources.length,
          },
    error: "",
  };
}
