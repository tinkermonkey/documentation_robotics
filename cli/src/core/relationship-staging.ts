/**
 * Relationship staging against a changeset's projected graph.
 *
 * Shared by `dr relationship add|delete` and the MCP `relationship_add|delete` /
 * `changeset_unstage` tools, so the CLI and an agent stage relationships the same way:
 *
 * - Adding a relationship the projected graph already holds (in the base model or staged by this
 *   changeset) is reported as a duplicate instead of staged twice.
 * - Re-adding a relationship this changeset staged for deletion unstages the deletion.
 * - Deleting a relationship this changeset added unstages the add instead of stacking a delete on it.
 *
 * Every function here works on staged keys (`source::predicate::target`) however a relationship's
 * ends are spelled (UUID or dotted path), by resolving them through the graph.
 */

import type { ChangesetGraph, GraphRelationship } from "./changeset-graph.js";
import { type Changeset, sequenceOf, type StagedChange } from "./changeset.js";
import { carriedLinks, changesByLink, linkEnds, type LinkEnds, madeOnEnds } from "./link-ends.js";
import type { StagingAreaManager } from "./staging-area.js";
import { RelationshipCatalog } from "./relationship-catalog.js";
import { explainRule, loadSpecRuleText, type SpecRuleText } from "./spec-rule-text.js";
import { cardinalityConflict, cardinalityLimits, limitDescription, type CardinalityConflict, type CardinalityLimits } from "./cardinality.js";
import {
  relationshipNotInDeclaredSpec,
  specAheadNote,
  type DeclaredSpec,
  type DeclaredSpecGap,
} from "./declared-spec.js";
import {
  getValidRelationships,
  getValidPredicatesForSource,
  getValidDestinationsForSourceAndPredicate,
  RELATIONSHIPS_BY_PREDICATE,
} from "../generated/relationship-index.js";
import { normalizeNodeType } from "../generated/node-types.js";
import { findSimilar } from "../utils/errors.js";
import { compactId } from "../utils/id-generator.js";

/** The cardinality check lives in core/cardinality.ts; relationship staging and its tests have always imported it from here. */
export { cardinalityConflict };

export interface RelationshipTriple {
  source: string;
  predicate: string;
  target: string;
}

export type RelationshipChangeType = "relationship-add" | "relationship-delete";

/** The triple a staged relationship change names, read from its data or its composite key. */
export function stagedRelationshipTriple(change: StagedChange): RelationshipTriple | null {
  const data = (change.after ?? change.before) as Partial<GraphRelationship> | undefined;
  const [source, predicate, target] = data?.source
    ? [data.source, data.predicate, data.target]
    : change.elementId.split("::");
  return source && predicate && target ? { source, predicate, target } : null;
}

/**
 * The staged relationship changes of `type` that name `rel` (any predicate when `rel.predicate` is
 * omitted), however their ends are spelled. Those before a later change of the other type are left
 * out: a removal of one element's link stays when the element that took its id gives up its own (#2866). With `ends`,
 * only the changes made on those elements, whatever others had the ids in between.
 */
export function stagedRelationshipKeys(
  graph: ChangesetGraph,
  changeset: Changeset,
  type: RelationshipChangeType,
  rel: { source: string; predicate?: string; target: string },
  ends?: LinkEnds
): StagedChange[] {
  const source = graph.resolve(rel.source);
  const target = graph.resolve(rel.target);
  const found = new Map<string, StagedChange[]>();
  const ordered = (changeset.changes as StagedChange[])
    .map((change, index) => ({ change, sequence: sequenceOf(change, index) }))
    .sort((a, b) => a.sequence - b.sequence);
  for (const { change } of ordered) {
    if (change.type !== "relationship-add" && change.type !== "relationship-delete") continue;
    const triple = stagedRelationshipTriple(change);
    if (
      triple &&
      (!rel.predicate || triple.predicate === rel.predicate) &&
      graph.resolve(triple.source) === source &&
      graph.resolve(triple.target) === target &&
      (!ends || madeOnEnds(change, ends, triple))
    ) {
      if (change.type === type) found.set(triple.predicate, [...(found.get(triple.predicate) ?? []), change]);
      else found.delete(triple.predicate);
    }
  }
  return [...found.values()].flat();
}

/**
 * The staged relationship changes (adds and deletes) with the given end: every one from `source`,
 * or every one to `target`, or between them when both are given; optionally one predicate.
 * Ends are compared through the graph, however they are spelled.
 */
export function stagedRelationshipChangesAtEnds(
  graph: ChangesetGraph,
  changeset: Changeset,
  ends: { source?: string; target?: string; predicate?: string }
): StagedChange[] {
  if (!ends.source && !ends.target) {
    throw new Error("stagedRelationshipChangesAtEnds needs a source or a target");
  }
  const source = ends.source ? graph.resolve(ends.source) : undefined;
  const target = ends.target ? graph.resolve(ends.target) : undefined;
  return (changeset.changes as StagedChange[]).filter((change) => {
    if (change.type !== "relationship-add" && change.type !== "relationship-delete") return false;
    const triple = stagedRelationshipTriple(change);
    return (
      !!triple &&
      (!ends.predicate || triple.predicate === ends.predicate) &&
      (!source || graph.resolve(triple.source) === source) &&
      (!target || graph.resolve(triple.target) === target)
    );
  });
}

/** What staging a relationship add would do, given the changeset's projected graph. */
export type RelationshipAddPlan =
  /** The projection already holds it, from the base model or this changeset. Stage nothing. */
  | { action: "duplicate" }
  /** This changeset deletes it, of the elements now at its ends. Unstage the deletion (these changes) instead of staging an add. */
  | { action: "restore"; keys: StagedChange[] }
  /** Not in the projection. Stage the add, and unstage this changeset's removals of it with nothing left to do (`done`). */
  | { action: "stage"; done?: StagedChange[] };

export function planRelationshipAdd(
  graph: ChangesetGraph,
  changeset: Changeset,
  triple: RelationshipTriple,
  properties?: Record<string, unknown>,
  removalsOf = changesByLink(changeset.changes as StagedChange[], "relationship-delete")
): RelationshipAddPlan {
  const existing = graph.getRelationship(triple.source, triple.predicate, triple.target);
  if (!existing) {
    // Removals with nothing left to do (#2866). Where the base has removed the link, any would read as a change of it.
    // Where the base has only moved it, one of where it was before would, beside that of where it is now, read as a
    // removal that the add only carries along; alone, it says what the plan found.
    const ends = graph.linkEnds(triple);
    const here = stagedRelationshipKeys(graph, changeset, "relationship-delete", triple, ends);
    const removals = removalsOf(triple, ends);
    const names = (removal: StagedChange) => {
      const { source, target } = stagedRelationshipTriple(removal) ?? {};
      return graph.baseRowsOf(removal).some((row) => !!source && !!target && row.source === graph.resolve(source) && row.target === graph.resolve(target));
    };
    const moved = removals.some((removal) => graph.baseRowsOf(removal).length > 0) && !removals.some(names);
    const outdated = moved ? [] : removals.filter((removal) => !names(removal));
    return { action: "stage", done: [...new Set([...here, ...outdated])] };
  }
  if (existing.status !== "deleted") return { action: "duplicate" };
  const deletes = stagedRelationshipKeys(graph, changeset, "relationship-delete", existing);
  const own = stagedRelationshipKeys(graph, changeset, "relationship-delete", existing, graph.linkEnds(triple));
  // Every deletion is of another element's link, at an id it gave up: this one is new (#2866).
  if (deletes.length > 0 && own.length === 0) return { action: "stage" };
  // Removed, then made with other properties: that is how a link's properties change.
  if (properties !== undefined && stableJson(properties) !== stableJson(existing.properties ?? {})) return { action: "stage" };
  return { action: "restore", keys: own };
}

/** Relationships in the projection from `source` to `target` (one predicate, or all) that are not deleted. */
export function liveRelationshipsBetween(
  graph: ChangesetGraph,
  source: string,
  target: string,
  predicate?: string
): GraphRelationship[] {
  const from = graph.resolve(source);
  const to = graph.resolve(target);
  return graph
    .relationships()
    .filter(
      (rel) =>
        rel.status !== "deleted" && rel.source === from && rel.target === to && (!predicate || rel.predicate === predicate)
    );
}

export interface StagedRelationshipDeleteResult {
  predicate: string;
  /** "unstaged": this changeset added it, so the add was dropped. "staged": a removal was staged. */
  status: "staged" | "unstaged";
}

/**
 * The staged change that deletes a live relationship of the projection. It names the row the way
 * relationships.yaml does, so the commit finds it.
 */
export function relationshipDeleteChange(rel: GraphRelationship): Omit<StagedChange, "sequenceNumber"> {
  const source = rel.raw?.source ?? rel.source;
  const target = rel.raw?.target ?? rel.target;
  return {
    type: "relationship-delete",
    elementId: `${source}::${rel.predicate}::${target}`,
    layerName: rel.layer,
    before: {
      source,
      target,
      predicate: rel.predicate,
      layer: rel.layer,
      ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
      ...(rel.properties ? { properties: rel.properties } : {}),
    },
  };
}

/** What a changeset staged to make a link the base has by now. */
export interface MadeInBase {
  /** Its own adds of it, and the removals staged with them. */
  staged: StagedChange[];
  /** The properties the plan found the link with and those it gives it, where it changes them: the base only moved it. */
  properties?: Record<"found" | "given", Record<string, unknown> | undefined>;
}

/**
 * For a link, the staged changes with nothing left to do once the changeset removes or moves a link the base has made too: kept, the
 * add would make it again (#2866). So are its changes to a link the base has since moved with an element, made at the id
 * that one had. A link moved on takes the plan's `properties` along.
 */
export function madeInBase(graph: ChangesetGraph, changeset: Changeset): (rel: GraphRelationship) => MadeInBase {
  const propertiesOf = (record: unknown) => (record as { properties?: Record<string, unknown> } | undefined)?.properties;
  // Read once, and only when the base has such a link: a call can remove or move thousands.
  let moved: Map<StagedChange, StagedChange[]> | undefined;
  const removalsOf = (add: StagedChange): StagedChange[] => {
    if (!moved) {
      moved = new Map();
      const inOrder = [...(changeset.changes as StagedChange[])].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
      for (const [removal, to] of carriedLinks(inOrder)) moved.set(to, [...(moved.get(to) ?? []), removal]);
    }
    return moved.get(add) ?? [];
  };
  const [addsOfLink, removalsOfLink] = (["relationship-add", "relationship-delete"] as const).map((type) => changesByLink(changeset.changes as StagedChange[], type));
  return (rel) => {
    const ends = graph.linkEnds(rel);
    const ofLink = addsOfLink(rel, ends);
    const here = rel.alreadyInBase || ofLink.length > 0 ? stagedRelationshipKeys(graph, changeset, "relationship-add", rel, ends) : [];
    // Not one the plan moved there itself: that element is at two ids then.
    const before = ofLink.filter((add) => {
      const triple = stagedRelationshipTriple(add);
      return !linkEnds(add).source?.path && !linkEnds(add).target?.path && !!triple && (graph.resolve(triple.source) !== rel.source || graph.resolve(triple.target) !== rel.target);
    });
    const adds = [...new Set([...here, ...before])];
    // The base has the link in one place, and the call's own change says what becomes of it there: no earlier removal does.
    const removals = [...new Set([...adds.flatMap(removalsOf), ...(adds.length > 0 ? removalsOfLink(rel, ends) : [])])].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    const [found, given] = [propertiesOf(removals[0]?.before), propertiesOf(adds.at(-1)?.after)];
    const changes = removals.length > 0 && stableJson(found ?? null) !== stableJson(given ?? null);
    return { staged: [...adds, ...removals], ...(changes ? { properties: { found, given } } : {}) };
  };
}

/**
 * The links among those at an element that a call has to remove or move: not a plan's own add, at the id an end had, of
 * one the base has since moved. That goes with the link where it is now (`made`), and by itself would name an id
 * nothing is at (#2866).
 */
export function withoutOutdated(graph: ChangesetGraph, changeset: Changeset, rels: GraphRelationship[], made: (rel: GraphRelationship) => MadeInBase): GraphRelationship[] {
  const isOwn = (rel: GraphRelationship) => rel.status === "added" && !rel.alreadyInBase;
  if (!rels.some(isOwn)) return rels;
  const outdated = new Set(rels.filter((rel) => !isOwn(rel)).flatMap((rel) => made(rel).staged));
  if (outdated.size === 0) return rels;
  return rels.filter((rel) => {
    const adds = isOwn(rel) ? stagedRelationshipKeys(graph, changeset, "relationship-add", rel) : [];
    return adds.length === 0 || !adds.every((add) => outdated.has(add));
  });
}

/**
 * Removes `relationships` (live ones from the projection) within a changeset: unstages the ones
 * this changeset added and stages a deletion for the rest.
 */
export async function stageRelationshipDeletes(
  manager: StagingAreaManager,
  graph: ChangesetGraph,
  changeset: Changeset,
  relationships: GraphRelationship[]
): Promise<StagedRelationshipDeleteResult[]> {
  const results: StagedRelationshipDeleteResult[] = [];
  const [removals, deletes]: [StagedChange[], Array<Omit<StagedChange, "sequenceNumber">>] = [[], []];
  const made = madeInBase(graph, changeset);
  for (const rel of relationships) {
    if (rel.status === "added") {
      removals.push(...stagedRelationshipKeys(graph, changeset, "relationship-add", rel));
      results.push({ predicate: rel.predicate, status: "unstaged" });
      continue;
    }
    removals.push(...made(rel).staged);
    deletes.push(relationshipDeleteChange(rel));
    results.push({ predicate: rel.predicate, status: "staged" });
  }
  await manager.stageMany(changeset.id!, deletes, [], removals);
  return results;
}

/**
 * The predicates the catalog allows from `source` to `target` (`forward`), and from `target` back
 * to `source` (`reverse`), each sorted. Type ids are spec node ids (`application.applicationservice`).
 */
export function predicatesBetween(source: string, target: string): { forward: string[]; reverse: string[] } {
  const between = (from: string, to: string) =>
    [...new Set(getValidRelationships(from, undefined, to).map((r) => r.predicate))].sort();
  return { forward: between(source, target), reverse: source === target ? [] : between(target, source) };
}

/** {@link predicatesBetween} as one suggestion line. */
export function predicatesBetweenLine(source: string, target: string): string {
  const { forward, reverse } = predicatesBetween(source, target);
  if (forward.length === 0 && reverse.length === 0) {
    return `The catalog allows no relationship between ${source} and ${target}, in either direction`;
  }
  const parts = [
    ...(forward.length ? [`${source} --[${forward.join(" | ")}]--> ${target}`] : []),
    ...(reverse.length ? [`${target} --[${reverse.join(" | ")}]--> ${source}`] : []),
  ];
  return `Between these types the catalog allows: ${parts.join("; ")}`;
}

/** What refusing an add for its cardinality says, and what to do instead. */
function cardinalityRefusal(
  limits: CardinalityLimits,
  triple: RelationshipTriple,
  conflict: CardinalityConflict,
  sourceSpec: string,
  targetSpec: string,
  inThisCall: boolean,
  ruleText?: SpecRuleText
): { reason: string; suggestions: string[] } {
  const { holder, end } = conflict;
  const where = inThisCall ? "earlier in this call" : "in the model or this changeset";
  const limit = limitDescription(limits, triple.predicate, end);
  const reason =
    end === "target"
      ? `${triple.target} already has a "${triple.predicate}" parent, ${holder.source} (${where}): ${limit}, so a target takes one`
      : `${triple.source} already has a "${triple.predicate}" link to ${holder.target} (${where}): ${limit}, so a source gives one`;
  const held = `${holder.source} --[${holder.predicate}]--> ${holder.target}`;
  return {
    reason,
    suggestions: [
      `To move it, relationship_delete ${held} and add this one`,
      `To keep both, use another predicate between these types (${predicatesBetweenLine(sourceSpec, targetSpec)}), or say the second placement in the element's description`,
      ...explainRule(ruleText, { kind: "cardinality", sourceSpec, predicate: triple.predicate, targetSpec, holder: holder }),
    ],
  };
}

/**
 * The catalog predicate a name not in the catalog most likely meant: `influences` for `influence`,
 * `delivers-value` for `delivers`, `satisfy` for `satisfies`. Matches the name with a plural `s`/`es`
 * added or removed, then its first hyphen segment, then a near spelling. Undefined when nothing is close.
 */
export function nearestPredicate(name: string, known: Iterable<string> = RELATIONSHIPS_BY_PREDICATE.keys()): string | undefined {
  const predicates = [...known];
  const lower = name.trim().toLowerCase();
  if (!lower || predicates.includes(name)) return undefined;
  const forms = (word: string) => [
    word,
    `${word}s`,
    `${word}es`,
    word.replace(/ies$/, "y"),
    word.replace(/(es|s)$/, ""),
    word.replace(/y$/, "ies"),
  ];
  const head = lower.split("-")[0];
  for (const form of [...forms(lower), ...(head !== lower ? forms(head) : [])]) {
    if (predicates.includes(form)) return form;
  }
  return findSimilar(lower, predicates, 2)[0];
}

/**
 * Validate a relationship combination using schema-driven registry
 * @returns {valid, suggestions} where suggestions are provided if invalid
 */
export function validateRelationshipCombination(
  sourceSpecNodeId: string,
  predicate: string,
  destSpecNodeId: string,
  /**
   * The spec the model declares (its version, or the manifest): a relationship type only a later
   * spec has is refused, or, when a manifest with no spec_version was read as 0.6.0, warned about
   * (`warning`) and allowed (#1411)
   */
  modelSpecVersion?: DeclaredSpec
): { valid: boolean; suggestions?: string[]; declaredSpec?: DeclaredSpecGap; warning?: string } {
  const valid =
    getValidRelationships(sourceSpecNodeId, predicate, destSpecNodeId).length >
    0;

  if (valid) {
    const declaredSpec = relationshipNotInDeclaredSpec(modelSpecVersion, sourceSpecNodeId, predicate, destSpecNodeId);
    if (declaredSpec?.assumed) return { valid: true, warning: declaredSpec.message };
    if (declaredSpec) {
      return {
        valid: false,
        declaredSpec,
        suggestions: [
          `project_upgrade (dr upgrade) moves the model from spec ${declaredSpec.modelVersion} to ${declaredSpec.bundled}; ` +
            "preview it, then stage the relationship again",
        ],
      };
    }
    return { valid: true };
  }

  // Generate helpful suggestions. First what the catalog allows between these two types, in
  // either direction, so the agent can pick a predicate in the same turn (#1354).
  const suggestions: string[] = [predicatesBetweenLine(sourceSpecNodeId, destSpecNodeId)];
  // A predicate the catalog doesn't have at all: say which one it has that reads the same. Placed
  // after the predicates line, which stays first.
  if (predicate && !RELATIONSHIPS_BY_PREDICATE.has(predicate)) {
    const nearest = nearestPredicate(predicate);
    suggestions.push(
      nearest
        ? `"${predicate}" is not a catalog predicate. Did you mean "${nearest}"?`
        : `"${predicate}" is not a catalog predicate. Use spec_type to see what the catalog allows`
    );
  }
  const validPredicates = getValidPredicatesForSource(sourceSpecNodeId);

  if (validPredicates.length > 0) {
    suggestions.push(
      `Valid predicates for ${sourceSpecNodeId}: ${validPredicates.join(", ")}`
    );
  } else {
    suggestions.push(`No valid relationships defined for ${sourceSpecNodeId}`);
  }

  // If predicate is provided, show valid destinations
  if (predicate) {
    const validDests = getValidDestinationsForSourceAndPredicate(
      sourceSpecNodeId,
      predicate
    );
    if (validDests.length > 0) {
      suggestions.push(
        `Valid destinations for --[${predicate}]-->: ${validDests.join(", ")}`
      );
    } else {
      suggestions.push(
        `No valid destinations for ${sourceSpecNodeId} --[${predicate}]-->`
      );
    }
  }

  // A model on a newer spec may use a relationship type this dr doesn't know yet: said right after
  // the predicates line, which stays first
  const ahead = specAheadNote(modelSpecVersion);
  if (ahead) suggestions.splice(1, 0, ahead);

  return { valid: false, suggestions };
}

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

export interface RelationshipBatchItem {
  source: string;
  predicate: string;
  target: string;
  properties?: Record<string, unknown>;
}

/** An element the batch itself adds, so relationships in the same batch can name it. */
export interface PendingElement {
  id: string;
  layer: string;
  type: string;
  /** The name the element was sent with. A same-call reference may use it instead of the id. */
  name?: string;
  /**
   * The id its name derives before the id is cut at 100 characters and given a hash, when it was
   * (#2081): a same-call reference may use it instead of the shortened `id`.
   */
  uncutId?: string;
}

/** An element the batch refused to add: why, and what it was sent as, so a reference to it can say so. */
export interface RejectedElement {
  reason: string;
  name: string;
  layer: string;
  type: string;
}

/**
 * An id two different names give, of which the batch kept one element and refused the other
 * (#1297): "galaxyLayout tests" and "galaxy-layout tests" both give `...galaxy-layout-tests`. A
 * reference by that id, exact or without its hyphens, could mean either, and one by the refused name
 * means the element that was not added: both are reported, never bound to the element kept.
 */
export interface IdCollision {
  /** The id both names give. */
  id: string;
  /** The element that holds the id: its name, and where it is (`elements[0], which this call adds`). */
  kept: { name?: string; where: string };
  /** The name the batch refused for the id. */
  refusedName: string;
  /**
   * Set when the refused name is the holder's own, sent with another description, attributes or
   * source reference than the holder has (#2048): what differs, as "description and source
   * reference". The id is contested because the holder is not the element sent.
   */
  differsIn?: string;
}

/** A slug reduced to its letters and digits, so `graph-layout-snapshot` and `graphlayoutsnapshot` compare equal. */
function compactSlug(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The candidate id of the same layer and type that starts most like `id`, when they share at least
 * {@link MIN_SHARED_START} characters of the name and half of the shorter name. Two tools that cut
 * or slug one long name differently give ids that are far apart by edit distance and identical at
 * the start.
 */
export function longestSharedStart(id: string, candidates: string[]): string | undefined {
  const [layer, type, ...rest] = id.split(".");
  const slug = rest.join(".");
  if (!layer || !type || !slug) return undefined;
  const prefix = `${layer}.${type}.`;
  let best: { id: string; shared: number } | undefined;
  for (const candidate of candidates) {
    if (!candidate.startsWith(prefix) || candidate === id) continue;
    const other = candidate.slice(prefix.length);
    let shared = 0;
    while (shared < slug.length && shared < other.length && slug[shared] === other[shared]) shared++;
    if (shared < MIN_SHARED_START || shared * 2 < Math.min(slug.length, other.length)) continue;
    if (!best || shared > best.shared) best = { id: candidate, shared };
  }
  return best?.id;
}

const MIN_SHARED_START = 12;

/** The fewest words a reference has for {@link closestByWords} to guess from them. */
const MIN_REF_WORDS = 3;

const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The elements of the reference's layer and type whose name or source symbol holds its words: what a test case id written from the case's
 * title names, when the element's name has its suite's too, or its id is cut (#2774). The most words held first (at least four in five),
 * then the fewest others in the last part of the name or symbol; several that tie are all offered, three at most.
 */
export function closestByWords(ref: string, candidates: Iterable<{ id: string; texts: readonly string[] }>): string[] {
  const [layer, type, ...rest] = ref.split(".");
  const words = [...new Set(wordsOf(rest.join(".")))];
  if (words.length < MIN_REF_WORDS) return [];
  const prefix = `${layer}.${type}.`;
  const scored: Array<{ id: string; held: number; extra: number }> = [];
  for (const { id, texts } of candidates) {
    if (!id.startsWith(prefix) || id === ref) continue;
    let best: { held: number; extra: number } | undefined;
    for (const text of texts) {
      const all = new Set(wordsOf(text));
      const held = words.filter((w) => all.has(w)).length;
      const last = new Set(wordsOf(text.slice(text.lastIndexOf(">") + 1)));
      const extra = [...last].filter((w) => !words.includes(w)).length;
      if (!best || held > best.held || (held === best.held && extra < best.extra)) best = { held, extra };
    }
    if (best && best.held * 5 >= words.length * 4) scored.push({ id, ...best });
  }
  scored.sort((a, b) => b.held - a.held || a.extra - b.extra || a.id.localeCompare(b.id));
  return scored.filter((c) => c.held === scored[0].held && c.extra === scored[0].extra).slice(0, 3).map((c) => c.id);
}

/**
 * The elements this call adds that `ref` names without their exact id: `layer.type.slug` whose type
 * and slug equal a new element's once hyphens (and case and other separators) are ignored, or the
 * element's name as sent. The id splits camelCase (`GraphLayoutSnapshot` becomes
 * `graph-layout-snapshot`), and an agent naming an element it adds in the same call often guesses
 * the id unsplit. The projection's own elements are matched the same way by the batch planner. More
 * than one match is ambiguous: the caller reports it rather than picking one.
 */
export function looselyMatchedPending(ref: string, pending: Iterable<PendingElement>): PendingElement[] {
  const [layer, type, ...rest] = ref.split(".");
  const slug = compactSlug(rest.join("."));
  const matches: PendingElement[] = [];
  for (const element of pending) {
    if (element.name !== undefined && element.name === ref) {
      matches.push(element);
      continue;
    }
    if (!slug) continue;
    const [elementLayer, elementType, ...elementRest] = element.id.split(".");
    if (layer === elementLayer && compactSlug(type) === compactSlug(elementType) && slug === compactSlug(elementRest.join("."))) {
      matches.push(element);
    }
  }
  return matches;
}

/**
 * What a reference that is not an exact id names in the projection, by an element's name or by
 * its id without hyphens: the one live element (`id`), or every candidate when there are several
 * (`candidates`), or nothing. For the single form of relationship_add; a list goes through
 * {@link planRelationshipBatch}, which also knows the elements its call adds.
 */
export function resolveLooseReference(graph: ChangesetGraph, ref: string): { id: string } | { candidates: string[] } | undefined {
  const key = compactId(ref);
  const matches = [...graph.elements.values()]
    .filter((e) => e.status !== "deleted" && (e.name === ref || (key !== undefined && compactId(e.id) === key)))
    .map((e) => e.id);
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? { id: matches[0] } : { candidates: matches };
}

/**
 * "added" is "staged" when no changeset is active and the add is written to the model. "unchanged":
 * the model or the changeset already has it as sent, nothing written (a batch sent again, #1296).
 * "duplicate": the same relationship earlier in this batch.
 */
export type RelationshipBatchStatus = "staged" | "added" | "restored" | "unchanged" | "duplicate" | "invalid";

export interface RelationshipBatchResult {
  /** Position in the request, from 0. */
  index: number;
  source: string;
  predicate: string;
  target: string;
  status: RelationshipBatchStatus;
  /** Why the item was a duplicate or invalid. */
  reason?: string;
  suggestions?: string[];
  /** How an end that named an element without its exact id was read. */
  notes?: string[];
  /** The same as data: each end as sent that was not an exact id, and the id it was read as. */
  readAs?: Record<string, string>;
  /** Written, with something to know: a relationship type the version assumed for the model lacks (#1411). */
  warnings?: string[];
}

export interface RelationshipBatchPlan {
  /** The adds to stage (or write), in request order. */
  changes: Array<Omit<StagedChange, "sequenceNumber">>;
  /** Staged deletions to unstage: the batch re-adds what this changeset deleted. */
  unstageKeys: StagedChange[];
  results: RelationshipBatchResult[];
}

/**
 * Checks a list of relationship adds against the projected graph and the catalog, without writing.
 * Each item is to be staged, a duplicate (in the projection, or earlier in the batch), restored
 * (the changeset deletes it), or invalid with the reason. An invalid item does not stop the rest.
 * Ends may name elements in `pending` (added by the same call); `rejected` holds, by id, the
 * elements the same call refused to add, with why, so the reason says so. An end that is not an
 * exact id is read as the one element it names by its name or its id without hyphens, among
 * `pending` and the projection (the model as the changeset leaves it), with a note saying so.
 * `collisions` lists the ids two names in the call gave (one element kept, the other refused): an
 * end naming such an id, or a refused name, is reported instead of bound (#1297).
 */
export async function planRelationshipBatch(
  graph: ChangesetGraph,
  changeset: Changeset,
  items: RelationshipBatchItem[],
  options: {
    pending?: Map<string, PendingElement>;
    rejected?: Map<string, RejectedElement>;
    collisions?: IdCollision[];
    /** The status for an add: "staged" into the changeset (default), or "added" to the model. */
    addStatus?: "staged" | "added";
    /** The spec the model declares (its manifest): a relationship type only a later spec has is refused (#1411). */
    specVersion?: DeclaredSpec;
  } = {}
): Promise<RelationshipBatchPlan> {
  const addStatus = options.addStatus ?? "staged";
  const ruleText = await loadSpecRuleText().catch(() => undefined);
  const pending = options.pending ?? new Map<string, PendingElement>();
  const rejected = options.rejected ?? new Map<string, RejectedElement>();
  const collisionsById = new Map<string, IdCollision[]>();
  const collisionsByCompactId = new Map<string, IdCollision[]>();
  const collisionsByRefusedName = new Map<string, IdCollision[]>();
  const push = <K>(map: Map<K, IdCollision[]>, key: K, c: IdCollision) => map.set(key, [...(map.get(key) ?? []), c]);
  for (const c of options.collisions ?? []) {
    push(collisionsById, c.id, c);
    const key = compactId(c.id);
    if (key) push(collisionsByCompactId, key, c);
    push(collisionsByRefusedName, c.refusedName, c);
  }
  const catalog = new RelationshipCatalog();
  await catalog.load();

  const changes: RelationshipBatchPlan["changes"] = [];
  const unstageKeys: StagedChange[] = [];
  const results: RelationshipBatchResult[] = [];
  const seen = new Set<string>();
  const removalsOf = changesByLink(changeset.changes as StagedChange[], "relationship-delete");

  const isLive = (id: string): boolean => {
    const element = graph.getElement(id);
    return !!element && element.status !== "deleted";
  };

  // The projection's live elements by name and by compacted id, built on the first reference that
  // is not an exact id: most batches name every element exactly and never need it.
  let liveByName: Map<string, PendingElement[]> | undefined;
  let liveByCompactId: Map<string, PendingElement[]> | undefined;
  const whereOf = new Map<string, string>();
  const looselyMatchedLive = (ref: string, by: { name: boolean }): Array<PendingElement & { where: string }> => {
    if (!liveByName || !liveByCompactId) {
      liveByName = new Map();
      liveByCompactId = new Map();
      for (const e of graph.elements.values()) {
        if (e.status === "deleted" || pending.has(e.id)) continue;
        const entry = { id: e.id, layer: e.layer, type: e.type, name: e.name };
        whereOf.set(e.id, e.status === "added" && !e.alreadyInBase ? "which this changeset adds" : "which the model has");
        if (e.name) liveByName.set(e.name, [...(liveByName.get(e.name) ?? []), entry]);
        const key = compactId(e.id);
        if (key) liveByCompactId.set(key, [...(liveByCompactId.get(key) ?? []), entry]);
      }
    }
    const found = new Map<string, PendingElement>();
    if (by.name) for (const e of liveByName.get(ref) ?? []) found.set(e.id, e);
    const key = compactId(ref);
    for (const e of (key && liveByCompactId.get(key)) || []) found.set(e.id, e);
    return [...found.values()].map((e) => ({ ...e, where: whereOf.get(e.id)! }));
  };

  let uncutIndex: Map<string, PendingElement> | undefined;
  /** The call's own elements by the untruncated id their names derive, for those whose id was shortened. */
  const pendingByUncutId = (): Map<string, PendingElement> => {
    if (!uncutIndex) {
      uncutIndex = new Map();
      for (const e of pending.values()) if (e.uncutId) uncutIndex.set(e.uncutId, e);
    }
    return uncutIndex;
  };

  type Endpoint = PendingElement & { note?: string; readFrom?: string };
  /** An end naming an id two names gave, or the name the batch refused for it: never bound (#1297). */
  const collisionError = (collisions: IdCollision[], role: "Source" | "Target", ref: string, byName: boolean) => {
    const { id, kept } = collisions[0];
    const refused = [...new Set(collisions.map((c) => `"${c.refusedName}"`))].join(" and ");
    const keptName = kept.name !== undefined ? `"${kept.name}"` : "an element";
    // The holder carries the refused name itself: this call sent it with other content (#2048).
    if (collisions.every((c) => c.differsIn)) {
      const differsIn = [...new Set(collisions.map((c) => c.differsIn))].join(", ");
      const inCall = kept.where.includes("this call adds");
      return {
        error: inCall
          ? `${role} ${ref} names ${keptName} (${kept.where}), which this call sent again with another ${differsIn}: the repeat was not added, so the relationship is not linked`
          : `${role} ${ref} names ${keptName} (${kept.where}), which this call sent with another ${differsIn} and did not add: the relationship is not linked to the element that is there`,
        suggestions: inCall
          ? ["Send the element once, as it should be, then send the relationship again"]
          : [
              `To link ${keptName} as it is, send the relationship by itself (relationship_add)`,
              `Or change ${keptName} with model_update, or send it as it is there, then send the relationship again`,
            ],
      };
    }
    const error = byName
      ? `${role} ${ref} was not added: the name gives the id ${id}, which ${keptName} holds (${kept.where})`
      : `${role} ${ref} is the id of more than one name: ${keptName} (${kept.where}) and ${refused} (not added)`;
    return {
      error,
      suggestions: [
        `Give ${refused} a name that differs in its letters or digits, then send it and its relationships again`,
        ...(kept.name !== undefined ? [`To link ${keptName}, name it by its name`] : []),
      ],
    };
  };

  const endpoint = (id: string, role: "Source" | "Target"): Endpoint | { error: string; suggestions: string[] } => {
    const contested = collisionsById.get(id);
    if (contested) return collisionError(contested, role, id, false);
    const added = pending.get(id);
    if (added) return added;
    const element = graph.getElement(id);
    if (element && element.status !== "deleted") return { id: element.id, layer: element.layer, type: element.type };
    if (element) return { error: `${role} element ${id} not found (this changeset deletes it)`, suggestions: [] };
    // The id a long name derives before it is cut: the element this call added under its shortened
    // id is the one named (#2081). An element held under this exact id wins, and a contested id was
    // reported above.
    const shortened = pendingByUncutId().get(id);
    if (shortened) {
      return {
        ...shortened,
        note: `${role} ${id} read as ${shortened.id}, which this call adds (its id is shortened)`,
        readFrom: id,
      };
    }
    const refusal = rejected.get(id);
    if (refusal) return { error: `${role} element ${id} was not added: ${refusal.reason}`, suggestions: [] };
    const refusedName = collisionsByRefusedName.get(id);
    if (refusedName) return collisionError(refusedName, role, `"${id}"`, true);
    const compactKey = compactId(id);
    const contestedLoosely = compactKey ? collisionsByCompactId.get(compactKey) : undefined;
    if (contestedLoosely) return collisionError(contestedLoosely, role, id, false);

    // Not an exact id: it may name an element by its unhyphenated id or its name. The elements
    // this call adds and the ones the projection already holds (the model, and what the active
    // changeset stages) are matched alike, so a later call can name what an earlier one staged.
    const loose = looselyMatchedPending(id, pending.values());
    const looseRefusals = looselyMatchedPending(
      id,
      [...rejected.entries()]
        // A refused id that a later element added after all names that element, as an exact id
        // would; one already live in the model names that element, which `existing` lists.
        .filter(([rejectedId]) => !pending.has(rejectedId) && !isLive(rejectedId))
        .map(([rejectedId, r]) => ({ id: rejectedId, layer: r.layer, type: r.type, name: r.name }))
    );
    // One match, among this call's elements and the projection's, is what the reference names.
    // More than one is never guessed at, even when one of them is this call's own: a name shared
    // with an element of another layer (an entity, its table, its schema) could mean either, and
    // a wrong link staged quietly is worse than one item sent again with its id.
    const existing = looselyMatchedLive(id, { name: true });
    const matches = [...loose, ...existing];
    if (matches.length === 1 && looseRefusals.length === 0) {
      const where = loose.length === 1 ? "which this call adds" : existing[0].where;
      return {
        id: matches[0].id,
        layer: matches[0].layer,
        type: matches[0].type,
        note: `${role} ${id} read as ${matches[0].id}, ${where}`,
        readFrom: id,
      };
    }
    if (matches.length > 0) {
      // An element this call refused that matches the same way makes the reference ambiguous
      // too: linking to the accepted one could bypass the refusal.
      const refusedIds = looseRefusals.map((e) => `${e.id} (not added: ${rejected.get(e.id)!.reason})`);
      return {
        error:
          `${role} ${id} is not an exact id and matches more than one element: ` +
          [...loose.map((e) => `${e.id} (this call adds it)`), ...existing.map((e) => e.id), ...refusedIds].join(", "),
        suggestions: ["Name the element by its exact id"],
      };
    }
    if (looseRefusals.length === 1) {
      const rejectedId = looseRefusals[0].id;
      return { error: `${role} element ${rejectedId} was not added: ${rejected.get(rejectedId)!.reason}`, suggestions: [] };
    }
    const layerPrefix = `${id.split(".")[0]}.`;
    const inLayer = [...graph.elements.values()].filter((e) => e.status !== "deleted" && e.id.startsWith(layerPrefix));
    const addedInLayer = [...pending.values()].filter((e) => e.id.startsWith(layerPrefix));
    const candidates = inLayer.map((e) => e.id).concat(addedInLayer.map((e) => e.id));
    // An id cut or slugged differently from the same long name is many edits away but starts the
    // same: offer the element whose id shares the longest beginning too (#1225).
    const sameStart = longestSharedStart(id, candidates);
    // One written from a test case's title shares words with its element, not a start (#2774).
    const byWords = closestByWords(id, [
      ...inLayer.map((e) => ({ id: e.id, texts: [e.name, ...(e.sourceReference?.locations ?? []).flatMap((l) => (l.symbol ? [l.symbol] : []))] })),
      ...addedInLayer.map((e) => ({ id: e.id, texts: e.name ? [e.name] : [] })),
    ]);
    const similar = [...new Set([...byWords, ...(sameStart ? [sameStart] : []), ...findSimilar(id, candidates, 4)])].slice(0, 3);
    return {
      error: `${role} element ${id} not found`,
      suggestions: similar.length
        ? [`Did you mean: ${similar.join(" or ")}?`]
        : ['Use "model_search" to find elements, or "changeset_brief" to see what this changeset adds'],
    };
  };

  items.forEach((item, index) => {
    const asSent = { index, source: item.source, predicate: item.predicate, target: item.target };
    const invalid = (reason: string, suggestions?: string[]) => {
      results.push({ ...asSent, status: "invalid", reason, ...(suggestions?.length ? { suggestions } : {}) });
    };

    if (!item.source || !item.predicate || !item.target) {
      return invalid("Each relationship needs source, predicate and target");
    }
    const source = endpoint(item.source, "Source");
    if ("error" in source) return invalid(source.error, source.suggestions);
    const target = endpoint(item.target, "Target");
    if ("error" in target) return invalid(target.error, target.suggestions);

    const sourceSpec = `${source.layer}.${normalizeNodeType(source.layer, source.type)}`;
    const targetSpec = `${target.layer}.${normalizeNodeType(target.layer, target.type)}`;
    const validation = validateRelationshipCombination(sourceSpec, item.predicate, targetSpec, options.specVersion);
    if (validation.declaredSpec) return invalid(validation.declaredSpec.message, validation.suggestions);
    if (!validation.valid) {
      return invalid(`The catalog has no ${sourceSpec} --[${item.predicate}]--> ${targetSpec}`, [
        ...(validation.suggestions ?? []),
        ...explainRule(ruleText, { kind: "triple", sourceSpec, predicate: item.predicate, targetSpec }),
      ]);
    }
    const relType = catalog.getTypeByPredicate(item.predicate);
    if (relType && !relType.semantics.reflexivity && source.id === target.id) {
      return invalid(`Predicate "${item.predicate}" does not allow reflexive relationships`);
    }

    const triple = { source: source.id, predicate: item.predicate, target: target.id };
    const key = `${triple.source}::${triple.predicate}::${triple.target}`;
    const notes = [source, target].flatMap((end) => ("note" in end && end.note ? [end.note] : []));
    const readAs = Object.fromEntries([source, target].flatMap((end) => (end.readFrom ? [[end.readFrom, end.id]] : [])));
    const resolved = {
      ...asSent,
      ...triple,
      ...(notes.length ? { notes, readAs } : {}),
      ...(validation.warning ? { warnings: [validation.warning] } : {}),
    };
    if (seen.has(key)) {
      results.push({ ...resolved, status: "duplicate", reason: "Repeated earlier in this batch" });
      return;
    }
    seen.add(key);

    // Ends this batch adds are checked in the projection too: one the changeset deleted and the
    // batch re-adds may have relationships whose deletion is staged, which are restored.
    const plan = planRelationshipAdd(graph, changeset, triple, item.properties, removalsOf);
    if (plan.action === "duplicate") {
      // Already there: a no-op, unless it was sent with other properties, which an add never changes.
      const there = graph.getRelationship(triple.source, triple.predicate, triple.target);
      if (item.properties !== undefined && stableJson(item.properties) !== stableJson(there?.properties ?? {})) {
        results.push({
          ...resolved,
          status: "invalid",
          reason: "Already in the model or this changeset, with other properties: an add does not change them",
          suggestions: ["Delete it (relationship_delete) and add it again with these properties"],
        });
        return;
      }
      results.push({ ...resolved, status: "unchanged", reason: "Already in the model or this changeset" });
      return;
    }
    if (plan.action === "restore") {
      unstageKeys.push(...plan.keys);
      results.push({ ...resolved, status: "restored" });
      return;
    }
    // A slot the catalog's cardinality limits is taken: refused here, not only when the changeset lands.
    // The limits are every entry for the target's type, not only this link's own (#2047).
    const limits = cardinalityLimits(sourceSpec, item.predicate, targetSpec);
    if (limits && (limits.limitsTarget || limits.limitsSource)) {
      const inProjection = graph.relationships().filter((rel) => rel.status !== "deleted");
      const conflict = cardinalityConflict(limits, triple, inProjection);
      const batch = conflict
        ? undefined
        : cardinalityConflict(
            limits,
            triple,
            changes.map((c) => c.after as unknown as RelationshipTriple)
          );
      const found = conflict ?? batch;
      if (found) {
        const refusal = cardinalityRefusal(limits, triple, found, sourceSpec, targetSpec, !!batch, ruleText);
        return invalid(refusal.reason, refusal.suggestions);
      }
    }
    unstageKeys.push(...(plan.done ?? []));
    changes.push({
      type: "relationship-add",
      elementId: key,
      layerName: source.layer,
      after: {
        source: triple.source,
        target: triple.target,
        predicate: triple.predicate,
        layer: source.layer,
        ...(target.layer !== source.layer ? { targetLayer: target.layer } : {}),
        category: "structural",
        ...(item.properties ? { properties: item.properties } : {}),
      },
    });
    results.push({ ...resolved, status: addStatus });
  });

  return { changes, unstageKeys, results };
}

/**
 * Whether this changeset had staged an add matching `rel` (its predicate, or any when none is given)
 * and unstaged it since: a delete sent again after it unstaged the add finds nothing live, and that
 * is the delete already done, not a relationship that never was (#1296).
 */
export function unstagedRelationshipAdd(
  graph: ChangesetGraph,
  changeset: Changeset,
  rel: { source: string; predicate?: string; target: string }
): boolean {
  const source = graph.resolve(rel.source);
  const target = graph.resolve(rel.target);
  return changeset.unstaged.some((tombstone) => {
    if (tombstone.rewritten || tombstone.change.type !== "relationship-add") return false;
    const triple = stagedRelationshipTriple(tombstone.change as StagedChange);
    return (
      !!triple &&
      (!rel.predicate || triple.predicate === rel.predicate) &&
      graph.resolve(triple.source) === source &&
      graph.resolve(triple.target) === target
    );
  });
}

/** Whether this changeset had staged an add of the element and unstaged it since (see {@link unstagedRelationshipAdd}). */
export function unstagedElementAdd(graph: ChangesetGraph, changeset: Changeset, id: string): boolean {
  const resolved = graph.resolve(id);
  return changeset.unstaged.some(
    (tombstone) => !tombstone.rewritten && tombstone.change.type === "add" && graph.resolve(tombstone.change.elementId) === resolved
  );
}

/**
 * Keys of the staged changes that put an element in this changeset, to unstage when the element is
 * deleted: its add (and any update staged over it) and the relationship adds that name it. Empty
 * when this changeset does not add the element (a base element's delete is staged, not unstaged).
 * `identifiers` are every id the element goes by (its UUID and its path): a staged change names it
 * by either (#2046).
 */
export function stagedAddKeysOf(changeset: Changeset, identifiers: Iterable<string>): string[] {
  const ids = new Set(identifiers);
  const changes = changeset.changes as StagedChange[];
  const own = changes.filter((c) => !c.type.startsWith("relationship-") && ids.has(c.elementId));
  if (!own.some((c) => c.type === "add")) return [];
  const keys = new Set(own.map((c) => c.elementId));
  for (const change of changes) {
    if (change.type !== "relationship-add") continue;
    const triple = stagedRelationshipTriple(change);
    if (triple && (ids.has(triple.source) || ids.has(triple.target))) keys.add(change.elementId);
  }
  return [...keys];
}

/** JSON with object keys sorted, so two values compare equal whatever their key order. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v
  );
}

/** Counts of a batch's results by status. */
export function countByStatus(results: Array<{ status: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}
