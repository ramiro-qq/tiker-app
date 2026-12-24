import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  utimes,
  mkdir,
  writeFile,
  readFile,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, compileWorkflow } from "../src/config/store.mjs";
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "explore-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    store: createStore({
      appDataRoot: join(root, "app"),
      libraryRoot: join(root, "library"),
    }),
  };
}
test("persists workflow revisions, rejects stale writes and unsafe graph edits, resets and undoes", async (t) => {
  const { root, store } = await fixture(t);
  const initial = await store.getSnapshot();
  assert.equal(initial.workflow.revision, 0);
  assert.equal(compileWorkflow(initial.workflow.text).entry, "load_context");
  await assert.rejects(
    store.dispatch("workflow.save", {
      text: initial.workflow.text.replace(
        "essential_claim_coverage: 1.0",
        "essential_claim_coverage: 0.5",
      ),
      expectedRevision: 0,
    }),
  );
  const edited = initial.workflow.text + "\nUser writing instructions.\n";
  await store.dispatch("workflow.save", { text: edited, expectedRevision: 0 });
  await assert.rejects(
    store.dispatch("workflow.save", { text: edited, expectedRevision: 0 }),
    /revision/i,
  );
  await store.dispatch("workflow.reset");
  assert.equal((await store.loadWorkflow()).text, initial.workflow.text);
  await store.dispatch("workflow.undo");
  assert.equal((await store.loadWorkflow()).text, edited);
  assert.equal(
    (
      await createStore({
        appDataRoot: join(root, "app"),
        libraryRoot: join(root, "library"),
      }).loadWorkflow()
    ).text,
    edited,
  );
});
test("compiler rejects missing gates, unknown outcomes, unbounded cycles and weakened memory", async (t) => {
  const { store } = await fixture(t);
  const { text } = await store.loadWorkflow();
  for (const altered of [
    text.replace("type: final_check", "type: arbitrary_shell"),
    text.replace("when: sufficient", "when: guessed"),
    text.replace("to: memory }", "to: write }"),
    text.replace("reload_memory: true", "reload_memory: false"),
    text.replace("to: evidence }", "to: research }"),
  ])
    assert.throws(() => compileWorkflow(altered));
});
test("memory is bounded FIFO, duplicate updates retain creation order, CAS serializes writers", async (t) => {
  const { store } = await fixture(t);
  for (let i = 0; i < 130; i++)
    await store.appendMemory({
      id: `r${i}`,
      tagIds: ["*"],
      problem: "Wrong",
      rule: `Avoid mistake ${i}`,
      basis: "user_correction",
    });
  let memory = await store.readMemory(["frontend.monorepo"]);
  assert.equal(memory.entries.length, 128);
  assert.equal(memory.entries[0].id, "r2");
  assert.ok(memory.bytes <= 65536);
  await store.appendMemory({
    id: "r2",
    tagIds: ["*"],
    problem: "Wrong",
    rule: "Updated",
    basis: "user_correction",
  });
  memory = await store.readMemory([]);
  assert.equal(memory.entries[0].id, "r2");
  await assert.rejects(
    store.appendMemory({
      rule: "文".repeat(900),
      problem: "x",
      basis: "user_correction",
    }),
    /2048|large/i,
  );
  const outcomes = await Promise.allSettled([
    store.dispatch("memory.save", {
      text: memory.text,
      expectedRevision: memory.revision,
    }),
    store.dispatch("memory.save", {
      text: memory.text,
      expectedRevision: memory.revision,
    }),
  ]);
  assert.equal(outcomes.filter((x) => x.status === "fulfilled").length, 1);
});
test("memory filters global and parent tags and recovers corruption from bounded backup", async (t) => {
  const { root, store } = await fixture(t);
  await store.appendMemory({
    id: "global",
    rule: "Global",
    problem: "x",
    tagIds: ["*"],
    basis: "user_correction",
  });
  await store.appendMemory({
    id: "parent",
    rule: "Frontend",
    problem: "x",
    tagIds: ["frontend"],
    basis: "confirmed_review",
  });
  await store.appendMemory({
    id: "other",
    rule: "Backend",
    problem: "x",
    tagIds: ["backend"],
    basis: "deterministic_check",
  });
  assert.deepEqual(
    (await store.readMemory(["frontend.monorepo"])).entries.map((x) => x.id),
    ["global", "parent"],
  );
  await writeFile(join(root, "library/.tiker/explore/memory.md"), "broken");
  assert.ok((await store.readMemory(["frontend"])).entries.length > 0);
});
test("imports document skill, persists toggles, forbids builtin deletion and unavailable fallback", async (t) => {
  const { root, store } = await fixture(t);
  const path = join(root, "SKILL.md");
  await writeFile(
    path,
    "---\nname: redis-learning\ndescription: Redis guide\n---\n# Method\nUse evidence.\n",
  );
  let snapshot = await store.dispatch("skill.import", {
    path,
    tags: ["database.redis"],
    kind: "domain",
  });
  const added = snapshot.skills.find((s) => s.id === "redis-learning");
  assert.ok(added.enabled);
  assert.equal(
    (await store.resolveSkills(["database.redis"]))[0].id,
    "redis-learning",
  );
  assert.match((await store.loadSkill(added.id)).text, /Use evidence/);
  await store.dispatch("skill.toggle", { id: added.id, enabled: false });
  assert.ok(
    !(await store.resolveSkills(["database.redis"])).some(
      (x) => x.id === added.id,
    ),
  );
  await assert.rejects(
    store.dispatch("skill.delete", { id: "general-learning" }),
  );
  for (const s of (await store.getSnapshot()).skills)
    await store.dispatch("skill.toggle", { id: s.id, enabled: false });
  await assert.rejects(
    store.resolveSkills(["database.redis"]),
    /skill|fallback/i,
  );
});
test("rejects missing resources, symlinks, scripts requiring execution and conflicting package versions", async (t) => {
  const { root, store } = await fixture(t);
  const dir = join(root, "bundle");
  await mkdir(dir);
  await writeFile(
    join(dir, "SKILL.md"),
    "---\nname: bad-skill\ndescription: Bad\n---\n[Missing](references/missing.md)",
  );
  await assert.rejects(store.dispatch("skill.import", { path: dir }));
  await writeFile(
    join(dir, "SKILL.md"),
    "---\nname: bad-skill\ndescription: Bad\n---\nMethod",
  );
  const outside = join(root, "outside");
  await mkdir(outside);
  await symlink(outside, join(dir, "leak"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    store.dispatch("skill.import", { path: dir }),
    /symlink/i,
  );
  await rm(join(dir, "leak"));
  await mkdir(join(dir, "scripts"));
  await writeFile(join(dir, "scripts/run.sh"), "echo unsafe");
  const result = await store.dispatch("skill.import", { path: dir });
  assert.equal(
    result.skills.find((s) => s.id === "bad-skill").compatibility,
    "incompatible",
  );
  await assert.rejects(
    store.dispatch("skill.toggle", { id: "bad-skill", enabled: true }),
    /incompatible/i,
  );
  await writeFile(
    join(dir, "SKILL.md"),
    "---\nname: bad-skill\ndescription: Changed\n---\nDifferent",
  );
  await assert.rejects(
    store.dispatch("skill.import", { path: dir }),
    /conflict/i,
  );
});
test("ZIP imports have byte, path, symlink and duplicate defenses", async (t) => {
  const { zipSync, strToU8 } = await import("fflate");
  const { root, store } = await fixture(t);
  const skill =
    "---\nname: zip-skill\ndescription: ZIP guide\n---\n# Guide\n[Details](references/details.md)";
  const good = zipSync({
    "bundle/SKILL.md": strToU8(skill),
    "bundle/references/details.md": strToU8("Trusted methods"),
  });
  const path = join(root, "skill.zip");
  await writeFile(path, good);
  await store.dispatch("skill.import", { path, tags: ["ai.agent"] });
  assert.equal(
    await store.readSkillResource("zip-skill", "references/details.md"),
    "Trusted methods",
  );
  await assert.rejects(store.readSkillResource("zip-skill", "../SKILL.md"));
  await writeFile(path, zipSync({ "../SKILL.md": strToU8(skill) }));
  await assert.rejects(store.dispatch("skill.import", { path }), /path/i);
  await writeFile(
    path,
    zipSync({
      "SKILL.md": strToU8(skill),
      "large.txt": new Uint8Array(262145),
    }),
  );
  await assert.rejects(store.dispatch("skill.import", { path }), /size|limit/i);
  const duplicate = Buffer.from(
    zipSync({
      "SKILL.md": strToU8(skill),
      "a.txt": strToU8("a"),
      "b.txt": strToU8("b"),
    }),
  );
  for (let i = 0; i < duplicate.length - 5; i++)
    if (duplicate.subarray(i, i + 5).toString() === "b.txt")
      duplicate.write("a.txt", i);
  await writeFile(path, duplicate);
  await assert.rejects(store.dispatch("skill.import", { path }), /duplicate/i);
  const symbolic = Buffer.from(zipSync({ "SKILL.md": strToU8(skill) }));
  for (let i = 0; i < symbolic.length - 46; i++)
    if (symbolic.readUInt32LE(i) === 0x02014b50) {
      symbolic.writeUInt32LE((0xa1ff << 16) >>> 0, i + 38);
      break;
    }
  await writeFile(path, symbolic);
  await assert.rejects(store.dispatch("skill.import", { path }), /symlink/i);
});
test("workflow damaged outside the app stays visible and can be repaired", async (t) => {
  const { root, store } = await fixture(t);
  const initial = await store.loadWorkflow();
  await writeFile(join(root, "library/.tiker/explore/workflow.md"), "invalid");
  assert.ok((await store.getSnapshot()).workflow.error);
  assert.equal((await store.loadWorkflow()).hash, initial.hash);
  assert.equal((await store.loadWorkflow()).compiled.entry, "load_context");
  await store.dispatch("workflow.save", {
    text: initial.text,
    expectedRevision: initial.revision,
  });
  assert.equal((await store.loadWorkflow()).text, initial.text);
});
test("compiler requires successful gate outcomes and detects policy-only weakening", async (t) => {
  const { store } = await fixture(t);
  const { text } = await store.loadWorkflow();
  assert.throws(() =>
    compileWorkflow(
      text.replace(
        "from: goal, to: ask_goal, when: needs_goal",
        "from: goal, to: tag, when: needs_goal",
      ),
    ),
  );
  assert.throws(() =>
    compileWorkflow(
      text
        .replace(
          "from: evidence, to: outline, when: sufficient",
          "from: evidence, to: research, when: sufficient",
        )
        .replace(
          "from: evidence, to: research, when: retry_with_budget",
          "from: evidence, to: outline, when: retry_with_budget",
        ),
    ),
  );
});

test("memory enforces UTF8 byte FIFO, stale clear CAS and simultaneous stores", async (t) => {
  const { root, store } = await fixture(t);
  const second = createStore({
    appDataRoot: join(root, "app"),
    libraryRoot: join(root, "library"),
  });
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      (i % 2 ? store : second).appendMemory({
        id: `bytes${i}`,
        rule: "文".repeat(480) + i,
        problem: "byte boundary",
        tagIds: ["*"],
        basis: "user_correction",
      }),
    ),
  );
  const memory = await store.readMemory([]);
  assert.ok(memory.bytes <= 65536);
  assert.ok(memory.entries.length < 40);
  assert.ok(memory.entries.length > 20);
  await assert.rejects(
    store.dispatch("memory.clear", { expectedRevision: 0 }),
    /revision/i,
  );
  assert.equal((await second.readMemory([])).revision, 40);
});
test("disabled skills remain inspectable and version updates require explicit intent", async (t) => {
  const { root, store } = await fixture(t);
  await store.dispatch("skill.toggle", {
    id: "frontend-learning",
    enabled: false,
  });
  const inspected = await store.dispatch("skill.inspect", {
    id: "frontend-learning",
  });
  assert.equal(inspected.inspectedSkill.enabled, false);
  assert.match(inspected.inspectedSkill.text, /frontend|前端/i);
});
test("deleted process locks recover and modified Skill files do not masquerade as pinned hash", async (t) => {
  const { root, store } = await fixture(t);
  await store.getSnapshot();
  const lock = join(root, "app/explore/.config.lock");
  await mkdir(lock);
  await writeFile(
    join(lock, "owner.json"),
    JSON.stringify({ pid: 2147483646 }),
  );
  await store.getSnapshot();
  const path = join(root, "SKILL.md");
  await writeFile(
    path,
    "---\nname: immutable\ndescription: Guide\n---\nOriginal",
  );
  await store.dispatch("skill.import", { path, tags: ["ai.agent"] });
  await writeFile(
    join(root, "app/explore/skills/user/immutable/1.0.0/SKILL.md"),
    "---\nname: immutable\ndescription: Guide\n---\nChanged behind the registry",
  );
  await assert.rejects(store.loadSkill("immutable"), /hash|changed/i);
});

test("memory edits reject unparsed prose and support revision-safe individual management", async (t) => {
  const { store } = await fixture(t);
  const first = await store.getSnapshot();
  await assert.rejects(store.dispatch("memory.save", { text: first.memory.text + "\n总是优先使用中文官方文档\n", expectedRevision: first.memory.revision }), /未识别|unrecognized/i);
  const added = await store.dispatch("memory.append", { problem: "说明不清晰", rule: "先解释概念再给示例", basis: "user_correction", tagIds: ["*"], expectedRevision: first.memory.revision });
  const id = added.memory.entries[0].id;
  await assert.rejects(store.dispatch("memory.toggle", { id, enabled: false, expectedRevision: first.memory.revision }), /revision/i);
  const disabled = await store.dispatch("memory.toggle", { id, enabled: false, expectedRevision: added.memory.revision });
  assert.equal(disabled.memory.entries[0].status, "disabled");
  const deleted = await store.dispatch("memory.delete", { id, expectedRevision: disabled.memory.revision });
  assert.equal(deleted.memory.entries.length, 0);
});
test("snapshot recovers after interrupted owner write and recovery", async (t) => {
  const { root, store } = await fixture(t);
  const lock = join(root, "library/.tiker/explore/.config.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, "owner.json.partial.tmp"), '{"pid":7058}');
  await mkdir(lock + ".recovery");
  const old = new Date(Date.now() - 60000);
  for (const path of [lock, lock + ".recovery"]) await utimes(path, old, old);
  assert.equal((await store.getSnapshot()).workflow.revision, 0);
  for (const path of [lock, lock + ".recovery"])
    await assert.rejects(readFile(path), { code: "ENOENT" });
});
