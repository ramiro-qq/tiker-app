import { readFile, copyFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { atomic, exists } from "./io.mjs";
import { hashText } from "./workflow.mjs";
const MAX_BYTES = 65536,
  MAX_ENTRIES = 128,
  MAX_ENTRY = 2048;
const basis = ["user_correction", "deterministic_check", "confirmed_review"];
export function validateEntry(entry) {
  const fields = [
    "id",
    "createdAt",
    "lastSeenAt",
    "tagIds",
    "status",
    "problem",
    "rule",
    "checkerId",
    "basis",
    "evidenceRef",
  ];
  if (
    !entry ||
    Object.keys(entry).some((k) => !fields.includes(k)) ||
    !/^[-\w]+$/.test(entry.id) ||
    !Number.isFinite(Date.parse(entry.createdAt)) ||
    !Number.isFinite(Date.parse(entry.lastSeenAt)) ||
    !Array.isArray(entry.tagIds) ||
    !entry.tagIds.length ||
    entry.tagIds.some((x) => typeof x !== "string") ||
    !["enabled", "disabled"].includes(entry.status) ||
    !basis.includes(entry.basis) ||
    typeof entry.problem !== "string" ||
    typeof entry.rule !== "string" ||
    !entry.rule.trim() ||
    (entry.checkerId != null &&
      ![
        "citation_integrity",
        "essential_coverage",
        "no_unexecuted_claims",
        "markdown_integrity",
      ].includes(entry.checkerId))
  )
    throw new Error("Invalid memory entry");
  if (Buffer.byteLength(renderEntry(entry)) > MAX_ENTRY)
    throw new Error("Memory entry exceeds 2048 bytes");
  return entry;
}
function renderEntry(entry) {
  return `## memory:${entry.id}\n\n\`\`\`yaml memory-entry\n${stringify(entry)}\`\`\`\n`;
}
export function renderMemory(entries, revision) {
  return `---\nschemaVersion: 1\nrevision: ${revision}\nmaxBytes: 65536\nmaxEntries: 128\nmaxEntryBytes: 2048\n---\n\n# 探知学习记忆\n\n${entries.map(renderEntry).join("\n")}`;
}
export function parseMemory(text, { allowOverflow = false } = {}) {
  if (
    typeof text !== "string" ||
    (!allowOverflow && Buffer.byteLength(text) > MAX_BYTES)
  )
    throw new Error("Memory file exceeds 65536 bytes");
  const head = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!head) throw new Error("Corrupted memory header");
  const meta = parse(head[1], { maxAliasCount: 0 });
  if (
    meta.schemaVersion !== 1 ||
    !Number.isSafeInteger(meta.revision) ||
    meta.revision < 0 ||
    meta.maxBytes > MAX_BYTES ||
    meta.maxEntries > MAX_ENTRIES ||
    meta.maxEntryBytes > MAX_ENTRY
  )
    throw new Error("Invalid memory header");
  const entries = [];
  for (const m of text.matchAll(
    /^## memory:([^\n]+)\n\s*```yaml memory-entry\n([\s\S]*?)^```\s*$/gm,
  )) {
    const entry = validateEntry(parse(m[2], { maxAliasCount: 0 }));
    if (entry.id !== m[1] || entries.some((x) => x.id === entry.id))
      throw new Error("Duplicate or mismatched memory ID");
    entries.push(entry);
  }
  const remaining = text.slice(head[0].length)
    .replace(/^## memory:([^\n]+)\n\s*```yaml memory-entry\n([\s\S]*?)^```\s*$/gm, "")
    .replace(/^# 探知学习记忆\s*$/gm, "").trim();
  if (remaining) throw new Error("未识别的记忆文本，请通过新增规则添加，或使用 memory-entry 格式；原内容未保存。");
  if (
    (text.match(/^## memory:/gm) ?? []).length !== entries.length ||
    (text.match(/^```yaml memory-entry/gm) ?? []).length !== entries.length ||
    (!allowOverflow && entries.length > MAX_ENTRIES)
  )
    throw new Error("Invalid memory entries");
  for (let i = 1; i < entries.length; i++)
    if (Date.parse(entries[i].createdAt) < Date.parse(entries[i - 1].createdAt))
      throw new Error("Memory entries must be chronological");
  return {
    text,
    entries,
    revision: meta.revision,
    bytes: Buffer.byteLength(text),
    hash: hashText(text),
  };
}
export async function readMemoryFile(path) {
  try {
    return parseMemory(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") throw error;
    await copyFile(path, `${path}.corrupt-${randomUUID()}`);
    if (await exists(`${path}.bak`)) {
      try {
        const text = await readFile(`${path}.bak`, "utf8");
        const recovered = parseMemory(text);
        await atomic(path, text);
        return { ...recovered, recovered: true };
      } catch {}
    }
    throw new Error(
      "Memory file damaged and no valid backup; reset memory explicitly to continue",
    );
  }
}
export async function writeMemoryFile(path, entries, revision) {
  const evicted = [];
  let text = renderMemory(entries, revision);
  while (entries.length > MAX_ENTRIES || Buffer.byteLength(text) > MAX_BYTES) {
    if (!entries.length) throw new Error("Memory overhead exceeds limit");
    evicted.push(entries.shift().id);
    text = renderMemory(entries, revision);
  }
  if (await exists(path)) {
    try {
      const old = await readFile(path, "utf8");
      parseMemory(old);
      await atomic(`${path}.bak`, old);
    } catch {}
  }
  await atomic(path, text);
  return { ...parseMemory(text), evicted };
}
export async function appendMemoryFile(path, input) {
  const current = await readMemoryFile(path);
  const now = new Date().toISOString();
  const existing = current.entries.find(
    (e) => e.id === input.id || e.rule === input.rule,
  );
  const entry = validateEntry({
    tagIds: ["*"],
    status: "enabled",
    ...existing,
    ...input,
    id: existing?.id ?? input.id ?? randomUUID(),
    createdAt: existing?.createdAt ?? now,
    lastSeenAt: now,
  });
  const entries = current.entries.map((e) =>
    e.id === existing?.id ? entry : e,
  );
  if (!existing) entries.push(entry);
  return writeMemoryFile(path, entries, current.revision + 1);
}
