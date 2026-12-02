import { readFile, readdir, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join, basename, extname, dirname, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { parse } from "yaml";
import { atomic, json, exists } from "./io.mjs";
import { hashText } from "./workflow.mjs";
const toolSet = new Set([
  "search_web",
  "fetch_page",
  "read_github",
  "load_skill",
  "read_skill_resource",
  "read_learning_memory",
  "get_evidence",
  "check_material",
]);
const kinds = ["domain", "research", "writing", "review", "illustration"];
const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function safePath(name) {
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    name.split("/").some((x) => x === ".." || x === "." || !x)
  )
    throw new Error("Unsafe Skill resource path");
  return name.normalize("NFC");
}
function checkFiles(files) {
  if (files.size > 200) throw new Error("Skill exceeds 200 files");
  let total = 0;
  for (const [path, data] of files) {
    safePath(path);
    total += data.length;
    if (path.endsWith("SKILL.md") && data.length > 65536)
      throw new Error("SKILL.md exceeds 64 KiB");
    if (data.length > 262144) throw new Error("Skill resource exceeds 256 KiB");
  }
  if (total > 30 * 1024 * 1024) throw new Error("Skill exceeds 30 MiB");
}
export function unpackZip(bytes) {
  if (bytes.length > 10 * 1024 * 1024) throw new Error("ZIP exceeds 10 MiB");
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--)
    if (
      bytes.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + bytes.readUInt16LE(i + 20) === bytes.length
    ) {
      end = i;
      break;
    }
  if (end < 0) throw new Error("Invalid ZIP directory");
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6))
    throw new Error("Multipart ZIP unsupported");
  const count = bytes.readUInt16LE(end + 10);
  if (count > 400 || count !== bytes.readUInt16LE(end + 8))
    throw new Error("ZIP exceeds entry limit");
  let cursor = bytes.readUInt32LE(end + 16);
  const centralEnd = cursor + bytes.readUInt32LE(end + 12);
  if (centralEnd !== end) throw new Error("Invalid ZIP bounds");
  const files = new Map(),
    seen = new Set();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > centralEnd || bytes.readUInt32LE(cursor) !== 0x02014b50)
      throw new Error("Invalid ZIP entry");
    const flags = bytes.readUInt16LE(cursor + 8),
      method = bytes.readUInt16LE(cursor + 10),
      compressed = bytes.readUInt32LE(cursor + 20),
      size = bytes.readUInt32LE(cursor + 24),
      nameLen = bytes.readUInt16LE(cursor + 28),
      extra = bytes.readUInt16LE(cursor + 30),
      comment = bytes.readUInt16LE(cursor + 32),
      attr = bytes.readUInt32LE(cursor + 38),
      offset = bytes.readUInt32LE(cursor + 42);
    if (
      flags & 1 ||
      ![0, 8].includes(method) ||
      ((attr >>> 16) & 0xf000) === 0xa000
    )
      throw new Error("Encrypted, unsupported, or symlink ZIP entry");
    const raw = new TextDecoder("utf8", { fatal: true }).decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLen),
    );
    const folder = raw.endsWith("/");
    const name = safePath(folder ? raw.slice(0, -1) : raw);
    if (seen.has(name)) throw new Error("Duplicate normalized ZIP path");
    seen.add(name);
    cursor += 46 + nameLen + extra + comment;
    if (cursor > centralEnd) throw new Error("Invalid ZIP directory size");
    if (folder) continue;
    if (
      files.size >= 200 ||
      size > 262144 ||
      (total += size) > 30 * 1024 * 1024
    )
      throw new Error("ZIP extraction size limit");
    if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50)
      throw new Error("Invalid ZIP local header");
    const localNameLen = bytes.readUInt16LE(offset + 26),
      localExtra = bytes.readUInt16LE(offset + 28);
    if (
      !bytes
        .subarray(offset + 30, offset + 30 + localNameLen)
        .equals(Buffer.from(raw))
    )
      throw new Error("Conflicting ZIP local path");
    const start = offset + 30 + localNameLen + localExtra;
    if (start + compressed > bytes.readUInt32LE(end + 16))
      throw new Error("Invalid ZIP data bounds");
    const data =
      method === 0
        ? bytes.subarray(start, start + compressed)
        : inflateRawSync(bytes.subarray(start, start + compressed), {
            maxOutputLength: Math.min(size + 1, 262145),
          });
    if (data.length !== size) throw new Error("ZIP actual size mismatch");
    files.set(name, data);
  }
  if (cursor !== centralEnd) throw new Error("Invalid ZIP entries");
  checkFiles(files);
  return files;
}
async function collect(path) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) throw new Error("Skill symlink rejected");
  if (stat.isFile()) {
    if (extname(path).toLowerCase() === ".zip") {
      if (stat.size > 10 * 1024 * 1024) throw new Error("ZIP exceeds 10 MiB");
      return unpackZip(await readFile(path));
    }
    if (basename(path) !== "SKILL.md")
      throw new Error("Select SKILL.md, a directory, or ZIP");
    if (stat.size > 65536) throw new Error("SKILL.md exceeds 64 KiB");
    return new Map([["SKILL.md", await readFile(path)]]);
  }
  if (!stat.isDirectory()) throw new Error("Unsupported Skill import");
  const files = new Map();
  async function walk(root, prefix = "") {
    for (const name of await readdir(root)) {
      const rel = safePath(prefix + name),
        full = join(root, name),
        info = await lstat(full);
      if (info.isSymbolicLink()) throw new Error("Skill symlink rejected");
      if (info.isDirectory()) {
        if (rel.split("/").length > 10)
          throw new Error("Skill directory depth limit");
        await walk(full, rel + "/");
      } else if (info.isFile()) {
        if (info.size > 262144 || files.size >= 200)
          throw new Error("Skill size limit");
        files.set(rel, await readFile(full));
      } else throw new Error("Unsupported Skill file");
    }
  }
  await walk(path);
  checkFiles(files);
  return files;
}
function metadata(files, options = {}) {
  const skill = files.get("SKILL.md");
  if (!skill) throw new Error("Skill package needs SKILL.md");
  const text = new TextDecoder("utf8", { fatal: true }).decode(skill),
    front = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!front) throw new Error("SKILL.md YAML metadata missing");
  const header = parse(front[1], { maxAliasCount: 0 });
  if (
    typeof header.name !== "string" ||
    !header.name.trim() ||
    typeof header.description !== "string" ||
    !header.description.trim()
  )
    throw new Error("Skill name and description required");
  const manifest = files.has("skill.json")
    ? JSON.parse(files.get("skill.json").toString("utf8"))
    : {
        schemaVersion: 1,
        id: header.name,
        version: "1.0.0",
        kind: options.kind ?? "domain",
        tags: options.tags ?? [],
        priority: 0,
        requiredTools: [],
        sourcePolicy: {},
        resources: [],
      };
  if (
    !idPattern.test(manifest.id) ||
    !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(manifest.version) ||
    manifest.schemaVersion !== 1 ||
    !kinds.includes(manifest.kind) ||
    !Array.isArray(manifest.tags) ||
    manifest.tags.some((t) => typeof t !== "string") ||
    !Array.isArray(manifest.requiredTools) ||
    !Array.isArray(manifest.resources) ||
    !Number.isFinite(manifest.priority ?? 0)
  )
    throw new Error("Invalid skill.json manifest");
  const resources = manifest.resources.map((x) =>
    typeof x === "string" ? x : x.path,
  );
  for (const resource of resources)
    if (!files.has(safePath(resource)))
      throw new Error(`Missing Skill resource: ${resource}`);
  for (const m of text.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
    const link = m[1];
    if (
      link.startsWith("references/") ||
      link.startsWith("assets/") ||
      link.startsWith("scripts/")
    )
      if (!files.has(safePath(link)))
        throw new Error(`Missing Skill resource: ${link}`);
  }
  const scripts =
    [...files.keys()].some((p) => p.startsWith("scripts/")) ||
    manifest.requiredTools.some((x) => !toolSet.has(x));
  const compatibilityError = scripts
    ? "This Skill requires scripts or tools unsupported by the local document runtime."
    : undefined;
  const hash = hashText(
    [...files]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, b]) => `${p}\0${hashText(b)}`)
      .join("\n"),
  );
  return {
    ...manifest,
    tags: options.tags ?? manifest.tags,
    kind: options.kind ?? manifest.kind,
    name: header.name,
    description: header.description,
    hash,
    compatibility: scripts ? "incompatible" : "compatible",
    compatible: !scripts,
    compatibilityError,
    enabled: !scripts,
    builtin: false,
  };
}
export async function builtinMetadata(root) {
  const items = [];
  for (const name of await readdir(root)) {
    const path = join(root, name);
    if ((await lstat(path)).isDirectory()) {
      const files = await collect(path);
      items.push({ ...metadata(files), builtin: true, resourceRoot: name });
    }
  }
  return items;
}
export async function importSkill(root, registry, options) {
  let files = await collect(options.path);
  if (!files.has("SKILL.md")) {
    const roots = [...files.keys()].filter((x) => x.endsWith("/SKILL.md"));
    if (roots.length !== 1)
      throw new Error("ZIP must contain exactly one Skill package");
    const prefix = roots[0].slice(0, -8);
    if ([...files.keys()].some((x) => !x.startsWith(prefix)))
      throw new Error("ZIP contains files outside Skill package");
    files = new Map([...files].map(([k, v]) => [k.slice(prefix.length), v]));
  }
  checkFiles(files);
  const meta = metadata(files, options);
  const old = registry.skills.find((x) => x.id === meta.id);
  if (old?.builtin) throw new Error("Cannot replace builtin Skill");
  if (old?.version === meta.version) {
    if (old.hash !== meta.hash)
      throw new Error("Skill version content conflict");
    return old;
  }
  if (old && !options.update)
    throw new Error("Existing Skill requires explicit update");
  const final = join(root, "user", meta.id, meta.version),
    temp = join(root, "user", `.import-${randomUUID()}`);
  await mkdir(temp, { recursive: true });
  try {
    for (const [rel, bytes] of files) {
      await mkdir(dirname(join(temp, rel)), { recursive: true });
      await atomic(join(temp, rel), bytes);
    }
    await mkdir(dirname(final), { recursive: true });
    if (await exists(final)) throw new Error("Skill version already installed");
    await rename(temp, final);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  if (old) {
    registry.history ??= [];
    registry.history.push(old);
  }
  registry.skills = registry.skills
    .filter((x) => x.id !== meta.id)
    .concat(meta);
  return meta;
}
export async function readResource(root, path) {
  const safe = safePath(path),
    full = resolve(root, safe);
  if (!full.startsWith(resolve(root) + sep))
    throw new Error("Resource escapes Skill");
  let cursor = root;
  for (const segment of safe.split("/")) {
    cursor = join(cursor, segment);
    if ((await lstat(cursor)).isSymbolicLink())
      throw new Error("Skill symlink rejected");
  }
  const stat = await lstat(full);
  if (!stat.isFile() || stat.size > 262144)
    throw new Error("Resource size/type limit");
  return new TextDecoder("utf8", { fatal: true }).decode(await readFile(full));
}
export { kinds, idPattern };

export async function verifySkill(root, expectedHash) {
  const files = await collect(root);
  const actual = hashText(
    [...files]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, b]) => `${p}\0${hashText(b)}`)
      .join("\n"),
  );
  if (actual !== expectedHash)
    throw new Error("Skill files changed: pinned content hash mismatch");
}
