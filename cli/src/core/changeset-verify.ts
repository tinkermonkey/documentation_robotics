/**
 * Changeset verify — compare what a change PLANNED (a staged changeset) with what was BUILT.
 *
 * The planned side is always a changeset: its net changes (adds, updates and deletes of elements and
 * relationships, replayed in sequence order). The built side is a `BuiltSide`, which can come from:
 *
 * - another changeset (`builtFromGraph`): an as-built changeset, normally written by
 *   `codebase_extract`. The built world is the base model with that changeset applied, and what the
 *   build changed is known, so unplanned changes are reported in full. When it came from extraction,
 *   planned changes extraction can't produce are unverifiable, not missing (see
 *   `extraction-observability.ts`), as is a planned element the build's files name only as a
 *   string, something the code registers by name (see `build-evidence.ts`).
 * - the base model (`builtFromBase`): e.g. after an as-built changeset was committed on the branch.
 *   What the build changed is not known, so unplanned changes are limited to relationships the build
 *   gave the elements the plan adds.
 * - a plain snapshot of elements and relationships (`builtFromSnapshot`), the shape an extraction
 *   cascade can produce without writing a changeset first.
 *
 * Matching is tolerant of renames. Elements match by id first, then by layer + type + normalized
 * name, then by layer + normalized name with a different type, then (optionally) by layer + type +
 * shared source file. Anything other than an id match is reported as a probable match with its
 * reason, never as exact. Relationships match by (source, predicate, target) after mapping the
 * planned endpoints through the element matches, so a relationship between renamed elements still
 * matches (probably).
 *
 * Descriptions are not compared (prose against a docstring differs without the build being wrong):
 * a difference is a note on the match, for an update too. A planned description update the build
 * left alone is still missing.
 *
 * See docs/CHANGE_MODELING.md (Verify).
 */

import { readDecisionsText } from "./extraction-decisions.js";
import { readExtractionSummary } from "./extraction-summary.js";
import { plannedRenames, type PlannedRename } from "./planned-renames.js";
import { applyRecordLimit, limitedRecordNote, OUTSIDE_LIMIT_REASON } from "./limited-record.js";
import { matchPlannedElements, normalizeName, nameKeys, sameType, sourceFiles, sharedSourceFiles, idNameSegment, type ElementPairing } from "./changeset-matching.js";
export { normalizeName };
import { Changeset, type StagedChange } from "./changeset.js";
import { ChangesetGraph, type GraphElement, type GraphRelationship } from "./changeset-graph.js";
import type { Model } from "./model.js";
import type { SourceLocation, SourceReference } from "../types/source-reference.js";
import { tryReadBaseIndex } from "./changeset-base-index.js";
import { deriveElementId } from "../utils/id-generator.js";
import { readStagedSourceReference, stagedSourceReference } from "./staged-source-reference.js";
import { loadExtractionCoverage, type ExtractionCoverage } from "./extraction-observability.js";
import { currentGitHead, resolveAnalyzerName } from "../analyzers/active-analyzer.js";
import { recordBehind, recordBehindText, type RecordBehind, type RecordRead } from "./extraction-staleness.js";
import { decisionKey } from "../analyzers/extraction-plan.js";
import { TEST_FILE, readBuildFiles,
  type BuildFiles,
  registeredByName,
  declaredSymbol,
  sourceCandidates,
  SOURCE_CANDIDATES_SHOWN,
  type BuildFile,
  type DeclaredSymbol,
  type RegisteredByName,
  type SourceCandidate, } from "./build-evidence.js";
import { StagedChangesetStorage } from "./staged-changeset-storage.js";
import { loadDependencyChain } from "./changeset-dependencies.js";
import { PagedLists, type MultiListPage, type PageArgs } from "./list-page.js";
import { nextPageCall } from "./paging.js";
import { leadsOnChangedFiles, placeUnreferencedFiles, type ChangedFileLead, type UnreferencedFileLead } from "./changed-file-leads.js";
import { casesTitled, elementLocations, testTitleFound } from "./code-matcher.js";
import { JS_SOURCE } from "../analyzers/cards/js-tests.js";
import { testNamesIn, TITLE_SEPARATOR } from "../analyzers/cards/test-cases.js";
import { fileDeclares } from "../analyzers/moved-symbols.js";
import type { LineRanges } from "../analyzers/code-changes.js";
import { symbolsNamed, type SymbolLines } from "../analyzers/call-path.js";
import { classifyUnseenElements, softwareWithoutCode, unreadSourceReason, type UnreadSourceContext } from "./unverifiable-classification.js";
import { createLinkReader, type CodeRef, type LinkReader, type TestCaseReading } from "./link-evidence.js";
import { codeChangesSince, scopeChanges } from "../analyzers/code-changes.js";
import { cbmIgnored } from "../analyzers/range-coverage.js";
import { settleRemovedLinks } from "./removed-links.js";
import { staleLine, staleLocationsOnPlan, staleOnPlanText, type StaleLocation } from "./source-reference-adoption.js";
import { caseCount, SKETCH_OR_SILENCE, testFileText, testsNotModelled, testsWithoutSketch, type TestFileWithoutSketch } from "./tests-without-sketch.js";
import { readTestsLinks, type TestsLinkReading } from "./tests-link-evidence.js";
import { recordedRejections } from "../analyzers/recorded-rejections.js";
import { checkPlanAcceptedGaps, type AcceptedGapsCheck } from "./accepted-gaps-verify.js";
import { acceptedGapLine, LIST_LIMIT as BRIEF_LIST_LIMIT, NON_CODE_LAYERS } from "./changeset-brief-compact.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readFileSync } from "node:fs";
import { changesetVerifyInterpret, type VerifyInterpret } from "./verify-interpret.js";

/**
 * Attribute fields whose expected progress is not a divergence: a plan says `status: planned`, the
 * build says `delivered`. Only a move to a later stage of LIFECYCLE_STAGES counts; a move back, or
 * to a value outside them, stays a divergence.
 */
export const LIFECYCLE_FIELDS: readonly string[] = ["attributes.status"];

/**
 * The stages of the spec's status enums, in order (values in one stage are alternatives from
 * different types: goals, product items, milestones, test cases). Off-ramps such as `deprecated`,
 * `abandoned`, `cancelled` and `at-risk` are not stages, so moving to one is reported as a divergence.
 */
export const LIFECYCLE_STAGES: readonly (readonly string[])[] = [
  ["proposed", "draft"],
  ["planned", "under-review"],
  ["approved", "in-progress", "developing", "active"],
  ["implemented", "delivered", "achieved", "completed"],
  ["automated"],
];

function lifecycleStage(value: unknown): number {
  if (typeof value !== "string") return -1;
  const v = value.trim().toLowerCase();
  return LIFECYCLE_STAGES.findIndex((stage) => stage.includes(v));
}

/** Whether a field difference is the build moving a lifecycle field to a later stage. */
export function isLifecycleMove(difference: FieldDifference): boolean {
  if (!LIFECYCLE_FIELDS.includes(difference.field)) return false;
  const from = lifecycleStage(difference.planned);
  const to = lifecycleStage(difference.built);
  return from >= 0 && to > from;
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export interface VerifyElement {
  /** Dotted path (`layer.type.name`). */
  id: string;
  layer: string;
  type: string;
  name: string;
  description?: string;
  attributes: Record<string, unknown>;
  sourceReference?: SourceReference;
  /** When the element was created, from its record: a rename carries it over (#2742). */
  createdAt?: string;
}

export interface VerifyRelationship {
  source: string;
  predicate: string;
  target: string;
}

export interface PlannedElementChange extends VerifyElement {
  op: "add" | "update" | "delete";
  /** Source locations the plan's own updates take off the element (#2685): never offered back to it. */
  removedLocations?: SourceLocation[];
  /** For updates: the fields the plan changes (`description`, `attributes.priority`, ...). */
  changedFields?: string[];
  /** For updates: each changed field's value before the plan, to tell a build that left it alone from one that changed it differently. */
  baseValues?: Record<string, unknown>;
}

export interface PlannedRelationshipChange extends VerifyRelationship {
  op: "add" | "delete";
}

export interface Plan {
  label: string;
  elements: PlannedElementChange[];
  relationships: PlannedRelationshipChange[];
  /** Changes that could not be read, and anything else worth knowing about the plan. */
  notes: string[];
  /**
   * Ids of the elements the base model had when the plan was created (its base index). Such an
   * element cannot be the built form of a planned add. Undefined when no index was recorded.
   */
  baseElementIds?: string[];
}

export type BuiltChange = "added" | "updated" | "deleted";

export interface BuiltElement extends VerifyElement {
  change?: BuiltChange;
  /**
   * The source provenance the as-built changeset itself staged: an add's, or an update's when the
   * update changed the source reference. Undefined when the change kept the base's source reference
   * (a hand update of an extracted base element is not extraction output).
   */
  stagedProvenance?: string;
  /**
   * For an update: the fields it changes from the base (`name`, `description`, `attributes.x`,
   * `source_reference`), each with its base value.
   */
  updatedFrom?: Record<string, unknown>;
}

export interface BuiltRelationship extends VerifyRelationship {
  change?: Exclude<BuiltChange, "updated">;
}

export interface BuiltSide {
  label: string;
  kind: "changeset" | "base" | "snapshot";
  /** Elements that exist in the built world. */
  elements: BuiltElement[];
  /** Relationships that exist in the built world. */
  relationships: BuiltRelationship[];
  /**
   * What the build changed, deletions included. Undefined when it is not known (the base model);
   * unplanned changes are then limited to the neighbourhood of the plan's additions.
   */
  changedElements?: BuiltElement[];
  changedRelationships?: BuiltRelationship[];
  notes: string[];
}

export type MatchKind = "exact" | "probable";

export interface FieldDifference {
  field: string;
  planned: unknown;
  built: unknown;
}

export interface ElementMatch {
  planned: string;
  built: string;
  op: PlannedElementChange["op"];
  match: MatchKind;
  /** Why a probable match was made. */
  reason?: string;
  /**
   * A test sketch paired with a case only because they share a test file: the sketch may span
   * several cases, so no source reference is offered to copy from it and its name is not compared.
   */
  fileOnly?: true;
  /** Expected lifecycle progress (see LIFECYCLE_FIELDS): reported, not counted as divergence. */
  lifecycle?: FieldDifference[];
  /** One call per divergent or lifecycle field the built value can be taken for (a built side with no value offers none). */
  takeBuilt?: TakeBuiltCall[];
  /**
   * Differences reported for information only, not divergence: the description (prose against a
   * docstring, or extraction's placeholder text), for an update too. A planned description update
   * the build left alone is missing, not a note.
   */
  notes?: FieldDifference[];
  /**
   * Against extraction: planned fields extraction never writes (the description, attributes the
   * node mapping doesn't fill) that the build left as they were. Not compared.
   */
  unverifiableFields?: FieldDifference[];
  /** The built element was not staged by extraction (see AsBuiltShare.agentAdded): no evidence about the code. */
  builtByAgent?: true;
  /** The built element was extracted, then its name or attributes were changed: the edits. */
  editedAfterExtraction?: ExtractionEdit[];
}

/**
 * A ready call that takes the built value for one divergence or lifecycle move, for the agent to make once it has
 * judged that the build is right (#1325). Offered, never applied: verify stays read-only. The
 * changeset_verify tool adds the plan to each as its `changeset`.
 */
export interface TakeBuiltCall {
  /** The divergent field, or `predicate` / `direction` for a relationship; `element` / `relationship` for the calls that take an unplanned item. */
  field: string;
  tool: "model_add" | "model_update" | "model_delete" | "relationship_add" | "relationship_delete";
  arguments: Record<string, unknown>;
  /** What to check before sending it (an id the name will not derive). */
  note?: string;
}

export interface DivergentElement extends ElementMatch {
  fields: FieldDifference[];
}

export interface MissingElement {
  planned: string;
  layer: string;
  type: string;
  name: string;
  op: PlannedElementChange["op"];
  reason: string;
  /** Built elements that could be it, when matching was ambiguous. */
  candidates?: string[];
  /**
   * Evidence for the agent, never a match (#1531): built elements of the same layer and type that
   * carry the symbol this element's source reference names, in another file. The code may have
   * moved. The element stays missing, and counts as missing, until the agent decides.
   */
  movedCandidates?: MovedCandidate[];
  /** For a planned update that the build does not carry: the fields it would have changed. */
  fields?: FieldDifference[];
  /** With `fields`: the built element it was paired with. The build has the element, and not the update. */
  built?: string;
}

/** A built element that names the same symbol, of the same type, in another file than a missing planned element. */
export interface MovedCandidate {
  built: string;
  type: string;
  symbol: string;
  /** The file the plan names the symbol in. */
  from: string;
  /** The file the built element names it in. */
  to: string;
}

/** What a moved candidate says, as one line: the same symbol and type, moved from one file to another. */
export function movedCandidateText(c: MovedCandidate): string {
  return `${c.built} (same symbol ${c.symbol}, same type ${c.type}, moved from ${c.from} to ${c.to})`;
}

/** What to do with moved candidates: they are evidence, not a match. */
export const MOVED_CANDIDATES_NOTE =
  "Possibly moved: a built element of the same type names the same symbol in another file. That is evidence from the names, not a match: read " +
  "the code and decide. If it is the same element, give the plan's element the new sourceFile (model_update on the plan) and verify again; " +
  "if not, it stays missing. The counts treat these as missing until you decide.";

/** A planned element the build can't show either way: extraction never produces it. */
export interface UnverifiableElement {
  planned: string;
  layer: string;
  type: string;
  name: string;
  op: PlannedElementChange["op"];
  reason: string;
  /** For a planned update of a found element: the fields the build can't show, since extraction doesn't write them or makes no cards from the element's files. */
  fields?: FieldDifference[];
  /** With `fields`: the built element it was paired with. */
  built?: string;
  /**
   * Set when it is unverifiable only because a code file's text may register it by name: where,
   * and by which string. Evidence from text, not from the code graph: a note names the
   * element, and a clean match never rests on it.
   */
  registeredByName?: RegisteredByName;
  /**
   * Set when it is unverifiable only because extraction stages no element of its type for the
   * symbol its source reference names, though that symbol is in the build's file (#1429). Read from
   * the file's text: confirm the element in the code.
   */
  declaredSymbol?: DeclaredSymbol;
  /**
   * The built elements that may be it, when more than one could be or the build has unplanned elements
   * in its source file (a module against per-symbol cards, a renamed test sketch, a hand-staged
   * element): the agent reads the code to tell (#1776).
   */
  candidates?: string[];
}

export interface UnplannedElement {
  id: string;
  layer: string;
  type: string;
  name: string;
  change: BuiltChange | "present";
  /**
   * Ready calls that add the built element to the plan (a model_add, its extra source locations, and a
   * relationship_add for each built link whose other end is in the plan or the base model). Only for an
   * element the build added.
   */
  takeBuilt?: TakeBuiltCall[];
}

export interface DeletionNotDone {
  planned: string;
  built: string;
}

export interface RelationshipMatch {
  /**
   * Only the agent's own edit of the as-built changeset holds this link (#2806): extraction didn't suggest it,
   * and reading the code shows nothing for it. A kind of link or a language the reading can't judge counts too.
   */
  unbacked?: true;
  planned: VerifyRelationship;
  built: VerifyRelationship;
  op: PlannedRelationshipChange["op"];
  match: MatchKind;
  reason?: string;
}

export interface DivergentRelationship extends RelationshipMatch {
  fields: FieldDifference[];
  /** Taking the built relationship: delete the planned one, add the built one (in that order). */
  takeBuilt?: TakeBuiltCall[];
}

/** A planned `tests` link the build doesn't show, with what the code shows of it (#1413, #2446). */
export interface TestsLinkToCheck extends MissingRelationship {
  /** What the test file and the code graph show (see TestsLinkReading); absent when they were not read. */
  reading?: TestsLinkReading;
  /** The way from the test case to what it tests, as `file#symbol`, when helpers or calls lead there. */
  path?: string[];
}

export interface MissingRelationship {
  planned: VerifyRelationship;
  reason: string;
  /** The files to read for it, when there are some: a test case and what it tests (#2713, #2729). */
  files?: string[];
  /** Relationships between the same elements that may predate the change (built side without changes). */
  candidates?: VerifyRelationship[];
}

/**
 * A planned relationship the build has no direct link for, whose ends are both matched and have a
 * call path between their code symbols that no element names (an inner closure, a private helper,
 * a dynamic import, a method on an instance) (#1464). Evidence for the agent, not a ruling: the
 * path is shown so the agent can read it and decide whether the link is real.
 */
export interface CallPathRelationship extends MissingRelationship {
  /** The call path found, from the planned source's symbol to the planned target's (`file#symbol`). */
  path: string[];
  /**
   * Set when the path ends at another symbol of the target's file, not the symbol the target names (#2479):
   * an element sourced to one symbol of a module may stand for the module. The file, for the agent to read.
   */
  toFile?: string;
}

/** A planned relationship extraction can't produce (an end it can't see, no code edge maps to it), or one the build doesn't show and nothing shows the code lacks. */
export interface UnverifiableRelationship {
  planned: VerifyRelationship;
  op: PlannedRelationshipChange["op"];
  reason: string;
  /** The files to read, when the reason comes from reading them (#2707). */
  files?: string[];
  /** Relationships between the same elements that may predate the change (built side without changes). */
  candidates?: VerifyRelationship[];
  /**
   * The build has both ends and could have shown this link, and doesn't: it may be a gap. Not missing, since nothing
   * shows that the code lacks it either (#2803): the reason says what was read, for the agent to settle.
   */
  notFoundInBuild?: true;
}

export interface UnplannedRelationship extends VerifyRelationship {
  change: Exclude<BuiltChange, "updated"> | "present";
  /** A ready relationship_add for the built link, unless the build deleted it or an unplanned element's takeBuilt already carries it (`takeBuiltWith`). */
  takeBuilt?: TakeBuiltCall[];
  /** The unplanned element whose takeBuilt holds this link's relationship_add: sent once, there (#2370). */
  takeBuiltWith?: string;
}

export interface RelationshipDeletionNotDone {
  planned: VerifyRelationship;
  built: VerifyRelationship;
}

/** A planned relationship delete the built side can't show done or not done (#2400), with what there is to go on. */
export interface RelationshipDeletionToCheck extends RelationshipDeletionNotDone {
  reason: string;
  /** The files to read for the link: the source end's, else the target's. */
  files?: string[];
  /** The calls that connect the ends in the code graph, when it found some. */
  path?: string[];
}

export interface CategoryCounts {
  planned: number;
  /** Planned changes found in the build, divergent ones included (`divergent` is the subset that differs). */
  matched: number;
  probable: number;
  missing: number;
  divergent: number;
  unplanned: number;
  deletionsNotDone: number;
  /** Planned changes extraction can't see; counted in no other category. */
  unverifiable: number;
  /**
   * Planned changes read as part of a rename (#2742), counted in none of the other categories: for elements the old
   * ids' deletes, for relationships the delete and the add of each link moved (one of the two where the link is compared as well).
   */
  renamed?: number;
  /** Relationships only: planned `tests` links to check (#1413), counted in none of the other categories. */
  testsToCheck?: number;
  /** Planned changes extraction only suggested and the agent hasn't decided (#1492): for the agent to check, counted in none of the other categories. */
  suggestedToCheck?: number;
  /** Relationships only: planned links with a call path between their ends but no direct link in the build (#1464), counted in none of the other categories. */
  callPathsToCheck?: number;
  /** Relationships only: planned deletes of links the built side still has, for the agent to check (#2400), counted in none of the other categories. */
  deletionsToCheck?: number;
  /** Relationships only: of `matched`, the links only the agent's own as-built edit holds (`unbacked`, #2806). Present only when there are some. */
  unbacked?: number;
  /**
   * Of `unverifiable`, the planned elements a code file may register by name: missing unless it
   * does. Present only when there are some; a note leads with them.
   */
  missingUnlessRegisteredByName?: number;
  /**
   * Relationships only: of `unverifiable`, the planned links the build could have shown and doesn't, with nothing to show
   * the code lacks them (#2803). Any of them may be a gap. Present only when there are some; a note leads with them.
   */
  notFoundInBuild?: number;
}

/**
 * How much weight the evidence in a verify report can bear, and why (the founding rule: the agent
 * judges, the report gives it evidence and says how far the evidence goes). Never a pass or a fail:
 * `high` means nothing in the report limits what it shows, not that the build is right.
 */
export interface VerifyConfidence {
  level: "high" | "medium" | "low";
  /** What limits the evidence, in words. Empty at `high`. */
  because: string[];
}

const UPDATE_NOT_STAGED_REASON = "an update extraction did not stage";

/** Each planned element the build has, with the built element it was paired with: one whose update the build lacks, or can't show, is among them (#2803). */
const pairedElements = ({ matched, divergent, missing, unverifiable }: VerifyReport["elements"]) =>
  new Map([...matched, ...divergent, ...missing, ...unverifiable].flatMap((m) => (m.built === undefined ? [] : [[m.planned, m.built] as const])));

/** The planned ids the build has, a link's ends among them: each paired element, and each the plan leaves alone. */
function presentEnds(report: VerifyReport, plan: Plan, built: BuiltSide): Set<string> {
  // An end the plan leaves alone is in the build as it was in the model (#2742).
  const inPlan = new Set(plan.elements.map((e) => e.id));
  return new Set([...pairedElements(report.elements).keys(), ...built.elements.map((e) => e.id).filter((id) => !inPlan.has(id))]);
}

/** Says of the links between two elements the build has that nothing was there to compare them with, for an as-built side that holds no relationship. */
function moveUncomparedLinks(report: VerifyReport, plan: Plan, built: BuiltSide): void {
  const present = presentEnds(report, plan, built);
  const uncompared = report.relationships.unverifiable.filter((u) => u.notFoundInBuild && present.has(u.planned.source) && present.has(u.planned.target));
  if (uncompared.length === 0) return;
  for (const entry of uncompared) {
    entry.reason = NO_BUILT_RELATIONSHIPS_REASON;
    delete entry.notFoundInBuild;
  }
  report.noBuiltRelationships = uncompared.length;
  report.summary.relationships = relationshipCounts(plan.relationships.length, report);
}

/** The planned link changes the report's renames stand for. */
const renamedLinkCount = (renames: VerifyReport["renames"]) => (renames ?? []).flatMap((r) => r.links).reduce((n, link) => n + (link.compared ? 1 : 2), 0);

/** The relationship counts of a report: the categories, and each list of links left for the agent to check. */
function relationshipCounts(planned: number, { relationships: r, renames }: Pick<VerifyReport, "relationships" | "renames">): CategoryCounts {
  const renamed = renamedLinkCount(renames);
  const notFoundInBuild = r.unverifiable.filter((u) => u.notFoundInBuild).length;
  const unbacked = [...r.matched, ...r.divergent].filter((m) => m.unbacked).length;
  return {
    ...countCategories(planned, r),
    ...(unbacked ? { unbacked } : {}),
    ...(notFoundInBuild ? { notFoundInBuild } : {}),
    ...(renamed ? { renamed } : {}),
    ...(r.testsToCheck?.length ? { testsToCheck: r.testsToCheck.length } : {}),
    ...(r.suggestedToCheck?.length ? { suggestedToCheck: r.suggestedToCheck.length } : {}),
    ...(r.callPathsToCheck?.length ? { callPathsToCheck: r.callPathsToCheck.length } : {}),
    ...(r.deletionsToCheck?.length ? { deletionsToCheck: r.deletionsToCheck.length } : {}),
  };
}

/** A planned link between two as-built elements the agent staged: extraction never read these ends, so its not staging the link says nothing (#2398). */
const HAND_STAGED_ENDS_REASON =
  "both ends were staged by hand, not by extraction, so extraction not staging this link (an import, a returned type or a reference it may not derive) says nothing about the code: read the code for the link";
/** Why a planned link is unverifiable when the as-built changeset holds no relationship to compare it with. */
const NO_BUILT_RELATIONSHIPS_REASON = "the as-built changeset has no relationships, so there was nothing to compare this link with: read it in the code";

export function confidenceOf(report: Pick<VerifyReport, "summary" | "warning" | "extraction" | "alreadyInBase" | "noBuiltRelationships" | "limitedRecord"> & { elements?: Pick<VerifyReport["elements"], "matched" | "divergent"> }): VerifyConfidence {
  const { elements: e, relationships: r } = report.summary;
  const because: string[] = [];
  let low = false;
  if (report.warning) {
    low = true;
    because.push(report.warning);
  }
  if (report.extraction && !report.extraction.applied) because.push(`extraction's blind spots were not applied: ${report.extraction.reason}`);
  if (report.alreadyInBase?.selfComparison) {
    low = true;
    because.push("compared with the base model, which holds the plan itself: every match is the plan matching itself and says nothing about the build (verify against the as-built changeset, or against: {code: true})");
  }
  if (report.limitedRecord) {
    low = true;
    because.push(`the as-built record was limited by files to ${report.limitedRecord.files} file(s) of its range: this is not a check of the whole plan's build`);
  }
  if (report.alreadyInBase?.emptyRecord) {
    low = true;
    because.push("the as-built record changes nothing over the base (its plan landed), so nothing of the plan was compared with the code: run changeset_verify with against: {code: true}");
  }
  // Only a committed plan's matches may be the plan itself. What the base holds of a staged one was left unmatched, and is said as that (#2693).
  const inBase = report.alreadyInBase;
  let saidInBase = 0;
  if (inBase?.planCommitted) {
    because.push("the plan is committed to the base (alreadyInBase): its matches may be the plan matching itself");
  } else if (inBase && inBase.elements + inBase.relationships > 0) {
    saidInBase = inBase.elements + inBase.relationships;
    const what = [inBase.elements > 0 ? `${inBase.elements} planned element(s)` : "", inBase.relationships > 0 ? `${inBase.relationships} planned link(s)` : ""]
      .filter(Boolean)
      .join(" and ");
    because.push(`${what} already in the base unchanged by the build (alreadyInBase): not matched with what the base holds, so read ${saidInBase === 1 ? "it" : "them"} in the code`);
  }
  // A hand add extraction couldn't have suggested, for a file the range added (#2822), is no reason to doubt the record.
  const uncounted = notCountedIds(report.extraction?.asBuilt);
  const onAgent = [...(report.elements?.matched ?? []), ...(report.elements?.divergent ?? [])].filter((m) => m.builtByAgent && !uncounted.has(m.built)).length;
  if (onAgent > 0) because.push(`${onAgent} match(es) rest on as-built elements extraction didn't stage or that were edited after it (builtByAgent): confirm them in the code`);
  if (r.unbacked) {
    because.push(
      `${r.unbacked} matched link(s) are held only by your own edit of the as-built changeset, with nothing from extraction or the code read behind them (unbacked): check each against what it links (its reason says whether the code was read, or couldn't show it)`
    );
  }
  const notFound = r.notFoundInBuild ?? 0;
  if (notFound > 0) because.push(`${notFound} planned link(s) the build doesn't show, and nothing shows the code lacks (notFoundInBuild): any of them may be a gap until you read it in the code`);
  const unverifiable = Math.max(0, e.unverifiable + r.unverifiable - notFound - saidInBase);
  if (unverifiable > 0) because.push(`${unverifiable} planned change(s) extraction can't see: read them in the code`);
  const probable = e.probable + r.probable;
  if (probable > 0) because.push(`${probable} probable (not exact) match(es): confirm them in the code`);
  if (report.noBuiltRelationships) {
    because.push(
      `the as-built side has no relationships at all, so ${report.noBuiltRelationships} planned link(s) between matched elements were never compared with the code (listed as unverifiable): read them in the code`
    );
  }
  const toCheck = (r.testsToCheck ?? 0) + (r.suggestedToCheck ?? 0) + (e.suggestedToCheck ?? 0) + (r.callPathsToCheck ?? 0) + (r.deletionsToCheck ?? 0);
  if (toCheck > 0) because.push(`${toCheck} item(s) listed for the agent to check, counted in no other category`);
  return { level: low ? "low" : because.length > 0 ? "medium" : "high", because };
}

/** How much of the as-built side came from extraction, and how much was added by hand. */
export interface AsBuiltShare {
  elements: {
    /** Elements the as-built changeset adds, updates or deletes. */
    total: number;
    /**
     * By the source provenance the changeset staged (`extracted`, `manual`, `inferred`, `generated`,
     * `none`), `sourceUnchanged` for updates that kept the base element's source reference, and
     * `deleted` for deletes. This is what was declared; `fromExtraction` is what extraction's own
     * record confirms.
     */
    byProvenance: Record<string, number>;
    /**
     * Confirmed by extraction's record (`.dr/analyzers/extract/<id>.json`): adds it staged, or the
     * agent staged from one of its cards; updates it staged (`updated`); deletes of its candidate
     * deletes.
     */
    fromExtraction: number;
    /**
     * Of `fromExtraction`, those the agent staged by hand from one of extraction's cards (not staged
     * by a Tier-0 rule or Tier 1): the as-built side is as wide as the cards extraction offered.
     */
    fromCards?: number;
    /** The rest: added, changed or deleted by the agent, whatever provenance they declare (see `agentAdded`). */
    agentAdded: number;
    /** Of `agentAdded`, those that don't count toward the warning or the confidence (see `uncountedNewFileAdds`). */
    notCounted?: number;
  };
  relationships: {
    /** Relationships the as-built changeset adds. */
    total: number;
    /** Between two elements confirmed from extraction (relationships record no provenance of their own). */
    betweenExtracted: number;
    /** Touching an element that did not come from extraction. */
    other: number;
  };
  /**
   * Whether codebase_extract's record of this changeset was found: its own (`found`), or the record
   * of a run that staged nothing, for the changeset of that name at the current commit (`pending`).
   * Without it nothing is confirmed.
   */
  record: "found" | "pending" | "not-found";
  /**
   * Added elements extraction did not stage that the agent declared `extracted` with a file and symbol of
   * its own (#1324). They are not called hand-added, so their references can be copied onto the plan, but
   * only the agent's reading of the code backs them: confirm them there.
   */
  declaredExtracted?: string[];
  /** Each element not confirmed from extraction: its declared provenance and why it doesn't count. */
  agentAdded?: Array<{ id: string; declared: string; reason: string; notCounted?: true }>;
  /**
   * Extracted elements changed after extraction staged them: an add whose name or attributes
   * differ from what it staged, or an update that changes a field extraction didn't, or holds a
   * value extraction didn't write. They count toward `fromExtraction` (coverage), but not as
   * evidence: their matches are marked `builtByAgent` with the edits, and they count toward the
   * warning.
   */
  editedAfterExtraction?: Array<{ id: string; edits: ExtractionEdit[] }>;
  /**
   * As-built elements, not from extraction, whose id the plan also adds: likely copied from the
   * plan, so their match says nothing about the code.
   */
  copiedFromPlan?: string[];
}

/** A field of an extracted element changed after extraction staged it. */
export interface ExtractionEdit {
  field: string;
  extracted: unknown;
  now: unknown;
}

/** A symbol extraction offered: a card, an earlier card, or a symbol it staged. */
export interface OfferedSymbol {
  file: string | null;
  symbol: string;
  label?: string;
  name?: string;
  candidates?: string[];
  hint?: string;
  proposed?: { id?: string; name?: string };
}

/**
 * What `codebase_extract` recorded about an as-built changeset (`.dr/analyzers/extract/<id>.json`,
 * or `pending.json` for a run that staged nothing): the elements it staged (with the name and
 * attributes it gave them, when recorded), the updates it staged, its candidate deletes, and the
 * cards of its runs. Only the fields verify reads.
 */
export interface ExtractionRecord {
  /**
   * `changeset`: this checkout's record. `pending`: a run that staged nothing. `summary`: the summary
   * committed with the changeset (core/extraction-summary.ts), when the run was in another checkout;
   * it has no cards.
   */
  source: "changeset" | "pending" | "summary";
  /** For a summary: the commit the run read and the `since` it was given, said in a note. */
  summaryOf?: { gitHead: string; since: string | null };
  /** What the run read: its commit, its `since` and that range's merge base, so the record can be told apart from the branch as it is now (#2090). */
  read?: RecordRead;
  /** For a pending record read at another commit: the commit it was read at. */
  readAt?: string;
  /**
   * `origin.by` says who decided each: `tier0` or `tier1` for an add extraction staged itself,
   * `agent` for a card the agent staged that a later run carried over. Absent in older records.
   */
  staged: Array<OfferedSymbol & { id: string; attributes?: Record<string, unknown>; defaulted?: string[]; origin?: { by?: string } }>;
  cards: OfferedSymbol[];
  /** Cards earlier runs returned that the agent has since modelled. */
  earlierCards: OfferedSymbol[];
  /**
   * Updates extraction itself staged, with the fields when recorded (`description`,
   * `attributes.http_path`, `source_reference`), an update folded into an add included.
   */
  updated: Array<{
    id: string;
    fields?: string[];
    /** The value extraction wrote for each field, keyed like `fields`, when recorded. */
    values?: Record<string, unknown>;
  }>;
  candidateDeletes: string[];
  /** The relationships the last run suggested (`source::predicate::target`), none staged: the agent decides them (#1492). */
  suggestedLinks: string[];
  /** The deletions the last run suggested and nobody accepted (ids). */
  suggestedDeletes: string[];
}

function readOf(raw: { gitHead: string; since?: unknown; base?: unknown }): RecordRead {
  return {
    gitHead: raw.gitHead,
    since: typeof raw.since === "string" ? raw.since : null,
    ...(typeof raw.base === "string" ? { base: raw.base } : {}),
  };
}

/** The relationships recorded as not in the code (the repository's shared decisions, core/extraction-decisions.ts). */
async function rejectedRelationshipKeys(rootPath: string): Promise<Set<string>> {
  try {
    const { text } = await readDecisionsText(rootPath);
    const parsed = text === null ? null : (JSON.parse(text) as { notRelationships?: Record<string, unknown> });
    return new Set(Object.keys(parsed?.notRelationships ?? {}));
  } catch {
    return new Set();
  }
}

function readList<T>(value: unknown, keep: (entry: any) => boolean): T[] {
  return Array.isArray(value) ? (value.filter((e) => e && typeof e === "object" && keep(e)) as T[]) : [];
}

async function readRecordFile(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Reads codebase_extract's record of a changeset; null when there is none. Without a record of its
 * own, the record of a run that staged nothing (`pending.json`) counts when it names this changeset.
 * When it was read at another commit than `gitHead` (the agent committed in between), `readAt` says
 * which, for a note.
 */
export async function readExtractionRecord(
  rootPath: string,
  changeset: { id: string; name: string },
  gitHead?: string | null
): Promise<ExtractionRecord | null> {
  const dir = path.join(rootPath, ".dr", "analyzers", "extract");
  let raw = await readRecordFile(path.join(dir, `${changeset.id.replace(/[^\w.-]/g, "_")}.json`));
  let source: ExtractionRecord["source"] = "changeset";
  if (raw && (raw.pending || (raw.changesetId !== undefined && raw.changesetId !== changeset.id))) raw = null;
  if (!raw) {
    const pending = await readRecordFile(path.join(dir, "pending.json"));
    if (pending?.pending && pending.changesetName === changeset.name) {
      raw = pending;
      source = "pending";
    }
  }
  if (!raw) return fromCommittedSummary(rootPath, changeset);
  const symbol = (e: any) => typeof e.symbol === "string";
  // A suggestion the agent has since rejected (codebase_extract reject) is decided: no longer left to check.
  const rejected = await rejectedRelationshipKeys(rootPath);
  const readAt = source === "pending" && typeof raw.gitHead === "string" && raw.gitHead !== gitHead ? raw.gitHead : undefined;
  return {
    source,
    ...(readAt ? { readAt } : {}),
    ...(typeof raw.gitHead === "string" ? { read: readOf(raw as { gitHead: string; since?: unknown; base?: unknown }) } : {}),
    staged: readList(raw.staged, (e) => typeof e.id === "string"),
    cards: readList(raw.cards, symbol),
    earlierCards: readList(raw.earlierCards, symbol),
    updated: readList(raw.updated, (e) => typeof e.id === "string"),
    candidateDeletes: Array.isArray(raw.candidateDeletes) ? raw.candidateDeletes.filter((d): d is string => typeof d === "string") : [],
    suggestedDeletes: Array.isArray(raw.suggestedDeletes) ? raw.suggestedDeletes.filter((d): d is string => typeof d === "string") : [],
    suggestedLinks: Array.isArray(raw.suggestedLinks)
      ? raw.suggestedLinks
          .flatMap((l: unknown) => (typeof l === "string" ? [l] : l && typeof (l as { key?: unknown }).key === "string" ? [(l as { key: string }).key] : []))
          .filter((k: string) => !rejected.has(k))
      : [],
  };
}

/**
 * Whether codebase_extract's record of this changeset was read at another commit, or from another
 * base, than the branch has now (#2090); null when it is not behind or there is no record. A run that
 * staged nothing (`pending`) says it its own way, so it is not counted here.
 */
export async function extractionRecordBehind(
  rootPath: string,
  codebaseRoot: string,
  changeset: { id: string; name: string }
): Promise<RecordBehind | null> {
  const record = await readExtractionRecord(rootPath, changeset);
  return record && record.source !== "pending" ? recordBehind(record.read, codebaseRoot) : null;
}

/**
 * The record a changeset's committed summary gives when this checkout has no record of its own: the
 * run was in another checkout (a worktree since removed, a colleague's clone), and the summary
 * travelled with the changeset. It has the staged elements and what extraction left to check, and
 * no cards. A suggested link the agent has since rejected is left out, as for a full record.
 */
async function fromCommittedSummary(rootPath: string, changeset: { id: string }): Promise<ExtractionRecord | null> {
  const summary = await readExtractionSummary(rootPath, changeset.id);
  if (!summary) return null;
  const rejected = await rejectedRelationshipKeys(rootPath);
  return {
    source: "summary",
    summaryOf: { gitHead: summary.gitHead, since: summary.since },
    read: readOf(summary),
    staged: summary.staged,
    cards: [],
    earlierCards: [],
    updated: summary.updated,
    candidateDeletes: summary.candidateDeletes,
    suggestedLinks: summary.suggestedLinks.filter((k) => !rejected.has(k)),
    suggestedDeletes: summary.suggestedDeletes,
  };
}

export interface VerifyExtraction {
  /** Whether extraction's blind spots were taken into account (the built side came from extraction). */
  applied: boolean;
  /** Why or why not. */
  reason: string;
  analyzer?: string;
  /** Element types the analyzer's extraction can produce. */
  observableTypes?: string[];
  asBuilt?: AsBuiltShare;
  /**
   * Planned or changed files in a language the code index doesn't read (shell scripts): extraction
   * and verify can't see them, so the agent covers them by reading the code (#1319).
   */
  unindexedFiles?: string[];
}

/** What extraction can see; given when the built side came from extraction. */
export interface ObservabilityCheck {
  /** `unlocated`: unobservable only for want of a method, path or source reference (see ObservabilityVerdict). */
  element(element: VerifyElement): { observable: boolean; reason?: string; unlocated?: true };
  relationship(source: VerifyElement, predicate: string, target: VerifyElement): { observable: boolean; reason?: string };
  /** Whether extraction writes this field (`description`, `attributes.x`, ...) of such an element. */
  field?(element: VerifyElement, field: string): boolean;
}

/** A filter as an answer shows it: a milestone's scope counted, not listed. */
export type ShownFilter = Omit<VerifyFilter, "milestone"> & {
  milestone?: { milestones: string[]; elementCount: number };
};

export function shownFilter(filter: VerifyFilter): ShownFilter {
  const { milestone, ...rest } = filter;
  return { ...rest, ...(milestone ? { milestone: { milestones: milestone.milestones, elementCount: milestone.elements.length } } : {}) };
}

/** What a narrowed report covers. */
export interface SubsetScope {
  filter: ShownFilter;
  /** The planned changes the filter keeps. */
  planned: { elements: number; relationships: number };
  note: string;
}

/** Where an element's source reference stands for a plan that changes only descriptions. */
export interface DescriptionOnlyElement {
  id: string;
  /** Each source file the element names: whether the range changed it (undefined when the range is not known). */
  files: Array<{ file: string; changed: boolean | undefined }>;
  /** Each symbol it names: found in the file's text, not found, or not checkable (no symbol, or the file was not read). */
  symbols: Array<{ file: string; symbol: string; found: "found" | "not-found" | "unchecked" }>;
}

/**
 * What verify could check for a plan that changes only descriptions. A description is prose: nothing
 * in the code says whether it is right, so it is never a clean match. What can be checked is that
 * the element's code changed in the range and still holds the symbol it names.
 */
export interface DescriptionOnlyCheck {
  elements: DescriptionOnlyElement[];
  /** Elements that name no source file: nothing to check them against. */
  withoutSourceReference: string[];
  /** Whether the range's changed files were known (an as-built changeset with `since`). */
  rangeKnown: boolean;
  counts: { elements: number; filesChanged: number; filesUnchanged: number; symbolsFound: number; symbolsNotFound: number };
  /** `id: what is off` for each element whose files didn't change or whose symbol was not found. */
  attention: string[];
}

export interface VerifyReport {
  planned: { label: string; elements: number; relationships: number };
  against: { label: string; kind: BuiltSide["kind"] };
  summary: { elements: CategoryCounts; relationships: CategoryCounts };
  elements: {
    matched: ElementMatch[];
    divergent: DivergentElement[];
    missing: MissingElement[];
    unverifiable: UnverifiableElement[];
    unplanned: UnplannedElement[];
    deletionsNotDone: DeletionNotDone[];
    /** Planned deletions of elements extraction suggested deleting and the agent hasn't decided: for the agent to check, not "not done" (#1492). Absent when none. */
    deletionsToCheck?: DeletionNotDone[];
  };
  relationships: {
    matched: RelationshipMatch[];
    divergent: DivergentRelationship[];
    missing: MissingRelationship[];
    unverifiable: UnverifiableRelationship[];
    unplanned: UnplannedRelationship[];
    deletionsNotDone: RelationshipDeletionNotDone[];
    /**
     * Planned `tests` links the build doesn't show (#1413): not missing, and
     * not accepted away. For the agent to check (see TESTS_LINKS_TO_CHECK_NOTE). Absent when none.
     */
    testsToCheck?: TestsLinkToCheck[];
    /** Planned links the build doesn't show that extraction suggested and the agent hasn't accepted or rejected (#1492). Absent when none. */
    suggestedToCheck?: MissingRelationship[];
    /** Planned links the build doesn't show directly whose ends the code graph connects through calls (#1464), each with the path. Absent when none. */
    callPathsToCheck?: CallPathRelationship[];
    /** Planned deletes of links the built side still has: for the agent to check, not "not done" (#2400). Absent when none. */
    deletionsToCheck?: RelationshipDeletionToCheck[];
  };
  /** The plan's renames of an element's id, each with the links it moved (#2742): see RENAMES_NOTE. Absent when none. */
  renames?: PlannedRename[];
  /** Whether extraction's blind spots were taken into account, and where the as-built side came from. */
  extraction?: VerifyExtraction;
  /**
   * Planned adds and links already in the base model, unchanged by the build, as they are when a plan
   * was applied before it was built (#1307). They are not matched with themselves; one the as-built changeset's new
   * elements and source references don't name is unverifiable, with the reason. Present only when
   * there are some, or when the plan is already committed.
   */
  alreadyInBase?: { elements: number; relationships: number; planCommitted: boolean; /** The built side is the base that holds the plan: every match is the plan with itself (#2176). */ selfComparison?: true; /** The as-built record changes nothing over the base (its plan landed): nothing was compared (#2418). */ emptyRecord?: true };
  /**
   * Model elements sourced to a file the build's range changed, that neither the plan nor the as-built
   * record touches (#2175), each read against the lines the range changed (#2605): `changed` (a symbol it
   * names holds a changed line, or it names the whole file), `unplaced` (the tool can't place its symbol) and
   * `unchanged` (the file changed, the element's symbols didn't), in that order. Leads for the agent to check
   * against the code: never drift, never counted missing.
   */
  onChangedFiles?: ChangedFileLead[];
  /**
   * Files the build's range changed that no model element (the plan's, the as-built record's or the base's) names in a
   * source reference (#2389): leads to check, since the model may have something to say about them or nothing to.
   * Never drift and never counted missing. Each is read as new or changed, new first (#2613).
   */
  unreferencedChangedFiles?: UnreferencedFileLead[];
  /**
   * Changed test files with cases no test case sketch names (the plan's, the as-built record's or the model's), by file,
   * the cases the range added apart from the older ones (#2419). Never drift and never counted missing.
   */
  testsWithoutSketch?: TestFileWithoutSketch[];
  /** For a plan that changes only descriptions: what could be checked (#1383). */
  descriptionOnly?: DescriptionOnlyCheck;
  /**
   * Set when the report was narrowed with ids or layers (#1346): `summary` then covers only the items
   * the filter keeps, and `wholePlan` holds the whole plan's counts.
   */
  subset?: SubsetScope;
  wholePlan?: { summary: VerifyReport["summary"] };
  /**
   * Set when the comparison says little about the code: more than half of the as-built side was not
   * staged by extraction (added by the agent, or copied from the plan), or the as-built changeset
   * is thin: most missing relationships have an end with no as-built element (thinAsBuiltWarning).
   */
  warning?: string;
  /**
   * Matched plan elements whose as-built match names code (a source file and symbol) the plan
   * doesn't. A plan is drawn before the code exists, so its elements often have no source
   * reference; landed without one, the model can't tie them to the code, and the next
   * codebase_extract offers their symbols again. Present only when there are some.
   */
  sourceReferences?: SourceReferenceGaps;
  /**
   * Set when the as-built side holds no relationships at all and planned links between matched elements
   * are reported missing (#1759): extraction found no edge between any two elements, so those links were
   * never compared with the code, whatever the build holds. The count of such missing links.
   */
  noBuiltRelationships?: number;
  /** Set when the as-built record was limited by files to part of its range (#2444): how many, and how many planned items it can't judge. */
  limitedRecord?: { files: number; unverifiable: number };
  notes: string[];
  /**
   * The plan's accepted gaps (`accepted_gaps` on its added and updated elements) and those the build
   * contradicts: its counterpart has a relationship the gap says is deliberately absent (#1026).
   * Absent when the plan has none.
   */
  acceptedGaps?: AcceptedGapsCheck;
}

/** A matched plan element whose as-built match has source locations the plan lacks. */
export interface SourceReferenceGap {
  planned: string;
  built: string;
  op: "add" | "update";
  /**
   * How the elements matched. Only an exact match's reference is copied by default; a probable one
   * is copied once the agent confirms it (changeset_adopt_source_references `ids`).
   */
  match: MatchKind;
  /** Why a probable match was made. */
  matchReason?: string;
  /** The plan's source reference, null when it has none. */
  plannedReference: SourceReference | null;
  /** The as-built match's locations (file, symbol) the plan's reference doesn't have. */
  missing: SourceLocation[];
  /**
   * The reference the plan carries once they are copied: the plan's, with the missing locations
   * added (a plan location naming only a file the as-built names with a symbol is replaced).
   */
  adopt: SourceReference;
  /** The as-built element was not staged by extraction (see AsBuiltShare.agentAdded): its reference is the agent's reading of the code, so it is copied only when the agent confirms it by planned id (#1562). */
  builtByAgent?: true;
}

/** A planned add with no source reference and no as-built match to copy one from. */
export interface UnreferencedPlannedAdd {
  planned: string;
  /**
   * How verify reported it: extraction can't see it (intent, for one), it isn't in the build, or it
   * matched an as-built element that has no source reference either (`matched`: still nothing ties
   * it to the code).
   */
  result: "unverifiable" | "missing" | "matched";
  /**
   * Every file of the build that may hold its code, best first (a file that names it, a file named
   * after it, files that carry the words of its name): for the agent to confirm in the code and
   * pass to changeset_adopt_source_references as `references`. Absent when no file of the build
   * names it, as for most goals and requirements.
   */
  candidates?: SourceCandidate[];
}

export interface SourceReferenceGaps {
  /** Not copied yet: changeset_adopt_source_references copies them. */
  missing: SourceReferenceGap[];
  /**
   * Source locations of elements the plan adds or updates that the current code does not confirm
   * (#2744), one entry per location, each with why and the model_update call that removes it.
   */
  stale?: StaleLocation[];
  /**
   * Planned adds with no source reference and no as-built match: nothing can copy one, so the plan
   * lands with no tie to the code unless the agent sets it (model_update).
   */
  unreferenced?: UnreferencedPlannedAdd[];
  /** What to do about `missing`, `unreferenced` and `stale`. */
  next?: string;
}

export interface VerifyOptions {
  /**
   * When the built side came from extraction: what it only suggested (its record's suggested links and
   * candidate deletes). A planned link or deletion among them that the build lacks is listed for the
   * agent to check, not reported missing or not done: the agent hasn't decided the suggestion.
   */
  suggested?: { links: ReadonlySet<string>; deletes: ReadonlySet<string> };
  /** Match elements of the same layer and type that share a source file (default true). */
  matchBySource?: boolean;
  /** The files an as-built record was limited to (#2444): what it can't place in them is unverifiable, before anything counts it. */
  limitedTo?: readonly string[];
  /**
   * When the built side came from extraction: the as-built elements the agent staged (extraction's share `agentAdded`). A
   * planned link between two of them the build lacks is unverifiable, not missing: extraction never read those ends (#2398).
   */
  handStaged?: ReadonlySet<string>;
  /**
   * When the built side came from extraction: what extraction can see. A planned change it can't
   * see that the build lacks is reported as unverifiable, not missing, and counted in no other category.
   */
  observability?: ObservabilityCheck;
  /**
   * When the built side came from extraction: attributes (by as-built element id) whose value is a
   * placeholder extraction made up from the code's path, not read from it. They are not compared:
   * the plan's value for one is unverifiable, never divergent (#1349). Each maps the attribute to the
   * placeholder staged: a build that has since changed it to something else is compared.
   */
  defaultedFields?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  /**
   * Finds the symbol a planned element's source reference names in the build's files (#1429). A
   * planned element with no as-built match whose symbol is found is unverifiable, not missing:
   * extraction produced nothing of its type for that code (a plain dict, a shape a function checks).
   */
  declaredSymbol?: (planned: VerifyElement) => DeclaredSymbol | null;
  /**
   * Why a planned change can't be called missing (or a delete not done), when extraction makes no cards from its
   * source files (#2819). Asked last, once nothing else places the element.
   */
  unreadSource?: (planned: PlannedElementChange) => string | undefined;
  /**
   * Elements the plan's dependsOn plans stage, by id, with the name of the plan that stages each (#1760).
   * They are in no as-built record and not in the base, so a link to one is read through its plan:
   * unverifiable, for the agent to check in the code, never missing.
   */
  dependencyElements?: ReadonlyMap<string, string>;
  /** The built side is the base model, which cannot hold a staged plan's adds (#1719): a symbol found is evidence for the agent, not a match. */
  againstBase?: boolean;
}

// ---------------------------------------------------------------------------
// Compact report (what changeset_verify returns by default)
// ---------------------------------------------------------------------------
//
// The full report lists every match with its notes and unverifiable fields (planned and built
// descriptions, repeated), and every unplanned element and relationship. An as-built changeset
// carries the branch's test cases, so on a modest plan that is well over 100 KB, more than an
// agent's client takes in one result. The compact report keeps what closing the loop reads: the
// counts; missing, divergent and probable matches one line each; source references;
// the warning; and unplanned changes counted per type. It follows the compact brief
// (changeset-brief-compact.ts): `sections` returns only the sections it names, in full, under a
// small header, `layers` and `ids` narrow them, and `detail: "full"` returns every field (its lists a page each when it
// is past one tool result, or when `limit` or `offset` is given).

/**
 * Sections available through `sections`: each category of the full report in full, elements and
 * relationships together. `probable` is the probable matches (matched or divergent).
 */
export const VERIFY_SECTIONS = [
  "missing",
  "divergent",
  "probable",
  "matched",
  "renames",
  "unverifiable",
  "testsToCheck",
  "suggestedToCheck",
  "callPathsToCheck",
  "deletionsToCheck",
  "unplanned",
  "deletionsNotDone",
  "sourceReferences",
  "extraction",
  "acceptedGaps",
  "onChangedFiles",
  "unreferencedChangedFiles",
  "testsWithoutSketch",
  "notes",
] as const;

export type VerifySection = (typeof VERIFY_SECTIONS)[number];

/** A list in the compact report longer than this is cut, with its full length kept in `counts`. */
export const VERIFY_LIST_LIMIT = BRIEF_LIST_LIMIT;

/** Ids listed per line where several items share one (an unverifiable reason, a missing element's candidates). */
const IDS_PER_LINE = 5;
const LIFECYCLE_NOTE_START = "Lifecycle progress, not counted as divergence";
const LIFECYCLE_NOTE_ADVICE = "The plan would land with its own value";

/** The note on lifecycle moves as a brief answer carries it: the first few moves, the rest counted. It grows with the plan. */
function briefNote(note: string): string {
  if (!note.startsWith(LIFECYCLE_NOTE_START)) return note;
  const from = note.indexOf("): ") + 3;
  const to = note.indexOf(`. ${LIFECYCLE_NOTE_ADVICE}`);
  const moves = note.slice(from, to).split("; ");
  if (moves.length <= IDS_PER_LINE) return note;
  return `${note.slice(0, from)}${moves.slice(0, IDS_PER_LINE).join("; ")}; +${moves.length - IDS_PER_LINE} more (sections: ["notes"] has them all)${note.slice(to)}`;
}

/** A field value in a one-line divergence longer than this is cut. */
const VALUE_LIMIT = 60;

/** Unplanned changes counted per type: what an as-built changeset dominated by test cases reduces to. */
export interface CompactUnplanned {
  elements: {
    total: number;
    /** Per change: `added`, `updated`, `deleted`, or `present` (against the base model). */
    byChange: Record<string, number>;
    /** Per `layer.type`. */
    byType: Record<string, number>;
  };
  relationships: {
    total: number;
    byChange: Record<string, number>;
    /** Per `layer.type --predicate--> layer.type`. */
    byType: Record<string, number>;
  };
}

export interface CompactSourceReferences {
  /**
   * `planned: file#symbol, ... (exact)`, or `(probable: reason)` for one to confirm before it is
   * copied; `(built by the agent: copied once you confirm it in ids)` for one the agent staged.
   */
  missing: string[];
  /** `planned: file#symbol (why)`: locations the code does not confirm; `sections: ["sourceReferences"]` has each one's call. */
  stale?: string[];
  /**
   * `planned (missing|unverifiable)`: planned adds with no source reference and nothing to copy one
   * from, each followed by the build's files that may hold its code (`: may be file#symbol (evidence), ...`).
   */
  unreferenced?: string[];
  next?: string;
}

export interface CompactExtraction {
  applied: boolean;
  reason: string;
  analyzer?: string;
  /** Files in a language the code index doesn't read (see VerifyExtraction.unindexedFiles). */
  unindexedFiles?: string[];
  /** The as-built share in counts (the lists are in `sections: ["extraction"]`). */
  asBuilt?: {
    record: AsBuiltShare["record"];
    elements: AsBuiltShare["elements"];
    relationships: AsBuiltShare["relationships"];
    editedAfterExtraction?: number;
    copiedFromPlan?: number;
  };
}

/** The leads sourced to changed files, counted by how they stand against the changed lines, the first few to read, and the call for the rest (#2605). */
export interface OnChangedFilesHeader {
  total: number;
  /** A symbol the element names holds a changed line, or it names the whole file: read these first. */
  changed: number;
  /** The tool can't place the element's symbol in the changed lines: the file is the grain. */
  unplaced: number;
  /** The file changed and the element's symbols didn't: counted here, listed by the call in `next`. */
  unchanged: number;
  /** The first changed and unplaced leads; every lead, unchanged ones included, is in the section `next` calls. Not in a `sections` answer. */
  first?: ChangedFileLead[];
  /** The exact call that lists them all, a page at a time. */
  next?: string;
}

/** Leads shown in the header; the section lists them all. */
export const ON_CHANGED_FILES_SHOWN = 10;

/** Unreferenced files shown in the header; the section lists them all. */
export const UNREFERENCED_FILES_SHOWN = 20;

/** Test files with cases no sketch names shown in the header; the section lists them all. */
export const TEST_FILES_SHOWN = 10;

/** The header's view of unreferencedChangedFiles (#2613): the counts per reading and the first files, new ones first. */
export interface UnreferencedChangedFilesHeader {
  total: number;
  new: number;
  changed: number;
  /** Files git could not say new or changed for; they are yours to read, listed after the new ones. */
  unplaced: number;
  /** Not in a `sections` answer. */
  first?: UnreferencedFileLead[];
  /** The call that lists them all, when more are not shown. */
  next?: string;
}

/** The header's view of testsWithoutSketch (#2419): the counts and a line per file. */
export interface TestsWithoutSketchHeader {
  files: number;
  new: number;
  older: number;
  /** Cases titled at run time, when there are some. */
  atRunTime?: number;
  /** `file (n new, m older)`, files with new cases first. Not in a `sections` answer. */
  first?: string[];
  /** The call that names every case. */
  next: string;
}

/** The header every compact form starts with: what was compared, the counts and how far the evidence goes. */
export interface VerifyHeader {
  plannedChangeset?: { id: string; name: string };
  planned: VerifyReport["planned"];
  against: VerifyReport["against"];
  /** How far the evidence below goes (see VerifyConfidence). */
  confidence: VerifyConfidence;
  /** What the evidence is, where it came from, that the judgement is the agent's, and how to start (verify-interpret.ts). */
  interpret: VerifyInterpret;
  summary: VerifyReport["summary"];
  alreadyInBase?: VerifyReport["alreadyInBase"];
  /** Elements sourced to files the range changed that the plan and the as-built record leave alone (#2175). */
  onChangedFiles?: OnChangedFilesHeader;
  /** Files the range changed that no element references (#2389): leads to check, not drift. */
  unreferencedChangedFiles?: UnreferencedChangedFilesHeader;
  /** Changed test files with cases no sketch names (#2419): to sketch or to set aside, not drift. */
  testsWithoutSketch?: TestsWithoutSketchHeader;
  /** Plan changes only descriptions: what was checked (the per-element detail is in detail: "full"). */
  descriptionOnly?: Omit<DescriptionOnlyCheck, "elements" | "withoutSourceReference"> & { withoutSourceReference: number };
  /** With ids or layers: the summary above is over this subset; wholePlan has the whole plan's. */
  subset?: SubsetScope;
  wholePlan?: VerifyReport["wholePlan"];
}

/** What an entry of renames stands for (#2742). */
export const RENAMES_NOTE =
  "renames lists the plan's renames of an element's id. Each stages a delete, an add and, for each link, one of both: they are read as one change, and counted as renamed. " +
  "Extraction renames nothing, so the as-built side may still have the old id: by itself that is not a deletion left undone. stillInCode names code the old id named and the new one doesn't that is still there: read whether the build left it behind. The new id is listed with the other planned elements, and links the plan adds or drops beside the rename are checked as usual.";

/** What checking a planned `tests` link means (#1413). */
export const TESTS_LINKS_TO_CHECK_NOTE =
  "testsToCheck lists planned tests links the build doesn't show: not missing, and not accepted away. reading says what the test file and the code graph show: refers (the case names the target), " +
  "path (helpers or calls lead there: path lists them, as file#symbol), no-path (neither shows a way) or not-followed (the way can't be followed or looked for, as when the test starts another process; the reason says why). " +
  "A call is not yet a check. Check each in the code: " +
  "is the link accurate, or did extraction miss it? Fix the model if it is wrong. Once it is accurate, decide whether a test is " +
  "missing and needs writing, or the plan specified a test that isn't needed (unstage the link).";

/** What checking a planned link or deletion extraction only suggested means (#1492). */
export const SUGGESTED_TO_CHECK_NOTE =
  "suggestedToCheck lists planned links and deletions the build doesn't show that extraction suggested (its suggested.links and candidateDeletes) and nobody has decided: " +
  "not missing, not 'not done', and not accepted away. Read the code. If the plan is right, accept the suggestion (codebase_extract acceptLinks or acceptDeletes, with the as-built changeset's own arguments); " +
  "if the code doesn't have it, the plan or the build is what to fix.";

/** What checking a planned relationship delete means (#2400). */
export const DELETIONS_TO_CHECK_NOTE =
  "deletionsToCheck lists planned relationship deletes whose link the built side still has. Extraction stages no relationship deletes, so that is no evidence either way: " +
  "one whose call the range removed, with no other path of calls left, is a probable match instead (never a tests link: a test can get there unseen); the ones here the code doesn't settle that way, and a reason that names a removed call says what is still open. They are " +
  "not missing and not 'not done'. Read the files named: if the code no longer has the link, the delete is built and the plan's own delete lands it (nothing to stage in the as-built record); " +
  "if the code still has it, the delete is not done.";

/** What reading onChangedFiles means (#2175, #2605). */
export const ON_CHANGED_FILES_NOTE =
  "Model elements sourced to a file the as-built range changed that neither the plan nor the as-built record touches: leads to read in the code, never drift and never missing. " +
  "reading says how each stands against the lines the range changed: changed (a symbol the element names holds a changed line, or it names the whole file; symbols lists them), " +
  "unplaced (the tool could not place its symbol in the changed lines, so the file is the grain) and unchanged (the file changed, the element's symbols did not: " +
  "an element can still depend on a helper that changed, so these are listed, last, and not dropped). Read changed first, then unplaced.";

/** What reading unreferencedChangedFiles means (#2389). */
export const UNREFERENCED_CHANGED_FILES_NOTE =
  "Files the as-built range changed that no element's source reference names: leads to read, never drift and never missing. Decide for each whether the model should describe it. " +
  "reading says how each stands in the range: new (added whole, so nothing in the model can describe it yet, listed first), unplaced (git could not say whether it existed at the base: new or changed is yours to check) " +
  "or changed (an existing file the range edited; lines counts the new-side lines it touched, 0 when it only deleted, and is given for source files only: git places no lines for a document or a data file).";

/** What an entry of testsWithoutSketch asks for (#2419). */
export const TESTS_WITHOUT_SKETCH_NOTE =
  "Test cases in files the range changed that no test case sketch names, in the plan, the as-built record or the model: never drift and never missing. " +
  "new are cases the range added and older ones the file already had, listed as written; atRunTime names those of either titled when they run (it.each, a template, a variable). " +
  `A sketch of a suite or of the whole file covers the cases in it. ${SKETCH_OR_SILENCE}.`;

/** What checking a planned link with a call path between its ends means (#1464). */
export const CALL_PATHS_TO_CHECK_NOTE =
  "callPathsToCheck lists planned links the build has no direct link for, whose ends the code graph connects through calls " +
  "(an inner closure, a private helper, a dynamic import, a method on an instance), with the path found. Not missing, and not matched: " +
  "read the path in the code and decide whether it is the relationship the plan means. If it is, nothing is wrong with the build; " +
  "if it is only an incidental call, the link is what to fix. A path with toFile ends at another symbol of the target's file, not the one the target " +
  "names (a link to a module element, which the code reaches through another of its exports): read the code for whether the target stands for the module.";

export interface CompactVerifyReport extends VerifyHeader {
  detail: "compact";
  warning?: string;
  /** `id (op): reason` per element, `source --predicate--> target: reason` per relationship. */
  missing: string[];
  /** `planned → built: field planned X, built Y; ...`, `[probable: reason]` when the match is probable. */
  divergent: string[];
  /** Probable matches to confirm in the code, `planned → built: reason` (divergent ones are under divergent). */
  probable: string[];
  /** `old id → new id (n links moved)` per planned rename (renamesNote says how it is read). Absent when none. */
  renames?: string[];
  renamesNote?: string;
  /** Planned deletions that still exist: the element's id, or the relationship. */
  deletionsNotDone?: string[];
  /** Planned changes extraction can't see, one line per reason (no plan edit needed). */
  unverifiable: string[];
  /** Planned tests links the build doesn't show, for the agent to check (testsToCheckNote says how). Absent when none. */
  testsToCheck?: string[];
  testsToCheckNote?: string;
  /** Planned links and deletions extraction suggested and nobody has decided, for the agent to check (suggestedToCheckNote says how). Absent when none. */
  suggestedToCheck?: string[];
  suggestedToCheckNote?: string;
  /** Planned links whose ends the code graph connects through calls, with the path (callPathsToCheckNote says how to read it). Absent when none. */
  callPathsToCheck?: string[];
  callPathsToCheckNote?: string;
  /** Planned relationship deletes of links the built side still has, for the agent to check (deletionsToCheckNote says how). Absent when none. */
  deletionsToCheck?: string[];
  deletionsToCheckNote?: string;
  unplanned: CompactUnplanned;
  sourceReferences?: CompactSourceReferences;
  extraction?: CompactExtraction;
  /** Accepted gaps the build contradicts, one line each; `preexisting` counted. */
  acceptedGaps?: { checked: number; contradicted: string[]; preexisting?: number };
  notes: string[];
  /** Set when the lists' reading notes (testsToCheckNote and its kind) were left out for room: what reads them (#2923). */
  notesLeftOut?: string;
  /** Set when a list is not whole here: each such list's full length. */
  counts?: Record<string, number>;
  /**
   * The page this result holds of its lists: one offset pages every list, `totals` gives each
   * list's true length, and `nextOffset` is absent on the last page.
   */
  page: MultiListPage;
  /** How to get more. */
  more: string;
}

/** Items returned per section list by default (`sections`): each is a whole object, with its notes. */
export const VERIFY_SECTION_PAGE_SIZE = 50;

/** Narrows `sections` output: items whose elements are in these layers, or have these ids. */
export interface VerifyFilter {
  layers?: string[];
  ids?: string[];
  /**
   * A milestone scope (#1389): the milestones named and the elements in their scope (see
   * core/milestone-scope.ts). Keeps what `ids` would for those elements; a milestone with an empty
   * scope keeps nothing.
   */
  milestone?: { milestones: string[]; elements: string[] };
}

type Pair<E, R> = { elements: E[]; relationships: R[] };

/** Named sections only, each item in full, a page of each list, under the header. */
export interface VerifySectionsReport extends VerifyHeader {
  detail: "compact";
  /** The sections returned, in the order asked. */
  sections: VerifySection[];
  /** The filter applied, when one was given. */
  filter?: ShownFilter;
  missing?: Pair<MissingElement, MissingRelationship>;
  divergent?: Pair<DivergentElement, DivergentRelationship>;
  probable?: Pair<ElementMatch | DivergentElement, RelationshipMatch | DivergentRelationship>;
  matched?: Pair<ElementMatch, RelationshipMatch>;
  /** The plan's renames, each with the links it moved (see RENAMES_NOTE). */
  renames?: { note: string; renames: PlannedRename[] };
  unverifiable?: Pair<UnverifiableElement, UnverifiableRelationship>;
  /** Planned tests links to check (see TESTS_LINKS_TO_CHECK_NOTE). */
  testsToCheck?: { note: string; relationships: TestsLinkToCheck[] };
  /** Planned links and deletions extraction suggested and nobody has decided (see SUGGESTED_TO_CHECK_NOTE). */
  suggestedToCheck?: { note: string; relationships: MissingRelationship[]; deletions: DeletionNotDone[] };
  /** Planned links with a call path between their ends (see CALL_PATHS_TO_CHECK_NOTE). */
  callPathsToCheck?: { note: string; relationships: CallPathRelationship[] };
  /** Planned relationship deletes to check (see DELETIONS_TO_CHECK_NOTE). */
  deletionsToCheck?: { note: string; relationships: RelationshipDeletionToCheck[] };
  unplanned?: Pair<UnplannedElement, UnplannedRelationship>;
  deletionsNotDone?: Pair<DeletionNotDone, RelationshipDeletionNotDone>;
  sourceReferences?: SourceReferenceGaps;
  extraction?: VerifyExtraction;
  acceptedGaps?: AcceptedGapsCheck;
  /** Every model element sourced to a changed file, changed ones first (see VerifyReport.onChangedFiles), a page of them. */
  changedFileLeads?: { note: string; leads: ChangedFileLead[] };
  /** Every file the range changed that no element references, a page of them (the header counts them). */
  unreferencedFiles?: { note: string; files: UnreferencedFileLead[] };
  /** Every changed test file with cases no sketch names, each case by its title, a page of files (the header counts them). */
  testFilesWithoutSketch?: { note: string; files: TestFileWithoutSketch[] };
  notes?: string[];
  /** The page this result holds of its lists (`unplanned.elements`, ...): see CompactVerifyReport.page. */
  page: MultiListPage;
  more: string;
}

export interface CompactVerifyOptions {
  /** `full` returns every field of the report: unchanged, or with `limit` or `offset` each of its lists as a page. */
  detail?: "compact" | "full";
  /** Only these sections, in full (see VERIFY_SECTIONS). */
  sections?: readonly VerifySection[];
  /** With sections: only items touching elements in these layers. */
  layers?: string[];
  /** With sections: only items touching these element ids. */
  ids?: string[];
  /** Only items touching the elements in a milestone's scope (#1389); the counts are over them. */
  milestone?: VerifyFilter["milestone"];
  /**
   * The most lines (compact, default VERIFY_LIST_LIMIT) or items (sections, default
   * VERIFY_SECTION_PAGE_SIZE) to return from each list. A page size, not a cut-off.
   */
  limit?: number;
  /** Skip this many lines or items of each list. */
  offset?: number;
  /** The call's own arguments, so the next page is named as an exact call (the same arguments with the next offset). */
  callArgs?: Record<string, unknown>;
  /** The compact report short of room: how far its fixed text gives way to its list entries. */
  giveWay?: GiveWay;
}

/**
 * How far a compact answer short of room gives its fixed text up to its list entries, each step with the ones
 * before it (#2923): 1, the lists' reading notes and a warning confidence already says; 2, the leads of the
 * headers, counted with the call that lists them, and `interpret`'s sources in short; 3, the report's long notes
 * cut short, every one still there. Nothing is left out without its count or the call that reads it.
 */
export type GiveWay = 1 | 2 | 3;

/** What a compact answer says when it left the lists' reading notes out. */
export const READING_NOTES_LEFT_OUT =
  "The reading notes of the lists to check and of renames are left out to make room for their entries: sections: [that list] carries its note.";

/** What a compact answer says when it cut its notes short. */
export const NOTES_CUT_SHORT = 'A note ending in "…" is cut short to make room: sections: ["notes"] has each whole.';

/** A note longer than this is cut in an answer that has given way as far as it goes: its first words say what it is about. */
const NOTE_LIMIT = 200;

/** `note` cut at the last word within NOTE_LIMIT. */
function cutNote(note: string): string {
  if (note.length <= NOTE_LIMIT + 20) return note;
  return `${note.slice(0, note.lastIndexOf(" ", NOTE_LIMIT))} …`;
}

/** What stands for a warning that confidence.because says word for word. */
const WARNING_IN_CONFIDENCE = "Said in confidence.because: read it.";

const relLine = (r: VerifyRelationship) => `${r.source} --${r.predicate}--> ${r.target}`;
const cutText = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
const valueText = (v: unknown) => (v === undefined || v === null ? "(none)" : JSON.stringify(v));

/**
 * Both values of a difference, each cut at VALUE_LIMIT. Two long values that start the same are
 * shown from shortly before where they differ, so the cut keeps the difference.
 */
function differenceText(f: FieldDifference): string {
  let planned = valueText(f.planned);
  let built = valueText(f.built);
  let common = 0;
  while (common < planned.length && common < built.length && planned[common] === built[common]) common++;
  const from = common > VALUE_LIMIT / 2 ? common - 10 : 0;
  if (from > 0) {
    planned = `…${planned.slice(from)}`;
    built = `…${built.slice(from)}`;
  }
  return `${f.field} planned ${cutText(planned, VALUE_LIMIT)}, built ${cutText(built, VALUE_LIMIT)}`;
}
const fieldsLine = (fields: FieldDifference[]) => fields.map(differenceText).join("; ");
const probableMark = (m: { match: MatchKind; reason?: string }) => (m.match === "probable" ? ` [probable: ${m.reason}]` : "");
const typeOf = (id: string) => {
  const parts = id.split(".");
  return parts.length >= 3 ? `${parts[0]}.${parts[1]}` : id;
};
const countBy = <T>(items: T[], key: (item: T) => string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
};
const firstIds = (ids: string[]) =>
  `${ids.slice(0, IDS_PER_LINE).join(", ")}${ids.length > IDS_PER_LINE ? `, +${ids.length - IDS_PER_LINE} more` : ""}`;

/** The page of a list, recording its full length in `counts` under `name` when the page is not all of it. */
function cappedList(list: string[], name: string, counts: Record<string, number>, pager: PagedLists): string[] {
  const page = pager.list(name, list);
  if (pager.pages[name]) counts[name] = list.length;
  return page;
}

/** The sentence naming the call for the next page, or that this is the last one. */
function nextPageSentence(pager: PagedLists, callArgs?: Record<string, unknown>): string {
  if (Object.keys(pager.pages).length === 0) return "";
  const next = pager.nextOffset;
  return (
    // A read with an offset and no limit that fits has no page size: everything from the offset is here.
    `${pager.limit === Number.MAX_SAFE_INTEGER ? "Lists start at entry" : `Lists are pages of ${pager.limit} from`} ${pager.offset}; the summary counts are over everything. ` +
    `Not whole here: ${pager.describe()}. ` +
    (next !== undefined
      ? (callArgs
          ? `Next page: ${nextPageCall("changeset_verify", callArgs, next)}; `
          : `For the next page call changeset_verify again with the same arguments and offset: ${next}; `) +
        "limit takes any size, for more at once. "
      : "This is the last page: call again with offset: 0 for the start. ")
  );
}

/** Lines that share a reason grouped: `id (op): reason` for one, `reason (n elements: ids)` for several. */
function unverifiableLines(report: VerifyReport): string[] {
  const elements = new Map<string, UnverifiableElement[]>();
  for (const u of report.elements.unverifiable) elements.set(u.reason, [...(elements.get(u.reason) ?? []), u]);
  const relationships = new Map<string, UnverifiableRelationship[]>();
  // A link that may be a gap is named on a line of its own, first: a count would hide which one to read.
  const notFound = report.relationships.unverifiable.filter((u) => u.notFoundInBuild);
  for (const u of report.relationships.unverifiable) if (!u.notFoundInBuild) relationships.set(u.reason, [...(relationships.get(u.reason) ?? []), u]);
  return [
    ...notFound.map((u) => `${relLine(u.planned)}: ${u.reason}`),
    ...[...elements].map(([reason, items]) =>
      items.length === 1
        ? `${items[0].planned} (${items[0].op}): ${reason}`
        : `${reason} (${items.length} elements: ${firstIds(items.map((u) => u.planned))})`
    ),
    ...[...relationships].map(([reason, items]) =>
      items.length === 1 ? `${relLine(items[0].planned)}: ${reason}` : `${reason} (${items.length} relationships)`
    ),
  ];
}

/** `old id → new id (n links moved)`. */
export const renameText = (n: PlannedRename) =>
  `${n.from} → ${n.to} (${n.links.length} ${plural(n.links.length, "link", "links")} moved${n.stillInCode ? `; still in the code: ${n.stillInCode.join(", ")}` : ""})`;

/** A line per tests link; links that share a reason are grouped, so that what can't be checked is said once (#2446). */
export function testsLines(links: TestsLinkToCheck[]): string[] {
  const byReason = new Map<string, TestsLinkToCheck[]>();
  for (const link of links) byReason.set(link.reason, [...(byReason.get(link.reason) ?? []), link]);
  return [...byReason].map(([reason, items]) => {
    // The files to read, unless the reason already names them.
    const unsaid = [...new Set(items.flatMap((m) => m.files ?? []))].filter((f) => !reason.includes(f));
    const read = unsaid.length ? ` (read ${firstIds(unsaid)})` : "";
    return items.length === 1 ? `${relLine(items[0].planned)}: ${reason}${read}` : `${reason} (${items.length} tests links: ${firstIds(items.map((m) => relLine(m.planned)))})${read}`;
  });
}

/** The call that lists one section whole, from the call's own arguments (no paging arguments: the section starts at its first page). */
function sectionCall(section: VerifySection, callArgs: Record<string, unknown> | undefined): string {
  const kept = Object.entries(callArgs ?? {}).filter(([key, value]) => value !== undefined && !["sections", "offset", "limit", "detail"].includes(key));
  return `changeset_verify ${JSON.stringify({ ...Object.fromEntries(kept), sections: [section] })}`;
}

function onChangedFilesHeader(leads: ChangedFileLead[], callArgs: Record<string, unknown> | undefined): OnChangedFilesHeader {
  const count = (reading: ChangedFileLead["reading"]) => leads.filter((l) => l.reading === reading).length;
  const toRead = leads.filter((l) => l.reading !== "unchanged");
  return {
    total: leads.length,
    changed: count("changed"),
    unplaced: count("unplaced"),
    unchanged: count("unchanged"),
    first: toRead.slice(0, ON_CHANGED_FILES_SHOWN),
    ...(leads.length > Math.min(toRead.length, ON_CHANGED_FILES_SHOWN) ? { next: sectionCall("onChangedFiles", callArgs) } : {}),
  };
}

function unreferencedFilesHeader(leads: UnreferencedFileLead[], callArgs: Record<string, unknown> | undefined): UnreferencedChangedFilesHeader {
  const count = (reading: UnreferencedFileLead["reading"]) => leads.filter((l) => l.reading === reading).length;
  return {
    total: leads.length,
    new: count("new"),
    changed: count("changed"),
    unplaced: count("unplaced"),
    first: leads.slice(0, UNREFERENCED_FILES_SHOWN),
    ...(leads.length > UNREFERENCED_FILES_SHOWN ? { next: sectionCall("unreferencedChangedFiles", callArgs) } : {}),
  };
}

function testsWithoutSketchHeader(files: TestFileWithoutSketch[], callArgs: Record<string, unknown> | undefined): TestsWithoutSketchHeader {
  const atRunTime = caseCount(files, "atRunTime");
  return {
    files: files.length,
    new: caseCount(files, "new"),
    older: caseCount(files, "older"),
    ...(atRunTime ? { atRunTime } : {}),
    first: files.slice(0, TEST_FILES_SHOWN).map(testFileText),
    next: sectionCall("testsWithoutSketch", callArgs),
  };
}

function headerOf(
  report: VerifyReport & { plannedChangeset?: { id: string; name: string } },
  callArgs?: Record<string, unknown>,
  /** The sections of a follow-up call: the header keeps the counts, without the explanation and the leads the first answer carried (#2739). */
  sections?: readonly VerifySection[],
  /** A first answer short of room: the leads are counted here too, and `interpret` is short. */
  brief = false
): VerifyHeader {
  /** A header of leads: in a sections or brief answer the counts, not the leads, with the call unless it is this one. */
  const lead = <H extends { first?: unknown; next?: string }>(header: H, section: VerifySection): H => {
    // Three leads or fewer cost less than the call that would name them.
    if (!sections && (!brief || !Array.isArray(header.first) || header.first.length <= 3)) return header;
    const { first: _first, next: _next, ...counts } = header;
    return { ...counts, ...(sections?.includes(section) ? {} : { next: sectionCall(section, callArgs) }) } as unknown as H;
  };
  return {
    ...(report.plannedChangeset ? { plannedChangeset: report.plannedChangeset } : {}),
    planned: report.planned,
    against: report.against,
    confidence: confidenceOf(report),
    interpret: changesetVerifyInterpret(report, sections ? { sections } : undefined, brief),
    summary: report.summary,
    ...(report.alreadyInBase ? { alreadyInBase: report.alreadyInBase } : {}),
    ...(report.onChangedFiles?.length ? { onChangedFiles: lead(onChangedFilesHeader(report.onChangedFiles, callArgs), "onChangedFiles") } : {}),
    ...(report.unreferencedChangedFiles?.length ? { unreferencedChangedFiles: lead(unreferencedFilesHeader(report.unreferencedChangedFiles, callArgs), "unreferencedChangedFiles") } : {}),
    ...(report.testsWithoutSketch?.length ? { testsWithoutSketch: lead(testsWithoutSketchHeader(report.testsWithoutSketch, callArgs), "testsWithoutSketch") } : {}),
    ...(report.descriptionOnly
      ? {
          descriptionOnly: {
            rangeKnown: report.descriptionOnly.rangeKnown,
            counts: report.descriptionOnly.counts,
            withoutSourceReference: report.descriptionOnly.withoutSourceReference.length,
            attention: report.descriptionOnly.attention,
          },
        }
      : {}),
    ...(report.subset ? { subset: report.subset, wholePlan: report.wholePlan } : {}),
  };
}

/** Which items a filter keeps: those touching an element with one of its ids or in one of its layers. */
export function filterKeeper(filter: VerifyFilter | undefined) {
  const ids =
    filter?.ids?.length || filter?.milestone ? new Set([...(filter.ids ?? []), ...(filter.milestone?.elements ?? [])]) : undefined;
  const layers = filter?.layers?.length ? new Set(filter.layers) : undefined;
  const keep = (...elementIds: string[]): boolean =>
    !(ids || layers) || elementIds.some((id) => (ids?.has(id) ?? false) || (layers?.has(id.split(".")[0]) ?? false));
  const keepRel = (...rels: VerifyRelationship[]) => keep(...rels.flatMap((r) => [r.source, r.target]));
  return { keep, keepRel, narrows: !!(ids || layers) };
}

/** The filter with both ids of each rename it names one of: they are one element. */
function withRenamedIds(filter: VerifyFilter, renames: VerifyReport["renames"]): VerifyFilter {
  const both = (ids: string[]) => [...new Set([...ids, ...(renames ?? []).flatMap((r) => (ids.includes(r.from) || ids.includes(r.to) ? [r.from, r.to] : []))])];
  return {
    ...filter,
    ...(filter.ids ? { ids: both(filter.ids) } : {}),
    ...(filter.milestone ? { milestone: { ...filter.milestone, elements: both(filter.milestone.elements) } } : {}),
  };
}

/**
 * The report narrowed to the items `filter` keeps (#1346). The summary is computed over those items,
 * never the whole plan's: a slice of a big plan reads as complete when its own elements are. The
 * whole plan's counts stay beside them in `wholePlan`, and
 * `subset` says what the numbers cover. A report the filter doesn't narrow is returned as it is.
 */
export function narrowVerifyReport<R extends VerifyReport>(report: R, filter: VerifyFilter | undefined): R {
  const { keep, keepRel, narrows } = filterKeeper(filter && withRenamedIds(filter, report.renames));
  if (!narrows || !filter || report.subset) return report;
  const e = report.elements;
  const r = report.relationships;
  const elements: VerifyReport["elements"] = {
    matched: e.matched.filter((m) => keep(m.planned, m.built)),
    divergent: e.divergent.filter((m) => keep(m.planned, m.built)),
    missing: e.missing.filter((m) => keep(m.planned)),
    unverifiable: e.unverifiable.filter((u) => keep(u.planned)),
    unplanned: e.unplanned.filter((u) => keep(u.id)),
    deletionsNotDone: e.deletionsNotDone.filter((d) => keep(d.planned, d.built)),
    ...(e.deletionsToCheck ? { deletionsToCheck: e.deletionsToCheck.filter((d) => keep(d.planned, d.built)) } : {}),
  };
  const relationships: VerifyReport["relationships"] = {
    matched: r.matched.filter((m) => keepRel(m.planned, m.built)),
    divergent: r.divergent.filter((m) => keepRel(m.planned, m.built)),
    missing: r.missing.filter((m) => keepRel(m.planned)),
    unverifiable: r.unverifiable.filter((u) => keepRel(u.planned)),
    unplanned: r.unplanned.filter((u) => keepRel(u)),
    deletionsNotDone: r.deletionsNotDone.filter((d) => keepRel(d.planned, d.built)),
    ...(r.testsToCheck ? { testsToCheck: r.testsToCheck.filter((m) => keepRel(m.planned)) } : {}),
    ...(r.suggestedToCheck ? { suggestedToCheck: r.suggestedToCheck.filter((m) => keepRel(m.planned)) } : {}),
    ...(r.callPathsToCheck ? { callPathsToCheck: r.callPathsToCheck.filter((m) => keepRel(m.planned)) } : {}),
    ...(r.deletionsToCheck ? { deletionsToCheck: r.deletionsToCheck.filter((m) => keepRel(m.planned)) } : {}),
  };
  // The links a rename moved go with it.
  const renames = report.renames?.filter((n) => keep(n.from, n.to)) ?? [];
  // Every planned change is in exactly one of these lists, or in a rename.
  const plannedIn = (s: { matched: unknown[]; divergent: unknown[]; missing: unknown[]; unverifiable: unknown[]; deletionsNotDone: unknown[] }) =>
    s.matched.length + s.divergent.length + s.missing.length + s.unverifiable.length + s.deletionsNotDone.length;
  // Planned changes the agent is left to check are in none of them (tests links, suggested links and deletions).
  const planned = {
    elements: plannedIn(elements) + (elements.deletionsToCheck?.length ?? 0) + renames.length,
    relationships:
      plannedIn(relationships) +
      renamedLinkCount(renames) +
      (relationships.testsToCheck?.length ?? 0) +
      (relationships.suggestedToCheck?.length ?? 0) +
      (relationships.callPathsToCheck?.length ?? 0) +
      (relationships.deletionsToCheck?.length ?? 0),
  };
  const summary = {
    elements: {
      ...countCategories(planned.elements, elements),
      ...(renames.length ? { renamed: renames.length } : {}),
      ...(elements.deletionsToCheck?.length ? { suggestedToCheck: elements.deletionsToCheck.length } : {}),
    },
    relationships: relationshipCounts(planned.relationships, { relationships, renames }),
  };
  const registered = elements.unverifiable.filter((u) => u.registeredByName).length;
  if (registered > 0) summary.elements.missingUnlessRegisteredByName = registered;

  const parts = [
    filter.milestone ? `milestone ${filter.milestone.milestones.join(", ")} (${filter.milestone.elements.length} elements in its scope)` : "",
    filter.ids?.length ? `${filter.ids.length} id${filter.ids.length === 1 ? "" : "s"}` : "",
    filter.layers?.length ? `layer${filter.layers.length === 1 ? "" : "s"} ${filter.layers.join(", ")}` : "",
  ].filter(Boolean);
  const scope = parts.join(" and ");
  // What the slice's counts leave out, said beside them. Evidence for the agent, not a ruling on the slice.
  const sliceNotes: string[] = [];
  if (report.descriptionOnly && report.summary.elements.unverifiable === report.summary.elements.planned && elements.unverifiable.length === planned.elements && planned.elements > 0) {
    sliceNotes.push(descriptionOnlyText(narrowDescriptionOnly(report.descriptionOnly, keep, planned.elements)));
  }
  if (planned.elements + planned.relationships === 0) {
    sliceNotes.push(
      elements.unplanned.length > 0 || relationships.unplanned.length > 0
        ? `No planned change touches the ${scope} given, but ${elements.unplanned.length} unplanned element change(s) and ${relationships.unplanned.length} unplanned relationship(s) do.`
        : `No planned change touches the ${scope} given: check the ids and layers.`
    );
  }
  const baseKept = elements.unverifiable.filter((u) => u.reason === ALREADY_IN_BASE_REASON).length;
  if (report.alreadyInBase && baseKept > 0) {
    sliceNotes.push(`${baseKept} of these planned element(s) are already in the base unchanged by the build and are not matched with themselves.`);
  }
  // Notes the comparison made after the lists were built (a committed plan, a symbol found only in a
  // file's text, an element the agent staged, an accepted gap) are on the whole report, not on the slice's lists.
  if (report.notes.length > 0) sliceNotes.push("The whole plan's notes (notes) may concern items in this slice.");
  const keptBase = {
    elements: elements.unverifiable.filter((u) => u.reason === ALREADY_IN_BASE_REASON).length,
    relationships: relationships.unverifiable.filter((u) => u.reason === REL_ALREADY_IN_BASE_REASON).length,
  };
  const kept = {
    ...report,
    ...(report.alreadyInBase
      ? {
          alreadyInBase: {
            ...(report.alreadyInBase.selfComparison ? { elements: report.alreadyInBase.elements, relationships: report.alreadyInBase.relationships, selfComparison: true as const } : keptBase),
            ...(report.alreadyInBase.emptyRecord ? { emptyRecord: true as const } : {}),
            planCommitted: report.alreadyInBase.planCommitted,
          },
        }
      : {}),
    notes: [`For the ${scope} given (${planned.elements} planned elements, ${planned.relationships} planned relationships). The whole plan's counts are in wholePlan.`, ...sliceNotes, ...report.notes],
    summary,
    elements,
    relationships,
    renames: renames.length ? renames : undefined,
    subset: {
      filter: shownFilter(filter),
      planned,
      note:
        `summary is over the ${planned.elements} planned elements and ${planned.relationships} relationships the filter keeps, ` +
        "with the unplanned changes touching them; wholePlan has the whole plan's, which a slice's completeness does not speak for." +
        (report.unreferencedChangedFiles?.length || report.testsWithoutSketch?.length
          ? " unreferencedChangedFiles and testsWithoutSketch are files no element names, so there is nothing to narrow them by: they are over the whole range."
          : ""),
    },
    wholePlan: { summary: report.summary },
    ...(report.descriptionOnly ? { descriptionOnly: narrowDescriptionOnly(report.descriptionOnly, keep, planned.elements) } : {}),
    // The elements the range's files name, kept by the same filter as the plan's (#2817). An empty list stays: none for this slice.
    ...(report.onChangedFiles ? { onChangedFiles: report.onChangedFiles.filter((l) => keep(l.id)) } : {}),
    ...(report.sourceReferences
      ? {
          sourceReferences: {
            ...report.sourceReferences,
            ...(report.sourceReferences.next ? { next: `(whole plan) ${report.sourceReferences.next}` } : {}),
            missing: report.sourceReferences.missing.filter((g) => keep(g.planned, g.built)),
            ...(report.sourceReferences.stale ? { stale: report.sourceReferences.stale.filter((l) => keep(l.planned)) } : {}),
            ...(report.sourceReferences.unreferenced
              ? { unreferenced: report.sourceReferences.unreferenced.filter((u) => keep(u.planned)) }
              : {}),
          },
        }
      : {}),
    ...(report.acceptedGaps
      ? {
          acceptedGaps: {
            ...report.acceptedGaps,
            contradicted: report.acceptedGaps.contradicted.filter((g) => keep(g.element, g.builtElement)),
            ...(report.acceptedGaps.preexisting
              ? { preexisting: report.acceptedGaps.preexisting.filter((g) => keep(g.element, g.builtElement)) }
              : {}),
          },
        }
      : {}),
  } as R;
  return kept;
}

/** A description-only check over the elements the filter keeps, its counts taken from them. */
function narrowDescriptionOnly(check: DescriptionOnlyCheck, keep: (...ids: string[]) => boolean, planned: number): DescriptionOnlyCheck {
  const kept = check.elements.filter((el) => keep(el.id));
  const counts = { elements: planned, filesChanged: 0, filesUnchanged: 0, symbolsFound: 0, symbolsNotFound: 0 };
  for (const el of kept) {
    for (const f of el.files) {
      if (f.changed === true) counts.filesChanged++;
      if (f.changed === false) counts.filesUnchanged++;
    }
    for (const sym of el.symbols) {
      if (sym.found === "found") counts.symbolsFound++;
      if (sym.found === "not-found") counts.symbolsNotFound++;
    }
  }
  return {
    elements: kept,
    withoutSourceReference: check.withoutSourceReference.filter((id) => keep(id)),
    rangeKnown: check.rangeKnown,
    counts,
    attention: check.attention.filter((line) => keep(line.split(": ")[0])),
  };
}

function compactExtraction(extraction: VerifyExtraction): CompactExtraction {
  const share = extraction.asBuilt;
  return {
    applied: extraction.applied,
    reason: extraction.reason,
    ...(extraction.analyzer ? { analyzer: extraction.analyzer } : {}),
    ...(extraction.unindexedFiles?.length ? { unindexedFiles: extraction.unindexedFiles } : {}),
    ...(share
      ? {
          asBuilt: {
            record: share.record,
            elements: share.elements,
            relationships: share.relationships,
            ...(share.editedAfterExtraction?.length ? { editedAfterExtraction: share.editedAfterExtraction.length } : {}),
            ...(share.copiedFromPlan?.length ? { copiedFromPlan: share.copiedFromPlan.length } : {}),
          },
        }
      : {}),
  };
}

/**
 * The compact form of a verify report (see the section comment above). With `detail: "full"` the
 * report itself (each list a page when `limit` or `offset` is given); with `sections`, only those sections in full; otherwise the compact report, with a
 * note when `layers` or `ids` were given without sections (they narrow sections only).
 */
export function compactVerifyReport<R extends VerifyReport & { plannedChangeset?: { id: string; name: string } }>(
  whole: R,
  options: CompactVerifyOptions = {}
): R | CompactVerifyReport | VerifySectionsReport {
  const filter: VerifyFilter = {
    ...(options.layers?.length ? { layers: options.layers } : {}),
    ...(options.ids?.length ? { ids: options.ids } : {}),
    ...(options.milestone ? { milestone: options.milestone } : {}),
  };
  const filtered = Object.keys(filter).length > 0;
  // ids and layers narrow the counts too, not only the lists (#1346).
  const report = filtered ? narrowVerifyReport(whole, filter) : whole;
  // sections come first (#2163): detail: "full" with them gives those sections whole, as changeset_brief does.
  if (options.sections && options.sections.length > 0) {
    return verifySections(whole, options.sections, filtered ? filter : undefined, { limit: options.limit, offset: options.offset, whole: options.detail === "full", callArgs: options.callArgs });
  }
  if (options.detail === "full") {
    if (options.limit === undefined && !options.offset) return { ...report, confidence: confidenceOf(report), interpret: changesetVerifyInterpret(report) };
    return pageVerifyReport(report, { limit: options.limit, offset: options.offset }, options.callArgs);
  }

  // A later page follows the first answer: the leads and the explanation are not said again (#2739).
  const later = (options.offset ?? 0) > 0;
  const giveWay = options.giveWay ?? 0;
  const counts: Record<string, number> = {};
  const pager = new PagedLists({ limit: options.limit, offset: options.offset }, VERIFY_LIST_LIMIT);
  const missing = [
    ...report.elements.missing.map(
      (m) =>
        `${m.planned} (${m.op}): ${m.reason}` +
        (m.candidates?.length ? ` [candidates: ${firstIds(m.candidates)}]` : "") +
        (m.movedCandidates?.length
          ? ` [possibly moved, confirm in the code: ${m.movedCandidates.slice(0, IDS_PER_LINE).map(movedCandidateText).join("; ")}]`
          : "") +
        (m.fields?.length ? ` [fields: ${m.fields.map((f) => f.field).join(", ")}]` : "")
    ),
    ...report.relationships.missing.map((m) => `${relLine(m.planned)}: ${m.reason}`),
  ];
  const divergent = [
    ...report.elements.divergent.map(
      (d) => `${d.planned}${d.built !== d.planned ? ` → ${d.built}` : ""}: ${fieldsLine(d.fields)}${probableMark(d)}`
    ),
    ...report.relationships.divergent.map((d) => `${relLine(d.planned)}: ${fieldsLine(d.fields)}${probableMark(d)}`),
  ];
  const probable = report.elements.matched
    .filter((m) => m.match === "probable")
    .map((m) => `${m.planned} → ${m.built}: ${m.reason}`);
  const deletionsNotDone = [
    ...report.elements.deletionsNotDone.map((d) => d.built),
    ...report.relationships.deletionsNotDone.map((d) => relLine(d.built)),
  ];
  const unverifiable = unverifiableLines(report);

  const unplanned: CompactUnplanned = {
    elements: {
      total: report.elements.unplanned.length,
      byChange: countBy(report.elements.unplanned, (u) => u.change),
      byType: countBy(report.elements.unplanned, (u) => `${u.layer}.${u.type}`),
    },
    relationships: {
      total: report.relationships.unplanned.length,
      byChange: countBy(report.relationships.unplanned, (u) => u.change),
      byType: countBy(report.relationships.unplanned, (u) => `${typeOf(u.source)} --${u.predicate}--> ${typeOf(u.target)}`),
    },
  };

  let sourceReferences: CompactSourceReferences | undefined;
  if (report.sourceReferences) {
    const refs = report.sourceReferences;
    const where = (g: SourceReferenceGap) => g.missing.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ");
    const lines = refs.missing.map(
      (g) =>
        `${g.planned}${g.built !== g.planned ? ` → ${g.built}` : ""}: ${where(g)} ` +
        (g.builtByAgent ? "(built by the agent: copied once you confirm it in ids)" : g.match === "probable" ? `(probable: ${g.matchReason})` : "(exact)")
    );
    sourceReferences = {
      missing: cappedList(lines, "sourceReferences.missing", counts, pager),
      ...(refs.stale?.length
        ? {
            stale: cappedList(
              refs.stale.map(staleLine),
              "sourceReferences.stale",
              counts,
              pager
            ),
          }
        : {}),
      ...(refs.unreferenced?.length
        ? {
            unreferenced: cappedList(
              refs.unreferenced.map(
                (u) =>
                  `${u.planned} (${u.result})` +
                  (u.candidates?.length
                    ? `: may be ${u.candidates
                        .slice(0, SOURCE_CANDIDATES_SHOWN)
                        .map((c) => `${c.file}${c.symbol ? `#${c.symbol}` : ""} (${c.evidence})`)
                        .join(", ")}` +
                      (u.candidates.length > SOURCE_CANDIDATES_SHOWN
                        ? `, +${u.candidates.length - SOURCE_CANDIDATES_SHOWN} more (sections: ["sourceReferences"] lists them)`
                        : "")
                    : "")
              ),
              "sourceReferences.unreferenced",
              counts,
              pager
            ),
          }
        : {}),
      ...(refs.next ? { next: refs.next } : {}),
    };
  }

  const header = headerOf(report, options.callArgs, later ? [] : undefined, giveWay >= 2);
  const readingNote = <K extends string>(key: K, note: string) => (giveWay >= 1 ? {} : ({ [key]: note } as Record<K, string>));
  /** A list the header or the footer carries, a page like the others when it has entries. */
  const paged = (list: string[], name: string) => (list.length > 0 ? cappedList(list, name, counts, pager) : list);
  const extraction = report.extraction && compactExtraction(report.extraction);
  const out: CompactVerifyReport = {
    detail: "compact",
    ...header,
    ...(header.descriptionOnly ? { descriptionOnly: { ...header.descriptionOnly, attention: paged(header.descriptionOnly.attention, "descriptionOnly.attention") } } : {}),
    ...(report.warning ? { warning: giveWay >= 1 && header.confidence.because.includes(report.warning) ? WARNING_IN_CONFIDENCE : report.warning } : {}),
    missing: cappedList(missing, "missing", counts, pager),
    divergent: cappedList(divergent, "divergent", counts, pager),
    probable: cappedList(probable, "probable", counts, pager),
    ...(report.renames?.length
      ? {
          renames: cappedList(
            report.renames.map(renameText),
            "renames",
            counts,
            pager
          ),
          ...readingNote("renamesNote", RENAMES_NOTE),
        }
      : {}),
    ...(deletionsNotDone.length > 0 ? { deletionsNotDone: cappedList(deletionsNotDone, "deletionsNotDone", counts, pager) } : {}),
    unverifiable: cappedList(unverifiable, "unverifiable", counts, pager),
    ...(report.relationships.testsToCheck?.length
      ? {
          testsToCheck: cappedList(
            testsLines(report.relationships.testsToCheck),
            "testsToCheck",
            counts,
            pager
          ),
          ...readingNote("testsToCheckNote", TESTS_LINKS_TO_CHECK_NOTE),
        }
      : {}),
    ...(report.relationships.suggestedToCheck?.length || report.elements.deletionsToCheck?.length
      ? {
          suggestedToCheck: cappedList(
            [
              ...(report.elements.deletionsToCheck ?? []).map((d) => `delete ${d.planned}: suggested by extraction, not decided`),
              ...(report.relationships.suggestedToCheck ?? []).map((m) => `${relLine(m.planned)}: ${m.reason}`),
            ],
            "suggestedToCheck",
            counts,
            pager
          ),
          ...readingNote("suggestedToCheckNote", SUGGESTED_TO_CHECK_NOTE),
        }
      : {}),
    ...(report.relationships.callPathsToCheck?.length
      ? {
          callPathsToCheck: cappedList(
            report.relationships.callPathsToCheck.map((m) => `${relLine(m.planned)}: ${m.reason}`),
            "callPathsToCheck",
            counts,
            pager
          ),
          ...readingNote("callPathsToCheckNote", CALL_PATHS_TO_CHECK_NOTE),
        }
      : {}),
    ...(report.relationships.deletionsToCheck?.length
      ? {
          deletionsToCheck: cappedList(
            report.relationships.deletionsToCheck.map((m) => `delete ${relLine(m.planned)}: ${m.reason}`),
            "deletionsToCheck",
            counts,
            pager
          ),
          ...readingNote("deletionsToCheckNote", DELETIONS_TO_CHECK_NOTE),
        }
      : {}),
    unplanned,
    ...(sourceReferences ? { sourceReferences } : {}),
    ...(extraction ? { extraction: extraction.unindexedFiles ? { ...extraction, unindexedFiles: paged(extraction.unindexedFiles, "extraction.unindexedFiles") } : extraction } : {}),
    ...(report.acceptedGaps
      ? {
          acceptedGaps: {
            checked: report.acceptedGaps.checked,
            contradicted: paged(report.acceptedGaps.contradicted.map((g) => acceptedGapLine({ ...g, contradictedBy: g.evidence })), "acceptedGaps.contradicted"),
            ...(report.acceptedGaps.preexisting?.length ? { preexisting: report.acceptedGaps.preexisting.length } : {}),
          },
        }
      : {}),
    notes: report.notes,
    page: pager.page(),
    more: "",
  };
  if (giveWay >= 1 && [report.renames, report.relationships.testsToCheck, report.relationships.suggestedToCheck, report.elements.deletionsToCheck, report.relationships.callPathsToCheck, report.relationships.deletionsToCheck].some((list) => list?.length)) {
    out.notesLeftOut = READING_NOTES_LEFT_OUT;
  }
  if (Object.keys(counts).length > 0) out.counts = counts;
  out.page = pager.page();
  if (giveWay >= 2 || later) return briefened(out, report, pager, options.callArgs, giveWay);
  out.more =
    "Unplanned changes are counted per type (sections: [\"unplanned\"] lists them, layers or ids narrow it); " +
    'matches are counted in summary (sections: ["matched"] lists them with their notes and unverifiable fields). ' +
    (report.extraction?.asBuilt?.agentAdded?.length
      ? 'The as-built share is in counts: sections: ["extraction"] lists extraction.asBuilt.agentAdded (why each one ' +
        "doesn't count). "
      : "") +
    (divergent.length > 0
      ? 'Each divergent item in sections: ["divergent"] carries takeBuilt: ready calls that take the built value. ' +
        "Judge each first (the build may be what is wrong); they are offered, never applied. Description notes are never offered. "
      : "") +
    (report.elements.matched.some((m) => m.takeBuilt) ? 'A match whose lifecycle moved carries takeBuilt in sections: ["matched"]. ' : "") +
    (report.elements.unplanned.length + report.relationships.unplanned.length > 0
      ? 'Each unplanned item in sections: ["unplanned"] carries takeBuilt too: a ready model_add for an element the build added (with a relationship_add for each of its links to the plan or the model), a ready relationship_add for a link (once: a link to an element the build added is sent with that element, and its takeBuiltWith names it), and a ready model_delete for an element the build deleted that the plan does not (several can go in one ids list). Send the ones you agree belong in the plan; nothing is copied for you. '
      : "") +
    nextPageSentence(pager, options.callArgs) +
    (unverifiable.some((line) => line.includes(" more)")) || missing.some((line) => line.includes(" more]"))
      ? `A line that groups several items shows its first ${IDS_PER_LINE} ids (sections: ["unverifiable"] or ["missing"] lists every one). `
      : "") +
    (report.relationships.callPathsToCheck?.length ? 'sections: ["callPathsToCheck"] lists the planned links with a call path between their ends, with each path. ' : "") +
    (report.relationships.testsToCheck?.length ? 'sections: ["testsToCheck"] lists the planned tests links to check, with the note on what checking means. ' : "") +
    (report.relationships.deletionsToCheck?.length ? 'sections: ["deletionsToCheck"] lists the planned relationship deletes to check, with the files to read. ' : "") +
    `Pass detail: "full" for every field (its lists in pages when large), or sections: [...] for only some sections, in full (${VERIFY_SECTIONS.join(", ")}).`;
  return out;
}

/**
 * A compact report short of room, or a later page (#2673): no evidence row that counts nothing, the
 * lifecycle note cut to a few moves, and `more` says only what was counted here and how to read it.
 */
function briefened(out: CompactVerifyReport, report: VerifyReport, pager: PagedLists, callArgs: Record<string, unknown> | undefined, giveWay: number): CompactVerifyReport {
  const counted = (["onChangedFiles", "unreferencedChangedFiles", "testsWithoutSketch"] as const).filter((section) => out[section] && !out[section].first);
  const unplanned = report.elements.unplanned.length + report.relationships.unplanned.length;
  const notes = out.notes.map(briefNote);
  const cut = giveWay >= 3 ? notes.map(cutNote) : notes;
  return {
    ...out,
    interpret: { ...out.interpret, evidence: out.interpret.evidence.filter((e) => e.count !== 0) },
    notes: cut,
    ...(cut.some((note, i) => note !== notes[i]) ? { notesLeftOut: [out.notesLeftOut, NOTES_CUT_SHORT].filter(Boolean).join(" ") } : {}),
    more:
      (counted.length ? `Counted here, not listed: the leads of ${counted.join(", ")}; sections: ${JSON.stringify(counted)} lists them. ` : "") +
      nextPageSentence(pager, callArgs) +
      (unplanned ? 'sections: ["unplanned"] lists the unplanned changes, each with takeBuilt calls to judge before sending. ' : "") +
      (report.elements.divergent.length + report.relationships.divergent.length ? 'sections: ["divergent"] items carry takeBuilt too. ' : "") +
      (report.elements.matched.some((m) => m.takeBuilt) ? 'A match whose lifecycle moved carries takeBuilt in sections: ["matched"]. ' : "") +
      `Pass detail: "full" for every field, interpret whole (its lists in pages when large), or sections: [...] for some in full${giveWay >= 3 ? "" : ` (${VERIFY_SECTIONS.join(", ")})`}.`,
  };
}

/** `holder` with each list it holds directly as a page of `pager`, named `<path><field>`. */
export function pagedArrays<T extends object>(pager: PagedLists, holder: T, path = ""): T {
  return Object.fromEntries(Object.entries(holder).map(([key, value]) => [key, Array.isArray(value) ? pager.list(`${path}${key}`, value) : value])) as T;
}

/**
 * What a full report whose lists `pager` paged says of the pages: `page`, and `more`, which says first that this
 * is not the whole report and names the call for the next page.
 */
export function fullReportPage(pager: PagedLists, callArgs?: Record<string, unknown>): { more: string; page: MultiListPage } {
  const short = Object.keys(pager.pages).length > 0;
  const longest = Math.max(1, ...Object.values(pager.totals));
  return {
    more: [
      short ? "Not the whole report: every field is here, each list a page, and what counts or judges the report is over everything." : "",
      nextPageSentence(pager, callArgs).trim(),
      short ? 'sections: [...] without detail: "full" reads one list of it at a time, sized by itself.' : "",
    ]
      .filter(Boolean)
      .join(" "),
    page: { ...pager.page(), limit: Math.min(pager.limit, longest) },
  };
}

/**
 * The full report with every list a page (#2885): the same fields, one `limit` and `offset` over all the lists,
 * each list's true length in `page.totals` and the next call in `more`. The lists are the report's own, those of
 * `elements` and `relationships`, and those under sourceReferences, extraction, extraction.asBuilt,
 * acceptedGaps and descriptionOnly. confidence and interpret are over everything.
 */
export function pageVerifyReport<R extends VerifyReport>(report: R, page: PageArgs, callArgs?: Record<string, unknown>): R & VerifyReportPage {
  const pager = new PagedLists(page, Number.MAX_SAFE_INTEGER);
  const lists: VerifyReport = {
    ...pagedArrays(pager, report),
    elements: pagedArrays(pager, report.elements, "elements."),
    relationships: pagedArrays(pager, report.relationships, "relationships."),
    ...(report.sourceReferences ? { sourceReferences: pagedArrays(pager, report.sourceReferences, "sourceReferences.") } : {}),
    ...(report.extraction
      ? { extraction: { ...pagedArrays(pager, report.extraction, "extraction."), ...(report.extraction.asBuilt ? { asBuilt: pagedArrays(pager, report.extraction.asBuilt, "extraction.asBuilt.") } : {}) } }
      : {}),
    ...(report.acceptedGaps ? { acceptedGaps: pagedArrays(pager, report.acceptedGaps, "acceptedGaps.") } : {}),
    ...(report.descriptionOnly ? { descriptionOnly: pagedArrays(pager, report.descriptionOnly, "descriptionOnly.") } : {}),
  };
  return {
    ...fullReportPage(pager, callArgs),
    ...(lists as R),
    confidence: confidenceOf(report),
    interpret: changesetVerifyInterpret(report, pager.offset ? { sections: [] } : undefined),
  };
}

/** What a paged full report adds to the report. */
export interface VerifyReportPage {
  confidence: VerifyConfidence;
  interpret: VerifyInterpret;
  page: MultiListPage;
  more: string;
}

/**
 * Only the named sections, each in full, under the header. `filter` keeps the items that touch an
 * element in its layers or with its ids (a match by either its planned or built element, a
 * relationship by either end).
 */
export function verifySections(
  whole: VerifyReport & { plannedChangeset?: { id: string; name: string } },
  sections: readonly VerifySection[],
  filter?: VerifyFilter,
  page: { limit?: number; offset?: number; /** The sections whole, not a page of each (`detail: "full"`). */ whole?: boolean; /** The call's own arguments, for the exact next-page call. */ callArgs?: Record<string, unknown> } = {}
): VerifySectionsReport {
  const report = narrowVerifyReport(whole, filter);
  const names = [...new Set(sections)];
  const pager = new PagedLists(page.whole ? { limit: Number.MAX_SAFE_INTEGER, offset: 0 } : page, VERIFY_SECTION_PAGE_SIZE);
  /** A section's two lists, each a page, named `<section>.elements` and `<section>.relationships`. */
  const paged = <E, R>(section: string, lists: { elements: E[]; relationships: R[] }) => ({
    elements: pager.list(`${section}.elements`, lists.elements),
    relationships: pager.list(`${section}.relationships`, lists.relationships),
  });
  const { keep, keepRel } = filterKeeper(filter && withRenamedIds(filter, whole.renames));
  const pick = <E, R>(elements: E[], relationships: R[], elementIds: (e: E) => string[], rels: (r: R) => VerifyRelationship[]) => ({
    elements: elements.filter((e) => keep(...elementIds(e))),
    relationships: relationships.filter((r) => keepRel(...rels(r))),
  });
  const matchIds = (m: { planned: string; built: string }) => [m.planned, m.built];
  const relMatch = (m: { planned: VerifyRelationship; built: VerifyRelationship }) => [m.planned, m.built];

  const out: VerifySectionsReport = {
    detail: "compact",
    ...headerOf(report, page.callArgs, names),
    sections: names,
    ...(filterKeeper(filter).narrows ? { filter: shownFilter(filter!) } : {}),
    page: pager.page(),
    more: "",
  };
  const notes: string[] = [];
  const e = report.elements;
  const r = report.relationships;
  for (const name of names) {
    switch (name) {
      case "missing":
        out.missing = paged("missing", pick(e.missing, r.missing, (m) => [m.planned], (m) => [m.planned]));
        break;
      case "divergent":
        out.divergent = paged("divergent", pick(e.divergent, r.divergent, matchIds, relMatch));
        break;
      case "probable":
        out.probable = paged(
          "probable",
          pick<ElementMatch | DivergentElement, RelationshipMatch | DivergentRelationship>(
            [...e.matched, ...e.divergent].filter((m) => m.match === "probable"),
            [...r.matched, ...r.divergent].filter((m) => m.match === "probable"),
            matchIds,
            relMatch
          )
        );
        break;
      case "matched":
        out.matched = paged("matched", pick(e.matched, r.matched, matchIds, relMatch));
        break;
      case "renames":
        out.renames = { note: RENAMES_NOTE, renames: pager.list("renames", report.renames ?? []) };
        break;
      case "unverifiable":
        out.unverifiable = paged("unverifiable", pick(e.unverifiable, r.unverifiable, (u) => [u.planned], (u) => [u.planned]));
        break;
      case "testsToCheck":
        out.testsToCheck = {
          note: TESTS_LINKS_TO_CHECK_NOTE,
          relationships: pager.list(
            "testsToCheck",
            (r.testsToCheck ?? []).filter((m) => keepRel(m.planned))
          ),
        };
        break;
      case "suggestedToCheck":
        out.suggestedToCheck = {
          note: SUGGESTED_TO_CHECK_NOTE,
          relationships: pager.list(
            "suggestedToCheck",
            (r.suggestedToCheck ?? []).filter((m) => keepRel(m.planned))
          ),
          deletions: pager.list(
            "suggestedToCheck.deletions",
            (e.deletionsToCheck ?? []).filter((d) => keep(d.planned, d.built))
          ),
        };
        break;
      case "callPathsToCheck":
        out.callPathsToCheck = {
          note: CALL_PATHS_TO_CHECK_NOTE,
          relationships: pager.list(
            "callPathsToCheck",
            (r.callPathsToCheck ?? []).filter((m) => keepRel(m.planned))
          ),
        };
        break;
      case "deletionsToCheck":
        out.deletionsToCheck = {
          note: DELETIONS_TO_CHECK_NOTE,
          relationships: pager.list(
            "deletionsToCheck",
            (r.deletionsToCheck ?? []).filter((m) => keepRel(m.planned))
          ),
        };
        break;
      case "unplanned":
        out.unplanned = paged("unplanned", pick(e.unplanned, r.unplanned, (u) => [u.id], (u) => [u]));
        break;
      case "deletionsNotDone":
        out.deletionsNotDone = paged("deletionsNotDone", pick(e.deletionsNotDone, r.deletionsNotDone, matchIds, relMatch));
        break;
      case "sourceReferences":
        if (!report.sourceReferences) {
          notes.push("No source references to copy or to check: no matched plan element lacks one its as-built match has, and each location the plan's elements name is in the code.");
          break;
        }
        out.sourceReferences = {
          ...report.sourceReferences,
          missing: pager.list(
            "sourceReferences.missing",
            report.sourceReferences.missing.filter((g) => keep(g.planned, g.built))
          ),
          ...(report.sourceReferences.stale
            ? { stale: pager.list("sourceReferences.stale", report.sourceReferences.stale.filter((l) => keep(l.planned))) }
            : {}),
          ...(report.sourceReferences.unreferenced
            ? { unreferenced: pager.list("sourceReferences.unreferenced", report.sourceReferences.unreferenced.filter((u) => keep(u.planned))) }
            : {}),
        };
        break;
      case "extraction":
        if (report.extraction) {
          const share = report.extraction.asBuilt;
          out.extraction = {
            ...report.extraction,
            ...(report.extraction.unindexedFiles ? { unindexedFiles: pager.list("extraction.unindexedFiles", report.extraction.unindexedFiles) } : {}),
            ...(share
              ? {
                  asBuilt: {
                    ...share,
                    ...(share.agentAdded ? { agentAdded: pager.list("extraction.asBuilt.agentAdded", share.agentAdded) } : {}),
                    ...(share.editedAfterExtraction
                      ? { editedAfterExtraction: pager.list("extraction.asBuilt.editedAfterExtraction", share.editedAfterExtraction) }
                      : {}),
                    ...(share.copiedFromPlan ? { copiedFromPlan: pager.list("extraction.asBuilt.copiedFromPlan", share.copiedFromPlan) } : {}),
                    ...(share.declaredExtracted ? { declaredExtracted: pager.list("extraction.asBuilt.declaredExtracted", share.declaredExtracted) } : {}),
                  },
                }
              : {}),
          };
        } else notes.push("No extraction section: the report has none.");
        break;
      case "acceptedGaps":
        if (!report.acceptedGaps) {
          notes.push("No accepted gaps on the plan's elements.");
          break;
        }
        out.acceptedGaps = {
          ...report.acceptedGaps,
          contradicted: pager.list(
            "acceptedGaps.contradicted",
            report.acceptedGaps.contradicted.filter((g) => keep(g.element, g.builtElement))
          ),
          ...(report.acceptedGaps.preexisting
            ? { preexisting: pager.list("acceptedGaps.preexisting", report.acceptedGaps.preexisting.filter((g) => keep(g.element, g.builtElement))) }
            : {}),
        };
        break;
      case "onChangedFiles":
        if (!report.onChangedFiles) {
          notes.push("No onChangedFiles: no model element outside the plan and the as-built record is sourced to a file the range changed (or the as-built range is unknown).");
          break;
        }
        out.changedFileLeads = {
          note: ON_CHANGED_FILES_NOTE,
          leads: pager.list(
            "onChangedFiles",
            report.onChangedFiles.filter((l) => keep(l.id))
          ),
        };
        break;
      case "unreferencedChangedFiles":
        if (!report.unreferencedChangedFiles) {
          notes.push("No unreferencedChangedFiles: every file the range changed is named by an element's source reference (or the as-built range is unknown).");
          break;
        }
        out.unreferencedFiles = { note: UNREFERENCED_CHANGED_FILES_NOTE, files: pager.list("unreferencedChangedFiles", report.unreferencedChangedFiles) };
        break;
      case "testsWithoutSketch":
        if (!report.testsWithoutSketch) {
          notes.push("No testsWithoutSketch: every case in the test files the range changed has a sketch, or a rule sets its file aside (or the as-built range is unknown).");
          break;
        }
        out.testFilesWithoutSketch = { note: TESTS_WITHOUT_SKETCH_NOTE, files: pager.list("testsWithoutSketch", report.testsWithoutSketch) };
        break;
      case "notes":
        out.notes = pager.list("notes", report.notes);
        break;
    }
  }
  // The header carries this list whatever the sections asked for: a page like the others.
  if (out.descriptionOnly?.attention.length) out.descriptionOnly = { ...out.descriptionOnly, attention: pager.list("descriptionOnly.attention", out.descriptionOnly.attention) };
  out.page = pager.page();
  // Whole lists have no page to continue: the limit says how long the longest is, not a size they were cut to.
  if (page.whole) out.page = { ...out.page, limit: Math.max(1, ...Object.values(out.page.totals)) };
  out.more = [
    ...notes,
    nextPageSentence(pager, page.callArgs).trim(),
    `Only the sections asked for are returned (${names.join(", ")})` +
      (page.whole ? ", whole (detail: \"full\")" : "") +
      (out.filter ? ", for the items the filter keeps" : "") +
      '. Call without sections for the compact report, or with detail: "full" and no sections for every field.',
  ]
    .filter(Boolean)
    .join(" ");
  return out;
}

// ---------------------------------------------------------------------------
// Planned side
// ---------------------------------------------------------------------------

/**
 * The net changes of a changeset, replayed in sequence order: an add later updated is an add, an
 * add later deleted is nothing, a relationship added and then removed is nothing.
 *
 * `resolve` maps UUIDs to dotted paths (pass `graph.resolve` from the changeset's own graph);
 * `lookup` supplies an element's record when a delete carries no `before` snapshot.
 */
export function planFromChangeset(
  changeset: Changeset,
  context: { resolve?: (id: string) => string; lookup?: (id: string) => GraphElement | undefined } = {}
): Plan {
  const resolve = context.resolve ?? ((id: string) => id);
  const notes: string[] = [];
  const elements = new Map<string, PlannedElementChange & { before?: VerifyElement }>();
  const relationships = new Map<string, PlannedRelationshipChange>();
  /** By element id: the source locations an update took off it (#2685). */
  const takenOff = new Map<string, SourceLocation[]>();

  const changes = [...(changeset.changes as StagedChange[])]
    .map((change, index) => ({ change, index }))
    .sort((a, b) => (a.change.sequenceNumber ?? a.index) - (b.change.sequenceNumber ?? b.index));

  for (const { change, index } of changes) {
    const where = `change #${change.sequenceNumber ?? index} (${change.type} ${change.elementId})`;

    if (change.type === "relationship-add" || change.type === "relationship-delete") {
      const rel = readRelationship(change, resolve);
      if (!rel) {
        notes.push(`Skipped ${where}: it does not name a source, predicate and target.`);
        continue;
      }
      const key = relKey(rel);
      const previous = relationships.get(key);
      if (change.type === "relationship-add") {
        // Re-adding a relationship this changeset removed restores it: no net change.
        if (previous?.op === "delete") relationships.delete(key);
        else relationships.set(key, { ...rel, op: "add" });
      } else {
        if (previous?.op === "add") relationships.delete(key);
        else relationships.set(key, { ...rel, op: "delete" });
      }
      continue;
    }

    const id = resolve(change.elementId);
    const previous = elements.get(id);

    if (change.type === "add" || change.type === "update") {
      if (!change.after) {
        notes.push(`Skipped ${where}: it has no element data.`);
        continue;
      }
      const record = toVerifyElement(change.after, change.layerName, id);
      if (change.type === "update" && readStagedSourceReference(change.after).present) {
        const kept = new Set(locationsOfReference(record.sourceReference).map(locationKey));
        const gone = locationsOfReference(stagedSourceReference(change.before)).filter((l) => !kept.has(locationKey(l)));
        if (gone.length > 0) takenOff.set(id, [...(takenOff.get(id) ?? []), ...gone]);
      }
      // A snapshot that says nothing about the source reference keeps the element's, as landing it does (#2335).
      if (change.type === "update" && !readStagedSourceReference(change.after).present) {
        const kept = previous?.sourceReference ?? context.lookup?.(id)?.sourceReference;
        if (kept) record.sourceReference = kept;
      }
      if (change.type === "add" && previous?.op !== "delete") {
        elements.set(id, { ...record, op: "add" });
      } else if (previous?.op === "add") {
        elements.set(id, { ...(previous.createdAt ? { createdAt: previous.createdAt } : {}), ...record, op: "add" });
      } else {
        const before =
          previous?.before ??
          (change.before ? toVerifyElement(change.before, change.layerName, id) : undefined);
        const fields = before ? changedFields(before, record) : undefined;
        elements.set(id, {
          ...record,
          op: "update",
          ...(before && fields
            ? { before, changedFields: fields, baseValues: Object.fromEntries(fields.map((f) => [f, fieldValue(before, f)])) }
            : {}),
        });
      }
      continue;
    }

    if (change.type === "delete") {
      if (previous?.op === "add") {
        elements.delete(id);
        continue;
      }
      const known = context.lookup?.(id);
      const before =
        previous?.before ??
        (change.before
          ? toVerifyElement(change.before, change.layerName, id)
          : known
            ? fromGraphElement(known)
            : fromId(id, change.layerName));
      elements.set(id, { ...before, id, op: "delete", before });
      continue;
    }

    notes.push(`Skipped ${where}: unknown change type.`);
  }

  return {
    label: changeset.name,
    elements: [...elements.values()].map(({ before: _before, ...rest }) => {
      // A location a later change put back is not removed.
      const last = new Set(locationsOfReference(rest.sourceReference).map(locationKey));
      const removed = (takenOff.get(rest.id) ?? []).filter((l) => !last.has(locationKey(l)));
      return removed.length > 0 && rest.op !== "delete" ? { ...rest, removedLocations: removed } : rest;
    }),
    relationships: [...relationships.values()],
    notes,
  };
}

/** The planned side of a changeset, read through its projected graph over the model. */
export async function planFromModel(model: Model, changeset: Changeset): Promise<Plan> {
  const graph = await ChangesetGraph.build(model, changeset);
  return planFromChangeset(changeset, {
    resolve: (id) => graph.resolve(id),
    lookup: (id) => graph.getElement(id),
  });
}

// ---------------------------------------------------------------------------
// Built side
// ---------------------------------------------------------------------------

/** The built world of an as-built changeset: base + its changes, with what it changed. */
export function builtFromGraph(graph: ChangesetGraph, label = graph.changeset.name): BuiltSide {
  const elements: BuiltElement[] = [];
  const changedElements: BuiltElement[] = [];
  for (const element of graph.elements.values()) {
    const staged =
      element.status === "added" ||
      (element.status === "updated" &&
        !sameValue(element.sourceReference ?? null, (element.before && stagedSourceReference(element.before)) ?? null));
    const current = fromGraphElement(element);
    let updatedFrom: Record<string, unknown> | undefined;
    if (element.status === "updated" && element.before) {
      const before = toVerifyElement(element.before, element.layer, element.id);
      updatedFrom = Object.fromEntries(changedFields(before, current).map((f) => [f, fieldValue(before, f)]));
      if (!sameValue(current.sourceReference ?? null, before.sourceReference ?? null)) updatedFrom.source_reference = before.sourceReference ?? null;
    }
    const built: BuiltElement = {
      ...current,
      ...(element.status !== "unchanged" ? { change: element.status } : {}),
      ...(staged ? { stagedProvenance: element.sourceReference?.provenance ?? "none" } : {}),
      ...(updatedFrom ? { updatedFrom } : {}),
    };
    if (element.status !== "deleted") elements.push(built);
    if (element.status !== "unchanged") changedElements.push(built);
  }

  const relationships: BuiltRelationship[] = [];
  const changedRelationships: BuiltRelationship[] = [];
  for (const rel of graph.relationships()) {
    const built: BuiltRelationship = {
      source: rel.source,
      predicate: rel.predicate,
      target: rel.target,
      ...(rel.status !== "unchanged" ? { change: rel.status } : {}),
    };
    if (rel.status !== "deleted") relationships.push(built);
    if (rel.status !== "unchanged") changedRelationships.push(built);
  }

  return { label, kind: "changeset", elements, relationships, changedElements, changedRelationships, notes: [] };
}

/** The base model as the built world. What the build changed is not known. */
export async function builtFromBase(model: Model): Promise<BuiltSide> {
  const now = new Date().toISOString();
  const empty = new Changeset({
    id: "base",
    name: "base model",
    created: now,
    modified: now,
    status: "committed",
    baseSnapshot: "",
    changes: [],
  });
  const graph = await ChangesetGraph.build(model, empty);
  const side = builtFromGraph(graph, "base model");
  return {
    label: "base model",
    kind: "base",
    elements: side.elements,
    relationships: side.relationships,
    notes: [
      "Compared with the base model: what the build changed is not recorded, so unplanned changes are limited " +
        "to relationships the build gave the elements this plan adds. Compare with an as-built changeset for " +
        "a full list.",
    ],
  };
}

/**
 * A built side from plain elements and relationships, e.g. the output of an extraction pass.
 * With `allChanged`, every element and relationship given counts as a change of the build (an
 * extraction scoped to the branch's diff); otherwise they are the built world only.
 */
export function builtFromSnapshot(snapshot: {
  label: string;
  elements: BuiltElement[];
  relationships: BuiltRelationship[];
  allChanged?: boolean;
  notes?: string[];
}): BuiltSide {
  const elements = snapshot.elements.filter((e) => e.change !== "deleted");
  const relationships = snapshot.relationships.filter((r) => r.change !== "deleted");
  return {
    label: snapshot.label,
    kind: "snapshot",
    elements,
    relationships,
    ...(snapshot.allChanged
      ? {
          changedElements: snapshot.elements.map((e) => ({ ...e, change: e.change ?? "added" })),
          changedRelationships: snapshot.relationships.map((r) => ({ ...r, change: r.change ?? "added" })),
        }
      : {}),
    notes: snapshot.notes ?? [],
  };
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/** A plan whose every change is an update of descriptions alone: no adds, deletes or relationships. */
export function isDescriptionOnlyPlan(plan: Plan): boolean {
  return (
    plan.elements.length > 0 &&
    plan.relationships.length === 0 &&
    plan.elements.every((e) => e.op === "update" && !!e.changedFields?.length && e.changedFields.every((f) => f === "description"))
  );
}

/**
 * What the code can show of a plan that changes only descriptions (#1383): for each element, whether
 * the files its source reference names changed in the range (when the range is known), and whether
 * the symbols it names are still in those files. A description is prose and nothing in the code says
 * it is right, so this is never a match: the caller says plainly that the descriptions are not checked.
 */
export function checkDescriptionOnlyPlan(
  plan: Plan,
  evidence: { buildFiles: BuildFile[]; changedFiles: ReadonlySet<string>; rangeKnown: boolean }
): DescriptionOnlyCheck {
  const fileOf = (file: string) => file.replace(/\\/g, "/").replace(/^\.\//, "");
  const elements: DescriptionOnlyElement[] = [];
  const withoutSourceReference: string[] = [];
  const attention: string[] = [];
  const counts = { elements: plan.elements.length, filesChanged: 0, filesUnchanged: 0, symbolsFound: 0, symbolsNotFound: 0 };
  for (const planned of [...plan.elements].sort((a, b) => a.id.localeCompare(b.id))) {
    const locations = (planned.sourceReference?.locations ?? []).filter((l) => typeof l?.file === "string" && fileOf(l.file));
    if (locations.length === 0) {
      withoutSourceReference.push(planned.id);
      continue;
    }
    const entry: DescriptionOnlyElement = { id: planned.id, files: [], symbols: [] };
    const problems: string[] = [];
    for (const file of [...new Set(locations.map((l) => fileOf(l.file)))]) {
      const changed = evidence.rangeKnown ? evidence.changedFiles.has(file) : undefined;
      entry.files.push({ file, changed });
      if (changed === true) counts.filesChanged++;
      if (changed === false) {
        counts.filesUnchanged++;
        problems.push(`${file} did not change in the range`);
      }
    }
    for (const location of locations) {
      const symbol = location.symbol?.trim();
      if (!symbol) continue;
      const file = fileOf(location.file);
      if (!evidence.buildFiles.some((f) => f.file === file)) {
        entry.symbols.push({ file, symbol, found: "unchecked" });
        continue;
      }
      const found = declaredSymbol({ id: planned.id, name: planned.name, sourceReference: { provenance: "manual", locations: [{ file, symbol }] } }, evidence.buildFiles);
      entry.symbols.push({ file, symbol, found: found ? "found" : "not-found" });
      if (found) counts.symbolsFound++;
      else {
        counts.symbolsNotFound++;
        problems.push(`${file}#${symbol} is not declared there`);
      }
    }
    elements.push(entry);
    if (problems.length > 0) attention.push(`${planned.id}: ${problems.join("; ")}`);
  }
  return { elements, withoutSourceReference, rangeKnown: evidence.rangeKnown, counts, attention };
}

/** What a plan that changes only descriptions leaves unchecked, and what was checked. */
function descriptionOnlyText(check: DescriptionOnlyCheck): string {
  const c = check.counts;
  const checked: string[] = [];
  if (check.rangeKnown) checked.push(`${c.filesChanged} source file(s) changed in the range, ${c.filesUnchanged} did not`);
  else checked.push("the range's changed files are not known (compared with the base), so whether the source files changed was not checked");
  checked.push(`${c.symbolsFound} referenced symbol(s) found in their files, ${c.symbolsNotFound} not found`);
  return (
    "Not checked: the plan changes only descriptions, and nothing in the code says whether a description is right. " +
    `What could be checked: ${checked.join("; ")}.` +
    (check.withoutSourceReference.length > 0
      ? ` ${check.withoutSourceReference.length} element(s) name no source file, so nothing was checked for them.`
      : "") +
    (check.attention.length > 0 ? ` Look at: ${check.attention.slice(0, 5).join(" | ")}${check.attention.length > 5 ? ` | +${check.attention.length - 5} more` : ""}.` : "") +
    " Read each description against the code."
  );
}

const REL_ALREADY_IN_BASE_REASON =
  "it is already in the base model, unchanged by the build, so a match would be the plan matching itself: read it in the code";
const ALREADY_IN_BASE_REASON =
  "it is already in the base model, unchanged by the build, so an id match would be the plan matching itself, and none of the as-built " +
  "changeset's new elements or source references names it: check it in the code";

export function verifyChangeset(plan: Plan, built: BuiltSide, options: VerifyOptions = {}): VerifyReport {
  const matchBySource = options.matchBySource ?? true;
  const notes = [...plan.notes, ...built.notes];

  const builtById = new Map(built.elements.map((e) => [e.id, e]));
  const claimed = new Set<string>();
  /** planned id → built id, with how it matched. */
  const elementMap = new Map<string, ElementPairing>();

  const report: VerifyReport = {
    planned: { label: plan.label, elements: plan.elements.length, relationships: plan.relationships.length },
    against: { label: built.label, kind: built.kind },
    summary: { elements: emptyCounts(), relationships: emptyCounts() },
    elements: { matched: [], divergent: [], missing: [], unverifiable: [], unplanned: [], deletionsNotDone: [] },
    relationships: { matched: [], divergent: [], missing: [], unverifiable: [], unplanned: [], deletionsNotDone: [] },
    notes,
  };

  // Extraction's blind spots: a planned element it can't produce, that the build lacks, is unverifiable.
  const observability = options.observability;
  const unverifiableIds = new Map<string, string>();
  /** Why a planned element that could be unverifiable is reported missing instead. */
  const missingHints = new Map<string, string>();
  const markUnverifiable = (planned: PlannedElementChange): boolean => {
    if (!observability) return false;
    const verdict = observability.element(planned);
    if (verdict.observable) return false;
    if (verdict.unlocated) {
      // Nothing to find it by, but the build changed elements of its type the plan doesn't name: one
      // of them may be it, so it stays missing, with how to tell.
      const others = (built.changedElements ?? []).filter(
        (e) => e.change !== "deleted" && e.layer === planned.layer && sameType(e, planned) && !claimed.has(e.id)
      );
      if (others.length > 0) {
        missingHints.set(
          planned.id,
          `not found in the build by id or name, and it has no method, path or source reference to find it by; the build has ` +
            `${others.length} unplanned ${planned.layer}.${planned.type} element(s) (${others.slice(0, 5).map((e) => e.id).join(", ")}` +
            `${others.length > 5 ? ", ..." : ""}). If one of them is this one, give the plan's element its http_method and ` +
            "http_path, or its sourceFile and sourceSymbol, and verify again"
        );
        return false;
      }
    }
    const reason = verdict.reason ?? "extraction can't produce it";
    unverifiableIds.set(planned.id, reason);
    report.elements.unverifiable.push({
      planned: planned.id,
      layer: planned.layer,
      type: planned.type,
      name: planned.name,
      op: planned.op,
      reason,
    });
    return true;
  };

  /**
   * A planned update of fields extraction never writes (an api attribute, a description), with no
   * as-built card for the element: the build can't show it either way (#1757). Unverifiable, with what
   * to check, so that "missing" means the code really lacks the element.
   */
  const markUnwrittenUpdate = (planned: PlannedElementChange): boolean => {
    if (planned.op !== "update" || !observability?.field) return false;
    const fields = planned.changedFields ?? [];
    if (fields.length === 0 || fields.some((f) => observability.field!(planned, f))) return false;
    const reason =
      `extraction doesn't write ${fields.join(", ")}, so the build can't show this update: check in the code or the review that ` +
      `${planned.id} carries ${fields.length === 1 ? "it" : "them"}`;
    unverifiableIds.set(planned.id, reason);
    report.elements.unverifiable.push({ planned: planned.id, layer: planned.layer, type: planned.type, name: planned.name, op: planned.op, reason });
    return true;
  };

  /**
   * A planned element with no as-built match whose source file holds as-built elements no plan entry claims: a module-level
   * element against per-symbol cards, a test sketch named differently, or an element staged by hand (#1776, #1725, #1722).
   * Extraction can't say whether one of them is it, so the agent reads the file: unverifiable, with the candidates, never missing.
   */
  const markInFile = (planned: PlannedElementChange): boolean => {
    // Only what the build changed: elements that existed before it say nothing about this plan's element.
    if (planned.op === "delete" || !matchBySource || !built.changedElements) return false;
    const files = sourceFiles(planned);
    if (files.length === 0) return false;
    const inFile = built.changedElements.filter(
      (e) => e.change !== "deleted" && !claimed.has(e.id) && sharedSourceFiles(planned, e).length > 0
    );
    if (inFile.length === 0) return false;
    const shown = inFile.slice(0, 8).map((e) => e.id);
    const reason =
      `no as-built element matched it, but the build has ${inFile.length} unplanned element(s) in ${files.join(", ")} ` +
      `(${shown.join(", ")}${inFile.length > shown.length ? ", ..." : ""}). The plan may describe that file as one element (a module) where extraction ` +
      "stages one per symbol, or one of them may be it under another name: read the file and confirm one of them, or the file as a whole, is " +
      `${planned.id}. It is missing only if the code lacks it`;
    unverifiableIds.set(planned.id, reason);
    report.elements.unverifiable.push({ planned: planned.id, layer: planned.layer, type: planned.type, name: planned.name, op: planned.op, reason, candidates: inFile.map((e) => e.id) });
    return true;
  };

  /**
   * A planned change nothing else placed, in files extraction makes no cards from (#2819): asked last, just before it would
   * be missing. With `update` the element itself was found, so its relationships still count.
   */
  const markUnread = (planned: PlannedElementChange, update?: { built: string; fields: FieldDifference[] }): boolean => {
    const reason = options.unreadSource?.(planned);
    if (reason === undefined) return false;
    if (!update) unverifiableIds.set(planned.id, reason);
    report.elements.unverifiable.push({
      planned: planned.id,
      layer: planned.layer,
      type: planned.type,
      name: planned.name,
      op: planned.op,
      reason,
      ...update,
    });
    return true;
  };

  /** A planned element whose source reference names a symbol the build holds: found, though no element of its type was staged for it. */
  const markDeclared = (planned: PlannedElementChange): boolean => {
    const hit = planned.op === "delete" ? null : options.declaredSymbol?.(planned);
    if (!hit) return false;
    const reason = options.againstBase
      ? `its source reference names ${hit.file}#${hit.symbol}, and that file has the symbol (line ${hit.line}), but the base model ` +
        "can't hold a staged plan's adds, so it can't be matched here: confirm in the code that the element describes it, or verify " +
        "against the as-built changeset"
      : `its source reference names ${hit.file}#${hit.symbol}, and the build's file has that symbol (line ${hit.line}), but extraction ` +
        `stages no ${planned.layer}.${planned.type} element for it: read from the file's text, so confirm it in the code`;
    unverifiableIds.set(planned.id, reason);
    report.elements.unverifiable.push({
      planned: planned.id,
      layer: planned.layer,
      type: planned.type,
      name: planned.name,
      op: planned.op,
      reason,
      declaredSymbol: hit,
    });
    return true;
  };

  // --- Elements: paired by the one matcher (changeset-matching.ts), exact ids first, so a fuzzy
  // match never takes an element another plan entry names.
  const live = plan.elements.filter((e) => e.op !== "delete");
  const deletions = plan.elements.filter((e) => e.op === "delete");
  const plannedElementById = new Map(plan.elements.map((e) => [e.id, e]));

  // A rename is one change (#2742): its delete and the links it moved are folded into it, and only the new id is looked for.
  const { renames, unpaired } = plannedRenames(plan);
  const renamedFrom = new Map(renames.map((r) => [r.to, r.from]));
  const beforeRename = (r: VerifyRelationship): VerifyRelationship => ({
    source: renamedFrom.get(r.source) ?? r.source,
    predicate: r.predicate,
    target: renamedFrom.get(r.target) ?? r.target,
  });
  // A link the build itself deleted is not one the rename kept: both its changes are checked as usual.
  const builtDeleted = new Set((built.changedRelationships ?? []).filter((r) => r.change === "deleted").map(relKey));
  for (const rename of renames) rename.links = rename.links.filter((link) => !builtDeleted.has(relKey(beforeRename(link))));
  if (renames.length > 0) report.renames = renames;
  const foldedElements = new Set(renamedFrom.values());
  const foldedLinks = new Set(renames.flatMap((r) => r.links).flatMap((link) => [`delete ${relKey(beforeRename(link))}`, ...(link.compared ? [] : [`add ${relKey(link)}`])]));
  if (unpaired.length > 0) {
    notes.push(
      `${unpaired.length} planned delete(s) may be renames (${firstIds(unpaired.map((u) => u.from))}): each shares its created date with an element the plan adds, but nothing says which, ` +
        "so they are checked as deletes and adds. If one is a rename, its old id still in the build is not a deletion left undone."
    );
  }
  /** The id the build still has a renamed element under, when it doesn't have the new one: its links are compared there. */
  const underOldId = (id: string): string | undefined => {
    const old = renamedFrom.get(id);
    return old !== undefined && !builtById.has(id) && builtById.has(old) ? old : undefined;
  };
  /** A renamed element the build has under its old id, for the same code: extraction renames nothing, so that is no evidence against the plan. */
  const markRenamed = (planned: PlannedElementChange): boolean => {
    const old = underOldId(planned.id);
    if (old === undefined) return false;
    const files = sourceFiles(planned);
    if (files.length > 0 && sharedSourceFiles(planned, builtById.get(old)!).length === 0) return false;
    report.elements.unverifiable.push({
      planned: planned.id,
      layer: planned.layer,
      type: planned.type,
      name: planned.name,
      op: planned.op,
      reason:
        `the plan renames ${old}, and the build still has the element under that id: extraction renames nothing, so read ` +
        (files.length > 0 ? `${files.join(", ")} to confirm the new name` : "the code to confirm the new name"),
    });
    return true;
  };

  const matching = matchPlannedElements(plan, built, { matchBySource, stillDeclared: (p) => !!options.declaredSymbol?.(p) });
  const ambiguous = matching.ambiguous;
  for (const [id, pairing] of matching.pairs) {
    elementMap.set(id, pairing);
    claimed.add(pairing.built);
    for (const member of pairing.group ?? []) claimed.add(member);
  }
  if (matching.baseUnknown) {
    notes.push(
      `No base index was recorded for ${plan.label}, so the elements that existed before it are not known exactly: ` +
        "unchanged elements with no relationship to the plan's elements were not considered as the built form of " +
        "a planned add."
    );
  }

  for (const planned of live) {
    const mapping = elementMap.get(planned.id);
    if (!mapping) {
      if (matching.alreadyInBase.has(planned.id)) {
        // Already in the base, and nothing the build changed names it: its own id would match itself.
        const reason = ALREADY_IN_BASE_REASON;
        unverifiableIds.set(planned.id, reason);
        report.elements.unverifiable.push({ planned: planned.id, layer: planned.layer, type: planned.type, name: planned.name, op: planned.op, reason });
        continue;
      }
      // Elements of its type were staged in its file: they are the candidates, not a symbol the text shows.
      if (markUnwrittenUpdate(planned) || markUnverifiable(planned) || markRenamed(planned) || (!ambiguous.has(planned.id) && (markDeclared(planned) || markInFile(planned)))) continue;
      const candidates = ambiguous.get(planned.id);
      if (candidates && planned.op !== "delete") {
        // Several built elements could be it (a module-level element against per-symbol cards, #1776): extraction can't choose, the agent reads the code.
        const shown = candidates.slice(0, 8);
        const reason =
          `several built elements could be it (${candidates.length}: ${shown.join(", ")}${candidates.length > shown.length ? ", ..." : ""}) and none matched uniquely. ` +
          `The plan may describe them as one element (a module) where extraction stages one per symbol: read the code and confirm which of them, or all of them together, is ${planned.id}. ` +
          "It is missing only if the code lacks it";
        unverifiableIds.set(planned.id, reason);
        report.elements.unverifiable.push({ planned: planned.id, layer: planned.layer, type: planned.type, name: planned.name, op: planned.op, reason, candidates });
        continue;
      }
      if (planned.op === "add" && markUnread(planned)) continue;
      report.elements.missing.push({
        planned: planned.id,
        layer: planned.layer,
        type: planned.type,
        name: planned.name,
        op: planned.op,
        reason: candidates
          ? `several built elements could be it (${candidates.length}); none matched uniquely`
          : planned.op === "update"
            ? "the element the plan updates does not exist in the build"
            : (missingHints.get(planned.id) ??
              `not found in the build by id, name or source file${
                sourceFiles(planned).length === 0
                  ? `. It has no source reference, so no code can be placed against it: if it has code, set sourceFile with model_update, then verify again`
                  : ""
              }`),
        ...(candidates ? { candidates } : {}),
      });
      continue;
    }

    // A planned sketch of a test file, built as one sketch per test: the group is the match, and one
    // member's fields say nothing about the plan's, but a later status every member has is the sketch's too (#2831).
    if (mapping.group) {
      const statuses = mapping.group.map((id) => builtById.get(id)?.attributes?.status);
      const move: FieldDifference = { field: "attributes.status", planned: planned.attributes?.status, built: statuses[0] };
      const moved = statuses.every((status) => status === move.built) && isLifecycleMove(move) ? { lifecycle: [move], takeBuilt: takeBuiltForElement(planned.id, [move]) } : {};
      report.elements.matched.push({ planned: planned.id, built: mapping.built, op: planned.op, match: mapping.match, ...(mapping.reason ? { reason: mapping.reason } : {}), ...moved });
      continue;
    }

    const builtElement = builtById.get(mapping.built)!;
    let fields = compareElements(planned, builtElement, planned.op === "update" ? planned.changedFields : undefined);
    const match: ElementMatch = {
      planned: planned.id,
      built: mapping.built,
      op: planned.op,
      match: mapping.match,
      ...(mapping.reason ? { reason: mapping.reason } : {}),
      ...(mapping.fileOnly ? { fileOnly: true as const } : {}),
    };

    // A value extraction made up (a placeholder) can't be compared with the plan's; nor can a field
    // extraction never writes that the build left as it was (or doesn't have).
    const madeUp = options.defaultedFields?.get(builtElement.id);
    const unverifiableFields = fields.filter(
      (f) =>
        (f.field.startsWith("attributes.") && !!madeUp?.has(f.field.slice("attributes.".length)) && madeUp.get(f.field.slice("attributes.".length)) === f.built) ||
        (!!observability?.field && !observability.field(planned, f.field) && buildLeft(planned, builtElement, f))
    );
    if (unverifiableFields.length > 0) {
      match.unverifiableFields = unverifiableFields;
      fields = fields.filter((f) => !unverifiableFields.includes(f));
    }

    if (planned.op === "update" && planned.changedFields && planned.changedFields.length > 0) {
      const checkable = planned.changedFields.filter((field) => !unverifiableFields.some((u) => u.field === field));
      if (checkable.length === 0) {
        // The element itself was found: only the update can't be shown, so its relationships still count.
        const reason = `extraction doesn't write ${unverifiableFields.map((f) => f.field).join(", ")}`;
        report.elements.unverifiable.push({
          planned: planned.id,
          layer: planned.layer,
          type: planned.type,
          name: planned.name,
          op: planned.op,
          reason,
          built: mapping.built,
          fields: unverifiableFields,
        });
        continue;
      }
      const unmet = fields.filter((f) => checkable.includes(f.field));
      // Missing only when the build left every field the plan changes alone. A field the build changed
      // to something else is a divergence, reported below with both values.
      const touched = unmet.some((f) => buildTouched(planned, builtElement, f.field));
      if (unmet.length === checkable.length && !touched) {
        if (markUnverifiable(planned) || markUnread(planned, { built: mapping.built, fields: [...unverifiableFields.filter((f) => planned.changedFields!.includes(f.field)), ...unmet] })) continue;
        report.elements.missing.push({
          planned: planned.id,
          layer: planned.layer,
          type: planned.type,
          name: planned.name,
          op: planned.op,
          reason: "the element exists but the build does not carry the planned update",
          built: mapping.built,
          fields: unmet,
        });
        continue;
      }
    }

    const lifecycle = fields.filter(isLifecycleMove);
    // A description is prose: it differs from a docstring, extraction's placeholder or the agent's
    // own words without the build being wrong, for an update too (#1643): a note when both sides
    // have one. An update that clears it, or one the build left alone, is still checked.
    const descriptionChecked =
      planned.op === "update" &&
      (planned.changedFields ?? []).includes("description") &&
      !(typeof planned.description === "string" && planned.description.trim() !== "" && typeof builtElement.description === "string" && builtElement.description.trim() !== "" && buildTouched(planned, builtElement, "description"));
    // Paired by where the code is, the planned concept's name against the built symbol's says nothing
    // about whether it is the same element: a note, never a divergence (#1348).
    const informational = fields.filter(
      (f) => (f.field === "description" && !descriptionChecked) || (f.field === "name" && (mapping.bySource || mapping.fileOnly) && planned.op !== "update")
    );
    const differences = fields.filter((f) => !isLifecycleMove(f) && !informational.includes(f));
    if (lifecycle.length > 0) {
      match.lifecycle = lifecycle;
    }
    if (informational.length > 0) match.notes = informational;
    // A lifecycle move is progress, not divergence, but the plan would land with its own value: the built one is offered too (#2831).
    // Not for a sketch paired on a shared test file alone, as its reference is not: the case it describes may not be written.
    const takeBuilt = takeBuiltForElement(planned.id, mapping.fileOnly ? differences : [...differences, ...lifecycle]);
    if (takeBuilt.length > 0) match.takeBuilt = takeBuilt;
    if (differences.length > 0) report.elements.divergent.push({ ...match, fields: differences });
    else report.elements.matched.push(match);
  }

  // Evidence, not a match (#1531): a planned element still missing, whose symbol a built element of
  // its type names in another file. Nothing is paired, claimed or reclassified here.
  const moveSearchPool = (built.changedElements ?? built.elements).filter((e) => e.change !== "deleted");
  for (const entry of report.elements.missing) {
    if (entry.op === "delete") continue;
    const planned = plannedElementById.get(entry.planned);
    if (!planned) continue;
    const found = movedCandidatesFor(planned, moveSearchPool, claimed);
    if (found.length === 0) continue;
    entry.movedCandidates = found;
  }
  for (const planned of deletions) {
    if (foldedElements.has(planned.id)) {
      claimed.add(planned.id);
      continue;
    }
    const still = builtById.get(planned.id);
    if (still) {
      claimed.add(still.id);
      if (markUnverifiable(planned)) continue;
      if (options.suggested?.deletes.has(planned.id)) {
        (report.elements.deletionsToCheck ??= []).push({ planned: planned.id, built: still.id });
        continue;
      }
      if (markUnread(planned)) continue;
      report.elements.deletionsNotDone.push({ planned: planned.id, built: still.id });
    } else {
      claimed.add(planned.id);
      report.elements.matched.push({ planned: planned.id, built: planned.id, op: "delete", match: "exact" });
    }
  }

  if (built.changedElements) {
    for (const element of built.changedElements) {
      if (claimed.has(element.id)) continue;
      report.elements.unplanned.push({
        id: element.id,
        layer: element.layer,
        type: element.type,
        name: element.name,
        change: element.change ?? "added",
      });
    }
  }

  // --- Relationships, through the element matches.
  const builtRels = new Map(built.relationships.map((r) => [relKey(r), r]));
  const claimedRels = new Set<string>();
  const mapId = (id: string) => elementMap.get(id)?.built ?? underOldId(id) ?? id;
  const probableEndpoints = (rel: VerifyRelationship): string[] =>
    [rel.source, rel.target]
      .filter((id, i, all) => all.indexOf(id) === i)
      .filter((id) => elementMap.get(id)?.match === "probable")
      .map((id) => `${id} → ${elementMap.get(id)!.built}`);
  // An element the build has without the update the plan gives it is missing that update, and is still an end the build has (#2803).
  const missingEndpoints = new Set(report.elements.missing.map((m) => m.planned).filter((id) => !elementMap.has(id)));

  // A planned relationship extraction can't produce: an end it can't see, or no mapped code edge.
  const plannedById = new Map(plan.elements.map((e) => [e.id, e]));
  // The element as built when it was found (extraction's source symbols), else as planned.
  const elementOf = (id: string): VerifyElement =>
    builtById.get(elementMap.get(id)?.built ?? "") ?? plannedById.get(id) ?? builtById.get(id) ?? fromId(id, "");
  const unverifiableReason = (rel: VerifyRelationship): string | undefined => {
    for (const end of [rel.source, rel.target]) {
      const known = unverifiableIds.get(end);
      if (known !== undefined) return `${end} is unverifiable (${known})`;
    }
    for (const end of [rel.source, rel.target]) {
      const owner = options.dependencyElements?.get(end);
      if (owner !== undefined && !builtById.has(end)) {
        return (
          `${end} is staged by ${owner}, a plan this one depends on, so the build can't name it: check in the code that ` +
          `${rel.source} ${rel.predicate} ${rel.target} holds`
        );
      }
    }
    if (!observability) return undefined;
    for (const end of [rel.source, rel.target]) {
      if (missingHints.has(end)) continue; // reported missing: its relationships are too
      const verdict = observability.element(elementOf(end));
      if (!verdict.observable) return `extraction can't see ${end}: ${verdict.reason ?? "no rule produces it"}`;
    }
    const verdict = observability.relationship(elementOf(rel.source), rel.predicate, elementOf(rel.target));
    return verdict.observable ? undefined : (verdict.reason ?? "no mapped code edge produces it");
  };
  const pushUnverifiable = (planned: PlannedRelationshipChange): boolean => {
    const reason = unverifiableReason(planned);
    if (reason === undefined) return false;
    report.relationships.unverifiable.push({ planned: strip(planned), op: planned.op, reason });
    return true;
  };

  // A renamed sketch's tests link is looked for under the new id only: the old one in the base says nothing of the test (applyLinkEvidence reads it).
  const comparedLinks = new Set(renames.flatMap((r) => r.links).filter((link) => link.compared).map(relKey));
  const mapRel = (planned: PlannedRelationshipChange): VerifyRelationship => {
    const source = planned.op === "add" && comparedLinks.has(relKey(planned)) ? (elementMap.get(planned.source)?.built ?? planned.source) : mapId(planned.source);
    return { source, predicate: planned.predicate, target: mapId(planned.target) };
  };
  const matchInfoFor = (planned: PlannedRelationshipChange) => {
    const probable = probableEndpoints(planned);
    return probable.length > 0
      ? { match: "probable" as const, reason: `through probable element match: ${probable.join("; ")}` }
      : { match: "exact" as const };
  };

  // A relationship delete the plan's element delete carries out: done once the element is (#1728).
  const deletedElements = new Set(report.elements.matched.filter((m) => m.op === "delete").map((m) => m.planned));
  // Pass 1: exact (source, predicate, target) hits, so the fallback below can never take a built
  // relationship that another planned relationship matches exactly.
  const unresolved: PlannedRelationshipChange[] = [];
  const changedRelKeys = built.changedRelationships ? new Set(built.changedRelationships.map((r) => relKey(r))) : undefined;
  let alreadyInBaseRelationships = 0;
  for (const link of renames.flatMap((r) => r.links)) {
    if (!link.compared) for (const r of [link, beforeRename(link), { ...link, source: mapId(link.source), target: mapId(link.target) }]) claimedRels.add(relKey(r));
  }
  for (const planned of plan.relationships) {
    if (foldedLinks.has(`${planned.op} ${relKey(planned)}`)) continue;
    const mapped = mapRel(planned);
    const found = builtRels.get(relKey(mapped));
    if (!found || claimedRels.has(relKey(found))) {
      unresolved.push(planned);
      continue;
    }
    claimedRels.add(relKey(found));
    const plannedRef = strip(planned);
    if (planned.op === "add" && changedRelKeys && !changedRelKeys.has(relKey(found))) {
      // Already in the base, unchanged by the build: it would match itself (#1307).
      report.relationships.unverifiable.push({
        planned: plannedRef,
        op: "add",
        reason: REL_ALREADY_IN_BASE_REASON,
      });
      alreadyInBaseRelationships++;
      continue;
    }
    if (planned.op === "delete") {
      if (pushUnverifiable(planned)) continue;
      const cascadedBy = [planned.source, planned.target].find((id) => deletedElements.has(id));
      if (cascadedBy !== undefined) {
        report.relationships.matched.push({
          planned: plannedRef,
          built: strip(found),
          op: "delete",
          match: "exact",
          reason: `removed with ${cascadedBy}, which the plan deletes too`,
        });
        continue;
      }
      // A link the as-built record stages again is one extraction read in the code: the delete is not done. One the built side
      // merely still has says nothing, since extraction stages no relationship deletes (#2400): for the agent to check.
      if (built.changedRelationships?.some((r) => r.change === "added" && relKey(r) === relKey(found))) {
        report.relationships.deletionsNotDone.push({ planned: plannedRef, built: strip(found) });
      } else {
        const files = [planned.source, planned.target].map((id) => [...new Set(sourceFiles(elementOf(id)))]).find((f) => f.length > 0);
        (report.relationships.deletionsToCheck ??= []).push({
          planned: plannedRef,
          built: strip(found),
          reason:
            "the built side still has this link, which says nothing either way: extraction stages no relationship deletes" +
            (options.suggested?.links.has(relKey(found)) ? ". Extraction also suggests the link, so it may still be in the code" : "") +
            (files ? `. Read ${files.join(", ")}` : ". Neither end names a source file: read the code for the link"),
          ...(files ? { files } : {}),
        });
      }
    } else {
      report.relationships.matched.push({ planned: plannedRef, built: strip(found), op: "add", ...matchInfoFor(planned) });
    }
  }

  // Elements the plan adds, as built: a relationship touching one cannot predate the change.
  const addedBuiltIds = new Set(
    live.filter((e) => e.op === "add" && elementMap.has(e.id)).map((e) => elementMap.get(e.id)!.built)
  );

  // Pass 2: everything without an exact hit.
  for (const planned of unresolved) {
    const mapped = mapRel(planned);
    const plannedRef = strip(planned);
    const matchInfo = matchInfoFor(planned);

    if (planned.op === "delete") {
      claimedRels.add(relKey(mapped));
      report.relationships.matched.push({ planned: plannedRef, built: mapped, op: "delete", ...matchInfo });
      continue;
    }

    // Same endpoints, another predicate; or the same predicate the other way round.
    // Prefer what the build changed: an untouched base relationship is not the build's version of this one.
    const isAlternative = (r: VerifyRelationship) =>
      !claimedRels.has(relKey(r)) &&
      ((r.source === mapped.source && r.target === mapped.target && r.predicate !== mapped.predicate) ||
        (r.source === mapped.target && r.target === mapped.source && r.predicate === mapped.predicate));
    const alternative = built.changedRelationships
      ? built.changedRelationships.filter((r) => r.change !== "deleted").find(isAlternative)
      : // What the build changed is not known: only a relationship touching an element the plan adds
        // can be the build's version; one between pre-existing elements may simply predate the change.
        built.relationships.find(
          (r) => isAlternative(r) && (addedBuiltIds.has(r.source) || addedBuiltIds.has(r.target))
        );
    if (alternative) {
      claimedRels.add(relKey(alternative));
      const fields: FieldDifference[] =
        alternative.predicate !== mapped.predicate
          ? [{ field: "predicate", planned: mapped.predicate, built: alternative.predicate }]
          : [
              {
                field: "direction",
                planned: `${mapped.source} → ${mapped.target}`,
                built: `${alternative.source} → ${alternative.target}`,
              },
            ];
      report.relationships.divergent.push({
        planned: plannedRef,
        built: strip(alternative),
        op: "add",
        ...matchInfo,
        fields,
        takeBuilt: takeBuiltForRelationship(plannedRef, alternative.predicate, alternative.predicate === plannedRef.predicate),
      });
      continue;
    }

    if (pushUnverifiable(planned)) continue;

    // Both ends staged by hand: extraction never read them, so it not staging the link is no evidence (the founding rule: listed for the agent, not missing).
    if (planned.op === "add" && options.handStaged) {
      const ends = [mapId(planned.source), mapId(planned.target)];
      if (ends.every((id) => options.handStaged!.has(id))) {
        report.relationships.unverifiable.push({ planned: strip(planned), op: planned.op, reason: HAND_STAGED_ENDS_REASON });
        continue;
      }
    }

    // Near matches that may predate the change: listed, not claimed.
    const candidates = built.changedRelationships ? [] : built.relationships.filter(isAlternative).map(strip);
    const absent = [planned.source, planned.target].filter(
      (id) => missingEndpoints.has(id) || (!elementMap.has(id) && !builtById.has(mapId(id)))
    );
    // An end that names no source file can't be placed by extraction's code, so a link to it can't be
    // found there either (#1253): said, with the fix, when the cause may be that. Software the project runs
    // has no code to name, so against extraction's side it isn't asked for one (#2722).
    const ends = [planned.source, planned.target].filter((id, i, all) => all.indexOf(id) === i);
    const software = observability
      ? ends.filter((id) => softwareWithoutCode(elementOf(id)) && softwareWithoutCode(plannedById.get(id) ?? elementOf(id)))
      : [];
    const unplaced = ends.filter((id) => {
      const element = builtById.get(elementMap.get(id)?.built ?? "") ?? plannedById.get(id) ?? builtById.get(id);
      return !software.includes(id) && !!element && sourceFiles(element).length === 0;
    });
    const sourceHint =
      unplaced.length > 0
        ? ` ${unplaced.join(", ")} ${unplaced.length > 1 ? "have" : "has"} no source reference, so extraction can't place ${unplaced.length > 1 ? "them" : "it"}: if ${
            unplaced.length > 1 ? "they have" : "it has"
          } code, set sourceFile and sourceSymbol with model_update, then verify again.`
        : "";
    // An end that may have moved to another file (evidence only: the link stays missing until the agent decides).
    const movedHint = [planned.source, planned.target]
      .filter((id, i, all) => all.indexOf(id) === i)
      .flatMap((id) => {
        const moved = report.elements.missing.find((m) => m.planned === id)?.movedCandidates;
        return moved?.length ? [`${id} may have moved: ${moved.slice(0, IDS_PER_LINE).map(movedCandidateText).join("; ")}`] : [];
      })
      .join(". ");
    const lacking = {
      planned: plannedRef,
      reason:
        (absent.length > 0
          ? `not built; endpoint${absent.length > 1 ? "s" : ""} ${absent.join(", ")} not found in the build`
          : candidates.length > 0
            ? `${NOT_FOUND_IN_BUILD}; a relationship between the same elements exists, but it may predate the change`
            : NOT_FOUND_IN_BUILD
        ) +
        (sourceHint && `.${sourceHint}`) +
        (movedHint ? ` (${movedHint}; confirm in the code)` : ""),
      ...(candidates.length > 0 ? { candidates } : {}),
    };
    // A tests link the build doesn't show is for the agent to check, not a missing relationship.
    // A link extraction suggested and the agent has not decided is for the agent to check too.
    if (options.suggested?.links.has(`${mapped.source}::${mapped.predicate}::${mapped.target}`)) {
      (report.relationships.suggestedToCheck ??= []).push({
        ...lacking,
        reason: `extraction suggests it (not decided): ${lacking.reason}`,
      });
    } else if (planned.predicate === "tests") (report.relationships.testsToCheck ??= []).push(lacking);
    // Software the project runs has no code to search, so nothing shows that extraction could have seen
    // this link, or that the code lacks it (#2722). An end the build didn't get is still missing.
    else if (absent.length === 0 && software.length > 0) {
      const files = [...new Set(ends.flatMap((id) => sourceFiles(elementOf(id))))];
      report.relationships.unverifiable.push({
        planned: plannedRef,
        op: "add",
        reason:
          `${software.join(" and ")} ${software.length > 1 ? "are" : "is"} software the project runs, with no source reference, ` +
          `so the code can't be searched for this link: ${files.length ? `read ${files.join(", ")}` : "read the code, configuration or deployment"} to confirm it.` +
          (candidates.length > 0 ? ` ${NEAR_MATCH}` : "") +
          sourceHint,
        ...(files.length ? { files } : {}),
        ...(candidates.length > 0 ? { candidates } : {}),
      });
    } else if (absent.length > 0) report.relationships.missing.push(lacking);
    // The build has both ends and not the link. That is no evidence that the code lacks it (extraction doesn't derive every
    // link the code has), so it is listed to check until the code is read (applyLinkEvidence, #2803).
    else report.relationships.unverifiable.push({ ...lacking, op: "add", reason: `${lacking.reason}${sourceHint ? "" : "."} ${NOTHING_READ}`, notFoundInBuild: true });
  }

  if (built.changedRelationships) {
    for (const rel of built.changedRelationships) {
      if (claimedRels.has(relKey(rel))) continue;
      report.relationships.unplanned.push({ ...strip(rel), change: rel.change ?? "added" });
    }
  } else {
    // Base model: relationships the build gave the elements this plan adds, beyond the plan's own.
    for (const rel of built.relationships) {
      if (claimedRels.has(relKey(rel))) continue;
      if (addedBuiltIds.has(rel.source) || addedBuiltIds.has(rel.target)) {
        report.relationships.unplanned.push({ ...strip(rel), change: "present" });
      }
    }
  }

  // A limited record speaks only for its files (#2444): moved before the counts and every note written from these lists.
  if (options.limitedTo) {
    report.limitedRecord = { files: options.limitedTo.length, unverifiable: applyRecordLimit(report, plan, built, options.limitedTo) };
  }

  const movedCount = report.elements.missing.filter((m) => m.movedCandidates).length;
  if (movedCount > 0) {
    notes.push(`${movedCount} missing planned element${movedCount === 1 ? "" : "s"} may have moved to another file (movedCandidates on each). ${MOVED_CANDIDATES_NOTE}`);
  }

  const matchedAll = [...report.elements.matched, ...report.elements.divergent];
  const lifecycleOf = new Map(matchedAll.map((m) => [m.planned, m.lifecycle ?? []]));
  const lifecycleMoves = live.flatMap((p) => (lifecycleOf.get(p.id) ?? []).map((f) => `${p.id} ${f.field} ${String(f.planned)} → ${String(f.built)}`));
  if (lifecycleMoves.length > 0) {
    notes.push(
      `${LIFECYCLE_NOTE_START} (${LIFECYCLE_FIELDS.join(", ")} moving to a later stage of ` +
        `${LIFECYCLE_STAGES.map((stage) => stage.join("/")).join(" → ")}): ${lifecycleMoves.join("; ")}. ` +
        `${LIFECYCLE_NOTE_ADVICE}: a match carries takeBuilt, a ready model_update for the built one (offered, never applied), ` +
        "unless it is a test sketch paired on a shared file alone (fileOnly): read the test first."
    );
  }

  const described = matchedAll.filter((m) => m.notes?.some((f) => f.field === "description"));
  if (described.length > 0) {
    notes.push(
      `${described.length} matched element${described.length === 1 ? " has a description that differs" : "s have descriptions that differ"} ` +
        "from the plan's (under notes on each match). Descriptions are not compared: no need to edit the plan to " +
        "match the build's text."
    );
  }
  const renamed = matchedAll.filter((m) => m.notes?.some((f) => f.field === "name"));
  if (renamed.length > 0) {
    notes.push(
      `${renamed.length} matched element${renamed.length === 1 ? " is" : "s are"} paired by source file${renamed.length === 1 ? "" : "s"} ` +
        "and carry the code's name, not the plan's (under notes on each match). A planned concept name against a " +
        "built symbol name is not a divergence: no need to rename either."
    );
  }
  const unwritten = matchedAll.filter((m) => m.unverifiableFields);
  if (unwritten.length > 0) {
    notes.push(
      `${unwritten.length} matched element${unwritten.length === 1 ? " has" : "s have"} planned fields extraction ` +
        "doesn't write (under unverifiableFields on each match): check them in the code or the review."
    );
  }

  report.summary.elements = {
    ...countCategories(plan.elements.length, report.elements),
    ...(renames.length ? { renamed: renames.length } : {}),
    ...(report.elements.deletionsToCheck?.length ? { suggestedToCheck: report.elements.deletionsToCheck.length } : {}),
  };
  report.summary.relationships = relationshipCounts(plan.relationships.length, report);
  // Unplanned items carry the calls that add them to the plan, for the agent to send if it agrees.
  const plannedIdOf = new Map([...elementMap].map(([plannedId, pairing]) => [pairing.built, plannedId]));
  /** The id the plan (or the base model) knows a built element by, if it is in either. */
  const knownId = (builtId: string): string | undefined => {
    const planned = plannedIdOf.get(builtId);
    if (planned !== undefined) return plannedById.get(planned)?.op === "delete" ? undefined : planned;
    const element = builtById.get(builtId);
    return element && !element.change ? builtId : undefined;
  };
  /** The link calls an unplanned element's takeBuilt carries, by the link, so the same link's own takeBuilt isn't sent twice (#2370). */
  const carriedLinks = new Map<string, string>();
  const linkKey = (call: TakeBuiltCall) => `${call.arguments.source}|${call.arguments.predicate}|${call.arguments.target}`;
  for (const unplanned of report.elements.unplanned) {
    // A delete the as-built changeset holds that the plan lacks (#1979): the ready call that deletes it in the plan.
    if (unplanned.change === "deleted") {
      unplanned.takeBuilt = [
        {
          field: "element",
          tool: "model_delete",
          arguments: { ids: [unplanned.id] },
          note: "the as-built changeset deletes it; read the code to confirm it is gone before sending. Several can go in one call: put their ids in one ids list",
        },
      ];
      continue;
    }
    const element = builtById.get(unplanned.id);
    if (!element || unplanned.change !== "added") continue;
    const links = built.relationships.flatMap((rel) => {
      const other = rel.source === unplanned.id ? rel.target : rel.target === unplanned.id ? rel.source : undefined;
      const known = other === undefined ? undefined : knownId(other);
      if (known === undefined) return [];
      return [takeBuiltAddRelationship(rel.source === unplanned.id ? unplanned.id : known, rel.predicate, rel.source === unplanned.id ? known : unplanned.id)];
    });
    for (const link of links) carriedLinks.set(linkKey(link), unplanned.id);
    unplanned.takeBuilt = [...takeBuiltForUnplannedElement(element), ...links];
  }
  for (const unplanned of report.relationships.unplanned) {
    if (unplanned.change === "deleted") continue;
    const call = takeBuiltAddRelationship(plannedIdOf.get(unplanned.source) ?? unplanned.source, unplanned.predicate, plannedIdOf.get(unplanned.target) ?? unplanned.target);
    const carriedBy = carriedLinks.get(linkKey(call));
    if (carriedBy !== undefined) unplanned.takeBuiltWith = carriedBy;
    else unplanned.takeBuilt = [call];
  }

  const baseElements = report.elements.unverifiable.filter((u) => u.reason === ALREADY_IN_BASE_REASON).length;
  if (baseElements > 0 || alreadyInBaseRelationships > 0) {
    report.alreadyInBase = { elements: baseElements, relationships: alreadyInBaseRelationships, planCommitted: false };
  }
  return report;
}

/**
 * Built elements of the planned element's layer and type that name a symbol it names, in another
 * file (#1531). Evidence only: the same symbol and type is a lead, not an identity.
 */
function movedCandidatesFor(planned: VerifyElement, pool: readonly VerifyElement[], claimed: ReadonlySet<string>): MovedCandidate[] {
  const named = (e: VerifyElement) => (e.sourceReference?.locations ?? []).filter((l) => l?.file && l.symbol?.trim());
  const wanted = named(planned);
  if (wanted.length === 0) return [];
  const found: MovedCandidate[] = [];
  for (const candidate of pool) {
    if (claimed.has(candidate.id) || candidate.id === planned.id) continue;
    if (candidate.layer !== planned.layer || !sameType(candidate, planned)) continue;
    const there = named(candidate);
    for (const from of wanted) {
      const symbol = from.symbol!.trim();
      const sameSymbol = there.filter((l) => l.symbol!.trim() === symbol);
      const fromFile = normalizeFile(from.file) ?? from.file;
      // Also in the planned file: nothing moved, and the file tiers of the matcher decide.
      if (sameSymbol.length === 0 || sameSymbol.some((l) => (normalizeFile(l.file) ?? l.file) === fromFile)) continue;
      found.push({ built: candidate.id, type: candidate.type, symbol, from: fromFile, to: normalizeFile(sameSymbol[0].file) ?? sameSymbol[0].file });
      break;
    }
  }
  return found;
}

/** Every source location an element names, and whether each names a symbol: only then is all its code known. */
function codeOfElement(element: VerifyElement | undefined): { refs: CodeRef[]; whole: boolean } | null {
  const locations = (element?.sourceReference?.locations ?? []).filter((l) => l.file);
  const refs = locations.flatMap((l) => (l.symbol ? [{ file: l.file, symbol: l.symbol }] : []));
  return refs.length ? { refs, whole: refs.length === locations.length } : null;
}

/** The source location an element names (its first with a symbol), for a call-path search. */
function codeSymbolOf(element: VerifyElement | undefined): { file: string; symbol: string } | null {
  const location = element?.sourceReference?.locations?.find((l) => l.file && l.symbol);
  return location ? { file: location.file, symbol: location.symbol! } : null;
}

/** The file an element is sourced to as a whole (a location with no symbol): what a module element names. */
function codeFileOf(element: VerifyElement | undefined): string | null {
  return element?.sourceReference?.locations?.find((l) => l.file && !l.symbol)?.file ?? null;
}

/** Reads the code graph's symbols, with their lines, in each of some files (the analyzer's `symbolLines`). */
export type SymbolLinesFinder = (files: string[]) => Promise<Map<string, SymbolLines[]>>;

/** Finds, for each pair of code symbols, a path of calls between them, or null (the analyzer's `callPaths`). */
export type CallPathFinder = (
  pairs: Array<{ from: { file: string; symbol: string }; to: { file: string; symbol: string }; /** End at any symbol of `to`'s file (#2479). */ toAnyInFile?: boolean; /** Answer an empty path when the search gave up at its limit. */ sayGaveUp?: boolean }>
) => Promise<Array<string[] | null>>;

/** The code behind each end of a planned link: its as-built match's source reference, else the plan's own. */
function linkEnds(report: VerifyReport, plan: Plan, built: BuiltSide) {
  const builtById = new Map(built.elements.map((e) => [e.id, e]));
  const plannedById = new Map(plan.elements.map((e) => [e.id, e]));
  const matchedTo = pairedElements(report.elements);
  const asBuilt = (id: string) => builtById.get(matchedTo.get(id) ?? "") ?? builtById.get(id);
  return {
    symbolOf: (id: string) => codeSymbolOf(asBuilt(id)) ?? codeSymbolOf(plannedById.get(id)),
    // The file a module element is sourced to as a whole, with no symbol: its target is any symbol of the file (#2479).
    fileOf: (id: string) => codeFileOf(asBuilt(id)) ?? codeFileOf(plannedById.get(id)),
    /** All of an end's code, where `symbolOf` gives the first of it. */
    codeOf: (id: string) => codeOfElement(asBuilt(id)) ?? codeOfElement(plannedById.get(id)),
    /** Code the plan says is an end's too, which its as-built match doesn't name: symbols, and whole files the match names nothing in. */
    alsoPlanned: (id: string): { refs: CodeRef[]; files: string[] } => {
      const matched = codeOfElement(asBuilt(id))?.refs ?? [];
      const has = new Set(matched.map((r) => `${r.file}#${r.symbol}`));
      const planned = matched.length ? (plannedById.get(id)?.sourceReference?.locations ?? []).filter((l) => l.file) : [];
      return {
        refs: planned.flatMap((l) => (l.symbol && !has.has(`${l.file}#${l.symbol}`) ? [{ file: l.file, symbol: l.symbol }] : [])),
        files: planned.flatMap((l) => (!l.symbol && !matched.some((r) => r.file === l.file) ? [l.file] : [])),
      };
    },
    builtId: (id: string) => matchedTo.get(id) ?? id,
    typeOf: (id: string) => (asBuilt(id) ?? plannedById.get(id))?.type,
  };
}

/** The predicates a call shows by itself: the caller needs what it calls. */
const SHOWN_BY_A_CALL = new Set(["depends-on", "uses"]);

/** The last part of a source symbol (`Store.save` is `save`), as a call path and a closure name it. */
const lastName = (symbol: string): string => symbol.split(/[.#:/]/).filter(Boolean).pop() ?? symbol;

/**
 * A planned link the built side lacks, whose source's own code calls its target, is in the build: the type checker ties
 * the call to the target's declaration (#2709). Only a call counts, only in TypeScript and JavaScript, and only in the
 * code the built side names for each end. A call held under a name that another element names is that element's. A link
 * outside a limited record, or one recorded as not in the code (`rejected`), stays listed: the second with the call, for
 * the agent to settle. What else the built side holds between the two ends is said with the match.
 */
export function applyDirectCalls(report: VerifyReport, plan: Plan, built: BuiltSide, root: string, rejected: ReadonlySet<string> = new Set()): void {
  const r = report.relationships;
  const present = presentEnds(report, plan, built);
  const { codeOf, builtId } = linkEnds(report, plan, built);
  const unsettled = r.unverifiable.filter((u) => u.op === "add" && u.reason !== REL_ALREADY_IN_BASE_REASON && u.reason !== OUTSIDE_LIMIT_REASON);
  const candidates = [...r.missing, ...unsettled, ...(r.suggestedToCheck ?? [])].flatMap((entry) => {
    const { source, predicate, target } = entry.planned;
    if (!SHOWN_BY_A_CALL.has(predicate) || source === target || !present.has(source) || !present.has(target)) return [];
    const [ofSource, ofTarget] = [codeOf(source)?.refs, codeOf(target)?.refs];
    // A call from or into code both ends name shows nothing between the two.
    const only = (refs: CodeRef[] | undefined, others: CodeRef[] | undefined) => refs?.filter((r) => !others?.some((o) => o.file === r.file && o.symbol === r.symbol));
    const [from, to] = [only(ofSource, ofTarget), only(ofTarget, ofSource)];
    return from?.length && to?.length ? [{ entry, from, to }] : [];
  });
  if (candidates.length === 0) return;
  const reader = createLinkReader(root, candidates.flatMap(({ from, to }) => [...from, ...to].map((ref) => ref.file)));
  const namedBy = new Map<string, Set<string>>();
  for (const element of [...plan.elements, ...built.elements]) {
    for (const { file, symbol } of element.sourceReference?.locations ?? []) {
      if (file && symbol) namedBy.set(`${file}#${lastName(symbol)}`, (namedBy.get(`${file}#${lastName(symbol)}`) ?? new Set()).add(element.id));
    }
  }
  const probableEnds = new Map(
    [...report.elements.matched, ...report.elements.divergent].flatMap((m) => (m.match === "probable" ? [[m.planned, m.reason] as const] : []))
  );
  const planned = new Set(plan.relationships.flatMap((p) => [relKey(p), relKey({ ...p, source: builtId(p.source), target: builtId(p.target) })]));
  // Applied together at the end, so a failure on the way leaves every link in one list.
  const done = new Set<object>();
  const matches: VerifyReport["relationships"]["matched"] = [];
  const contested: string[] = [];
  for (const { entry, from, to } of candidates) {
    const { source, predicate, target } = entry.planned;
    /** A call held under a name another element names is that element's link, not this one's. */
    const own = (file: string) => (heldIn: string[]) => heldIn.every((name) => [...(namedBy.get(`${file}#${name}`) ?? [])].every((id) => id === source || id === builtId(source)));
    let shown: string | undefined;
    for (const user of from) {
      for (const used of to) {
        const call = reader.callOf(user, used, own(user.file));
        if (call) shown = `${user.symbol} calls ${used.symbol} (${call.file}:${call.line}, \`${call.expression}\`)`;
        if (shown) break;
      }
      if (shown) break;
    }
    if (!shown) continue;
    const link = { source: builtId(source), predicate, target: builtId(target) };
    if (rejected.has(relKey(link)) || rejected.has(relKey(entry.planned))) {
      contested.push(`${source} --${predicate}--> ${target} (${shown})`);
      continue;
    }
    done.add(entry);
    const probable = [source, target].find((id) => probableEnds.has(id));
    // A link between the two the plan doesn't ask for may be what the model holds instead: said, not judged.
    const others = built.relationships.filter(
      (other) => !planned.has(relKey(other)) && ((other.source === link.source && other.target === link.target) || (other.source === link.target && other.target === link.source))
    );
    matches.push({
      planned: entry.planned,
      built: link,
      op: "add",
      match: probable ? "probable" : "exact",
      reason:
        `the built side has no such link, and the code calls it: ${shown}` +
        (others.length ? `. The built side also holds ${others.map((o) => `${o.source} --${o.predicate}--> ${o.target}`).join(", ")}` : "") +
        (probable ? `. ${probable} is a probable match: ${probableEnds.get(probable)}` : ""),
    });
  }
  r.matched.push(...matches);
  // A note, not the entry's reason: the passes after this one write the reasons.
  if (contested.length) {
    report.notes.push(`Recorded as not in the code (codebase_extract's decisions), yet the source calls the target, so not matched; read the line and settle which is right: ${contested.join("; ")}.`);
  }
  if (done.size === 0) return;
  r.missing = r.missing.filter((m) => !done.has(m));
  r.unverifiable = r.unverifiable.filter((u) => !done.has(u));
  const suggested = r.suggestedToCheck?.filter((m) => !done.has(m));
  if (suggested?.length) r.suggestedToCheck = suggested;
  else delete r.suggestedToCheck;
  report.summary.relationships = relationshipCounts(plan.relationships.length, report);
  report.notes.push(
    `${done.size} planned ${done.size === 1 ? "link the built side doesn't hold is" : "links the built side doesn't hold are"} matched from the code: ` +
      "the source calls the target, at the line the match's reason names."
  );
}

/** Whether an as-built change is the agent's own hand edit: no suggestion of extraction's is behind it. */
const isHandEdit = (origin: StagedChange["origin"]) => !origin || (origin.by === "agent" && !origin.suggestedBy);

/**
 * Marks each matched link that only the agent's own edit of the as-built changeset holds (#2806): a hand-added link, or a
 * hand-staged delete, that extraction didn't suggest and the code read doesn't show. A match that mirrors the plan by
 * hand is the plan agreeing with itself, so it is said, never dropped.
 */
export function markUnbackedLinks(
  report: VerifyReport,
  plan: Plan,
  built: BuiltSide,
  changes: ReadonlyArray<Pick<StagedChange, "type" | "elementId" | "origin">>,
  suggested: ReadonlySet<string> | undefined,
  root: string
): void {
  const byHand = new Set(
    changes.filter((c) => (c.type === "relationship-add" || c.type === "relationship-delete") && isHandEdit(c.origin)).map((c) => `${c.type} ${c.elementId}`)
  );
  const candidates = [...report.relationships.matched, ...report.relationships.divergent].filter(
    // A link extraction suggested is in the code index, whoever staged it; a delete of one is no better for it.
    (m) => byHand.has(`relationship-${m.op} ${relKey(m.built)}`) && !(m.op === "add" && suggested?.has(relKey(m.built)))
  );
  if (candidates.length === 0) return;
  const { codeOf } = linkEnds(report, plan, built);
  const ends = candidates.map((m) => ({ m, from: codeOf(m.planned.source), to: codeOf(m.planned.target) }));
  const reader = createLinkReader(root, ends.flatMap(({ from, to }) => [...(from?.refs ?? []), ...(to?.refs ?? [])].map((ref) => ref.file)));
  for (const { m, from, to } of ends) {
    const predicate = m.built.predicate;
    let backed = false;
    // Whether there was code to read at all: a link to a goal, or between Python files, is one the read can't show.
    // A test case is found by its title, not by a declaration: whether it was read is asked of the test cases.
    const cases = predicate === "tests" && from && to ? from.refs.flatMap((test) => to.refs.map((target) => ({ test, target, reading: reader.testCase(test, target) }))) : [];
    const targetRead = (target: CodeRef) => reader.useOf(target, target).use !== "unread";
    // A case reaches its target by referring to it, or through a factory's result.
    const reaches = (reading: TestCaseReading | null) => !!reading?.found && (!!reading.refers || reading.factories.some((f) => f.refersToTarget));
    const readable =
      !!from &&
      !!to &&
      (predicate === "tests"
        ? cases.some(({ target, reading }) => !!reading?.found && targetRead(target))
        : from.refs.some((user) => to.refs.some((target) => reader.useOf(user, target).use !== "unread")));
    if (from && to && m.op === "delete") {
      const [sourceGone, targetGone] = [from, to].map((end) => end.refs.every((ref) => reader.isGone(ref)));
      backed =
        targetGone ||
        (predicate === "tests"
          ? // Gone when no case of the title is in the file, or the case there, its target read, no longer reaches it.
            cases.every(({ test, target, reading }) => reader.isGone(target) || (reading ? !reading.found || (targetRead(target) && !reaches(reading)) : reader.isGone(test)))
          : sourceGone || readLink(reader, predicate, from, to).absent);
    } else if (from && to && predicate === "tests") {
      backed = cases.some(({ reading }) => reaches(reading));
    } else if (from && to) {
      backed = (SHOWN_BY[predicate] ?? (["source", "target"] as const)).some((end) => {
        const [users, used] = end === "source" ? [from, to] : [to, from];
        return users.refs.some((user) => used.refs.some((target) => ["named", "unnamed"].includes(reader.useOf(user, target).use)));
      });
    }
    if (backed) continue;
    m.unbacked = true;
    const unshown = m.op === "delete" ? "it gone" : "it";
    const said =
      `only your own edit of the as-built changeset ${m.op === "delete" ? "removes" : "holds"} this link: ${suggested ? "extraction didn't suggest it" : "it was staged from no suggestion"}, and ` +
      (readable ? `the code read doesn't show ${unshown}` : `the code read can't show ${unshown} (an end names no code, or code that isn't read here)`);
    m.reason = m.reason ? `${m.reason}. ${said}` : said;
  }
  report.summary.relationships = relationshipCounts(plan.relationships.length, report);
}

/** How many of the suggestions nobody decided the note names. */
const UNDECIDED_SHOWN = 5;

/**
 * Says the links extraction suggested and nobody decided that name an element the build adds and are neither planned
 * nor built (#2813): no list of the report holds one, and it may be a link the new element needs.
 */
export function undecidedSuggestionsNote(report: VerifyReport, plan: Plan, built: BuiltSide, suggested: ReadonlySet<string>): void {
  const matchedTo = pairedElements(report.elements);
  const asBuilt = (id: string) => matchedTo.get(id) ?? id;
  const added = new Set([
    ...plan.elements.filter((e) => e.op === "add").map((e) => asBuilt(e.id)),
    ...(built.changedElements ?? []).filter((e) => e.change === "added").map((e) => e.id),
  ]);
  const listed = new Set([
    ...built.relationships.map(relKey),
    ...plan.relationships.flatMap((r) => [relKey(r), relKey({ ...r, source: asBuilt(r.source), target: asBuilt(r.target) })]),
  ]);
  const left = [...suggested].flatMap((key) => {
    const [source, predicate, target] = key.split("::");
    return source && predicate && target && !listed.has(key) && (added.has(source) || added.has(target)) ? [{ source, predicate, target }] : [];
  });
  if (left.length === 0) return;
  report.notes.push(
    `${left.length} ${left.length === 1 ? "link" : "links"} extraction suggested and nobody decided ${left.length === 1 ? "names" : "name"} an element this build adds, ` +
      `and ${left.length === 1 ? "is" : "are"} neither planned nor built, so no list here has ${left.length === 1 ? "it" : "them"}: ` +
      left.slice(0, UNDECIDED_SHOWN).map(relLine).join("; ") +
      (left.length > UNDECIDED_SHOWN ? `; and ${left.length - UNDECIDED_SHOWN} more (codebase_extract's suggestedLinks list has each)` : "") +
      ". Decide each in the code: codebase_extract acceptLinks stages it, reject records it as not there."
  );
}

/**
 * A planned link the build has no direct link for, whose ends are both matched to elements that name
 * code, may still be real: the code reaches one end from the other through symbols no element names
 * (#1464). Each such link leaves `missing`, or the links not found in the build, for `callPathsToCheck`, with the path,
 * and the summary and counts are worked out again. Only evidence: the agent reads the path and decides.
 */
export async function applyCallPaths(report: VerifyReport, plan: Plan, built: BuiltSide, find: CallPathFinder): Promise<number> {
  const { missing, unverifiable } = report.relationships;
  const lacking: Array<MissingRelationship | UnverifiableRelationship> = [...missing, ...unverifiable.filter((u) => u.notFoundInBuild)];
  const toDelete = report.relationships.deletionsToCheck ?? [];
  if (lacking.length === 0 && toDelete.length === 0) return 0;
  const { symbolOf, fileOf } = linkEnds(report, plan, built);
  // A planned delete to check says whether calls still join its ends: evidence for the reader, in its reason.
  const stillJoined = toDelete.flatMap((entry) => {
    const from = symbolOf(entry.planned.source);
    const to = symbolOf(entry.planned.target);
    return from && to ? [{ entry, from, to }] : [];
  });
  if (stillJoined.length > 0) {
    const paths = await find(stillJoined.map(({ from, to }) => ({ from, to })));
    stillJoined.forEach(({ entry }, i) => {
      const path = paths[i];
      if (!path || path.length < 2) return;
      entry.path = path;
      entry.reason += `. The code graph still joins the ends through ${path.length - 1} call(s): ${path.join(" -> ")}`;
    });
  }
  const candidates: Array<{ entry: (typeof lacking)[number]; from: { file: string; symbol: string }; to: { file: string; symbol: string } | null; toModule: string | null }> = [];
  for (const entry of lacking) {
    const from = symbolOf(entry.planned.source);
    const to = symbolOf(entry.planned.target);
    const toModule = to ? null : entry.planned.predicate === "depends-on" ? fileOf(entry.planned.target) : null;
    if (from && (to || toModule)) candidates.push({ entry, from, to, toModule });
  }
  if (candidates.length === 0) return 0;
  const found = new Map<(typeof lacking)[number], { path: string[]; toFile?: string }>();
  const exact = candidates.filter((c): c is typeof c & { to: { file: string; symbol: string } } => !!c.to);
  if (exact.length > 0) {
    const paths = await find(exact.map(({ from, to }) => ({ from, to })));
    exact.forEach(({ entry }, i) => {
      const path = paths[i];
      if (path && path.length > 1) found.set(entry, { path });
    });
  }
  // A depends-on to an element that stands for a module may hold when the caller reaches another symbol of the
  // target's file, though not the one the element names (#2479): listed to check, with the file, never missing and
  // never built. Other predicates keep to the symbol the plan names.
  const unreached = candidates
    .filter(({ entry, from, to, toModule }) => !found.has(entry) && (toModule ? from.file !== toModule : entry.planned.predicate === "depends-on" && !!to && from.file !== to.file))
    .map((c) => ({ ...c, target: c.to ?? { file: c.toModule!, symbol: "" } }));
  if (unreached.length > 0) {
    try {
      const filePaths = await find(unreached.map(({ from, target }) => ({ from, to: target, toAnyInFile: true })));
      unreached.forEach(({ entry, target }, i) => {
        const path = filePaths[i];
        if (path && path.length > 1) found.set(entry, { path, toFile: target.file });
      });
    } catch (error) {
      // The paths the first search found stand; only the search for the rest of the file was lost.
      report.notes.push(`Calls into the rest of a target's file were not looked for: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  if (found.size === 0) return 0;
  // Who else names a symbol: a path ending at one that another element names may be that element's link instead.
  const namedBy = new Map<string, string[]>();
  for (const element of [...plan.elements, ...built.elements]) {
    for (const location of element.sourceReference?.locations ?? []) {
      if (!location.file || !location.symbol) continue;
      // The path labels a symbol by its simple name (`Store.save` is `save`).
      const key = `${location.file}#${location.symbol.split(/[.#:/]/).filter(Boolean).pop() ?? location.symbol}`;
      namedBy.set(key, [...new Set([...(namedBy.get(key) ?? []), element.id])]);
    }
  }
  report.relationships.missing = missing.filter((m) => !found.has(m));
  report.relationships.unverifiable = unverifiable.filter((u) => !found.has(u));
  const list = (report.relationships.callPathsToCheck ??= []);
  for (const [{ planned, candidates: near }, { path, toFile }] of found) {
    const entry = { planned, ...(near ? { candidates: near } : {}) };
    if (!toFile) {
      list.push({ ...entry, reason: `${path.length - 1} call(s) between the ends: ${path.join(" -> ")}`, path });
      continue;
    }
    const reached = path[path.length - 1];
    const others = (namedBy.get(reached) ?? []).filter((id) => id !== entry.planned.target);
    const target = symbolOf(entry.planned.target);
    list.push({
      ...entry,
      reason:
        `${path.length - 1} call(s) from the source reach ${reached}, another symbol of ${toFile}, the file ${entry.planned.target} is sourced to` +
        (target ? ` (it names ${target.symbol})` : "") +
        `: ${path.join(" -> ")}. If the element stands for the module, the link holds` +
        (others.length ? `; ${reached} is also named by ${others.join(", ")}, so the call may be that element's link` : "") +
        ": read the code to decide",
      path,
      toFile,
    });
  }
  report.summary.relationships = relationshipCounts(plan.relationships.length, report);
  return found.size;
}

/** Why a planned link between two built elements is listed: the build could have shown it. */
const NOT_FOUND_IN_BUILD = "not found in the build";
/** Said of such a link whose code nothing read yet. */
const NOTHING_READ = "The build not showing a link doesn't show that the code lacks it: read the code at its ends";
/** Said where the built side holds another link between the same two elements. */
const NEAR_MATCH = "A relationship between the same elements exists, but it may predate the change.";

/**
 * Which end's code would name the other, by predicate: the source's for a call, a reference, a render or a member type, the
 * target's for `serves` (the called end serves its caller), either's for `realizes`. A link of these kinds that no such end's
 * code uses is absent. One of a kind not here is never read as absent: a flow or a trigger can run through code that is at neither end.
 */
const SHOWN_BY: Record<string, ReadonlyArray<"source" | "target">> = {
  accesses: ["source"],
  aggregates: ["source"],
  "associated-with": ["source", "target"],
  composes: ["source"],
  "depends-on": ["source"],
  realizes: ["source", "target"],
  references: ["source"],
  serves: ["target"],
  uses: ["source"],
};
/** The relationships one data shape can have to another that it names as a member type. */
const MEMBER_TYPE_PREDICATES = new Set(["accesses", "aggregates", "associated-with", "composes", "depends-on", "references", "uses"]);

type EndCode = { refs: CodeRef[]; whole: boolean };

/** What the code shows of a planned link the build doesn't: whether it is absent from the code, and why, in words. */
function readLink(reader: LinkReader, predicate: string, from: EndCode, to: EndCode): { absent: boolean; why: string } {
  const known = SHOWN_BY[predicate];
  const seen: Record<"unnamed" | "named" | "unsure" | "unread", string[]> = { unnamed: [], named: [], unsure: [], unread: [] };
  const without: string[] = [];
  // With no rule for the kind of link, a use either way is still a line for the agent to read.
  for (const end of known ?? (["source", "target"] as const)) {
    const [users, used] = end === "source" ? [from, to] : [to, from];
    for (const u of users.refs) {
      for (const t of used.refs) {
        const use = reader.useOf(u, t);
        const at = use.use === "none" || use.use === "unread" ? "" : `(${u.file}:${use.line}, \`${use.expression}\`)`;
        if (use.use === "unread") seen.unread.push(use.why);
        else if (use.use === "unsure") seen.unsure.push(`${u.symbol} ${use.why} ${at}`);
        else if (use.use === "unnamed" && use.closure) {
          seen.unnamed.push(`${u.symbol} names ${t.symbol} only inside ${use.closure} (${u.file}:${use.line}), and the code graph doesn't give that use to ${u.symbol}`);
        } else if (use.use !== "none") {
          const member = end === "source" && MEMBER_TYPE_PREDICATES.has(predicate) ? reader.memberType(u, t) : null;
          if (member) {
            seen.unnamed.push(`${u.symbol} names ${t.symbol} as a member type (${u.file}:${member.line}, \`${member.expression}\`), and the code graph records no edge from a data shape for a member's type`);
          } else if (use.use === "unnamed") {
            seen.unnamed.push(`${u.symbol} holds ${t.symbol} without naming it ${at}, so the code graph has no edge for this link whether or not it holds`);
          } else seen.named.push(`${u.symbol} names ${t.symbol} ${at}, though the build has no such link`);
        }
      }
      without.push(`${u.symbol} (${u.file})`);
    }
    if (!users.whole || !used.whole) seen.unread.push("an end is also sourced to a file with no symbol, so not all its code is known");
  }
  const why = [...seen.unnamed, ...seen.named, ...seen.unsure][0];
  if (why) return { absent: false, why };
  if (!known) return { absent: false, why: `neither end's code names the other, and no rule says which code would show a ${predicate} link` };
  if (seen.unread.length) return { absent: false, why: `${seen.unread[0]}, so nothing shows whether the code has this link` };
  const names = [...new Set((known[0] === "source" ? to : from).refs.map((r) => r.symbol))].join(", ");
  const read = known.length > 1 ? `${without.join(" and ")} were read, and neither uses the other` : `${without.join(" and ")} ${without.length > 1 ? "were" : "was"} read, and ${without.length > 1 ? "none uses" : "doesn't use"} ${names}`;
  return { absent: true, why: read };
}

/**
 * What keeps each of these links, whose own code doesn't use the other end, from being read as absent: calls that lead
 * there through other code, or calls that could not be followed. A link with neither is not in the answer.
 */
async function usesThroughCalls<T>(
  links: Array<{ of: T; predicate: string; from: EndCode; to: EndCode }>,
  graph: { find?: (pairs: Parameters<CallPathFinder>[0]) => Promise<Array<string[] | null> | null>; placed: (symbols: CodeRef[]) => Promise<ReadonlySet<string> | null> }
): Promise<Map<T, string>> {
  const out = new Map<T, string>();
  if (links.length === 0) return out;
  const unfollowed = "the calls between them were not followed";
  // Every pair the predicate says would show the link, whichever way it runs: `serves` is a call from the target.
  const pairs = links.flatMap(({ of, predicate, from, to }) =>
    SHOWN_BY[predicate].flatMap((end) => {
      const [users, used] = end === "source" ? [from, to] : [to, from];
      return users.refs.flatMap((user) => used.refs.map((target) => ({ of, from: user, to: target })));
    })
  );
  const has = graph.find ? await graph.placed(pairs.flatMap((p) => [p.from, p.to])) : null;
  const paths = has && (await graph.find!(pairs.map((p) => ({ from: p.from, to: p.to, sayGaveUp: true }))));
  for (const [i, { of, from, to }] of pairs.entries()) {
    const path = paths?.[i];
    const lacks = has && [from, to].find((s) => !has.has(`${s.file}#${s.symbol}`));
    if (path && path.length > 1) out.set(of, `calls lead there: ${path.join(" -> ")}`);
    else if (out.has(of)) continue;
    else if (!paths) out.set(of, `${unfollowed} (no code index of the code as it is now answered), so it may go through other code`);
    else if (path?.length === 0) out.set(of, `${unfollowed} to their end (${from.symbol} leads to more code than one search reads), so it may go through other code`);
    else if (lacks) out.set(of, `${unfollowed} (the code index doesn't have ${lacks.symbol} of ${lacks.file}, or has it as it was before an edit), so it may go through other code`);
  }
  return out;
}

/**
 * Reads the code behind the planned links the build doesn't show, so that a link counts as missing only on evidence that the
 * code lacks it (#2707, #2713, #2729, #2734, #2803):
 * - a link not found in the build whose ends are both built becomes `missing` when the code that would show it was read whole
 *   and doesn't use the other end, and no calls lead there. Every other one stays listed to check, with what was read: the line that names the
 *   other end, holds it unnamed, names it in a closure or as a member type, or why the code could not be read;
 * - a planned `tests` link the build lacks, listed to check, says what the test's text and the code graph
 *   show, with the files (tests-link-evidence.ts). A link a sketch rename
 *   carried over is a probable match when the built side or the base model holds it under the old id
 *   and the renamed case still refers to the target.
 * The summary and counts are worked out again.
 */
export async function applyLinkEvidence(
  report: VerifyReport,
  plan: Plan,
  built: BuiltSide,
  root: string,
  options: {
    callPaths?: CallPathFinder;
    symbolLines?: SymbolLinesFinder;
    baseRelationships?: () => Promise<BuiltRelationship[]>;
  } = {}
): Promise<void> {
  /** A reading that fails is said once, and the links it would have settled stay listed as they were. */
  const attempt = async <T>(what: string, run: () => Promise<T>, otherwise: T): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const note = `${what}: ${error instanceof Error ? error.message : String(error)}`;
      if (!report.notes.includes(note)) report.notes.push(note);
      return otherwise;
    }
  };
  const find = options.callPaths;
  // Read once, and only for a link a rename carried over: an as-built record that deleted the old sketch took its link too.
  let base: Promise<BuiltRelationship[]> | undefined;
  const baseRelationships = () =>
    (base ??= attempt("The base model was not read for the links a rename carried over", async () => (await options.baseRelationships?.()) ?? [], []));
  const { symbolOf, codeOf, alsoPlanned, fileOf, builtId, typeOf } = linkEnds(report, plan, built);
  // One with an end that names no symbol keeps its first reason: there is no code to read for it.
  const named = report.relationships.unverifiable.flatMap((entry) => {
    const from = entry.notFoundInBuild && codeOf(entry.planned.source);
    const to = from && codeOf(entry.planned.target);
    return from && to ? [{ entry, from, to, also: { from: alsoPlanned(entry.planned.source), to: alsoPlanned(entry.planned.target) } }] : [];
  });
  const tests = (report.relationships.testsToCheck ?? []).map((entry) => {
    // Only a test case sketch names a case to read.
    const test = typeOf(entry.planned.source) === "testcasesketch" ? symbolOf(entry.planned.source) : null;
    const target = symbolOf(entry.planned.target);
    const targetFile = target?.file ?? fileOf(entry.planned.target);
    const files = [...new Set([test?.file ?? fileOf(entry.planned.source), targetFile].filter((f): f is string => !!f))];
    if (files.length) entry.files = files;
    return { entry, test, target };
  });
  if (named.length === 0 && tests.length === 0) return;
  const reader = createLinkReader(root, [...named.flatMap((a) => [...a.from.refs, ...a.to.refs, ...a.also.from.refs, ...a.also.to.refs].map((r) => r.file)), ...tests.flatMap((t) => [t.test?.file, t.target?.file].filter((f): f is string => !!f))]);

  // Applied together at the end, so a failure on the way leaves every link in one list.
  const read = new Map<UnverifiableRelationship, MissingRelationship | UnverifiableRelationship>();
  const matches: VerifyReport["relationships"]["matched"] = [];
  const placed = (symbols: CodeRef[]) => attempt("The code graph was not asked which symbols it has", () => placedSymbols(options.symbolLines, symbols), null);
  // A place the plan names and the code no longer has is where the symbol was: every other one is read too.
  const withPlanned = (end: EndCode, also: { refs: CodeRef[]; files: string[] }): EndCode => ({
    refs: [...end.refs, ...also.refs.filter((r) => !reader.isGone(r))],
    whole: end.whole && !also.files.some((file) => !reader.isGone({ file, symbol: "" })),
  });
  const readings = named.map(({ entry, also, ...ends }) => {
    const [from, to] = [withPlanned(ends.from, also.from), withPlanned(ends.to, also.to)];
    return { entry, from, to, ...readLink(reader, entry.planned.predicate, from, to) };
  });
  const through = await usesThroughCalls(readings.filter((r) => r.absent).map((r) => ({ of: r.entry, predicate: r.entry.planned.predicate, from: r.from, to: r.to })), {
    ...(find ? { find: (pairs) => attempt<Array<string[] | null> | null>("The code graph was not asked for the calls between the ends of links", () => find(pairs), null) } : {}),
    placed,
  });
  for (const { entry, from, to, ...reading } of readings) {
    const calls = through.get(entry);
    const absent = reading.absent && !calls;
    const why = calls ? `${reading.why}, but ${calls}` : reading.why;
    const files = [...new Set([...from.refs, ...to.refs].map((r) => r.file))];
    const reason = absent ? `${NOT_FOUND_IN_BUILD}, and ${why}` : `${why}: read ${files.join(" and ")} to confirm it`;
    const { planned, candidates } = entry;
    const said = { planned, reason: candidates ? `${reason}. ${NEAR_MATCH}` : reason, ...(candidates ? { candidates } : {}) };
    read.set(entry, absent ? said : { ...said, op: "add", files, notFoundInBuild: true });
  }

  // The sketches the plan renames: their links are deleted, and added again from the new sketch.
  const deletedSketches = new Set(plan.elements.filter((e) => e.op === "delete" && e.type === "testcasesketch").map((e) => e.id));
  const carriedFrom = (link: VerifyRelationship, file: string): string | undefined =>
    plan.relationships.find(
      (r) => r.op === "delete" && r.predicate === "tests" && r.target === link.target && deletedSketches.has(r.source) && symbolOf(r.source)?.file === file
    )?.source;
  const carried = new Set<MissingRelationship>();
  const evidence = await readTestsLinks(
    tests.map(({ entry, test, target }) => ({ test, target, targetId: entry.planned.target })),
    reader,
    { ...(find ? { find: (pairs) => attempt<Array<string[] | null> | null>("The code graph was not asked for the calls behind tests links", () => find(pairs), null) } : {}), placed }
  );
  for (const [i, { entry, test, target }] of tests.entries()) {
    const { reading, path: steps, says, certain } = evidence[i];
    const old = test && carriedFrom(entry.planned, test.file);
    const rename = old ? ` The rename of ${old} carried this link over.` : "";
    const isOld = (r: BuiltRelationship) => r.predicate === "tests" && r.source === builtId(old!) && r.target === builtId(entry.planned.target);
    // A case found only by a title pattern is not shown to be the one the link is about.
    const held = old && certain ? (built.relationships.find(isOld) ?? (await baseRelationships()).find(isOld)) : undefined;
    if (held) {
      carried.add(entry);
      matches.push({
        planned: entry.planned,
        built: strip(held),
        op: "add",
        match: "probable",
        reason: `carried over by the rename of ${old}: the link is held under that id, and the renamed test case still refers to ${target!.symbol}: confirm it in ${test!.file}`,
      });
      continue;
    }
    entry.reading = reading;
    if (steps) entry.path = steps;
    entry.reason += `.${rename} ${says}`;
  }

  if (read.size === 0 && carried.size === 0) return;
  const now = report.relationships.unverifiable.map((u) => read.get(u) ?? u);
  report.relationships.unverifiable = now.filter((u): u is UnverifiableRelationship => "op" in u);
  report.relationships.missing.push(...now.filter((u) => !("op" in u)));
  report.relationships.matched.push(...matches);
  if (carried.size) report.relationships.testsToCheck = report.relationships.testsToCheck!.filter((m) => !carried.has(m));
  report.summary.relationships = relationshipCounts(plan.relationships.length, report);
}

/** Which of these symbols the code graph has, as `file#symbol`, or null when it can't say. */
async function placedSymbols(symbolLines: SymbolLinesFinder | undefined, symbols: CodeRef[]): Promise<ReadonlySet<string> | null> {
  const lines = await symbolLines?.([...new Set(symbols.map((s) => s.file))]);
  return lines ? new Set(symbols.filter((s) => symbolsNamed(lines.get(s.file) ?? [], s.symbol).length > 0).map((s) => `${s.file}#${s.symbol}`)) : null;
}

/** Notes, on each rename, the code the old id named and the new one doesn't that its files still have (#2742). */
export function readCodeLeftByRenames(report: VerifyReport, plan: Plan, textOf: (file: string) => string | null): void {
  const locationsOf = (op: "add" | "delete", id: string) => elementLocations(plan.elements.find((e) => e.op === op && e.id === id));
  for (const rename of report.renames ?? []) {
    const renamed = locationsOf("add", rename.to);
    const now = new Set(renamed.map((l) => `${l.file}#${l.symbol ?? ""}`));
    const left = locationsOf("delete", rename.from).flatMap(({ file, symbol }) => {
      const text = symbol && !now.has(`${file}#${symbol}`) ? textOf(file) : null;
      return text && stillHolds(file, text, symbol!, renamed.flatMap((l) => (l.file === file && l.symbol ? [l.symbol] : []))) ? [`${file}#${symbol}`] : [];
    });
    if (left.length) rename.stillInCode = left;
  }
}

/** Whether a test file has the case or suite a sketch names: by its titles where they can be read, else by the text. */
export function holdsTestCase(root: string, file: string, title: string): boolean {
  const text = JS_SOURCE.test(file) ? textUnder(root, file) : null;
  return text === null ? fileHoldsSymbol(root, file, title) : testTitleFound(testNamesIn(file, text), title);
}

/** Whether a file has a test of this title, as written, that none of the new titles names too, or declares this symbol. */
function stillHolds(file: string, text: string, symbol: string, renamedTo: readonly string[]): boolean {
  const cases = TEST_FILE.test(file) && JS_SOURCE.test(file) ? testNamesIn(file, text).cases.map((name) => ({ name, atRunTime: false })) : [];
  const titled = casesTitled(cases, symbol);
  if (titled.length === 0) return fileDeclares(file, text, symbol, "any");
  const now = new Set(renamedTo.flatMap((title) => casesTitled(cases, title)));
  return titled.some((c) => !now.has(c));
}

const COMPOSED_CASE_FOUND =
  "the sketch's test case is in the file it names; which coverage target composes it is the model's choice, so no code shows this link";

/**
 * Says, of each planned `composes` link to a test case sketch extraction can't show, whether the sketch's file has the
 * case it names (#2446). The link stays unverifiable either way, with one reason for all the links it is true of.
 */
export function readComposedSketches(report: VerifyReport, plan: Plan, built: BuiltSide, holds: (file: string, symbol: string) => boolean): void {
  const { symbolOf, typeOf } = linkEnds(report, plan, built);
  for (const entry of report.relationships.unverifiable) {
    const { predicate, target } = entry.planned;
    if (entry.op !== "add" || predicate !== "composes" || typeOf(target) !== "testcasesketch" || entry.reason === REL_ALREADY_IN_BASE_REASON || entry.reason === OUTSIDE_LIMIT_REASON) continue;
    const at = symbolOf(target);
    if (!at) {
      entry.reason = "the sketch names no test case (no source file and symbol), so its test could not be looked for: set them with model_update, then verify again";
      continue;
    }
    entry.files = [at.file];
    entry.reason = holds(at.file, at.symbol)
      ? COMPOSED_CASE_FOUND
      : `${at.file} has no test case of the title the sketch names (renamed, removed or titled at run time): read the file`;
  }
}

/**
 * Verifies a planned changeset against an as-built changeset or the base model of `model`.
 * Used by the `changeset_verify` MCP tool and `dr changeset verify`.
 */
export async function verifyChangesetInModel(
  model: Model,
  options: {
    planned: Changeset;
    /** With `extracted`, the base holds a landed extraction of the build: apply the extraction rule. */
    against: { changeset: Changeset } | { base: true; extracted?: boolean };
    matchBySource?: boolean;
    /** The analyzer whose extraction wrote the as-built side (default: the project's, else cbm). */
    analyzer?: string;
    /** For tests: the extraction coverage to use instead of the analyzer's bundled mapping. */
    coverage?: ExtractionCoverage | null;
    /** Finds call paths between the code symbols of a missing link's ends (#1464). Without it nothing is looked for. */
    callPaths?: CallPathFinder;
    /** Reads the code graph's symbols with their lines for some files, to place a lead against the lines a range changed (#2605). Without it leads are unplaced. */
    symbolLines?: SymbolLinesFinder;
  }
): Promise<VerifyReport & { plannedChangeset: { id: string; name: string } }> {
  const { planned } = options;
  const plan = await planFromModel(model, planned);
  const notes: string[] = [];
  const baseIndex = await tryReadBaseIndex(model.rootPath, planned.id);
  if (baseIndex.index) plan.baseElementIds = Object.keys(baseIndex.index.elements);
  if (baseIndex.warning) notes.push(baseIndex.warning);

  let built: BuiltSide;
  let extraction: VerifyExtraction;
  let observability: ObservabilityCheck | undefined;
  let defaultedFields: Map<string, Map<string, unknown>> | undefined;
  // What the as-built side's extraction record says it only suggested (links, deletions): the agent decides those.
  let suggested: VerifyOptions["suggested"];
  let handStaged: ReadonlySet<string> | undefined;
  /** The files the as-built record staged or offered something from: extraction read them, whatever their kind. */
  let readFiles: ReadonlySet<string> | undefined;
  /** The plan's adds the as-built record holds by hand, noted once what extraction read is known. */
  let copied: readonly string[] = [];
  let warning: string | undefined;
  // Said first in the report's notes, once they are all in (#2090).
  let recordBehindNote: string | undefined;
  if ("changeset" in options.against) {
    const asBuilt = options.against.changeset;
    if (asBuilt.id === planned.id) {
      notes.push("The planned and as-built changesets are the same changeset, so everything matches by definition.");
    }
    built = builtFromGraph(await ChangesetGraph.build(model, asBuilt), `${asBuilt.name} (${asBuilt.id})`);
    // Where the as-built side came from is read from codebase_extract's own record of the
    // changeset, never from the provenance its elements declare or its description.
    const record = await readExtractionRecord(model.rootPath, { id: asBuilt.id!, name: asBuilt.name }, currentGitHead(model.codebaseRoot));
    if (!record) {
      extraction = {
        applied: false,
        reason:
          "codebase_extract has no record of the as-built changeset (.dr/analyzers/extract/), so it is not taken as " +
          "extraction output: every planned change is checked, and its elements count as added by hand, whatever " +
          "provenance they declare.",
        asBuilt: asBuiltShare(built, plan, { record: null }),
      };
      if (EXTRACTION_MARKER.test(asBuilt.description ?? "")) {
        notes.push(
          "The as-built changeset's description says codebase_extract staged it, but its record is gone. Run " +
            "codebase_extract on it again (with the same since) to record what it stages, then verify again."
        );
      }
    } else {
      readFiles = new Set([...record.staged, ...record.cards, ...record.earlierCards].flatMap((c) => (c.file ? [c.file] : [])));
      suggested = { links: new Set(record.suggestedLinks), deletes: new Set(record.suggestedDeletes) };
      defaultedFields = new Map(
        record.staged.filter((st) => st.defaulted?.length).map((st) => [st.id, new Map(st.defaulted!.map((k) => [k, st.attributes?.[k]]))])
      );
      const codeFiles = [...new Set((built.changedElements ?? []).flatMap((e) => sourceFiles(e)))];
      const rule = await extractionRule(model, options, codeFiles, "The as-built changeset came from codebase_extract");
      ({ extraction, observability } = rule);
      const share = asBuiltShare(built, plan, { record, symbolInFile: (file, symbol) => fileHoldsSymbol(model.codebaseRoot, file, symbol), ...(observability ? { observe: (e) => observability!.element(e) } : {}) });
      extraction.asBuilt = share;
      handStaged = new Set((share.agentAdded ?? []).map((a) => a.id));
      copied = share.copiedFromPlan ?? [];
      // The record was read at another commit or base than the branch has now (#2090): the first note, so it is not read as the final build.
      // A record from a run that staged nothing says it its own way (readAt, below).
      const behind = record.source === "pending" ? null : recordBehind(record.read, model.codebaseRoot);
      if (behind) recordBehindNote = recordBehindText(behind, undefined, {
          ...(asBuilt.status === "staged" ? { changeset: asBuilt.name } : {}),
          // A landed plan is not one a run can be compared with.
          ...(options.planned.status === "staged" ? { plan: options.planned.name } : {}),
        });
      if (record.summaryOf) {
        notes.push(
          `This checkout has no extraction record of the as-built changeset; its committed summary stands in for it (extracted at ` +
            `${record.summaryOf.gitHead.slice(0, 7)}${record.summaryOf.since ? ` since ${record.summaryOf.since}` : ""}). It lists what extraction ` +
            "staged and what it left for you to check, but not its cards: run codebase_extract on this changeset again if you need them."
        );
      }
      if (record.readAt) {
        notes.push(
          `The extraction record is from a run that staged nothing, at ${record.readAt.slice(0, 7)}; the code has moved ` +
            "since (a commit after the extract). Its cards still name what extraction offered then; run codebase_extract " +
            "on this changeset again if the code changed since."
        );
      }
    }
  } else {
    built = await builtFromBase(model);
    if (planned.status === "staged") {
      notes.push(
        "The planned changeset is still staged, so its own changes are not in the base model: the base can't confirm the " +
          "plan's adds. Anything reported missing is missing from what was committed to the base (e.g. an as-built changeset); " +
          "verify against the as-built changeset to compare the build, or read the code for each."
      );
    }
    if (options.against.extracted) {
      ({ extraction, observability } = await extractionRule(
        model,
        options,
        [],
        "Compared with the base model, which holds a landed extraction (extracted: true)"
      ));
    } else {
      extraction = {
        applied: false,
        reason:
          "Compared with the base model: every planned change is checked. Pass extracted: true when the base holds " +
          "a landed extraction of the build.",
      };
    }
  }

  // A record limited by files speaks only for those (#2444): what the range changed elsewhere is not read through it.
  const limitedTo = "changeset" in options.against ? options.against.changeset.scope?.limitedTo : undefined;
  const limitedFiles = limitedTo ? new Set(limitedTo) : null;
  // The build's own files, for what extraction can't stage: something the code registers by a
  // name string (unverifiable, not missing), and the files a planned add with no source reference
  // may live in (build-evidence.ts). Read only when the built side came from extraction.
  let buildFiles: BuildFile[] = [];
  let changedBuildFiles = new Set<string>();
  /** The lines git says each of them changed, when it gave them (#2605). */
  let changedBuildHunks: Map<string, LineRanges> | undefined;
  /** Whether git says the range added a file whole (#2613). */
  let addedInRange: BuildFiles["addedInRange"];
  /** What the range changed, with each file at its base. */
  let changes: BuildFiles["changes"];
  /** Why the build's files were not all searched, when they were not. */
  let unsearched: string | undefined;
  /** Planned elements reported unverifiable only because a file's text may register them by name. */
  const mayBeRegistered = new Map<string, RegisteredByName>();
  const descriptionOnly = isDescriptionOnlyPlan(plan);
  const againstBase = "base" in options.against;
  if (observability || descriptionOnly || againstBase) {
    const since = "changeset" in options.against ? options.against.changeset.scope?.since : undefined;
    const adds = plan.elements.filter((e) => e.op === "add");
    const read = await readBuildFiles(
      model.codebaseRoot,
      since,
      (descriptionOnly ? plan.elements : adds).flatMap((e) => sourceFiles(e))
    );
    buildFiles = read.files;
    changedBuildFiles = read.changed;
    changedBuildHunks = read.hunks;
    addedInRange = read.addedInRange;
    changes = read.changes;
    if (read.note) {
      notes.push(read.note);
      unsearched = read.note;
    }
    const builtIds = new Set(built.elements.map((e) => e.id));
    // A limited record can only call an element missing when it names files and the record read them all, so only those are
    // looked for by name, in all of the build: a name found anywhere speaks against "missing".
    const judged = (e: VerifyElement) => !limitedFiles || (sourceFiles(e).length > 0 && sourceFiles(e).every((f) => limitedFiles.has(f)));
    const byName = new Map(
      adds
        .filter((e) => !builtIds.has(e.id) && judged(e))
        .map((e) => [e.id, registeredByName(e, buildFiles)] as const)
        .filter((entry): entry is readonly [string, NonNullable<ReturnType<typeof registeredByName>>] => entry[1] !== null)
    );
    if (byName.size > 0 && observability) {
      const inner = observability;
      observability = {
        ...inner,
        element: (element) => {
          const verdict = inner.element(element);
          const hit = verdict.observable ? byName.get(element.id) : undefined;
          if (!hit) return verdict;
          // Asked only for a planned element no as-built element matched: it is reported as
          // unverifiable, and named in a note so that a match never rests on it.
          mayBeRegistered.set(element.id, hit);
          return {
            observable: false,
            reason:
              `it may be registered by name: the build names it only as a string ("${hit.string}", ` +
              `${hit.how === "call-argument" ? "an argument of a call" : "the value of a name property"} at ${hit.file}:${hit.line}), with no ` +
              "declaration of that name for extraction to stage. This is read from the file's text, not from the code graph: confirm it " +
              "there. If it is the element, changeset_adopt_source_references takes it in references ({id, sourceFile, sourceSymbol}); " +
              "if it is not, the element is missing",
          };
        },
      };
    }
  }

  /** Every file the range changed, for what is said of the range itself. */
  const rangeChangedFiles = changedBuildFiles;
  if (limitedFiles) {
    changedBuildFiles = new Set([...changedBuildFiles].filter((f) => limitedFiles.has(f)));
    if (changes) changes = scopeChanges(changes, (f) => limitedFiles.has(f));
  }

  // A record extraction left no trace of still names its range, for what is read from the code itself (#2742, #2419).
  const range = "changeset" in options.against ? options.against.changeset.scope?.since : undefined;
  if (!changes && range) {
    try {
      changes = await codeChangesSince(model.codebaseRoot, range);
      if (limitedFiles) changes = scopeChanges(changes, (f) => limitedFiles.has(f));
    } catch (error) {
      notes.push(`What the range changed could not be read (${error instanceof Error ? error.message : String(error)}), so planned link deletes and test cases without a sketch were not checked against it.`);
    }
  }

  // Computed here, once what the range added is known.
  if ("changeset" in options.against) {
    if (changes) uncountedNewFileAdds(extraction.asBuilt!, built, changes);
    warning = asBuiltWarning(extraction.asBuilt!, extraction.applied);
  }

  // Unpaired planned elements the tools can't judge: code that exists but the range didn't change,
  // a delete with no source reference, a file-backed collection, files in a language the index
  // doesn't read. Unverifiable, with the reason, for the agent to check (unverifiable-classification.ts).
  let unindexedFiles: string[] = [];
  if (observability) {
    const since = "changeset" in options.against ? options.against.changeset.scope?.since : undefined;
    const rejections = await recordedRejections(model.rootPath, await new StagedChangesetStorage(model.rootPath).listMetadata());
    notes.push(...rejections.errors);
    const unseen = await classifyUnseenElements(plan.elements, {
      codebaseRoot: model.codebaseRoot,
      since,
      builtIds: new Set(built.elements.map((e) => e.id)),
      rejectionOf: rejections.rejectionOf,
    });
    unindexedFiles = unseen.unindexedFiles;
    if (unseen.note) notes.push(unseen.note);
    if (unseen.byId.size > 0) {
      const inner = observability;
      observability = {
        ...inner,
        element: (element) => {
          const hit = unseen.byId.get(element.id);
          return hit ? { observable: false, reason: hit.reason } : inner.element(element);
        },
      };
    }
  }

  // Elements the plans this one dependsOn stage: links to them are read through those plans (#1760).
  const dependencyElements = new Map<string, string>();
  if (planned.dependsOn?.length) {
    const { chain } = await loadDependencyChain(new StagedChangesetStorage(model.rootPath), planned);
    for (const dependency of chain) {
      const dependencyPlan = planFromChangeset(dependency);
      for (const element of dependencyPlan.elements) if (element.op !== "delete") dependencyElements.set(element.id, dependency.name);
    }
    if (dependencyElements.size > 0) {
      notes.push(
        `This plan depends on ${chain.map((c) => c.name).join(", ")}: links to the ${dependencyElements.size} element(s) those plans stage are ` +
          "unverifiable here (the as-built record can't name them), with the link to check in the code."
      );
    }
  }

  // The base can't hold a staged plan's adds, so what it lacks says nothing of them; an update or a delete it can show,
  // unless it holds an extraction of the build. What a committed plan staged is in the base, or it is a real gap.
  const offersUnread = againstBase ? planned.status === "staged" : !!observability;
  const unreadContext: UnreadSourceContext = {
    codebaseRoot: model.codebaseRoot,
    readFiles,
    ignoredFiles: offersUnread ? cbmIgnored(model.codebaseRoot, [...new Set(plan.elements.flatMap((e) => sourceFiles(e)))]) : undefined,
    keptLocations: new Set(plan.elements.filter((e) => e.op !== "delete").flatMap((e) => elementLocations(e).map((l) => `${l.file}#${l.symbol ?? ""}`))),
  };
  if (copied.length) notes.push(copiedFromPlanNote(copied, built, observability, unreadContext, notCountedIds(extraction.asBuilt)));
  const report = verifyChangeset(plan, built, {
    matchBySource: options.matchBySource,
    observability,
    defaultedFields,
    ...(suggested ? { suggested } : {}),
    ...(handStaged ? { handStaged } : {}),
    ...(observability ? { declaredSymbol: (planned: VerifyElement) => declaredSymbol(planned, buildFiles, changedBuildFiles) } : {}),
    ...(offersUnread ? { unreadSource: (change: PlannedElementChange) => (observability || change.op === "add" ? unreadSourceReason(change, unreadContext) : undefined) } : {}),
    ...(limitedTo ? { limitedTo } : {}),
    // The base can't hold a staged plan's adds: a symbol its source reference names, found in the code, is for the agent to confirm (#1719).
    ...(againstBase && !observability ? { againstBase: true, declaredSymbol: (planned: VerifyElement) => declaredSymbol(planned, buildFiles) } : {}),
    ...(dependencyElements.size > 0 ? { dependencyElements } : {}),
  });
  report.extraction = extraction;
  // Read from the code itself, before the graph's paths: a call the source makes is a match, not a path to check (#2709).
  try {
    // Only of an as-built record: against the base, the question is whether the model holds the link.
    if ("changeset" in options.against) applyDirectCalls(report, plan, built, model.codebaseRoot, await rejectedRelationshipKeys(model.rootPath));
  } catch (error) {
    notes.push(`The code was not read for calls between the ends of links the built side doesn't hold: ${error instanceof Error ? error.message : String(error)}`);
  }
  let graphAnswers = !!options.callPaths;
  if (options.callPaths) {
    try {
      await applyCallPaths(report, plan, built, options.callPaths);
    } catch (error) {
      graphAnswers = false;
      // Evidence is optional: without the code graph the links stay as they are listed, and the report says why.
      notes.push(`Call paths between the ends of links the build doesn't show were not looked for: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (descriptionOnly && observability && report.summary.elements.unverifiable === report.summary.elements.planned) {
    // Nothing the plan changes can be read from the code: say that, and what could be checked, never a clean pass.
    const check = checkDescriptionOnlyPlan(plan, {
      buildFiles,
      changedFiles: rangeChangedFiles,
      rangeKnown: "changeset" in options.against && !!options.against.changeset.scope?.since && !unsearched,
    });
    report.descriptionOnly = check;
    report.notes.push(descriptionOnlyText(check));
  }
  // A plan applied before its build is in the base the build is read against (#1307): said first, and never a clean match.
  const committed = planned.status === "committed";
  if (committed || report.alreadyInBase) {
    const inBase = report.alreadyInBase ?? { elements: 0, relationships: 0, planCommitted: false };
    report.alreadyInBase = { ...inBase, planCommitted: committed };
    const bits: string[] = [];
    if (committed) bits.push("The plan is already committed to the base model.");
    if (inBase.elements > 0 || inBase.relationships > 0) {
      const total = inBase.elements + inBase.relationships;
      const what = [
        inBase.elements > 0 ? `${inBase.elements} planned ${plural(inBase.elements, "element", "elements")}` : "",
        inBase.relationships > 0 ? `${inBase.relationships} planned ${plural(inBase.relationships, "relationship", "relationships")}` : "",
      ]
        .filter(Boolean)
        .join(" and ");
      bits.push(
        `${what} ${total === 1 ? "is" : "are"} already in the base unchanged by the build, so ${total === 1 ? "it is" : "they are"} not matched with ${total === 1 ? "itself" : "themselves"}: ` +
          "unverifiable unless the as-built changeset's new elements or source references name them (check them in the code)."
      );
    }
    const asBuiltChanged = new Set((built.changedElements ?? []).map((e) => e.id));
    const trivial =
      "changeset" in options.against
        ? [...report.elements.matched, ...report.elements.divergent].filter((m) => m.op !== "delete" ? !asBuiltChanged.has(m.built) : true).length
        : 0;
    const totalMatches = report.elements.matched.length + report.elements.divergent.length;
    if (committed && trivial > 0) {
      bits.push(
        `${trivial} of ${totalMatches} matches are against elements the as-built changeset didn't change (updates and deletes already in the base) and say nothing about the build.`
      );
    }
    if (committed && "changeset" in options.against && (built.changedElements ?? []).length === 0 && (built.changedRelationships ?? []).length === 0) {
      // #2418: the as-built record's staged changes landed with the plan, so read over the base it changes nothing: nothing was compared.
      report.alreadyInBase = { ...report.alreadyInBase, emptyRecord: true };
      bits.push(
        `The as-built changeset '${options.against.changeset.name}' (${options.against.changeset.status}) holds nothing to compare: its plan landed, so everything it staged is in the base already, ` +
          "and this report checked none of the plan against the code. To check the landed plan against the code as it is now, run codebase_index, then changeset_verify with " +
          `changeset: '${planned.name}' and against: {code: true}.`
      );
    }
    if (committed && !("changeset" in options.against)) {
      report.alreadyInBase = {
        ...report.alreadyInBase,
        elements: Math.max(report.alreadyInBase.elements, report.elements.matched.length + report.elements.divergent.length),
        relationships: Math.max(report.alreadyInBase.relationships, report.relationships.matched.length),
        selfComparison: true,
      };
      bits.push("Compared with the base, the plan is compared with itself: its matches say nothing about the build. Verify against the as-built changeset the build was recorded in, or against: {code: true}.");
    }
    report.notes.push(...bits);
  }
  // A small build of a big plan (#2170): the rest of the plan is not built, which is not the same as missing. Said once, with the scoped call.
  if ("changeset" in options.against) {
    const built_ = (built.changedElements ?? []).length;
    const unbuilt = report.elements.missing.length + report.elements.unverifiable.length;
    // Not said of a limited record: what it holds is small because of the limit, and the rest may well be built.
    if (!report.subset && !report.limitedRecord && plan.elements.length >= 10 && built_ * 4 <= plan.elements.length && unbuilt * 2 >= plan.elements.length) {
      const matchedIds = [...report.elements.matched, ...report.elements.divergent].map((m) => m.planned).slice(0, 10);
      report.notes.push(
        `The as-built record holds ${built_} change(s) against a plan of ${plan.elements.length} elements, so most of the plan reads as missing or unverifiable. ` +
          "If only part of the plan was built (a part landed with changeset_commit ids, say), the rest is unbuilt, not missing: call again with ids" +
          `${matchedIds.length > 0 ? ` (${matchedIds.join(", ")}${matchedIds.length === 10 ? ", ..." : ""})` : ""}, or layers or milestone, to count only that part; the whole plan's counts stay in wholePlan.`
      );
    }
  }
  // Elements sourced to a file the build changed that neither the plan nor the as-built record touches (#2175): leads to check, not drift.
  // Read against the lines the range changed, not the file (#2605): an element whose symbol the range left alone is a lead of a lesser kind.
  if ("changeset" in options.against && changedBuildFiles.size > 0) {
    const touched = new Set([...plan.elements.map((e) => e.id), ...(built.changedElements ?? []).map((e) => e.id)]);
    const candidates = built.elements.filter((e) => !touched.has(e.id)).map((e) => ({ id: e.id, locations: elementLocations(e) }));
    const { leads, unplacedWhy: placedWhy } = await leadsOnChangedFiles(candidates, changedBuildFiles, changedBuildHunks, options.symbolLines);
    if (leads.length > 0) {
      report.onChangedFiles = leads;
      const count = (reading: ChangedFileLead["reading"]) => leads.filter((l) => l.reading === reading).length;
      const toRead = leads.filter((l) => l.reading !== "unchanged");
      const parts = [`${count("changed")} changed`, `${count("unplaced")} unplaced`, `${count("unchanged")} unchanged`];
      report.notes.push(
        `${leads.length} model element(s) are sourced to files the build changed (since ${options.against.changeset.scope?.since ?? "its base"}) that neither the plan nor the as-built record touches: ${parts.join(", ")} ` +
          "(changed: a symbol the element names holds a changed line; unplaced: the symbol couldn't be placed in the changed lines; unchanged: the file changed, the element's symbols didn't). " +
          (toRead.length > 0 ? `Start with ${firstIds(toRead.map((l) => l.id))}: ` : "") +
          "read the diff for each and decide whether its description, type or links still hold. They are leads to check, not drift and not missing (onChangedFiles lists every one, a page at a time)." +
          (placedWhy ? ` None was placed in the changed lines: ${placedWhy}, so each is unplaced and the file is the grain.` : "")
      );
    }
  }
  // Files the build changed that no element references at all (#2175's second case, #2389): leads, not drift.
  if ("changeset" in options.against && changedBuildFiles.size > 0) {
    const referenced = new Set([...plan.elements, ...built.elements].flatMap((e) => sourceFiles(e)));
    const unreferenced = placeUnreferencedFiles(
      [...changedBuildFiles].filter((f) => !referenced.has(f) && !f.startsWith("documentation-robotics/")),
      changedBuildHunks,
      addedInRange
    );
    if (unreferenced.length > 0) {
      report.unreferencedChangedFiles = unreferenced;
      report.notes.push(
        `${unreferenced.length} file(s) the build changed (since ${options.against.changeset.scope?.since ?? "its base"}) are named by no element's source reference ` +
          `(${firstIds(unreferenced.map((l) => l.file))}; ${unreferenced.filter((l) => l.reading === "new").length} new, listed first): read each and decide whether the model should describe it. They are leads to check, not drift and not missing (unreferencedChangedFiles).`
      );
    }
  }
  if ("changeset" in options.against && changes) {
    try {
      const deleted = new Set(plan.elements.filter((e) => e.op === "delete").map((e) => e.id));
      const { files, notRead } = await testsWithoutSketch({
        root: model.codebaseRoot,
        changes,
        elements: [...plan.elements.filter((e) => e.op !== "delete"), ...built.elements.filter((e) => !deleted.has(e.id))],
        notModelled: await testsNotModelled(model.rootPath),
      });
      if (files.length > 0) {
        report.testsWithoutSketch = files;
        report.notes.push(
          `${files.length} changed test file(s) hold cases no test case sketch names: ${caseCount(files, "new")} the range added, ${caseCount(files, "older")} older` +
            `${caseCount(files, "atRunTime") ? `; ${caseCount(files, "atRunTime")} of them titled at run time` : ""} (testsWithoutSketch). Not drift and not missing.`
        );
      }
      if (notRead.length > 0) {
        report.notes.push(`${notRead.length} changed test file(s) are not JavaScript or TypeScript, so their cases are not listed: read which are new and have no sketch (${firstIds(notRead.map((f) => `${f.file}, ${f.sketches} sketch(es)`))}).`);
      }
    } catch (error) {
      report.notes.push(`The changed test files were not checked for cases without a sketch: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (unindexedFiles.length > 0) {
    extraction.unindexedFiles = unindexedFiles;
    const list = unindexedFiles.length > 10 ? `${unindexedFiles.slice(0, 10).join(", ")} and ${unindexedFiles.length - 10} more` : unindexedFiles.join(", ");
    notes.push(
      `${unindexedFiles.length} planned or changed file(s) are in a language the code index doesn't read (${list}): ` +
        "extraction stages nothing for them and verify can't check them. You extract, model and verify them by reading the code; " +
        "they are not counted missing."
    );
  }
  report.notes.push(...notes);
  // "May be registered by name" is read from a file's text. It keeps the element out of "missing",
  // and it is never grounds for a clean match: a note names each one to confirm.
  const registered = report.elements.unverifiable.filter((u) => mayBeRegistered.has(u.planned));
  for (const u of registered) u.registeredByName = mayBeRegistered.get(u.planned);
  if (registered.length > 0) {
    // Never a headline of "missing: 0" with these behind it: they are missing unless the code
    // registers them by name, and a note says so.
    report.summary.elements.missingUnlessRegisteredByName = registered.length;
    const lead =
      `${registered.length} planned ${registered.length === 1 ? "element is" : "elements are"} missing unless the code registers ` +
      `${registered.length === 1 ? "it" : "them"} by name (${registered
        .map((u) => `${u.planned}: "${u.registeredByName!.string}" at ${u.registeredByName!.file}:${u.registeredByName!.line}`)
        .join("; ")}): confirm each in its file, since extraction can't show it.`;
    report.notes.push(lead);
  }
  // "The build holds the symbol" is read from a file's text: never grounds for a clean match.
  const declaredHits = report.elements.unverifiable.filter((u) => u.declaredSymbol);
  if (declaredHits.length > 0) {
    report.notes.push(
      `${declaredHits.length} planned ${declaredHits.length === 1 ? "element is" : "elements are"} found only as a symbol in a file's text, with no element extraction staged for ` +
      `${declaredHits.length === 1 ? "it" : "them"} (${declaredHits.map((u) => `${u.planned}: ${u.declaredSymbol!.file}#${u.declaredSymbol!.symbol}`).join("; ")}): confirm each in the code.`
    );
  }
  // A missing element was looked for in the build's files too. When not all of them were searched,
  // "missing" may be "registered by name in a file that was not read": a note says so.
  if (unsearched && report.elements.missing.some((m) => m.op === "add")) {
    report.notes.push(`Not every file of the build was searched for the missing elements: ${unsearched}`);
  }
  if ("changeset" in options.against) {
    const handStaged = extraction.asBuilt ? handStagedNote(report, built, extraction.asBuilt) : undefined;
    if (handStaged) report.notes.push(handStaged);
    // An as-built side with no relationship at all has nothing to compare the plan's links between matched
    // elements with: they are unverifiable (after any call path found for them), never missing (#2276, #1759).
    if ((built.changedRelationships ?? built.relationships).length === 0) moveUncomparedLinks(report, plan, built);
    if (report.noBuiltRelationships) {
      report.notes.push(
        `The as-built changeset has no relationships, so ${report.noBuiltRelationships} planned link(s) between elements the build has were not compared with anything: ` +
          "they are listed as unverifiable (not missing). Read them in the code, or run codebase_extract again with acceptLinks to stage the links it suggests, then verify again."
      );
    }
  }
  if (changes) {
    try {
      const settled = await settleRemovedLinks({
        report,
        plan,
        built,
        changes,
        fileText: (file) => textUnder(model.codebaseRoot, file),
        root: model.codebaseRoot,
        ...(graphAnswers ? { callPaths: options.callPaths, placed: (symbols: CodeRef[]) => placedSymbols(options.symbolLines, symbols) } : {}),
        ...(suggested ? { suggested: suggested.links } : {}),
      });
      if (settled) report.summary.relationships = relationshipCounts(plan.relationships.length, report);
    } catch (error) {
      report.notes.push(`The code behind planned link deletes was not read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  readComposedSketches(report, plan, built, (file, symbol) => holdsTestCase(model.codebaseRoot, file, symbol));
  readCodeLeftByRenames(report, plan, (file) => textUnder(model.codebaseRoot, file));
  try {
    await applyLinkEvidence(report, plan, built, model.codebaseRoot, {
      callPaths: options.callPaths,
      symbolLines: options.symbolLines,
      baseRelationships: async () => (await builtFromBase(model)).relationships,
    });
  } catch (error) {
    // Evidence is optional: without it the links stay as they were listed, and the report says why.
    report.notes.push(`The code behind links the code graph can't settle was not read: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Who staged each link is in the changeset itself; which links extraction suggested is in its record, when there is one.
  if ("changeset" in options.against) {
    try {
      markUnbackedLinks(report, plan, built, options.against.changeset.changes, suggested?.links, model.codebaseRoot);
    } catch (error) {
      report.notes.push(`The code behind links you added by hand was not read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (suggested) undecidedSuggestionsNote(report, plan, built, suggested.links);
  }
  // Never a headline of "missing: 0" with these behind it: any of them may be a gap.
  const notFound = report.summary.relationships.notFoundInBuild ?? 0;
  if (notFound > 0) {
    report.notes.unshift(
      `${notFound} planned ${notFound === 1 ? "link is" : "links are"} not in the build, and nothing shows whether the code has ${notFound === 1 ? "it" : "them"} ` +
        "(notFoundInBuild, listed first under unverifiable): any may be a gap, so read each at the line or the files its reason names."
    );
  }
  if ("changeset" in options.against) {
    // Said with the as-built share's warning below (an as-built changeset always has a share).
    const thin = thinAsBuiltWarning(report, built, extraction.asBuilt);
    if (thin) warning = warning ? `${warning} ${thin}` : thin;
  }
  const share = extraction.asBuilt;
  if (share) {
    // Matches against elements extraction didn't stage are no evidence; ones it staged and the agent
    // then edited carry the edits.
    const agentIds = new Set((share.agentAdded ?? []).map((a) => a.id));
    const edits = new Map((share.editedAfterExtraction ?? []).map((e) => [e.id, e.edits]));
    const matches = [...report.elements.matched, ...report.elements.divergent];
    // An element edited after extraction is no evidence either: treated as the agent's.
    const onEdited = matches.filter((m) => edits.has(m.built));
    for (const m of onEdited) m.editedAfterExtraction = edits.get(m.built);
    const onAgent = matches.filter((m) => agentIds.has(m.built) || edits.has(m.built));
    for (const m of onAgent) m.builtByAgent = true;
    if (share.declaredExtracted?.length) {
      report.notes.push(
        `${share.declaredExtracted.length} as-built element(s) were staged by the agent with provenance extracted and a source file and symbol, ` +
          "not by extraction (extraction.asBuilt.declaredExtracted): they are not treated as hand-added, but only the agent's reading of the code backs them: confirm them there."
      );
    }
    if (onEdited.length > 0) {
      report.notes.push(
        `${onEdited.length} match(es) are against extracted elements changed after extraction staged them ` +
          "(editedAfterExtraction on each): the match shows the edit, not the code."
      );
    }
    if (warning) {
      report.warning = warning;
    }
    if (onAgent.length > 0 && share.record !== "not-found") {
      // Against extraction, a match that rests on elements it didn't stage, or that were edited after
      // it, is not clean. (Without a record the comparison isn't against extraction at all: the
      // extraction note and the warning say so.)
      report.notes.push(
        `${onAgent.length} of the matches ${onAgent.length === 1 ? "rests" : "rest"} on elements extraction didn't stage` +
        (onEdited.length > 0 ? ` or that were edited after it (${onEdited.length})` : "") +
        " (builtByAgent): confirm them in the code." +
        (share.elements.notCounted
          ? ` ${share.elements.notCounted} of those added by hand are components of modules the range added (extraction makes cards only for symbols), so they don't lower the confidence ` +
            "(extraction.asBuilt.agentAdded, notCounted)."
          : "")
      );
    }
  }
  const gaps = sourceReferenceGaps(plan, built, report);
  const unreferenced = unreferencedPlannedAdds(plan, report, built);
  if (buildFiles.length > 0) {
    const plannedById = new Map(plan.elements.map((e) => [e.id, e]));
    for (const u of unreferenced) {
      const candidates = sourceCandidates(plannedById.get(u.planned)!, buildFiles);
      if (candidates.length > 0) u.candidates = candidates;
    }
  }
  // Per location, so a dead one beside one that resolves is named (#2744). Said of the plan, never counted against the verdict.
  const stale = await staleLocationsOnPlan(model, planned);
  if (gaps.length > 0 || unreferenced.length > 0 || stale.length > 0) {
    const staleNext = stale.length === 0 ? undefined : staleOnPlanText(stale);
    const copyable = gaps.filter((g) => !g.builtByAgent);
    const byAgent = gaps.length - copyable.length;
    const probable = copyable.filter((g) => g.match === "probable").length;
    const confirm = [
      probable > 0 ? `the ${probable} probable one(s)` : "",
      byAgent > 0 ? `the ${byAgent} the agent staged (builtByAgent: extraction didn't stage them, so the reference is the agent's reading of the code)` : "",
    ].filter(Boolean);
    const missingNext =
      gaps.length === 0
        ? undefined
        : `${gaps.length} matched plan element(s) lack the source reference their as-built match has. Copy them onto ` +
          "the plan before it lands with changeset_adopt_source_references (the same changeset and against), or the landed " +
          "model can't tie those elements to the code and the next codebase_extract offers them again." +
          (copyable.length > 0 ? " It copies exact matches by default." : "") +
          (confirm.length > 0
            ? ` Confirm ${confirm.join(" and ")} in the code, then pass their planned ids in ids (an agent-staged one is copied with provenance manual).`
            : "");
    const unreferencedNext =
      unreferenced.length === 0
        ? undefined
        : `${unreferenced.length} planned add(s) have no source reference, and no as-built match has one to copy ` +
          "(sourceReferences.unreferenced" +
          (unreferenced.some((u) => u.candidates?.length) ? ", each with the build's files that may hold its code as candidates" : "") +
          "). For each one the build has code for, confirm the file in the code and pass it to " +
          "changeset_adopt_source_references in references ({id, sourceFile, sourceSymbol}) before the plan lands, or the " +
          "landed model can't tie it to the code. Leave the ones with no code of their own (a goal, a requirement) as they are.";
    report.sourceReferences = {
      missing: gaps,
      ...(stale.length > 0 ? { stale } : {}),
      ...(unreferenced.length > 0 ? { unreferenced } : {}),
      next: [missingNext, unreferencedNext, staleNext].filter(Boolean).join(" "),
    };
  }
  await addAcceptedGapsCheck(model, planned, built, report);
  if (recordBehindNote) report.notes.unshift(recordBehindNote);
  if (report.limitedRecord) report.notes.unshift(limitedRecordNote(limitedTo!, report.limitedRecord.unverifiable));
  return { plannedChangeset: { id: planned.id, name: planned.name }, ...report };
}

/** A reference's locations that name a file. */
function locationsOfReference(reference: SourceReference | undefined): SourceLocation[] {
  return (reference?.locations ?? []).filter((l) => typeof l?.file === "string" && l.file.length > 0);
}

/** A location's identity: its file (normalized) and symbol. */
function locationKey(location: SourceLocation): string {
  return `${normalizeFile(location.file) ?? ""}#${location.symbol ?? ""}`;
}

/**
 * A reference with locations added. A location naming only a file gives way to one naming its symbol too,
 * rather than being kept beside it.
 */
export function withLocations(reference: SourceReference, added: readonly SourceLocation[]): SourceReference {
  const copy = (l: SourceLocation): SourceLocation => ({ file: l.file, ...(l.symbol ? { symbol: l.symbol } : {}) });
  const sharpened = new Set(added.filter((l) => l.symbol).map((l) => normalizeFile(l.file)));
  const kept = (reference.locations ?? []).filter((l) => typeof l?.file === "string" && (l.symbol || !sharpened.has(normalizeFile(l.file))));
  const has = (location: SourceLocation) =>
    kept.some((l) => normalizeFile(l.file) === normalizeFile(location.file) && (!location.symbol || l.symbol === location.symbol));
  return { ...structuredClone(reference), locations: [...kept.map(copy), ...added.filter((l) => !has(l)).map(copy)] };
}

/**
 * Matched plan elements (adds and updates, divergent ones too) whose as-built match has source
 * locations the plan's element lacks: a location counts as present when the plan has the same file
 * with the same symbol (or, for a location with no symbol, the same file). See
 * VerifyReport.sourceReferences. A location the plan's own update removes is not one it lacks (#2685).
 */
export function sourceReferenceGaps(plan: Plan, built: BuiltSide, report: VerifyReport): SourceReferenceGap[] {
  const plannedById = new Map(plan.elements.map((e) => [e.id, e]));
  const builtById = new Map(built.elements.map((e) => [e.id, e]));
  const gaps: SourceReferenceGap[] = [];
  for (const m of [...report.elements.matched, ...report.elements.divergent]) {
    if (m.op === "delete" || m.fileOnly) continue;
    const planned = plannedById.get(m.planned);
    const asBuilt = builtById.get(m.built);
    if (!planned || !asBuilt?.sourceReference) continue;
    const builtLocations = (asBuilt.sourceReference.locations ?? []).filter(
      (l) => typeof l?.file === "string" && normalizeFile(l.file)
    );
    if (builtLocations.length === 0) continue;
    const plannedReference = planned.sourceReference ?? null;
    const plannedLocations = (plannedReference?.locations ?? []).filter((l) => typeof l?.file === "string");
    const has = (location: SourceLocation) =>
      plannedLocations.some(
        (p) => normalizeFile(p.file) === normalizeFile(location.file) && (!location.symbol || p.symbol === location.symbol)
      );
    // What the plan's own update takes off the element is not missing from it (#2685): that location, and any in a file the
    // update stops naming altogether (a whole-file reference and a symbol's there).
    const removed = planned.removedLocations ?? [];
    const planRemoves = (location: SourceLocation) => {
      const inFile = (l: SourceLocation) => normalizeFile(l.file) === normalizeFile(location.file);
      return (
        removed.some((l) => locationKey(l) === locationKey(location)) ||
        (!plannedLocations.some(inFile) && removed.some((l) => inFile(l) && (!l.symbol || !location.symbol)))
      );
    };
    const seen = new Set<string>();
    const missing = builtLocations.filter((l) => {
      const key = locationKey(l);
      if (seen.has(key) || has(l) || planRemoves(l)) return false;
      seen.add(key);
      return true;
    });
    if (missing.length === 0) continue;
    const copy = (l: SourceLocation): SourceLocation => ({ file: l.file, ...(l.symbol ? { symbol: l.symbol } : {}) });
    const adopt: SourceReference =
      plannedReference && plannedLocations.length > 0
        ? withLocations(plannedReference, missing)
        : {
            provenance: asBuilt.sourceReference.provenance ?? "extracted",
            locations: missing.map(copy),
            ...(asBuilt.sourceReference.repository ? { repository: { ...asBuilt.sourceReference.repository } } : {}),
          };
    // An element extraction staged and the agent then edited elsewhere (a description, an
    // attribute) still has extraction's reference; only an agent-added element, or an edit of the
    // reference itself, makes it no evidence.
    const editedOnlyElsewhere =
      !!m.editedAfterExtraction?.length && m.editedAfterExtraction.every((e) => !e.field.startsWith("source"));
    gaps.push({
      planned: m.planned,
      built: m.built,
      op: m.op,
      match: m.match,
      ...(m.match === "probable" && m.reason ? { matchReason: m.reason } : {}),
      plannedReference,
      missing: missing.map(copy),
      adopt,
      ...(m.builtByAgent && !editedOnlyElsewhere ? { builtByAgent: true as const } : {}),
    });
  }
  return gaps.sort((a, b) => a.planned.localeCompare(b.planned));
}

/**
 * Planned adds that name no source file and have no as-built match (unverifiable or missing): no
 * match means changeset_adopt_source_references has nothing to copy, so they would land unsourced.
 * See SourceReferenceGaps.unreferenced.
 */
export function unreferencedPlannedAdds(plan: Plan, report: VerifyReport, built?: BuiltSide): UnreferencedPlannedAdd[] {
  const builtById = new Map((built?.elements ?? []).map((e) => [e.id, e]));
  const matchedTo = new Map([...report.elements.matched, ...report.elements.divergent].map((m) => [m.planned, m.built]));
  const result = new Map<string, UnreferencedPlannedAdd["result"]>([
    ...report.elements.missing.map((m) => [m.planned, "missing"] as const),
    ...report.elements.unverifiable.map((u) => [u.planned, "unverifiable"] as const),
  ]);
  const hasFile = (e: VerifyElement | undefined) =>
    (e?.sourceReference?.locations ?? []).some((l) => typeof l?.file === "string" && normalizeFile(l.file));
  // Against an as-built changeset, a match with no source reference on either side leaves the element unsourced too.
  if (built?.kind === "changeset") {
    for (const [planned, builtId] of matchedTo) if (!hasFile(builtById.get(builtId))) result.set(planned, "matched");
  }
  return plan.elements
    // An update counts too (#2070), unless it is intent with no code to point at: its merged reference has no file.
    .filter((e) => (e.op === "add" || (e.op === "update" && !NON_CODE_LAYERS.has(e.layer))) && result.has(e.id) && (result.get(e.id) === "matched" || !matchedTo.has(e.id)))
    .filter((e) => !hasFile(e))
    .map((e) => ({ planned: e.id, result: result.get(e.id)! }))
    .sort((a, b) => a.planned.localeCompare(b.planned));
}

/**
 * Reports the plan's accepted gaps the build contradicts, as evidence in acceptedGaps and a note. A gap
 * inherited from the base that an older relationship contradicts is a note only (see
 * accepted-gaps-verify.ts).
 */
async function addAcceptedGapsCheck(model: Model, planned: Changeset, built: BuiltSide, report: VerifyReport): Promise<void> {
  const counterpart = new Map([...report.elements.matched, ...report.elements.divergent].map((m) => [m.planned, m.built]));
  const check = checkPlanAcceptedGaps(await ChangesetGraph.build(model, planned), built, counterpart, planned.id);
  if (check.checked === 0) return;
  report.acceptedGaps = check;
  const old = check.preexisting?.length ?? 0;
  if (old > 0) {
    report.notes.push(
      `${old} accepted gap(s) the plan's elements inherit from the base are contradicted by a relationship the build ` +
        "didn't add (acceptedGaps.preexisting): an older inconsistency, not part of the plan's changes. Reopen the gap " +
        "(gap_reopen) or delete the relationship if one of them is wrong."
    );
  }
  const n = check.contradicted.length;
  if (n === 0) return;
  report.notes.push(
    `${n} accepted gap(s) in the plan are contradicted by the build (acceptedGaps.contradicted): the build has a ` +
      "relationship the plan decided was deliberately absent. Either the decision is stale (gap_reopen it in the plan) " +
      "or the code drifted from the plan."
  );
}

/** The extraction rule for a built side that came from extraction, from the analyzer's mapping. */
async function extractionRule(
  model: Model,
  options: { analyzer?: string; coverage?: ExtractionCoverage | null },
  codeFiles: string[],
  why: string
): Promise<{ extraction: VerifyExtraction; observability?: ObservabilityCheck }> {
  const analyzer = options.analyzer ?? (await resolveAnalyzerName(model.rootPath).catch(() => "cbm"));
  const coverage = options.coverage !== undefined ? options.coverage : await loadExtractionCoverage(analyzer);
  if (!coverage) {
    return {
      extraction: {
        applied: false,
        reason: `${why}, but the ${analyzer} mapping could not be read, so extraction's blind spots are not known: every planned change is checked.`,
        analyzer,
      },
    };
  }
  return {
    observability: {
      element: (element) => coverage.element(element, codeFiles),
      relationship: (source, predicate, target) => coverage.relationship(source, predicate, target),
      field: (element, field) => coverage.field(element, field),
    },
    extraction: {
      applied: true,
      reason:
        `${why}: planned changes extraction can't produce (intent, types or files no rule covers, relationships no ` +
        "code edge maps to, fields it doesn't write) are unverifiable, not missing.",
      analyzer: coverage.analyzer,
      observableTypes: coverage.observableTypes(),
    },
  };
}

/** The description codebase_extract gives the changesets it creates. */
const EXTRACTION_MARKER = /Staged by codebase_extract/;

/** A file's text under the codebase root, or null. */
function textUnder(root: string, file: string): string | null {
  const abs = path.resolve(root, file);
  if (path.relative(root, abs).startsWith("..")) return null;
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

/**
 * Whether the file under the codebase root holds the symbol: its name (the last segment) as text, or,
 * for a JavaScript or TypeScript test sketch, its title among the file's tests. It says nothing of a
 * symbol a language declares in another way, so a miss is "not confirmed here", for the agent to check.
 */
export function fileHoldsSymbol(root: string, file: string, symbol: string): boolean {
  try {
    const abs = path.resolve(root, file);
    if (path.relative(root, abs).startsWith("..")) return false;
    const text = readFileSync(abs, "utf8");
    if (text.includes(symbol)) return true;
    const name = symbol.split(/[.#:/]/).filter(Boolean).pop() ?? symbol;
    if (!JS_SOURCE.test(file)) return text.includes(name);
    // A test sketch's symbol is its title path (`suite > case`), which the file holds as nested calls, with its own
    // escapes: it is looked up among the file's tests, never by a fragment of a title (#2380).
    // In a test file a symbol with spaces is a title, and a fragment of it says nothing. Elsewhere it is a
    // registered string (a route, say), read by its last segment.
    if (!(TEST_FILE.test(file) && /\s/.test(symbol)) && !symbol.includes(TITLE_SEPARATOR) && text.includes(name)) return true;
    return testTitleFound(testNamesIn(file, text), symbol);
  } catch {
    return false;
  }
}

/**
 * Where an as-built changeset's elements and relationships came from (see AsBuiltShare).
 *
 * Only extraction's record counts, never the provenance an element declares:
 * - an add, when extraction itself staged its id (a Tier-0 or Tier-1 origin, whatever the rule), or
 *   its file and symbol are one of the run's staged symbols, cards or earlier cards, and extraction can produce it there (the
 *   card's candidates, or for an open card the file-aware coverage check). One that would match a planned add by id or
 *   name must also be named after its symbol, not after the plan's element. An extracted add whose
 *   name or attributes differ from what extraction staged is listed in `editedAfterExtraction`;
 * - an update, when the record's `updated` lists its id;
 * - a delete, when it is one of the record's candidate deletes.
 * Without a record, nothing counts.
 */
export function asBuiltShare(
  built: BuiltSide,
  plan?: Plan,
  context: {
    record?: ExtractionRecord | null;
    /** What extraction can produce, for elements of open cards (file-aware). */
    observe?: (element: VerifyElement) => { observable: boolean; reason?: string };
    /** Whether the file exists and names the symbol: what an agent's own "extracted" claim is checked against. */
    symbolInFile?: (file: string, symbol: string) => boolean;
  } = {}
): AsBuiltShare {
  const record = context.record ?? null;
  const changed = built.changedElements ?? [];
  const planAdds = (plan?.elements ?? []).filter((e) => e.op === "add");
  const plannedAdds = new Set(planAdds.map((e) => e.id));
  const plannedNames = new Set(planAdds.flatMap((e) => [...nameKeys(e)]));
  /** The file#symbol locations the plan's adds name: an as-built element naming one of them may be the plan copied. */
  const plannedLocations = new Set(planAdds.flatMap((e) => (e.sourceReference?.locations ?? []).filter((l) => l?.symbol).map((l) => `${normalizeFile(l.file)}#${l.symbol}`)));
  const stagedById = new Map((record?.staged ?? []).map((e) => [e.id, e]));
  const updatedById = new Map((record?.updated ?? []).map((u) => [u.id, u]));
  const candidateDeletes = new Set(record?.candidateDeletes ?? []);
  // Each symbol extraction offered (staged, or as a card now or earlier), by file and symbol.
  const offered = new Map<string, OfferedSymbol[]>();
  for (const entry of [...(record?.staged ?? []), ...(record?.cards ?? []), ...(record?.earlierCards ?? [])]) {
    const key = decisionKey(entry.file, entry.symbol);
    offered.set(key, [...(offered.get(key) ?? []), entry]);
  }

  const declaredExtracted: string[] = [];
  const declaredSet = new Set<string>();
  const notFromExtraction = (e: BuiltElement): string | undefined => {
    if (!record) return "no codebase_extract record of this changeset confirms it";
    if (e.change === "deleted") return candidateDeletes.has(e.id) ? undefined : "a delete that is not one of extraction's candidate deletes";
    if (e.change === "updated") return updatedById.has(e.id) ? undefined : UPDATE_NOT_STAGED_REASON;
    const type = `${e.layer}.${e.type}`;
    // Where an element could be taken for the plan's, its name must come from the code.
    const looksPlanned = plannedAdds.has(e.id) || [...nameKeys(e)].some((k) => plannedNames.has(k));
    const staged = stagedById.get(e.id);
    const located = (e.sourceReference?.locations ?? []).filter((l) => typeof l?.symbol === "string" && l.symbol.length > 0);
    const cards = located.flatMap((l) => offered.get(decisionKey(normalizeFile(l.file), l.symbol!)) ?? []);
    if (!staged && cards.length === 0) {
      // An add the agent staged with provenance "extracted" and a file and symbol of its own is not
      // called hand-added (#1324): extraction missed it, the agent read it from the code. It is
      // listed (declaredExtracted) as work to confirm: the agent's word, not extraction's.
      // Not for one named after the plan's element: that is a copy of the plan, unless the symbols it names are ones the plan's
      // element did not (the plan had no code to name): then they can only have come from reading the code (#2393).
      const copiedFromPlan = looksPlanned && (located.some((l) => plannedLocations.has(`${normalizeFile(l.file)}#${l.symbol}`)));
      if (e.change === "added" && e.sourceReference?.provenance === "extracted" && located.length > 0 && !copiedFromPlan && located.every((l) => context.symbolInFile?.(l.file, l.symbol!))) {
        declaredExtracted.push(e.id);
        declaredSet.add(e.id);
        return undefined;
      }
      const verdict = context.observe?.(e);
      if (verdict && !verdict.observable) return `extraction can't produce it: ${verdict.reason ?? type}`;
      return located.length === 0
        ? "extraction did not stage it, and it names no source symbol"
        : "extraction did not stage it, and no card of its runs has its file and symbol";
    }
    // Extraction itself staged it by this id (any rule, a Tier-0 test case included): its type is
    // the one extraction gave it, so what extraction can produce is not in question. A card the
    // agent staged (origin agent, or an older record with no origin) is checked against its card.
    if (staged && (staged.origin?.by === "tier0" || staged.origin?.by === "tier1")) {
      if (!looksPlanned || namedAfterCard(e, staged) || cards.some((c) => namedAfterCard(e, c))) return undefined;
      return "named after the plan's element, not after the symbol extraction staged it from";
    }
    // The type: one its card allows. A card with no candidates is open, and one recorded without
    // them (an older record's earlier card) is unknown: either way only the file-aware check of
    // what extraction can produce there applies, as it does to an element staged from a card.
    const producible = context.observe ? context.observe(e) : { observable: true };
    const allowed = (c: OfferedSymbol): boolean =>
      c.candidates?.length ? c.candidates.some((t) => t === type || t === `${e.layer}.*`) : producible.observable;
    const fitting = cards.filter(allowed);
    const withCandidates = cards.filter((c) => c.candidates?.length);
    // A card the agent's decide item staged (the run's own record has it, origin agent) is extraction's
    // staging whatever type it chose: overriding the suggested type is the agent's job (#1639).
    const decidedFromCard = staged?.origin?.by === "agent" && cards.length > 0;
    if (!decidedFromCard && withCandidates.length > 0 && !withCandidates.some(allowed)) {
      return `its card allows ${[...new Set(withCandidates.flatMap((c) => c.candidates!))].join(", ")}, not ${type}`;
    }
    if (!decidedFromCard && !producible.observable && withCandidates.length === 0) {
      return `extraction can't produce it ${staged ? "there" : "from its card"}: ${producible.reason ?? type}`;
    }
    if (!looksPlanned) return undefined;
    if ((staged && namedAfterCard(e, staged)) || fitting.some((c) => namedAfterCard(e, c))) return undefined;
    // Staged by a codebase_extract decide (the record lists it with origin agent): DR named it from the card, so it is extraction's staging
    // even when the plan's element carries the same name, as it does when the plan was written from the same cards (#2243).
    if (staged?.origin?.by === "agent" && cards.length > 0) return undefined;
    return staged ? "named after the plan's element, not after the symbol extraction staged it from" : "named after the plan's element, not after its card";
  };

  const byProvenance: Record<string, number> = {};
  const extracted = new Set<string>();
  let fromCards = 0;
  const agentAdded: NonNullable<AsBuiltShare["agentAdded"]> = [];
  const edited: NonNullable<AsBuiltShare["editedAfterExtraction"]> = [];
  for (const e of changed) {
    // What the changeset staged, not the merged element: an update that kept the base's source
    // reference is counted apart, whatever that reference says.
    const declared =
      e.change === "deleted"
        ? "deleted"
        : (e.stagedProvenance ?? (e.change === "updated" ? "sourceUnchanged" : (e.sourceReference?.provenance ?? "none")));
    byProvenance[declared] = (byProvenance[declared] ?? 0) + 1;
    const reason = notFromExtraction(e);
    if (reason !== undefined) {
      agentAdded.push({ id: e.id, declared, reason });
      continue;
    }
    extracted.add(e.id);
    const by = stagedById.get(e.id)?.origin?.by;
    if (e.change === "added" && by !== "tier0" && by !== "tier1" && !declaredSet.has(e.id)) fromCards++;
    const edits = editsAfterExtraction(e, stagedById.get(e.id), updatedById.get(e.id));
    if (edits.length > 0) edited.push({ id: e.id, edits });
  }

  const relationships = (built.changedRelationships ?? []).filter((r) => r.change !== "deleted");
  const betweenExtracted = relationships.filter((r) => extracted.has(r.source) && extracted.has(r.target)).length;
  const addedIds = new Set(changed.filter((e) => e.change === "added").map((e) => e.id));
  const copied = agentAdded.filter((a) => plannedAdds.has(a.id) && addedIds.has(a.id)).map((a) => a.id);
  return {
    elements: { total: changed.length, byProvenance, fromExtraction: extracted.size, ...(fromCards > 0 ? { fromCards } : {}), agentAdded: agentAdded.length },
    relationships: { total: relationships.length, betweenExtracted, other: relationships.length - betweenExtracted },
    record: record ? (record.source === "pending" ? "pending" : "found") : "not-found",
    ...(agentAdded.length > 0 ? { agentAdded } : {}),
    ...(edited.length > 0 ? { editedAfterExtraction: edited } : {}),
    ...(copied.length > 0 ? { copiedFromPlan: copied } : {}),
    ...(declaredExtracted.length > 0 ? { declaredExtracted } : {}),
  };
}

/** A field's value as the record keys it: verify's names, plus `source_reference`. */
function recordFieldValue(element: VerifyElement, field: string): unknown {
  return field === "source_reference" ? (element.sourceReference ?? null) : fieldValue(element, field);
}

function sameRecordValue(field: string, a: unknown, b: unknown): boolean {
  if (field !== "source_reference") return sameFieldValue(field, a, b);
  // By where it points (file and symbol), whatever else either shape carries.
  const where = (v: unknown): string[] => {
    const locations = (v as { locations?: Array<{ file?: unknown; symbol?: unknown }> } | null)?.locations;
    return Array.isArray(locations) ? locations.map((l) => `${String(l?.file ?? "")}#${String(l?.symbol ?? "")}`).sort() : [];
  };
  return sameValue(where(a), where(b));
}

/**
 * What changed in an extracted element after extraction staged it.
 *
 * - An update: each field it changes from the base that the record's `updated` entry doesn't list
 *   (extraction didn't change it), and each listed field whose value differs from the one extraction
 *   wrote (`values`, when recorded).
 * - An add: the name and attributes against what extraction staged; a field extraction later
 *   updated on it (folded into the add) against the value it wrote, when recorded.
 */
function editsAfterExtraction(
  e: BuiltElement,
  staged: { name?: string; attributes?: Record<string, unknown> } | undefined,
  own: ExtractionRecord["updated"][number] | undefined
): ExtractionEdit[] {
  const edits: ExtractionEdit[] = [];
  const values = own?.values && typeof own.values === "object" ? own.values : undefined;
  const byValue = (field: string): ExtractionEdit | undefined => {
    if (!values || !Object.hasOwn(values, field)) return undefined;
    const now = recordFieldValue(e, field);
    return sameRecordValue(field, values[field], now) ? undefined : { field, extracted: values[field] ?? null, now: now ?? null };
  };
  if (e.change === "updated") {
    if (!own) return edits;
    for (const [field, was] of Object.entries(e.updatedFrom ?? {})) {
      if (own.fields && !own.fields.includes(field)) edits.push({ field, extracted: was ?? null, now: recordFieldValue(e, field) ?? null });
    }
    for (const field of own.fields ?? []) {
      const edit = byValue(field);
      if (edit) edits.push(edit);
    }
    return edits;
  }
  if (e.change !== "added") return edits;
  const folded = new Set(own?.fields ?? []);
  if (staged) {
    // Fields extraction itself updated on this add are checked against what it wrote instead.
    edits.push(...editsSinceExtraction(e, staged).filter((d) => !folded.has(d.field) && !(own && !own.fields)));
  }
  for (const field of folded) {
    const edit = byValue(field);
    if (edit) edits.push(edit);
  }
  return edits;
}

/**
 * The name and attributes of an extracted add that differ from what extraction staged. A record
 * entry with a name leaves `attributes` out when there were none; one without a name (an older
 * record) says nothing about either.
 */
function editsSinceExtraction(element: VerifyElement, staged: { name?: string; attributes?: Record<string, unknown> }): ExtractionEdit[] {
  const edits: ExtractionEdit[] = [];
  if (typeof staged.name !== "string") return edits;
  if (staged.name !== element.name) edits.push({ field: "name", extracted: staged.name, now: element.name });
  const stagedAttributes = staged.attributes && typeof staged.attributes === "object" ? staged.attributes : {};
  {
    const keys = new Set([...Object.keys(stagedAttributes), ...Object.keys(element.attributes ?? {})]);
    for (const key of [...keys].sort()) {
      const was = stagedAttributes[key];
      const now = element.attributes?.[key];
      if (!sameValue(was, now)) edits.push({ field: `attributes.${key}`, extracted: was ?? null, now: now ?? null });
    }
  }
  return edits;
}

/**
 * Whether an element is named after a card or staged symbol: the symbol (with or without its class
 * or module path), the card's name or proposal, a module's file, or for a route the same method and
 * path whatever its parameters are called (`GET /owners/{}` is `GET /owners/{ownerId}`).
 */
function namedAfterCard(element: VerifyElement, card: OfferedSymbol): boolean {
  if (card.proposed?.id && card.proposed.id === element.id) return true;
  const route = routeKey(card.symbol) ?? (card.name ? routeKey(card.name) : undefined);
  if (route && routeKey(element.name) === route) return true;
  const keys = nameKeys(element);
  const parts = card.symbol.split(/[.#/\s]+/).filter(Boolean);
  const file = card.file ?? "";
  const names = [card.symbol, card.name, card.proposed?.name, parts[parts.length - 1], file, file.replace(/\.[^./]+$/, "")];
  return names.some((n) => typeof n === "string" && n.length > 0 && keys.has(normalizeName(n)));
}

function normalizeFile(file: string | undefined): string | null {
  return typeof file === "string" && file.length > 0 ? file.replace(/\\/g, "/").replace(/^\.\//, "") : null;
}

/**
 * The warning for a thin as-built changeset: most of the plan's missing relationships (at least
 * three) have an end with no as-built element, so they were never compared with the code. Each
 * names the ends verify found nothing for, so the as-built side, not the build, is the weak part.
 */
export function thinAsBuiltWarning(report: VerifyReport, built: BuiltSide, share?: AsBuiltShare): string | undefined {
  // Staged by hand from extraction's own cards: the as-built side is as wide as the cards, which is
  // said in a note (handStagedNote), not warned about as thin.
  if (share && handStagedFromCards(share)) return undefined;
  const found = new Set([...report.elements.matched, ...report.elements.divergent].map((m) => m.planned));
  const builtIds = new Set(built.elements.map((e) => e.id));
  // A tests link to check with an end that has no as-built element is as unanchored as a missing one.
  const notFound = report.relationships.unverifiable.filter((u) => u.notFoundInBuild);
  const missing = [...report.relationships.missing, ...notFound, ...(report.relationships.testsToCheck ?? [])];
  const unanchored = missing.filter(({ planned }) =>
    [planned.source, planned.target].some((id) => !found.has(id) && !builtIds.has(id))
  ).length;
  if (unanchored < 3 || unanchored * 2 < missing.length) return undefined;
  return (
    `${unanchored} of the ${missing.length} planned relationships the build doesn't show have an end with no as-built element, so ` +
    "they were never compared with the code: the as-built changeset is thin. Stage the extraction at the plan's " +
    "granularity: one element for each planned element, with the symbols of its file as its locations, not one symbol " +
    "standing for the file. One file can back several elements in different layers (an application component and a " +
    "UX sub-view): staging one doesn't cover the other. Then run codebase_extract again for their relationships and " +
    "verify again."
  );
}

/** Most of the as-built elements were staged by the agent from extraction's own cards. */
function handStagedFromCards(share: AsBuiltShare): boolean {
  const { total, fromCards } = share.elements;
  return total > 0 && (fromCards ?? 0) * 2 >= total;
}

/**
 * The note that replaces the thin warning when the as-built side was staged by hand from
 * extraction's own cards: the ends it has no element for are code extraction offered no card for,
 * so they are for the agent to check in the code. It says nothing of the build being thin.
 */
export function handStagedNote(report: VerifyReport, built: BuiltSide, share: AsBuiltShare): string | undefined {
  if (!handStagedFromCards(share)) return undefined;
  const found = new Set([...report.elements.matched, ...report.elements.divergent].map((m) => m.planned));
  const builtIds = new Set(built.elements.map((e) => e.id));
  const unanchored = report.relationships.missing.filter(({ planned }) =>
    [planned.source, planned.target].some((id) => !found.has(id) && !builtIds.has(id))
  ).length;
  if (unanchored === 0) return undefined;
  return (
    `The as-built changeset was staged by hand from extraction's own cards (${share.elements.fromCards} of ${share.elements.total} elements), ` +
    `so it is as wide as the cards extraction offered, not a measure of the build. ${unanchored} missing planned relationship(s) have an end ` +
    "with no as-built element: extraction offered no card for it, or the card was not staged, so verify could not compare it with the code. Check each in the code."
  );
}

/**
 * The note on as-built adds that carry a planned add's id and did not come from extraction. Extracting
 * again is advised only for what extraction could stage: a type no rule produces gets in by hand
 * (#2727). An operation that only lacks a route or source reference can still be extracted.
 */
function copiedFromPlanNote(
  copied: readonly string[],
  built: BuiltSide,
  observability: ObservabilityCheck | undefined,
  unread: UnreadSourceContext,
  handOnly: ReadonlySet<string>
): string {
  const cannot = copied.filter((id) => {
    if (handOnly.has(id)) return true;
    const element = built.changedElements?.find((e) => e.id === id);
    if (!element) return false;
    // A producible type whose files extraction makes no cards from (#2819) is hand-added too.
    if (unreadSourceReason({ ...element, op: "add" }, unread) !== undefined) return true;
    const verdict = observability?.element(element);
    return !!verdict && !verdict.observable && !verdict.unlocated;
  });
  const can = copied.filter((id) => !cannot.includes(id));
  return (
    `${copied.length} as-built element(s) share an id with the plan's adds but did not come from extraction (${copied.join(", ")}).` +
    (can.length > 0
      ? `${cannot.length > 0 ? ` For ${can.join(", ")}: if copied from the plan,` : " If they were copied from the plan,"} their match says ` +
        "nothing about the code; extract again with codebase_extract and leave them out."
      : "") +
    (cannot.length > 0
      ? ` Extraction can't produce ${cannot.join(", ")}, so extracting again won't: a hand add is how it gets into the as-built side, ` +
        `and its match is your reading of the code, so confirm ${cannot.length === 1 ? "it" : "each"} in the code.`
      : "")
  );
}

/** The ids of the hand adds `uncountedNewFileAdds` marked. */
function notCountedIds(share: AsBuiltShare | undefined): ReadonlySet<string> {
  return new Set((share?.agentAdded ?? []).filter((a) => a.notCounted).map((a) => a.id));
}

/**
 * Marks the hand adds that don't speak against the as-built record (#2822): a new module's own component.
 * Extraction makes cards only for symbols, so it gets in by hand. One that names no symbol, each of whose
 * files the range added and holds a symbol of an element extraction's record confirms, is not counted toward
 * the warning or the confidence. Nothing else is: what another type names can't be told from the file list.
 * It stays in `agentAdded`, and its match stays the agent's (`builtByAgent`), so its source reference is
 * still copied only once confirmed.
 */
export function uncountedNewFileAdds(share: AsBuiltShare, built: BuiltSide, changes: NonNullable<BuildFiles["changes"]>): void {
  if (!share.agentAdded?.length) return;
  const byAgent = new Map(share.agentAdded.map((a) => [a.id, a]));
  const declared = new Set(share.declaredExtracted ?? []);
  const changed = built.changedElements ?? [];
  const located = (e: BuiltElement) => (e.sourceReference?.locations ?? []).filter((l) => typeof l?.file === "string");
  const vouched = new Set(
    changed
      .filter((e) => e.change !== "deleted" && !byAgent.has(e.id) && !declared.has(e.id))
      .flatMap((e) => located(e).flatMap((l) => (l.symbol ? [normalizeFile(l.file)] : [])))
  );
  // A renamed file is not at the base under its new name, but it is not new.
  const renamedTo = new Set(changes.deleted.values());
  const isNew = (file: string) => changes.changed.has(file) && !renamedTo.has(file) && changes.fileAtBase?.(file) === null;
  let count = 0;
  for (const e of changed) {
    const entry = byAgent.get(e.id);
    if (!entry || e.change !== "added" || `${e.layer}.${e.type}` !== "application.applicationcomponent") continue;
    const locations = located(e);
    if (locations.length === 0 || locations.some((l) => l.symbol)) continue;
    if (!locations.map((l) => normalizeFile(l.file)).every((f) => f !== null && isNew(f) && vouched.has(f))) continue;
    entry.notCounted = true;
    count++;
  }
  if (count > 0) share.elements.notCounted = count;
}

/** The warning for an as-built side mostly not from extraction: more than half its elements. */
export function asBuiltWarning(share: AsBuiltShare, blindSpotsApplied = true): string | undefined {
  // Not counted on either side: they are no evidence that the rest came from extraction.
  const { notCounted = 0 } = share.elements;
  const total = share.elements.total - notCounted;
  const agentAdded = share.elements.agentAdded - notCounted;
  const edited = share.editedAfterExtraction?.length ?? 0;
  if (total === 0 || (agentAdded + edited) * 2 <= total) return undefined;
  const uncounted = notCountedIds(share);
  const copied = share.copiedFromPlan?.filter((id) => !uncounted.has(id)).length ?? 0;
  // Updates the agent staged by hand: extraction stages the updates it finds (codebase_extract, `since`) and an
  // updates-only range may give it none, so say why this reads low and what raises it (#2075).
  const handUpdates = (share.agentAdded ?? []).filter((a) => a.reason === UPDATE_NOT_STAGED_REASON).length;
  const updatesOnly = handUpdates > 0 && handUpdates * 2 > total
    ? ` ${handUpdates} of them are updates extraction did not stage (an updates-only range may give it none): confidence stays low until the code backs them. ` +
      "Read each in the code and say so, or run codebase_extract with the PR's since so its record holds the updates it finds (suggested.updates), then verify again."
    : "";
  return (
    `${agentAdded + edited} of the ${total} as-built elements were not staged by extraction` +
    (edited > 0 ? ` or were edited after it (${edited})` : "") +
    (copied > 0 ? ` (${copied} share an id with the plan's adds)` : "") +
    ": they are the agent's reading of the code (added by hand with model_add or decide, for code no card shows), not extraction's evidence, " +
    "so the code is what proves them: confirm each in the code (extraction.asBuilt.agentAdded says why each one doesn't count)." +
    (copied > 0 ? " An element that was only copied from the plan says nothing about the code: check it against the code, or remove it." : "") +
    updatesOnly +
    (blindSpotsApplied
      ? " Extraction's blind spots were still applied."
      : share.record === "not-found"
        ? " No extraction record covers this changeset, so extraction's blind spots were not applied."
        : " Extraction's blind spots were not applied.") +
    " changeset_adopt_source_references takes a hand-staged element's source reference once you confirm it (pass its planned id in ids)."
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Lowercase with every non-alphanumeric removed: "Export Orders", "export-orders", "exportOrders" → "exportorders". */
/**
 * The calls that take the built value for each divergent or lifecycle field of a planned element. Only a value
 * the build has can be taken: a name, description or type the build lacks offers nothing, and an
 * attribute the build lacks is removed (a null in attributePatch). Description notes are never
 * here: they are not divergences.
 */
function takeBuiltForElement(id: string, fields: FieldDifference[]): TakeBuiltCall[] {
  const calls: TakeBuiltCall[] = [];
  for (const f of fields) {
    if (f.field.startsWith("attributes.")) {
      calls.push({ field: f.field, tool: "model_update", arguments: { id, attributePatch: { [f.field.slice("attributes.".length)]: f.built ?? null } } });
    } else if ((f.field === "name" || f.field === "description" || f.field === "type") && typeof f.built === "string" && f.built !== "") {
      calls.push({ field: f.field, tool: "model_update", arguments: { id, [f.field]: f.built } });
    }
  }
  return calls;
}

/**
 * The calls that add an element the build added to the plan: a model_add with everything model_add
 * takes (its first source location, the repository, the attributes, so a required one such as a test
 * sketch's status comes with it), then a model_update for each further source location. model_add
 * derives the id from the name, so the call carries none; a note says when the derived id is not the built one.
 */
function takeBuiltForUnplannedElement(element: VerifyElement): TakeBuiltCall[] {
  const reference = element.sourceReference;
  const [first, ...more] = reference?.locations ?? [];
  const args: Record<string, unknown> = {
    layer: element.layer,
    type: element.type,
    name: element.name,
    ...(element.description ? { description: element.description } : {}),
    ...(Object.keys(element.attributes).length > 0 ? { attributes: element.attributes } : {}),
    ...(reference && first ? { sourceFile: first.file, ...(first.symbol ? { sourceSymbol: first.symbol } : {}) } : {}),
    ...(reference && first ? { sourceProvenance: reference.provenance } : {}),
    ...(reference?.repository?.url && reference.repository.commit
      ? { sourceRepoRemote: reference.repository.url, sourceRepoCommit: reference.repository.commit }
      : {}),
  };
  const derived = deriveElementId(element.layer, element.type, element.name).id;
  return [
    {
      field: "element",
      tool: "model_add",
      arguments: args,
      ...(derived !== element.id ? { note: `model_add derives the id ${derived} from the name, not the built ${element.id}; links to it go by that id` } : {}),
    },
    ...more.map((location): TakeBuiltCall => ({
      field: "element",
      tool: "model_update",
      arguments: { id: derived, addSourceLocation: { file: location.file, ...(location.symbol ? { symbol: location.symbol } : {}) } },
    })),
  ];
}

function takeBuiltAddRelationship(source: string, predicate: string, target: string): TakeBuiltCall {
  return { field: "relationship", tool: "relationship_add", arguments: { source, target, predicate } };
}

/** Take the built relationship: delete the planned one, then add the built predicate or the reversed direction. */
function takeBuiltForRelationship(planned: VerifyRelationship, builtPredicate: string, reversed: boolean): TakeBuiltCall[] {
  const field = reversed ? "direction" : "predicate";
  return [
    { field, tool: "relationship_delete", arguments: { source: planned.source, target: planned.target, predicate: planned.predicate } },
    {
      field,
      tool: "relationship_add",
      arguments: reversed
        ? { source: planned.target, target: planned.source, predicate: planned.predicate }
        : { source: planned.source, target: planned.target, predicate: builtPredicate },
    },
  ];
}

/**
 * Fields where the built element differs from what the plan states. Only what the plan states is
 * compared: a description or attribute the build adds beyond the plan is not a divergence. The
 * exception is `removedBy`: fields a planned update changes that the planned record no longer has
 * (an attribute removed, a description cleared). The build must not have them either.
 */
function compareElements(planned: VerifyElement, built: VerifyElement, removedBy?: string[]): FieldDifference[] {
  const fields: FieldDifference[] = [];
  if (planned.type && !sameType(planned, built)) {
    fields.push({ field: "type", planned: planned.type, built: built.type });
  }
  if (planned.name && normalizeName(planned.name) !== normalizeName(built.name)) {
    fields.push({ field: "name", planned: planned.name, built: built.name });
  }
  if (planned.description !== undefined && planned.description.trim() !== (built.description ?? "").trim()) {
    fields.push({ field: "description", planned: planned.description, built: built.description });
  }
  for (const [key, value] of Object.entries(planned.attributes ?? {})) {
    const builtValue = built.attributes?.[key];
    if (!sameAttribute(key, value, builtValue)) {
      fields.push({ field: `attributes.${key}`, planned: value, built: builtValue });
    }
  }
  for (const field of removedBy ?? []) {
    if (field === "description") {
      if (planned.description === undefined && (built.description ?? "").trim() !== "") {
        fields.push({ field, planned: undefined, built: built.description });
      }
    } else if (field.startsWith("attributes.")) {
      const key = field.slice("attributes.".length);
      const plannedHas = planned.attributes !== undefined && Object.hasOwn(planned.attributes, key);
      if (!plannedHas && built.attributes?.[key] !== undefined) {
        fields.push({ field, planned: undefined, built: built.attributes[key] });
      }
    }
  }
  // Both sides always, null where a side has no value, so "absent" reads differently from "same".
  return fields.map((f) => ({ field: f.field, planned: f.planned ?? null, built: f.built ?? null }));
}

/** A field's value on an element, by the names `compareElements` and `changedFields` use. */
function fieldValue(element: VerifyElement, field: string): unknown {
  if (field === "type") return element.type;
  if (field === "name") return element.name;
  if (field === "description") return element.description;
  if (field.startsWith("attributes.")) return element.attributes?.[field.slice("attributes.".length)];
  return undefined;
}

function sameFieldValue(field: string, a: unknown, b: unknown): boolean {
  if (field === "type" || field === "name") {
    return normalizeName(String(a ?? "")) === normalizeName(String(b ?? ""));
  }
  if (field === "description") return String(a ?? "").trim() === String(b ?? "").trim();
  if (field.startsWith("attributes.")) return sameAttribute(field.slice("attributes.".length), a, b);
  return sameValue(a, b);
}

/** A path with its parameters as `{}` (`{ownerId}`, `:ownerId`, `{}`) and no trailing slash. */
function normalizeHttpPath(p: string): string {
  return p.replace(/\{[^}]*\}|:[A-Za-z_]\w*/g, "{}").replace(/\/+$/, "") || "/";
}

/**
 * A route's method and normalized path, from `GET /owners/{ownerId}` or CBM's
 * `__route__GET__/owners/{ownerId}`; undefined for anything else.
 */
function routeKey(text: string): string | undefined {
  const m = /^__route__([A-Z]+)__(\/\S*)$/.exec(text.trim()) ?? /^([A-Z]+)\s+(\/\S*)$/.exec(text.trim());
  return m ? `${m[1]} ${normalizeHttpPath(m[2])}` : undefined;
}

/**
 * Attribute equality. An operation's path matches whatever its parameters are named, and its
 * method ignores case, as extraction compares them (`sameFact` in extraction-plan.ts).
 */
function sameAttribute(key: string, a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") {
    if (key === "http_path") return normalizeHttpPath(a) === normalizeHttpPath(b);
    if (key === "http_method") return a.toUpperCase() === b.toUpperCase();
  }
  return sameValue(a, b);
}

/**
 * Whether the build left a differing field as it was before the plan, or doesn't have it: what a
 * build from extraction looks like for a field extraction never writes.
 */
function buildLeft(planned: PlannedElementChange, built: BuiltElement, difference: FieldDifference): boolean {
  if (difference.built === null) return true;
  if (planned.op !== "update") return false;
  if (planned.baseValues && Object.hasOwn(planned.baseValues, difference.field)) {
    return sameFieldValue(difference.field, fieldValue(built, difference.field), planned.baseValues[difference.field]);
  }
  return built.change !== "updated" && built.change !== "added";
}

/**
 * Whether the build changed `field` from what it was before the plan. Uses the plan's recorded base
 * value; without one, falls back to whether the build changed the element at all (unknown against
 * the base model, where it counts as untouched).
 */
function buildTouched(planned: PlannedElementChange, built: BuiltElement, field: string): boolean {
  if (planned.baseValues && Object.hasOwn(planned.baseValues, field)) {
    return !sameFieldValue(field, fieldValue(built, field), planned.baseValues[field]);
  }
  return built.change === "updated" || built.change === "added";
}

function changedFields(before: VerifyElement, after: VerifyElement): string[] {
  const fields: string[] = [];
  if (before.type !== after.type) fields.push("type");
  if (before.name !== after.name) fields.push("name");
  if ((before.description ?? "") !== (after.description ?? "")) fields.push("description");
  const keys = new Set([...Object.keys(before.attributes ?? {}), ...Object.keys(after.attributes ?? {})]);
  for (const key of keys) {
    if (!sameValue(before.attributes?.[key], after.attributes?.[key])) fields.push(`attributes.${key}`);
  }
  return fields;
}

function sameValue(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

function relKey(rel: VerifyRelationship): string {
  return `${rel.source}::${rel.predicate}::${rel.target}`;
}

function strip(rel: VerifyRelationship): VerifyRelationship {
  return { source: rel.source, predicate: rel.predicate, target: rel.target };
}

function readRelationship(change: StagedChange, resolve: (id: string) => string): VerifyRelationship | null {
  const data = (change.type === "relationship-delete" ? (change.before ?? change.after) : change.after) as
    | Partial<GraphRelationship>
    | undefined;
  const [source, predicate, target] =
    data?.source && data.predicate && data.target
      ? [data.source, data.predicate, data.target]
      : change.elementId.split("::");
  if (!source || !predicate || !target) return null;
  return { source: resolve(source), predicate, target: resolve(target) };
}

function fromId(id: string, layerName: string): VerifyElement {
  const parts = id.split(".");
  return {
    id,
    layer: parts.length >= 3 ? parts[0] : layerName,
    type: parts.length >= 3 ? parts[1] : "",
    name: idNameSegment(id) ?? id,
    attributes: {},
  };
}

export function fromGraphElement(element: GraphElement): VerifyElement {
  return {
    id: element.id,
    layer: element.layer,
    type: element.type,
    name: element.name,
    ...(element.description !== undefined ? { description: element.description } : {}),
    attributes: element.attributes ?? {},
    ...(element.sourceReference ? { sourceReference: element.sourceReference } : {}),
  };
}

/** The `created_at` of a staged record's metadata. */
function createdAtOf(record: Record<string, unknown> | undefined): string | undefined {
  const at = (record?.metadata as { created_at?: unknown } | undefined)?.created_at;
  return typeof at === "string" && at ? at : undefined;
}

function toVerifyElement(record: Record<string, unknown>, layerName: string, id: string): VerifyElement {
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const fallback = fromId(id, layerName);
  return {
    id,
    layer: str(record.layer_id) ?? str(record.layer) ?? fallback.layer,
    type: str(record.type) ?? fallback.type,
    name: str(record.name) ?? fallback.name,
    ...(str(record.description) !== undefined ? { description: str(record.description) } : {}),
    attributes:
      record.attributes && typeof record.attributes === "object"
        ? (record.attributes as Record<string, unknown>)
        : {},
    ...(stagedSourceReference(record) ? { sourceReference: stagedSourceReference(record) } : {}),
    ...(createdAtOf(record) ? { createdAt: createdAtOf(record) } : {}),
  };
}

function emptyCounts(): CategoryCounts {
  return { planned: 0, matched: 0, probable: 0, missing: 0, divergent: 0, unplanned: 0, deletionsNotDone: 0, unverifiable: 0 };
}

function countCategories(
  planned: number,
  section: {
    matched: Array<{ match: MatchKind }>;
    divergent: Array<{ match: MatchKind }>;
    missing: unknown[];
    unverifiable: unknown[];
    unplanned: unknown[];
    deletionsNotDone: unknown[];
  }
): CategoryCounts {
  return {
    planned,
    matched: section.matched.length + section.divergent.length,
    probable: [...section.matched, ...section.divergent].filter((m) => m.match === "probable").length,
    missing: section.missing.length,
    divergent: section.divergent.length,
    unplanned: section.unplanned.length,
    deletionsNotDone: section.deletionsNotDone.length,
    unverifiable: section.unverifiable.length,
  };
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}
