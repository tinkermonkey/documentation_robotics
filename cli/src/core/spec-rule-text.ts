/**
 * The spec's own words for a rule a model breaks (#2363), in one place for every validation error
 * and refused write: `dr validate`, `model_validate` and relationship staging.
 *
 * A rule violation (a slot the cardinality limits is taken, a source-predicate-target triple the
 * catalog has no entry for) used to carry the bare rule. This quotes what the spec says about it, read
 * from the spec and never written per error: the predicate's meaning (predicates.json), the
 * relationship's own description, the alternatives each node schema names ("Use X instead when ...",
 * `x-dr-distinguish`), and the other predicates the catalog allows between the same two types. It ends
 * with the question for the agent: how should this pattern be modelled with the spec?
 *
 * Evidence and a question, like a card's `sharedUse`: nothing here says which way the model is
 * wrong. A part two wholes compose may be one whole's part and the others' aggregate, or a library
 * element with an instance placed by each user: the agent reads the code and decides.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELATIONSHIPS_BY_SOURCE } from "../generated/relationship-index.js";

/** What the bundled spec says in words, by predicate, relationship and node type. */
export interface SpecRuleText {
  /** A predicate's meaning (`composes`: whole-part where the part cannot exist without the whole). */
  predicates: Map<string, { description: string; inverse?: string }>;
  /** A relationship entry's own description, by its id (`ux.view.composes.ux.actioncomponent`). */
  relationships: Map<string, string>;
  /** The alternatives a node type names, by spec node id: alternative spec node id → "when" clause. */
  distinguish: Map<string, Record<string, string>>;
}

/** The rule a model breaks: a link, and the link that holds its slot when cardinality is the rule. */
export interface BrokenRule {
  kind: "cardinality" | "triple";
  /** Spec node ids (`ux.view`). */
  sourceSpec: string;
  predicate: string;
  targetSpec: string;
  /** The rule as the tool states it (`'composes' has cardinality 'one-to-many'`). */
  statement?: string;
  /** For cardinality: the call that moves or removes the link already there. */
  holder?: { source: string; predicate: string; target: string };
}

const cache = new Map<string, Promise<SpecRuleText>>();

/** Read the spec's words from the bundled spec (cached per directory). */
export function loadSpecRuleText(bundledDir?: string): Promise<SpecRuleText> {
  const dir = bundledDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "schemas", "bundled");
  let loaded = cache.get(dir);
  if (!loaded) {
    loaded = read(dir);
    cache.set(dir, loaded);
  }
  return loaded;
}

async function readJson<T>(file: string): Promise<T | undefined> {
  if (!existsSync(file)) return undefined;
  return JSON.parse(await readFile(file, "utf8")) as T;
}

async function read(dir: string): Promise<SpecRuleText> {
  const text: SpecRuleText = { predicates: new Map(), relationships: new Map(), distinguish: new Map() };
  const base = await readJson<{ predicates?: Record<string, { description?: string; inverse?: string }> }>(path.join(dir, "base.json"));
  for (const [name, p] of Object.entries(base?.predicates ?? {})) {
    if (p.description) text.predicates.set(name, { description: p.description, ...(p.inverse ? { inverse: p.inverse } : {}) });
  }
  const manifest = await readJson<{ layers?: Array<{ id: string }> }>(path.join(dir, "manifest.json"));
  for (const { id } of manifest?.layers ?? []) {
    const layer = await readJson<{
      nodeSchemas?: Record<string, { "x-dr-distinguish"?: Record<string, string> }>;
      relationshipSchemas?: Record<string, { description?: string }>;
    }>(path.join(dir, `${id}.json`));
    for (const [type, schema] of Object.entries(layer?.nodeSchemas ?? {})) {
      const distinguish = schema["x-dr-distinguish"];
      if (distinguish && typeof distinguish === "object") text.distinguish.set(`${id}.${type}`, distinguish);
    }
    for (const [relId, rel] of Object.entries(layer?.relationshipSchemas ?? {})) {
      if (rel.description) text.relationships.set(relId, rel.description);
    }
  }
  return text;
}

/** First sentence-sized piece of a spec description, for a line of an error. */
function brief(text: string, max = 280): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * The spec's explanation of a broken rule, as lines to append to the error: why the rule holds,
 * the relationship's own description, the alternatives the spec names, and the question.
 */
export function explainRule(text: SpecRuleText | undefined, rule: BrokenRule): string[] {
  const { sourceSpec, predicate, targetSpec } = rule;
  const lines: string[] = [];
  const meaning = text?.predicates.get(predicate);
  if (meaning) lines.push(`Why: "${predicate}" means ${brief(meaning.description)}`);
  const own = text?.relationships.get(`${sourceSpec}.${predicate}.${targetSpec}`);
  if (own) lines.push(`The spec's description of ${sourceSpec} --[${predicate}]--> ${targetSpec}: ${brief(own)}`);

  const alternatives: string[] = [];
  for (const spec of [...new Set([targetSpec, sourceSpec])]) {
    for (const [alt, when] of Object.entries(text?.distinguish.get(spec) ?? {})) {
      alternatives.push(`${alt} instead of ${spec} when ${brief(when, 200)}`);
    }
  }
  if (alternatives.length) lines.push(`Types the spec names as alternatives: ${alternatives.slice(0, 6).join("; ")}`);

  const others = (RELATIONSHIPS_BY_SOURCE.get(sourceSpec) ?? [])
    .filter((r) => r.destinationSpecNodeId === targetSpec && r.predicate !== predicate)
    .map((r) => r.predicate);
  const described = [...new Set(others)].map((p) => {
    const d = text?.predicates.get(p)?.description;
    return d ? `"${p}" (${brief(d, 120)})` : `"${p}"`;
  });
  if (described.length) lines.push(`Other predicates the catalog allows between ${sourceSpec} and ${targetSpec}: ${described.join("; ")}`);

  const reads = [...new Set([sourceSpec, targetSpec])].map((s) => `spec_type ${s}`).join(", ");
  lines.push(
    `How should this pattern be modelled with the spec? Read the code behind it, then ${reads}${alternatives.length ? " and the alternatives above" : ""}` +
      (rule.holder
        ? `, and decide: keep ${rule.holder.source} --[${rule.holder.predicate}]--> ${rule.holder.target} and relate this one another way, ` +
          "move it (relationship_delete, then add), or model the part another way. Nothing was changed for you."
        : ", and decide whether to use another predicate, another type for an end, or drop the link. Nothing was changed for you.")
  );
  return lines;
}

/** The lines of {@link explainRule} as one paragraph for a message. */
export function explainRuleText(text: SpecRuleText | undefined, rule: BrokenRule): string {
  return explainRule(text, rule)
    .map((line) => (/[.?!…]$/.test(line) ? line : `${line}.`))
    .join(" ");
}
