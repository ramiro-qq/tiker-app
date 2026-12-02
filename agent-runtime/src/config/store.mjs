import { readFile, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { atomic, exists, json, locked } from "./io.mjs";
import { compileWorkflow, hashText } from "./workflow.mjs";
import {
  parseMemory,
  renderMemory,
  readMemoryFile,
  writeMemoryFile,
  appendMemoryFile,
} from "./memory.mjs";
import {
  builtinMetadata,
  importSkill,
  readResource,
  verifySkill,
  kinds,
} from "./skills.mjs";
export { compileWorkflow } from "./workflow.mjs";
const sourceResources = fileURLToPath(
  new URL("../../resources/", import.meta.url),
);
const resources =
  process.env.TIKER_EXPLORE_RESOURCES ??
  (existsSync(sourceResources)
    ? sourceResources
    : fileURLToPath(new URL("../resources/", import.meta.url)));
const initialTags = [
  ["frontend", "前端工程"],
  ["backend", "后端工程"],
  ["database", "数据存储"],
  ["ai", "AI 应用"],
  ["opensource", "项目研究"],
  ["general", "通用技术"],
  ["frontend.monorepo", "Monorepo", "frontend", ["monorepo", "workspace"]],
  ["frontend.microfrontend", "微前端", "frontend", ["微前端", "microfrontend"]],
  ["backend.scheduling", "任务调度", "backend", ["定时任务", "调度"]],
  ["database.redis", "Redis", "database", ["redis", "redius"]],
  ["ai.rag", "RAG", "ai", ["rag", "检索增强生成"]],
  ["ai.agent", "Agent", "ai", ["agent", "智能体"]],
  ["opensource.project-study", "开源项目研究", "opensource", ["源码研究"]],
  ["general.technical-learning", "通用技术学习", "general", []],
].map(([id, label, parentId, aliases = []]) => ({
  id,
  label,
  parentId,
  aliases,
  definition: `学习${label}的原理、方法与适用边界`,
  examples: [],
  counterexamples: [],
}));
const tagPattern = /^[a-z0-9][a-z0-9_.-]{0,95}$/;
function assertRevision(actual, expected) {
  if (!Number.isInteger(expected) || actual !== expected)
    throw new Error(
      `Revision conflict: expected ${expected}, current ${actual}`,
    );
}
export function createStore({ appDataRoot, libraryRoot }) {
  if (!appDataRoot || !libraryRoot)
    throw new Error("Configuration roots required");
  const app = join(resolve(appDataRoot), "explore"),
    library = join(resolve(libraryRoot), ".tiker", "explore"),
    skillsRoot = join(app, "skills"),
    registryPath = join(skillsRoot, "registry.json"),
    taxonomyPath = join(app, "taxonomy.json"),
    workflowPath = join(library, "workflow.md"),
    initialPath = join(library, "workflow.initial.md"),
    workflowStatePath = join(library, "workflow-state.json"),
    memoryPath = join(library, "memory.md");
  const run = (fn) => locked([app, library], fn);
  const ready = run(async () => {
    await mkdir(skillsRoot, { recursive: true });
    await mkdir(join(library, "workflows"), { recursive: true });
    if (!(await exists(taxonomyPath)))
      await atomic(taxonomyPath, JSON.stringify(initialTags, null, 2));
    if (!(await exists(registryPath)))
      await atomic(
        registryPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            skills: await builtinMetadata(join(resources, "skills")),
            history: [],
          },
          null,
          2,
        ),
      );
    if (!(await exists(initialPath))) {
      const template = await readFile(
        join(resources, "templates/workflow.initial.md"),
        "utf8",
      );
      compileWorkflow(template);
      await atomic(initialPath, template);
    }
    if (!(await exists(workflowPath)))
      await atomic(workflowPath, await readFile(initialPath, "utf8"));
    if (!(await exists(workflowStatePath))) {
      const text = await readFile(workflowPath, "utf8");
      compileWorkflow(text);
      const hash = hashText(text);
      await atomic(join(library, "workflows", hash + ".md"), text);
      await atomic(
        workflowStatePath,
        JSON.stringify({ revision: 0, hash, undo: [] }),
      );
    }
    if (!(await exists(memoryPath)))
      await atomic(memoryPath, renderMemory([], 0));
  });
  const guarded = async (fn) => {
    await ready;
    return run(fn);
  };
  async function workflow() {
    const text = await readFile(workflowPath, "utf8"),
      state = await json(workflowStatePath),
      hash = hashText(text);
    let compiled;
    try {
      compiled = compileWorkflow(text);
    } catch (error) {
      const activeText = await readFile(
        join(library, "workflows", state.hash + ".md"),
        "utf8",
      );
      return {
        text,
        activeText,
        initial: await readFile(initialPath, "utf8"),
        revision: state.revision,
        hash: state.hash,
        compiled: compileWorkflow(activeText),
        error: error.message,
      };
    }
    if (hash !== state.hash) {
      state.undo.push(state.hash);
      state.undo = state.undo.slice(-20);
      state.hash = hash;
      state.revision++;
      await atomic(join(library, "workflows", hash + ".md"), text);
      await atomic(workflowStatePath, JSON.stringify(state));
    }
    return {
      text,
      initial: await readFile(initialPath, "utf8"),
      revision: state.revision,
      hash,
      compiled,
    };
  }
  async function writeWorkflow(text, expected, undo = false) {
    compileWorkflow(text);
    if (expected !== undefined)
      assertRevision((await json(workflowStatePath)).revision, expected);
    const current = await json(workflowStatePath);
    const hash = hashText(text);
    if (undo) current.undo.pop();
    else current.undo.push(current.hash);
    current.undo = current.undo.slice(-20);
    current.hash = hash;
    current.revision++;
    await atomic(join(library, "workflows", hash + ".md"), text);
    await atomic(workflowPath, text);
    await atomic(workflowStatePath, JSON.stringify(current));
  }
  async function registry() {
    return json(registryPath);
  }
  async function snapshot() {
    let currentWorkflow;
    try {
      currentWorkflow = await workflow();
    } catch (error) {
      const state = await json(workflowStatePath);
      currentWorkflow = {
        text: await readFile(workflowPath, "utf8"),
        initial: await readFile(initialPath, "utf8"),
        revision: state.revision,
        hash: state.hash,
        error: error.message,
      };
    }
    let memory;
    try {
      memory = await readMemoryFile(memoryPath);
    } catch (error) {
      const text = await readFile(memoryPath, "utf8");
      memory = {
        text,
        revision: -1,
        bytes: Buffer.byteLength(text),
        entries: [],
        error: error.message,
      };
    }
    return {
      skills: (await registry()).skills,
      tags: await json(taxonomyPath),
      workflow: currentWorkflow,
      memory,
    };
  }
  function skillRoot(skill) {
    return skill.builtin
      ? join(resources, "skills", skill.resourceRoot)
      : join(skillsRoot, "user", skill.id, skill.version);
  }
  async function activeSkill(id) {
    const skill = (await registry()).skills.find((s) => s.id === id);
    if (!skill || !skill.enabled || !skill.compatible)
      throw new Error(`Skill unavailable: ${id}`);
    await verifySkill(skillRoot(skill), skill.hash);
    return skill;
  }
  async function tagsClosure(tagIds) {
    const tags = await json(taxonomyPath),
      ids = new Set(tagIds);
    for (const id of [...ids]) {
      let tag = tags.find((t) => t.id === id);
      const seen = new Set();
      while (tag?.parentId && !seen.has(tag.parentId)) {
        seen.add(tag.parentId);
        ids.add(tag.parentId);
        tag = tags.find((t) => t.id === tag.parentId);
      }
    }
    return ids;
  }
  return {
    getSnapshot: () => guarded(snapshot),
    loadWorkflow: () => guarded(workflow),
    getTaxonomy: () => guarded(() => json(taxonomyPath)),
    readMemory: (tagIds = []) =>
      guarded(async () => {
        const memory = await readMemoryFile(memoryPath);
        const ids = await tagsClosure(tagIds);
        return {
          ...memory,
          entries: memory.entries.filter(
            (e) =>
              e.status === "enabled" &&
              e.tagIds.some((t) => t === "*" || ids.has(t)),
          ),
          text: renderMemory(
            memory.entries.filter(
              (e) =>
                e.status === "enabled" &&
                e.tagIds.some((t) => t === "*" || ids.has(t)),
            ),
            memory.revision,
          ),
          hash: memory.hash,
        };
      }),
    appendMemory: (entry) => guarded(() => appendMemoryFile(memoryPath, entry)),
    loadSkill: (id) =>
      guarded(async () => {
        const skill = await activeSkill(id);
        return {
          ...skill,
          text: await readResource(skillRoot(skill), "SKILL.md"),
        };
      }),
    readSkillResource: (id, path) =>
      guarded(async () => {
        const skill = await activeSkill(id);
        return readResource(skillRoot(skill), path);
      }),
    resolveSkills: (tagIds = [], explicitIds = []) =>
      guarded(async () => {
        const tags = await tagsClosure(tagIds),
          all = (await registry()).skills.filter(
            (s) => s.enabled && s.compatible,
          ),
          selected = [];
        for (const id of explicitIds)
          if (!all.some((s) => s.id === id))
            throw new Error(`Skill unavailable: ${id}`);
        const score = (s) =>
          explicitIds.includes(s.id)
            ? 1000
            : s.tags.some((t) => tagIds.includes(t))
              ? 100
              : s.tags.some((t) => tags.has(t))
                ? 50
                : s.tags.includes("*")
                  ? 0
                  : -1;
        const limits = {
          domain: 1,
          research: 2,
          writing: 1,
          review: 1,
          illustration: 1,
        };
        for (const [kind, max] of Object.entries(limits)) {
          const candidates = all
            .filter((s) => s.kind === kind && score(s) >= 0)
            .sort(
              (a, b) =>
                score(b) - score(a) ||
                (b.priority ?? 0) - (a.priority ?? 0) ||
                a.id.localeCompare(b.id),
            );
          if (
            candidates.length > max &&
            max === 1 &&
            score(candidates[0]) === score(candidates[1]) &&
            (candidates[0].priority ?? 0) === (candidates[1].priority ?? 0) &&
            JSON.stringify(candidates[0].sourcePolicy) !==
              JSON.stringify(candidates[1].sourcePolicy)
          )
            throw new Error(
              "Skill selection is ambiguous; explicitly choose a Skill",
            );
          selected.push(...candidates.slice(0, max));
        }
        if (!selected.some((s) => s.kind === "domain"))
          throw new Error(
            "No enabled compatible domain Skill or fallback Skill",
          );
        return selected;
      }),
    dispatch: (action, payload = {}) =>
      guarded(async () => {
        if (action === "get") return snapshot();
        if (action === "skill.inspect") {
          const skill = (await registry()).skills.find(
            (s) => s.id === payload.id,
          );
          if (!skill) throw new Error("Unknown Skill");
          return {
            ...(await snapshot()),
            inspectedSkill: {
              ...skill,
              text: await readResource(skillRoot(skill), "SKILL.md"),
            },
          };
        }
        if (action === "skill.import") {
          const reg = await registry();
          const tags = await json(taxonomyPath);
          if (
            payload.tags &&
            (!Array.isArray(payload.tags) ||
              payload.tags.some(
                (id) =>
                  id !== "*" && !tags.some((t) => t.id === id && !t.deleted),
              ))
          )
            throw new Error("Unknown Skill tag");
          if (payload.kind && !kinds.includes(payload.kind))
            throw new Error("Invalid Skill kind");
          const imported = await importSkill(skillsRoot, reg, payload);
          await atomic(registryPath, JSON.stringify(reg, null, 2));
        } else if (
          ["skill.toggle", "skill.delete", "skill.bind"].includes(action)
        ) {
          const reg = await registry(),
            skill = reg.skills.find((s) => s.id === payload.id);
          if (!skill) throw new Error("Unknown Skill");
          if (action === "skill.toggle") {
            if (typeof payload.enabled !== "boolean")
              throw new Error("enabled must be boolean");
            if (payload.enabled && !skill.compatible)
              throw new Error(
                "Skill incompatible: " + skill.compatibilityError,
              );
            skill.enabled = payload.enabled;
          } else if (action === "skill.delete") {
            if (skill.builtin)
              throw new Error("Builtin Skill cannot be deleted");
            reg.skills = reg.skills.filter((s) => s.id !== payload.id);
            reg.history.push({ ...skill, enabled: false, deleted: true });
            await atomic(registryPath, JSON.stringify(reg, null, 2));
            await rm(join(skillsRoot, "user", skill.id), {
              recursive: true,
              force: true,
            });
          } else {
            if (skill.builtin)
              throw new Error("Builtin Skill bindings cannot be modified");
            const tags = await json(taxonomyPath);
            if (payload.tags) {
              if (
                !Array.isArray(payload.tags) ||
                payload.tags.some(
                  (t) => t !== "*" && !tags.some((x) => x.id === t),
                )
              )
                throw new Error("Unknown Skill tags");
              skill.tags = payload.tags;
            }
            if (payload.kind) {
              if (!kinds.includes(payload.kind))
                throw new Error("Unknown Skill kind");
              skill.kind = payload.kind;
            }
          }
          await atomic(registryPath, JSON.stringify(reg, null, 2));
        } else if (action === "workflow.save") {
          try {
            await workflow();
          } catch (error) {
            if (!error.message.startsWith("Invalid workflow:")) throw error;
          }
          assertRevision(
            (await json(workflowStatePath)).revision,
            payload.expectedRevision,
          );
          await writeWorkflow(payload.text, payload.expectedRevision);
        } else if (action === "workflow.reset")
          await writeWorkflow(await readFile(initialPath, "utf8"));
        else if (action === "workflow.undo") {
          const state = await json(workflowStatePath);
          if (!state.undo.length)
            throw new Error("No workflow version to undo");
          await writeWorkflow(
            await readFile(
              join(library, "workflows", state.undo.at(-1) + ".md"),
              "utf8",
            ),
            undefined,
            true,
          );
        } else if (action === "memory.save") {
          const current = await readMemoryFile(memoryPath);
          assertRevision(current.revision, payload.expectedRevision);
          const parsed = parseMemory(payload.text);
          await writeMemoryFile(
            memoryPath,
            parsed.entries,
            current.revision + 1,
          );
        } else if (action === "memory.clear") {
          let revision = -1;
          try {
            revision = (await readMemoryFile(memoryPath)).revision;
          } catch {}
          if (payload.expectedRevision !== undefined)
            assertRevision(revision, payload.expectedRevision);
          await writeMemoryFile(memoryPath, [], revision + 1);
        } else if (action === "memory.append") {
          if (payload.expectedRevision !== undefined) {
            const current = await readMemoryFile(memoryPath);
            assertRevision(current.revision, payload.expectedRevision);
          }
          const { expectedRevision, ...entry } = payload;
          await appendMemoryFile(memoryPath, entry);
        } else if (action === "memory.toggle" || action === "memory.delete") {
          const current = await readMemoryFile(memoryPath);
          assertRevision(current.revision, payload.expectedRevision);
          if (!current.entries.some(entry => entry.id === payload.id)) throw new Error("Unknown memory entry");
          if (action === "memory.toggle" && typeof payload.enabled !== "boolean") throw new Error("Invalid memory status");
          const entries = action === "memory.delete" ? current.entries.filter(entry => entry.id !== payload.id)
            : current.entries.map(entry => entry.id === payload.id ? { ...entry, status: payload.enabled ? "enabled" : "disabled" } : entry);
          await writeMemoryFile(memoryPath, entries, current.revision + 1);
        } else if (action === "tag.save") {
          const tags = await json(taxonomyPath);
          if (
            !tagPattern.test(payload.id) ||
            typeof payload.label !== "string" ||
            !payload.label.trim() ||
            (payload.aliases &&
              (!Array.isArray(payload.aliases) ||
                payload.aliases.some((a) => typeof a !== "string")))
          )
            throw new Error("Invalid taxonomy tag");
          if (
            payload.parentId &&
            !tags.some((t) => t.id === payload.parentId && !t.deleted)
          )
            throw new Error("Unknown parent tag");
          let parent = payload.parentId;
          const visited = new Set([payload.id]);
          while (parent) {
            if (visited.has(parent)) throw new Error("Taxonomy parent cycle");
            visited.add(parent);
            parent = tags.find((t) => t.id === parent)?.parentId;
          }
          const index = tags.findIndex((t) => t.id === payload.id),
            old = tags[index];
          const next = {
            ...old,
            id: payload.id,
            label: payload.label.trim(),
            parentId: payload.parentId,
            aliases: payload.aliases ?? old?.aliases ?? [],
            definition: payload.definition ?? old?.definition ?? "",
            examples: payload.examples ?? old?.examples ?? [],
            counterexamples:
              payload.counterexamples ?? old?.counterexamples ?? [],
          };
          if (index < 0) tags.push(next);
          else tags[index] = next;
          await atomic(taxonomyPath, JSON.stringify(tags, null, 2));
        } else if (action === "tag.delete") {
          const tags = await json(taxonomyPath),
            tag = tags.find((t) => t.id === payload.id);
          if (!tag) throw new Error("Unknown tag");
          tag.deleted = true;
          await atomic(taxonomyPath, JSON.stringify(tags, null, 2));
        } else throw new Error(`Unsupported configuration action: ${action}`);
        return snapshot();
      }),
  };
}
