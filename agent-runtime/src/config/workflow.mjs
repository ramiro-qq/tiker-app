import { parse } from "yaml";
import { createHash } from "node:crypto";
export const hashText = (text) =>
  createHash("sha256").update(text).digest("hex");
const outcomes = {
  load_context: [],
  classify_goal: ["needs_goal", "learning"],
  await_user: ["resumed"],
  match_tag: ["ambiguous", "confirmed"],
  resolve_skills: ["unavailable", "resolved"],
  plan_research: [],
  execute_research: [],
  assess_evidence: ["retry_with_budget", "needs_input", "sufficient"],
  plan_sections: [],
  reload_memory: [],
  write_current_section: [],
  review_current_section: [
    "rewrite_with_budget",
    "research_with_budget",
    "needs_input",
    "passed",
  ],
  advance_section: ["more_sections", "all_sections"],
  integrate_material: [],
  final_check: ["needs_input", "passed"],
  publish_material: [],
  append_confirmed_memory: [],
  end: [],
};
const maxima = {
  research_rounds: 5,
  fetch_pages: 60,
  readable_sources: 30,
  searches_per_round: 10,
  chapter_rewrites: 3,
  model_calls: 100,
  active_minutes: 30,
  tool_concurrency: 4,
};
function check(ok, message) {
  if (!ok) throw new Error(`Invalid workflow: ${message}`);
}
export function compileWorkflow(text) {
  check(
    typeof text === "string" && Buffer.byteLength(text) <= 262144,
    "file too large",
  );
  const blocks = [
    ...text.matchAll(/^```yaml workflow\s*\n([\s\S]*?)^```\s*$/gm),
  ];
  check(blocks.length === 1, "expected exactly one yaml workflow block");
  const graph = parse(blocks[0][1], { maxAliasCount: 0 });
  check(
    graph && Array.isArray(graph.nodes) && Array.isArray(graph.edges),
    "missing graph",
  );
  for (const [key, max] of Object.entries(maxima))
    check(
      Number.isInteger(graph.budgets?.[key]) &&
        graph.budgets[key] > 0 &&
        graph.budgets[key] <= max,
      `budget ${key}`,
    );
  check(
    Object.keys(graph.budgets).every((k) => k in maxima),
    "unknown budget",
  );
  const p = graph.policies;
  check(
    p?.source_mode === "evidence_required" &&
      p.required_url_scope === "provided_and_linked" &&
      p.no_source_action === "pause" &&
      p.memory_required_before_text === true &&
      p.essential_claim_coverage === 1 &&
      p.unresolved_blocker_action === "pause" &&
      p.execute_uploaded_scripts === false,
    "evidence and memory policies cannot be weakened",
  );
  for (const [key, max] of Object.entries({
    domain_max: 1,
    research_max: 2,
    writing_max: 1,
    review_max: 1,
  }))
    check(
      Number.isInteger(p.skill_selection?.[key]) &&
        p.skill_selection[key] >= 0 &&
        p.skill_selection[key] <= max,
      `skill selection ${key}`,
    );
  check(typeof p.fallback_skill === "string", "fallback skill");
  const nodes = new Map();
  for (const node of graph.nodes) {
    check(
      /^[a-z][a-z0-9_]*$/.test(node.id) && !nodes.has(node.id),
      "duplicate or invalid node id",
    );
    check(Object.hasOwn(outcomes, node.type), `unknown type ${node.type}`);
    nodes.set(node.id, node);
    check(
      Object.keys(node).every((k) =>
        ["id", "type", "instructions", "params"].includes(k),
      ),
      "unknown node field",
    );
    if (node.params) {
      const allowed =
        {
          await_user: ["question_source", "resume_schema"],
          match_tag: ["auto_score_min", "auto_margin_min"],
          integrate_material: ["reload_memory"],
        }[node.type] ?? [];
      check(
        Object.keys(node.params).every((k) => allowed.includes(k)),
        "unknown parameter",
      );
    }
    if (node.type === "match_tag")
      check(
        Number.isFinite(node.params?.auto_score_min) &&
          node.params.auto_score_min >= 0.8 &&
          node.params.auto_score_min <= 1 &&
          Number.isFinite(node.params.auto_margin_min) &&
          node.params.auto_margin_min >= 0.15 &&
          node.params.auto_margin_min <= 1,
        "tag confidence bounds",
      );
    if (node.type === "await_user")
      check(
        [
          "goal_answer",
          "tag_answer",
          "skill_resolution",
          "source_or_scope_answer",
        ].includes(node.params?.resume_schema) &&
          typeof node.params?.question_source === "string",
        "await user schema",
      );
    if (node.type === "integrate_material")
      check(
        node.params?.reload_memory === true,
        "integration must reload memory",
      );
  }
  check(nodes.has(graph.entry), "entry missing");
  for (const edge of graph.edges) {
    check(
      nodes.has(edge.from) && nodes.has(edge.to),
      "edge references missing node",
    );
    check(
      Object.keys(edge).every((k) => ["from", "to", "when"].includes(k)),
      "unknown edge field",
    );
  }
  for (const node of nodes.values()) {
    const edges = graph.edges.filter((e) => e.from === node.id),
      expected = outcomes[node.type];
    if (node.type === "end") {
      check(edges.length === 0, "end has outgoing edges");
      continue;
    }
    if (expected.length)
      check(
        edges.length === expected.length &&
          expected.every((x) => edges.filter((e) => e.when === x).length === 1),
        `outcomes for ${node.id}`,
      );
    else
      check(
        edges.length === 1 && !edges[0].when,
        `single unconditional exit for ${node.id}`,
      );
  }
  const reachable = (start, omit, edges = graph.edges) => {
    const seen = new Set();
    const todo = [start];
    while (todo.length) {
      const id = todo.pop();
      if (seen.has(id) || omit?.(nodes.get(id))) continue;
      seen.add(id);
      for (const edge of edges.filter((e) => e.from === id)) todo.push(edge.to);
    }
    return seen;
  };
  check(reachable(graph.entry).size === nodes.size, "unreachable nodes");
  const publishers = [...nodes.values()].filter(
    (n) => n.type === "publish_material",
  );
  check(publishers.length === 1, "exactly one publisher required");
  for (const gate of [
    "classify_goal",
    "match_tag",
    "resolve_skills",
    "assess_evidence",
    "plan_sections",
    "reload_memory",
    "write_current_section",
    "review_current_section",
    "integrate_material",
    "final_check",
  ])
    check(
      !reachable(graph.entry, (n) => n.type === gate).has(publishers[0].id),
      `publication bypasses ${gate}`,
    );
  for (const [type, outcome] of Object.entries({
    classify_goal: "learning",
    match_tag: "confirmed",
    resolve_skills: "resolved",
    assess_evidence: "sufficient",
    review_current_section: "passed",
    final_check: "passed",
  })) {
    const withoutSuccess = graph.edges.filter(
      (e) => !(nodes.get(e.from).type === type && e.when === outcome),
    );
    check(
      !reachable(graph.entry, null, withoutSuccess).has(publishers[0].id),
      `publication bypasses successful ${type}`,
    );
  }
  for (const node of nodes.values())
    if (node.type === "write_current_section")
      check(
        graph.edges
          .filter((e) => e.to === node.id)
          .every((e) => nodes.get(e.from).type === "reload_memory"),
        "writing bypasses fresh memory",
      );
  for (const edge of graph.edges.filter((e) => e.to === publishers[0].id))
    check(
      nodes.get(edge.from).type === "final_check" && edge.when === "passed",
      "publication must follow successful final check",
    );
  const auto = graph.edges.filter(
    (e) =>
      nodes.get(e.from).type !== "await_user" &&
      ![
        "retry_with_budget",
        "rewrite_with_budget",
        "research_with_budget",
        "more_sections",
      ].includes(e.when),
  );
  const visiting = new Set(),
    done = new Set();
  function visit(id) {
    check(!visiting.has(id), "unbounded automatic cycle");
    if (done.has(id)) return;
    visiting.add(id);
    for (const e of auto.filter((e) => e.from === id)) visit(e.to);
    visiting.delete(id);
    done.add(id);
  }
  for (const id of nodes.keys()) visit(id);
  const instructions = {};
  for (const m of text.matchAll(
    /^## 节点说明：([^\n]+)\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm,
  ))
    instructions[m[1].trim()] = m[2].trim();
  for (const n of nodes.values())
    if (n.instructions)
      check(
        Object.hasOwn(instructions, n.instructions),
        `missing instructions ${n.instructions}`,
      );
  return { ...graph, instructions };
}
