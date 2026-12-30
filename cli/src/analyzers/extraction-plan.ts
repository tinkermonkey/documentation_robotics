/**
 * Plan an as-built changeset from what the extraction read (cards/extract.ts): what to add, what
 * to update, which relationships to stage, what is already modelled, what looks deleted, and which
 * symbols need the agent's decision. Pure: it reads the projected model and writes nothing.
 * `codebase_extract` stages the plan.
 *
 * Existing elements are matched to symbols by their source reference (file and symbol); a route
 * also matches an `api.operation` with the same method and path, and a decided symbol matches an
 * element of its type and id that has no source location yet. A match whose code-derived fields
 * are unchanged is left out, a match that changed is an update, and a decided symbol with no match
 * is an add. So an empty model gets the bootstrap and an unchanged repository gets nothing.
 *
 * Deletes are never planned, only listed: an element whose source file is gone, or whose symbol
 * the file no longer has, is a candidate delete, with the evidence.
 */
import type { ExtractionCoverage } from "../core/extraction-observability.js";
import path from "node:path";
import type { ChangesetGraph, GraphElement } from "../core/changeset-graph.js";
import { normalizeName } from "../core/changeset-matching.js";
import { CodeMatcher, cleanFile, elementLocations, normPath, parseRouteName, renamedTitleCandidates, routeKey, routeKeysWithPrefixes, routerPrefixReader, type CodeMatch, type RenameMap } from "../core/code-matcher.js";
import type { SourceReference } from "../types/source-reference.js";
import { MAX_ID_SLUG, deriveElementId, elementUnderEarlierId, toKebabCase } from "../utils/id-generator.js";
import { callEdgeVerdict, resolvedToDefinition, SCOPE_RESOLVED } from "./call-evidence.js";
import { changedInRange } from "./code-changes.js";
import { isNamed, normFile, type PlannedElementRef } from "./triage.js";
import type { CodeHashes } from "./cards/code-hash.js";
import type { DocEvidence } from "./cards/docs.js";
import { NOT_PROJECT_RECORD, planDecisionRecords, type RetiredDecision } from "./decision-records.js";
import type { ImpactedSymbol } from "./types.js";
import { ABOUT_LAYERS, callersByLine, callsThroughHelpers, elementsNaming, standing, titleNames, type HelperCall } from "./link-ends.js";
import { dedupeRelationships, relationshipFor, type EdgeRelationship } from "./edge-relationships.js";
import {
  FILE_JOINED_EDGES,
  extractedSymbolOf,
  shortQualifiedName,
  symbolSpellings,
  type EdgeEnd,
  type ExtractedEdge,
  type ExtractedSymbol,
  type ExtractionGraph,
} from "./cards/extract.js";
import { INFRA_LABELS } from "./cards/build.js";
import type { NotFollowed } from "./cards/types.js";
import { TEST_CASE_LABEL, TEST_SUITE_LABEL, TITLE_SEPARATOR } from "./cards/test-cases.js";
import { TEST_PATH, describeRouteReach, type RouteReach } from "./cards/routes.js";
import type { ClusterEvidence } from "./cards/clusters.js";
import type { Tier1Hint } from "./classifier/types.js";
import type { Visibility } from "./cards/visibility.js";
import { declaredNowIn, fileDeclares } from "./moved-symbols.js";
import { sharedUseOf, unconfirmedUseOf, type SharedUse, type TypeAlternative, type UnconfirmedUse } from "./shared-use.js";
import { isProjectRule, projectRuleName } from "./project-rules.js";
import { isAgentDecision, isCardDecision, suggestionFor, type Suggestion } from "./suggestion.js";

/** Edges that say a file refers to a type: it names it, imports it, or calls it (a constructor). */
const REFERENCE_EDGES: ReadonlySet<string> = new Set(["USAGE", "IMPORTS", "CALLS"]);

/**
 * Whether `refs` (what a file names, imports or calls) refers to the class `cls` itself: the class, or
 * its constructor (`Owner.Owner` in Java and C#, `constructor` in TypeScript, `__init__` in Python),
 * which is how the index records `new Owner()`. A member such as `Owner.name` doesn't count: the
 * index matches members by name.
 */
function refersToClass(refs: Set<string> | undefined, cls: string): boolean {
  if (!refs) return false;
  const simple = cls.slice(cls.lastIndexOf(".") + 1);
  return refs.has(cls) || refs.has(`${cls}.${simple}`) || refs.has(`${cls}.constructor`) || refs.has(`${cls}.__init__`);
}

/** Files a `since` range changed, relative to the codebase root. */
export interface CodeChanges {
  /** Files added or modified (a renamed file under its new path). */
  changed: Set<string>;
  /** Files deleted, or renamed away: old path -> new path (null when deleted). */
  deleted: Map<string, string | null>;
  /**
   * The lines each changed file changed, on its new side: line ranges, or "all" for a file that
   * is new in the range. A changed file missing here changed in a way git can't place (binary).
   */
  hunks?: Map<string, LineRanges>;
  /**
   * A file's text at the range's base commit; null when it didn't exist there, undefined when it
   * can't be read.
   */
  fileAtBase?: (file: string) => string | null | undefined;
  /** Why the changed lines couldn't be read, when they couldn't (so no card says changedInRange). */
  hunksError?: string;
  /**
   * The symbols the analyzer says the range changed (CBM `detect_changes` seeds), by full
   * qualified name. When present they decide which cards say changedInRange, in place of mapping
   * {@link hunks} to the cards' lines; modules and routes, which the analyzer doesn't seed, keep the
   * file and line rule.
   */
  seeds?: ReadonlySet<string>;
  /**
   * Files whose cards keep the line rule though {@link seeds} is given: the analyzer seeded every
   * symbol in them (`whole_file`, which CBM 0.12.1 does for a pure insertion) while git places the
   * changed lines.
   */
  lineRuleFiles?: ReadonlySet<string>;
}

/**
 * A changed line range, [start, end] (1-based, inclusive). A pure deletion has no new lines: it is
 * the line before the deleted block, [N, N, true], so it says where code went, not which symbol
 * changed.
 */
export type LineRange = [start: number, end: number] | [start: number, end: number, deletion: true];

/** Changed lines of a file: line ranges, or the whole file. */
export type LineRanges = LineRange[] | "all";

export interface PlannedElement {
  id: string;
  layer: string;
  type: string;
  name: string;
  description?: string;
  attributes: Record<string, unknown>;
  /** Where the code is; absent for a route CBM found no file for (it is matched by method and path). */
  sourceReference?: SourceReference;
  /** The symbol it came from. */
  symbol: ExtractedSymbol;
  rule: string;
  /** Attributes whose value is a placeholder extraction made up, not read from the code (`operationId`, ...). */
  defaulted?: string[];
  /** Elements of its type the model already has with a location in the same file under another symbol (#2089): evidence, never a block. */
  sameFile?: SameFileElement[];
}

/** An element of the same layer and type that names the same file under other symbols (#2089, #2156). */
export interface SameFileElement {
  id: string;
  type: string;
  /** The symbols it names in that file (empty when it names the file alone). */
  symbols: string[];
  /** Why it is offered for a symbol beside it: the only one of its type there, or a name that extends the symbol's. */
  why: string;
}

export interface PlannedUpdate {
  id: string;
  layer: string;
  /** The changed fields and their new values (`description`, `attributes.http_path`, `source_reference`). */
  fields: Record<string, unknown>;
  symbol: ExtractedSymbol;
}

export interface PlannedRelationship {
  source: string;
  predicate: string;
  target: string;
  sourceLayer: string;
  targetLayer: string;
  /** The CBM edge type it came from. */
  edge: string;
  /**
   * What the link rests on, for the agent that decides it: the edge, the call sites and how the
   * index resolved them. The link is a suggestion; this is what the agent weighs it by (#1492).
   */
  evidence?: LinkEvidence;
}

/** One place a suggested link comes from: a CBM edge between two symbols. */
export interface LinkSite {
  from: string;
  fromFile: string | null;
  /** The function the call's line is in, when `from` is not it: the index gave the call to the file, a variable, or another closure of that name. */
  writtenIn?: string;
  to: string;
  toFile: string | null;
  /** The call expression's callee as written (`owner.getPet`), when the index recorded it. */
  callee?: string;
}

/**
 * The evidence behind a suggested relationship. `kind` is `edge:<CBM edge>` (the edge mapping's
 * suggestion), or `edge:TEST_FILE_NAME` / `edge:TEST_CALL_VIA_REJECTED` for a tests link inferred
 * from a file name or from following a test's calls through a symbol no element stands for, or
 * `edge:CALL_VIA_HELPER` for a call a function makes through a private helper that is no element.
 */
export interface LinkEvidence {
  kind: string;
  /** How many CBM edges of the same pair (the link is one suggestion, however many call it). */
  edges: number;
  /** Up to {@link MAX_LINK_SITES} of them. */
  sites: LinkSite[];
  /** The best resolution confidence among them (0 to 1), and how the index resolved that one. */
  confidence?: number;
  strategy?: string;
  /** The files of the relationship's source element's code at those sites (the callee's, for an inverted predicate). */
  sourceFiles?: string[];
  /** An end was rolled up: its symbol has no element, and counts as the element of what contains it ({@link rolledUpEnds} says which). */
  rolledUp?: boolean;
  /**
   * The ends that were rolled up (up to {@link MAX_LINK_SITES}), each with what it was rolled up to and why: a symbol
   * with no element counts as the element of its class or module (`container`), or of an element sourced to its whole
   * file (`file`), never as another symbol that happens to share the file.
   */
  rolledUpEnds?: RolledUpEnd[];
  /** For a CALL_VIA_HELPER link: the helpers the call goes through (without the project prefix), the caller's first. */
  via?: string[];
  /** For a tests link inferred from a name: what it was inferred from. */
  inferredFrom?: string;
}

/** A symbol with no element of its own, counted as the element that contains it, for a suggested link. */
export interface RolledUpEnd {
  /** The symbol, without the project prefix. */
  symbol: string;
  /** The element it counts as. */
  element: string;
  /**
   * What contains the symbol: its class or module, or the function a nested one is declared in (`container`), or the file an element is sourced at as
   * a whole (`file`). A test's call into code no element stands for counts as a test of the element that owns the file
   * (`file-owner`, which may be one function or class of it): an inference the link is marked with.
   */
  as: "container" | "file" | "file-owner";
  /** The class's, module's or enclosing function's name, or the file's path. */
  in: string;
}

/** Call sites kept per suggested link. */
export const MAX_LINK_SITES = 3;

/** One location of an element where the code is gone. */
export interface GoneLocation {
  file: string;
  symbol?: string;
  evidence: CandidateDelete["evidence"];
}

export interface CandidateDelete {
  id: string;
  layer: string;
  type: string;
  file: string;
  symbol?: string;
  /**
   * `symbol-missing`: the file no longer has the symbol (with `since`, it had it at the base, or the range added the file and another declares it now).
   * `reference-never-matched`: with `since`, the file didn't have it at the base either, so the
   * range didn't remove it; the model's reference was wrong before the range.
   * The same evidence is said of a file the range added when no file the range changed newly declares
   * the symbol: its start can't show which, and `detail` says so.
   */
  /** `symbol-missing` only: the file had the symbol at the start of the range, so the range removed it (not a reference that was wrong before). */
  baseChecked?: boolean;
  evidence: "file-deleted" | "file-renamed" | "file-missing" | "symbol-missing" | "reference-never-matched" | "decision-superseded";
  detail: string;
  /** The element this run stages for the same symbol at the file's new path, after a rename; or, for a route the code no longer has, the element of the route that looks like its replacement (`replacedByRoute`). */
  replacedBy?: string;
  /**
   * The plan this run verifies updates this element: its symbol was probably renamed or moved, not
   * removed (#1712). Listed for the agent to read; `acceptDeletes` with `all` leaves it out, and only
   * its id names it.
   */
  plannedUpdate?: true;
  /**
   * Where the symbol probably went: the files of the range that declare it now and did not at the base (#2381), and, with
   * `cardId`, the cards for a symbol of this element's name and type in another file (#2260). Evidence for the agent, who
   * updates the element or deletes it; `acceptDeletes` with `all` leaves it out, and only its id names it.
   */
  movedTo?: Array<{ cardId?: string; file: string | null }>;
  /** The element's other locations that the range moved or deleted, or that are gone as this one is. */
  alsoGone?: GoneLocation[];
  /**
   * The element's locations not found gone, when `file` is only one of several: the range moved or deleted that one
   * (#2317). The agent removes or replaces the gone location, or deletes the element; only its id accepts the delete.
   */
  otherLocations?: Array<{ file: string; symbol?: string }>;
  /**
   * A route the code no longer has, with a route in the code that is it with segments added (scope
   * parameters: `/proposals` became `/projects/{}/proposals`): that route. Evidence for the agent, who
   * decides whether it is the same operation and moves the element's relationships before deleting it
   * (#1559); a path match is a suggestion, never a rule.
   */
  replacedByRoute?: string;
  /** The same when several routes look like it equally (their most direct ones): none is named as the replacement. */
  replacementCandidates?: string[];
  /**
   * A test sketch whose title is gone: the tests in its file (its new path, after a rename) that no element names and
   * that are probably it renamed (`near`: the title reads as this one renamed; `only-unpaired`: the one such test,
   * beside the one sketch of the file whose title is gone). Evidence for the agent, who updates the sketch's source
   * symbol or deletes it; `acceptDeletes` with `all` leaves it out, and only its id names it (#2057, #2107).
   */
  renamedTo?: Array<{ file: string; symbol: string; why: "near" | "only-unpaired" }>;
}

/** An element whose source location the plan could not judge from the saved run (#2670). */
export interface UnjudgedElement {
  id: string;
  layer: string;
  type: string;
  file: string;
  symbol?: string;
}

/**
 * A test case sketch the plan did not judge, though no test the reader found has its title: the file still quotes the title
 * as a string, so the reader probably missed the test (a callback shape it doesn't know) rather than the test being gone (#2592).
 * Listed for the agent to check in the file (#2600): not a candidate delete, never counted as missing or as drift.
 */
export interface SketchToCheck {
  id: string;
  layer: string;
  type: string;
  /** Every source location of the sketch whose file quotes the title: the sketch is listed once, with all of them (#2609). */
  locations: Array<{ file: string; symbol: string }>;
  why: "title-still-quoted";
  detail: string;
}

/** What to read for a sketch left unjudged, once for the sketch whatever its number of locations (#2609). */
export function sketchToCheckDetail(id: string, locations: ReadonlyArray<{ file: string; symbol: string }>): string {
  const advice = `Read the file${locations.length === 1 ? "" : "s"}: if the test is there, nothing to change; if it is gone, model_delete ${id}.`;
  return locations.length === 1
    ? `${locations[0].file} still quotes the title of ${locations[0].symbol} as a string, but no test the reader found has it (a callback shape it doesn't know?): not judged, so not a candidate delete. ${advice}`
    : `${locations.length} files still quote the title of this sketch as a string (${locations.map((l) => l.file).join(", ")}), but no test the reader found has it (a callback shape it doesn't know?): not judged, so not a candidate delete. ${advice}`;
}

/**
 * An existing element that names a card's symbol, with the same type, in a file where the symbol no longer is (a candidate
 * delete): the symbol probably moved, and the card is that element as built, not a second one (#2260). Evidence for the
 * agent, never a match: nothing is updated, deleted or hidden until the agent decides.
 */
export interface MovedFrom {
  id: string;
  type: string;
  /** The file the element names the symbol in, and where the code no longer has it. */
  file: string;
  symbol: string;
  evidence: CandidateDelete["evidence"];
}

export interface Retyped {
  id: string;
  currentType: string;
  decidedType: string;
  rule: string;
  file: string | null;
  symbol: string;
}

/**
 * `unhandled-route`: a route the graph shows nothing serving (no HANDLES edge; no file of its own in product code, or only HTTP_CALLS reach it): code calls it, registers it without a linked handler, or only names it. It carries no suggestion, and its `reach` says which edges reach it; last in the list.
 * `decision-record`: an architecture decision record, for a motivation element (decision-records.ts).
 * `group`: a reading aid in a `since` run, never a card to decide: the helpers and tests of one modelled element folded into one entry (helper-groups.ts); its `members` are their cards.
 * `suggested`: a rule, the node mapping or route recognition suggests a type (or that it is not an element); the card's `suggestion` says which and why. Nothing is staged until the agent decides.
 */
export type UndecidedKind = "needs-attributes" | "ambiguous" | "suggested" | "narrowed" | "no-rule" | "unhandled-route" | "decision-record" | "group";

/** What an earlier run's decision on a symbol was, for a card whose code changed since. */
export interface CheckAgain {
  /** The element staged for it, or "none" for a symbol recorded as not an element. */
  decided: string;
  /** Why it was decided so, when the decision says. */
  reason?: string;
  /** A rule kept in the project's file that says otherwise, and what it says: it does not replace the decision. */
  keptRule?: string;
}

export interface UndecidedCard {
  cardId: string;
  /** What the symbol's code hashed to when the card was made, for the decision on it to keep. Never shown. */
  code?: CodeHashes;
  /** Decided before, and its code changed since: what was decided. The decision stands until another replaces it. */
  checkAgain?: CheckAgain;
  kind: UndecidedKind;
  label: string;
  /** The value for model_add's sourceSymbol. */
  symbol: string;
  /** A `group` entry: the modelled element whose helpers and tests these are, a one-line summary, and the full cards of its symbols. */
  element?: string;
  summary?: string;
  members?: UndecidedCard[];
  /** A test case's calls that could not be followed to what they run, and why: no link is suggested for them, so read them. */
  notFollowed?: NotFollowed[];
  memberNote?: string;
  /** With `since`: the symbol's lines are new or changed in the range. Such cards come first. */
  changedInRange?: true;
  /** A name for model_add whose id keeps the symbol's word breaks (`PetTypeRepository findPetTypes`). */
  name?: string;
  file: string | null;
  lines: string | null;
  qualifiedName: string;
  signature?: string;
  docstring?: string;
  decorators?: string[];
  /** The types Tier 0 allows (`layer.type`, or `layer.*` for any type in the layer); empty when open. */
  candidates: string[];
  /**
   * Only beside a Tier-0 suggestion of "not an element": the node mapping's default type for the label, which the
   * suggestion outranks. A card Tier 0 has no outcome for carries that default as its `suggestion` instead (rule
   * `label-default:<Label>`, confidence `low`, #1581). `hintFrom` says where `hint` comes from.
   */
  hint?: string;
  hintFrom?: string;
  /** With `clusters`: the cross-file component candidate the symbol is in (evidence, not a decision). */
  cluster?: ClusterEvidence;
  /** Who can reach the symbol, read from its declaration: exported or local; for a member, public, private or protected. */
  visibility?: Visibility;
  /** Declared inside another function or method. */
  nested?: true;
  /** What a function is declared inside, innermost first: functions, methods, or a variable's declaration, which does not make it `nested` (#2233). */
  nestedIn?: string[];
  /** For a member: the element its class is, when it has one. */
  owner?: string;
  /** Elements of the card's type that name its symbol in a file the code no longer has it in: the symbol may have moved (#2260). */
  movedFrom?: MovedFrom[];
  /** Elements of the card's type the model already has with a location in this file under other symbols: this symbol may be one more location of one (#2089, #2156). */
  sameFile?: SameFileElement[];
  /** For a test suite card: elements (test case sketches) that already name the suite as the start of their symbol in this file. A suite is not a test case, so none is matched to it (#1589); this says the file's tests are modelled, for the agent to read (#2391). */
  suiteModelledBy?: Array<{ id: string; symbols: string[] }>;
  /** The symbol is used from several files: who uses it, the spec's alternatives to the type, and the question of how the spec models a shared one (#2362). Evidence and a question, never a decision. */
  sharedUse?: SharedUse;
  /** Other files use the symbol's name, and the graph can't tie them to this definition, so they are not shared use (#2430). */
  unconfirmedUse?: UnconfirmedUse;
  /** Test sketches whose title is gone, that this test (no element names its title) may be renamed from (#2057): candidate deletes whose `renamedTo` names it. */
  renamedFrom?: Array<{ id: string; file: string; symbol: string; why: "near" | "only-unpaired" }>;
  /**
   * For a route from the code graph: the edges that reach it, counted by type (HANDLES: a handler serves it;
   * HTTP_CALLS, CALLS: code calls it or registers it without a linked handler; none: only the string), with
   * where the first ones come from (#2062). Evidence for the agent to read, never a verdict.
   */
  reach?: RouteReach;
  /**
   * With a plan active before a since run: the plan's element that names this symbol (its source
   * reference), so the card is that planned element as built (codebase_extract marks it).
   */
  planned?: string;
  rule?: string;
  /**
   * What a deterministic step suggests this symbol is (Tier 0, the node mapping, a route): a type, "none" or a narrowing,
   * with the rule and its confidence. A suggestion, never a decision: nothing is staged for it until the agent decides.
   */
  suggestion?: Suggestion;
  reason: string;
  /**
   * Tier 1's answer for a narrowed or no-rule card, when the project opted in (TIER1_DESIGN.md
   * section 1.3): its band, layer, type and probabilities, or why it has none. A suggestion only.
   */
  tier1?: Tier1Hint;
  /**
   * For needs-attributes: the element Tier 0 decided, with the attributes it could derive. model_add
   * with `name` gives the element `id`.
   */
  proposed?: {
    layer: string;
    type: string;
    name: string;
    id: string;
    attributes: Record<string, unknown>;
    /** Values Tier 0 suggests for the attributes it left open: a starting point for the agent to check, never set on the element. */
    suggestedAttributes?: AttributeSuggestion[];
    /** The visibility table's reason (ExtractionCoverage.visibilityTable) for each attribute left open that extraction can't see: listed for the agent to read in the code, never counted as missing (#2415). */
    cantSee?: Array<{ field: string; reason: string }>;
  };
  /** Doc sections that mention the symbol or name its file: evidence for its description. */
  docs?: DocEvidence[];
  /** For a decision-record card: what the record says (cards/docs.ts). */
  decision?: {
    id: string;
    title: string;
    status: string;
    date?: string;
    deciders?: string;
    decision?: string;
    context?: string;
    consequences?: string;
    /** Records this one supersedes (`ADR-2 (Store orders in SQLite)`): they are retired. */
    supersedes?: string[];
    /** Code its sections name: qualified symbols and file paths. */
    mentions?: string[];
  };
}

/** One symbol (or decision record) a layer-scoped run left out. */
export interface LeftOutByLayers {
  symbol: string;
  file: string | null;
  label: string;
  /** The layer(s) the symbol belongs to, by what says so: the type it was decided or suggested as. */
  layers: string[];
  /** Why the scope left it out, in a sentence. */
  why: string;
}

export interface ElementPlan {
  adds: PlannedElement[];
  updates: PlannedUpdate[];
  /**
   * What extraction would refresh on an element the model already has (source references, facts,
   * description) for a symbol the agent has not decided: a suggestion with its evidence, never
   * staged. An agent decision over the symbol (a rule, `decide` with `as: "suggestion"`) makes it
   * an update (#1492).
   */
  suggestedUpdates: PlannedUpdate[];
  /** Decided symbols whose element is already as the code says. */
  unchanged: number;
  /** Symbols Tier 0 did not decide (or rejected) that already have an element. */
  modelled: number;
  /** Rejected by Tier 0 (not model elements), with no element. */
  rejected: number;
  /** Symbols left out because a recorded decision says they are not elements ({@link PlanOptions.notElements}). */
  skipped: number;
  /** Decided into a layer outside `layers`. */
  outsideLayers: number;
  /** Each symbol or record `layers` left out, with why: the count above, itemised for the agent to check (never a silent drop). */
  leftOutByLayers: LeftOutByLayers[];
  retyped: Retyped[];
  undecided: UndecidedCard[];
  candidateDeletes: CandidateDelete[];
  /**
   * Test case sketches the run did not judge because their file still quotes the title though no test the reader found has it
   * (#2600): to check in the file, never candidate deletes.
   */
  sketchesToCheck: SketchToCheck[];
  /** Elements not judged because the saved run the plan was made from doesn't hold their file ({@link PlanOptions.holdsFile}): to check, never candidate deletes. */
  unjudged: UnjudgedElement[];
  /**
   * A `since` run only: the model's elements sourced to files the range didn't change. The run
   * judges no code outside the range, so these are not candidate deletes (and not in step): drift
   * there is what codebase_verify reports, for the agent to check.
   */
  outsideRange: number;
  /** Symbol (full qualified name) -> the element it is: an add or a match. */
  elementOf: Map<string, string>;
  /** Descriptions this run writes from docstrings, by element id (adds and updates). */
  descriptions: Record<string, string>;
  /** Decision records: how many became cards, how many are modelled, and the retired ones. */
  decisions?: { cards: number; modelled: number; retired: RetiredDecision[] };
  /** Markdown files that read like decision records but have no `ADR` node: evidence for the agent to check (#1303 C2). */
  decisionCandidates?: Array<{ file: string; headings: string[] }>;
  /**
   * What each project rule (src/analyzers/project-rules.ts) decided in this plan, by rule name:
   * the symbols it said are not elements, and the elements it adds. Only symbols with no element.
   */
  byRule: Map<string, RuleDecided>;
  /**
   * Where every extracted symbol went, one bucket each, so the buckets sum to the symbols read:
   * `recorded` (a decision someone recorded), `modelled` (an element names it), `outsideLayers`,
   * `ruleNone` / `ruleStaged` (a project rule or a decide item: the agent's decisions), `suggested` (a
   * card with a suggestion from Tier 0, the node mapping or a route), `open` (a card), `untouched` (a test case the range didn't change, left alone, #1364).
   * Decision-record cards are counted in `open` as well.
   */
  tally: Record<TallyBucket, number>;
}

export type TallyBucket =
  | "recorded"
  | "modelled"
  | "outsideLayers"
  | "ruleNone"
  | "ruleStaged"
  | "suggested"
  | "open"
  | "untouched";

/** What one project rule decided in a plan. */
export interface RuleDecided {
  /** Symbols the rule said are not elements. */
  none: Array<{ symbol: string; file: string | null; label: string; code?: CodeHashes }>;
  /** Elements the rule adds (their ids). */
  staged: string[];
  /** Elements the model already has that the rule's decision updates (their ids). */
  updated: string[];
}

export interface PlanOptions {
  /** Only these layers (default every layer). */
  layers?: string[];
  /** The files the extraction covered, with what a `since` range deleted; null for the whole codebase. */
  changes?: CodeChanges | null;
  /** Whether a file exists, relative to the codebase root (used without `since`). */
  fileExists: (file: string) => boolean;
  /**
   * A file's text, or null when it can't be read. A symbol the analyzer doesn't list (a prop, a
   * local) still counts as present while its name appears in the file.
   */
  fileText?: (file: string) => string | null;
  /**
   * Planning from a saved run (#2670): whether the run holds what planning asks of a file: that it exists, its
   * symbols and text, or its text at the range's base. A location in a file it doesn't hold is not judged, and is
   * listed in {@link ExtractionPlan.unjudged}. Absent when every file can be asked.
   */
  holdsFile?: (file: string, what: "exists" | "symbols" | "base") => boolean;
  /**
   * The descriptions earlier runs wrote from docstrings, by element id. A description is only
   * replaced when it is empty or still the one extraction wrote, so someone's own text stays.
   */
  extractedDescriptions?: Record<string, string>;
  /**
   * Symbols someone decided are not elements, by {@link decisionKey}. An unmatched symbol with a
   * decision is neither staged nor carded; one that has an element is matched as usual.
   */
  notElements?: ReadonlySet<string>;
  /**
   * Symbols decided in an earlier run whose code changed since, by {@link decisionKey}, with what was decided (#2454).
   * Each is a card again, first in the list, whether or not an element stands for it; a decision of this call settles it.
   */
  checkAgain?: ReadonlyMap<string, CheckAgain>;
  /**
   * With a plan named or active before a `since` run: the code the plan's elements name, by {@link decisionKey}, with the
   * element's id (#2190). A symbol the plan names that the model's element of the decided type can be, is that element's
   * as built: it pairs with it (an update), not with a second element under the name the card gives.
   */
  plannedBy?: ReadonlyMap<string, string>;
  /** The spec's alternatives to a type (`layer.type`), for a card whose symbol is used from several files (#2362). Without it a shared card says so but names none. */
  alternativesOf?: (type: string) => TypeAlternative[] | undefined;
  /** A neighbour that is surely another element than the card: not offered beside it (`sameFile`, #2774). */
  apart?: (near: SameFileElement, card: { file: string; symbol: string }) => boolean;
}

/**
 * The key a "not an element" decision is recorded under: `file#symbol`, a route's parameters
 * normalised (`file#GET /owners/{}`). A route keeps its file, so a rejected client URL with no file
 * can't hide a route served in a file.
 */
export function decisionKey(file: string | null, symbol: string): string {
  return `${file ?? ""}#${routeKey(symbol) ?? symbol}`;
}

// ANY and ALL are what the index reports for a route registered for every method (app.all, HandleFunc).
const HTTP_METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|ANY|ALL";

/**
 * A route as `reject` names it, with no card: `file#METHOD /path` (what codebase_verify's in-code-only
 * routes offer, #2189). The same key the route is recorded under ({@link decisionKey}); `file:METHOD /path`
 * is read as it too.
 */
export function routeReference(file: string, method: string, routePath: string): string {
  return `${file}#${method.toUpperCase()} ${routePath}`;
}

/** The file and `METHOD /path` symbol a route reference names, or null when the text is not one ({@link routeReference}). */
export function parseRouteReference(reference: string): { file: string; symbol: string } | null {
  const m = new RegExp(`^(.+?)[#:]((?:${HTTP_METHODS}) \\/\\S*)$`, "i").exec(reference.trim());
  if (!m) return null;
  const at = m[2].indexOf(" ");
  return { file: m[1], symbol: `${m[2].slice(0, at).toUpperCase()}${m[2].slice(at)}` };
}

// ---------------------------------------------------------------------------
// Naming and attributes
// ---------------------------------------------------------------------------

/** A route symbol's path, with its parameters named where the code names them. */
function routePathOf(s: ExtractedSymbol, route: { path: string }): string {
  return s.routePath ?? route.path;
}

/** The source symbol an extracted element records: `METHOD /path`, `Parent.method`, or the name. */
export function sourceSymbolOf(s: ExtractedSymbol): string {
  // The same symbol a project rule's where.symbol is matched against (project-rules.ts subjectOf).
  return extractedSymbolOf(s);
}

/**
 * The element name for a symbol: `GET /owners/{ownerId}` (`{param}` where the code names no
 * parameter), `OwnerController.showOwner`, `Owner`.
 */
function baseNameOf(s: ExtractedSymbol): string {
  const route = parseRouteName(s.card.name);
  if (route) return `${route.method} ${routePathOf(s, route).replace(/\{\}/g, "{param}")}`;
  if (s.card.label === "EnvVar") {
    // `...#env/backend/OTEL_EXPORTER_OTLP_ENDPOINT`: the container that declares it names it.
    const container = /#env\/([^/]+)\//.exec(s.qualifiedName)?.[1];
    return container && container !== "-" ? `${container} ${s.card.name}` : s.card.name;
  }
  return sourceSymbolOf(s);
}

/**
 * The values each container declares, by key, keyed by the container: an EnvVar's qualified name
 * without its key (`...#env/backend/OTEL_EXPORTER_OTLP_PROTOCOL` is container `...#env/backend`).
 * Only variables a deployment file declares with a value on their line.
 */
function containerEnv(symbols: readonly ExtractedSymbol[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const s of symbols) {
    if (s.card.label !== "EnvVar" || !s.qualifiedName.includes("#env/")) continue;
    const value = declaredEnvValue(s.card.source, s.card.name);
    if (!value) continue;
    const container = s.qualifiedName.slice(0, s.qualifiedName.lastIndexOf("/"));
    let env = out.get(container);
    if (!env) out.set(container, (env = new Map()));
    env.set(s.card.name, value);
  }
  return out;
}

/** The variables declared beside an EnvVar symbol in its container ({@link containerEnv}). */
function siblingsOf(env: Map<string, Map<string, string>>, s: ExtractedSymbol): ReadonlyMap<string, string> | undefined {
  return s.card.label === "EnvVar" ? env.get(s.qualifiedName.slice(0, s.qualifiedName.lastIndexOf("/"))) : undefined;
}

/** The exporter an OTEL_EXPORTER_* key configures, as apm.exporterconfig's `type`. */
const OTEL_EXPORTER_TYPES: Record<string, string> = { OTLP: "otlp", JAEGER: "jaeger", ZIPKIN: "zipkin" };

/**
 * The value a deployment file gives a variable on its declaring line: `KEY=value` (compose list,
 * Dockerfile ENV) or `KEY: value` (compose map), unquoted. Null when the line holds no value
 * (a Kubernetes `- name: KEY` entry keeps its value on the next line).
 */
export function declaredEnvValue(source: string | null, key: string): string | null {
  const line = (source ?? "").split("\n").find((l) => l.includes(key));
  if (!line) return null;
  const m = new RegExp(`(?:^|[\\s"'-])${key}["']?\\s*[=:]\\s*(.+)$`).exec(line.trim());
  if (!m) return null;
  const value = m[1]
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^["']|["']$/g, "");
  return value || null;
}

/**
 * A name for model_add that gives the id extraction would ({@link extractedElementId}). model_add
 * drops a dot or a slash rather than breaking the word there, so `PetTypeRepository.findPetTypes`
 * becomes `PetTypeRepository findPetTypes`, a module's `src/utils/graphDegree` becomes
 * `src utils graphDegree`, and `GET /owners/{ownerId}` becomes `GET owners ownerId` (`GET /` is
 * `GET root`). Undefined when the name needs no change.
 */
export function modelAddName(name: string): string | undefined {
  const root = /^\s*([A-Z]+)\s+\/\s*$/.exec(name);
  const out = root
    ? `${root[1]} root`
    : /[/{}]/.test(name)
      ? name.replace(/[./{}]+/g, " ").replace(/\s+/g, " ").trim()
      : name.replace(/([\w$)])\.(?=[A-Za-z_$])/g, "$1 ");
  return out !== name ? out : undefined;
}

/**
 * An element id for a name, by the rules model_add and `dr add` use too
 * ({@link deriveElementId}): dots, slashes and braces become word breaks before kebab-casing, a
 * route on the root path is `<method> root` (`api.operation.get-root`), and a name longer than
 * {@link MAX_ID_SLUG} characters as kebab case (a test case's title path) is cut at a word break
 * and given a short hash of the whole. The element keeps the full name and source symbol.
 */
export function extractedElementId(layer: string, type: string, name: string): string {
  return deriveElementId(layer, type, name).id;
}

/** The longest kebab-case name an extracted id keeps whole. */
export { MAX_ID_SLUG };

/** Whole sentences of a description kept up to this many characters (#2330). */
const DESCRIPTION_SENTENCE_LIMIT = 280;
/** A first sentence longer than the limit is still kept whole up to this many characters. */
const DESCRIPTION_FIRST_SENTENCE_LIMIT = 600;

/**
 * First paragraph of a docstring, without comment markers. Ends at a sentence boundary: whole sentences
 * up to 280 characters, the first sentence whole up to 600 even when it is longer than 280. Only a first
 * sentence past that is cut, at a word, and marked with an ellipsis so the agent knows to write its own
 * (a description that stopped mid-sentence was copied into plans by takeBuilt, #2330).
 */
export function describeDocstring(doc: string | null): string | undefined {
  if (!doc) return undefined;
  const text = doc
    .replace(/^\s*\/\*\*?/, "")
    .replace(/\*\/\s*$/, "")
    .split("\n")
    .map((l) => l.replace(/^\s*(\*|\/\/\/?|#)\s?/, "").trim())
    .join("\n")
    .replace(/^["']{3}|["']{3}$/g, "")
    .trim()
    .split(/\n\s*\n/)[0]
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.startsWith("@")) return undefined;
  if (text.length <= DESCRIPTION_SENTENCE_LIMIT) return text;
  const ends = [...text.matchAll(/[.!?](?=\s|$)/g)]
    .map((m) => m.index! + 1)
    // An abbreviation's full stop ends no sentence.
    .filter((e) => !/\b(e\.g|i\.e|etc|vs|cf)\.$/i.test(text.slice(0, e)));
  const fit = ends.filter((e) => e <= DESCRIPTION_SENTENCE_LIMIT).pop();
  if (fit) return text.slice(0, fit);
  const first = ends.find((e) => e <= DESCRIPTION_FIRST_SENTENCE_LIMIT);
  if (first) return text.slice(0, first);
  if (text.length <= DESCRIPTION_FIRST_SENTENCE_LIMIT) return text;
  const cut = text.slice(0, DESCRIPTION_FIRST_SENTENCE_LIMIT - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

/** A value Tier 0 suggests for a required attribute it can't read from the code. A suggestion, never applied (#1492). */
export interface AttributeSuggestion {
  attribute: string;
  value: string;
  confidence: "medium" | "low";
  /** What it was read from, so the agent can weigh it. */
  evidence: string;
}

/** Programs that run other code: a launched one is a language runtime. */
const LANGUAGE_RUNTIMES = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "ruby", "java", "php", "dotnet"]);
const CONTAINER_RUNTIMES = new Set(["docker", "podman", "containerd", "nerdctl"]);
/**
 * A dependency manifest: where a system software element that is a library or a runtime, not a
 * launched program, is declared (`package.json` with `dependencies.react` as its symbol).
 * Extraction makes no element from a manifest, so verify and a reconcile's candidate deletes read
 * it from the model's side only: the manifest still lists the dependency, or it doesn't.
 */
export const DEPENDENCY_MANIFEST_FILE =
  /(^|\/)(package\.json|composer\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(\.kts)?|[^/]+\.csproj)$/i;
/** The sections of a manifest a dependency's symbol may start with (`devDependencies.vite`). */
const MANIFEST_SECTION = /^(?:[\w-]*dependencies|require(?:-dev)?|packages?|tool\.poetry(?:\.[\w-]+)*|project(?:\.[\w-]+)*)\./i;

/**
 * Whether a manifest lists the dependency a symbol names (`dependencies.react`, `react`): by key
 * in a JSON manifest's dependency sections, else by name in the file's text. Null when the file
 * can't be read or the symbol names nothing to look for.
 */
export function manifestLists(file: string, text: string | null | undefined, symbol: string | undefined): boolean | null {
  if (text === null || text === undefined || !symbol) return null;
  const name = symbol.replace(MANIFEST_SECTION, "");
  if (!name) return null;
  if (/\.json$/i.test(file)) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const sections = Object.entries(json).filter(([key, value]) => /dependencies$|^require(-dev)?$|^engines$/i.test(key) && value && typeof value === "object");
      return sections.some(([, deps]) => Object.prototype.hasOwnProperty.call(deps, name));
    } catch {
      return null;
    }
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w$-])${escaped}($|[^\\w$-])`, "i").test(text);
}


/**
 * What Tier 0 suggests for the required attributes it left open on a decided type, to show on the
 * card (`proposed.suggestedAttributes`). The agent reads the code and chooses: nothing here is set
 * on the element, so the add stays a needs-attributes card until the agent supplies the value.
 */
export function suggestAttributes(layer: string, type: string, s: ExtractedSymbol): AttributeSuggestion[] {
  if (`${layer}.${type}` !== "technology.systemsoftware") return [];
  const suggest = (value: string, confidence: "medium" | "low", evidence: string): AttributeSuggestion[] => [
    { attribute: "softwareType", value, confidence, evidence },
  ];
  // A dependency a manifest lists is a library the code uses (frameworks too: the spec has no finer value).
  if (s.card.file_path && DEPENDENCY_MANIFEST_FILE.test(s.card.file_path))
    return suggest("library", "medium", `listed in ${s.card.file_path}`);
  if (s.card.label !== "Process") return [];
  const program = s.card.name.replace(/\.(exe|cmd)$/i, "").split(/[\\/]/).pop()!.toLowerCase();
  if (LANGUAGE_RUNTIMES.has(program)) return suggest("language-runtime", "medium", `the code launches ${program}, a language runtime`);
  if (CONTAINER_RUNTIMES.has(program)) return suggest("container-runtime", "medium", `the code launches ${program}, a container runtime`);
  return suggest("developer-tool", "low", `the code launches ${program} as a command-line program; check it is not a service the system depends on (a database, a broker)`);
}

/**
 * Attributes the code gives for a decided type: `facts` are read from the code and compared on a
 * re-run; `defaults` fill a type's required attributes on an add only, so a value someone set by
 * hand is never overwritten.
 */
export function deriveAttributes(
  layer: string,
  type: string,
  s: ExtractedSymbol,
  /** For an environment variable: the values the same container declares, by key ({@link containerEnv}). */
  siblings?: ReadonlyMap<string, string>
): { facts: Record<string, unknown>; defaults: Record<string, unknown>; defaulted?: string[] } {
  const key = `${layer}.${type}`;
  const route = parseRouteName(s.card.name);
  switch (key) {
    case "api.operation": {
      if (!route) return { facts: {}, defaults: {} };
      const p = routePathOf(s, route);
      const segment = p.split("/").find((x) => x && !x.startsWith("{") && !x.startsWith(":")) ?? "default";
      const words = p.replace(/[/{}:]+/g, " ").trim();
      // What the route's definition states is read (and compared on a re-run). What it doesn't state
      // gets a placeholder so the element is valid, and is recorded as one: verify never compares
      // a value made up from the path with what the plan says (#1349).
      const read = s.definition ?? {};
      // CBM's `ANY` is the analyzer's name for a route it saw with no method: not a value the schema's http_method takes,
      // so the element carries none from the code and the agent gives one (or none) with attributes (#2030).
      const methodOpen = route.method === "ANY";
      const placeholders = {
        operationId: toKebabCase(`${methodOpen ? "" : route.method} ${words || "root"}`),
        summary: methodOpen ? p : `${route.method} ${p}`,
        tags: segment,
      };
      const missing = (Object.keys(placeholders) as Array<keyof typeof placeholders>).filter((k) => !read[k]);
      return {
        facts: { ...(methodOpen ? {} : { http_method: route.method }), http_path: p, ...read },
        defaults: Object.fromEntries(missing.map((k) => [k, placeholders[k]])),
        ...(missing.length ? { defaulted: missing } : {}),
      };
    }
    case "testing.testcasesketch":
      // It exists as a test in the code.
      return { facts: {}, defaults: { status: "automated" } };
    case "apm.exporterconfig": {
      // An OTEL_EXPORTER_<KIND>[_<SIGNAL>]_ENDPOINT variable a deployment file declares.
      if (s.card.label !== "EnvVar") return { facts: {}, defaults: {} };
      const kind = OTEL_EXPORTER_TYPES[/^OTEL_EXPORTER_([A-Z]+)_/.exec(s.card.name)?.[1] ?? ""];
      const endpoint = declaredEnvValue(s.card.source, s.card.name);
      // The same container's protocol and compression keys configure this exporter: the
      // signal's own (`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`), else the exporter's.
      const prefix = s.card.name.replace(/ENDPOINT$/, "");
      const general = /^OTEL_EXPORTER_[A-Z]+_/.exec(prefix)?.[0] ?? prefix;
      const sibling = (suffix: string) => siblings?.get(`${prefix}${suffix}`) ?? siblings?.get(`${general}${suffix}`);
      const protocol = sibling("PROTOCOL");
      const compression = kind === "otlp" ? sibling("COMPRESSION") : undefined;
      return {
        facts: {
          ...(kind ? { type: kind } : {}),
          ...(endpoint ? { endpoint } : {}),
          ...(protocol ? { protocol } : {}),
          ...(compression === "gzip" || compression === "none" ? { compression } : {}),
        },
        defaults: {},
      };
    }
    case "application.applicationinterface":
      // Tier 0 types only Spring controllers as interfaces, and both kinds serve HTTP. REST is a
      // style, not a protocol (Context Studio 43f52ae5). A @RestController is an API; a plain
      // @Controller may render pages, so its interfaceType is left to whoever decides it.
      return {
        facts: {},
        defaults: s.facts.decorator_names.includes("RestController")
          ? { interfaceType: "api", protocol: "HTTP" }
          : { protocol: "HTTP" },
      };
    case "application.applicationcomponent":
      return { facts: {}, defaults: { type: "internal" } };
    case "application.applicationservice":
      return { facts: {}, defaults: { serviceType: "synchronous" } };
    case "data-model.objectschema":
      return { facts: {}, defaults: { type: "object" } };
    case "data-store.accesspattern": {
      // A repository interface names its entity: `extends JpaRepository<Owner, Integer>`.
      const entity = /Repository\s*<\s*([\w.]+)/.exec(s.card.source ?? s.card.signature ?? "")?.[1];
      return { facts: {}, defaults: { patternType: "CUSTOM", ...(entity ? { targetCollection: entity.split(".").pop() } : {}) } };
    }
    // Infrastructure: what the label says for sure. A technology service's serviceType, system
    // software's softwareType and a chart's artifactType are not in the graph, so those adds go to
    // the agent as needs-attributes cards; suggestAttributes puts a suggested value on the card.
    case "data-store.collection":
      return { facts: {}, defaults: s.card.label === "Table" ? { collectionType: "TABLE" } : {} };
    case "technology.artifact":
      // An image is a container image; a Kubernetes Secret is configuration deployed with its workloads.
      return {
        facts: {},
        defaults:
          s.card.label === "Image"
            ? { artifactType: "container-image" }
            : s.card.label === "Resource" && s.card.name.startsWith("Secret/")
              ? { artifactType: "configuration" }
              : {},
      };
    case "technology.node":
      // A compose service or a Kubernetes workload runs containers.
      return { facts: {}, defaults: s.card.label === "Resource" ? { nodeType: "container" } : {} };
    default:
      return { facts: {}, defaults: {} };
  }
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** An element's source locations, as the one matcher reads them (core/code-matcher.ts). */
function codeLocations(e: GraphElement): Array<{ file: string; symbol?: string }> {
  return elementLocations(e).map(({ file, symbol }) => ({ file, ...(symbol ? { symbol } : {}) }));
}

export interface ExistingIndex {
  /**
   * The model's live elements by the code they name (core/code-matcher.ts): every location of each,
   * renamed files at their new path, operations by method and path only when they name no code (so
   * code elsewhere, another service's GET /health, can't claim one that does).
   */
  matcher: CodeMatcher<GraphElement>;
  byId: Map<string, GraphElement>;
  live: GraphElement[];
}

/** The elements of a lookup's hits. */
export const elementsOf = (hits: CodeMatch<GraphElement>[]): GraphElement[] => hits.map((h) => h.element);

export function indexExisting(graph: ChangesetGraph, options: { renames?: RenameMap } = {}): ExistingIndex {
  const byId = new Map<string, GraphElement>();
  const live: GraphElement[] = [];
  for (const e of graph.elements.values()) {
    byId.set(e.id, e);
    if (e.status !== "deleted") live.push(e);
  }
  return { matcher: new CodeMatcher(live, { renames: options.renames, attributeRoutes: "unsourced" }), byId, live };
}

export function findBySymbol(index: ExistingIndex, file: string | null, spellings: string[]): GraphElement | undefined {
  return allBySymbol(index, file, spellings)[0];
}

/** Every element naming a symbol in a file, by the first of its spellings any names. */
export function allBySymbol(index: ExistingIndex, file: string | null, spellings: string[]): GraphElement[] {
  if (!file) return [];
  for (const s of spellings) {
    const hit = index.matcher.bySymbol(file, s);
    if (hit.length) return elementsOf(hit);
  }
  return [];
}

/**
 * What a project rule's `ownerType` asks of a member (project-rules.ts): the `layer.type` of the
 * element the model (as `existing` has it) holds for its class, `none` when the class has none;
 * undefined for a symbol that is not a member. codebase_extract and codebase_verify ask the same.
 */
export function ownerTypeResolver(existing: ChangesetGraph, project: string): (s: ExtractedSymbol) => string | undefined {
  const index = indexExisting(existing);
  return (s) => {
    if (s.card.label !== "Method") return undefined;
    const cut = s.qualifiedName.lastIndexOf(".");
    if (cut <= 0) return "none";
    const parent = s.qualifiedName.slice(0, cut);
    const owner = findBySymbol(index, s.card.file_path, symbolSpellings(parent, parent.slice(parent.lastIndexOf(".") + 1), project));
    return owner ? `${owner.layer}.${owner.type}` : "none";
  };
}

function hasSymbol(spellings: Set<string> | undefined, symbol: string): boolean {
  return !!spellings && spellings.has(symbol);
}

/**
 * Whether a test file still quotes a sketch's title (the last part of `suite > case`) as a string, though no
 * test the reader found has it. A repeated title's `#2` is read against its first (`#1`): when the file's
 * tests have that title, the numbered one is a test that is gone, not one the reader missed.
 */
function titleStillQuoted(text: string | null | undefined, symbol: string, titles: Set<string> | undefined): boolean {
  if (!text) return false;
  const base = symbol.replace(/ #\d+$/, "");
  if (hasSymbol(titles, base)) return false;
  const title = (base.split(/\s*>\s*/).filter(Boolean).pop() ?? base).trim();
  return !!title && ['"', "'", "`"].some((q) => text.includes(`${q}${title}${q}`));
}

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const LABEL_ORDER = ["Route", "Class", "Interface", "Type", "Enum", "Trait", "Struct", "Function", "Method"];
// Decision records first: there are few, and they are the only cards for the motivation layer.
const KIND_ORDER: UndecidedKind[] = ["decision-record", "needs-attributes", "ambiguous", "suggested", "narrowed", "no-rule", "unhandled-route"];

function inLayers(layer: string, layers: Set<string> | null): boolean {
  return !layers || layers.has(layer);
}

/**
 * Where a card's Tier-1 band puts it (TIER1_DESIGN.md section 1.3): the accept band first, so the
 * agent reads the easy confirmations together, the not-element band last, and every other card
 * (escalated, or without a hint) between them. Without Tier 1 every card ranks the same.
 */
function bandRank(card: UndecidedCard): number {
  return card.tier1?.band === "accept" ? 0 : card.tier1?.band === "not-element" ? 2 : 1;
}

/** Cards changed in the range first, then by Tier-1 band, kind, label, file and name. */
function sortCards(cards: UndecidedCard[]): UndecidedCard[] {
  const rank = (l: string) => {
    const i = LABEL_ORDER.indexOf(l);
    return i < 0 ? LABEL_ORDER.length : i;
  };
  return cards.sort(
    (a, b) =>
      (a.checkAgain ? 0 : 1) - (b.checkAgain ? 0 : 1) ||
      (a.changedInRange ? 0 : 1) - (b.changedInRange ? 0 : 1) ||
      bandRank(a) - bandRank(b) ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      rank(a.label) - rank(b.label) ||
      (a.file ?? "").localeCompare(b.file ?? "") ||
      a.qualifiedName.localeCompare(b.qualifiedName)
  );
}

/** Card labels the analyzer's changed symbols never cover: a route, and the cards DR makes itself. */
const LINE_RULE_LABELS: ReadonlySet<string> = new Set(["Route", TEST_CASE_LABEL, TEST_SUITE_LABEL]);

/**
 * Whether a `since` range changed a symbol: by the analyzer's changed symbols when it gave them,
 * else by the changed lines. The analyzer seeds only its own nodes: never a route, nor a card DR
 * makes itself (a TestCase or TestSuite from cards/test-cases.ts, whose qualified name is no CBM
 * node's), so those keep the line rule.
 */
export function symbolChangedInRange(
  s: ExtractedSymbol,
  hunks?: Map<string, LineRanges>,
  seeds?: Pick<CodeChanges, "seeds" | "lineRuleFiles">
): boolean {
  const { card } = s;
  const ranges = hunks && card.file_path ? hunks.get(card.file_path) : undefined;
  const bySeed = !!seeds?.seeds && !LINE_RULE_LABELS.has(card.label) && !(card.file_path && seeds.lineRuleFiles?.has(card.file_path));
  return bySeed ? seeds!.seeds!.has(s.qualifiedName) : changedInRange(ranges, card.start_line, card.end_line);
}

/**
 * What a `since` range changed of a planned element's code, for {@link UpdateCoverageInput.changed}: `code` when a symbol it names
 * holds a changed line, `file` when only a file it names is known to have changed or gone, `unread` when the range changed it and
 * this pass read none of its files.
 */
export function codeChangedIn(
  changes: Pick<CodeChanges, "hunks" | "seeds" | "lineRuleFiles"> & { changed: ReadonlySet<string>; deleted: ReadonlyMap<string, unknown>; hunksError?: string },
  symbols: readonly ExtractedSymbol[],
  files: { read: (file: string) => boolean; inRange: (file: string) => boolean }
) {
  const inFile = new Map<string, ExtractedSymbol[]>();
  for (const s of symbols) {
    const file = normFile(s.card.file_path);
    if (file) (inFile.get(file) ?? inFile.set(file, []).get(file)!).push(s);
  }
  return (p: PlannedElementRef): "code" | "file" | "unread" | undefined => {
    if (!p.locations.some((l) => files.read(l.file))) return p.locations.some((l) => files.inRange(l.file)) ? "unread" : undefined;
    let changedFile = false;
    for (const l of p.locations) {
      const named = (inFile.get(l.file) ?? []).filter((s) => l.symbol && isNamed(sourceSymbolOf(s), l.symbol));
      if (named.some((s) => symbolChangedInRange(s, changes.hunks, changes))) return "code";
      // A location with no symbol, one this run did not read, or lines git could not list: the file is what there is to go by.
      if (((!named.length || changes.hunksError) && changes.changed.has(l.file)) || changes.deleted.has(l.file)) changedFile = true;
    }
    return changedFile ? "file" : undefined;
  };
}

/**
 * The changed symbols a `since` run's links are read against: the analyzer's, and the changed ones it never names (routes,
 * test cases and suites), by their lines. Without these a new test case's call into code the range left alone read as
 * untouched at both ends, so no `tests` link was suggested for it (#2137). Undefined when the analyzer gave no changed
 * symbols: every link counts then.
 */
export function changedSymbolNames(
  symbols: readonly ExtractedSymbol[],
  changes: Pick<CodeChanges, "hunks" | "seeds">
): Set<string> | undefined {
  if (!changes.seeds) return undefined;
  const out = new Set(changes.seeds);
  for (const s of symbols) if (LINE_RULE_LABELS.has(s.card.label) && symbolChangedInRange(s, changes.hunks)) out.add(s.qualifiedName);
  return out;
}

/** Shortest name or symbol (letters and digits only) that can stand for a test's title: shorter ones match anything. */
const NEAR_TITLE_MIN = 8;

/**
 * The planned test sketches a test is likely to be the build of (#1255): live `testing.testcasesketch`
 * elements no symbol is matched to, whose name, or a symbol they name in the test's file, is a prefix
 * or a suffix of the test's `describe > test` title or of the test part alone (or the other way
 * round: a long planned name that starts or ends as the title does). Planned before the tests
 * existed, they carry short names ("model-view-control") and no exact title; staging the test
 * under its full title would duplicate them.
 */
export function nearTestSketches(live: GraphElement[], claimed: ReadonlyMap<string, unknown>, file: string, title: string): GraphElement[] {
  const full = normalizeName(title);
  const own = normalizeName(title.split(TITLE_SEPARATOR).pop() ?? title);
  const near = (key: string) =>
    key.length >= NEAR_TITLE_MIN && [full, own].some((t) => t.length >= NEAR_TITLE_MIN && (t.startsWith(key) || t.endsWith(key) || key.startsWith(t) || key.endsWith(t)));
  return live.filter((e) => {
    if (e.layer !== "testing" || e.type !== "testcasesketch" || claimed.has(e.id)) return false;
    const sameFile = codeLocations(e).filter((l) => l.file === file && l.symbol);
    // A sketch that names another file's test is that test's.
    if (codeLocations(e).some((l) => l.symbol && l.file !== file)) return false;
    return [e.name, ...sameFile.map((l) => l.symbol!)].some((k) => near(normalizeName(k)));
  });
}

function cardOf(
  s: ExtractedSymbol,
  kind: UndecidedKind,
  reason: string,
  extra: Partial<UndecidedCard> = {},
  hunks?: Map<string, LineRanges>,
  seeds?: Pick<CodeChanges, "seeds" | "lineRuleFiles">
): UndecidedCard {
  const { card } = s;
  const doc = describeDocstring(card.docstring);
  const name = modelAddName(baseNameOf(s));
  const changed = symbolChangedInRange(s, hunks, seeds);
  return {
    cardId: card.id,
    ...(s.code ? { code: s.code } : {}),
    kind,
    label: card.label,
    symbol: sourceSymbolOf(s),
    ...(changed ? { changedInRange: true as const } : {}),
    ...(name ? { name } : {}),
    file: card.file_path,
    lines: card.start_line !== null ? `${card.start_line}-${card.end_line ?? card.start_line}` : null,
    qualifiedName: card.qualified_name,
    ...(card.signature ? { signature: card.signature.slice(0, 200) } : {}),
    ...(doc ? { docstring: doc } : {}),
    ...(s.facts.decorator_names.length ? { decorators: s.facts.decorator_names } : {}),
    ...(s.cluster ? { cluster: s.cluster } : {}),
    ...(s.triage?.visibility ? { visibility: s.triage.visibility } : {}),
    ...(s.triage?.nested ? { nested: true as const } : {}),
    ...(s.triage?.nestedIn ? { nestedIn: s.triage.nestedIn } : {}),
    ...(s.reach ? { reach: s.reach } : {}),
    ...(card.notFollowed ? { notFollowed: card.notFollowed } : {}),
    candidates: [],
    reason,
    ...(s.docs?.length ? { docs: s.docs } : {}),
    ...extra,
  };
}

/**
 * Why a route is unhandled (cards/extract.ts `handled`), in the words of its own card: no HANDLES edge
 * reaches it, and either it has no file of its own in product code, or the one it has is not enough
 * (CBM's ANY method, as for a URL it saw only as text, or only HTTP_CALLS reaching it).
 */
function unhandledRouteCause(s: ExtractedSymbol): string {
  if (s.declaredAs === "external") return "The graph marks this route external: another host's URL this code calls, not a route it serves";
  if (s.declaredAs === "openapi") return "The graph has this route only from an OpenAPI file that declares it (source openapi): nothing in the code is shown serving it";
  const file = s.card.file_path;
  if (!file || TEST_PATH.test(file)) return "No HANDLES edge reaches this route and it has no file of its own in product code";
  const why = /^__route__ANY__/.test(s.card.qualified_name)
    ? "the analyzer gives it the method ANY, as for a URL it saw only as text"
    : "only HTTP_CALLS reach it";
  return `No HANDLES edge reaches this route; it has a file of its own (${file}), but ${why}`;
}

/** The files a range renamed, old path to new (git's `-M` reading), for the matcher to follow. */
export function renamesOf(changes: Pick<CodeChanges, "deleted"> | null | undefined): RenameMap | undefined {
  if (!changes?.deleted?.size) return undefined;
  const out = new Map<string, string>();
  for (const [from, to] of changes.deleted) if (to) out.set(from, to);
  return out.size ? out : undefined;
}

/** Plan the element changes. Relationships are planned after the adds are validated ({@link planRelationships}). */
export function planElements(extraction: ExtractionGraph, existing: ChangesetGraph, options: PlanOptions): ElementPlan {
  const { project } = extraction;
  const layers = options.layers?.length ? new Set(options.layers) : null;
  // The one matcher (#2351): an element naming a file the range renamed pairs with the symbol at its new path (#2107).
  const renames = renamesOf(options.changes);
  const index = indexExisting(existing, { renames });
  const beside = (file: string | null, symbol: string, types: readonly string[]): SameFileElement[] =>
    sameFileElements(index.live, file, symbol, types, renames).filter((near) => !(file && options.apart?.(near, { file, symbol })));
  // A route's keys: as the graph reads it, and under each router prefix its file declares (#2159).
  const readPrefixes = routerPrefixReader((file) => options.fileText?.(file) ?? null);
  const prefixesOf = (file: string | null): string[] => (file && options.fileText ? readPrefixes(file) : []);
  const routeKeysOf = (s: ExtractedSymbol): string[] => routeKeysWithPrefixes(routeKey(s.card.name), prefixesOf(s.card.file_path));
  // Taken: every existing id, and the id each existing element's name derives today. An element
  // made under an earlier id rule sits at another id than its name gives now (`tier1status` for
  // "Tier1Status"); without the second set a new symbol of that name would take the id the old
  // element's name maps to, and the model would hold both under one name.
  const taken = new Set([...index.byId.keys(), ...index.live.map((e) => extractedElementId(e.layer, e.type, e.name))]);
  const plan: ElementPlan = {
    adds: [],
    updates: [],
    suggestedUpdates: [],
    unchanged: 0,
    modelled: 0,
    rejected: 0,
    skipped: 0,
    outsideLayers: 0,
    leftOutByLayers: [],
    retyped: [],
    undecided: [],
    candidateDeletes: [],
    sketchesToCheck: [],
    unjudged: [],
    outsideRange: 0,
    elementOf: new Map(),
    descriptions: {},
    byRule: new Map(),
    tally: { recorded: 0, modelled: 0, outsideLayers: 0, ruleNone: 0, ruleStaged: 0, suggested: 0, open: 0, untouched: 0 },
  };
  const tally = (b: TallyBucket) => plan.tally[b]++;
  // A symbol the run's layers leave out: counted, itemised with why (listed under outsideLayers), never silent.
  const leaveOut = (s: ExtractedSymbol, layerNames: string[], why: string) => {
    plan.outsideLayers++;
    tally("outsideLayers");
    plan.leftOutByLayers.push({ symbol: sourceSymbolOf(s), file: s.card.file_path, label: s.card.label, layers: layerNames, why });
  };
  // With a range whose changed lines are known, a test case the range didn't change is left alone:
  // its file changed, but it didn't (#1364). Without the lines every test case of a changed file is the range's.
  const rangeLines = options.changes?.hunks && !options.changes.hunksError ? options.changes : null;
  const untouchedTest = (s: ExtractedSymbol) => !!rangeLines && s.card.label === TEST_CASE_LABEL && !symbolChangedInRange(s, rangeLines.hunks, rangeLines);
  const ruleDecided = (rule: string): RuleDecided => {
    const name = projectRuleName(rule);
    return plan.byRule.get(name) ?? plan.byRule.set(name, { none: [], staged: [], updated: [] }).get(name)!;
  };
  const matched = new Set<string>();
  const hunks = options.changes?.hunks;
  const cardFor = (s: ExtractedSymbol, kind: UndecidedKind, reason: string, extra: Partial<UndecidedCard> = {}) => {
    // A member's owner: the element its class is, when the class (which sorts before it) has one.
    const cut = s.card.label === "Method" ? s.qualifiedName.lastIndexOf(".") : -1;
    const owner = cut > 0 ? plan.elementOf.get(s.qualifiedName.slice(0, cut)) : undefined;
    return cardOf(s, kind, reason, { ...(owner ? { owner } : {}), ...extra }, hunks, options.changes ?? undefined);
  };
  const unchanged = unchangedFrom(options);
  const notElements = options.notElements ?? new Set<string>();
  // The candidate deletes before the adds are known, for a rule's add to check against (matching is settled before the cards are made).
  let early: CandidateDelete[] | undefined;
  const goneEarly = () =>
    (early ??= candidateDeletes(extraction, index, new Set([...matchOf.values()].map((e) => e.id)), [], options, layers, { count: 0, toCheck: [], unjudged: [] }).filter((d) => goneLocations(d).some((g) => g.symbol)));
  const env = containerEnv(extraction.symbols);
  /** Adds of infrastructure symbols, by their merge key (`layer.type|label|name`), so the same name merges into one. */
  const mergedAdds = new Map<string, PlannedElement>();

  // Stable order, so names that collide are qualified the same way each run.
  const symbols = [...extraction.symbols].sort(
    (a, b) => (a.card.file_path ?? "").localeCompare(b.card.file_path ?? "") || a.qualifiedName.localeCompare(b.qualifiedName)
  );

  // Match symbols to elements in two passes, each element to one symbol: first by the symbol's
  // own spellings (`Parent.method`, the qualified name, a route), then by the looser ones (a route
  // by method and path, the bare name, the id). A symbol whose only match another symbol already
  // took is ambiguous: it goes to the agent rather than updating that element too. Infrastructure
  // symbols of one name (a table in each SQL dialect's schema) share their element: an element
  // claimed by one is free to the others with the same merge key.
  const claimed = new Map<string, string | null>();
  const matchOf = new Map<ExtractedSymbol, GraphElement>();
  const ambiguousWith = new Map<ExtractedSymbol, string>();
  let currentKey: string | null = null;
  // `shared`: the element names this very place, so another symbol it names doesn't make it taken (#2156).
  const pick = (candidates: GraphElement[] | undefined, prefer?: (e: GraphElement) => boolean, shared = false): GraphElement | "claimed" | undefined => {
    if (!candidates?.length) return undefined;
    const free = shared ? candidates : candidates.filter((e) => !claimed.has(e.id) || (currentKey !== null && claimed.get(e.id) === currentKey));
    if (!free.length) return "claimed";
    return (prefer && free.find(prefer)) ?? free[0];
  };
  const tryLookups = (s: ExtractedSymbol, lookups: Array<() => GraphElement | "claimed" | undefined>): void => {
    currentKey = mergeKey(s);
    for (const lookup of lookups) {
      const hit = lookup();
      if (hit === "claimed") {
        const owner = lookupOwner(s);
        if (owner) ambiguousWith.set(s, owner);
        continue;
      }
      if (hit) {
        claimed.set(hit.id, currentKey);
        matchOf.set(s, hit);
        ambiguousWith.delete(s);
        return;
      }
    }
  };
  // The element a looser lookup would have hit, for the ambiguity note.
  const lookupOwner = (s: ExtractedSymbol): string | undefined => {
    const file = s.card.file_path;
    const route = parseRouteName(s.card.name);
    const keys = route
      ? routeKeysOf(s).flatMap((key) => [file ? index.matcher.byRoute(file, key) : index.matcher.byRouteAnyFile(key), index.matcher.byAttributes(key)])
      : [file ? index.matcher.bySymbol(file, s.card.name) : []];
    return keys.find((k) => k.length)?.[0]?.element.id;
  };
  const strongSpellings = (s: ExtractedSymbol) => {
    const symbol = sourceSymbolOf(s);
    return [symbol, ...symbolSpellings(s.qualifiedName, s.card.name, project)].filter(
      (sp, i, all) => all.indexOf(sp) === i && (sp === symbol || sp !== s.card.name)
    );
  };
  const sameNameIn = new Map<string, number>();
  for (const s of symbols) if (s.card.file_path) sameNameIn.set(`${s.card.file_path}#${sourceSymbolOf(s)}`, (sameNameIn.get(`${s.card.file_path}#${sourceSymbolOf(s)}`) ?? 0) + 1);
  // A describe block is not a test case: an element naming its title is not that block's (#1589), so
  // a sketch named for a suite stays unmatched, and the candidate deletes say no test has the title.
  for (const s of symbols) {
    const file = s.card.file_path;
    if (!file || s.card.label === TEST_SUITE_LABEL) continue;
    // An element claims every symbol its locations name, not one (#2156): the symbol itself, at a location of the
    // element, is that element's whatever else it names. The looser spellings still go one element to one symbol.
    // Two symbols of one name in one file (inner functions, local handlers) are not told apart by the element's location: they keep the one-to-one claim.
    const own = sourceSymbolOf(s);
    const sole = (sameNameIn.get(`${file}#${own}`) ?? 0) <= 1;
    tryLookups(
      s,
      strongSpellings(s).map((sp) => () => pick(elementsOf(index.matcher.bySymbol(file, sp)), undefined, sole && sp === own))
    );
  }
  // A card the agent said is an element the model has (decide with element): that element's, unless another already names it.
  for (const s of symbols) {
    const named = s.tier0?.kind === "decide" && isCardDecision(s.tier0) ? s.tier0.element : undefined;
    const element = named && index.byId.get(named.id);
    if (!element || element.status === "deleted" || matchOf.has(s)) continue;
    matchOf.set(s, element);
    ambiguousWith.delete(s);
    if (!claimed.has(element.id)) claimed.set(element.id, null);
  }
  // The agent named the element and the model has none under that id: the card is staged as that one, not taken for an element it is like.
  const namedElement = (s: ExtractedSymbol) => s.tier0?.kind === "decide" && isCardDecision(s.tier0) && s.tier0.element !== undefined;
  // The element each merge key's symbols matched by their own location, for the same name declared
  // in a file the element doesn't name yet.
  const matchedByKey = new Map<string, GraphElement>();
  for (const [s, e] of matchOf) {
    const key = mergeKey(s);
    if (key && !matchedByKey.has(key)) matchedByKey.set(key, e);
  }
  for (const s of symbols) {
    if (matchOf.has(s) || s.card.label === TEST_SUITE_LABEL) continue;
    const { card } = s;
    if (namedElement(s)) continue;
    // A suggested type also finds an element of that type and id (matching reads the model, it stages nothing).
    const tier0 = s.tier0?.kind === "decide" ? s.tier0 : null;
    const file = card.file_path;
    const route = parseRouteName(card.name);
    const lookups: Array<() => GraphElement | "claimed" | undefined> = [];
    const key = mergeKey(s);
    if (key && matchedByKey.has(key)) lookups.push(() => pick([matchedByKey.get(key)!]));
    if (route) {
      const keys = routeKeysOf(s);
      const exact = (e: GraphElement) => e.attributes.http_path === route.path;
      for (const key of keys) lookups.push(() => pick(elementsOf(file ? index.matcher.byRoute(file, key) : index.matcher.byRouteAnyFile(key))));
      for (const key of keys) lookups.push(() => pick(elementsOf(index.matcher.byAttributes(key)), exact));
    } else if (file && sourceSymbolOf(s) !== card.name) {
      lookups.push(() => pick(elementsOf(index.matcher.bySymbol(file, card.name))));
    }
    // A symbol the plan names, decided as the type of the model's element the plan updates, is that element as built (#2190).
    const plannedId = file ? options.plannedBy?.get(decisionKey(file, sourceSymbolOf(s))) : undefined;
    if (plannedId && tier0?.kind === "decide") {
      const decidedTier = tier0;
      lookups.push(() => {
        const e = index.byId.get(plannedId);
        return e && e.status !== "deleted" && e.layer === decidedTier.layer && e.type === decidedTier.type ? pick([e], undefined, true) : undefined;
      });
    }
    if (tier0?.kind === "decide") {
      // An element of this type and id that names no code yet (modelled by hand, or planned). An
      // infrastructure element may name other files already: the same table in another schema.
      const decided = tier0;
      lookups.push(() => {
        const id = extractedElementId(decided.layer, decided.type, decided.name?.trim() || baseNameOf(s));
        // An element made before the id rules changed keeps the id of its day (`tier1status` for
        // "Tier1Status"): find it by its name under an id that differs only by hyphens.
        const byId = index.byId.get(id) ?? elementUnderEarlierId(id, baseNameOf(s), index.live);
        if (!byId || byId.status === "deleted" || byId.layer !== decided.layer || byId.type !== decided.type || (codeLocations(byId).length && !key)) {
          return undefined;
        }
        return pick([byId]);
      });
    }
    tryLookups(s, lookups);
  }

  // A route whose handler is an element the model already names is that element's route: the model names an
  // operation by its handler function (`list_proposals`), and the route is what that handler serves. Matched, not
  // staged as a second operation (#1561). The element must be an api.operation whose method and path (when it has
  // them) are the route's, and the route has nothing closer; the handler keeps its own match and its own card.
  const bySymbolName = new Map(symbols.map((x) => [x.qualifiedName, x]));
  for (const s of symbols) {
    const route = parseRouteName(s.card.name);
    if (!route || matchOf.has(s) || !s.handlerQualifiedName || namedElement(s)) continue;
    const owner = matchOf.get(bySymbolName.get(s.handlerQualifiedName)!);
    if (!owner || owner.layer !== "api" || owner.type !== "operation") continue;
    const method = owner.attributes?.http_method;
    const p = owner.attributes?.http_path;
    if (typeof method === "string" && method.toUpperCase() !== route.method.toUpperCase()) continue;
    if (typeof p === "string" && normPath(p) !== normPath(s.routePath ?? route.path)) continue;
    matchOf.set(s, owner);
    ambiguousWith.delete(s);
  }

  for (const s of symbols) {
    const { card } = s;
    // Only the agent's decision (a project rule, a decide item, an accepted Tier 1 answer) is planned as one;
    // any other outcome is a suggestion (#1492).
    const tier0 = isAgentDecision(s.tier0) ? s.tier0 : null;
    const suggestion = tier0 ? null : suggestionFor(s);
    const file = card.file_path;
    const symbol = sourceSymbolOf(s);
    // What a matched or ambiguous symbol is compared with: the decision, else the suggested type.
    const decided = tier0?.kind === "decide" ? tier0 : suggestion && s.tier0?.kind === "decide" ? s.tier0 : null;
    const spellings = [symbol, ...symbolSpellings(s.qualifiedName, card.name, project)];
    const match = matchOf.get(s);

    // Someone decided it is not an element: neither staged nor carded, unless it has one now.
    if (!match && notElements.has(decisionKey(file, symbol))) {
      plan.skipped++;
      tally("recorded");
      continue;
    }

    // A rejected symbol is not an element, ambiguous or not.
    // A decide item on this one card is the agent saying it is its own element: the card's own advice for an ambiguous one (#1877).
    const ambiguous = !match && tier0?.kind !== "reject" && !isCardDecision(tier0) && !(suggestion?.as === "none") ? ambiguousWith.get(s) : undefined;
    if (ambiguous) {
      if (decided && !inLayers(decided.layer, layers)) {
        leaveOut(s, [decided.layer], `its name matches an element another symbol matched, and ${decided.layer}.${decided.type} (${decided.rule}) is in a layer this run does not cover`);
        continue;
      }
      plan.undecided.push(
        cardFor(
          s,
          "ambiguous",
          `Its name also matches ${ambiguous}, which another symbol already matched. If it is a separate element, stage it under its own symbol; if it is that one, add this location to it.`,
          {
            candidates: decided ? [`${decided.layer}.${decided.type}`] : (suggestion?.candidates ?? []),
            ...(s.tier0 && s.tier0.kind !== "reject" ? { rule: s.tier0.rule } : {}),
            ...(suggestion ? { suggestion } : {}),
          }
        )
      );
      tally("open");
      continue;
    }

    if (match) {
      matched.add(match.id);
      plan.elementOf.set(s.qualifiedName, match.id);
      // Decided before and changed since: a card until a decision of the agent's says the element's type again.
      const again = options.checkAgain?.get(decisionKey(file, symbol));
      const settled = tier0?.kind === "decide" && tier0.layer === match.layer && tier0.type === match.type;
      const asks = !!again && !settled && inLayers(match.layer, layers);
      tally(asks ? "open" : "modelled");
      if (asks) {
        const own = `${match.layer}.${match.type}`;
        plan.undecided.push(
          cardFor(s, suggestion ? "suggested" : "no-rule", `It is staged as ${match.id} (${own}).`, {
            candidates: [own],
            ...(suggestion ? { rule: suggestion.rule, suggestion } : {}),
          })
        );
      }
      // What the code says about an element the model has is staged only when the agent decided the symbol;
      // otherwise it is a suggested update (#1492).
      const staged = !!tier0 || !!s.acceptedUpdate;
      // The agent's rule that decided it, so the run reports what it covered.
      const decidedBy = isProjectRule(tier0?.rule) ? tier0!.rule : s.acceptedUpdate;
      const recordUpdate = () => {
        if (staged && decidedBy && isProjectRule(decidedBy)) {
          const d = ruleDecided(decidedBy);
          if (!d.updated.includes(match.id)) d.updated.push(match.id);
        }
      };
      const updates = staged ? plan.updates : plan.suggestedUpdates;
      // A symbol whose file the range renamed: its element's location moves to the new path (#2107),
      // whether or not the range changed its lines (a pure rename has no hunks).
      const movedHere = !!renames && codeLocations(match).some((l) => renames.get(l.file) === file);
      if (!decided) {
        // An infrastructure symbol no rule decided, matched through its merge key (the same kind
        // and name in another file, such as a kustomize overlay): one more location on its element.
        const located = (mergeKey(s) || movedHere) && inLayers(match.layer, layers) ? locationField(match, s, symbol, spellings, renames) : undefined;
        if (!located) {
          plan.modelled++;
          continue;
        }
        const fields = { source_reference: located };
        const earlier = updates.find((u) => u.id === match.id);
        if (earlier) mergeUpdate(earlier, fields);
        else updates.push({ id: match.id, layer: match.layer, fields, symbol: s });
        recordUpdate();
        continue;
      }
      if (match.layer !== decided.layer || match.type !== decided.type) {
        // Tier 1 is never asked about a modelled symbol, and its answer never retypes one: someone
        // already decided it (TIER1_DESIGN.md section 1.1).
        if (isTier1Rule(decided.rule)) {
          plan.modelled++;
          continue;
        }
        // Merged infrastructure symbols share an element: report its retyping once.
        // A check-again card says it already, and its element is replaced only by a decision that can be staged.
        if (!asks && !plan.retyped.some((r) => r.id === match.id)) {
          plan.retyped.push({ id: match.id, currentType: `${match.layer}.${match.type}`, decidedType: `${decided.layer}.${decided.type}`, rule: decided.rule, file, symbol });
        }
        continue;
      }
      if (!inLayers(decided.layer, layers)) {
        leaveOut(s, [decided.layer], `its element is ${match.id} and ${decided.rule} gives ${decided.layer}.${decided.type}, in a layer this run does not cover`);
        continue;
      }
      const card = tier0?.kind === "decide" && isCardDecision(tier0) ? tier0 : null;
      if (untouchedTest(s) && !movedHere && !card?.element) {
        plan.unchanged++;
        continue;
      }
      const changed = changedFields(match, s, symbol, spellings, decided.layer, decided.type, options.extractedDescriptions ?? {}, siblingsOf(env, s), renames);
      // One more location of an element that names code already: what that code says about the element stands.
      const fields = card?.element && codeLocations(match).length ? { ...("source_reference" in changed ? { source_reference: changed.source_reference } : {}) } : changed;
      // The element the card names held this symbol where the code no longer has it: it moved, so this location replaces that one (#2381).
      if (card?.element && fields.source_reference) {
        const [left] = candidateDeletes(extraction, { ...index, live: [match] }, new Set(), [], options, layers, { count: 0, toCheck: [], unjudged: [] });
        fields.source_reference = withoutLeft(fields.source_reference as SourceReference, left, spellings, file);
      }
      if (card?.description) {
        // The agent's words, not the docstring's: they are theirs from now on, so no later run replaces them.
        if (card.description !== match.description) fields.description = card.description;
        else delete fields.description;
      } else if (staged && typeof fields.description === "string") plan.descriptions[match.id] = fields.description;
      const earlier = updates.find((u) => u.id === match.id);
      if (earlier && Object.keys(fields).length) mergeUpdate(earlier, fields);
      else if (Object.keys(fields).length) updates.push({ id: match.id, layer: match.layer, fields, symbol: s });
      else plan.unchanged++;
      if (Object.keys(fields).length) recordUpdate();
      continue;
    }

    // A project rule may say a route nothing handles is not an element; otherwise it is a card.
    if (s.unhandled && tier0?.kind !== "reject") {
      if (layers && !layers.has("api")) {
        leaveOut(s, ["api"], "a route nothing handles is an api.operation candidate, and the api layer is not one this run covers");
        continue;
      }
      plan.undecided.push(
        cardFor(
          s,
          "unhandled-route",
          `${unhandledRouteCause(s)}, so it carries no suggestion. ` +
            (s.reach ? `${describeRouteReach(s.reach)} ` : "") +
            "Read the code behind reach: a route this codebase serves (a registration the analyzer did not link to its handler) is an api.operation; " +
            "a route it calls on another API is evidence of a dependency on that API (an external application component or interface it consumes), not an operation of its own; " +
            "a string that only names a path (a test fixture, an analytics event) is not an element.",
          { candidates: ["api.operation"] }
        )
      );
      tally("open");
      continue;
    }

    if (!tier0) {
      // No decision of the agent's: a card, with what Tier 0, the node mapping or a route suggests (#1492).
      if (suggestion && untouchedTest(s)) {
        tally("untouched");
        continue;
      }
      const hint = s.labelDefault;
      const layerOf = (type: string) => type.split(".")[0];
      const suggestedLayers = suggestion ? (suggestion.candidates ?? [suggestion.as]).filter((a) => a !== "none").map(layerOf) : [];
      // A card whose suggestion is in the run's layers belongs to it. One whose suggestion is elsewhere, or that nothing
      // suggests a type for, is left out of a layer-scoped run, itemised with why so the agent can check it (#1581).
      const relevant = layers ? suggestedLayers.some((l) => layers.has(l)) : true;
      if (!relevant) {
        const from = suggestion?.source === "label-default" ? `its label's default type (${suggestion.as}, ${suggestion.rule})` : suggestion ? `${suggestion.rule}'s suggestion (${suggestion.as === "narrow" ? (suggestion.candidates ?? []).join(", ") : suggestion.as})` : "";
        leaveOut(
          s,
          [...new Set(suggestedLayers)],
          suggestion
            ? `${from} is in a layer this run does not cover. It was neither kept nor dropped on that: run without layers, or name its layer, to see its card.`
            : `No rule or default says which layer this ${card.label} belongs to, so a layer-scoped run cannot tell whether it is in scope. Run without layers to see its card.`
        );
        continue;
      }
      if (!suggestion) {
        plan.undecided.push(cardFor(s, "no-rule", `No Tier-0 rule or node-mapping default covers this ${card.label}: decide whether it is a model element, and which.`));
        tally("open");
      } else if (suggestion.source === "label-default") {
        // No rule covers it: the node mapping's default type for its label is the card's suggestion, low confidence. The card
        // stays a no-rule card (Tier 1 is asked about it); nothing is staged until the agent decides.
        plan.undecided.push(
          cardFor(
            s,
            "no-rule",
            `No Tier-0 rule covers this ${card.label}. Its label's default type is ${suggestion.as} (${suggestion.rule}, low confidence: a default for every ${card.label}, not a reading of this one). A suggestion, not a decision: read the code, then decide whether it is a model element, and which.`,
            { suggestion }
          )
        );
        tally("suggested");
      } else if (suggestion.as === "narrow") {
        plan.undecided.push(
          cardFor(s, "narrowed", `Rule ${suggestion.rule} narrows it to these types; choosing needs judgment.`, {
            candidates: (suggestion.candidates ?? []).filter((c) => !layers || layers.has(layerOf(c))),
            rule: suggestion.rule,
            suggestion,
          })
        );
        tally("open");
      } else {
        // The attributes accepting it would record when the agent gives none (a test sketch's status): shown, so the agent decides on them (#2108).
        const dot = suggestion.as.indexOf(".");
        const defaults = dot > 0 ? deriveAttributes(suggestion.as.slice(0, dot), suggestion.as.slice(dot + 1), s, siblingsOf(env, s)).defaults : {};
        const shown: Suggestion = Object.keys(defaults).length ? { ...suggestion, attributes: defaults } : suggestion;
        const methodNote = suggestion.as === "api.operation" && parseRouteName(card.name)?.method === "ANY"
          ? " The analyzer gives this route the method ANY (no method seen), which http_method does not take: accepting it records no http_method. Read the code for the method and decide with attributes: {http_method: GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|TRACE}, or leave it out if the route answers every method."
          : "";
        const attributesNote = methodNote + (shown.attributes
          ? ` Accepting it records ${Object.entries(shown.attributes).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")} (a default, not read from the code): decide with attributes to give your own.`
          : "");
        plan.undecided.push(
          cardFor(
            s,
            "suggested",
            suggestion.as === "none"
              ? `Rule ${suggestion.rule} suggests it is not a model element (${suggestion.confidence} confidence). A suggestion, not a decision: read the code, then decide.`
              : `Rule ${suggestion.rule} suggests ${suggestion.as} (${suggestion.confidence} confidence). A suggestion, not a decision: read the code, then decide.${attributesNote}`,
            { candidates: suggestion.as === "none" ? [] : [suggestion.as], rule: suggestion.rule, suggestion: shown, ...(hint && suggestion.as === "none" ? { hint, hintFrom: `label-default:${card.label}` } : {}) }
          )
        );
        tally("suggested");
      }
      continue;
    }
    if (tier0.kind === "reject") {
      plan.rejected++;
      if (isProjectRule(tier0.rule)) {
        ruleDecided(tier0.rule).none.push({ symbol, file, label: card.label, ...(s.code ? { code: s.code } : {}) });
        tally("ruleNone");
      } else tally("suggested");
      continue;
    }
    if (tier0.kind !== "decide") continue;

    // Decided, and not modelled yet: an add.
    if (!inLayers(tier0.layer, layers)) {
      leaveOut(s, [tier0.layer], `${tier0.rule} decides ${tier0.layer}.${tier0.type}, in a layer this run does not cover`);
      continue;
    }
    // A test case of a changed file that the range didn't change: not this range's to stage, unless the agent named its element.
    if (untouchedTest(s) && !tier0.element) {
      tally("untouched");
      continue;
    }
    // A symbol an existing element names in a file where the code no longer has it: a rule's add (a bulk acceptance of
    // suggestions is one) would stage a second element beside it, so it is a card with the evidence, as for a sketch below (#2260).
    // A card decision without element says the card is its own element. For a symbol that probably moved that would be
    // a second element beside the model's, so it waits for separate: true, with the element offered (#2381).
    const ownElement = isCardDecision(tier0) && !tier0.element;
    if (file && (!isCardDecision(tier0) || (ownElement && !tier0.separate))) {
      const types = [`${tier0.layer}.${tier0.type}`];
      const gone = goneEarly();
      const card = cardFor(s, "suggested", `Rule ${tier0.rule} decides ${types[0]}.`, { candidates: types, rule: tier0.rule });
      let moved = movedFromOf(file, symbol, ownElement ? [...types, `${tier0.layer}.*`] : types, gone);
      // Of another type too when the code moved unchanged: a rule's type says nothing about whose code it is (#2797).
      if (!moved.length) moved = movedFromOf(file, symbol, gone.map((d) => `${d.layer}.${d.type}`), gone).filter((m) => unchanged(card, m.from.file));
      if (moved.length) {
        plan.undecided.push(movedCard(card, moved));
        tally("open");
        continue;
      }
    }
    // A sketch whose title is gone that this test is probably a rename of: a card, not a second sketch (#2057).
    if (card.label === TEST_CASE_LABEL && file && !isCardDecision(tier0)) {
      const renamed = renamedFromOf(file, symbol, goneEarly());
      if (renamed.length) {
        plan.undecided.push(renamedCard(cardFor(s, "suggested", `Rule ${tier0.rule} decides ${tier0.layer}.${tier0.type}.`, { candidates: [`${tier0.layer}.${tier0.type}`], rule: tier0.rule }), renamed));
        tally("open");
        continue;
      }
    }
    // A planned sketch the test is likely the build of: reported, not duplicated (#1255).
    if (card.label === TEST_CASE_LABEL && file && !isCardDecision(tier0)) {
      const near = nearTestSketches(index.live, claimed, file, symbol);
      if (near.length) {
        plan.undecided.push(
          cardFor(
            s,
            "ambiguous",
            `Its title matches ${near.map((e) => e.id).join(", ")}, a test sketch no test is matched to: its source reference or its name is this test's title or a part of it. ` +
              `If it is that sketch, point it here (model_update ${near[0].id} with sourceFile ${file} and sourceSymbol "${symbol}"); if it is a separate test, stage it under its own symbol.`,
            { candidates: [`${tier0.layer}.${tier0.type}`], rule: tier0.rule }
          )
        );
        tally("open");
        continue;
      }
    }
    // An infrastructure symbol another symbol of the same name already added: one more location.
    // So are two symbols the agent said are one element of the plan.
    const mergeAs = tier0.element ? `element:${tier0.element.id}` : mergeKey(s);
    const mergedInto = mergeAs ? mergedAdds.get(mergeAs) : undefined;
    if (mergedInto) {
      if (file && !mergedInto.sourceReference?.locations?.some((l) => l.file === file && l.symbol === symbol)) {
        mergedInto.sourceReference = {
          provenance: "extracted",
          locations: [...(mergedInto.sourceReference?.locations ?? []), { file, symbol }],
        };
      }
      plan.elementOf.set(s.qualifiedName, mergedInto.id);
      if (tier0.element) {
        ruleDecided(tier0.rule).staged.push(mergedInto.id);
        if (tier0.description && !mergedInto.description) mergedInto.description = tier0.description;
      }
      tally(isAgentDecision(tier0) ? "ruleStaged" : "suggested");
      continue;
    }
    const { facts, defaults, defaulted } = deriveAttributes(tier0.layer, tier0.type, s, siblingsOf(env, s));
    // The name a decide item on this card gave the element (#1867), else the one the code gives.
    const base = tier0.name?.trim() || baseNameOf(s);
    // An element of the plan keeps the id and the name it has there.
    const name = tier0.element?.name ?? uniqueName(base, s, tier0.layer, tier0.type, taken);
    const id = tier0.element?.id ?? extractedElementId(tier0.layer, tier0.type, name);
    taken.add(id);
    const fromDocstring = tier0.description ? undefined : describeDocstring(card.docstring);
    if (fromDocstring) plan.descriptions[id] = fromDocstring;
    const description = tier0.description ?? fromDocstring;
    const add: PlannedElement = {
      id,
      layer: tier0.layer,
      type: tier0.type,
      name,
      ...(description ? { description } : {}),
      // What the agent gave (a decide item's attributes) fills what the code can't; the code's own facts win.
      attributes: { ...defaults, ...(tier0.attributes ?? {}), ...facts },
      // A placeholder the agent's own attributes replaced is theirs, not made up.
      ...(defaulted?.filter((k) => !(tier0.attributes && k in tier0.attributes)).length
        ? { defaulted: defaulted.filter((k) => !(tier0.attributes && k in tier0.attributes)) }
        : {}),
      ...(file ? { sourceReference: { provenance: "extracted" as const, locations: [{ file, symbol }] } } : {}),
      symbol: s,
      rule: tier0.rule,
    };
    const near = beside(file, symbol, [`${tier0.layer}.${tier0.type}`]);
    if (near.length) add.sameFile = near;
    plan.adds.push(add);
    if (isProjectRule(tier0.rule)) ruleDecided(tier0.rule).staged.push(id);
    tally(isAgentDecision(tier0) ? "ruleStaged" : "suggested");
    if (mergeAs) mergedAdds.set(mergeAs, add);
    plan.elementOf.set(s.qualifiedName, id);
  }

  const outside = { count: 0, toCheck: [] as SketchToCheck[], unjudged: [] as UnjudgedElement[] };
  // A location this run's update takes off its element is not one left to remove.
  plan.candidateDeletes = candidateDeletes(extraction, index, matched, plan.adds, options, layers, outside).filter((d) => !d.otherLocations || !takenOff(plan.updates, d));
  plan.outsideRange = outside.count;
  plan.sketchesToCheck = outside.toCheck;
  plan.unjudged = outside.unjudged;
  const factsByCard = new Map(extraction.symbols.map((x) => [x.card.id, x.facts] as const));
  plan.undecided = renamedFromEvidence(movedFromEvidence(plan.undecided, plan.candidateDeletes, unchanged), plan.candidateDeletes).map((card) => {
    if (card.kind === "group" || card.kind === "decision-record" || card.kind === "unhandled-route") return card;
    const near = beside(card.file, card.symbol, cardTypes(card));
    // A card that may be a moved element says which: a note on its new neighbours would point somewhere else (#2797).
    const withSame = !near.length ? card : { ...card, sameFile: near, ...(card.movedFrom ? {} : { reason: `${card.reason} ${sameFileNote(card.symbol, card.file!, near, true)}` }) };
    const named = card.label === TEST_SUITE_LABEL ? suiteNamedBy(index.live, card.file, card.symbol, renames) : [];
    const withSuite = named.length ? { ...withSame, suiteModelledBy: named } : withSame;
    const facts = factsByCard.get(card.cardId);
    // A function declared inside another can't be named from another file: the USAGE edges onto it are the index matching a name (#2478).
    if (!facts || card.nested) return withSuite;
    const shared = sharedUseOf(facts, cardTypes(card), options.alternativesOf ?? (() => undefined), project);
    if (shared) return { ...withSuite, sharedUse: shared };
    // Nor can another file name a local or private one without importing it, which would have counted above.
    const unconfirmed = card.visibility === "local" || card.visibility === "private" ? undefined : unconfirmedUseOf(facts, project);
    return unconfirmed ? { ...withSuite, unconfirmedUse: unconfirmed } : withSuite;
  });

  // Decision records: cards for the agent's motivation elements, and the retired ones.
  if (extraction.decisions?.length) {
    const decisions = planDecisionRecords(extraction.decisions, index.live, project, {
      layers,
      changes: options.changes ?? null,
      rejected: (file, symbol) => notElements.has(decisionKey(file, symbol)),
    });
    plan.undecided.push(...decisions.cards);
    plan.tally.open += decisions.cards.length;
    plan.skipped += decisions.skipped;
    plan.outsideLayers += decisions.outsideLayers;
    plan.leftOutByLayers.push(...decisions.leftOut);
    const listed = new Set(plan.candidateDeletes.map((d) => d.id));
    plan.candidateDeletes.push(...decisions.candidateDeletes.filter((d) => !listed.has(d.id)));
    plan.candidateDeletes.sort((a, b) => a.id.localeCompare(b.id));
    plan.decisions = { cards: decisions.cards.length, modelled: decisions.modelled, retired: decisions.retired };
  }
  // Files that read like decision records CBM made no record of: listed to check, never carded.
  const candidates = (extraction.decisionCandidates ?? []).filter((c) => !NOT_PROJECT_RECORD.test(c.file));
  if (candidates.length) plan.decisionCandidates = candidates;
  if (options.checkAgain?.size) {
    plan.undecided = plan.undecided.map((card) => asCheckAgain(card, options.checkAgain!));
  }
  plan.undecided = sortCards(plan.undecided);
  return plan;
}

/** A card with what was decided for its symbol before the code changed, when it was. */
export function asCheckAgain(card: UndecidedCard, checkAgain: ReadonlyMap<string, CheckAgain>): UndecidedCard {
  const again = checkAgain.get(decisionKey(card.file, card.symbol));
  return again ? { ...card, checkAgain: again, reason: `${checkAgainNote(again)} ${card.reason}` } : card;
}

/** What a check-again card says first: what was decided, and what a new decision does. */
function checkAgainNote(again: CheckAgain): string {
  const why = again.reason ? ` ("${again.reason}")` : "";
  const rule = again.keptRule ? ` Your kept rule ${again.keptRule} says otherwise, and does not replace that decision.` : "";
  return (again.decided === "none"
    ? `Check again: you recorded this symbol as not an element${why}, and its code changed since. Read the code: decide none again if it still isn't one, or give its type.`
    : `Check again: ${again.decided} was staged for this symbol${why}, and its code changed since. Read the code: give the same type if it still is that, another type or none if it isn't. The element stays staged until you do.`) + rule;
}

/** A name's words, lower-cased: `acceptedLinksNote` is accepted, links, note. */
const wordsOf = (symbol: string): string[] => toKebabCase(symbol.slice(symbol.lastIndexOf(".") + 1)).split("-").filter(Boolean);

/** Whether one name is the other with words added at its start or end (two words or more in common). */
function extendsName(a: string, b: string): boolean {
  const [short, long] = [wordsOf(a), wordsOf(b)].sort((x, y) => x.length - y.length);
  if (short.length < 2) return false;
  return short.every((w, i) => long[i] === w) || short.every((w, i) => long[long.length - short.length + i] === w);
}

/**
 * The elements of a type that name a file under other symbols (#2089, #2156): a symbol next to them may be one more
 * location of one, or a second element of its own (two in a file are legitimate). Evidence for the agent, never a match.
 * Each says why it is offered. Where several share the file, only one whose symbol's name extends this one, or the other way
 * round: sharing the file with all of them points to none (#2763).
 */
export function sameFileElements(live: readonly GraphElement[], file: string | null, symbol: string, types: readonly string[], renames?: RenameMap): SameFileElement[] {
  if (!file || !types.length) return [];
  // An element that names a file the range renamed is read at the file's new path (#2391), as the matcher reads it everywhere.
  const locationsOf = (e: GraphElement) => elementLocations(e, renames ? { renames } : {});
  const out: SameFileElement[] = [];
  for (const e of elementsByFile(live, renames).get(file) ?? []) {
    const type = `${e.layer}.${e.type}`;
    if (!types.some((t) => t === type || t === `${e.layer}.*`)) continue;
    const here = locationsOf(e).filter((l) => l.file === file);
    if (here.some((l) => l.symbol === symbol)) continue;
    out.push({ id: e.id, type, symbols: [...new Set(here.flatMap((l) => (l.symbol ? [l.symbol] : [])))], why: "" });
  }
  if (out.length === 1) return [{ ...out[0], why: `the only ${out[0].type} in the file` }];
  return out
    .flatMap((e) => {
      const alike = e.symbols.find((s) => extendsName(s, symbol));
      return alike ? [{ ...e, why: `its ${alike} and ${symbol} share a name` }] : [];
    })
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 5);
}

/** The live elements by the files they name (at their new path when the range renamed them), built once per model read. */
const fileIndexes = new WeakMap<readonly GraphElement[], { renames: RenameMap | undefined; byFile: Map<string, GraphElement[]> }>();

function elementsByFile(live: readonly GraphElement[], renames?: RenameMap): ReadonlyMap<string, GraphElement[]> {
  let cached = fileIndexes.get(live);
  if (!cached || cached.renames !== renames) {
    const byFile = new Map<string, GraphElement[]>();
    for (const e of live) {
      for (const f of new Set(elementLocations(e, renames ? { renames } : {}).map((l) => l.file))) (byFile.get(f) ?? byFile.set(f, []).get(f)!).push(e);
    }
    cached = { renames, byFile };
    fileIndexes.set(live, cached);
  }
  return cached.byFile;
}

/**
 * The elements that name a test suite's title as the start of a symbol in the suite's file (`Suite > case`), or as the
 * symbol itself: the file's tests are modelled even though a suite card is never paired with an element (#1589).
 */
function suiteNamedBy(live: readonly GraphElement[], file: string | null, title: string, renames?: RenameMap): Array<{ id: string; symbols: string[] }> {
  if (!file) return [];
  const out: Array<{ id: string; symbols: string[] }> = [];
  // Only the file's own elements: there is a suite card for every test suite, and many elements (#2748).
  for (const e of elementsByFile(live, renames).get(file) ?? []) {
    const symbols = elementLocations(e, renames ? { renames } : {})
      .filter((l) => l.file === file && l.symbol && (l.symbol === title || l.symbol.startsWith(`${title} > `)))
      .map((l) => l.symbol!);
    if (symbols.length) out.push({ id: e.id, symbols: [...new Set(symbols)].slice(0, 3) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id)).slice(0, 5);
}

/** The `model_update` argument that adds a location to an element: its `sourceFile` and `sourceSymbol` would replace the ones it has. */
const addLocation = (file: string, symbol: string) => `addSourceLocation: {file: ${JSON.stringify(file)}, symbol: ${JSON.stringify(symbol)}}`;

/** What to tell the agent about a symbol that sits beside elements of its type in one file. */
export function sameFileNote(symbol: string, file: string, near: readonly SameFileElement[], short = false): string {
  if (short) {
    return `Beside ${near[0].id}${near.length > 1 ? ` and ${near.length - 1} more` : ""} in this file (sameFile; ${near[0].why}): if it is one more location of ${near[0].id}, model_update it with ${addLocation(file, symbol)}; if not, two elements in one file are fine.`;
  }
  const names = near.map((n) => `${n.id}${n.symbols.length ? ` (names ${n.symbols.join(", ")}; ${n.why})` : ` (${n.why})`}`).join("; ");
  return (
    `${symbol} is in ${file}, where ${names} already name${near.length === 1 ? "s" : ""} other symbols: if it is one more location of ` +
    `${near[0].id}, model_update it with ${addLocation(file, symbol)} instead of adding a second element; ` +
    "if it is a separate element, two in one file are fine. Evidence, not a match."
  );
}

/**
 * The elements of a type a symbol may be, that name the symbol in another file where the code no longer has it (the
 * candidate deletes): the symbol probably moved (#2260). Needs the types, so a symbol nothing says a type for is never
 * matched on its name alone. Evidence for the agent, never a match.
 */
function movedFromOf(file: string | null, symbol: string, types: readonly string[], gone: readonly CandidateDelete[]): MovedCandidate[] {
  if (!file || !types.length) return [];
  return gone.flatMap((d) => {
    if (!types.some((t) => t === `${d.layer}.${d.type}` || t === `${d.layer}.*`)) return [];
    const from = goneLocations(d).find((g) => g.symbol === symbol && g.file !== file && g.evidence !== "reference-never-matched");
    return from ? [{ d, from }] : [];
  });
}

/** An element that lost a symbol, with the location that held it. */
interface MovedCandidate {
  d: CandidateDelete;
  from: GoneLocation;
}

/** A detail ready for another sentence after it. */
export const asSentence = (detail: string): string => detail.replace(/[.\s]*$/, ".");

/** The types a card's suggestion and candidates name. */
function cardTypes(card: Pick<UndecidedCard, "candidates" | "suggestion">): string[] {
  const suggested = card.suggestion && card.suggestion.as !== "none" && card.suggestion.as !== "narrow" ? [card.suggestion.as] : [];
  return [...new Set([...card.candidates, ...suggested])];
}

/**
 * Whether a card's lines are, but for indentation and `export`, a block of another file as it was at the start of the range: the code
 * moved as it was. False without a range, or when either text can't be read.
 */
function unchangedFrom(options: PlanOptions): (card: UndecidedCard, from: string) => boolean {
  const lines = (text: string) => text.split("\n").map((l) => l.trim().replace(/^export\s+(default\s+)?/, ""));
  return (card, from) => {
    const span = /^(\d+)-(\d+)$/.exec(card.lines ?? "");
    const base = span && card.file ? options.changes?.fileAtBase?.(from) : null;
    const now = base ? options.fileText?.(card.file!) : null;
    if (!span || !base || !now) return false;
    const block = lines(now).slice(Number(span[1]) - 1, Number(span[2]));
    return !!block.length && `\n${lines(base).join("\n")}\n`.includes(`\n${block.join("\n")}\n`);
  };
}

/** What a card says when a symbol of its name and type may be the one an element names in another file. */
function movedCard(card: UndecidedCard, moved: readonly MovedCandidate[]): UndecidedCard {
  const first = moved[0].d;
  const names = moved.map(({ d, from }) => `${d.id} (names it in ${from.file}: ${from.evidence})`).join("; ");
  return {
    ...card,
    kind: "ambiguous",
    movedFrom: moved.map(({ d, from }) => ({ id: d.id, type: `${d.layer}.${d.type}`, file: from.file, symbol: from.symbol!, evidence: from.evidence })),
    reason:
      `May be ${names} moved: update it (model_update ${first.id} with sourceFile ${card.file} and sourceSymbol "${card.symbol}") rather than add a second element; ` +
      `or decide this card with element: "${first.id}", which gives it this location. If this is a separate symbol, decide it as its own element with separate: true. ` +
      `Evidence, not a match: read the code, then decide. (Without it: ${card.reason})`,
  };
}

/**
 * A card for a symbol that an existing element of its type names in another file, where the code no longer has it (the
 * element is a candidate delete), is probably that element's symbol moved (#2260). The card says so and points at the
 * element's update, as `ambiguous` so a bulk acceptance of suggestions doesn't add a second element beside it; the
 * candidate delete names the card. An element of another type counts when the card's code is the lost code unchanged
 * (`unchanged`, #2797): a name alone never ties them. Evidence only: the agent updates the element, or decides the card as its own element.
 */
export function movedFromEvidence(cards: UndecidedCard[], deletes: CandidateDelete[], unchanged: (card: UndecidedCard, from: string) => boolean = () => false): UndecidedCard[] {
  const gone = deletes.filter((d) => goneLocations(d).some((g) => g.symbol));
  if (!gone.length) return cards;
  return cards.map((card) => {
    // A card made from a rule's add (movedCard already) has its evidence: only the candidate delete is left to name it.
    const open = card.kind === "suggested" || card.kind === "no-rule" || card.kind === "narrowed";
    let moved = card.movedFrom
      ? gone.flatMap((d) => (card.movedFrom!.some((m) => m.id === d.id) ? [{ d, from: goneLocations(d)[0] }] : []))
      : open
        ? movedFromOf(card.file, card.symbol, cardTypes(card), gone)
        : [];
    if (!moved.length && open) moved = movedFromOf(card.file, card.symbol, gone.map((d) => `${d.layer}.${d.type}`), gone).filter((m) => unchanged(card, m.from.file));
    if (!moved.length) return card;
    for (const { d } of moved) {
      if (!d.movedTo?.length) d.detail = `${asSentence(d.detail)} A card for the same symbol in another file may be it moved (movedTo): update this element to the new file rather than deleting it, or name its id in acceptDeletes to delete it anyway.`;
      else if (!d.movedTo.some((m) => m.cardId)) d.detail = `${asSentence(d.detail)} Or decide the card for it (cardId in movedTo) with element: "${d.id}".`;
      const listed = d.movedTo?.find((m) => !m.cardId && m.file === card.file);
      if (listed) listed.cardId = card.cardId;
      else (d.movedTo ??= []).push({ cardId: card.cardId, file: card.file });
    }
    return card.movedFrom ? card : movedCard(card, moved);
  });
}

/** The candidate deletes (test sketches whose title is gone) whose `renamedTo` names this test. */
function renamedFromOf(file: string, title: string, gone: readonly CandidateDelete[]): Array<{ d: CandidateDelete; why: "near" | "only-unpaired" }> {
  return gone.flatMap((d) => {
    const to = d.renamedTo?.find((r) => r.file === file && r.symbol === title);
    return to ? [{ d, why: to.why }] : [];
  });
}

/** What a test card says when a sketch whose title is gone may be it under an older title. */
function renamedCard(card: UndecidedCard, renamed: ReadonlyArray<{ d: CandidateDelete; why: "near" | "only-unpaired" }>): UndecidedCard {
  const first = renamed[0].d;
  return {
    ...card,
    kind: "ambiguous",
    renamedFrom: renamed.map(({ d, why }) => ({ id: d.id, file: d.file, symbol: d.symbol!, why })),
    reason:
      `May be ${renamed.map(({ d, why }) => `${d.id} (titled "${d.symbol}" in ${d.file}${why === "only-unpaired" ? "; the only test no element names, beside the only sketch whose title is gone" : ""})`).join("; ")} renamed: ` +
      `update it (model_update ${first.id} with sourceFile ${card.file} and sourceSymbol "${card.symbol}") rather than add a second sketch; ` +
      `if this is a separate test, decide this card as its own element. Evidence, not a match: read the test, then decide. (Without it: ${card.reason})`,
  };
}

/**
 * A test card that a candidate delete's `renamedTo` names (a sketch whose title is gone, #2057) says so, as `ambiguous`,
 * so a bulk acceptance of suggestions doesn't add a second sketch beside the renamed one. Evidence only.
 */
export function renamedFromEvidence(cards: UndecidedCard[], deletes: CandidateDelete[]): UndecidedCard[] {
  const gone = deletes.filter((d) => d.renamedTo?.length);
  if (!gone.length) return cards;
  return cards.map((card) => {
    if (card.renamedFrom || card.label !== TEST_CASE_LABEL || !card.file) return card;
    const renamed = renamedFromOf(card.file, card.symbol, gone);
    return renamed.length ? renamedCard(card, renamed) : card;
  });
}

/**
 * A decided add whose attributes don't validate (a required one the code can't give), handed to
 * the agent with what Tier 0 decided instead of being staged invalid.
 */
export function needsAttributesCard(
  add: PlannedElement,
  errors: string[],
  hunks?: Map<string, LineRanges>,
  seeds?: Pick<CodeChanges, "seeds" | "lineRuleFiles">,
  coverage?: Pick<ExtractionCoverage, "reasonFor"> | null
): UndecidedCard {
  const cantSee: Array<{ field: string; reason: string }> = [];
  for (const e of errors) {
    const attr = /^(?:Element '[^']*':\s*)?(?:attributes\.)?([A-Za-z_][\w]*)\b/.exec(e)?.[1];
    const reason = attr && !(attr in add.attributes) ? coverage?.reasonFor(`${add.layer}.${add.type}#attributes.${attr}`) : undefined;
    if (attr && reason && !cantSee.some((c) => c.field === attr)) cantSee.push({ field: attr, reason });
  }
  const suggestedAttributes = suggestAttributes(add.layer, add.type, add.symbol).filter((a) => !(a.attribute in add.attributes));
  return cardOf(
    add.symbol,
    "needs-attributes",
    `Rule ${add.rule} decided ${add.layer}.${add.type}, but its attributes don't validate: ${errors
      .map((e) => e.replace(/^Element '[^']*':\s*/, ""))
      .join("; ")}. Stage it with valid attributes (model_add with proposed.name gives it proposed.id), or reject it if it is not an element.${
      suggestedAttributes.length
        ? ` Tier 0 suggests ${suggestedAttributes.map((a) => `${a.attribute}=${a.value} (${a.evidence})`).join("; ")}: a suggestion, read the code and decide.`
        : ""
    }${cantSee.length ? ` Extraction can't see ${cantSee.map((c) => `${c.field} (${c.reason})`).join("; ")}: read the code for it (listed for you to check, not missing).` : ""}`,
    {
      candidates: [`${add.layer}.${add.type}`],
      rule: add.rule,
      proposed: {
        layer: add.layer,
        type: add.type,
        name: modelAddName(add.name) ?? add.name,
        id: add.id,
        attributes: add.attributes,
        ...(suggestedAttributes.length ? { suggestedAttributes } : {}),
        ...(cantSee.length ? { cantSee } : {}),
      },
    },
    hunks,
    seeds
  );
}

function lineSpan(card: UndecidedCard): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(card.lines ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Credit a change to the innermost card it touched: a card whose changed lines all lie inside
 * members that are changed cards themselves (a class whose only edits are in a changed method)
 * loses changedInRange, so only the member says it changed.
 */
export function attributeChangedLines(cards: UndecidedCard[], hunks?: Map<string, LineRanges>): UndecidedCard[] {
  if (!hunks) return cards;
  const flagged = cards.filter((c) => c.changedInRange && c.file);
  return cards.map((card) => {
    if (!card.changedInRange || !card.file) return card;
    const ranges = hunks.get(card.file);
    const own = lineSpan(card);
    if (!ranges || ranges === "all" || !own) return card;
    const members = flagged
      .filter((m) => m !== card && m.file === card.file && m.qualifiedName.startsWith(card.qualifiedName + "."))
      .map(lineSpan)
      .filter((span): span is [number, number] => span !== null);
    if (!members.length) return card;
    const inMember = (line: number) => members.some(([a, b]) => line >= a && line <= b);
    const ownChange = ranges.some(([a, b, deletion]) => {
      // A deletion inside the card stays with it: the line it follows may be a member's last,
      // but what was removed (a member, say) was the container's.
      if (deletion) return a >= own[0] && a < own[1] && !members.some(([m0, m1]) => a >= m0 && a < m1);
      for (let line = Math.max(a, own[0]); line <= Math.min(b, own[1]); line++) if (!inMember(line)) return true;
      return false;
    });
    if (ownChange) return card;
    const { changedInRange: _changed, ...rest } = card;
    return rest;
  });
}

/** Re-sort undecided cards after adding to them. */
export function sortUndecided(cards: UndecidedCard[]): UndecidedCard[] {
  return sortCards(cards);
}

// ---------------------------------------------------------------------------
// Tier 1 (docs/analyzers/TIER1_DESIGN.md section 1.1)
// ---------------------------------------------------------------------------

/** The rule an accepted Tier-1 decision is planned under: `tier1:<question set>`. */
export function tier1Rule(qset: string): string {
  return `tier1:${qset}`;
}

export function isTier1Rule(rule: string | undefined): boolean {
  return !!rule && rule.startsWith("tier1:");
}

/**
 * The cards Tier 1 is asked about, from a first planning pass: those Tier 0 narrowed (`narrowed`)
 * or left open (`no-rule`). Not the other kinds: `needs-attributes` (Tier 0 decided the type),
 * `ambiguous` (a matching question), `unhandled-route` (the agent reads its reach: an operation, a dependency or nothing) and
 * `decision-record` (documentation, for the agent's upper layers). A symbol with an element never becomes a card, so
 * Tier 1 is never asked about one.
 */
export function tier1Askable(cards: readonly UndecidedCard[]): UndecidedCard[] {
  return cards.filter((c) => c.kind === "narrowed" || c.kind === "no-rule");
}

/** An accepted Tier-1 decision, to plan like a Tier-0 one. */
export interface Tier1Decided {
  layer: string;
  type: string;
  /** {@link tier1Rule} */
  rule: string;
}

/**
 * The extraction with accepted Tier-1 decisions (by card id) in place of the symbols' Tier-0
 * outcome, for the second planning pass: each goes through the same code as a Tier-0 decision
 * (matching by decided type and id, naming, attributes, validation, `elementOf` and so
 * relationships). The rule says it is Tier 1's, so it never retypes a modelled element.
 */
export function withTier1Decided(extraction: ExtractionGraph, decided: ReadonlyMap<string, Tier1Decided>): ExtractionGraph {
  if (!decided.size) return extraction;
  return {
    ...extraction,
    symbols: extraction.symbols.map((s) => {
      const d = decided.get(s.card.id);
      return d ? { ...s, tier0: { kind: "decide" as const, layer: d.layer, type: d.type, rule: d.rule, confidence: "medium" as const } } : s;
    }),
  };
}

/** The cards with Tier 1's hint on those it was asked about (by card id), sorted with the accept band first. */
export function withTier1Hints(cards: UndecidedCard[], hints: ReadonlyMap<string, Tier1Hint>): UndecidedCard[] {
  if (!hints.size) return cards;
  return sortCards(
    cards.map((c) => {
      const hint = (c.kind === "narrowed" || c.kind === "no-rule") && hints.get(c.cardId);
      return hint ? { ...c, tier1: hint } : c;
    })
  );
}

/**
 * The key infrastructure symbols that are one element share: the type Tier 0 decided, their label
 * and their name (`data-store.collection|Table|owners`). The decided type keeps a compose service
 * and a Kubernetes Service of one name (`Resource|Service/db`: a node and a technology service)
 * apart. An infrastructure symbol no rule decided, which the agent places, is keyed
 * `undecided|label|name`, so the same kind and name in several files (a kustomize base and its
 * overlay) still share the element the agent staged for one of them. Null for a code symbol, which
 * is its own element, and for a rejected one.
 */
function mergeKey(s: ExtractedSymbol): string | null {
  if (s.tier0?.kind === "reject") return null;
  return infrastructureKey(s.card, s.tier0?.kind === "decide" ? `${s.tier0.layer}.${s.tier0.type}` : "undecided");
}

/** What makes infrastructure symbols of one name, decided the same way, one element; null for other code. */
export function infrastructureKey(card: { label: string; name: string }, as: string): string | null {
  return INFRA_LABELS.has(card.label) ? `${as}|${card.label}|${card.name}` : null;
}

/** Fold another symbol's changed fields into an update of the same element: source locations add up. */
function mergeUpdate(update: PlannedUpdate, fields: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(fields)) {
    const prior = update.fields[k] as SourceReference | undefined;
    if (k === "source_reference" && prior) {
      const locations = [...(prior.locations ?? [])];
      for (const l of (v as SourceReference).locations ?? []) {
        if (!locations.some((x) => x.file === l.file && x.symbol === l.symbol)) locations.push(l);
      }
      update.fields[k] = { ...prior, locations } satisfies SourceReference;
    } else if (!(k in update.fields)) update.fields[k] = v;
  }
}

/** A name whose id is free: the symbol's, else qualified by its file, else by its qualified name. */
function uniqueName(base: string, s: ExtractedSymbol, layer: string, type: string, taken: Set<string>): string {
  const file = s.card.file_path ?? "";
  const stem = path.posix.basename(file).replace(/\.[^.]+$/, "");
  const dir = path.posix.dirname(file);
  const options = [base, `${stem} ${base}`, `${dir}/${stem} ${base}`, s.card.qualified_name];
  for (const name of options) {
    if (!taken.has(extractedElementId(layer, type, name))) return name;
  }
  for (let i = 2; ; i++) {
    const name = `${s.card.qualified_name} ${i}`;
    if (!taken.has(extractedElementId(layer, type, name))) return name;
  }
}

/**
 * The code-derived fields of a matched element that differ from the code: its source location
 * (added when the element names none for this symbol), the type's code facts (an operation's
 * method and path) and the description from the docstring, when the code has one and the element's
 * description is not someone's own (`manual` provenance).
 */
/**
 * The element's source reference with this symbol's file and symbol added, or undefined when it
 * names them already.
 */
function locationField(match: GraphElement, s: ExtractedSymbol, symbol: string, spellings: string[], renames?: RenameMap): SourceReference | undefined {
  const file = s.card.file_path;
  const locations = codeLocations(match);
  // A route location counts with its parameters named or not (`GET /owners/{ownerId}`).
  const route = routeKey(s.card.name);
  const names = (l: { symbol?: string }) => !!l.symbol && (spellings.includes(l.symbol) || (!!route && routeKey(l.symbol) === route));
  if (!file || locations.some((l) => l.file === file && names(l))) return undefined;
  const ref = match.sourceReference;
  // A location in a file the range renamed to this one is this symbol's old place: it moves, it isn't kept beside the new one (#2107).
  const moved = (l: { file?: string; symbol?: string }) => !!l.file && renames?.get(cleanFile(l.file)) === file && names(l);
  return {
    provenance: ref?.provenance ?? "extracted",
    locations: [...(ref?.locations ?? []).filter((l) => !moved(l)), { file, symbol }],
    ...(ref?.repository ? { repository: ref.repository } : {}),
  } satisfies SourceReference;
}

/** The reference without the locations that held this symbol and lost it: the element's code moved to `file` (#2381). */
function withoutLeft(ref: SourceReference, gone: CandidateDelete | undefined, spellings: string[], file: string | null | undefined): SourceReference {
  if (!gone) return ref;
  const left = goneLocations(gone).filter((g) => g.symbol && g.evidence !== "reference-never-matched" && g.file !== file && spellings.includes(g.symbol));
  if (!left.length) return ref;
  return { ...ref, locations: (ref.locations ?? []).filter((l) => !left.some((g) => cleanFile(l.file) === g.file && l.symbol === g.symbol)) };
}

/** Whether an update of this run already takes every gone location off the element. */
function takenOff(updates: readonly PlannedUpdate[], d: CandidateDelete): boolean {
  return updates.some((u) => {
    const ref = u.id === d.id ? (u.fields.source_reference as SourceReference | undefined) : undefined;
    return !!ref && goneLocations(d).every((g) => !(ref.locations ?? []).some((l) => cleanFile(l.file) === g.file && l.symbol === g.symbol));
  });
}

function changedFields(
  match: GraphElement,
  s: ExtractedSymbol,
  symbol: string,
  spellings: string[],
  layer: string,
  type: string,
  extractedDescriptions: Record<string, string>,
  siblings?: ReadonlyMap<string, string>,
  renames?: RenameMap
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const located = locationField(match, s, symbol, spellings, renames);
  if (located) fields.source_reference = located;
  const { facts } = deriveAttributes(layer, type, s, siblings);
  for (const [k, v] of Object.entries(facts)) {
    if (!sameFact(k, match.attributes[k], v)) fields[`attributes.${k}`] = v;
  }
  // The docstring replaces a description only when there is none, or it is still the one an
  // earlier run wrote: a description someone wrote is theirs.
  const description = describeDocstring(s.card.docstring);
  const current = match.description ?? "";
  if (description && current !== description && (!current || current === extractedDescriptions[match.id])) {
    fields.description = description;
  }
  return fields;
}

/**
 * Whether an element's attribute already says what the code says. CBM drops path parameter names
 * (`/owners/{}`), so paths compare with parameters and a trailing slash normalised, and methods
 * ignore case: `/owners/{ownerId}` and `get` are left as they are.
 */
export function sameFact(key: string, current: unknown, fromCode: unknown): boolean {
  if (typeof current === "string" && typeof fromCode === "string") {
    if (key === "http_path") return normPath(current) === normPath(fromCode);
    if (key === "http_method") return current.toUpperCase() === fromCode.toUpperCase();
  }
  return current === fromCode;
}

const at = (l: { file: string; symbol?: string }): string => (l.symbol ? `${l.file}#${l.symbol}` : l.file);

/** One entry for an element's gone locations: the first, with the others and every file any of them may have moved to. */
function allOf(gone: ReadonlyArray<Omit<CandidateDelete, "id" | "layer" | "type">>): Omit<CandidateDelete, "id" | "layer" | "type"> {
  const [first, ...rest] = gone;
  if (!rest.length) return first;
  const moved = [...new Set(gone.flatMap((g) => (g.movedTo ?? []).map((m) => m.file)))];
  return {
    ...first,
    alsoGone: rest.map((g) => ({ file: g.file, ...(g.symbol ? { symbol: g.symbol } : {}), evidence: g.evidence })),
    ...(moved.length ? { movedTo: moved.map((file) => ({ file })) } : {}),
    detail: `${asSentence(first.detail)} Also gone: ${rest.map((g) => `${at(g)} (${g.detail})`).join("; ")}`,
  };
}

/** Every location of a candidate delete where the code is gone. */
export const goneLocations = (d: CandidateDelete): GoneLocation[] => [{ file: d.file, ...(d.symbol ? { symbol: d.symbol } : {}), evidence: d.evidence }, ...(d.alsoGone ?? [])];

function candidateDeletes(
  extraction: ExtractionGraph,
  index: ExistingIndex,
  matched: Set<string>,
  adds: PlannedElement[],
  options: PlanOptions,
  layers: Set<string> | null,
  outside: { count: number; toCheck: SketchToCheck[]; unjudged: UnjudgedElement[] }
): CandidateDelete[] {
  const routes = new Set(extraction.routes.map(routeKey).filter((k): k is string => !!k));
  const fileSymbols = new Map(Object.entries(extraction.fileSymbols).map(([f, s]) => [f, new Set(s)]));
  const addAt = new Map<string, string>();
  for (const a of adds) for (const l of a.sourceReference?.locations ?? []) addAt.set(`${l.file}#${l.symbol ?? ""}`, a.id);
  const testFiles = new Set(extraction.testFiles ?? []);
  const suiteTitles = new Map(Object.entries(extraction.testSuiteTitles ?? {}).map(([f, t]) => [f, new Set(t)]));
  // The element each served route has: staged by this run, else one the model already names it by.
  const routeElement = new Map<string, string>();
  for (const a of adds) for (const l of a.sourceReference?.locations ?? []) if (l.symbol && routeKey(l.symbol)) routeElement.set(routeKey(l.symbol)!, a.id);
  const replacements = (old: string, own: string): Partial<CandidateDelete> => {
    const found = scopedReplacements(old, [...routes]);
    const elementOf = (route: string) => {
      const id = routeElement.get(route) ?? index.matcher.byRouteAnyFile(route).find((h) => h.element.id !== own)?.element.id;
      return id && id !== own ? id : undefined;
    };
    if (found.length === 1) {
      const id = elementOf(found[0]);
      return { replacedByRoute: found[0], ...(id ? { replacedBy: id } : {}) };
    }
    return found.length > 1 ? { replacementCandidates: found } : {};
  };
  const movedTo = (symbol: string, from: string) =>
    options.changes
      ? declaredNowIn(symbol, from, {
          changes: options.changes,
          fileText: options.fileText,
          fileSymbols,
          ...(options.holdsFile ? { holdsBase: (file: string) => options.holdsFile!(file, "base") } : {}),
        })
      : [];
  const out: CandidateDelete[] = [];
  for (const e of index.live) {
    if (!inLayers(e.layer, layers)) continue;
    const locations = codeLocations(e);
    if (!locations.length) continue;
    // A matched element is still in the code somewhere: only a location the range moved or deleted is listed (#2317).
    const isMatched = matched.has(e.id);
    if (isMatched && !(options.changes && locations.length > 1)) continue;
    const gone: Array<Omit<CandidateDelete, "id" | "layer" | "type">> = [];
    /** The ones the range is seen to have moved or deleted: listed though the element's others are there. */
    const left: typeof gone = [];
    const others: Array<{ file: string; symbol?: string }> = [];
    let present = isMatched;
    const quoted: Array<{ file: string; symbol: string }> = [];
    // A test element's title in a JS/TS test file whose every suite and case was read; only an
    // extracted element's, as a hand-written symbol may be prose that names no title.
    const titled = e.layer === "testing" && e.sourceReference?.provenance === "extracted" ? testFiles : undefined;
    for (const loc of locations) {
      const verdict = judgeLocation(loc, options, fileSymbols, routes, addAt, titled, suiteTitles, e, replacements, (symbol) => {
          if (!quoted.some((q) => q.file === loc.file && q.symbol === symbol)) quoted.push({ file: loc.file, symbol });
        }, () => {
          outside.unjudged.push({ id: e.id, layer: e.layer, type: e.type, file: loc.file, ...(loc.symbol ? { symbol: loc.symbol } : {}) });
        }, movedTo);
      if (verdict) {
        gone.push(verdict);
        if (verdict.evidence === "file-deleted" || verdict.evidence === "file-renamed" || verdict.baseChecked || verdict.movedTo) left.push(verdict);
      } else {
        present = true;
        others.push({ file: loc.file, ...(loc.symbol ? { symbol: loc.symbol } : {}) });
      }
    }
    // One entry per sketch, with every location that quotes its title (#2609), not one per location.
    if (quoted.length) outside.toCheck.push({ id: e.id, layer: e.layer, type: e.type, locations: quoted, why: "title-still-quoted", detail: sketchToCheckDetail(e.id, quoted) });
    const kind = { id: e.id, layer: e.layer, type: e.type };
    if (gone.length && !present) out.push({ ...kind, ...allOf(gone) });
    else if (left.length && others.length) {
      const entry = allOf(left);
      const there = others.map(at).join(", ");
      const removals = left.map((l) => `removeSourceLocation {file: "${l.file}"${l.symbol ? `, symbol: "${l.symbol}"` : ""}}`).join(", then ");
      out.push({
        ...kind,
        ...entry,
        otherLocations: others,
        detail: `${asSentence(entry.detail)} The element's other location${others.length === 1 ? "" : "s"} ${there} ${others.length === 1 ? "is" : "are"} not found gone (otherLocations): if the element stands, remove or replace what is gone (model_update ${e.id} with ${removals}), or name its id in acceptDeletes to delete it.`,
      });
    } else if (isMatched) continue;
    // With a range, code in files it didn't touch is not judged: counted, so the run says so.
    else if (options.changes && locations.every((l) => !options.changes!.changed.has(l.file) && !options.changes!.deleted.has(l.file))) outside.count++;
  }
  renamedTestEvidence(out, extraction, index, options);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * A test sketch whose title its file no longer has, beside a test in that file (at its new path, after
 * a rename) whose title no element names, is probably that test renamed (#2057, #2107): the titles
 * the one matcher offers ({@link renamedTitleCandidates}) go on the candidate delete as `renamedTo`,
 * so the agent updates the sketch's source symbol rather than deleting it and adding the test again.
 * Evidence, never a match: `acceptDeletes` with `all` leaves such a delete out.
 */
function renamedTestEvidence(out: CandidateDelete[], extraction: ExtractionGraph, index: ExistingIndex, options: PlanOptions): void {
  const titlesByFile = extraction.testCaseTitles ?? {};
  const fileNow = (d: CandidateDelete) => (d.evidence === "file-renamed" ? (options.changes?.deleted.get(d.file) ?? null) : d.file);
  const sketches = out.filter(
    (d) => d.layer === "testing" && d.type === "testcasesketch" && !!d.symbol && (d.evidence === "symbol-missing" || d.evidence === "file-renamed") && !!fileNow(d)
  );
  const missingIn = new Map<string, number>();
  for (const d of sketches) missingIn.set(fileNow(d)!, (missingIn.get(fileNow(d)!) ?? 0) + 1);
  for (const d of sketches) {
    const file = fileNow(d)!;
    const titles = titlesByFile[file];
    if (!titles?.length || titles.includes(d.symbol!)) continue;
    const unpaired = titles.filter((t) => index.matcher.bySymbol(file, t).length === 0);
    const found = renamedTitleCandidates(d.symbol!, unpaired, { onlyMissing: missingIn.get(file) === 1 });
    if (!found.length) continue;
    d.renamedTo = found.map((c) => ({ file, symbol: c.title, why: c.why }));
    const first = found[0];
    d.detail +=
      ` ${file} has a test no element names that may be this one renamed (renamedTo: ${found.map((c) => `"${c.title}"`).join(", ")}${first.why === "only-unpaired" ? ", the only such test in the file" : ""}): ` +
      `if it is, update the sketch (model_update ${d.id} with sourceFile ${file} and sourceSymbol "${first.title}") rather than delete it; acceptDeletes with all leaves it out, so name its id to delete it anyway.`;
  }
}

/**
 * Why a source location is gone, or null when it is there (or outside the run's scope).
 * `titledFiles`: test files whose test titles were all read, where a title symbol (prose, such as
 * `Model > loads layers`) can be checked against the file's symbols. `suiteTitles`: each such file's
 * `describe` titles, so a sketch named for one is as gone as one named for nothing: no test has that
 * title, a sketch is one test case (#1589).
 */
function judgeLocation(
  loc: { file: string; symbol?: string },
  options: PlanOptions,
  fileSymbols: Map<string, Set<string>>,
  routes: Set<string>,
  addAt: Map<string, string>,
  titledFiles?: Set<string>,
  suiteTitles?: Map<string, Set<string>>,
  element?: GraphElement,
  replacements?: (oldRoute: string, ownId: string) => Partial<CandidateDelete>,
  /** Called with the symbol of a test sketch left unjudged because its file still quotes the title (#2600). */
  titleQuoted?: (symbol: string) => void,
  /** Called when the saved run the plan is made from doesn't hold what judging the location needs (#2670). */
  notHeld?: () => void,
  /** The range's files, other than `from`, that declare the symbol now and did not at the base (#2381). */
  movedTo?: (symbol: string, from: string) => string[]
): Omit<CandidateDelete, "id" | "layer" | "type"> | null {
  const base = { file: loc.file, ...(loc.symbol ? { symbol: loc.symbol } : {}) };
  const changes = options.changes;
  /** What a location that is gone adds when another file of the range declares its symbol now. */
  const movedOn = (detail: string): { detail: string; movedTo?: Array<{ file: string }> } => {
    const to = loc.symbol ? (movedTo?.(loc.symbol, loc.file) ?? []) : [];
    if (!to.length) return { detail };
    return {
      detail: `${detail}. ${to.join(", ")} declares ${loc.symbol} now (movedTo): if the element's code moved there, update its location (model_update) rather than delete it`,
      movedTo: to.map((file) => ({ file })),
    };
  };
  if (changes) {
    if (changes.deleted.has(loc.file)) {
      const to = changes.deleted.get(loc.file);
      if (to) {
        const replacedBy = loc.symbol ? addAt.get(`${to}#${loc.symbol}`) : undefined;
        return { ...base, evidence: "file-renamed", detail: `${loc.file} was renamed to ${to} in the range`, ...(replacedBy ? { replacedBy } : {}) };
      }
      return { ...base, evidence: "file-deleted", ...movedOn(`${loc.file} was deleted in the range`) };
    }
    if (!changes.changed.has(loc.file)) return null;
  }
  const askedRoute = loc.symbol ? routeKey(loc.symbol) : null;
  if (options.holdsFile && (loc.symbol || !changes) && !(askedRoute && routes.has(askedRoute)) && !options.holdsFile(loc.file, loc.symbol ? "symbols" : "exists")) {
    notHeld?.();
    return null;
  }
  if (!changes && !options.fileExists(loc.file)) {
    return { ...base, evidence: "file-missing", detail: `${loc.file} does not exist in the codebase` };
  }
  // Verify's own checks of what extraction makes no element from, so a reconcile proposes what verify
  // reports (#1557): a dependency the manifest no longer lists, and an operation an API description
  // no longer declares. Evidence for the agent, who decides.
  if (element) {
    if (element.layer === "technology" && element.type === "systemsoftware" && DEPENDENCY_MANIFEST_FILE.test(loc.file)) {
      if (manifestLists(loc.file, options.fileText?.(loc.file), loc.symbol) !== false) return null;
      return { ...base, evidence: "symbol-missing", detail: `${loc.file} doesn't list ${loc.symbol} any more` };
    }
    const declared = declaredRouteOf(element, loc, routes);
    if (declared) return { ...base, evidence: "symbol-missing", detail: `the API description ${loc.file} doesn't declare ${declared} any more` };
  }
  if (!loc.symbol) return null;
  // A sketch named for a describe block (its title is the suite's, with no test of that title).
  if (titledFiles?.has(loc.file) && hasSymbol(suiteTitles?.get(loc.file), loc.symbol)) {
    return { ...base, evidence: "symbol-missing", detail: `${loc.file} has a describe block titled ${loc.symbol}, but no test (it / test) with that title: a sketch is one test case` };
  }
  const route = routeKey(loc.symbol);
  if (route) {
    if (routes.has(route)) return null;
    const replacement = element ? (replacements?.(route, element.id) ?? {}) : {};
    const hint = replacement.replacedByRoute
      ? `; the code has ${replacement.replacedByRoute}, which is it with segments added: if it is the same operation, move this element's relationships onto the element for it before deleting`
      : replacement.replacementCandidates
        ? `; the code has routes that are it with segments added (${replacement.replacementCandidates.join(", ")}): if one is the same operation, move this element's relationships onto its element before deleting`
        : "";
    return { ...base, evidence: "symbol-missing", detail: `the code has no route ${loc.symbol}${hint}`, ...replacement };
  }
  // Only a name the code could declare can be checked; prose ("the layout loop") can't, except a
  // test title in a test file whose titles were all read.
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(loc.symbol)) {
    if (!titledFiles?.has(loc.file) || hasSymbol(fileSymbols.get(loc.file), loc.symbol)) return null;
    // The file still quotes the title, and no test it reads has it: a test the reader couldn't make a
    // case of (a callback it doesn't know the shape of) is not a test that is gone. Not judged: the
    // title is there for the agent to check (#2592).
    if (titleStillQuoted(options.fileText?.(loc.file), loc.symbol, fileSymbols.get(loc.file))) {
      titleQuoted?.(loc.symbol);
      return null;
    }
    return { ...base, evidence: "symbol-missing", detail: `${loc.file} has no test titled ${loc.symbol}` };
  }
  const symbols = fileSymbols.get(loc.file);
  if (hasSymbol(symbols, loc.symbol)) return null;
  const last = loc.symbol.split(".").pop()!.replace(/\$/g, "\\$");
  const names = (text: string) => new RegExp(`(^|[^\\w$])${last}($|[^\\w$])`).test(text);
  const text = options.fileText?.(loc.file) ?? null;
  /** The text still has the name: an import, a re-export or a mention, unless it declares it. */
  const named = text !== null && names(text);
  if (text === null) {
    if (!symbols) return null; // not a file the analyzer reads symbols from, and unreadable
  } else if (named && (!changes?.fileAtBase || fileDeclares(loc.file, text, loc.symbol, "any") || !movedTo?.(loc.symbol, loc.file).length)) return null;
  // With a range: gone in the range only if the file had it at the base.
  if (changes?.fileAtBase) {
    // A file renamed in the range had its old path at the base.
    const oldPath = [...changes.deleted].find(([, to]) => to === loc.file)?.[0];
    if (options.holdsFile && !options.holdsFile(oldPath ?? loc.file, "base")) {
      notHeld?.();
      return null;
    }
    const before = changes.fileAtBase(oldPath ?? loc.file);
    // A file that only names the symbol now moved it when it declared it at the base (#2381).
    // The range added the file, so its start can't show the reference was wrong: a symbol another file newly declares left this one within the range (#2797).
    if (before === null && movedTo?.(loc.symbol, loc.file).length) {
      return {
        ...base,
        evidence: "symbol-missing",
        ...movedOn(`${loc.file} ${named ? `only names ${loc.symbol} now` : `has no ${loc.symbol} (not among its symbols, and the name is not in the file)`}, and the range added the file`),
      };
    }
    if (named) {
      if (!before || !fileDeclares(loc.file, before, loc.symbol, "any")) return null;
      return { ...base, evidence: "symbol-missing", baseChecked: true, ...movedOn(`${loc.file} declared ${loc.symbol} at the start of the range and only names it now (an import, a re-export or a mention)`) };
    }
    if (before === undefined) {
      return { ...base, evidence: "symbol-missing", detail: `${loc.file} has no ${loc.symbol} (not among its symbols, and the name is not in the file); its text at the start of the range couldn't be read` };
    }
    if (before === null || !names(before)) {
      return {
        ...base,
        evidence: "reference-never-matched",
        detail:
          `The model's reference to ${loc.symbol} matches nothing in ${loc.file}, ` +
          (before === null
            ? "and no file the range changed newly declares it. The range added the file, so its start can't show whether the reference was ever right"
            : "and the file didn't have it either at the start of the range: the range didn't remove it, the reference was wrong before it"),
      };
    }
    return { ...base, evidence: "symbol-missing", baseChecked: true, ...movedOn(`${loc.file} had ${loc.symbol} at the start of the range and doesn't now (not among its symbols, and the name is not in the file)`) };
  }
  return { ...base, evidence: "symbol-missing", detail: `${loc.file} has no ${loc.symbol} (not among its symbols, and the name is not in the file)` };
}

/**
 * For an api operation sourced to an API description (YAML or JSON) by something other than its
 * route (`paths./owners.get`): its `METHOD /path` when no route in the graph is that, else null.
 * The description's routes are among the graph's (CBM reads them from the OpenAPI file), so a
 * missing one means the description no longer declares it. A path item, the info block or the
 * document element isn't an operation and is never judged here (#1556).
 */
function declaredRouteOf(element: GraphElement, loc: { file: string; symbol?: string }, routes: Set<string>): string | null {
  if (element.layer !== "api" || element.type !== "operation" || !/\.(ya?ml|json)$/i.test(loc.file)) return null;
  if (loc.symbol && routeKey(loc.symbol)) return null; // judged as a route below
  const method = element.attributes?.http_method;
  const path = element.attributes?.http_path;
  if (typeof method !== "string" || typeof path !== "string") return null;
  const key = `${method.toUpperCase()} ${normPath(path)}`;
  return routes.has(key) ? null : `${method.toUpperCase()} ${path}`;
}

/**
 * The served routes that look like `old` with segments added: same method, every segment of `old` in
 * order among theirs (the last one too), more segments than `old` has. Only the ones with the fewest
 * added segments are returned, so `/proposals` is a closer match for `/projects/{}/proposals` than for
 * `/projects/{}/checkouts/{}/proposals`. Evidence for a candidate delete, never a decision (#1559).
 */
export function scopedReplacements(old: string, served: readonly string[]): string[] {
  const split = (key: string) => {
    const at = key.indexOf(" ");
    return { method: key.slice(0, at), segments: key.slice(at + 1).split("/").filter(Boolean) };
  };
  const from = split(old);
  const found: Array<{ key: string; extra: number }> = [];
  for (const spelling of new Set(served)) {
    const key = routeKey(spelling);
    if (!key || key === old) continue;
    const to = split(key);
    if (to.method !== from.method || to.segments.length <= from.segments.length || !from.segments.length) continue;
    if (to.segments[to.segments.length - 1] !== from.segments[from.segments.length - 1]) continue;
    let next = 0;
    for (const segment of to.segments) if (next < from.segments.length && segment === from.segments[next]) next++;
    if (next === from.segments.length) found.push({ key, extra: to.segments.length - from.segments.length });
  }
  const least = Math.min(...found.map((f) => f.extra));
  return [...new Set(found.filter((f) => f.extra === least).map((f) => f.key))].sort();
}

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

export interface RelationshipPlan {
  relationships: PlannedRelationship[];
  /** Mapped edges whose relationship the model (or the changeset) already has. */
  alreadyPresent: number;
  /** Those relationships, with {@link PlanRelationshipsOptions.includePresent}. */
  present?: PlannedRelationship[];
  /**
   * Test cases this run has an element for that test nothing: no call into an element, no element
   * they already test, and no source file their file is named after. By test file, most first.
   */
  unwiredTests: Array<{ file: string; cases: number; candidates?: string[] }>;
  /**
   * Elements that test files reach by call but that are shared helpers (called from several test
   * files none of which is named after them): no `tests` link is suggested for them, they are not
   * the subject, except from a case whose title names one. By files reached, most first.
   */
  sharedTestHelpers: Array<{ id: string; files: number }>;
  /**
   * Call edges between two elements left out because CBM resolved them by name with low confidence
   * and nothing corroborates them (src/analyzers/call-evidence.ts), in the layers asked for. A pair
   * the model already has is not left out: it counts in `alreadyPresent` (and is in `present` with
   * includePresent).
   */
  weakCalls: number;
  /** Those weak pairs (all of them, so `weakCalls` is their count): hints for the agent to check, not staged. */
  weakCallPairs: WeakCallPair[];
  /**
   * Calls from an element's code to code no element names and no element contains (not its class or
   * module, nor an element sourced at its whole file). No link is suggested for them: they are listed
   * so the agent decides what to model. Most calls first.
   */
  unmodelledCalls: UnmodelledCall[];
  /** The callees of `unmodelledCalls` that no changed symbol (`seeds`) makes a call to or is: listed last. Empty without seeds. */
  unmodelledUntouched: Set<string>;
  /** Uses left out of `unmodelledCalls`: only a variable's name, or a name of one or two letters, matched them. */
  unmodelledNameMatches: number;
  /**
   * Private helpers with no element whose calls are no link for these callers, and why ({@link callsThroughHelpers}): the elements the
   * calls reach, and the callees in other files no element names.
   */
  helperCallsLeftOut: Array<{ helper: string; why: "shared" | "deep"; callers: string[]; callerCount: number; reaches: string[]; unmodelled?: string[] }>;
}

/** A callee no element names, with the elements whose code calls it. */
export interface UnmodelledCall {
  /** The callee, without the project prefix. */
  callee: string;
  file: string;
  /** How many calls the index has to it. */
  calls: number;
  /** How many of them the index matched by the callee's name alone, with no import of the callee's file that it resolved: they may reach a namesake (#2430). */
  nameOnlyCalls?: number;
  /** The elements that call it (up to {@link MAX_UNMODELLED_CALLERS}). */
  callers: string[];
  /** How many elements call it. */
  callerCount: number;
}

/** Callers listed per {@link UnmodelledCall}. */
export const MAX_UNMODELLED_CALLERS = 5;

/**
 * Why a call-graph link is a hint and not staged: `name-matched` is a call the index resolved by
 * name with low confidence and nothing corroborating it, or an assignment to a variable of the caller's own that the index
 * read as a write to a member, or to another file's symbol, of that name (#2823); `member-of-unreferenced-class` is a
 * name-resolved edge onto a member of a class the caller's file never imports, calls or names (a
 * local `P()` or a dict key `"pts"` read as `Xform.pts`).
 */
export type WeakCallReason = "name-matched" | "member-of-unreferenced-class";

export interface WeakCallPair extends PlannedRelationship {
  reason: WeakCallReason;
}

/**
 * The edge a `tests` link has when no call gave it: the test file is named after a source file
 * (`uiStore.spec.ts` after `uiStore.ts`), so its cases test the element that owns that file. An
 * inference from the name, marked as such by this edge on the staged relationship's origin.
 */
export const INFERRED_TEST_EDGE = "TEST_FILE_NAME";

/**
 * The edge a `tests` link has when the test's calls reached only symbols no element stands for (a
 * rule rejected them): the link goes to the element that owns the file the rejected symbol is in,
 * or, when that file has no owner, to the elements the rejected symbol itself calls (#1443).
 */
export const INFERRED_TEST_CALL_EDGE = "TEST_CALL_VIA_REJECTED";

/** A call a modelled function makes through a private helper of its file that is no element (#2387). */
export const HELPER_CALL_EDGE = "CALL_VIA_HELPER";

/** A helper called from at least this many test files, none named after it, is not any one test's subject (#1412). */
export const SHARED_TEST_HELPER_FILES = 3;
/** A rejected symbol that reaches more elements than this is not followed: the case is listed with them as candidates. */
const MAX_FOLLOWED_SUBJECTS = 3;
const MAX_CANDIDATES = 5;

/**
 * The package or app a file belongs to: the folder under `packages/`, `apps/`, `libs/`, `services/`,
 * `modules/` or `plugins/` it is in, else the folder above a `test`, `tests`, `__tests__`, `spec`
 * or `e2e` folder (`packages/render/test/x.test.ts` is `packages/render`). Null when the file is in
 * none (a repository's single top-level test folder), which says nothing about its subject.
 */
export function packageOf(file: string): string | null {
  const f = file.replace(/\\/g, "/");
  const root = /^((?:[^/]+\/)*?(?:packages|apps|libs|services|modules|plugins)\/[^/]+)\//.exec(f);
  if (root) return root[1];
  const parts = f.split("/").slice(0, -1);
  const at = parts.findIndex((seg) => /^(?:__tests__|tests?|spec|e2e)$/.test(seg));
  return at > 0 ? parts.slice(0, at).join("/") : null;
}

/**
 * The source-file stem a test file is named after: `uiStore.spec.ts` and `uiStore.test.tsx` are
 * `uiStore`; `test_orders.py` and `orders_test.go` are `orders`; `OwnerTests.java` is `Owner`. Null
 * when the name follows none of these.
 */
export function testedStem(file: string): string | null {
  const base = path.posix.basename(file);
  const m =
    /^(.+)\.(?:test|spec)\.[cm]?[jt]sx?$/.exec(base) ??
    /^test_(.+)\.py$/.exec(base) ??
    /^(.+)_test\.(?:py|go)$/.exec(base) ??
    /^(.+?)Tests?\.(?:java|kt|cs)$/.exec(base) ??
    /^(.+)_spec\.rb$/.exec(base) ??
    /^(.+)Spec\.(?:kt|groovy|scala)$/.exec(base);
  return m ? m[1] : null;
}

/**
 * Whether a suggested link rests on code the range changed (#1640, #1674): one of its call or usage
 * sites has a changed symbol (a detect_changes seed) at either end, or, for a file-level edge such
 * as an import, both files are changed; a link inferred from a test file's name needs that file
 * changed. A link between untouched symbols that only share a changed file is not the range's.
 * Without the analyzer's seeds nothing says which symbols changed, so every link counts.
 */
export function linkTouchesRange(r: Pick<PlannedRelationship, "evidence">, changes: Pick<CodeChanges, "seeds" | "changed">): boolean {
  const seeds = changes.seeds;
  if (!seeds) return true;
  const ev = r.evidence;
  if (!ev) return true;
  if (!ev.sites.length) return !ev.sourceFiles?.length || ev.sourceFiles.some((f) => changes.changed.has(f));
  const fileLevel = ev.kind === "edge:IMPORTS";
  return ev.sites.some(
    (site) =>
      seeds.has(site.from) ||
      (!!site.writtenIn && seeds.has(site.writtenIn)) ||
      seeds.has(site.to) ||
      (fileLevel && !!site.fromFile && !!site.toFile && changes.changed.has(site.fromFile) && changes.changed.has(site.toFile))
  );
}

const LANGUAGE_FAMILIES: Record<string, string> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", mts: "js", cts: "js",
  py: "python", java: "jvm", kt: "jvm", scala: "jvm", groovy: "jvm", go: "go", rs: "rust", rb: "ruby", cs: "dotnet", php: "php",
};
/** Edges that are calls or reads of a symbol, which never cross from one language to another. */
const CALL_LIKE_EDGES: ReadonlySet<string> = new Set(["CALLS", "USAGE", "WRITES", "READS"]);

/** Key of a call between two symbols, as {@link weakCallKeys} holds it. */
const callKey = (from: string, to: string): string => `${from}\n${to}`;

/**
 * The calls the index resolved by name alone, with nothing to corroborate them (the call gate's
 * verdict, as the links' `name-matched`): from-symbol and to-symbol of each, for {@link impactedElements}.
 */
export function weakCallKeys(extraction: Pick<ExtractionGraph, "edges" | "config"> & { symbols?: ExtractionGraph["symbols"] }): Set<string> {
  const gate = extraction.config.callGate ?? null;
  const nested = nestedCallees(extraction.symbols ?? []);
  const out = new Set<string>();
  for (const e of extraction.edges) {
    if (callsNestedFromOutside(e, nested) || (gate && e.evidence && gate.edges.includes(e.type) && !callEdgeVerdict(e.evidence, gate).keep)) {
      out.add(callKey(e.from.qualifiedName, e.to.qualifiedName));
    }
  }
  return out;
}

/** The qualified names of the symbols declared inside another function: no other file can name them (#2478). */
function nestedCallees(symbols: ReadonlyArray<{ qualifiedName: string; triage?: { nested?: boolean } }>): ReadonlySet<string> {
  return new Set(symbols.filter((s) => s.triage?.nested).map((s) => s.qualifiedName));
}

/**
 * A call or read from another file onto a function declared inside a function (a callback passed as an option, a closure). Code outside
 * its file can't name it, so the index matched the call by the name alone (`console.error()` onto a nested `error` callback): the same as a
 * call the gate drops, listed with the weak calls and read as evidence of nothing else (#2478).
 */
function callsNestedFromOutside(e: ExtractedEdge, nested: ReadonlySet<string>): boolean {
  return CALL_LIKE_EDGES.has(e.type) && nested.has(e.to.qualifiedName) && !!e.from.file && !!e.to.file && e.from.file !== e.to.file;
}

/** The language family a source file is in (`ts`, `tsx` and `js` are one), or undefined for a file of no known one. */
export function languageFamily(file: string | null | undefined): string | undefined {
  if (!file) return undefined;
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  return LANGUAGE_FAMILIES[ext];
}

export interface PlanRelationshipsOptions {
  /** Also list the relationships the model already has (codebase_verify matches them). */
  includePresent?: boolean;
  /**
   * Also match a file-name `tests` link the model already has (codebase_verify; codebase_extract
   * proposes the link only while it is absent, so counting one it already wired would change what
   * it reports as already present, #1468).
   */
  matchInferredPresent?: boolean;
  /** The symbols decided not to be elements ({@link decisionKey}): what a private one calls is its modelled caller's. */
  notElements?: ReadonlySet<string>;
  /** The symbols a `since` range changed: their call sites are kept first among a link's {@link MAX_LINK_SITES}. */
  seeds?: ReadonlySet<string>;
  /** The symbols the range changed by their lines, when the analyzer gave no `seeds`: only for saying which unmodelled calls are the range's (#2726). */
  rangeSymbols?: ReadonlySet<string>;
  /** The files a `since` range renamed: an element still sourced at a file's old path is one of the new path's. */
  renames?: RenameMap;
}

/**
 * The relationships the edge mapping gives the mapped CBM edges between two elements, at least one
 * of them a symbol in scope; ends are the run's adds and matches (elements staged by hand from
 * cards included: they are matched by source file and symbol), or existing elements found by
 * their source reference. An end with no element of its own (a method of a class modelled as a
 * component) counts as the class or module it is in, when that is an element. `elements` are the
 * elements the plan keeps (adds after validation and every live existing element), by id, with
 * their `layer.type`.
 */
export function planRelationships(
  extraction: ExtractionGraph,
  existing: ChangesetGraph,
  elementOf: Map<string, string>,
  elements: Map<string, { layer: string; type: string }>,
  hasTriple: (id: string) => boolean,
  layers?: string[],
  options: PlanRelationshipsOptions = {}
): RelationshipPlan {
  const { project } = extraction;
  const renamed = options.renames ? { renames: options.renames } : {};
  const index = indexExisting(existing, renamed);
  // Where the model has an element's code, a file the range renamed at its new path.
  const locationsOf = (e: GraphElement) => elementLocations(e, renamed);
  const inScope = new Set(extraction.symbols.map((s) => s.qualifiedName));
  // The elements each file holds. A file is where an element was found, not an element, so an
  // edge whose end is a file (an import, a test-file link) attaches to the one element declared
  // there: this run's top-level declarations, else what the model already sources in the file.
  // A file that declares none, or several, takes no such edge.
  const add = (m: Map<string, Set<string>>, file: string, id: string) => (m.get(file) ?? m.set(file, new Set()).get(file)!).add(id);
  // An element whose code the model has in other files only is no element of this one (#2367).
  const elsewhere = (id: string, file: string): boolean => {
    const locations = index.byId.has(id) ? locationsOf(index.byId.get(id)!) : [];
    return locations.length > 0 && !locations.some((l) => l.file === file);
  };
  const declaredIn = new Map<string, Set<string>>();
  for (const s of extraction.symbols) {
    const id = elementOf.get(s.qualifiedName);
    const file = s.card.file_path;
    if (!id || !file || elsewhere(id, file) || s.card.parent_class || s.card.label === "Method" || parseRouteName(s.card.name)) continue;
    add(declaredIn, file, id);
  }
  const sourcedIn = new Map<string, Set<string>>();
  for (const e of index.live) for (const loc of locationsOf(e)) add(sourcedIn, loc.file, e.id);
  const soleElementOf = (file: string | null): string | undefined => {
    const here = file ? (declaredIn.get(file) ?? sourcedIn.get(file)) : undefined;
    return here?.size === 1 ? [...here][0] : undefined;
  };
  // The element that owns a file's other symbols (#1162, #1181): the one element sourced there,
  // else the one application-layer element (the implementation, as against a security, technology
  // or APM element that cites the same code), else among several the one named after the file.
  // A file whose elements are several of a kind (a function each) has no owner.
  const ownerCache = new Map<string, string | undefined>();
  const fileOwner = (file: string | null): string | undefined => {
    if (!file) return undefined;
    if (ownerCache.has(file)) return ownerCache.get(file);
    const here = [...new Set([...(declaredIn.get(file) ?? []), ...(sourcedIn.get(file) ?? [])])].filter((id) => elements.has(id));
    const owner = pickOwner(file, here);
    ownerCache.set(file, owner);
    return owner;
  };
  const pickOwner = (file: string, here: string[]): string | undefined => {
    const implementing = here.filter((id) => elements.get(id)!.layer === "application");
    const stem = toKebabCase(path.posix.basename(file).replace(/\.[^.]+$/, ""));
    const named = (ids: string[]) => ids.filter((id) => id.split(".").slice(2).join(".") === stem);
    const owner =
      here.length === 1
        ? here[0]
        : implementing.length === 1
          ? implementing[0]
          : named(implementing).length === 1
            ? named(implementing)[0]
            : !implementing.length && named(here).length === 1
              ? named(here)[0]
              : undefined;
    return owner;
  };
  // The element that stands for a whole file, the module: one sourced at the file with no symbol. A
  // symbol with no element of its own counts as this element and as no other element of its file: a
  // function or class that shares the file contains nothing of it (#2019).
  const wholeFile = new Map<string, Set<string>>();
  for (const e of index.live) for (const loc of locationsOf(e)) if (!loc.symbol) add(wholeFile, loc.file, e.id);
  const moduleOwner = (file: string | null): string | undefined => {
    const here = file ? [...(wholeFile.get(file) ?? [])].filter((id) => elements.has(id)) : [];
    return file && here.length ? pickOwner(file, here) : undefined;
  };
  const layerSet = layers?.length ? new Set(layers) : null;
  const mappings = new Map(extraction.config.edgeMappings.map((m) => [m.cbm_edge, m]));
  // What each file refers to (USAGE, IMPORTS or CALLS edges from any of its symbols). The index
  // resolves a call by its member's name, so MockMvc's `view().name(..)` can land on an entity's
  // `name`: a test's call is a call to a class only when the test's file refers to that class.
  // A call edge CBM resolved by name alone, with nothing to corroborate it, links nothing.
  const gate = extraction.config.callGate ?? null;
  // Resolved by name only: evidence with no type, import or scope strategy, or an edge the index
  // records no evidence for at all (WRITES, USAGE). A call with none (an older index) is kept as before.
  const nameResolved = (e: ExtractedEdge) => (e.evidence ? !SCOPE_RESOLVED.test(e.evidence.strategy ?? "") : !gate?.edges.includes(e.type));
  const nestedHere = nestedCallees(extraction.symbols);
  const weak = (e: ExtractedEdge) =>
    !!e.bareName || callsNestedFromOutside(e, nestedHere) || (!!gate && !!e.evidence && gate.edges.includes(e.type) && !callEdgeVerdict(e.evidence, gate).keep);
  const referencedIn = new Map<string, Set<string>>();
  // The files each file imports (IMPORTS joins two files: in TypeScript its end is the module, not
  // the class), so a file that imports the class's file is in scope of the class.
  const importsFiles = new Map<string, Set<string>>();
  for (const e of extraction.edges) {
    if (e.type === "IMPORTS" && e.from.file && e.to.file) {
      (importsFiles.get(e.from.file) ?? importsFiles.set(e.from.file, new Set()).get(e.from.file)!).add(e.to.file);
    }
    if (!REFERENCE_EDGES.has(e.type) || !e.from.file || weak(e)) continue;
    let refs = referencedIn.get(e.from.file);
    if (!refs) referencedIn.set(e.from.file, (refs = new Set()));
    refs.add(e.to.qualifiedName);
  }

  const symbolAt = new Map(extraction.symbols.map((s) => [s.qualifiedName, s] as const));
  const declarations = new Map<string, number>();
  const placeOf = (s: ExtractedSymbol) => `${s.card.file_path}#${sourceSymbolOf(s)}`;
  for (const s of extraction.symbols) declarations.set(placeOf(s), (declarations.get(placeOf(s)) ?? 0) + 1);
  // The elements a symbol is, the implementing one first: this run's add or match and every other element whose source names it
  // (a feature, a service and a function can all name one function, #2387). Two symbols of one name in a file can't be told
  // apart by an element's location: there only the run's own match counts.
  const direct = (qualifiedName: string, name: string, file: string | null): string[] => {
    const own = elementOf.get(qualifiedName);
    const s = symbolAt.get(qualifiedName);
    if (s && (own || !parseRouteName(name))) {
      const sole = s.card.file_path && declarations.get(placeOf(s)) === 1;
      const naming = sole ? elementsOf(index.matcher.bySymbol(s.card.file_path!, sourceSymbolOf(s))).map((e) => e.id) : [];
      return elementsNaming([...(own ? [own] : []), ...naming], elements);
    }
    if (own) return [own];
    if (inScope.has(qualifiedName)) return []; // a route in scope with no element
    const route = parseRouteName(name) ?? parseRouteName(qualifiedName);
    if (route) {
      const key = `${route.method} ${normPath(route.path)}`;
      const id = (index.matcher.byRouteAnyFile(key)[0] ?? index.matcher.byAttributes(key)[0])?.element.id;
      return id ? [id] : [];
    }
    return elementsNaming(allBySymbol(index, file, symbolSpellings(qualifiedName, name, project)).map((e) => e.id), elements);
  };
  // What a closure calls, the function it is written in calls. In a scoped run the caller can be in a file outside the scope.
  const callerFiles = extraction.callerFiles ?? { symbols: [], calls: [] };
  const outsideAt = new Map(callerFiles.symbols.map((s) => [s.qualifiedName, s] as const));
  const symbolOf = (qualifiedName: string) => symbolAt.get(qualifiedName) ?? outsideAt.get(qualifiedName);
  const writtenIn = callersByLine([...extraction.symbols, ...callerFiles.symbols], symbolOf, [...extraction.edges, ...callerFiles.calls]);
  // The symbols a test sketch stands for: a sketch is one case (#1642), so the calls of another case in
  // its file, a case no element stands for, are not its own and it is no owner of them.
  const symbolsOf = new Map<string, Set<string>>();
  for (const [qn, id] of elementOf) (symbolsOf.get(id) ?? symbolsOf.set(id, new Set()).get(id)!).add(qn);
  for (const e of index.live) {
    for (const loc of locationsOf(e)) if (loc.symbol) (symbolsOf.get(e.id) ?? symbolsOf.set(e.id, new Set()).get(e.id)!).add(loc.symbol);
  }
  const standsForOther = (owner: string, end: EdgeEnd): boolean => {
    if (elements.get(owner)?.layer !== "testing") return false;
    const symbols = symbolsOf.get(owner);
    if (!symbols?.size) return false;
    const spellings = new Set([end.qualifiedName, end.name, ...symbolSpellings(end.qualifiedName, end.name, project)]);
    return ![...symbols].some((s) => spellings.has(s));
  };
  // An edge end: its own element; for a file-joined edge, the one element its file declares; else,
  // for a symbol with no element of its own, the function (a closure that calls), class or module it is in; else the
  // element sourced at its whole file. A symbol nothing contains has no element here (an unmodelled call, when it is called).
  // Several elements naming the symbol are all given, the implementing one first.
  type Resolved = { id: string; rolledUp?: string; viaFile?: "module" | "owner" };
  // The elements what contains a symbol is (its class): a file's qualified name can be another file's symbol's, and what contains a
  // symbol is in the symbol's file (#2367).
  const containerOf = (qualifiedName: string, file: string | null): Resolved[] => {
    const parent = qualifiedName.slice(0, Math.max(0, qualifiedName.lastIndexOf(".")));
    const parentFile = symbolOf(parent)?.card.file_path;
    if (!parent || parent === project || (parentFile && file && parentFile !== file)) return [];
    return direct(parent, parent.slice(parent.lastIndexOf(".") + 1), file).map((id) => ({ id, rolledUp: parent }));
  };
  const resolve = (end: EdgeEnd, fileJoined: boolean, as: "callee" | "tested" = "callee", caller: { own: boolean; around: ExtractedSymbol[] } = { own: true, around: [] }): Resolved[] => {
    const own = caller.own ? direct(end.qualifiedName, end.name, end.file) : [];
    if (own.length) return own.map((id) => ({ id }));
    if (fileJoined) {
      const id = soleElementOf(end.file);
      return id ? [{ id }] : [];
    }
    if (parseRouteName(end.name)) return [];
    for (const { qualifiedName, card } of caller.around) {
      const ids = direct(qualifiedName, card.name, card.file_path);
      if (ids.length) return ids.map((id) => ({ id, rolledUp: qualifiedName }));
      const holder = card.label === "Method" ? containerOf(qualifiedName, card.file_path) : [];
      if (holder.length) return holder;
    }
    const container = containerOf(end.qualifiedName, end.file);
    if (container.length) return container;
    // Else the element that stands for its whole file. Another symbol's element that shares the file
    // is not it: a call to a helper no element names is not a call to the function next to it (#2019).
    const module = moduleOwner(end.file);
    if (module) return standsForOther(module, end) ? [] : [{ id: module, viaFile: "module" }];
    // A test's call into code no element stands for counts as a test of the element that owns the file
    // (#1162): a deliberate inference, marked as inferred on the link, that only a test's call makes.
    const owner = as === "tested" ? fileOwner(end.file) : undefined;
    return owner && !standsForOther(owner, end) ? [{ id: owner, viaFile: "owner" }] : [];
  };
  // The elements a call's caller is: a call that is not on the named symbol's lines is another function's.
  const callerElements = (edge: ExtractedEdge, fileJoined = false) => resolve(edge.from, fileJoined, "callee", CALL_LIKE_EDGES.has(edge.type) ? writtenIn(edge) : undefined);

  type Found = { sourceId: string; destinationId: string; relationship: EdgeRelationship; edge: string; reason?: WeakCallReason; via?: ExtractedEdge; rolledUp?: boolean; rolledEnds?: RolledUpEnd[]; inferredFrom?: string; site?: LinkSite; helper?: HelperCall<ExtractedEdge, Resolved> };
  const found: Found[] = [];
  const weakPairs = new Map<string, Found>();
  // What a symbol calls, for the test calls that reach a symbol no element stands for (#1443).
  const callsFrom = new Map<string, ExtractedEdge[]>();
  for (const e of extraction.edges) {
    if (!mappings.has(e.type) || e.from.file == null) continue;
    (callsFrom.get(e.from.qualifiedName) ?? callsFrom.set(e.from.qualifiedName, []).get(e.from.qualifiedName)!).push(e);
  }
  // Candidate subjects per test file, for the cases left unwired (work for the agent to check).
  const candidatesOf = new Map<string, Set<string>>();
  const candidate = (file: string | null | undefined, id: string | undefined) => {
    if (file && id) (candidatesOf.get(file) ?? candidatesOf.set(file, new Set()).get(file)!).add(id);
  };
  // The class a member's qualified name sits under, when its parent is a class (#1665): the symbol
  // table says so for a symbol it holds, else the parent's name is a type's (Rule, not rule).
  const labelOf = new Map(extraction.symbols.map((s) => [s.qualifiedName, s.card.label] as const));
  const CLASS_LABELS: ReadonlySet<string> = new Set(["Class", "Interface", "Type", "Enum", "Struct", "Trait"]);
  const classOfMember = (qualifiedName: string): string | undefined => {
    const cut = qualifiedName.lastIndexOf(".");
    const parent = cut > 0 ? qualifiedName.slice(0, cut) : "";
    if (!parent || parent === project) return undefined;
    const label = labelOf.get(parent);
    if (label) return CLASS_LABELS.has(label) ? parent : undefined;
    return /^[A-Z]/.test(parent.slice(parent.lastIndexOf(".") + 1)) ? parent : undefined;
  };
  // What a rolled-up end counts as, for the link's evidence.
  const rolledEndOf = (end: EdgeEnd, r: Resolved, file: string | null): RolledUpEnd | undefined => {
    if (r.rolledUp) return { symbol: shortQualifiedName(end.qualifiedName, project), element: r.id, as: "container", in: shortQualifiedName(r.rolledUp, project) };
    if (r.viaFile) return { symbol: shortQualifiedName(end.qualifiedName, project), element: r.id, as: r.viaFile === "module" ? "file" : "file-owner", in: file ?? "" };
    return undefined;
  };
  // Calls to code no element names and none contains: listed, never linked.
  let unmodelledNameMatches = 0;
  const unmodelled = new Map<string, { file: string; calls: number; nameOnlyCalls: number; callers: Set<string>; inRange: boolean }>();
  const consider = (edge: ExtractedEdge, m: (typeof extraction.config.edgeMappings)[number], ra: Resolved, rb: Resolved, inferred: boolean, helper?: HelperCall<ExtractedEdge, Resolved>): boolean => {
    // The index sometimes resolves a call to a same-named symbol in another language (a TypeScript call landing on
    // a Python fixture): no call crosses languages, so it is no evidence (#1642).
    if (languageFamily(edge.from.file) && languageFamily(edge.to.file) && languageFamily(edge.from.file) !== languageFamily(edge.to.file) && CALL_LIKE_EDGES.has(edge.type)) return true;
    const isWeak = weak(edge);
    // A member rolled up to its class says nothing about that class's own members.
    if (ra.rolledUp && edge.to.qualifiedName.startsWith(ra.rolledUp + ".")) return true;
    if (rb.rolledUp && edge.from.qualifiedName.startsWith(rb.rolledUp + ".")) return true;
    // Two symbols of one file that both count as its owner say nothing about the owner.
    if (ra.viaFile && rb.viaFile && edge.from.file === edge.to.file) return true;
    const a = ra.id;
    let b = rb.id;
    if (a === b) return true;
    const ea = elements.get(a);
    let eb = elements.get(b);
    if (!ea || !eb) return false;
    // A test's call into code that a cross-cutting element (security, technology, APM) cites is a
    // test of the element that implements that code, when the file has one (#1181).
    if (ea.layer === "testing" && ABOUT_LAYERS.has(eb.layer)) {
      const owner = fileOwner(edge.to.file);
      const implementation = owner ? elements.get(owner) : undefined;
      if (owner && implementation && implementation.layer === "application" && owner !== a) {
        b = owner;
        eb = implementation;
      }
    }
    // A call, read or write of a member (a field or method) of a class the caller's file never
    // refers to, that the index resolved by name only, is the index matching a name, not the
    // caller using that class (a local `P()` or a dict key `"pts"` landing on `Xform.pts`). An edge
    // the analyzer resolved through types or imports (`lsp_*`, `import_map`, `same_module`) is
    // believed; so is one inside the class's own file. A test's call is held to it whatever the
    // strategy (the index matches `view().name(..)` to an entity's `name`). The rest is listed for
    // the agent to check.
    // A member with no element of its own whose class has none either lands on the one element its
    // file has (viaFile): that element stands for the file, not for the class the member is in (#1665),
    // so the same guard holds for it.
    const memberClass = rb.rolledUp ?? (rb.viaFile ? classOfMember(edge.to.qualifiedName) : undefined);
    const unreferencedMember =
      !inferred &&
      !!memberClass &&
      edge.from.file !== edge.to.file &&
      (ea.layer === "testing" || nameResolved(edge)) &&
      !(edge.from.file && (refersToClass(referencedIn.get(edge.from.file), memberClass) || (edge.to.file && importsFiles.get(edge.from.file)?.has(edge.to.file))));
    const rel = relationshipFor(m, `${ea.layer}.${ea.type}`, `${eb.layer}.${eb.type}`, hasTriple, edge.evidence?.strategy ? { strategy: edge.evidence.strategy } : undefined);
    if (!rel) return false;
    const [sourceId, destinationId] = rel.inverted ? [b, a] : [a, b];
    // A test that reached its subject only through code no element stands for: marked as inferred.
    const label = inferred || (ea.layer === "testing" && rb.viaFile && rel.predicate === "tests") ? INFERRED_TEST_CALL_EDGE : helper ? HELPER_CALL_EDGE : edge.type;
    if (isWeak || unreferencedMember) {
      const key = `${sourceId}|${rel.id}|${destinationId}`;
      if (!weakPairs.has(key)) {
        weakPairs.set(key, { sourceId, destinationId, relationship: rel, edge: edge.type, reason: isWeak ? "name-matched" : "member-of-unreferenced-class" });
      }
      return true;
    }
    const rolledEnds = [rolledEndOf((helper?.into ?? edge).from, ra, edge.from.file), rolledEndOf(edge.to, rb, edge.to.file)].filter((x): x is RolledUpEnd => !!x);
    found.push({ sourceId, destinationId, relationship: rel, edge: label, via: edge, ...(rolledEnds.length ? { rolledUp: true, rolledEnds } : {}), ...(helper ? { helper } : {}) });
    return true;
  };
  // The first pair of the two ends' elements the catalog links, the implementing elements first: one call is one link. A call
  // from an element's code into its own says nothing of the elements that stand for either end less directly.
  const considerFirst = (edge: ExtractedEdge, m: (typeof extraction.config.edgeMappings)[number], as: Resolved[], bs: Resolved[], inferred: boolean, helper?: HelperCall<ExtractedEdge, Resolved>) => {
    const rank = (r: Resolved) => (elements.has(r.id) ? standing(elements.get(r.id)!) : Infinity);
    let within: [number, number] = [Infinity, Infinity];
    for (const ra of as) for (const rb of bs) if (ra.id === rb.id) within = [Math.min(within[0], rank(ra)), Math.min(within[1], rank(rb))];
    for (const ra of as) for (const rb of bs) if (ra.id !== rb.id && rank(ra) <= within[0] && rank(rb) <= within[1] && consider(edge, m, ra, rb, inferred, helper)) return;
  };
  // A use of code in another file of the project. A builtin (`<python-builtins>`) is no code of it, a call within one file is the
  // file's own code, and a call the index matched by name, or across languages, is not evidence of a call at all.
  const usesOtherFile = (edge: ExtractedEdge): boolean => {
    const file = edge.to.file;
    if (!file || file.startsWith("<") || file === edge.from.file || !CALL_LIKE_EDGES.has(edge.type) || parseRouteName(edge.to.name) || weak(edge)) return false;
    return !languageFamily(edge.from.file) || !languageFamily(file) || languageFamily(edge.from.file) === languageFamily(file);
  };
  // Matched by the callee's name alone, from a file the imports don't tie to the callee's: it may be a namesake (#2430).
  const byNameOnly = (edge: ExtractedEdge) => nameResolved(edge) && !edge.imported && !resolvedToDefinition(edge.evidence?.strategy ?? "");
  // A read or write so matched is a variable that shares the name, and one or two letters match anything: no call (#2387).
  const isNamesake = (edge: ExtractedEdge) => byNameOnly(edge) && (edge.type !== "CALLS" || edge.to.name.length <= 2);
  const noteUnmodelled = (edge: ExtractedEdge, ra: Resolved, fileJoined: boolean, counted = false) => {
    const caller = elements.get(ra.id);
    // A test's call is the test's business.
    if (fileJoined || !caller || caller.layer === "testing" || !usesOtherFile(edge)) return;
    if (layerSet && !layerSet.has(caller.layer)) return;
    const nameOnly = byNameOnly(edge);
    if (isNamesake(edge)) {
      if (!counted) unmodelledNameMatches++;
      return;
    }
    const seen = unmodelled.get(edge.to.qualifiedName) ?? unmodelled.set(edge.to.qualifiedName, { file: edge.to.file!, calls: 0, nameOnlyCalls: 0, callers: new Set(), inRange: false }).get(edge.to.qualifiedName)!;
    if (!counted) seen.calls++;
    if (nameOnly && !counted) seen.nameOnlyCalls++;
    seen.callers.add(ra.id);
    const inRange = options.seeds ?? options.rangeSymbols;
    seen.inRange ||= !inRange || inRange.has(edge.from.qualifiedName) || inRange.has(edge.to.qualifiedName);
  };
  for (const edge of extraction.edges) {
    const m = mappings.get(edge.type);
    if (!m) continue;
    const fileJoined = FILE_JOINED_EDGES.has(edge.type);
    const as = callerElements(edge, fileJoined);
    if (!as.length) continue;
    const testing = elements.get(as[0].id)?.layer === "testing";
    const bs = resolve(edge.to, fileJoined, testing ? "tested" : "callee");
    if (bs.length) {
      considerFirst(edge, m, as, bs, false);
      continue;
    }
    noteUnmodelled(edge, as[0], fileJoined);
    // A test whose call reaches a symbol no element stands for, in a file with no owner: follow
    // the symbol's own calls to the elements they reach (one hop), when they are few (#1443).
    if (!testing || fileJoined || weak(edge)) continue;
    const reached = new Map<string, Resolved[]>();
    for (const onward of callsFrom.get(edge.to.qualifiedName) ?? []) {
      const next = resolve(onward.to, FILE_JOINED_EDGES.has(onward.type), "tested");
      if (next.length && next[0].id !== as[0].id && !weak(onward) && elements.get(next[0].id)?.layer !== "testing") reached.set(next[0].id, next);
    }
    if (reached.size > MAX_FOLLOWED_SUBJECTS) {
      for (const id of reached.keys()) candidate(edge.from.file, id);
    } else for (const next of reached.values()) considerFirst(edge, m, as, next, true);
  }
  // What a private helper that is no element calls, its modelled caller calls (#2387): after the calls themselves, and only
  // for a pair none of them links. One nobody has decided on counts too, unless its card suggests an element (#2774). A
  // private method is a helper though its class is an element: the class's link doesn't say which of its methods calls.
  const isHelper = (qualifiedName: string): boolean => {
    const s = symbolOf(qualifiedName);
    if (!s || !["Function", "Method"].includes(s.card.label) || !["local", "private"].includes(s.triage?.visibility ?? "")) return false;
    const rejected = options.notElements?.has(decisionKey(s.card.file_path, sourceSymbolOf(s))) || (isAgentDecision(s.tier0) && s.tier0?.kind === "reject");
    if (!rejected && (s.tier0?.kind === "decide" || s.tier0?.kind === "narrow")) return false;
    return resolve({ qualifiedName, name: s.card.name, file: s.card.file_path }, false).every((r) => s.card.label === "Method" && !!r.rolledUp);
  };
  const callerOf = (edge: ExtractedEdge) => {
    const { own, around } = writtenIn(edge);
    const chain = [...(own || !around.length ? [edge.from.qualifiedName] : []), ...around.map((s) => s.qualifiedName)];
    return chain.find((qn) => elementOf.has(qn)) ?? chain[chain.length - 1];
  };
  // The class a private method is in is no caller of it: its link is the method's own, made above.
  const ownerOf = (edge: ExtractedEdge) =>
    callerElements(edge).find((r) => !r.viaFile && elements.get(r.id)?.layer !== "testing" && !(r.rolledUp && edge.to.qualifiedName.startsWith(`${r.rolledUp}.`)));
  const linked = new Set(found.map((r) => `${r.sourceId}|${r.destinationId}`));
  const strongCalls = [...extraction.edges, ...callerFiles.calls].filter((e) => e.type === "CALLS" && mappings.has(e.type) && !weak(e));
  const helpers = callsThroughHelpers(strongCalls, isHelper, callerOf, ownerOf);
  const outsideCalls = new Set(callerFiles.calls);
  const unmodelledThrough = new Set<ExtractedEdge>();
  for (const through of helpers.calls) {
    if (outsideCalls.has(through.call)) continue;
    const bs = resolve(through.call.to, false);
    if (!bs.length) {
      noteUnmodelled(through.call, through.owner, false, unmodelledThrough.has(through.call));
      unmodelledThrough.add(through.call);
      continue;
    }
    if (bs.some((b) => linked.has(`${through.owner.id}|${b.id}`) || linked.has(`${b.id}|${through.owner.id}`))) continue;
    considerFirst(through.call, mappings.get(through.call.type)!, [through.owner], bs, false, through);
  }

  // A helper many test files call and none is named after is not their subject (#1412).
  const filesOfElement = new Map<string, Set<string>>();
  for (const m of [declaredIn, sourcedIn]) for (const [file, ids] of m) for (const id of ids) add(filesOfElement, id, file);
  // Also every symbol an element stands for (a method's or route's element is in no top-level map).
  for (const s of extraction.symbols) {
    const id = elementOf.get(s.qualifiedName);
    if (id && s.card.file_path) add(filesOfElement, id, s.card.file_path);
  }
  const testFileOf = new Map<string, string>();
  for (const s of extraction.symbols) {
    const id = elementOf.get(s.qualifiedName);
    if (id && s.card.file_path && elements.get(id)?.layer === "testing") testFileOf.set(id, s.card.file_path);
  }
  const namedAfter = (testFile: string, id: string) => {
    const stem = testedStem(testFile);
    if (!stem) return false;
    const k = toKebabCase(stem);
    return [...(filesOfElement.get(id) ?? [])].some((f) => toKebabCase(path.posix.basename(f).replace(/\.[^.]+$/, "")) === k);
  };
  const reachedFrom = new Map<string, Set<string>>();
  for (const r of found) {
    const file = r.relationship.predicate === "tests" ? testFileOf.get(r.sourceId) : undefined;
    if (file) (reachedFrom.get(r.destinationId) ?? reachedFrom.set(r.destinationId, new Set()).get(r.destinationId)!).add(file);
  }
  // A run of some files counts the test files it read; a method called on an instance has the whole project's count.
  const testFilesOf = new Map([...reachedFrom].map(([id, files]) => [id, files.size]));
  for (const r of found) {
    const files = r.via && r.relationship.predicate === "tests" ? (extraction.methodTestFiles?.get(r.via.to.qualifiedName) ?? 0) : 0;
    if (files > (testFilesOf.get(r.destinationId) ?? 0) && !r.rolledUp) testFilesOf.set(r.destinationId, files);
  }
  const helperIds = new Set([...testFilesOf].filter(([, files]) => files >= SHARED_TEST_HELPER_FILES).map(([id]) => id));
  const sharedTestHelpers = [...helperIds].map((id) => ({ id, files: testFilesOf.get(id)! })).sort((x, y) => y.files - x.files || x.id.localeCompare(y.id));
  // A case whose title names the function is about it, however many files call it (#2774).
  const titleOf = new Map<string, string>();
  const namesOf = new Map<string, Set<string>>();
  for (const s of extraction.symbols) {
    const id = elementOf.get(s.qualifiedName);
    if (id && testFileOf.has(id)) titleOf.set(id, s.card.name);
    // By symbol too: an element this run adds is not in the index.
    else if (id && helperIds.has(id)) add(namesOf, id, sourceSymbolOf(s));
  }
  const titled = (testId: string, id: string) => {
    const title = titleOf.get(testId);
    const element = index.byId.get(id);
    const symbols = [...(namesOf.get(id) ?? []), ...(element ? locationsOf(element) : []).flatMap((l) => l.symbol ?? [])];
    return !!title && symbols.some((symbol) => titleNames(title, symbol));
  };
  const holds = (testId: string, id: string) => {
    const held = existing.getRelationship(testId, "tests", id);
    return !!held && held.status !== "deleted";
  };
  // A test's calls into several packages: the ones in its own package are the subject.
  const keepLink = (r: Found): boolean => {
    if (r.relationship.predicate !== "tests") return true;
    const file = testFileOf.get(r.sourceId);
    if (!file) return true;
    // One the model holds is not suggested but confirmed: someone decided it, and the call is there (#2774).
    if (helperIds.has(r.destinationId) && !holds(r.sourceId, r.destinationId) && !namedAfter(file, r.destinationId) && !titled(r.sourceId, r.destinationId)) {
      candidate(file, r.destinationId);
      return false;
    }
    return true;
  };
  const afterHelpers = found.filter(keepLink);
  const insidePackage = (file: string, id: string) => {
    const pkg = packageOf(file);
    const files = filesOfElement.get(id);
    return !pkg || !files?.size || [...files].some((f) => f.startsWith(pkg + "/"));
  };
  const ownPackageHit = new Set<string>();
  for (const r of afterHelpers) {
    const file = r.relationship.predicate === "tests" ? testFileOf.get(r.sourceId) : undefined;
    // A shared helper kept for its title, or because the model holds the link, says nothing of the case's other calls.
    if (file && helperIds.has(r.destinationId) && !namedAfter(file, r.destinationId)) continue;
    if (file && packageOf(file) && insidePackage(file, r.destinationId)) ownPackageHit.add(r.sourceId);
  }
  found.length = 0;
  for (const r of afterHelpers) {
    const file = r.relationship.predicate === "tests" ? testFileOf.get(r.sourceId) : undefined;
    if (file && ownPackageHit.has(r.sourceId) && !insidePackage(file, r.destinationId) && !holds(r.sourceId, r.destinationId)) {
      candidate(file, r.destinationId);
      continue;
    }
    found.push(r);
  }
  // Test cases no call links to anything: fall back to the element that owns the source file the
  // test file is named after, when exactly one file has that name and it has an owner (#1181). A
  // test case that already tests something (by a call, or in the model: someone wired it) is left.
  const testLinks = found.filter((r) => r.relationship.predicate === "tests");
  const tested = new Set(testLinks.map((r) => r.sourceId));
  const reaches = new Set(testLinks.map((r) => `${r.sourceId}|${r.destinationId}`));
  // (Optional call: a graph stand-in that holds no relationships has no list of them.)
  // Wired in the model already: proposing the file-name link for it would stage a second, but
  // verify (includePresent) still has to see the model's own copy of the inferred link, or it
  // reads as drift (#1468).
  const wiredInModel = new Set<string>();
  for (const r of existing.relationships?.() ?? []) if (r.predicate === "tests" && r.status !== "deleted") wiredInModel.add(r.source);
  const filesByStem = new Map<string, Set<string>>();
  for (const file of new Set([...declaredIn.keys(), ...sourcedIn.keys()])) {
    if (TEST_PATH.test(file)) continue;
    const stem = toKebabCase(path.posix.basename(file).replace(/\.[^.]+$/, ""));
    (filesByStem.get(stem) ?? filesByStem.set(stem, new Set()).get(stem)!).add(file);
  }
  const fileElements = (file: string): string[] => [...new Set([...(declaredIn.get(file) ?? []), ...(sourcedIn.get(file) ?? [])])].filter((id) => elements.get(id)?.layer !== "testing");
  const namedCandidates = new Set<string>();
  const unwired = new Map<string, number>();
  for (const s of extraction.symbols) {
    const id = elementOf.get(s.qualifiedName);
    const element = id ? elements.get(id) : undefined;
    const file = s.card.file_path;
    if (!id || !file || element?.layer !== "testing" || element.type !== "testcasesketch") continue;
    const modelWired = wiredInModel.has(id);
    // One with a link from its calls keeps the inferred link the model holds, and is given none (#2774).
    const linked = tested.has(id);
    if (linked && !modelWired) continue;
    if (modelWired && !options.matchInferredPresent) continue;
    const stem = testedStem(file);
    const all = stem ? [...(filesByStem.get(toKebabCase(stem)) ?? [])] : [];
    // Prefer the file in the test's own package; a name match in another package alone is only a
    // candidate (render.test.ts in packages/render is not about apps/render-gpu/render.py).
    const pkg = packageOf(file);
    const own = pkg ? all.filter((f) => f.startsWith(pkg + "/")) : all;
    const named = own.length ? own : pkg ? [] : all;
    if (!namedCandidates.has(file)) {
      namedCandidates.add(file);
      for (const f of all) for (const e of fileElements(f)) candidate(file, e);
    }
    const owner = named.length === 1 ? fileOwner(named[0]) : undefined;
    const target = owner ? elements.get(owner) : undefined;
    const triple = target ? `testing.testcasesketch.tests.${target.layer}.${target.type}` : "";
    // A case the model wired already is only matched, never proposed: its inferred link counts when
    // the model holds exactly that link.
    // Wired elsewhere in the model, and not to this owner: someone decided, nothing to match or propose.
    if (modelWired && !(owner && holds(id, owner))) continue;
    if (linked && reaches.has(`${id}|${owner}`)) continue;
    if (owner && target && hasTriple(triple)) {
      found.push({
        sourceId: id,
        destinationId: owner,
        relationship: { id: triple, source: "testing.testcasesketch", predicate: "tests", destination: `${target.layer}.${target.type}`, inverted: false },
        edge: INFERRED_TEST_EDGE,
        inferredFrom: `${file} is named after ${named[0]}, which ${owner} owns`,
        site: { from: s.qualifiedName, fromFile: file, to: owner, toFile: named[0] },
      });
      tested.add(id);
    } else unwired.set(file, (unwired.get(file) ?? 0) + 1);
  }
  const unwiredTests = [...unwired]
    .map(([file, cases]) => {
      const candidates = [...(candidatesOf.get(file) ?? [])].sort().slice(0, MAX_CANDIDATES);
      return { file, cases, ...(candidates.length ? { candidates } : {}) };
    })
    .sort((x, y) => y.cases - x.cases || x.file.localeCompare(y.file));

  // The sites kept are the range's own first, so a call the range changed is not lost behind older ones (#2387).
  const inRange = (site: LinkSite) => !!options.seeds && (options.seeds.has(site.from) || options.seeds.has(site.to) || (!!site.writtenIn && options.seeds.has(site.writtenIn)));
  const keepSite = (sites: LinkSite[], site: LinkSite) => {
    if (sites.length < MAX_LINK_SITES) sites.push(site);
    else if (inRange(site)) {
      const older = sites.findIndex((x) => !inRange(x));
      if (older >= 0) sites.splice(older, 1, site);
    }
  };
  const misplacedIn = (e: ExtractedEdge) => {
    const caller = CALL_LIKE_EDGES.has(e.type) ? writtenIn(e) : undefined;
    return caller && (!caller.own || !["Function", "Method"].includes(symbolOf(e.from.qualifiedName)?.card.label ?? "")) ? caller.around[0]?.qualifiedName : undefined;
  };
  const siteOf = (e: ExtractedEdge): LinkSite => ({
    from: e.from.qualifiedName,
    fromFile: e.from.file,
    ...(misplacedIn(e) ? { writtenIn: misplacedIn(e) } : {}),
    to: e.to.qualifiedName,
    toFile: e.to.file,
    ...(e.evidence?.callee ? { callee: e.evidence.callee } : {}),
  });
  // Every edge of a pair, before the pair is one suggestion: what the agent weighs it by.
  const evidenceOf = new Map<string, LinkEvidence>();
  for (const r of found) {
    const key = `${r.sourceId}|${r.relationship.id}|${r.destinationId}`;
    let ev = evidenceOf.get(key);
    if (!ev) evidenceOf.set(key, (ev = { kind: `edge:${r.edge}`, edges: 0, sites: [] }));
    ev.edges++;
    if (r.rolledUp) ev.rolledUp = true;
    for (const end of r.rolledEnds ?? []) {
      const ends = (ev.rolledUpEnds ??= []);
      if (ends.length < MAX_LINK_SITES && !ends.some((x) => x.symbol === end.symbol && x.element === end.element)) ends.push(end);
    }
    if (r.inferredFrom && !ev.inferredFrom) ev.inferredFrom = r.inferredFrom;
    if (r.site) keepSite(ev.sites, r.site);
    if (r.site?.fromFile) (ev.sourceFiles ??= []).includes(r.site.fromFile) || ev.sourceFiles.push(r.site.fromFile);
    const via = r.via;
    if (!via) continue;
    const srcFile = r.relationship.inverted ? via.to.file : via.from.file;
    if (srcFile && !(ev.sourceFiles ??= []).includes(srcFile)) ev.sourceFiles.push(srcFile);
    // A call through a helper rests on both calls, and is no surer than the less sure of them.
    if (r.helper) {
      ev.via ??= r.helper.through.map((q) => shortQualifiedName(q, project));
      keepSite(ev.sites, siteOf(r.helper.into));
    }
    keepSite(ev.sites, siteOf(via));
    const into = r.helper?.into.evidence?.confidence;
    const own = via.evidence?.confidence;
    const c = own !== undefined && into !== undefined ? Math.min(own, into) : own;
    if (c !== undefined && (ev.confidence === undefined || c > ev.confidence)) {
      ev.confidence = c;
      if (via.evidence?.strategy) ev.strategy = via.evidence.strategy;
    }
  }
  const kept = dedupeRelationships(found);
  const keptKeys = new Set(kept.map((r) => `${r.sourceId}|${r.relationship.id}|${r.destinationId}`));
  const inLayers = (r: Found) => !layerSet || layerSet.has(elements.get(r.sourceId)!.layer) || layerSet.has(elements.get(r.destinationId)!.layer);
  const shape = (r: Found): PlannedRelationship => ({
    source: r.sourceId,
    predicate: r.relationship.predicate,
    target: r.destinationId,
    sourceLayer: elements.get(r.sourceId)!.layer,
    targetLayer: elements.get(r.destinationId)!.layer,
    edge: r.edge,
    ...(evidenceOf.has(`${r.sourceId}|${r.relationship.id}|${r.destinationId}`)
      ? { evidence: evidenceOf.get(`${r.sourceId}|${r.relationship.id}|${r.destinationId}`)! }
      : {}),
  });

  const relationships: PlannedRelationship[] = [];
  const present: PlannedRelationship[] = [];
  let alreadyPresent = 0;

  // The weak pairs nothing else gives (a pair another edge links is not left out), in the layers
  // asked for. One the model already has is not left out either: it counts as already present,
  // and with includePresent it is reported as present, so verify doesn't call it drift.
  let weakCalls = 0;
  const weakCallPairs: WeakCallPair[] = [];
  for (const [key, w] of weakPairs) {
    if (keptKeys.has(key) || !inLayers(w)) continue;
    const existingRel = existing.getRelationship(w.sourceId, w.relationship.predicate, w.destinationId);
    if (existingRel && existingRel.status !== "deleted") {
      alreadyPresent++;
      if (options.includePresent) present.push(shape(w));
      continue;
    }
    weakCalls++;
    weakCallPairs.push({ ...shape(w), reason: w.reason ?? "name-matched" });
  }
  weakCallPairs.sort((x, y) => x.source.localeCompare(y.source) || x.predicate.localeCompare(y.predicate) || x.target.localeCompare(y.target));

  for (const r of kept) {
    if (!inLayers(r)) continue;
    const planned = shape(r);
    // In the model already, or deleted by this changeset on purpose: leave it.
    const existingRel = existing.getRelationship(r.sourceId, r.relationship.predicate, r.destinationId);
    if (existingRel) {
      alreadyPresent++;
      if (options.includePresent && existingRel.status !== "deleted") present.push(planned);
      continue;
    }
    relationships.push(planned);
  }
  relationships.sort((x, y) => x.source.localeCompare(y.source) || x.predicate.localeCompare(y.predicate) || x.target.localeCompare(y.target));
  const unmodelledUntouched = new Set<string>();
  for (const [callee, u] of unmodelled) if (!u.inRange) unmodelledUntouched.add(shortQualifiedName(callee, project));
  const unmodelledCalls: UnmodelledCall[] = [...unmodelled]
    .map(([callee, u]) => ({
      callee: shortQualifiedName(callee, project),
      file: u.file,
      calls: u.calls,
      ...(u.nameOnlyCalls ? { nameOnlyCalls: u.nameOnlyCalls } : {}),
      callers: [...u.callers].sort().slice(0, MAX_UNMODELLED_CALLERS),
      callerCount: u.callers.size,
    }))
    // Callees only a name matches come last: the graph can't tell that they are called at all.
    // And after the calls the range's code makes or takes, the rest (#2726).
    .sort((x, y) => Number(unmodelledUntouched.has(x.callee)) - Number(unmodelledUntouched.has(y.callee)) || Number(x.nameOnlyCalls === x.calls) - Number(y.nameOnlyCalls === y.calls) || y.calls - x.calls || x.callee.localeCompare(y.callee));
  // What a helper left out of the links calls, for the callers a link was not found for some other way.
  const linkedEnds = new Set(found.flatMap((r) => [`${r.sourceId}|${r.destinationId}`, `${r.destinationId}|${r.sourceId}`]));
  const helperCallsLeftOut = helpers.leftOut.flatMap(({ helper, why, callers: all, calls }) => {
    const own = calls.filter((c) => !outsideCalls.has(c));
    const unmodelled = [...new Set(own.filter((c) => usesOtherFile(c) && !isNamesake(c) && !resolve(c.to, false).length).map((c) => shortQualifiedName(c.to.qualifiedName, project)))];
    // The callee's element a caller could be linked to, when it has no link with any of them, suggested or in the model (one the
    // changeset deletes included). A call into the caller's own code says nothing of the others that name it.
    const missing = (id: string, c: ExtractedEdge): string[] => {
      const ends = resolve(c.to, false);
      if (ends.some((r) => r.id === id)) return [];
      const strategy = c.evidence?.strategy ? { strategy: c.evidence.strategy } : undefined;
      const could = ends.flatMap(({ id: to }) => {
        const [a, b] = [elements.get(id), elements.get(to)];
        const rel = a && b ? relationshipFor(mappings.get("CALLS")!, `${a.layer}.${a.type}`, `${b.layer}.${b.type}`, hasTriple, strategy) : null;
        return rel ? [{ to, held: rel.inverted ? existing.getRelationship(to, rel.predicate, id) : existing.getRelationship(id, rel.predicate, to) }] : [];
      });
      return could.some((x) => linkedEnds.has(`${id}|${x.to}`) || x.held) ? [] : could.slice(0, 1).map((x) => x.to);
    };
    const reaches = [...new Set(all.flatMap((id) => own.flatMap((c) => missing(id, c))))];
    const callers = unmodelled.length ? all : all.filter((id) => own.some((c) => missing(id, c).length));
    if (!callers.length) return [];
    return [{ helper: shortQualifiedName(helper, project), why, callers: callers.slice(0, MAX_CANDIDATES), callerCount: callers.length, reaches, ...(unmodelled.length ? { unmodelled } : {}) }];
  });
  return { relationships, alreadyPresent, weakCalls, weakCallPairs, unmodelledCalls, unmodelledUntouched, unmodelledNameMatches, helperCallsLeftOut, unwiredTests, sharedTestHelpers, ...(options.includePresent ? { present } : {}) };
}

// ---------------------------------------------------------------------------
// Impact
// ---------------------------------------------------------------------------

/**
 * An existing element whose code calls code a range changed, though its own code didn't change
 * (CBM `detect_changes` impacted callers). A review hint for the agent: never staged.
 */
export interface ImpactHint {
  id: string;
  layer: string;
  type: string;
  /** The calling symbol, without the project prefix. */
  symbol: string;
  file: string;
  /** Hops from the changed code: 1 is a direct caller. */
  hop: number;
  /** The symbol it reaches the change through (without the project prefix), and the edge. */
  via?: string;
  viaEdge?: string;
  /** The caller has no element of its own; the hint is on the class or module it is in. */
  rolledUp?: true;
}

/**
 * The existing elements the range's impacted callers are: each caller matched by its file and
 * symbol (as extraction matches symbols), else its class or module, one element once at its
 * nearest hop. Elements in `exclude` (those whose own code changed) and outside `layers` are left out.
 */
export function impactedElements(
  existing: ChangesetGraph,
  impacted: readonly ImpactedSymbol[],
  project: string,
  options: {
    layers?: string[];
    exclude?: ReadonlySet<string>;
    /** The changed symbols' files, by qualified name: where a caller's chain starts (#1642). */
    seedFiles?: ReadonlyMap<string, string>;
    /** The calls the index resolved by name alone ({@link weakCallKeys}): a caller reached through one is not impacted (#1642). */
    weakCalls?: ReadonlySet<string>;
  } = {}
): ImpactHint[] {
  const index = indexExisting(existing);
  const layers = options.layers?.length ? new Set(options.layers) : null;
  const short = (qn: string) => shortQualifiedName(qn, project);
  const lastName = (qn: string) => qn.slice(qn.lastIndexOf(".") + 1);
  const hints = new Map<string, ImpactHint>();
  // A caller the index reached by matching a name across languages (a TypeScript `narrow` onto a Rust
  // one) or by a name alone is no caller of the change, and nothing reached through it is either (#1642).
  const fileOf = new Map<string, string>(options.seedFiles ?? []);
  for (const c of impacted) if (c.file) fileOf.set(c.qualifiedName, c.file);
  const dropped = new Set<string>();
  for (const caller of [...impacted].sort((a, b) => a.hop - b.hop)) {
    const via = caller.viaQualifiedName;
    if (via) {
      const family = languageFamily(caller.file);
      const viaFamily = languageFamily(fileOf.get(via));
      const crosses = !!family && !!viaFamily && family !== viaFamily;
      if (dropped.has(via) || crosses || options.weakCalls?.has(callKey(caller.qualifiedName, via))) {
        dropped.add(caller.qualifiedName);
      }
    }
  }
  for (const caller of impacted) {
    if (dropped.has(caller.qualifiedName)) continue;
    const file = caller.file.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!file) continue;
    let element = findBySymbol(index, file, symbolSpellings(caller.qualifiedName, lastName(caller.qualifiedName), project));
    let rolledUp = false;
    if (!element && caller.label !== "Module") {
      // A member with no element of its own: the class or module it is in.
      const cut = caller.qualifiedName.lastIndexOf(".");
      const parent = cut > 0 ? caller.qualifiedName.slice(0, cut) : "";
      if (parent && parent !== project) {
        element = findBySymbol(index, file, symbolSpellings(parent, lastName(parent), project));
        rolledUp = !!element;
      }
    }
    if (!element || options.exclude?.has(element.id) || (layers && !layers.has(element.layer))) continue;
    const seen = hints.get(element.id);
    if (seen && seen.hop <= caller.hop) continue;
    hints.set(element.id, {
      id: element.id,
      layer: element.layer,
      type: element.type,
      symbol: short(caller.qualifiedName),
      file,
      hop: caller.hop,
      ...(caller.viaQualifiedName ? { via: short(caller.viaQualifiedName) } : {}),
      ...(caller.viaEdge ? { viaEdge: caller.viaEdge } : {}),
      ...(rolledUp ? { rolledUp: true as const } : {}),
    });
  }
  return [...hints.values()].sort((a, b) => a.hop - b.hop || a.id.localeCompare(b.id));
}
