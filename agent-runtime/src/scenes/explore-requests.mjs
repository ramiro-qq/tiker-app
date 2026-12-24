import { setTimeout as sleep } from "node:timers/promises";

export async function requestModel(
  send,
  signal,
  onRetry,
  wait = sleep,
  writing = false,
) {
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    try {
      return await send();
    } catch (error) {
      signal.throwIfAborted();
      if (
        i >= 2 ||
        (writing && writingTimeout(error)) ||
        !/模型连接失败|模型连接中断|模型连接超时|模型首包超时|模型输出停滞|模型流未完成|HTTP (408|429|500|502|503|504)\b/.test(
          error.message,
        )
      )
        throw error;
      const seconds = 5 * (i + 1);
      await onRetry(seconds, i + 1, error.message);
      await wait(seconds * 1000, undefined, { signal });
    }
  }
}

export async function inPairs(items, fn, recoverable = () => false) {
  let deferred;
  const results = [];
  for (let i = 0; i < items.length; i += 2) {
    const pair = await Promise.allSettled(
      items.slice(i, i + 2).map((item, j) => fn(item, i + j)),
    );
    for (const item of pair) {
      if (item.status !== "rejected") continue;
      if (!recoverable(item.reason)) throw item.reason;
      deferred ??= item.reason;
    }
    results.push(...pair.map((p) => p.value));
  }
  if (deferred) throw deferred;
  return results;
}

// Read every page once, then direct each question group to relevant excerpts.
// A single page or a single group needs no extra retrieval pass.
export function evidenceJobs(pages, groups) {
  if (groups.length === 1)
    return pages.map((chunks, i) => ({
      chunks,
      questions: groups[0],
      evidencePage: i + 1,
    }));
  if (pages.length === 1)
    return groups.map((questions, i) => ({
      questions,
      chunks: pages[0],
      questionGroup: i + 1,
    }));
  const chunks = pages.flat();
  const jobs = groups.map((questions, i) => {
    const terms = [
      ...new Set(
        questions
          .join(" ")
          .toLowerCase()
          .match(/[a-z0-9_]{3,}|[\p{Script=Han}]{2}/gu) ?? [],
      ),
    ];
    const ranked = chunks
      .map((chunk) => {
        const text = chunk.text.toLowerCase();
        return {
          chunk,
          score: terms.reduce((s, t) => s + Number(text.includes(t)), 0),
        };
      })
      .sort((a, b) => b.score - a.score);
    let remaining = 48000;
    const selected = [];
    for (const { chunk } of ranked) {
      const size = Buffer.byteLength(JSON.stringify(chunk));
      if (size > remaining) continue;
      selected.push(chunk);
      remaining -= size;
    }
    return { questions, chunks: selected, questionGroup: i + 1 };
  });
  const covered = new Set(jobs.flatMap((job) => job.chunks));
  for (const [i, page] of pages.entries()) {
    const missing = page.filter((c) => !covered.has(c));
    if (missing.length)
      jobs.push({
        chunks: missing,
        questions: groups[i % groups.length],
        evidencePage: i + 1,
      });
  }
  return jobs;
}

export function capacityError(error) {
  return /模型(?:上下文|输出)超过传输预算|模型达到输出长度上限|Node context budget exceeded|HTTP 413\b/.test(
    error.message,
  );
}

export function splitEvidence(job) {
  const field = job.chunks.length > 1 ? "chunks" : "questions";
  const items = job[field];
  if (items.length < 2) return [];
  const mid = Math.ceil(items.length / 2);
  return [items.slice(0, mid), items.slice(mid)].map((part) => ({
    ...job,
    [field]: part,
    sources:
      field === "chunks"
        ? job.sources.filter((s) => part.some((c) => c.sourceId === s.sourceId))
        : job.sources,
  }));
}

export function writingTimeout(error) {
  return /模型首包超时|模型输出停滞|等待模型响应超时|HTTP (408|504)\b/.test(
    error.message,
  );
}
