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
 * What wins, in order (src/analyzers/decision-rules.ts and docs/CHANGE_MODELING.md):
 * 1. an element that already names the symbol: rules never touch it;
 * 2. a decision on that one card (codebase_extract `decide` or `reject` with `card`);
 * 3. among rules, the one whose cards are a strict subset of every rule that disagrees with it, whether
 *    it says `none` or a type, and whether it comes from the call's `decide` or the file. Two that disagree
 *    and only partly overlap leave the card open, both named; a rule of the call beats a kept one with the
 *    same cards.
 * Tier 0, the node mapping, route recognition and Tier 1 only suggest (#1492): a card carries their
 * suggestion, and a rule or a decide item is the agent's decision about it.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Minimatch } from "minimatch";
import { parse as parseYAML } from "yaml";
import { stringifyDrYaml } from "../core/dr-yaml.js";
import { isValidLayer } from "../generated/layer-registry.js";
import { isValidNodeType } from "../generated/node-types.js";
import { sameRouteSymbol } from "../core/code-matcher.js";
import { exactSymbol } from "../core/drift-rule.js";
import { RELATIONSHIPS_BY_PREDICATE } from "../generated/relationship-index.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { writeFile } from "../utils/file-io.js";
import { DECISION_RECORD_LABEL, CARD_FIELDS, CARD_LABELS } from "./cards/build.js";
import { extractedSymbolOf, type ExtractedSymbol, type ExtractionGraph } from "./cards/extract.js";
import { TEST_CASE_LABEL, TEST_SUITE_LABEL } from "./cards/test-cases.js";
import { NESTED_VISIBILITY, visibilityMatches, type Visibility } from "./cards/visibility.js";
import { resolveDecisions, type DecisionCard, type ResolvedDecision, type Skip } from "./decision-rules.js";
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
    // A rule on one route holds however the code spells its parameters (#2930).
    const oneRoute = w.symbol !== undefined ? exactSymbol(w.symbol as string) : undefined;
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
      if (symbolRe && !symbolRe.test(s.symbol ?? s.name) && !(oneRoute && s.label === "Route" && sameRouteSymbol(oneRoute, s.symbol ?? s.name))) return false;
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

/** Compile a list of rules; a name with two different decisions or a malformed rule throws, naming it. */
export function compileRules(raw: unknown[]): CompiledRule[] {
  const out: CompiledRule[] = [];
  const seen = new Map<string, number>();
  raw.forEach((r, i) => {
    const compiled = compileRule(r, i);
    const { name, decided } = compiled.rule;
    const at = seen.get(name);
    if (at === undefined) {
      seen.set(name, out.length);
      out.push(compiled);
      return;
    }
    // The same decision kept on two branches, both kept in the merge (#2695): one rule, as it was decided last.
    const first = out[at].rule;
    if (ruleDecides(first) !== ruleDecides(compiled.rule)) {
      throw new Error(`rule '${name}' is in the file twice, and the two decide differently: rule names are unique, so rename one or remove the one that is wrong`);
    }
    if ((decided?.at ?? "") > (first.decided?.at ?? "")) out[at] = compiled;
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
  "# typed rule. These are your own recorded decisions: Tier 0 and the node mapping only suggest, and a suggestion never stops a rule.\n" +
  "# When several rules cover a symbol, the one whose symbols are all among the other's decides; where two disagree and only\n" +
  "# partly overlap, or cover the same symbols, the shared ones stay open cards. Written by codebase_extract (decide with keep: true); edit by hand as you like.\n";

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
 * attributes) is not written again: `duplicateOf` names the one that holds it. `undecides`: the rule it replaced decided
 * other symbols, or decided them otherwise, so they may be undecided now.
 */
export async function saveProjectRule(
  projectRoot: string,
  rule: ProjectRule,
  /** Rules the same call goes on to replace: what they say now is no reason not to write this one. */
  replacedNext: ReadonlySet<string> = new Set()
): Promise<{ replaced: boolean; undecides?: true; file: string; duplicateOf?: string }> {
  compileRule(rule);
  if (rule.as === "suggestion") {
    throw new Error(`rule '${rule.name}': as: suggestion is not kept. A suggestion changes with the code and the rules behind it, so a kept rule names the type you decided (as: layer.type, or none)`);
  }
  const existing = (await loadProjectRules(projectRoot)).map((c) => c.rule);
  const same = existing.find((r) => r.name !== rule.name && !replacedNext.has(r.name) && ruleDecides(r) === ruleDecides(rule));
  const at = existing.findIndex((r) => r.name === rule.name);
  // A symbol judged again is judged now: drift reads when (core/drift-rule.ts notElementRules, #2695).
  const again = !!same && isOneSymbol(rule) && rule.as === "none";
  const undecides = at >= 0 && existing[at].where && ruleDecides(existing[at]) !== ruleDecides(rule) ? { undecides: true as const } : {};
  if (same && at < 0 && !again) return { replaced: false, file: projectRulesPath(projectRoot), duplicateOf: same.name };
  // The rule it replaces goes, whether this one takes its place or another already says the same.
  const rules = same
    ? existing.filter((_, i) => i !== at).map((r) => (again && r === same ? { ...r, reason: rule.reason, ...(rule.decided ? { decided: rule.decided } : {}) } : r))
    : at >= 0 ? existing.map((r, i) => (i === at ? rule : r)) : [...existing, rule];
  const file = projectRulesPath(projectRoot);
  await mkdir(path.dirname(file), { recursive: true });
  const body: ProjectRulesFile = { version: 1, rules };
  await writeFile(file, `${FILE_HEADER}${stringifyDrYaml(body)}`);
  return { replaced: at >= 0, ...undecides, file, ...(same ? { duplicateOf: same.name } : {}) };
}

/** Whether a rule is on one symbol pattern of one file and nothing else. */
function isOneSymbol(rule: Pick<ProjectRule, "where">): boolean {
  const { file, symbol, ...others } = rule.where ?? {};
  return typeof file === "string" && !!symbol && Object.values(others).every((v) => v === undefined);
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
  const words = slug([decision, ...parts].join(" ")).slice(0, 60) || "rule";
  // Many files have a symbol of one name, and two branches can each keep a rule without seeing the other's: the name of a
  // rule on one symbol of one file is its own (#2695), so both can stay in a merge.
  const base = isOneSymbol(rule) ? `${words.slice(0, 51)}-${createHash("sha256").update(`${w!.file}#${w!.symbol}`).digest("hex").slice(0, 8)}` : words;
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
  /** The names of the call's own decide items (`where` items), as opposed to the project's file: in a since run they cover only what the range changed, and one wins over a kept rule with the same cards. */
  callRules?: ReadonlySet<string>;
  /** Rules held for the agent to confirm (#2660): a card one of them wins stays open, and no wider rule takes it. */
  held?: ReadonlySet<string>;
  /** The `layer.type` of the element a member's class is, `none` when it has none; undefined for a non-member. */
  ownerTypeOf?: (s: ExtractedSymbol) => string | undefined;
  /**
   * With a `since` range: whether the range changed the symbol. A rule that names a type stages
   * only changed symbols (the range didn't build the others); a kept rule that says `none` applies to all.
   * Absent for a whole-codebase run.
   */
  changed?: (s: ExtractedSymbol) => boolean;
  /**
   * Whether a symbol waits to be read again, because its file changed since the saved run it comes from (#2670): only a
   * none rule the project keeps still covers it, and the call's rules that would decide it are counted in {@link AppliedRules.waiting}.
   */
  waits?: (s: ExtractedSymbol) => boolean;
  /**
   * Whether a symbol is a card of the run: not one an element names, nor one recorded as not an element. What a rule decides
   * otherwise than Tier 0 is counted on cards only, since nothing changes for the others (#2785). Absent: every symbol counts.
   */
  isCard?: (s: ExtractedSymbol) => boolean;
}

/** What applying the rules found, beside the outcomes it set: symbols a typed rule covers that the range didn't touch. */
export interface AppliedRules {
  extraction: ExtractionGraph;
  /** Per rule: symbols it matched that a typed rule left alone because the range didn't change them. */
  untouched: Map<string, number>;
  /** Per rule of the call: the symbols it matched that wait to be read again ({@link ApplyRulesContext.waits}). */
  waiting: Map<string, ExtractedSymbol[]>;
  /**
   * Per rule: cards Tier 0 (or the node mapping) had suggested an element of another type, or
   * not an element, that the rule decided differently; `types` counts the suggested elements by
   * the `layer.type` suggested.
   */
  overrode: Map<string, { decided: number; rejected: number; types?: Record<string, number> }>;
  /** For each card a rule has a say on: which one won, or the ones that left it open, and the ones it beat. */
  resolved: Map<string, ResolvedDecision>;
  /** Every card a rule matched and did not decide, with why. */
  skips: Skip[];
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
 * The extraction with the project's rules applied to its symbols' outcomes, for planning. Which rule decides
 * a symbol is {@link resolveDecisions}'s to say: one that says `none` replaces what Tier 0 suggested, one that names a type gives
 * it with the rule's attributes, and `as: suggestion` takes the symbol's own suggestion. Planning then plans them (an element that
 * already names a symbol still wins, and so does a decision recorded for that one card). The outcome's rule is `project:<name>`.
 *
 * In a since run an item of the call covers the cards the range changed, the ones the agent was shown (#1930, #2183, #2502), and
 * counts the others as untouched. A `none` rule the project keeps is standing: it sweeps every symbol.
 */
export function applyProjectRules(extraction: ExtractionGraph, rules: readonly CompiledRule[], context: ApplyRulesContext = {}): AppliedRules {
  const symbolRules = rules.filter((r) => r.rule.where);
  const untouched = new Map<string, number>();
  const waiting = new Map<string, ExtractedSymbol[]>();
  const overrode = new Map<string, { decided: number; rejected: number; types?: Record<string, number> }>();
  const overrodeNone = new Map<string, { by: string; cards: string[] }>();
  if (!symbolRules.length) return { extraction, untouched, waiting, overrode, resolved: new Map(), skips: [], overrodeNone };
  const byName = new Map(symbolRules.map((r) => [r.rule.name, r] as const));
  const inCall = (r: CompiledRule) => !!context.callRules?.has(r.rule.name);
  const asRule = (name: string) => `${PROJECT_RULE_PREFIX}${name}`;
  const cards: DecisionCard[] = extraction.symbols.map((s) => ({
    id: s.card.id,
    subject: subjectOf(s, context.ownerTypeOf?.(s)),
    suggestion: suggestionFor(s),
    inRange: !context.changed || context.changed(s),
    byName: !!context.decidedCards?.has(s.card.id),
    // A route nothing handles is never typed by rule, nor is a symbol someone decided.
    typable: !isAgentDecision(s.tier0) && !s.unhandled,
  }));
  const { decisions: resolved, skips } = resolveDecisions(cards, symbolRules, context);
  for (const k of skips) if (k.reason === "untouched") untouched.set(k.rule, (untouched.get(k.rule) ?? 0) + 1);
  const skipsOf = new Map<string, Skip[]>();
  for (const k of skips) (skipsOf.get(k.card) ?? skipsOf.set(k.card, []).get(k.card)!).push(k);

  const noteOverrodeNone = (kept: string, to: string, s: ExtractedSymbol) => {
    const prior = overrodeNone.get(to);
    overrodeNone.set(to, { by: prior?.by ?? kept, cards: [...(prior?.cards ?? []), `${s.card.file_path ?? ""}#${s.card.name}`] });
  };
  // What Tier 0 or the node mapping suggested is only a suggestion: a rule that decides otherwise always applies, and is counted.
  const noteOverrode = (rule: string, s: ExtractedSymbol, type?: string) => {
    const prior = s.tier0;
    if (!prior || isAgentDecision(prior) || (prior.kind !== "decide" && prior.kind !== "reject")) return;
    // An element that names the symbol, or a decision recorded for it, stays whatever the rule says.
    if (context.isCard && !context.isCard(s)) return;
    const suggested = prior.kind === "decide" ? `${prior.layer}.${prior.type}` : undefined;
    if (type && suggested === type) return;
    const o = overrode.get(rule) ?? overrode.set(rule, { decided: 0, rejected: 0 }).get(rule)!;
    if (suggested) {
      o.decided++;
      o.types = { ...o.types, [suggested]: (o.types?.[suggested] ?? 0) + 1 };
    } else o.rejected++;
  };
  const keptNone = (i: number) => symbolRules.find((r) => r.decision.kind === "none" && !inCall(r) && r.matches(cards[i].subject));

  const symbols = extraction.symbols.map((s, i) => {
    const id = s.card.id;
    if (cards[i].byName) {
      // It wins over a kept none rule too: the answer lists the cards it overrode.
      const kept = keptNone(i);
      const to = context.cardRules?.get(id);
      if (kept && to) noteOverrodeNone(kept.rule.name, to, s);
      return s;
    }
    const decision = resolved.get(id);
    const rejectedBy = (rule: CompiledRule): ExtractedSymbol => ({ ...s, tier0: { kind: "reject", rule: asRule(rule.rule.name), confidence: "high" } });
    if (context.waits?.(s)) {
      // Its file changed since the run was read. A none rule the project keeps is standing whatever the file says now, where it is the
      // rule that decides the symbol; an item of the call that would decide it (or leave it open) waits for it to be read again.
      const standing = decision?.wonBy ? byName.get(decision.wonBy)! : undefined;
      const waits = decision?.wonBy ? [decision.wonBy] : [...(decision?.openBetween ?? []), ...(skipsOf.get(id) ?? []).filter((k) => k.reason === "nothing-to-take" || k.reason === "label-default").map((k) => k.rule)];
      for (const name of new Set(waits)) if (context.callRules?.has(name)) waiting.set(name, [...(waiting.get(name) ?? []), s]);
      return standing?.decision.kind === "none" && !inCall(standing) ? rejectedBy(standing) : s;
    }
    if (!decision) {
      // Nothing decides it. A rule that takes suggestions and found none to take still accepts what the code says about the element
      // the symbol already has (a suggested update).
      const accepting = (skipsOf.get(id) ?? []).find((k) => (k.reason === "nothing-to-take" || k.reason === "label-default") && !context.held?.has(k.rule));
      return accepting ? { ...s, acceptedUpdate: asRule(accepting.rule) } : s;
    }
    if (!decision.wonBy || decision.held) return s;
    const won = byName.get(decision.wonBy)!;
    const name = won.rule.name;
    // Only a none rule reaches past the range: what the range did not change is not this run's to stage.
    if (!cards[i].inRange && won.decision.kind !== "none") {
      untouched.set(name, (untouched.get(name) ?? 0) + 1);
      return s;
    }
    if (won.decision.kind === "none") {
      noteOverrode(name, s);
      return rejectedBy(won);
    }
    if (inCall(won)) {
      const beaten = decision.beat?.map((b) => byName.get(b)!).find((r) => r.decision.kind === "none" && !inCall(r));
      if (beaten && (!context.isCard || context.isCard(s))) noteOverrodeNone(beaten.rule.name, name, s);
    }
    if (won.decision.kind === "suggestion") {
      // Accepting a suggestion is the agent's decision with the suggestion's content.
      const suggested = cards[i].suggestion!;
      return { ...s, acceptedFrom: suggested.rule, tier0: outcomeOfAccepted(suggested, asRule(name), won.rule.attributes) };
    }
    const { layer, type } = won.decision;
    noteOverrode(name, s, `${layer}.${type}`);
    return {
      ...s,
      tier0: { kind: "decide", layer, type, ...(won.rule.attributes ? { attributes: won.rule.attributes } : {}), rule: asRule(name), confidence: "high" } satisfies Tier0Outcome,
    };
  });
  return { extraction: { ...extraction, symbols }, untouched, waiting, overrode, resolved, skips, overrodeNone };
}

/** The first relationship rule that covers a relationship, when one does. */
export function relationshipRuleFor(rules: readonly CompiledRule[], r: { source: string; predicate: string; target: string }): CompiledRule | undefined {
  return rules.find((c) => c.rule.relationship && c.matchesRelationship(r));
}

/**
 * The kept `as: none` rules that decide a whole file: a rule whose `where` names files and nothing
 * narrower (no label, name, symbol or other condition), so every symbol in a matching file is decided
 * `none`. A rule with a narrower condition decides some symbols only: what it leaves is not known here,
 * so its files stay in the count for the agent to check. Returns the rule for a file named from the
 * repository top (`prefix` is the codebase root's path from it), or undefined. An unreadable rules file
 * decides nothing (codebase_extract says why when it fails). With `label`, a rule for the file's cards of
 * that label counts too: it decides all of them.
 */
export async function wholeFileNoneRules(
  projectRoot: string,
  prefix: string,
  label?: string
): Promise<(file: string) => { rule: string; reason: string } | undefined> {
  let rules: Awaited<ReturnType<typeof loadProjectRules>>;
  try {
    rules = await loadProjectRules(projectRoot);
  } catch {
    return () => undefined;
  }
  const whole = rules.filter((compiled) => {
    const where = compiled.rule.where;
    if (compiled.decision.kind !== "none" || !where) return false;
    const keys = Object.entries(where).filter(([, value]) => value !== undefined).map(([key]) => key);
    const ofLabel = label !== undefined && [where.label].flat().includes(label);
    return keys.some((key) => key === "files" || key === "file") && keys.every((key) => key === "files" || key === "file" || (key === "label" && ofLabel));
  });
  const matchers = whole.map((compiled) => {
    const where = compiled.rule.where!;
    const exact = new Set(
      [where.file].flat().filter((p): p is string => typeof p === "string").map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
    );
    const globs = [where.files].flat().filter((p): p is string => typeof p === "string").map((p) => filesMatcher(p));
    return { rule: compiled.rule.name, reason: compiled.rule.reason, test: (file: string) => exact.has(file) || globs.some((g) => g(file)) };
  });
  return (file) => {
    const relative = prefix ? (file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : undefined) : file;
    if (relative === undefined) return undefined;
    const hit = matchers.find((m) => m.test(relative));
    return hit ? { rule: hit.rule, reason: hit.reason } : undefined;
  };
}
