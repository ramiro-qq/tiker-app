import { capability as tool } from "../sdk/runner.mjs";
import { z } from "zod";
export function createTools({
  host,
  store,
  skillIds,
  signal,
  getState = () => ({}),
  checkMaterial,
}) {
  const tools = [
    tool(
      ({ claimId, chunkIds }) => {
        const state = getState();
        const ids = new Set(
          chunkIds ??
            state.claims?.find((c) => c.claimId === claimId)?.chunkIds ??
            [],
        );
        const chunks = (state.chunks ?? []).filter((c) => ids.has(c.chunkId));
        if (chunks.length !== ids.size)
          throw Error("Unknown original evidence chunk");
        const sourceIds = new Set(chunks.map((c) => c.sourceId));
        return {
          chunks,
          sources: (state.sources ?? [])
            .filter((s) => sourceIds.has(s.sourceId))
            .map(
              ({
                sourceId,
                title,
                url,
                contentHash,
                retrievedAt,
                declaredVersion,
                commit,
              }) => ({
                sourceId,
                title,
                url,
                contentHash,
                retrievedAt,
                declaredVersion,
                commit,
              }),
            ),
        };
      },
      {
        name: "get_evidence",
        description:
          "Read original evidence chunks and source provenance; summaries are not evidence.",
        schema: z.object({
          claimId: z.string().optional(),
          chunkIds: z.array(z.string()).optional(),
        }),
      },
    ),
    tool(
      ({ draft }) => {
        if (!checkMaterial) throw Error("Material checker unavailable");
        return checkMaterial(draft);
      },
      {
        name: "check_material",
        description:
          "Run mandatory deterministic citation, coverage and format checks; never publishes.",
        schema: z.object({
          draft: z.object({
            markdown: z.string(),
            claimMap: z.array(
              z.object({
                paragraph: z.string(),
                claimId: z.string(),
                chunkIds: z.array(z.string()),
              }),
            ),
          }),
        }),
      },
    ),
    tool((p) => host("host.search", p, signal), {
      name: "search_web",
      description:
        "Discover public source URLs. Search snippets are not evidence.",
      schema: z.object({
        query: z.string(),
        channel: z.string().optional(),
        domains: z.array(z.string()).optional(),
        limit: z.number().int().min(1).max(10).optional(),
      }),
    }),
    tool((p) => host("host.fetch", p, signal), {
      name: "fetch_page",
      description: "Read public source body.",
      schema: z.object({
        url: z.string().url(),
        scoped: z.boolean().optional(),
        query: z.string().optional(),
      }),
    }),
    tool((p) => host("host.github", p, signal), {
      name: "read_github",
      description: "Read public GitHub original files.",
      schema: z.object({
        url: z.string().url(),
        scoped: z.boolean().optional(),
        query: z.string().optional(),
      }),
    }),
    tool(
      async ({ skillId }) => {
        if (!skillIds.includes(skillId)) throw Error("Skill not resolved");
        return store.loadSkill(skillId);
      },
      {
        name: "load_skill",
        description: "Load one resolved enabled skill method.",
        schema: z.object({ skillId: z.string() }),
      },
    ),
    tool(
      async ({ skillId, path }) => {
        if (!skillIds.includes(skillId)) throw Error("Skill not resolved");
        return store.readSkillResource(skillId, path);
      },
      {
        name: "read_skill_resource",
        description: "Read one resolved skill resource, never execute it.",
        schema: z.object({ skillId: z.string(), path: z.string() }),
      },
    ),
    tool(({ tagIds }) => store.readMemory(tagIds), {
      name: "read_learning_memory",
      description: "Reread current applicable library memory.",
      schema: z.object({ tagIds: z.array(z.string()) }),
    }),
  ];
  return new Map(tools.map((t) => [t.name, t]));
}
