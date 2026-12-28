/**
 * A project's own extraction rules: decisions about what its code is, stated once and kept with
 * the model in `documentation-robotics/extraction-rules.yaml` (committed, so every checkout and
 * every later run applies them).
 *
 * A rule says which code it covers (`where`: files, label, visibility, nesting, a name or
 * declaration pattern, the type of the element that owns the symbol) and what that code is (`as`:
 * a `layer.type`, or `none` for "not a model element"), with the reason. A relationship rule
 * (`relationship`: source, predicate, target; `as: none`) says a relationship extraction would
 * stage is not one.
 *
 * Order (src/analyzers/extraction-plan.ts and docs/analyzers/CASCADE_DESIGN.md):
 * 1. an element that already names the symbol wins: rules never touch it;
 * 2. a decision recorded for that one card (codebase_extract `reject`);
 * 3. a project rule that says `none`;
 * 4. a project rule that names a type, or says `suggestion` (take each card's own suggestion).
 * Tier 0, the node mapping, route recognition and Tier 1 only suggest (#1492): a card carries their
 * suggestion, and a rule or a decide item is the agent's decision about it. Every rule that says
 * `none` is applied before any rule that names a type, whatever their order and wherever they come
 * from (the call's `decide` or the file). Among `none` rules, and among typed rules, the first that
 * matches wins (the call's items first, then the file's, in order). A decision on one card (2)
 * wins over every rule.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Minimatch } from "minimatch";
import { parse as parseYAML } from "yaml";
import { stringifyDrYaml } from "../core/dr-yaml.js";
import { isValidLayer } from "../generated/layer-registry.js";
import { isValidNodeType } from "../generated/node-types.js";
import { RELATIONSHIPS_BY_PREDICATE } from "../generated/relationship-index.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { DECISION_RECORD_LABEL, CARD_FIELDS, CARD_LABELS } from "./cards/build.js";
import { extractedSymbolOf, type ExtractedSymbol, type ExtractionGraph } from "./cards/extract.js";
import { TEST_CASE_LABEL, TEST_SUITE_LABEL } from "./cards/test-cases.js";
import { NESTED_VISIBILITY, visibilityMatches, type Visibility } from "./cards/visibility.js";
import { PROJECT_RULE_PREFIX, isAgentDecision, outcomeOfAccepted, suggestionFor, type Suggestion } from "./suggestion.js";
import { declarationOf, type Tier0Outcome } from "./tier0-rules.js";

export const PROJECT_RULES_FILE = "extraction-rules.yaml";
export { PROJECT_RULE_PREFIX };

const VISIBILITIES: readonly Visibility[] = ["exported", "local", "public", "private", "protected"];

/**
 * A rule's visibility condition: a card's visibility, `none` for a card that has no visibility (a Route, an EnvVar, a Table, ...),
 * or `nested` for a function declared inside another function, the value cards, groups and byKind report for it (#2261).
 */
export type RuleVisibility = Visibility | "none" | typeof NESTED_VISIBILITY;
const RULE_VISIBILITIES: readonly RuleVisibility[] = [...VISIBILITIES, "none", NESTED_VISIBILITY];

/** Which symbols a rule covers. Every condition given must hold; at least one is needed. */
export interface RuleWhere {
  /** A file, a folder or a glob from the codebase root (`scripts/`, `src/**\/*.test.ts`), or several. */
  files?: string | string[];
  /**
   * A file path from the codebase root, matched exactly: no folder, no glob, so a path with glob
   * characters (`app/users/[id]/page.tsx`) names only itself. A kept card reject writes it. Or several.
   */
  file?: string | string[];
  /** The card's label (`Function`, `Method`, `Class`, `Interface`, `Type`, `Enum`, `Route`, ...), or several. */
  label?: string | string[];
  /** exported, local, public, private, protected; `none` for the cards that have no visibility (a Route, an EnvVar, a Table, ...); `nested` for a function declared inside another function. One or several. */
  visibility?: RuleVisibility | RuleVisibility[];
  /** true: only symbols declared inside another function; false: only those that are not. */
  nested?: boolean;
  /** A regular expression on the symbol's bare name, without its class (`_copy_grooves`). */
  name?: string;
  /**
   * A regular expression on the symbol as cards show it (`Assembly._copy_grooves` for a method,
   * `GET /owners/{ownerId}` for a route, else the name): codebase_extract's card `symbol` (#1333).
   */
  symbol?: string;
  /** A regular expression on the symbol's declaration (its first statement, without decorators). */
  declaration?: string;
  /**
   * The `layer.type` of the element the symbol's class is (`application.dataobject`), or `none`
   * for a member whose class has no element, or several. Only members have an owner.
   */
  ownerType?: string | string[];
  /** A regular expression on the name of the rule that made the card's suggestion (`^node-mapping:`, `^tier0_controller$`). Only cards with a suggestion match. */
  suggestedBy?: string;
  /** The suggestion's `layer.type`, or `none`, or several (`api.operation`). */
  suggestedAs?: string | string[];
  /** The suggestion's confidence: high, medium or low, or several. */
  confidence?: string | string[];
}

/** Which relationships a relationship rule covers: the predicate and at least one end, by element id. */
export interface RelationshipWhere {
  source?: string;
  predicate: string;
  target?: string;
}

export interface ProjectRule {
  /** Unique in the file; names the rule in results and in a staged change's origin. */
  name: string;
  where?: RuleWhere;
  relationship?: RelationshipWhere;
  /** A `layer.type`, or `none`: not a model element (not a relationship). */
  as: string;
  reason: string;
  /**
   * For a rule that names a type: attributes for the elements it stages, what the type requires and
   * the code can't give (`{type: "button"}`). The code's own facts win over them.
   */
  attributes?: Record<string, unknown>;
  /** When it was decided, and in which changeset. */
  decided?: { at?: string; changeset?: string };
}

export interface ProjectRulesFile {
  version: 1;
  rules: ProjectRule[];
}

/** What a rule is asked about one symbol. */
export interface RuleSubject {
  file: string | null;
  label: string;
  name: string;
  /** The symbol as cards show it (`Class.method`, `GET /path`); see {@link RuleWhere.symbol}. */
  symbol?: string;
  visibility?: Visibility;
  nested?: boolean;
  declaration?: string | null;
  /** The `layer.type` of the element its class is; `none` for a member whose class has none; undefined for a non-member. */
  ownerType?: string;
  /** What Tier 0, the node mapping or a route suggested for the symbol: a rule's `suggestedBy`, `suggestedAs` and `confidence` read it. */
  suggestion?: Suggestion;
}

export interface CompiledRule {
  rule: ProjectRule;
  /**
   * `none`, the decided layer and type, or `suggestion`: the agent takes each covered card's own
   * suggestion as its decision (decide `as: "suggestion"`, #1492).
   */
  decision: { kind: "none" } | { kind: "type"; layer: string; type: string } | { kind: "suggestion" };
  matches: (subject: RuleSubject) => boolean;
  matchesRelationship: (r: { source: string; predicate: string; target: string }) => boolean;
}

export function projectRulesPath(projectRoot: string): string {
  return path.join(projectRoot, "documentation-robotics", PROJECT_RULES_FILE);
}

/**
 * Whether a codebase-relative file is the file, in the folder, or matches the glob. A pattern is
 * read as a path first, so a path with glob characters in it (`app/users/[id]/page.tsx`, as a kept
 * reject writes a card's file) still names itself.
 */
export function filesMatcher(pattern: string): (file: string) => boolean {
  const p = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (/[*?[\]{}]/.test(p)) {
    // Compiled once, and each file judged once: a run asks about every symbol of every file.
    const exact = new Minimatch(p, { dot: true });
    const folder = new Minimatch(`${p.replace(/\/+$/, "")}/**`, { dot: true });
    const dir = p.replace(/\/+$/, "");
    const seen = new Map<string, boolean>();
    return (file) => {
      let hit = seen.get(file);
      if (hit === undefined) seen.set(file, (hit = file === dir || file.startsWith(`${dir}/`) || exact.match(file) || folder.match(file)));
      return hit;
    };
  }
  const dir = p.replace(/\/+$/, "");
  return (file) => file === dir || file.startsWith(`${dir}/`);
}

function list<T>(v: T | T[] | undefined): T[] | undefined {
  return v === undefined ? undefined : Array.isArray(v) ? v : [v];
}

function regex(ruleName: string, key: string, source: string): RegExp {
  try {
    return new RegExp(source);
  } catch {
    throw new Error(`rule '${ruleName}': where.${key} is not a valid regular expression: ${source}`);
  }
}

/**
 * The card labels extraction makes, derived from where cards are built so a new label can't be left out
 * of a rule: the harness's card labels, the labels a card reads fields for (the code index's
 * declarations, infrastructure and environment variables), DR's own test cards and decision records.
 * A rule naming another label would match nothing, so it is refused as a typo.
 */
export const RULE_LABELS: readonly string[] = Object.freeze([
  ...new Set([...CARD_LABELS, ...Object.keys(CARD_FIELDS), TEST_CASE_LABEL, TEST_SUITE_LABEL, DECISION_RECORD_LABEL]),
]);
export const PROJECT_RULES_VERSION = 1;
const FILE_KEYS = ["version", "rules"] as const;

const WHERE_KEYS = ["files", "file", "label", "visibility", "nested", "name", "symbol", "declaration", "ownerType", "suggestedBy", "suggestedAs", "confidence"] as const;
const RULE_KEYS = ["name", "where", "relationship", "as", "reason", "attributes", "overrideTier0", "decided"] as const;
const RELATIONSHIP_KEYS = ["source", "predicate", "target"] as const;

function strings(ruleName: string, key: string, v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  const items = Array.isArray(v) ? v : [v];
  if (!items.length || !items.every((x) => typeof x === "string" && x)) {
    throw new Error(`rule '${ruleName}': where.${key} must be a string or a list of strings`);
  }
  return items as string[];
}

/**
 * Why attributes are refused on a decision that has no type to give them to: names the kind the rule or item used and what to
 * give instead. A type takes them, and so does `as: suggestion` (they go with each covered card's suggested type); `none` has no type.
 */
export function attributesNeedTypeMessage(decision: CompiledRule["decision"]): string {
  return `attributes go with a type (as: "<layer.type>", or as: "suggestion" for each card's suggested type), not with as: ${decision.kind}: a card decided as not an element has no type to give them to`;
}

/** `layer.type` as a decision, or an Error saying what is wrong with it. */
export function parseDecision(ruleName: string, as: unknown): CompiledRule["decision"] {
  if (as === "none") return { kind: "none" };
  if (as === "suggestion") return { kind: "suggestion" };
  const m = typeof as === "string" ? /^([a-z][a-z-]*)\.([a-z][a-z0-9-]*)$/.exec(as) : null;
  if (!m) throw new Error(`rule '${ruleName}': as must be 'none', 'suggestion' (take each card's suggestion) or a 'layer.type' (application.applicationfunction), got ${JSON.stringify(as)}`);
  if (!isValidLayer(m[1])) throw new Error(`rule '${ruleName}': '${m[1]}' is not a layer`);
  if (!isValidNodeType(m[1], m[2])) throw new Error(`rule '${ruleName}': the ${m[1]} layer has no type '${m[2]}' (spec_type lists a layer's types)`);
  return { kind: "type", layer: m[1], type: m[2] };
}

/** Check a rule and build its matchers. Throws an Error naming the rule and what is wrong. */
export function compileRule(raw: unknown, position?: number): CompiledRule {
  const at = position === undefined ? "a rule" : `rule ${position + 1}`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${at} must be an object with name, where (or relationship), as and reason`);
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : null;
  if (!name) throw new Error(`${at} needs a name`);
  const unknown = Object.keys(r).filter((k) => !(RULE_KEYS as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`rule '${name}': unknown key ${unknown.map((k) => `'${k}'`).join(", ")} (known: ${RULE_KEYS.join(", ")})`);
  if (typeof r.reason !== "string" || !r.reason.trim()) throw new Error(`rule '${name}': reason is required (why this code is, or is not, that element)`);
  const decision = parseDecision(name, r.as);
  if ((r.where === undefined) === (r.relationship === undefined)) throw new Error(`rule '${name}': give exactly one of where (symbols) and relationship`);
  if (r.attributes !== undefined) {
    if (!r.attributes || typeof r.attributes !== "object" || Array.isArray(r.attributes)) {
      throw new Error(`rule '${name}': attributes must be an object ({type: "button"})`);
    }
    if (decision.kind === "none") throw new Error(`rule '${name}': ${attributesNeedTypeMessage(decision)}`);
  }
  // overrideTier0 (CLI 0.9.0) is read and dropped: Tier 0 only suggests (#1492), so a rule always decides.
  if (r.overrideTier0 !== undefined && typeof r.overrideTier0 !== "boolean") throw new Error(`rule '${name}': overrideTier0 must be true or false`);
  if (decision.kind === "suggestion" && r.relationship !== undefined) throw new Error(`rule '${name}': as: suggestion takes the suggestion of a card (where or card), not a relationship`);

  let matches: CompiledRule["matches"] = () => false;
  let matchesRelationship: CompiledRule["matchesRelationship"] = () => false;
  let where: RuleWhere | undefined;
  let relationship: RelationshipWhere | undefined;

  if (r.relationship !== undefined) {
    const rel = r.relationship as Record<string, unknown>;
    if (!rel || typeof rel !== "object") throw new Error(`rule '${name}': relationship must be {source?, predicate, target?}`);
    const bad = Object.keys(rel).filter((k) => !(RELATIONSHIP_KEYS as readonly string[]).includes(k));
    if (bad.length) throw new Error(`rule '${name}': relationship has unknown key ${bad.map((k) => `'${k}'`).join(", ")} (known: ${RELATIONSHIP_KEYS.join(", ")})`);
    if (typeof rel.predicate !== "string" || !rel.predicate) throw new Error(`rule '${name}': relationship.predicate is required`);
    if (!RELATIONSHIPS_BY_PREDICATE.has(rel.predicate)) {
      throw new Error(`rule '${name}': '${rel.predicate}' is not a predicate the relationship catalog has (realizes, depends-on, accesses, uses, serves, composes, tests, ...)`);
    }
    for (const end of ["source", "target"] as const) {
      if (rel[end] !== undefined && (typeof rel[end] !== "string" || !rel[end])) throw new Error(`rule '${name}': relationship.${end} must be an element id`);
    }
    if (rel.source === undefined && rel.target === undefined) throw new Error(`rule '${name}': relationship needs a source or a target`);
    if (decision.kind !== "none") throw new Error(`rule '${name}': a relationship rule can only say as: none`);
    relationship = {
      predicate: rel.predicate,
      ...(rel.source !== undefined ? { source: rel.source as string } : {}),
      ...(rel.target !== undefined ? { target: rel.target as string } : {}),
    };
    const { source, predicate, target } = relationship;
    matchesRelationship = (x) => x.predicate === predicate && (source === undefined || x.source === source) && (target === undefined || x.target === target);
  } else {
    const w = r.where as Record<string, unknown>;
    if (!w || typeof w !== "object" || Array.isArray(w)) throw new Error(`rule '${name}': where must be an object`);
    const bad = Object.keys(w).filter((k) => !(WHERE_KEYS as readonly string[]).includes(k));
    if (bad.length) throw new Error(`rule '${name}': unknown condition ${bad.map((k) => `'${k}'`).join(", ")} (known: ${WHERE_KEYS.join(", ")})`);
    if (!Object.keys(w).length) throw new Error(`rule '${name}': where needs at least one condition, so a rule can't cover every symbol by accident`);
    const files = strings(name, "files", w.files);
    const exactFiles = strings(name, "file", w.file)?.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, ""));
    const labels = strings(name, "label", w.label);
    const visibility = strings(name, "visibility", w.visibility);
    const ownerType = strings(name, "ownerType", w.ownerType);
    const suggestedAs = strings(name, "suggestedAs", w.suggestedAs);
    const confidences = strings(name, "confidence", w.confidence);
    for (const c of confidences ?? []) if (!["high", "medium", "low"].includes(c)) throw new Error(`rule '${name}': where.confidence '${c}' is not high, medium or low`);
    for (const l of labels ?? []) {
      if (!RULE_LABELS.includes(l)) throw new Error(`rule '${name}': where.label '${l}' is not a card label (${RULE_LABELS.join(", ")})`);
    }
    for (const v of visibility ?? []) {
      if (!(RULE_VISIBILITIES as readonly string[]).includes(v)) throw new Error(`rule '${name}': where.visibility '${v}' is not one of ${RULE_VISIBILITIES.join(", ")}`);
    }
    if (w.nested !== undefined && typeof w.nested !== "boolean") throw new Error(`rule '${name}': where.nested must be true or false`);
    for (const k of ["name", "symbol", "declaration", "suggestedBy"] as const) {
      if (w[k] !== undefined && (typeof w[k] !== "string" || !w[k])) throw new Error(`rule '${name}': where.${k} must be a regular expression string`);
    }
    const nameRe = w.name !== undefined ? regex(name, "name", w.name as string) : null;
    const symbolRe = w.symbol !== undefined ? regex(name, "symbol", w.symbol as string) : null;
    const declarationRe = w.declaration !== undefined ? regex(name, "declaration", w.declaration as string) : null;
    const suggestedByRe = w.suggestedBy !== undefined ? regex(name, "suggestedBy", w.suggestedBy as string) : null;
    const fileMatchers = files?.map(filesMatcher);
    const nested = w.nested as boolean | undefined;
    where = {
      ...(w.files !== undefined ? { files: w.files as string | string[] } : {}),
      ...(w.file !== undefined ? { file: w.file as string | string[] } : {}),
      ...(w.label !== undefined ? { label: w.label as string | string[] } : {}),
      ...(w.visibility !== undefined ? { visibility: w.visibility as RuleVisibility | RuleVisibility[] } : {}),
      ...(nested !== undefined ? { nested } : {}),
      ...(w.name !== undefined ? { name: w.name as string } : {}),
      ...(w.symbol !== undefined ? { symbol: w.symbol as string } : {}),
      ...(w.declaration !== undefined ? { declaration: w.declaration as string } : {}),
      ...(w.ownerType !== undefined ? { ownerType: w.ownerType as string | string[] } : {}),
      ...(w.suggestedBy !== undefined ? { suggestedBy: w.suggestedBy as string } : {}),
      ...(w.suggestedAs !== undefined ? { suggestedAs: w.suggestedAs as string | string[] } : {}),
      ...(w.confidence !== undefined ? { confidence: w.confidence as string | string[] } : {}),
    };
    matches = (s) => {
      if (fileMatchers && !(s.file && fileMatchers.some((m) => m(s.file!)))) return false;
      if (exactFiles && !(s.file && exactFiles.includes(s.file.replace(/\\/g, "/").replace(/^\.\//, "")))) return false;
      if (labels && !labels.includes(s.label)) return false;
      if (visibility && !visibilityMatches(visibility, s)) return false;
      if (nested !== undefined && !!s.nested !== nested) return false;
      if (nameRe && !nameRe.test(s.name)) return false;
      if (symbolRe && !symbolRe.test(s.symbol ?? s.name)) return false;
      if (declarationRe && !(s.declaration && declarationRe.test(s.declaration))) return false;
      if (ownerType && !(s.ownerType && ownerType.includes(s.ownerType))) return false;
      if (suggestedByRe && !(s.suggestion && suggestedByRe.test(s.suggestion.rule))) return false;
      if (suggestedAs && !(s.suggestion && suggestedAs.includes(s.suggestion.as))) return false;
      if (confidences && !(s.suggestion && confidences.includes(s.suggestion.confidence))) return false;
      return true;
    };
  }
  const decided = r.decided && typeof r.decided === "object" ? (r.decided as { at?: unknown; changeset?: unknown }) : undefined;
  const rule: ProjectRule = {
    name,
    ...(where ? { where } : {}),
    ...(relationship ? { relationship } : {}),
    as: r.as as string,
    reason: (r.reason as string).trim(),
    ...(r.attributes !== undefined ? { attributes: structuredClone(r.attributes as Record<string, unknown>) } : {}),
    ...(decided
      ? {
          decided: {
            ...(typeof decided.at === "string" ? { at: decided.at } : {}),
            ...(typeof decided.changeset === "string" ? { changeset: decided.changeset } : {}),
          },
        }
      : {}),
  };
  return { rule, decision, matches, matchesRelationship };
}

/** Compile a list of rules; a duplicate name or a malformed rule throws, naming it. */
export function compileRules(raw: unknown[]): CompiledRule[] {
  const out: CompiledRule[] = [];
  const seen = new Set<string>();
  raw.forEach((r, i) => {
    const compiled = compileRule(r, i);
    if (seen.has(compiled.rule.name)) throw new Error(`rule '${compiled.rule.name}' is in the file twice: rule names are unique`);
    seen.add(compiled.rule.name);
    out.push(compiled);
  });
  return out;
}

/**
 * The project's rules, compiled, in file order; none when the file doesn't exist. A file that
 * can't be read as rules is an error that names the file and what is wrong: rules silently not
 * applied would bring back every card they decided.
 */
export async function loadProjectRules(projectRoot: string): Promise<CompiledRule[]> {
  const file = projectRulesPath(projectRoot);
  if (!existsSync(file)) return [];
  const fail = (what: string) =>
    new CLIError(`The project's extraction rules can't be used: ${what}`, ErrorCategory.USER, [
      `Fix ${path.relative(projectRoot, file)} (each rule: name, where or relationship, as, reason), or remove the rule`,
    ]);
  let parsed: unknown;
  try {
    parsed = parseYAML(await readFile(file, "utf-8"));
  } catch (error) {
    throw fail(`${path.relative(projectRoot, file)} is not valid YAML (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
  }
  if (parsed === null || parsed === undefined) return [];
  const rel = path.relative(projectRoot, file);
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw fail(`${rel} must be an object with version: ${PROJECT_RULES_VERSION} and a 'rules' list`);
  const body = parsed as Record<string, unknown>;
  const unknownKeys = Object.keys(body).filter((k) => !(FILE_KEYS as readonly string[]).includes(k));
  if (unknownKeys.length) throw fail(`${rel} has unknown key ${unknownKeys.map((k) => `'${k}'`).join(", ")} (it takes ${FILE_KEYS.join(" and ")})`);
  if (body.version === undefined) throw fail(`${rel} has no version: add version: ${PROJECT_RULES_VERSION} at the top`);
  if (body.version !== PROJECT_RULES_VERSION) {
    throw fail(`${rel} is version ${JSON.stringify(body.version)}; this dr reads version ${PROJECT_RULES_VERSION}`);
  }
  const rules = body.rules;
  if (rules !== undefined && !Array.isArray(rules)) throw fail(`${rel}: 'rules' must be a list`);
  try {
    return compileRules((rules as unknown[] | undefined) ?? []);
  } catch (error) {
    throw fail(error instanceof Error ? error.message : String(error));
  }
}

const FILE_HEADER =
  "# Extraction rules for this project, applied by codebase_extract before it makes cards.\n" +
  "# Each rule: name, where (files, file, label, visibility, nested, name, symbol, declaration, ownerType) or\n" +
  "# relationship (source, predicate, target), as (a layer.type, or none) and reason; attributes for a\n" +
  "# typed rule. These are your own recorded decisions: Tier 0 and the node mapping only suggest, so a rule always decides.\n" +
  "# The first rule that matches a symbol wins. Written by codebase_extract (decide with keep: true);\n" +
  "# edit by hand as you like.\n";

/** What a rule decides, without its name, reason or record: two rules alike here are the same rule. */
function ruleDecides(rule: ProjectRule): string {
  const { where, relationship, as, attributes } = rule;
  const sorted = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;
  return JSON.stringify(sorted({ where, relationship, as, attributes }));
}

/**
 * Add a rule to the project's file, or replace the one of the same name. Returns whether it
 * replaced one. The rule is compiled first, so a malformed one is never written. A rule the file
 * already holds under another name (the same where or relationship, as, attributes and
 * attributes) is not written again: `duplicateOf` names the one that holds it.
 */
export async function saveProjectRule(projectRoot: string, rule: ProjectRule): Promise<{ replaced: boolean; file: string; duplicateOf?: string }> {
  compileRule(rule);
  if (rule.as === "suggestion") {
    throw new Error(`rule '${rule.name}': as: suggestion is not kept. A suggestion changes with the code and the rules behind it, so a kept rule names the type you decided (as: layer.type, or none)`);
  }
  const existing = (await loadProjectRules(projectRoot)).map((c) => c.rule);
  const same = existing.find((r) => r.name !== rule.name && ruleDecides(r) === ruleDecides(rule));
  if (same) return { replaced: false, file: projectRulesPath(projectRoot), duplicateOf: same.name };
  const at = existing.findIndex((r) => r.name === rule.name);
  const rules = at >= 0 ? existing.map((r, i) => (i === at ? rule : r)) : [...existing, rule];
  const file = projectRulesPath(projectRoot);
  await mkdir(path.dirname(file), { recursive: true });
  const body: ProjectRulesFile = { version: 1, rules };
  await writeFile(file, `${FILE_HEADER}${stringifyDrYaml(body)}`, "utf-8");
  return { replaced: at >= 0, file };
}

/** A name for a rule nobody named: what it decides and which symbols, short and stable. */
export function ruleNameFor(rule: Pick<ProjectRule, "where" | "relationship" | "as">, taken: ReadonlySet<string>): string {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const parts: string[] = [];
  const w = rule.where;
  if (w) {
    if (w.nested) parts.push("nested");
    for (const v of list(w.visibility) ?? []) parts.push(v);
    for (const l of list(w.label) ?? []) parts.push(l);
    if (w.ownerType) parts.push("of", ...(list(w.ownerType) ?? []).map((o) => o.split(".").pop()!));
    if (w.name) parts.push("named", w.name);
    if (w.symbol) parts.push("symbol", w.symbol);
    const files = list(w.files) ?? list(w.file);
    if (files?.length) parts.push("in", files[0].replace(/\*+/g, ""), ...(files.length > 1 ? [`and-${files.length - 1}-more`] : []));
  } else if (rule.relationship) {
    parts.push(rule.relationship.predicate, (rule.relationship.source ?? rule.relationship.target ?? "").split(".").pop() ?? "");
  }
  const decision = rule.as === "none" ? "not" : (rule.as.split(".").pop() ?? rule.as);
  const base = slug([decision, ...parts].join(" ")).slice(0, 60) || "rule";
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

// ---------------------------------------------------------------------------
// Applying rules to an extraction
// ---------------------------------------------------------------------------

export function isProjectRule(rule: string | undefined): boolean {
  return !!rule && rule.startsWith(PROJECT_RULE_PREFIX);
}

/** The name of the project rule behind a decision's rule (`project:x` -> `x`). */
export function projectRuleName(rule: string): string {
  return rule.slice(PROJECT_RULE_PREFIX.length);
}

export interface ApplyRulesContext {
  /** Card ids someone decided one at a time (`decide: [{card}]`): no rule touches them. */
  decidedCards?: ReadonlySet<string>;
  /** Of those, the rule name each is planned under (`decide-card-<n>`), so the run can say which none rule a card decision overrode. */
  cardRules?: ReadonlyMap<string, string>;
  /**
   * The names of the call's own decide items (`where` items), as opposed to the project's file. A kept `none` rule from the file
   * gives way to a typed call item that names files (`where.files` or `where.file`): an explicit decision beats a suggestion kept
   * as a rule (#1896). A `none` item in the same call still applies ahead of every typed one.
   */
  callRules?: ReadonlySet<string>;
  /** The `layer.type` of the element a member's class is, `none` when it has none; undefined for a non-member. */
  ownerTypeOf?: (s: ExtractedSymbol) => string | undefined;
  /**
   * With a `since` range: whether the range changed the symbol. A rule that names a type stages
   * only changed symbols (the range didn't build the others); a rule that says `none` applies to all.
   * Absent for a whole-codebase run.
   */
  changed?: (s: ExtractedSymbol) => boolean;
  /**
   * Whether a symbol waits to be read again, because its file changed since the saved run it comes from (#2670): only a
   * none rule the project keeps still covers it, and the call's rules that would decide it are counted in {@link AppliedRules.waiting}.
   */
  waits?: (s: ExtractedSymbol) => boolean;
}

/** What applying the rules found, beside the outcomes it set: symbols a typed rule covers that the range didn't touch. */
export interface AppliedRules {
  extraction: ExtractionGraph;
  /** Per rule: symbols it matched that a typed rule left alone because the range didn't change them. */
  untouched: Map<string, number>;
  /** Per rule of the call: the symbols it matched that wait to be read again ({@link ApplyRulesContext.waits}). */
  waiting: Map<string, ExtractedSymbol[]>;
  /**
   * Per rule: symbols Tier 0 (or the node mapping) had suggested an element of another type, or
   * not an element, that the rule decided differently; `types` counts the suggested elements by
   * the `layer.type` suggested.
   */
  overrode: Map<string, { decided: number; rejected: number; types?: Record<string, number> }>;
  /**
   * Per typed rule: symbols it matches that a none rule took first (a none rule applies ahead of every
   * typed rule, whatever the order of the items), with the name of the first none rule that took them.
   */
  shadowed: Map<string, { by: string; count: number }>;
  /**
   * Per typed rule (or card decision) of the call: the cards a kept none rule would have taken that the call's explicit decision
   * took instead (#1896), with the name of the first kept none rule it overrode.
   */
  overrodeNone: Map<string, { by: string; cards: string[] }>;
}

/** What a rule is asked about a symbol. */
export function subjectOf(s: ExtractedSymbol, ownerType?: string): RuleSubject {
  const suggestion = suggestionFor(s);
  return {
    file: s.card.file_path,
    label: s.card.label,
    name: s.card.name,
    symbol: extractedSymbolOf(s),
    ...(s.triage?.visibility ? { visibility: s.triage.visibility } : {}),
    nested: !!s.triage?.nested,
    declaration: declarationOf(s.card.source, s.card.signature),
    ...(ownerType !== undefined ? { ownerType } : {}),
    ...(suggestion ? { suggestion } : {}),
  };
}

/**
 * Whether a rule asks for label-default suggestions on purpose: it names the rule (`suggestedBy` with `label-default`)
 * or the low band (`confidence` with `low`). `suggestedBy: "."`, a type or a place does not: a label's default type
 * ("every Class is X") is the coarsest suggestion there is and is taken by name, not in a sweep (#1581).
 */
function namesLabelDefault(r: CompiledRule): boolean {
  const w = r.rule.where;
  if (!w) return false;
  const by = typeof w.suggestedBy === "string" && w.suggestedBy.includes("label-default");
  const conf = w.confidence !== undefined && [w.confidence].flat().includes("low");
  return by || conf;
}

/**
 * The extraction with the project's rules applied to its symbols' outcomes, for planning: a rule
 * that says `none` replaces what Tier 0 suggested; a rule that names a type decides every symbol
 * no one has decided, with the rule's attributes; `as: suggestion` takes the symbol's own
 * suggestion. Planning then plans them (an element that already names a symbol still wins, and so
 * does a decision recorded for that one card). The outcome's rule is `project:<name>`.
 */
export function applyProjectRules(extraction: ExtractionGraph, rules: readonly CompiledRule[], context: ApplyRulesContext = {}): AppliedRules {
  const symbolRules = rules.filter((r) => r.rule.where);
  const noneRules = symbolRules.filter((r) => r.decision.kind === "none");
  // Typed rules and as: suggestion rules, in the order given (the call's items first, then the file's).
  const decidingRules = symbolRules.filter((r) => r.decision.kind === "type" || r.decision.kind === "suggestion");
  const untouched = new Map<string, number>();
  const waiting = new Map<string, ExtractedSymbol[]>();
  const overrode = new Map<string, { decided: number; rejected: number; types?: Record<string, number> }>();
  const shadowed = new Map<string, { by: string; count: number }>();
  const overrodeNone = new Map<string, { by: string; cards: string[] }>();
  if (!symbolRules.length) return { extraction, untouched, waiting, overrode, shadowed, overrodeNone };
  const inCall = (r: CompiledRule) => !!context.callRules?.has(r.rule.name);
  const namesFiles = (r: CompiledRule) => r.rule.where?.files !== undefined || r.rule.where?.file !== undefined;
  const noteOverrode = (by: CompiledRule, to: string, s: ExtractedSymbol) => {
    const prior = overrodeNone.get(to);
    const card = `${s.card.file_path ?? ""}#${s.card.name}`;
    overrodeNone.set(to, { by: prior?.by ?? by.rule.name, cards: [...(prior?.cards ?? []), card] });
  };
  const asRule = (name: string) => `${PROJECT_RULE_PREFIX}${name}`;
  const symbols = extraction.symbols.map((s) => {
    const subject = subjectOf(s, context.ownerTypeOf?.(s));
    // A decision on this one card wins over every rule, a kept none rule included (the answer lists the cards it overrode).
    if (context.decidedCards?.has(s.card.id)) {
      const kept = noneRules.find((r) => !inCall(r) && r.matches(subject));
      const to = context.cardRules?.get(s.card.id);
      if (kept && to) noteOverrode(kept, to, s);
      return s;
    }
    if (context.waits?.(s)) {
      // A kept none rule is standing, whatever the file says now: it still leaves the symbol out, and only an item that names files asks past it.
      const kept = noneRules.find((r) => !inCall(r) && r.matches(subject));
      for (const r of symbolRules) {
        if (!inCall(r) || !r.matches(subject) || (context.changed && !context.changed(s))) continue;
        if (kept && !(r.decision.kind === "type" && namesFiles(r))) continue;
        waiting.set(r.rule.name, [...(waiting.get(r.rule.name) ?? []), s]);
      }
      return kept ? { ...s, tier0: { kind: "reject", rule: asRule(kept.rule.name), confidence: "high" } satisfies Tier0Outcome } : s;
    }
    // Any none rule, ahead of every typed rule. What Tier 0 or the node mapping suggested is only a
    // suggestion (#1492): the rule is the agent's decision and always applies; the run counts what it overrode.
    // A none item of this call is scoped like a reject by files (#1930, #2183): in a since run it covers the cards the range changed, not every
    // symbol its conditions reach, so a decision about the cards shown isn't recorded for the symbols the range left alone (a label or a
    // visibility included). A rule the project keeps in its file is a standing rule and still sweeps every symbol.
    let none: CompiledRule | undefined;
    for (const r of noneRules) {
      if (!r.matches(subject)) continue;
      if (inCall(r) && context.changed && !context.changed(s)) {
        untouched.set(r.rule.name, (untouched.get(r.rule.name) ?? 0) + 1);
        continue;
      }
      none = r;
      break;
    }
    // A kept none rule (the project's file) gives way to a typed item of this call that names files: the agent's explicit decision beats the
    // suggestion the rule kept (#1896). It is not for a broad where that reaches the cards only through the rule's own conditions, and not for a none item of this call.
    let explicitOnly = false;
    if (none && !inCall(none) && !isAgentDecision(s.tier0) && !s.unhandled && decidingRules.some((r) => inCall(r) && r.decision.kind === "type" && namesFiles(r) && r.matches(subject))) {
      explicitOnly = true;
    }
    if (none && !explicitOnly) {
      for (const r of decidingRules) {
        if (!r.matches(subject)) continue;
        const prior = shadowed.get(r.rule.name);
        shadowed.set(r.rule.name, { by: prior?.by ?? none.rule.name, count: (prior?.count ?? 0) + 1 });
      }
      if (s.tier0 && !isAgentDecision(s.tier0) && (s.tier0.kind === "decide" || s.tier0.kind === "reject")) {
        const o = overrode.get(none.rule.name) ?? overrode.set(none.rule.name, { decided: 0, rejected: 0 }).get(none.rule.name)!;
        if (s.tier0.kind === "decide") {
          o.decided++;
          const type = `${s.tier0.layer}.${s.tier0.type}`;
          o.types = { ...o.types, [type]: (o.types?.[type] ?? 0) + 1 };
        } else o.rejected++;
      }
      return { ...s, tier0: { kind: "reject", rule: asRule(none.rule.name), confidence: "high" } satisfies Tier0Outcome };
    }
    // A typed rule or an accepted suggestion decides a symbol no one has decided; a route nothing handles is never typed by rule.
    if (isAgentDecision(s.tier0) || s.unhandled) return s;
    const suggested = suggestionFor(s);
    const takes = !!suggested && suggested.as !== "narrow";
    // The first matching rule that has something to decide: an `as: suggestion` rule has nothing to take from a symbol with no
    // type suggestion, so it stays in line for the element the symbol already has (a suggested update) and the next rule goes on.
    let accepting: CompiledRule | undefined;
    let typed: CompiledRule | undefined;
    for (const r of decidingRules) {
      if (!r.matches(subject)) continue;
      if (explicitOnly && !(inCall(r) && r.decision.kind === "type" && namesFiles(r))) continue;
      // A label's default type (low confidence) is taken by a rule that asks for it by name, or by a card: never in a sweep (#1581).
      if (r.decision.kind === "suggestion" && (!takes || (suggested?.source === "label-default" && !namesLabelDefault(r)))) {
        accepting ??= r;
        continue;
      }
      typed = r;
      break;
    }
    if (!typed) return accepting ? { ...s, acceptedUpdate: asRule(accepting.rule.name) } : s;
    if (typed.decision.kind === "suggestion") {
      // Accepting a suggestion is the agent's decision with the suggestion's content.
      if (!suggested) return s;
      // A since run's decision covers the cards the range changed, the ones the agent was shown: a suggestion that says none is no exception (#2502),
      // or an item that accepts the test files' suggestion would record every untouched test symbol it reaches as not an element, unseen.
      if (context.changed && !context.changed(s)) {
        untouched.set(typed.rule.name, (untouched.get(typed.rule.name) ?? 0) + 1);
        return s;
      }
      return { ...s, acceptedFrom: suggested.rule, tier0: outcomeOfAccepted(suggested, asRule(typed.rule.name), typed.rule.attributes) };
    }
    if (typed.decision.kind !== "type") return s;
    if (context.changed && !context.changed(s)) {
      untouched.set(typed.rule.name, (untouched.get(typed.rule.name) ?? 0) + 1);
      return s;
    }
    if (explicitOnly) noteOverrode(none!, typed.rule.name, s);
    // A typed rule also decides over a different suggestion: counted, so the run says so.
    const prior = s.tier0;
    const same = prior?.kind === "decide" && prior.layer === typed.decision.layer && prior.type === typed.decision.type;
    if (prior && !same && (prior.kind === "decide" || prior.kind === "reject")) {
      const o = overrode.get(typed.rule.name) ?? overrode.set(typed.rule.name, { decided: 0, rejected: 0 }).get(typed.rule.name)!;
      if (prior.kind === "decide") {
        o.decided++;
        const type = `${prior.layer}.${prior.type}`;
        o.types = { ...o.types, [type]: (o.types?.[type] ?? 0) + 1 };
      } else o.rejected++;
    }
    return {
      ...s,
      tier0: {
        kind: "decide",
        layer: typed.decision.layer,
        type: typed.decision.type,
        ...(typed.rule.attributes ? { attributes: typed.rule.attributes } : {}),
        rule: asRule(typed.rule.name),
        confidence: "high",
      } satisfies Tier0Outcome,
    };
  });
  return { extraction: { ...extraction, symbols }, untouched, waiting, overrode, shadowed, overrodeNone };
}

/** The first relationship rule that covers a relationship, when one does. */
export function relationshipRuleFor(rules: readonly CompiledRule[], r: { source: string; predicate: string; target: string }): CompiledRule | undefined {
  return rules.find((c) => c.rule.relationship && c.matchesRelationship(r));
}
