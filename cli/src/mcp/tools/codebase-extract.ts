/**
 * codebase_extract — run the extraction cascade over the indexed code and stage what it finds in
 * an as-built changeset. It never writes the base model and never commits.
 *
 * Founding rule (#1492, CLAUDE.md): DR interprets everything through the agent. Every step below
 * produces evidence and suggestions on a card; only the agent's decisions stage anything.
 *
 * The cascade (docs/analyzers/CASCADE_DESIGN.md):
 * 1. Tier 0 rules and the node mapping (a CBM route suggests an `api.operation`) put a suggestion
 *    on each card they cover, with the rule and its confidence. Nothing is staged, rejected or
 *    hidden for it. The agent accepts suggestions in bulk with `decide` (`as: "suggestion"`).
 * 2. Tier 1 (a decision model), when the checkout opted in (`.dr/analyzers/<analyzer>/tier1.json`,
 *    docs/analyzers/TIER1_DESIGN.md): the cards Tier 0 narrowed or left open get its answer as a
 *    hint, the accept band sorted first. It stages and hides nothing; `acceptTier1: true` is the
 *    agent's decision to take the accept band (cached answers only, so exactly what was shown),
 *    with its relationships. Staged adds and relationship-adds carry `origin` (who decided
 *    them). See codebase-extract-tier1.ts.
 * 3. The calling agent gets the rest: grouped and counted when there are more than a page
 *    (src/analyzers/triage.ts), to decide in bulk with `decide` by a stated rule
 *    (codebase-extract-decide.ts), then as cards by view and page for what is left, which it
 *    stages with model_add or decides one at a time.
 *
 * A project's own rules (`documentation-robotics/extraction-rules.yaml`, src/analyzers/project-rules.ts)
 * are the agent's own recorded decisions, applied before cards are made, and every run lists what
 * they decided so the agent re-checks them. `decide` with `keep: true` writes them.
 *
 * Only what differs from the model is staged (src/analyzers/extraction-plan.ts): existing elements
 * are matched by source file and symbol; a changed match is an update, no match is an add, and an
 * element whose code is gone is listed as a candidate delete, never staged. Re-running on unchanged
 * code stages nothing.
 *
 * A run saves what it read (codebase-extract-run.ts, #2670), and a call that decides, accepts, rejects or previews is planned
 * from that: it reads no code, only the model, the plan, the rules and the recorded decisions, as they are now. What it
 * decides on a file that changed since the run waits, and the rest applies. `since` limits the run to files changed since a git ref, which is how the
 * verify workflow extracts a branch's build for changeset_verify.
 *
 * It runs inline: on this repository (4,800 cards, 25,000 mapped edges) a run takes a few seconds.
 * It never replaces the active changeset (#2472): a bootstrap or a reconcile becomes active only when
 * none is. A run that stages nothing creates no changeset (#2284): its cards wait in pending.json for
 * the decision that stages first, or the changeset the agent creates. With no changeset named, a later
 * run goes on with the as-built record of its range and plan (codebase-extract-changeset.ts), and the
 * decisions in it stand unless their code changed (codebase-extract-carry.ts, #2454).
 *
 * "Not an element" decisions are kept per worktree (core/extraction-decisions.ts), by file
 * and symbol: a card or staged symbol the agent rejects (`reject`, which unstages what is still
 * staged for it), and an element this tool staged that the agent then unstaged. An unstaged one
 * lasts while its changeset is staged and after it lands without the element; discarding the
 * changeset drops it. Later runs leave those symbols out, and say how many; `clearRejected` forgets
 * them. A `reject` can also name the files a run's cards are in (a path or glob), and records every
 * undecided card there.
 *
 * "Not a relationship" decisions sit beside them (`notRelationships`), by source, predicate and
 * target: a relationship the agent rejects, and one this tool staged that the agent unstaged. An
 * unstaged one lasts while its changeset is staged and after it lands (landing without it confirms
 * it was wrong); discarding the changeset drops it. Later runs don't stage them, so a rerun on
 * unchanged code after the decision makes no changeset. An unstaged one whose changeset landed is
 * dropped once an end is deleted from the model (or renamed); a rejected one is never dropped.
 *
 * A `since` run that reaches far back (many commits, or many cards) says so and offers narrower
 * ranges with an estimate of their cards; `preview: true` gives those counts without staging or
 * recording anything, before a long run. When most undecided cards sit in a few folders no model
 * element names, `next` suggests listing them in `.cbmignore`.
 *
 * Relationships and deletions are suggestions (#1492, "agents interpret everything"): the links the
 * edge mapping gives CBM edges (a call, a usage, a test file's name) come back as `suggested.links`
 * with their evidence, and the elements whose code is gone as `candidateDeletes`; nothing is staged
 * for either until the agent accepts it (`acceptLinks`, `acceptDeletes`: in bulk, by evidence kind,
 * predicate, files, confidence or id), and what it accepts carries origin agent with `suggestedBy`.
 */

import { recordedRejections } from "../../analyzers/recorded-rejections.js";
import { ignoreRecordBaseIndex } from "../../core/changeset-base-index.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { atomicWrite } from "../../utils/file-io.js";
import path from "node:path";
import { z } from "zod";
import { changesetArgument, countLimitArgument, sinceArgument } from "../argument-vocabulary.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES } from "../../core/paging.js";
import { requiredAttributesFor } from "../../utils/required-attributes.js";
import { itemOrOther, strictItem } from "../strict-schema.js";
import { suggestedLinkConflicts, type SuggestedLinkConflict } from "../../core/cardinality.js";
import {
  acceptedDeletes,
  idOnlyReason,
  acceptedLinks,
  fileMatches,
  linkEdge,
  linkFiles,
  linkFilterGiven,
  linkKey,
  suggestedLinkMatches,
  tally,
  type AcceptDeleteItem,
  type AcceptLinkItem,
  type ListedSuggestedLink,
} from "../../analyzers/suggestions.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { accountForRangeFiles, cbmIgnored, rangeCoverage, rangeReadCounts, type RangeCoverage, type RangeFile, type RangeFileList } from "../../analyzers/range-coverage.js";
import { codeChangesSince, inDirs, scopeChanges, sinceWarning, type CodeChangesResult } from "../../analyzers/code-changes.js";
import { CARD_VERSION, INFRA_FILE, VENDOR_EXCLUDE, isExtractedFile } from "../../analyzers/cards/build.js";
import { fileKind, findContentFolders, groupContentChanges, rangeFirst, scanWrittenDirectories, touchedByRange, type CodeSite, type ContentChangeGroup, type ContentFolderCandidate, type FolderNames, type RangeLines, type StoreCandidate } from "../../analyzers/cards/store-candidates.js";
import { readCodebaseFiles } from "../../analyzers/codebase-files.js";
import { isJsTestFile } from "../../analyzers/cards/test-cases.js";
import { findRouteCandidates, type RouteCandidate } from "../../analyzers/cards/route-candidates.js";
import { findApiClientCandidates, type ApiClientCandidate } from "../../analyzers/cards/api-client-candidates.js";
import { elementLocations, routeKey, routerPrefixReader } from "../../core/code-matcher.js";
import { rangeSize as gitRangeSize, type RangeSize } from "../../analyzers/range-size.js";
import { ExtractionTimeoutError, shortQualifiedName, type ExtractedSymbol, type ExtractionGraph } from "../../analyzers/cards/extract.js";
import type { GraphNode } from "../../analyzers/cards/types.js";
import { currentGitHead, readIndexFreshness } from "../../analyzers/active-analyzer.js";
import { endSpan, setSpanAttribute, startActiveSpan, startSpan } from "../../telemetry/index.js";
import type { DocEvidence } from "../../analyzers/cards/docs.js";
import type { AnalyzerBackend } from "../../analyzers/base-analyzer.js";
import { getCliVersion } from "../../analyzers/version.js";
import type { DetectedChanges, ImpactedSymbol } from "../../analyzers/types.js";
import { detectChangesInBackground, detectJobStatus, detectionFallbackNotice, notACommitEvidence, type DetectJob } from "./codebase-extract-detect.js";
import {
  changedSinceRun,
  changesOf,
  FileReader,
  filesHeldBy,
  graphOfFiles,
  loadRun,
  packGraph,
  pruneRuns,
  SAVED_RUN_FORMAT,
  saveRun,
  type SavedRun,
} from "./codebase-extract-run.js";
import { decidedByFile, incrementalRerun, isAncestorCommit, mergeRunLists, ROUTE_EDGE_FILES, routeReach, wasTipOfBranch, type IncrementalBasis, type IncrementalPlan, type WholeRead } from "./codebase-extract-incremental.js";
import type { ClusterReport } from "../../analyzers/cards/clusters.js";
import {
  attributeChangedLines,
  asCheckAgain,
  decisionKey,
  ownerTypeResolver,
  impactedElements,
  weakCallKeys,
  isTier1Rule,
  tier1Askable,
  withTier1Decided,
  withTier1Hints,
  type ImpactHint,
  needsAttributesCard,
  planElements,
  linkTouchesRange,
  changedSymbolNames,
  planRelationships,
  renamesOf,
  sortUndecided,
  sourceSymbolOf,
  asSentence,
  INFERRED_TEST_EDGE,
  symbolChangedInRange,
  codeChangedIn,
  type ElementPlan,
  type PlannedElement,
  type PlannedRelationship,
  type CandidateDelete,
  type PlannedUpdate,
  type UndecidedCard,
  type UndecidedKind,
  parseRouteReference,
} from "../../analyzers/extraction-plan.js";
import { relationshipNotInDeclaredSpec, typeNotInDeclaredSpec } from "../../core/declared-spec.js";
import { getCliBundledSpecVersion } from "../../utils/spec-version.js";
import { assertAgentDecided, Changeset, type ChangeOrigin, type StagedChange } from "../../core/changeset.js";
import { ChangesetGraph, changesetRevisionToken } from "../../core/changeset-graph.js";
import { noneWhenShared } from "../../core/changeset-lookup.js";
import { splitByAcceptedGaps } from "../../core/accepted-gaps-verify.js";
import { normalizeNodeType } from "../../generated/node-types.js";
import { Element } from "../../core/element.js";
import type { Model } from "../../core/model.js";
import { setStagedSourceReference } from "../../core/staged-source-reference.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { leadsOnChangedFiles, type ChangedFileLead } from "../../core/changed-file-leads.js";
import { usedByChanged, type ChangedUse } from "../../analyzers/changed-uses.js";
import { PLANNED_DELETES_NOTE, linksStep, linksToCheck, linksToCheckNote, markPlanned, plannedDeletesNotSuggested, plannedSide, whyNotSuggested, type SuggestionContext } from "./codebase-extract-deletes.js";
import type { ElementRebase } from "../../core/staged-changeset-storage.js";
import { builtFromGraph, fileHoldsSymbol, planFromModel, type BuiltElement, type Plan } from "../../core/changeset-verify.js";
import { matchPlannedElements } from "../../core/changeset-matching.js";
import { declaredSymbol, readBuildFiles } from "../../core/build-evidence.js";
import { tryReadBaseIndex } from "../../core/changeset-base-index.js";
import { TraceDirection } from "../../core/dependency-tracker.js";
import { elementIdentifiers } from "../../core/relationships.js";
import { spawnSync } from "node:child_process";
import { dependencyTracker } from "./model-delete.js";
import { hashFiles, UNREAD_EDIT } from "../../core/reconciliation.js";
import {
  decideExtractionPurpose,
  EXTRACTION_PURPOSE_ARGS,
  extractionPurpose,
  isRecordPurpose,
  purposeOf,
  RECONCILING_PURPOSES,
  readPurpose,
  resolveCommit,
  type ChangesetPurpose,
  type ExtractionPurposeDecision,
} from "../../core/changeset-purpose.js";
import { getAllLayerIds, isValidLayer } from "../../generated/layer-registry.js";
import { loadExtractionCoverage, type ExtractionCoverage } from "../../core/extraction-observability.js";
import { validatePlannedAdds } from "../../analyzers/validate-planned.js";
import { suggestionOf } from "../../analyzers/suggestion.js";
import { getValidRelationships } from "../../generated/relationship-index.js";
import type { SourceReference } from "../../types/source-reference.js";
import { CLIError, ErrorCategory, formatValidOptions } from "../../utils/errors.js";
import { FileLock } from "../../utils/file-lock.js";
import { detailField, acquireProjectWriteLock, compactJson, errorResult, jsonResult, loadModel, reloadModel, rootPathSchema, runTool, type McpToolContext, type McpToolDefinition } from "./shared.js";
import { changesetUnstageHandler } from "./changeset-editing.js";
import {
  crossModelTargets,
  crossRepoRunWarnings,
  declaredTargets,
  hasReference,
  loadCrossRepoConfig,
  planCrossModelReferences,
  undeclaredTargetsWarning,
  type CrossModelPlan,
  type PlannedReference,
} from "../../analyzers/cross-model.js";
import {
  compactHint,
  countUncached,
  holdsForWarming,
  openExtractTier1,
  runExtractTier1,
  shownHints,
  skippedBlock,
  tier1DeadlineAt,
  warmingBlock,
  warmingCapacity,
  type ExtractTier1Result,
} from "./codebase-extract-tier1.js";
import { runningFill } from "../../analyzers/index-job.js";
import {
  PROJECT_RULES_FILE,
  PROJECT_RULE_PREFIX,
  isProjectRule,
  loadProjectRules,
  relationshipRuleFor,
  ruleNameFor,
  saveProjectRule,
  subjectOf,
  type CompiledRule,
  type ProjectRule,
} from "../../analyzers/project-rules.js";
import {
  DEFAULT_GROUP_DEPTH,
  DEFAULT_SHARED_BY,
  filterCards,
  groupCards,
  groupPath,
  inPile,
  normFile,
  kindRows,
  pageOf,
  planCoverage,
  sharedHelperGroups,
  type CardFilter,
  type PlanCoverageItem,
  type PlannedElementRef,
  type SharedHelpers,
} from "../../analyzers/triage.js";
import { foldHelperCards, type HeldElement } from "../../analyzers/helper-groups.js";
import { BATCH_FILE_DESCRIPTION, readBatchFile } from "../batch-file.js";
import { batchReport, verboseSchema, type BatchAttentionGroup, type BatchItemResult } from "./batch-result.js";
import {
  cardsNamed,
  compileDecide,
  namesCode,
  decideItemSchema,
  ruleReport,
  ruleWarnings,
  cardRuleName,
  type CardRef,
  type DecideItem,
  type RuleReport,
  RULE_SAVED_NOTE,
  refuseSecondNames,
} from "./codebase-extract-decide.js";
import { loadSpecCriteria } from "../../analyzers/classifier/criteria.js";
import { alternativesFrom } from "../../analyzers/shared-use.js";
import type { Tier1Session } from "../../analyzers/classifier/session.js";
import type { Tier1Block } from "../../analyzers/classifier/types.js";
import {
  analyzerNotFoundError,
  canonicalRoots,
  defaultCodebaseToolDeps,
  describeIndex,
  isIndexedSource,
  refreshIndexCall,
  requireFreshIndex,
  staleIndexSection,
  uncommittedFileHashes,
  type CodebaseToolDeps,
} from "./codebase-shared.js";
import { indexFirst, indexFirstDeadline } from "./codebase-index.js";
import { holdStaleInPlan, type HeldForStaleIndexPlan } from "../../analyzers/extract-stale.js";
import { STALE_INDEX_KIND } from "../../analyzers/verify-stale.js";
import {
  MAX_LISTED,
  type StoredCards,
  type EarlierCard,
  type StagedBySymbol,
  stagedAs,
  DESCRIPTIONS_FILE,
  type NotElementDecision,
  type NotRelationshipDecision,
  relationshipKey,
  PREVIEW_FILE,
  PENDING_FILE,
  LAST_RUN_FILE,
  SHOWN_FILE,
  KEEP_FILES,
  extractDir,
  symbolsOfLandedRecords,
  writeCardsRecord,
  cardsPath,
  emptyChangeset,
  readJson,
  readDecisions,
  writeDecisions,
  pruneOrphanedRelationshipDecisions,
  unstagedRelationships,
  recordLandedUnstages,
  clearDecisions,
  type RelationshipRef,
  stagedRelationshipAdds,
  runCallArgs,
  markRecords,
  unstagedIds,
} from "./codebase-extract-records.js";
import { forgetFiles, readExtractionSummary, settleUndecided } from "../../core/extraction-summary.js";
import { askedEntries, limitBlock, limitDetection, limitHeld, limitRange, limitSentence, readBefore, sameLimit, type RangeLimit } from "./codebase-extract-limit.js";
import {
  changesetForRun,
  EXTRACTION_PURPOSES,
  isAsBuiltRecord,
  latestRunAt,
  namedPlanId,
  ofAnotherPlan,
  planInForce,
  limitLeftOut,
  rangeLeftOut,
  latestRun,
  recordOfPlan,
  runsAt,
  DEFAULT_RECORD_NAME,
  MOVES_WITH_HEAD,
  runOfRange,
  defaultRecordName,
  earlierRecordNotUpdated,
  renameRecord,
  renamedRecord,
  type AsBuiltRun,
  type PlanInForce,
} from "./codebase-extract-changeset.js";
import { inPreviewTurn, inTurn } from "./codebase-extract-turn.js";
import { StagedEdits } from "../../core/staged-edits.js";
import {
  addedForNoCode,
  carriedAnswer,
  carriedItems,
  carriedLinks,
  carryDecisions,
  countConfirmed,
  editCarried,
  refusedAttributes,
  fileNamesSymbol,
  leftToTheAgent,
  markCarried,
  replacedByNothing,
  settleCarried,
  unstagedSince,
  type NotReplaced,
  sharedElementOf,
} from "./codebase-extract-carry.js";
import {
  rejectItemSchema,
  notElementsResult,
  changesetRejectables,
  stagedExtractedCards,
  otherOwnersOfSymbol,
  cardsToReject,
  type RejectItem,
  type RejectProblem,
  splitRejects,
  type FilesRef,
  type FilesSkipped,
  filesReject,
  notElementRecord,
  unkeepable,
  modelledKeys,
  plannedKeys,
  exactly,
  routeInCode,
  recordedSpelling,
  quotesText,
  relationshipsToReject,
  relationshipsInFiles,
  namedBy,
  notElementItems,
  notElementsNarrowed,
  notRelationshipItems,
  notRelationshipsResult,
  leftOutNote,
  leftOutOfRange,
  notElementsInRange,
  notFollowedCases,
  type LeftOutOfRange,
  ownersOfSymbols,
} from "./codebase-extract-reject.js";
import { DEFAULT_HELD_SYMBOLS, UNAPPLIED, decideResultsOf, decisionNeedsAttention, heldSection, keptRuleConflicts, sameFileByFile, sameFileSection, shortSameFileRow, whatWasRecorded, type WaitingDecision, modelledNote } from "./codebase-extract-decide-results.js";
export { sameFileByFile, sameFileSection, shortSameFileRow } from "./codebase-extract-decide-results.js";
import { decisionTarget, separateTests } from "./codebase-extract-target.js";
import { applyDecisions, type AppliedDecisions } from "./codebase-extract-apply.js";
import { GIT_READ_CONFIG } from "../../core/git-read-config.js";
export { relationshipRefOf } from "./codebase-extract-reject.js";

const DEFAULT_PAGE_SIZE = 25;
/**
 * The size a response with cards aims to stay under. Clients save larger tool results to a file
 * (Claude Code does above about 25-30 KB), which the agent then has to search.
 */
/** The size a compact answer (detail: "compact") stays under: the 15 KB every dr tool's compact answer keeps to (0.24.0, #2542). */
export const COMPACT_BUDGET_BYTES = COMPACT_ANSWER_BYTES;
/**
 * The size every answer with cards or a list aims to stay under (#2589): the one 15 KB budget, which a run, a page of cards and a
 * list read keep to as a compact answer does. Clients save larger tool results to a file (Claude Code does above about 25-30 KB),
 * which the agent then has to search.
 */
const RESPONSE_BUDGET_BYTES = COMPACT_BUDGET_BYTES;
/** What an answer the agent asked for with detail: "full" may weigh: the whole report, within one tool result (0.24.0). */
const FULL_BUDGET_BYTES = DEFAULT_ANSWER_BYTES;
/** Groups of cards a response lists by default. */
const DEFAULT_GROUPS = 50;
/** A candidate delete this run staged as a delete. */
interface StagedDelete {
  id: string;
  layer: string;
  type: string;
  evidence: CandidateDelete["evidence"];
  file: string;
  symbol?: string;
  detail: string;
}

/** Layers that hold intent, not code: a planned element there has no declaration for extraction to find. */
const INTENT_LAYERS: ReadonlySet<string> = new Set(["motivation", "business", "product"]);

/**
 * The lists `list` reads from a run's record. Every shortened list's hint names one of these
 * (capped's name is typed by it), so the call the hint gives is one the schema accepts.
 */
const RUN_LISTS = [
  "groups",
  "candidateDeletes",
  "sketchesToCheck",
  "linksToCheck",
  "plannedDeletesNotSuggested",
  "heldDeletes",
  "heldSketches",
  "unjudged",
  "deleted",
  "updated",
  "retyped",
  "impacted",
  "onChangedFiles",
  "usedByChanged",
  "ruleDecided",
  "sharedHelpers",
  "sharedTestHelpers",
  "unplacedWrites",
  "planCoverage",
  "unwiredTests",
  "weakCalls",
  "unmodelledCalls",
  "suggestedLinks",
  "notElements",
  "notRelationships",
  "declaredSpecNotStaged",
  "contradictedGaps",
  "retiredDecisions",
  "suggestedUpdates",
  "rules",
  "outsideLayers",
  "storeCandidates",
  "routeCandidates",
  "apiClientCandidates",
  "contentChanges",
  "rangeFiles",
  "leftOut",
  "carried",
  "sameFile",
  "helperCallsLeftOut",
  "notElementsInRange",
  "notFollowed",
  "testFilesNotRead",
] as const;

/** A list `list` can read: the name a shortened list's hint gives. */
type RunListName = (typeof RUN_LISTS)[number];

/** The lists `files` filters. Beside any other list it limits or names a run, or is refused (#2922): never ignored. */
const LISTS_BY_FILES: ReadonlySet<string> = new Set<RunListName>(["notElements", "notElementsInRange", "notFollowed"]);
const filtersByFiles = (list: string | undefined): boolean => !!list && LISTS_BY_FILES.has(list);

/** A `files` or `view` beside a list it doesn't filter: refused, naming what does (#2922). */
function notFilteredBy(argument: "files" | "view", list: string, more: string[] = []): CLIError {
  const filter =
    list === "suggestedLinks"
      ? 'linkFilter: {files} filters "suggestedLinks"'
      : list === "groups"
        ? 'view: {files} filters "groups"'
        : `files filters list: ${[...LISTS_BY_FILES].map((name) => `"${name}"`).join(", ")}; view: {files} reads the cards of some files`;
  return new CLIError(`${argument} doesn't filter list: "${list}". Nothing was read`, ErrorCategory.USER, [filter, `Or leave ${argument} out to read the whole list`, ...more]);
}

/**
 * Which suggested links the agent accepts, as its own decision. Every condition given must hold; an
 * item with none is refused (`all: true` alone says "every suggestion", on purpose; beside other conditions they narrow it).
 */
const acceptLinkItemSchema = strictItem("An acceptLinks[] item", {
  edge: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The evidence the suggestion rests on: the CBM edge (CALLS, USAGE, ...), TEST_FILE_NAME (a tests link inferred from a test file's name), TEST_CALL_VIA_REJECTED (a test's call followed through code no element stands for) or CALL_VIA_HELPER (a call made through a private helper that is no element)."),
  predicate: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("The suggested relationship's predicate (tests, depends-on, ...)."),
  files: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("A file, a folder or a glob: suggestions whose source element's code (a test's file for a tests link) is in it."),
  source: z.string().min(1).optional().describe("A suggestion's source element id."),
  target: z.string().min(1).optional().describe("A suggestion's target element id."),
  minConfidence: z.number().min(0).max(1).optional().describe("Only suggestions whose best call has at least this resolution confidence (a suggestion with no recorded confidence is not matched, and the answer says when that is why an item matched nothing)."),
  keys: z.array(z.string().min(1)).optional().describe("Specific suggestions, as source::predicate::target."),
  all: z.literal(true).optional().describe("Every suggestion this run lists; beside other conditions, they narrow it to the ones they select. A decision to take all of them: read them first."),
  reason: z
    .string()
    .min(1)
    .optional()
    .describe("Why you accept these links, in a few words, as a decide item's reason. Kept on each staged link's origin (changeset_show), so the record says the decision was yours and why."),
});

/**
 * Which suggested links `list: "suggestedLinks"` reads: the conditions an acceptLinks item takes (the same rule matches them,
 * so a filter reads the links the same item matches: acceptLinks stages those without a conflict or a missing end), without `all` and `reason`, which decide and so aren't part of a read.
 */
const linkFilterSchema = strictItem("linkFilter", {
  edge: acceptLinkItemSchema.shape.edge,
  predicate: acceptLinkItemSchema.shape.predicate,
  files: acceptLinkItemSchema.shape.files,
  source: acceptLinkItemSchema.shape.source,
  target: acceptLinkItemSchema.shape.target,
  minConfidence: acceptLinkItemSchema.shape.minConfidence,
  keys: acceptLinkItemSchema.shape.keys,
});

/** Which suggested deletes the agent accepts, as its own decision. */
const acceptDeleteItemSchema = strictItem("An acceptDeletes[] item", {
  evidence: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The suggestion's evidence: file-deleted, symbol-missing, file-renamed, file-missing, reference-never-matched, decision-superseded."),
  files: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("A file, a folder or a glob: suggested deletes whose element's code was there."),
  ids: z.array(z.string().min(1)).optional().describe("Specific elements, by id."),
  all: z.literal(true).optional().describe("Every suggested delete this run lists; beside other conditions, they narrow it to the ones they select. A decision to take all of them: read them first."),
});

/**
 * The forms acceptLinks and acceptDeletes take, for the refusal of a value none of them fits (#2588): a shape the tool doesn't
 * take is wrong input, refused naming the shapes and a call written in one, never read as accepting nothing.
 */
const ACCEPT_LINK_FORMS =
  '"all", one source::predicate::target key, an item {edge, predicate, files, source, target, minConfidence, keys, all: true, reason} or a list of them, ' +
  'with the run\'s own arguments: codebase_extract with changeset, since and acceptLinks: {all: true} accepts every suggested link as your decision';
const ACCEPT_DELETE_FORMS =
  '"all", one evidence kind (file-deleted, symbol-missing, file-renamed, file-missing, reference-never-matched, decision-superseded), an item {evidence, files, ids, all: true} or a list of them, ' +
  'with the run\'s own arguments: codebase_extract with changeset, since and acceptDeletes: {all: true} accepts every suggested delete but the likely renames and moves and the elements with other locations, which only an ids item takes';

const inputSchema = {
  changeset: changesetArgument("Name (or id) of the as-built changeset to stage into. Created when absent, reused when it is staged. " +
        "Default: the staged as-built record of the same range (since) and plan, at whatever commit it was read, so its decisions stand; else, for decide, the active changeset when it is an empty one that says as-built " +
        "in its name or description (changesetChosen says which was taken); else extract-<short git HEAD>, or extract-<since base>..<HEAD> with since. " +
        "Never a plan: a changeset that is a plan (changeset_create made it) is refused, because staging into it would change its purpose; pass the plan as plan (with since) " +
        "and a name that does not exist yet here, or leave this out.", { minLength: 1 }),
  since: sinceArgument(
    "A git ref (branch, tag or commit). Extract only the files changed since its merge base with HEAD, plus " +
      "uncommitted ones. To verify a branch's build, pass the branch it started from. A local branch that is behind its upstream (a main not pulled) widens the range " +
      "to earlier work: the answer's sinceWarning says so and names the upstream (origin/main) to pass instead; the range asked for is still the one read. " +
      "Into a staged reconcile, a since inside its range (from where it started up to the head it read) extends it: the run re-reads its own since up to the current head, " +
      "keeps its decisions, and shows the decided cards whose code the new commits changed as check-again cards (#2525)."
  ),
  purpose: z
    .enum(EXTRACTION_PURPOSE_ARGS)
    .optional()
    .describe(
      "With since: what the changeset this run makes is for, overriding the rule. By the rule, with a plan active the run is its verification record; with " +
        "no plan active, a since that is the model's last reconciled code commit (project_status codeDrift.reconciledBy.codeCommit) makes a reconcile " +
        "(landing it reconciles the model with the code), and any other since makes a verification record (never landed; it names the staged plan it " +
        "verifies, or says it found none). Use reconcile or verification to say otherwise."
    ),
  plan: z
    .string()
    .min(1)
    .optional()
    .describe(
      "With since: the plan (a staged changeset's id or name) to compare the build against, as changeset_verify takes changeset. planCoverage compares with it " +
        "and the as-built changeset names it as the plan it verifies, whichever changeset is active (without plan, it is the active plan, or the one the active " +
        "as-built record verifies). since decides the purpose as it does with no plan: the reconciled commit " +
        "makes a reconcile, any other since a verification record of this plan; purpose overrides."
    ),
  layers: z
    .array(z.string())
    .optional()
    .describe(
      "Only these layers (canonical names). Default: every layer. A re-run into a changeset may name fewer layers than its run had (not others): " +
        "it is a narrower pass inside that run's range, and the changeset keeps the run's own layers."
    ),
  files: z
    .array(z.string().min(1))
    .min(1, "files is an empty list: leave it out to read every file")
    .optional()
    .describe(
      "Files, folders or globs, from the codebase root. With since and no changeset: the run is limited to those files of the range (a deleted or renamed file is named like any other), " +
        "so a range that also holds other work can be read for one change's files (by file: one both touched shows both; git diff --name-only --no-renames --relative <base> <head> lists a change's files). " +
        "Cards, suggestions and the record cover only them, scope.limitedTo says what was left out, later calls into its changeset keep the limit, and it is always a verification record; after a fix, name that changeset with a list that covers the old one to extend the limit. " +
        "With changeset naming any other run: narrow this pass to these files inside what that run read, so a large changeset re-runs within its time; its other cards, candidate deletes and suggestions stay. " +
        'With list: "notElements", "notElementsInRange" or "notFollowed" and nothing to decide they filter that list instead; beside another list they are refused unless they name the run read.'
    ),
  forAdded: z
    .literal(true)
    .optional()
    .describe(
      "A re-run into an extraction changeset only: narrow it to the source files of the elements you added (model_add) since the run, to get suggested links for them without reading the whole range again. " +
        "Elements the run staged itself are not included. Combine with layers to narrow it further."
    ),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe(
      `Undecided cards per page (default ${DEFAULT_PAGE_SIZE}). A page that would make the response larger than about ` +
        `${RESPONSE_BUDGET_BYTES / 1024} KB (${FULL_BUDGET_BYTES / 1024} KB with detail: "full") leaves its reading notes out, has its cards shortened, then is cut to its first cards, and says so with the call that reads on.`
    ),
  status: z
    .boolean()
    .optional()
    .describe(
      "Report the background detect_changes job of a since run (its state, error and whether its result is cached) and start nothing. " +
        "A since run over a long range reads detect_changes in the background once it has waited its share of the budget, and answers resumable: true; " +
        "call with status: true and wait: 30 until job.state is done, then repeat the run's own call (it reads the cached result and has the whole budget for the run)."
    ),
  wait: z
    .number()
    .min(0)
    .max(50)
    .optional()
    .describe("With status: seconds to block until the job ends (at most 50). Returns early when it does."),
  page: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Page of undecided cards (default 1). Page 2 and later read the last run's cards, with its since and layers: nothing is extracted or staged."
    ),
  reject: z
    .array(rejectItemSchema)
    .optional()
    .describe(
      "What is not in the model, each item with one of card, files or relationship, and a reason. card: a card of this " +
        "extraction (cardId, or a symbol only one card has), a symbol it staged (an agent decision made it), or the id of an element " +
        "staged from it. files: every undecided card in matching files (a path or glob from the codebase root; * stays in one folder, so use **/*.md for any depth), " +
        "instead of one call per card; a card whose symbol an element now names is left out and counted (modelled), as is one except names. " +
        "With decide in the same call, decide is applied first and files covers only the cards it leaves undecided; a card a decide item names is decide's. " +
        "relationship: {source, predicate, target}, or its key \"source::predicate::target\" as a suggested link carries it, of a wrong relationship. Recorded for the project until cleared, so " +
        "later runs leave them out; what is still staged for them in the changeset is unstaged (an element with its relationships). " +
        "An item that names nothing (a pattern no card is in, an unknown card) is listed in reject.attention and the others are still recorded; " +
        "the call is refused only when no item applies. A call with only reject or clearRejected records and runs nothing. " +
        "Recorded decisions are this worktree's: each worktree starts from a copy of the main checkout's file, and later ones don't reach the others (not in git); keep: true writes a rule instead. A card you can name as file#symbol, and a route as file#METHOD /path ({id} or :id; codebase_verify's in_graph_only routes, which have no card), is rejected without a run having shown it; any other name needs the run that shows its cards (codebase_extract with since in this worktree). With preview: true nothing is recorded or unstaged and each item says would-record."
    ),
  clearRejected: z
    .union([z.literal(true), z.array(z.string().min(1))])
    .optional()
    .describe(
      "Forget not-an-element and not-a-relationship decisions: true for all, or a list of symbols (or file#symbol; a route with {id} or :id) as notElements " +
        "lists them, and relationships as source::predicate::target."
    ),
  preview: z
    .literal(true)
    .optional()
    .describe(
      "Count what a run with these arguments would stage (only what your decide items and rules decide) and how many cards it would leave, with the range's commits and narrower " +
        "since refs, without staging or recording anything. Use it before a since run that may reach far back. It asks Tier 1 nothing, so its suggestion counts are Tier 0's. " +
        "Add view: {} to read the cards it would leave, for the since, layers and files named. " +
        "With reject or clearRejected it records, clears and unstages nothing: each reject item says would-record, with its count."
    ),
  confirm: z
    .literal(true)
    .optional()
    .describe(
      "Apply decide items that reach beyond the cards you were shown. A where item that covers cards no answer of this run listed to you (a folder, a label, a visibility, a suggestion rule: " +
        "any sweep) is held, alone: the answer gives its count and the symbols it covers (limit and offset page them), and the call's other items apply, its reject items included. Check them, then narrow the item or send it again with " +
        "confirm: true. An item that covers only cards an answer of this run listed, and one `card`, applies as sent (a re-run keeps what you were shown). " +
        "confirm does not release a `card` held because its symbol probably moved: that item's own element or separate does."
    ),
  clusters: z
    .boolean()
    .optional()
    .describe(
      "Also ask codebase-memory-mcp for its architecture clusters (get_architecture): each card in a cluster that spans several " +
        "files says so (cluster), and the largest clusters come back as clusters.proposals to name or dismiss. Evidence only; it " +
        "decides nothing and can add up to 30 s while the analyzer computes it (never past the run's budget). A preview doesn't ask. Default: off."
    ),
  tier1: z
    .boolean()
    .optional()
    .describe(
      "false skips Tier 1 for this run: Tier 0 only, nothing sent, whatever the checkout's tier1.json says. Default: Tier 1 runs when the checkout opted in."
    ),
  autoIndex: z
    .boolean()
    .optional()
    .describe(
      "Default true: when the code is not indexed, the index is stale or an index run is in flight, a run indexes first (within this call's time budget) " +
        "and says so in index.indexedFirst. false refuses instead, pointing at codebase_index (an index stale in only some source files answers, with those files held out: staleIndex). A preview, page, list or reject-only call never indexes, nor does a decision planned from a saved run; a view call on a stale index does, and re-runs, so its cards are never read at an older commit."
    ),
  acceptTier1: z
    .literal(true)
    .optional()
    .describe(
      "Take the cards in Tier 1's accept band (hint band \"accept\") as your decision: they are staged as elements, with their relationships, in a normal run with " +
        "this changeset's since and layers. Tier 1 only suggests; this is you deciding. Uses cached answers only, so it stages exactly what you were shown and sends nothing. " +
        "Pass it only after you read the cards; reject (or model_add differently) any accept card you disagree with first."
    ),
  acceptLinks: itemOrOther(
    [acceptLinkItemSchema, z.string().min(1), z.array(itemOrOther([acceptLinkItemSchema, z.string().min(1)], { name: "acceptLinks[]", forms: ACCEPT_LINK_FORMS }))],
    { name: "acceptLinks", forms: ACCEPT_LINK_FORMS }
  )
    .optional()
    .describe(
      "An item, a list of items, or a string (\"all\", or one source::predicate::target key). Accept suggested relationships (suggested.links lists them, each with its evidence: the CBM edge, the call sites and the resolution confidence) as your own decision, " +
        "in bulk: by edge, predicate, files, source, target, minConfidence or keys, or all: true. Each is staged with origin agent. " +
        "Nothing is staged without it: a link is a suggestion until you read its evidence and accept it, and one you don't accept is left out of the model (reject it to stop it coming back). " +
        "reason (as a decide item's) is kept on each staged link's origin. A suggestion whose end is not in the model (or this run's adds) is not staged and says so; nor is one that would be a second parent, or a second link out of its source, where the catalog allows one (a one-to-many link takes one parent): it stays a suggestion with a conflict naming the link that holds the slot, for you to decide. A run with acceptLinks needs the run's own arguments (changeset, since, layers); with list the answer carries that list read from the run it just made (listRead: the suggested links left, say); it can't be combined with page without view; with view (and pageSize) the answer is that view's page of the cards left, as with decide."
    ),
  acceptDeletes: itemOrOther(
    [acceptDeleteItemSchema, z.string().min(1), z.array(itemOrOther([acceptDeleteItemSchema, z.string().min(1)], { name: "acceptDeletes[]", forms: ACCEPT_DELETE_FORMS }))],
    { name: "acceptDeletes", forms: ACCEPT_DELETE_FORMS }
  )
    .optional()
    .describe(
      "An item, a list of items, or a string (\"all\", or one evidence kind). Accept suggested deletions (candidateDeletes lists them, each with its evidence) as your own decision: by evidence, files or ids, or all: true. " +
        "Each is staged as a delete with the relationships that name it, origin agent. An element that is the as-built changeset's own add, is not in the base model, " +
        "or is still referenced by an element that stays is not staged and says why. Nothing is deleted without it: check the code, then accept. " +
        "A run with acceptDeletes needs the run's own arguments; with list the answer carries that list read from the run it just made (listRead); it can't be combined with page without view; with view (and pageSize) the answer is that view's page of the cards left."
    ),
  decide: z
    .array(decideItemSchema)
    .optional()
    .describe(
      "Decide cards in bulk, by a stated rule: each item names where (files, file, label, visibility, nested, name, symbol, declaration, ownerType), " +
        "or one card, or a relationship, and says as (a layer.type, none, or suggestion) with a reason. A typed item stages every card it covers as that type, named from the card as Tier 0 names them (in a since run, only " +
        "the symbols the range changed, with the item's attributes for what the type requires and the code can't give); none records them as not elements; " +
        "suggestion takes each covered card's own suggestion (its type, or none) as your decision, which is how you accept suggestions in bulk: pick them with " +
        "where.suggestedBy (the suggesting rule, a regular expression), suggestedAs (api.operation, none) and confidence, or by files, label and the other conditions (it can't be kept). " +
        "Nothing is staged for a suggestion until an item or model_add decides it; ruleWarnings, at the top of the answer, says how many suggested elements a none item overrode, and which cards kept rules disagree on. " +
        "where.name matches the bare name (_copy_grooves), where.symbol the card's symbol (Assembly._copy_grooves). " +
        "When several cover one card: an item that names the card wins; among groups, the one whose cards are a part of the other's wins, none or typed, sent or kept in the rules file, whatever the order. " +
        "Two that disagree and only partly overlap, or cover the same cards, leave the shared cards open (over a kept rule with the same cards, your item wins). " +
        "Each result's skipped lists the cards it matched and did not decide, by reason, with what to do. On a card item, name is the staged element's name (its id is that name kebab-cased); attributes also go with as: suggestion, for each card's suggested type. " +
        "On a card item, element says which element of the plan or the model the card is, instead of as, and description is the element's. " +
        "A card item stages an 'ambiguous' card (its name matches an element another symbol took) as its own element. " +
        "With preview: true nothing is written and each item's count " +
        "and a sample come back, which is the step to review before applying. A where item that covers cards no answer of this run listed to you is held until you send it with confirm: true (it answers with the count and the symbols); " +
        "on a where item, name is the rule's name, never the name of an element it stages (name an element with a card item). keep: true also writes the item to " +
        `documentation-robotics/${PROJECT_RULES_FILE}, so later runs and other checkouts apply it (and retires the recorded rejections it covers). ` +
        "With view, the answer is that view's first page (page for another) of the cards left once the items apply. The result (decide) gives counts and the items that need attention."
    ),
  file: z
    .string()
    .min(1)
    .optional()
    .describe(`${BATCH_FILE_DESCRIPTION} For codebase_extract the object is {"reject": [...], "decide": [...]}, either or both.`),
  detail: detailField()
    .describe(
      'How much a run answers. "compact" (the default for a call that decides or accepts: decide, acceptLinks, acceptDeletes, acceptTier1; without view) gives counts and what needs ' +
        'attention: what was staged, what the call applied, and each list\'s total (the run\'s evidence lists, such as storeCandidates, contentChanges, unmodelledCalls and weakCallPairs, show their total and the list: call that reads them; planCoverage its counts), ' +
        'not the cards left, the suggested links or the other lists, and leaves the reading notes out; a decide answers with its counts and the items to check (the first ten in full, the rest grouped by reason; limit lists more). "full" is the whole report ' +
        "(the default for a run that decides nothing, and for a call with view). Read what compact leaves out with view, page or list. " +
        "Every answer's next holds the one next call and a pointer to the rest; \"full\" lists every step."
    ),
  verbose: verboseSchema,
  intent: z
    .string()
    .min(1)
    .optional()
    .describe(
      "What this extraction is for, once the user confirmed it: the description of the changeset the run creates. With it a bootstrap or a reconcile " +
        "creates the changeset (under changeset, or the default name) even when it stages nothing, so model_add has one of the right purpose to stage into. " +
        "A read of the last run (view, page or list) that names the changeset such a run left waiting and gives intent makes it too, with the run's purpose and its cards. " +
        "A verification record is made by the decision that stages into it first, never empty."
    ),
  view: strictItem("view", {
    files: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("A file, a folder or a glob from the codebase root, or a list."),
    label: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("Function, Method, Class, Interface, Type, Enum, Route, ..."),
    visibility: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("exported, local, public, private, protected, none (a card with no visibility), or nested (a function declared inside another function, as the cards report it). local also matches a nested function's own visibility, so a preview of local can count more than the cards that report local."),
    kind: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("no-rule, narrowed, ambiguous, needs-attributes, unhandled-route, decision-record."),
    nested: z.boolean().optional().describe("Declared inside another function."),
    changed: z.boolean().optional().describe("With a since run: true for symbols the range changed (the default pile), false for the ones it did not touch."),
    planned: z.boolean().optional().describe("With a plan active before a since run: true for cards whose symbol an element of the plan names (card.planned)."),
  })
    .optional()
    .describe(
      "Read the last run's cards by filter, a page at a time (page and pageSize are top-level arguments; limit or pageSize inside view is read as pageSize): nothing is extracted or staged. {} lists every card. " +
        "Its groups are those of the filtered cards, so a folder can be opened a level at a time (with groupDepth). " +
        'A candidate list several cards share is given once (undecided.candidateLists) and named on each card (candidateList); groupBy: "file" groups the page by file. ' +
        "With decide, the call is a run: the items apply first and the answer is this view's page of the cards left. " +
        "A view on an index that is fresh reads the last run's record (page on through it with page; list too, both read-only). A view on a stale or missing index indexes first and re-runs, as a plain run does (index.indexedFirst says so), " +
        "then answers with the cards of that run: pass the run's own arguments (changeset, since, layers) so it re-runs the same range."
    ),
  list: z
    .enum(RUN_LISTS)
    .optional()
    .describe(
      "Read one list of the last run in full, a page at a time (limit, offset): nothing is extracted or staged. Each list a run shortens says " +
        "which name to pass here. ruleDecided needs rule (the rule's name). notElements and notRelationships read this checkout's recorded decisions, run or no run; files narrows notElements, notElementsInRange and notFollowed (file, folder, glob or file#symbol). " +
        "A list (and page 2 on) reads the record on a stale index too: its stale block says so and names the run call that reads the code as it is now. " +
        "suggestedLinks takes linkFilter. With decide, acceptLinks or acceptDeletes the list is read from the run they make, under listRead in their answer."
    ),
  linkFilter: linkFilterSchema
    .optional()
    .describe(
      'With list: "suggestedLinks": read only the suggested links these conditions cover (edge, predicate, files, source, target, minConfidence, keys: the ones acceptLinks takes, matched by the same rule), ' +
        "so a large set is read by group. The answer's total is of the links that match, with how many were suggested in all and the same tallies by edge and predicate. Nothing is accepted or staged."
    ),
  rule: z.string().min(1).optional().describe("With list: \"ruleDecided\": the project rule whose decisions to list."),
  limit: countLimitArgument(
      "With list, or for a run's groups: how many items a page holds, 1 or more (default 50 groups, 100 for other lists; a page also ends at about 15 KB, and a list read refuses 0). " +
        "For reject and decide: how many of the items that need attention come back in full (default 50, 0 for the counts alone); the rest are never dropped, each is listed by position under its reason."
    ),
  offset: z.number().int().min(0).optional().describe("With list (or a run's groups): where the page starts (default 0). With view and no list: the card the page starts at, in place of page; a page cut for size gives it."),
  groupDepth: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe(`How many leading folders name a group of cards (default ${DEFAULT_GROUP_DEPTH}, e.g. src/ui/). Raise it, with view.files, to open a folder; groupBy: "file" goes to its files.`),
  groupBy: z
    .enum(["folder", "file"])
    .optional()
    .describe('With list: "groups": "file" gives one group per file (default "folder"). With view (or a page): the page\'s cards grouped by file, or by folder at groupDepth.'),
  sharedBy: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      `A function or component that realizes more than this many services is listed in sharedHelpers (default ${DEFAULT_SHARED_BY}): ` +
        "a shared helper, probably, for you to decide with a relationship rule. Nothing is left out because of it."
    ),
  rootPath: rootPathSchema,
};

type RawCodebaseExtractArgs = z.infer<z.ZodObject<typeof inputSchema>>;
/** The one step that checks a plan that already landed: its as-built record's changes are in the base, so a comparison with the record reads nothing (#2418). */
const LANDED_PLAN_CHECK = (plan: string): string =>
  `To check '${plan}' now that it has landed: codebase_index, then changeset_verify with changeset: "${plan}" and against: {code: true}. The plan's as-built record holds nothing left to compare, so verifying against it checks nothing`;

/** The call's arguments once acceptLinks is read as a list of items (see {@link normalizeAcceptLinks}). */
export type CodebaseExtractArgs = Omit<RawCodebaseExtractArgs, "acceptLinks" | "acceptDeletes"> & { acceptLinks?: AcceptLinkItem[]; acceptDeletes?: AcceptDeleteItem[] };

/**
 * acceptLinks as a list of items (#1907): a list, one item, or a string: "all" (every suggestion) or a
 * source::predicate::target key. Any other string is refused, naming the forms.
 */
export function normalizeAcceptLinks(value: RawCodebaseExtractArgs["acceptLinks"]): AcceptLinkItem[] | undefined {
  if (value === undefined) return undefined;
  const itemKeys = Object.keys(acceptLinkItemSchema.shape);
  const forms = `Pass "all", one source::predicate::target key, an item ({${itemKeys.join(", ")}}) or a list of them`;
  const one = (v: string | AcceptLinkItem): AcceptLinkItem[] => {
    if (typeof v !== "string") return [v];
    if (v === "all") return [{ all: true }];
    if (v.split("::").length === 3) return [{ keys: [v] }];
    // A client that sends the items as JSON text (it had no schema to send them by): read what they say, and check it like an item, so a wrong key is named.
    const parsed = parseJson(v);
    if (parsed !== undefined && typeof parsed === "object" && parsed !== null) {
      const items = Array.isArray(parsed) ? parsed : [parsed];
      return items.flatMap((entry) => {
        if (typeof entry === "string") return one(entry);
        const checked = acceptLinkItemSchema.safeParse(entry);
        if (!checked.success) throw new CLIError(`acceptLinks: ${checked.error.issues[0]?.message ?? "an item is not valid"}`, ErrorCategory.USER, [forms]);
        return [checked.data as AcceptLinkItem];
      });
    }
    throw new CLIError(`acceptLinks: '${v}' is not an item`, ErrorCategory.USER, [forms]);
  };
  return (Array.isArray(value) ? value : [value]).flatMap(one);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The evidence kinds a suggested delete rests on (candidateDeletes lists them): a string that names one is an item with it. */
const DELETE_EVIDENCE = ["file-deleted", "symbol-missing", "file-renamed", "file-missing", "reference-never-matched", "decision-superseded"];

/**
 * acceptDeletes as a list of items (#1973), as acceptLinks is: a list, one item, or a string: "all" (every suggested delete) or an
 * evidence kind. Any other string is refused, naming the forms.
 */
export function normalizeAcceptDeletes(value: RawCodebaseExtractArgs["acceptDeletes"]): AcceptDeleteItem[] | undefined {
  if (value === undefined) return undefined;
  const itemKeys = Object.keys(acceptDeleteItemSchema.shape);
  const forms = `Pass "all", one evidence kind (${DELETE_EVIDENCE.join(", ")}), an item ({${itemKeys.join(", ")}}) or a list of them`;
  const one = (v: string | AcceptDeleteItem): AcceptDeleteItem[] => {
    if (typeof v !== "string") return [v];
    if (v === "all") return [{ all: true }];
    if (DELETE_EVIDENCE.includes(v)) return [{ evidence: v }];
    // A client that sends the items as JSON text (it had no schema to send them by): read what they say, and check it like an item, so a wrong key is named (#2258).
    const parsed = parseJson(v);
    if (parsed !== undefined && typeof parsed === "object" && parsed !== null) {
      const items = Array.isArray(parsed) ? parsed : [parsed];
      return items.flatMap((entry) => {
        if (typeof entry === "string") return one(entry);
        const checked = acceptDeleteItemSchema.safeParse(entry);
        if (!checked.success) throw new CLIError(`acceptDeletes: ${checked.error.issues[0]?.message ?? "an item is not valid"}`, ErrorCategory.USER, [forms]);
        return [checked.data as AcceptDeleteItem];
      });
    }
    throw new CLIError(`acceptDeletes: '${v}' is not an item`, ErrorCategory.USER, [forms]);
  };
  return (Array.isArray(value) ? value : [value]).flatMap(one);
}

/**
 * The ways an answer names a read of its record: a call spelled out ("call codebase_extract with …"), and a `list:`, `view:` or `page:`
 * in passing ("list: \"planCoverage\" lists them"), unless it says `preview: true` itself.
 */
const PREVIEW_POINTER = new RegExp(
  "(call codebase_extract with )(?=(?:list|view|limit|offset|groupBy|groupDepth|page|the same since)\\b)" +
    `|(?<!preview: true, )(?<!call codebase_extract with )(?=\\blist: "(?:${RUN_LISTS.join("|")}|<name>)"(?! with preview: true)|\\bview: \\{(?=\\}|changed: |planned: |files: )|(?<=\\bwith )page: )`,
  "gi"
);

/** The keys of an answer whose text is quoted from the code, the model or the call, never a pointer the answer writes. */
const QUOTED_KEYS: ReadonlySet<string> = new Set(["signature", "docstring", "description", "name", "symbol", "symbols", "sample", "title", "qualifiedName", "intent", "label", "file", "files", "before", "after", "via", "viaFile", "program"]);

/**
 * A preview's response, with every call it names for the rest (a `more`, a `next` step's view or
 * list call) made a read of the preview's own record: `preview: true` added.
 */
export function asPreviewReads<T>(preview: boolean, value: T): T {
  if (!preview) return value;
  const fix = (v: unknown, key?: string): unknown => {
    // Text the code or the model holds, or that the agent sent, is evidence: it is passed on as it is.
    if (key && QUOTED_KEYS.has(key) && (typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string")))) return v;
    if (typeof v === "string") {
      return v.replace(PREVIEW_POINTER, (_, call) => `${call ?? ""}preview: true, `);
    }
    if (Array.isArray(v)) return v.map((x) => fix(x));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x, k)]));
    return v;
  };
  return fix(value) as T;
}

interface ShownCards {
  changesetName: string;
  gitHead: string;
  cardIds: string[];
  /** The file of each shown card, so a commit that leaves a card's file alone does not make the agent's view stale (#2028). */
  files?: Record<string, string>;
}

/**
 * The cards the answers of this run listed. After a commit since (the agent committed between the run and its decide), the cards in files
 * that commit did not change are still what the agent saw; those in changed files, or any card when git can't say, are not.
 * The record is keyed by the run's name and head: a changeset discarded and made again under one name at one head is the same run to it, and the cards
 * were read from the same code, so what the agent saw then is still what it saw.
 */
export async function readShown(projectRoot: string, changesetName: string, gitHead: string, codebaseRoot?: string): Promise<Set<string>> {
  const record = await readJson<ShownCards>(path.join(extractDir(projectRoot), SHOWN_FILE));
  if (!record || record.changesetName !== changesetName) return new Set();
  if (record.gitHead === gitHead) return new Set(record.cardIds);
  if (!codebaseRoot || !record.files) return new Set();
  const changed = filesChangedBetween(codebaseRoot, record.gitHead, gitHead);
  if (!changed) return new Set();
  const moved = new Set(changed.map(normFile));
  return new Set(record.cardIds.filter((id) => record.files![id] !== undefined && !moved.has(normFile(record.files![id]))));
}

/**
 * The cards an answer lists, group members included (#2230): a "N helpers/tests of X changed" group card lists its members whole,
 * each with its own cardId, so reading the group is reading them, and a decide item covering them needs no confirm.
 */
export function listedCards<T extends { cardId: string; file?: string | null; members?: ReadonlyArray<{ cardId: string; file?: string | null }> }>(
  items: readonly T[]
): Array<{ cardId: string; file?: string | null }> {
  return items.flatMap((c) => [c, ...(c.members ?? [])]);
}

/** The cards shown stay in the agent's view when their record is renamed (#2774). */
async function renameShown(projectRoot: string, was: string, name: string): Promise<void> {
  const file = path.join(extractDir(projectRoot), SHOWN_FILE);
  await new FileLock(file).withLock(async () => {
    const shown = await readJson<ShownCards>(file);
    if (shown?.changesetName === was) await atomicWrite(file, JSON.stringify({ ...shown, changesetName: name }));
  });
}

/**
 * Records the cards an answer listed, added to the ones the same run's earlier answers listed (a card in a file a later commit changed is
 * dropped, as readShown says). It never replaces them (#2617): an answer that lists none (a grouped run, a re-run, a narrower pass) leaves
 * what the caller was shown in view, so a bulk decide is held only for cards no answer listed. A different run name starts a record of its own.
 * Under a lock, so two calls of one project (the server answers several at once) don't lose each other's cards (#2028).
 */
export async function writeShown(
  projectRoot: string,
  changesetName: string,
  gitHead: string,
  cards: ReadonlyArray<{ cardId: string; file?: string | null }>,
  codebaseRoot?: string
): Promise<void> {
  const file = path.join(extractDir(projectRoot), SHOWN_FILE);
  await mkdir(extractDir(projectRoot), { recursive: true });
  await new FileLock(file).withLock(async () => {
    const before = await readShown(projectRoot, changesetName, gitHead, codebaseRoot);
    const previous = await readJson<ShownCards>(file);
    const files: Record<string, string> = {};
    for (const id of before) if (previous?.files?.[id] !== undefined) files[id] = previous.files[id];
    for (const c of cards) if (c.file) files[c.cardId] = c.file;
    const record: ShownCards = { changesetName, gitHead, cardIds: [...new Set([...before, ...cards.map((c) => c.cardId)])], files };
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(record), "utf-8");
    await rename(tmp, file);
  });
}

/** How many content-change folders a compact answer lists: enough to see what changed, with the rest one `list` call away (#2433). */
const COMPACT_CONTENT_CHANGES = 20;

/**
 * Whether a changeset is one codebase_extract stages into: it has the extraction's record (its
 * cards file, which a run or a reject writes, adopted waiting cards included), or, given its name,
 * it is the changeset the waiting cards of a run that staged nothing name.
 */
export async function isExtractionChangeset(projectRoot: string, changesetId: string, changesetName?: string): Promise<boolean> {
  const stored = await readJson<StoredCards>(cardsPath(projectRoot, changesetId));
  if (stored && !stored.pending && stored.changesetId === changesetId) return true;
  if (!changesetName) return false;
  const pending = await readJson<StoredCards>(path.join(extractDir(projectRoot), PENDING_FILE));
  return !!pending?.pending && pending.changesetName === changesetName;
}

/** A catalog check by triple id (`layer.type.predicate.layer.type`). */
function hasTriple(id: string): boolean {
  const parts = id.split(".");
  if (parts.length !== 5) return false;
  return getValidRelationships(`${parts[0]}.${parts[1]}`, parts[2], `${parts[3]}.${parts[4]}`).length > 0;
}

function page<T>(items: T[], pageNumber: number, pageSize: number, /** Where the page starts, in place of its number. */ offset?: number) {
  const pages = Math.ceil(items.length / pageSize);
  const start = offset ?? (pageNumber - 1) * pageSize;
  return {
    total: items.length,
    page: offset === undefined ? pageNumber : Math.floor(offset / pageSize) + 1,
    ...(offset === undefined ? {} : { offset }),
    pageSize,
    pages,
    items: items.slice(start, start + pageSize),
  };
}

/**
 * How many items of a list from `offset` fit one answer: at most `limit`, and as many as weigh at most `budget` bytes together
 * (the response budget by default), never fewer than one. A list of heavy items (suggested links, each with its call sites) is paged to fit.
 */
export function itemsWithinBudget(items: readonly unknown[], offset: number, limit: number, budget: number = RESPONSE_BUDGET_BYTES): number {
  const start = Math.min(offset, items.length);
  let bytes = 0;
  let held = 0;
  for (const item of items.slice(start, start + limit)) {
    bytes += Buffer.byteLength(compactJson(item), "utf-8") + 1;
    if (held > 0 && bytes > budget) break;
    held++;
  }
  return held;
}

/**
 * A list read's page size (#2595): `limit` takes a whole number of 1 or more, as every list tool's does. `limit: 0` (count the items, list
 * none) belongs to the report of a decide, reject or accept batch; on a list read it holds nothing and the next page starts where this one
 * did, so it is refused, with the range and the call that works, before anything else is read or changed.
 */
export function listPageLimit(limit: number | undefined, defaultLimit: number, list: string): number {
  if (limit === 0) {
    throw new CLIError(`limit takes a whole number of 1 or more on a list read (list: "${list}"); a page of 0 items never moves on`, ErrorCategory.USER, [
      `Leave limit out for the default (${defaultLimit}; a page ends at about ${RESPONSE_BUDGET_BYTES / 1024} KB if the items are heavy), or pass limit: <count> from 1`,
      `Call codebase_extract with list: "${list}" to read the first page`,
      "limit: 0 (the counts of a report, no items listed) is for the report of a decide, reject, acceptLinks or acceptDeletes call",
    ]);
  }
  return limit ?? defaultLimit;
}

/**
 * A list read's answer held to the response budget as a whole (#2589): `answer(held)` builds it with `held` items of the page, and
 * the page holds at most `limit` items and as many as keep the answer, its header and paging included, within the 15 KB budget,
 * never fewer than one, so reading on always moves on.
 */
export function listWithinBudget(
  items: readonly unknown[],
  offset: number,
  limit: number,
  answer: (held: number) => Record<string, unknown>,
  budget: number = RESPONSE_BUDGET_BYTES
): Record<string, unknown> {
  const bytes = (value: unknown) => Buffer.byteLength(compactJson(value), "utf-8");
  let held = itemsWithinBudget(items, offset, limit, Math.max(budget - bytes(answer(0)), 1));
  let result = answer(held);
  while (held > 1 && bytes(result) > budget) result = answer(--held);
  return result;
}

/** What each id-only reason means, for a suggested delete an item's conditions held for but only its id takes (#2588). */
const ID_ONLY_WHY: Record<NonNullable<ReturnType<typeof idOnlyReason>>, string> = {
  renamedTo: "a test with a near title is in the same file: probably renamed",
  movedTo: "its symbol is in another file: probably moved",
  plannedUpdate: "the plan updates this element: probably renamed or moved",
  otherLocations: "another of its locations is not found gone",
};

/**
 * The acceptDeletes part of a run's answer (#2588): what each item matched and what was staged, and, so a call never stages nothing
 * without saying why, an item that matched nothing (with what the run listed) and the suggested deletes an item's conditions held for
 * but only an id takes (likely renames and moves: an evidence, files or all item leaves them out, as a decide sweep leaves a
 * label-default suggestion out), each named with the exact call that takes them when they are really gone.
 */
export function acceptDeletesReport(
  items: readonly AcceptDeleteItem[],
  acceptance: ReturnType<typeof acceptedDeletes>,
  run: {
    staged: number;
    listed: number;
    rerun: string;
    shown: number;
    staleHeld?: readonly { id: string; file: string }[];
    suggested?: readonly { id: string }[];
    /** Why the run suggests no delete of an element an item names by id (#2317). */
    whyNot?: (id: string) => string;
  }
): Record<string, unknown> {
  const notSuggested = (item: AcceptDeleteItem) => {
    const suggested = new Set((run.suggested ?? []).map((d) => d.id));
    const ids = run.whyNot ? (item.ids ?? []).filter((id) => !suggested.has(id)) : [];
    if (!ids.length) return {};
    return {
      notSuggested: ids.slice(0, run.shown).map((id) => ({ id, why: run.whyNot!(id) })),
      ...(ids.length > run.shown ? { notSuggestedNotListed: ids.length - run.shown } : {}),
    };
  };
  const held = acceptance.heldBack;
  // Said only when one is held for it: an element with some of its code still there (#2317).
  const stillThere = held.some((d) => idOnlyReason(d) === "otherLocations");
  // The call names the ones listed here, so it is complete as written; list: "candidateDeletes" reads the rest.
  const heldIds = held.slice(0, run.shown).map((d) => d.id);
  const takeCall = `call codebase_extract with ${run.rerun ? `${run.rerun}, ` : ""}acceptDeletes: [{ids: ${JSON.stringify(heldIds)}}]`;
  const unmatchedMessage = (i: number): string => {
    // A suggested delete held out because its file changed since the index was taken (#2603): said so, never "nothing to accept".
    const item = items[i];
    const itemFiles = new Set(item.files === undefined ? [] : Array.isArray(item.files) ? item.files : [item.files]);
    const heldForStale = (run.staleHeld ?? []).filter((d) => ((item.all && !item.evidence) || item.ids || item.files) && (!item.ids || item.ids.includes(d.id)) && (!item.files || itemFiles.has(d.file)));
    if (heldForStale.length) {
      return (
        `${heldForStale.length} delete(s) this item names are held, not checked: their files changed since the index was taken, so the index can't say whether the code is gone ` +
        `(${heldForStale.slice(0, 3).map((d) => d.id).join(", ")}${heldForStale.length > 3 ? `, ... (list: "heldDeletes" lists every held delete)` : ""}). Run staleIndex.refresh, then call again with the same acceptDeletes.`
      );
    }
    if (run.listed === 0) return "This run suggests no deletes (candidateDeletes is empty), so there was nothing to accept.";
    const heldHere = held.filter((d) => {
      const one = acceptedDeletes([items[i]], [d]);
      return one.heldBack.length > 0;
    }).length;
    return heldHere
      ? `Matched no delete it can take: the ${heldHere} its conditions hold for are likely renames or moves${stillThere ? ", or have another location" : ""}, which only an id takes (heldBack lists them).`
      : `Matched none of the ${run.listed} suggested delete(s): list: "candidateDeletes" lists them with their evidence and files.`;
  };
  return {
    staged: run.staged,
    items: items.map((item, i) => ({
      index: i,
      matched: acceptance.matched[i] ?? 0,
      ...(acceptance.unmatched.includes(i) ? { message: unmatchedMessage(i) } : {}),
      ...notSuggested(item),
    })),
    ...(acceptance.empty.length ? { problems: acceptance.empty.map((i) => ({ index: i, message: "names no condition: give evidence, files or ids, or all: true" })) } : {}),
    ...(acceptance.unmatched.length ? { matchedNothing: acceptance.unmatched } : {}),
    ...(held.length
      ? {
          heldBack: {
            count: held.length,
            message:
              `${held.length} suggested delete(s) these items' conditions hold for were left out: each is probably a rename or a move${stillThere ? ", or has another location" : ""} (why), so all, evidence and files never take it, only its id. ` +
              "Read the code: when the element's code was renamed or moved, update the element (model_update) instead of deleting it; when it is really gone, " +
              `${takeCall} stages ${heldIds.length === 1 ? "it" : held.length > heldIds.length ? `the ${heldIds.length} listed here` : "them"} as your decision` +
              `${held.length > heldIds.length ? ` (list: "candidateDeletes" lists the other ${held.length - heldIds.length})` : ""}.`,
            items: held.slice(0, run.shown).map((d) => {
              const why = idOnlyReason(d)!;
              const to = why === "renamedTo" ? d.renamedTo?.[0]?.symbol : why === "movedTo" ? d.movedTo?.[0]?.file ?? undefined : why === "otherLocations" ? d.otherLocations?.[0]?.file : undefined;
              return { id: d.id, why: ID_ONLY_WHY[why], ...(to ? { [why]: to } : {}) };
            }),
            ...(held.length > run.shown ? { notListed: held.length - run.shown } : {}),
          },
        }
      : {}),
    ...(acceptance.accepted.length > run.staged
      ? { notStaged: "Some accepted deletes were not staged: candidateDeletes lists them with why (still referenced, or not in the base model)." }
      : {}),
  };
}

/** How to read a named list of the last run from an offset: the `more` of a shortened list. */
function listCall(name: RunListName, nextOffset: number): string {
  return `Call codebase_extract with list: "${name}" and offset: ${nextOffset} for the rest (nothing is extracted or staged).`;
}

/** The call that lists a list none of whose items an answer shows: the answer's count is of these, and they are one call away (#2433). */
function listAllCall(name: RunListName, total: number): string {
  return `None of the ${total} are listed here: list: "${name}" lists them (nothing is extracted or staged).`;
}

/** How many of the items an index stale in some files held out an answer's `staleIndex` names before the call that lists the rest (#2609). */
const HELD_SHOWN = 10;

/** What a run says about the test sketches it did not judge because their file still quotes the title (#2600). */
const SKETCHES_TO_CHECK_NOTE =
  "Test case sketches the run did not judge: their file still quotes the title as a string, but no test the reader found has it (a callback shape it doesn't know, perhaps). " +
  "Not candidate deletes and not drift: read the file, and if the test is gone model_delete the sketch, otherwise leave it.";

/** What a run says about the non-source files a range changed (#1196). */
const CONTENT_CHANGES_NOTE =
  "Files this range changed that extraction reads no card from (fixtures, sample projects, data files), grouped by folder. They are not drift and nothing was staged for them: " +
  "check them against the model. A folder that is a store candidate says which code names it (referencedBy) and how many of those are tests; a plan for a content-only change can " +
  "model_update the folder's collection (or model_add it from storeCandidates) and let changeset_impact show what depends on it.";

/** The files a list of content-change folders holds: what `contentChanges.files` counts beside its `total` of folders (#2618). */
function contentChangeFiles(groups: ReadonlyArray<{ changed: number; deleted: number }>): number {
  return groups.reduce((n, g) => n + g.changed + g.deleted, 0);
}

/** What says which thing contentChanges counts: its total is folders, its files the files in them (#2618). */
function contentChangesUnit(files: number): { unit: "folders"; files: number } {
  return { unit: "folders", files };
}

/** What a run says about route registrations static analysis has no card for (#1722, #1492). */
const ROUTE_CANDIDATES_NOTE =
  "Lines the range changed (outsideChangedLines counts the registrations in the changed files that it did not) that call <object>.<http verb>(\"/path\", ...), pass a method pattern (\"POST /v1/users\", as Go 1.22's ServeMux takes) as a call's first argument, or call <object>.Handle or HandleFunc(\"/path\", ...), " +
  "and have no served Route card (one a handler serves) for that verb and path: static analysis does not see every framework's routes, so these are listed for you to check, byFile counting them per file, " +
  "never counted as missing or as drift, and nothing is staged for them. For each, read the code behind it (how the receiver is created and mounted: a prefix may change the path; the handler it registers), " +
  "then model_add the api.operation (sourceFile, sourceSymbol, sourceProvenance: \"extracted\") and link it to what serves it, or leave it out if it is not an API operation.";

/** Files that route by hand where some routes could not be read (cards/hand-routes.ts). */
const HAND_ROUTED_PARTLY_NOTE =
  "These files route by hand (a server comparing method and path, a route table), and some of their routes could not be read (a path built at run time, a regex that is more than literal segments): " +
  "the Route cards read from them may not be all of them. Read each file for the routes it serves; what you find there is never counted as missing or as drift.";

/** What a run says about API clients: evidence and a suggestion, the agent decides (#1945, #1944). */
const API_CLIENT_CANDIDATES_NOTE =
  "Where the code calls an API it does not own: a generated client (and the OpenAPI document it came from), an API description with no client, a URL the code calls, or a base URL read from the environment. " +
  "Each says what it is based on. They are evidence for you to check, never drift, and nothing is staged for them. For each, read the code (where the application calls the client, which operations, through what), " +
  "then model the client's side (an application component or interface for the client, and the services that use it), the api.operation entries it calls (sourceProvenance: \"extracted\" only for what you confirmed in the code), " +
  "and a suggested external application component (type: \"external\") that realizes the services behind them, linked so the client reaches the API it calls. " +
  "Where `ask` is set the code can't name the system behind the target (a variable, a missing description): answer it from the code, the configuration or the user, never guess a name.";

/** What a run says about store candidates: evidence and a suggestion, the agent decides (#1196, #1492). */
const STORE_CANDIDATES_NOTE =
  "Two kinds. content-folder: folders of checked-in files that source code names by path, with the code that names them (reads, writes or only names) and what the folder holds. " +
  "written-directory: directories the code writes (and, for an OS directory such as Electron's userData, where it starts), with the writers and readers, the lines that digest values near a writer (keyDerivation: " +
  "how an entry is named, which decides whether a cache can move to another machine) and eviction lines. Each carries a suggestion (a FILE_STORE database in the data-store layer, a collection per kind of file or folder; " +
  "for a written directory an access pattern on the writer, whose keyCondition you state from keyDerivation, and a retention policy when eviction code exists) and nothing was staged: you decide whether it is state the code keeps as files, from the code. " +
  "Read the referencing or writing files, then model_add the elements you agree with and link the code and tests that access them; skip what is only named or is scratch space. What the reader could not see is in each candidate's check. " +
  "With since, items and total are only what the range touched (a file of the folder, or a line that names, writes or reads it: changedInRange) and outsideRange counts the rest; unplacedWrites likewise.";

/**
 * A list of the response at its default length: its true total, the items shown, and, when it is
 * shortened, the call that returns the rest (`list: <name>`, which reads the run's record).
 */
function capped<T>(items: T[], limit = MAX_LISTED, name?: RunListName) {
  // A list shown with no items (the compact answer, a response held to its budget) says the call that lists them all, not "the rest" from offset 0 (#2433).
  return pageOf(items, limit, 0, name ? (next) => (next === 0 ? listAllCall(name, items.length) : listCall(name, next)) : undefined);
}

/**
 * A since run's list of what the range touched, and the count of the rest with the call that reads it (#2726). The list's record holds
 * the range's items first, so the rest start after them. A section listing none names the one `list:` call once, for both.
 */
function rangeSection<T>(inRange: T[], all: number, limit: number | undefined, name: RunListName, apart: { limited: boolean; merged: boolean }) {
  const section = capped(inRange, limit, name);
  const count = all - inRange.length;
  if (!count) return section;
  const call = `list: "${name}"`;
  const rest = apart.limited ? "not in this run's files or not touched by the range" : "the range did not touch";
  if (!section.items.length) {
    // total and outsideRange carry the two counts, so a whole run's sentence repeats neither: a large range's answer is at its budget.
    const lists = !inRange.length ? `the ${count} ${rest}` : apart.limited ? `the run's ${inRange.length}, then the ${count} ${rest}` : "them, the range's first";
    return { ...section, more: `None shown: ${call} lists ${lists}.`, outsideRange: { count } };
  }
  return { ...section, outsideRange: { count, more: `${count} ${rest}: ${call}${apart.merged ? " lists them too" : ` and offset: ${inRange.length} reads them`}.` } };
}

/** The kinds (extensions) of the changed files the run read nothing from, most files first: ` (by kind: 3 yml, 1 j2)` (#2808). */
function kindsNotRead(files: readonly RangeFile[], changed: ReadonlySet<string>): string {
  const kinds = new Map<string, number>();
  for (const f of files) {
    if (f.status === "carded" || f.status === "read" || !changed.has(f.file)) continue;
    const kind = fileKind(f.file);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  const most = [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const named = most.slice(0, 6).map(([kind, n]) => `${n} ${kind}`);
  if (most.length > 6) named.push(`${most.length - 6} other kind(s)`);
  return named.length ? ` (by kind: ${named.join(", ")})` : "";
}

/** The clusters report, its proposals shortened with the other lists and its communities left out when they are. */
function clustersSection(report: ClusterReport, listLimit?: number): ClusterReport {
  if (listLimit === undefined || !report.proposals) return report;
  const { communities, ...rest } = report;
  return {
    ...rest,
    proposals: { ...report.proposals, items: report.proposals.items.slice(0, listLimit) },
    ...(communities && listLimit >= 20 ? { communities } : {}),
  };
}

/** How much of each card a page shows: all of it, shortened, or only what deciding needs. */
type CardDetail = "full" | "shortened" | "compact";

/** Kinds whose reason is the same sentence on every card of the kind. */
const GENERIC_REASON: ReadonlySet<UndecidedKind> = new Set(["no-rule", "narrowed"]);

function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return text;
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** A card's documentation evidence at a detail level: excerpts shortened, or only the record's title. */
function docEvidenceAt(card: UndecidedCard, detail: Exclude<CardDetail, "full">): Pick<UndecidedCard, "docs" | "decision"> {
  const { docs, decision } = card;
  if (detail === "compact") return decision ? { decision: { id: decision.id, title: decision.title, status: decision.status } } : {};
  return {
    ...(docs ? { docs: docs.map((d) => (d.excerpt ? { ...d, excerpt: clip(d.excerpt, 100) } : d)) } : {}),
    ...(decision
      ? {
          decision: {
            id: decision.id,
            title: decision.title,
            status: decision.status,
            ...(decision.decision ? { decision: clip(decision.decision, 160) } : {}),
            ...(decision.supersedes ? { supersedes: decision.supersedes } : {}),
            ...(decision.mentions ? { mentions: decision.mentions } : {}),
          },
        }
      : {}),
  };
}

function cardAt<T extends UndecidedCard>(card: T, detail: CardDetail): Partial<T> {
  if (detail === "full") return card;
  const { reason, docstring, signature, decorators, candidates, qualifiedName, docs: _docs, decision: _decision, members, ...rest } = card;
  const open = candidates.length ? { candidates } : {};
  // A group's members are shortened the same way: their evidence stays, at the page's detail.
  const held = members ? { members: members.map((m) => cardAt(m, detail) as UndecidedCard) } : {};
  const evidence = docEvidenceAt(card, detail);
  if (detail === "shortened") {
    return {
      ...rest,
      ...held,
      ...evidence,
      qualifiedName,
      ...open,
      ...(signature ? { signature: clip(signature, 80) } : {}),
      ...(docstring ? { docstring: clip(docstring, 120) } : {}),
      ...(decorators ? { decorators } : {}),
      ...(GENERIC_REASON.has(card.kind) ? {} : { reason }),
    } as Partial<T>;
  }
  return {
    ...rest,
    ...held,
    ...open,
    ...evidence,
    ...(card.kind === "ambiguous" || card.kind === "needs-attributes" ? { reason: clip(reason, 200) } : {}),
    ...(card.tier1 ? { tier1: compactHint(card.tier1) } : {}),
  } as Partial<T>;
}

const PAGE_NOTES: Record<Exclude<CardDetail, "full">, string> = {
  shortened:
    "Docstrings, signatures, doc excerpts and decisions are shortened, and empty candidates and reasons that only name the card's kind left out, to keep this response small.",
  compact:
    "Docstrings, signatures, decorators, qualified names, doc sections, empty candidates and most reasons are left out (a decision record keeps its id, title and status), to keep this response small.",
};

/** How a response was fitted under the budget. */
interface PageFit {
  /** The answer is the compact one (detail: "compact"): every list shows its total only. */
  compact?: true;
  /** The cards' detail, when less than full, with a note saying what was left out. */
  detail?: Exclude<CardDetail, "full">;
  note?: string;
  /** The page was cut to its first `shown` cards; `readOn` says how to read the ones after. */
  shown?: number;
  readOn?: string;
  /** The lists other than the cards (candidate deletes, updates, retyped, recorded decisions) show at most this many items. */
  listLimit?: number;
  /** The range's lead lists show their counts alone: they take no room from a card or another list (#2835). */
  noLeads?: true;
  /** Nothing fitted: even this, the smallest response, is over the budget. */
  overBudget?: true;
}

type CardPage = ReturnType<typeof page<UndecidedCard>>;

/** How many items the other lists show, largest first, when they alone would fill the budget. */
const LIST_LIMITS = [MAX_LISTED, 20, 5, 1, 0];

/** The call that reads on after a page's first `shown` cards: it starts at the first card not shown, so no card is repeated or skipped (#2431). */
export function cutInstruction(p: Pick<CardPage, "page" | "pageSize" | "offset">, shown: number, prefix = "view: {}, "): string {
  const next = (p.offset ?? (p.page - 1) * p.pageSize) + shown;
  return `call codebase_extract with ${prefix}offset: ${next} and pageSize: ${p.pageSize}`;
}

/** The card fields of an answer's undecided section: a card's own notes stay when the answer's reading notes are left out. */
const CARD_FIELDS = new Set(["items", "byFolder", "byFile", "candidateLists"]);

/** What an answer that left its reading notes out says (#2589). */
const NOTES_LEFT_OUT =
  `The reading notes (what each list is and how to read it) are left out to keep this answer within ${RESPONSE_BUDGET_BYTES / 1024} KB: ` +
  'repeat the call with detail: "full" for them. Counts, messages, warnings and the call that reads each list are all here.';

/**
 * The answer without its reading notes (#2589), for one that does not fit the budget with them: every `note` and `*Note` string
 * dropNotes drops, except a card's own (the cards of the undecided section keep theirs), and notesLeftOut says how to get them.
 */
export function withoutReadingNotes(answer: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(answer)) {
    if (key === "undecided" && value && typeof value === "object" && !Array.isArray(value)) {
      const section = Object.entries(value as Record<string, unknown>);
      out[key] = {
        ...dropNotes(Object.fromEntries(section.filter(([k]) => !CARD_FIELDS.has(k))), key),
        ...Object.fromEntries(section.filter(([k]) => CARD_FIELDS.has(k))),
      };
      continue;
    }
    const kept = dropNotes({ [key]: value });
    if (key in kept) out[key] = kept[key];
  }
  return { notesLeftOut: NOTES_LEFT_OUT, ...out };
}

/**
 * The response with a page of cards, at the most detail that keeps it under the budget: the one 15 KB budget (#2589), or 40 KB
 * for an answer asked for with detail: "full". The reading notes go first (`withoutReadingNotes`; not for detail: "full"): an
 * answer whose other lists, or whose cards even compact, don't fit with them is tried without them. Then the other lists are
 * shortened (`listLimit`), the cards shortened, then compact. Before a page is cut short (`shown`, with `readOn`), the other
 * lists give way further, to their counts and the calls that read them: the cards are what the run is for (#2879).
 * When even one compact card and empty lists don't fit, the smallest response is returned with `overBudget`.
 * `render` builds the whole response from the page's cards and how it fitted them.
 */
function fitCards(
  cards: UndecidedCard[],
  p: CardPage,
  render: (items: Array<Partial<UndecidedCard>>, fit: PageFit) => Record<string, unknown>,
  /** What the paging call needs to read the same cards (`view: {...}, `). */
  prefix = "view: {}, ",
  /** compact: a compact view (detail: "compact", #2542), its cards start at compact detail. full: detail: "full" was asked for, so the budget is FULL_BUDGET_BYTES and the notes stay. */
  options: { compact?: boolean; full?: boolean } = {}
): Record<string, unknown> {
  const budget = options.full ? FULL_BUDGET_BYTES : RESPONSE_BUDGET_BYTES;
  const fits = (result: Record<string, unknown>) => Buffer.byteLength(compactJson(result), "utf-8") <= budget;
  // A response that fits, or that fits once its heaviest sections are folded to their counts and the call that lists them (#2612): that comes before a list is shortened or a card cut.
  // `light`: only the folds that keep every item, shorter, so a list the agent checks isn't emptied while the bulk lists are still at their limit.
  const fitted = (result: Record<string, unknown>, light = false): Record<string, unknown> | undefined => {
    if (fits(result)) return result;
    const folded = foldForSize(result, budget, { light, full: options.full });
    return fits(folded) ? folded : undefined;
  };
  const compact = cards.map((c) => cardAt(c, "compact"));
  // The lead lists keep their items only in an answer that fits with them unfolded and its cards whole (#2835).
  const withLeads = (draw: typeof render, items: Array<Partial<UndecidedCard>>, lists: PageFit): Record<string, unknown> | undefined => {
    const whole = draw(items, lists);
    return fits(whole) ? whole : fitted(draw(items, { ...lists, noLeads: true }));
  };
  let last: { draw: typeof render; lists: PageFit } = { draw: render, lists: {} };
  const smallest = (): Record<string, unknown> => {
    const smallestFit: PageFit = {
      ...last.lists,
      // The smallest answer shows no list items at all: a list's items are a sample, the card is what is asked for.
      listLimit: 0,
      noLeads: true,
      ...(cards.length ? { detail: "compact", note: PAGE_NOTES.compact } : {}),
      ...(cards.length > 1 ? { shown: 1, readOn: cutInstruction(p, 1, prefix) } : {}),
    };
    const folded = foldForSize(last.draw(compact.slice(0, 1), smallestFit), budget, { full: options.full });
    return fits(folded) ? folded : foldForSize(last.draw(compact.slice(0, 1), { ...smallestFit, overBudget: true }), budget, { full: options.full });
  };
  const plain: typeof render = (items, fit) => withoutReadingNotes(render(items, fit));
  const levels = options.full ? [render] : [render, plain];
  for (const [level, draw] of levels.entries()) {
    const lastLevel = level === levels.length - 1;
    let lists: PageFit | undefined;
    for (const limit of LIST_LIMITS) {
      const candidate: PageFit = limit < MAX_LISTED ? { listLimit: limit } : {};
      if (fitted(draw([], { ...candidate, noLeads: true }), true)) {
        lists = candidate;
        break;
      }
    }
    // No list length fits with the light folds alone: fold what else there is, before every list is emptied and the cards are cut to one (#2809).
    if (!lists && lastLevel) {
      const limit = LIST_LIMITS.find((l) => fitted(draw([], { ...(l < MAX_LISTED ? { listLimit: l } : {}), noLeads: true })));
      if (limit !== undefined) lists = limit < MAX_LISTED ? { listLimit: limit } : {};
    }
    // The reading notes go before any list is shortened.
    if (!lists || (lists.listLimit !== undefined && !lastLevel)) {
      last = { draw, lists: lists ?? { listLimit: 0 } };
      continue;
    }
    last = { draw, lists };
    let result: Record<string, unknown> | undefined;
    if (!options.compact) {
      result = withLeads(draw, cards, lists);
      if (result) return result;
    }
    for (const detail of options.compact ? (["compact"] as const) : (["shortened", "compact"] as const)) {
      result = fitted(
        draw(
          cards.map((c) => cardAt(c, detail)),
          { ...lists, noLeads: true, detail, note: PAGE_NOTES[detail] }
        )
      );
      if (result) return result;
    }
    // Cards are cut only once the notes are out too.
    if (!lastLevel) continue;
    // The whole page doesn't fit beside lists of this length: they give way before a card is cut (#2879). Only where that
    // saves more than saying they were shortened: a view's read has no other list.
    const weight = (fit: PageFit) => Buffer.byteLength(compactJson(draw([], { ...fit, noLeads: true })), "utf-8");
    const shorter = LIST_LIMITS.filter((l) => l < (lists.listLimit ?? MAX_LISTED) && weight({ listLimit: l }) < weight(lists));
    for (const limit of shorter) {
      for (const detail of options.compact ? (["compact"] as const) : (["full", "shortened", "compact"] as const)) {
        const fit: PageFit = { listLimit: limit, noLeads: true, ...(detail === "full" ? {} : { detail, note: PAGE_NOTES[detail] }) };
        result = fitted(draw(cards.map((c) => cardAt(c, detail)), fit));
        if (result) return result;
      }
    }
    for (let shown = compact.length - 1; shown >= 1; shown--) {
      result = fitted(draw(compact.slice(0, shown), { ...(shorter.includes(0) ? { listLimit: 0 } : lists), noLeads: true, detail: "compact", note: PAGE_NOTES.compact, shown, readOn: cutInstruction(p, shown, prefix) }));
      if (result) return result;
    }
  }
  return smallest();
}

/** Steps that say where things stand, not what to call next: the changeset is active; the range's changed cards come first. */
const STATUS_STEP = /^(The as-built changeset '|\d+ card\(s\) have changedInRange)/;

/**
 * next[] as an answer holds it (#1671): the one next call, and a pointer to the rest. The steps are in order of
 * what to do first; the ones that only say where things stand are left out with the rest. `detail: "full"` lists them all.
 * `lead` goes before them and stays in either: the call that reads what the answer only counted (#2757).
 */
function shortNext(steps: string[], all: boolean, lead: string[] = []): string[] {
  if (lead.length) return [...lead, ...shortNext(steps, all)];
  if (all || steps.length <= 1) return steps;
  const calls = steps.filter((s) => !STATUS_STEP.test(s));
  const first = calls[0] ?? steps[0];
  const left = steps.length - 1;
  return [first, `${left} more step(s) on what to check and how the changeset stands: the same call with detail: "full" lists them.`];
}

/** What a compact answer says it left out (#1650, #2235). */
const COMPACT_NOTE =
  'detail: "compact": counts and what needs attention. The cards left and every evidence list show their totals, and the reading notes are left out. ' +
  'Read the cards with view: {} (and page), a list with list: "<name>", or repeat the call with detail: "full" for the whole report.';

/** The notes a compact answer keeps: what the answer says about itself, and what the changeset's purpose means (a decision's context, not a list's guide). */
const KEPT_NOTES = new Set(["detailNote", "purposeNote", "keptRulesNote", "sharedFieldsNote"]);

/**
 * Objects whose `note` says what a call did not do or what the agent must decide, not how to read a list: a reject's kept, inModel and
 * relationshipsInModel (rejecting did not remove them), declaredSpec (a landing would refuse them) and acceptedGaps (the code contradicts a
 * decision). A compact answer keeps them.
 */
const KEPT_NOTE_PARENTS = new Set(["kept", "inModel", "relationshipsInModel", "declaredSpec", "acceptedGaps"]);

/**
 * The answer without its reading notes (#2235): every `note` and `*Note` string, the long guides on what each list is, which a call
 * that decides or accepts repeats on every answer. detail: "full" has them. Counts, messages, warnings and the call that
 * lists each shortened list are not notes and stay.
 */
function dropNotes<T>(value: T, parent = ""): T {
  if (Array.isArray(value)) return value.map((v) => dropNotes(v, parent)) as T;
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && (key === "note" || key.endsWith("Note")) && !KEPT_NOTES.has(key) && !(key === "note" && KEPT_NOTE_PARENTS.has(parent))) continue;
    out[key] = dropNotes(v, key);
  }
  return out as T;
}

/** How many items of a long attention list (decide results, ruleWarnings, kept rules, conflicts) a compact answer lists: the rest are counted, one call away. */
const COMPACT_ATTENTION = 10;

/** The first lines of a long list of warnings, with how many more there are (a compact answer; detail: "full" lists them). */
function firstLines(lines: string[], what: string): string[] {
  return lines.length <= COMPACT_ATTENTION ? lines : [...lines.slice(0, COMPACT_ATTENTION), `${lines.length - COMPACT_ATTENTION} more ${what}: detail: "full" lists them.`];
}

/** The call that lists every file of the range, with what became of each (#2632). */
const RANGE_FILES_CALL = 'call codebase_extract with list: "rangeFiles" for every file of the range and what became of it (nothing is extracted or staged)';

/** What the statuses of a range's files mean, for a read of the list. */
const RANGE_FILES_NOTE =
  "Every file the range changed or deleted, once, by what became of it. carded: a card of it is open; read: its symbols were read and none is an open card. Nothing was compared for the others, so read their diffs: " +
  "noCardKinds (the graph has nodes in it, none of a kind a card is made from), noGraphNodes (the graph has none), staleIndex (it changed after the index was taken: run codebase_index, then the run again), " +
  "outsidePass (code a narrower pass left out), vendored, notCode, deleted. Never counted as missing or as drift.";

/** A since run's account of its range as its answer's `scope` gives it (#2520, #2632): compact, the first few files of each list. */
export function compactRangeRead(coverage: RangeCoverage, listCall?: string): Pick<RangeCoverage, "read" | "notRead"> {
  return shortRangeRead(coverage, COMPACT_ATTENTION, listCall);
}

/** How a shortened file list's rest is read: a run waiting for Tier 1 saves no record, so only the repeated call has one. */
const FILES_CALL = 'call codebase_extract with list: "rangeFiles"';
const WARMING_FILES_CALL = `repeat the call once Tier 1's cache is filled, then ${FILES_CALL}`;

/** The files read and not read, at most `limit` of each list: every total whole, a shortened list with the call for the rest. */
function shortRangeRead({ read, notRead }: Pick<RangeCoverage, "read" | "notRead">, limit: number, listCall?: string): Pick<RangeCoverage, "read" | "notRead"> {
  return {
    ...(read ? { read: someFiles(read, limit, listCall) } : {}),
    ...(notRead ? { notRead: Object.fromEntries(Object.entries(notRead).map(([reason, list]) => [reason, someFiles<unknown>(list, limit, listCall)])) as RangeCoverage["notRead"] } : {}),
  };
}

/** A file list's first `limit` files, its total whole and the call for the rest: what an answer keeps of it. */
function someFiles<T>(list: RangeFileList<T>, limit = COMPACT_ATTENTION, listCall = FILES_CALL): RangeFileList<T> & { filesNotListed?: number; more?: string } {
  const files = list.files.slice(0, limit);
  const left = list.total - files.length;
  return {
    total: list.total,
    files,
    // The note says what the flags on a file mean (cbmignored, modelElements): it stays with the list a compact answer keeps.
    ...(list.note ? { note: list.note } : {}),
    ...(left > 0 ? { filesNotListed: left, more: `${left} more: ${listCall}.` } : {}),
  };
}

/** How many candidate cards a compact answer names under each planned element: the same cards repeat under many of them. */
const COMPACT_CANDIDATES = 3;

/**
 * The plan's elements with no as-built element yet, for a compact answer: each with its first candidate cards and how many there are
 * (the cards themselves are `view: {planned: true}` or the full answer's), and the first COMPACT_ATTENTION * 2 elements, the rest counted.
 */
function compactCoverage(items: PlanCoverageItem[]): Record<string, unknown> {
  const shown = items.slice(0, COMPACT_ATTENTION * 2).map((c) =>
    c.candidates && c.candidates.length > COMPACT_CANDIDATES
      ? { ...c, candidates: c.candidates.slice(0, COMPACT_CANDIDATES), candidatesTotal: c.candidates.length }
      : c
  );
  return {
    total: items.length,
    returned: shown.length,
    items: shown,
    ...(items.length > shown.length ? { more: `${items.length - shown.length} more: list: "planCoverage" lists them (nothing is extracted or staged).` } : {}),
  };
}

/** How many positions each reason group of a decide or reject result lists in a compact answer (the group's count is the whole). */
const COMPACT_GROUP_ITEMS = 5;

/**
 * A decide or reject result for a compact answer (#2406): the counts, the first attention items and, for the rest, each reason with its count
 * and its first positions, so a call of hundreds of items answers in a few KB. `limit` or verbose: true gives every item.
 */
function shortenBatch<R extends { attentionNotListed?: { count: number; groups: BatchAttentionGroup[]; more: string } }>(report: R): R {
  const rest = report.attentionNotListed;
  if (!rest || (rest.groups.length <= COMPACT_ATTENTION && rest.groups.every((g) => g.items.length <= COMPACT_GROUP_ITEMS))) return report;
  const groups = rest.groups.slice(0, COMPACT_ATTENTION).map((g) =>
    g.items.length > COMPACT_GROUP_ITEMS ? { ...g, items: g.items.slice(0, COMPACT_GROUP_ITEMS), itemsNotListed: g.items.length - COMPACT_GROUP_ITEMS } : g
  );
  return {
    ...report,
    attentionNotListed: {
      ...rest,
      groups,
      more:
        `${rest.more} In this compact answer a group lists its first ${COMPACT_GROUP_ITEMS} positions (itemsNotListed counts the rest) and only the first ` +
        `${COMPACT_ATTENTION} groups are listed (groupsNotListed counts the rest): detail: "full" or a limit as large as the call lists every one.`,
      ...(rest.groups.length > groups.length ? { groupsNotListed: rest.groups.length - groups.length } : {}),
    },
  };
}

/**
 * The compact answer of a run (#1650): the run's report with the cards left reduced to their count and the call that
 * lists them. Its bulk lists were rendered with a limit of 0, so each shows its true total and the call that reads it.
 */
function compactRun(answer: Record<string, unknown>, total: number, pages: number): Record<string, unknown> {
  const undecided = answer.undecided as Record<string, unknown> | undefined;
  if (!undecided) return answer;
  const { items: _i, byFolder: _d, byFile: _f, candidateLists: _c, requiredAttributes: _r, groups, ...counts } = undecided;
  // The reading guide of a first run is not repeated on a call that is already deciding.
  const { rule: _rule, start: _start, ...guide } = (answer.interpret ?? {}) as Record<string, unknown>;
  // The rules the agent kept are listed for it to re-check, a few of them here; a project with hundreds says how many more (#2406).
  const kept = Array.isArray(guide.keptRules) ? guide.keptRules : [];
  const interpret =
    kept.length > COMPACT_ATTENTION
      ? { ...guide, keptRules: kept.slice(0, COMPACT_ATTENTION), keptRulesNotListed: kept.length - COMPACT_ATTENTION }
      : guide;
  const left = typeof counts.total === "number" ? counts.total : total;
  // Tier 1 off is one word; its reason and how to enable it are in the full answer (nothing was sent to a model, so there is no notice to tell).
  const tier1 = answer.tier1 as Record<string, unknown> | undefined;
  return dropNotes({
    ...answer,
    ...(tier1?.state === "off" ? { tier1: { state: "off" } } : {}),
    ...(answer.interpret ? { interpret } : {}),
    undecided: {
      ...counts,
      total: left,
      pages,
      cards: left
        ? groups
          ? // A grouped run's first next step is the call that reads them: not said twice.
            `${left} card(s) are left undecided, not listed here: the first step in next reads them, or detail: "full" for the whole report.`
          : `${left} card(s) are left undecided and are not listed in a compact answer: call codebase_extract with view: {} (and page) to read them, or detail: "full" for the whole report.`
        : "No card is left undecided.",
    },
  });
}

/**
 * A compact answer held to the compact budget (#2612): folded to its counts and list calls when a range is large enough to push it over, and
 * said so when even that is not enough (overBudget), as a page of cards says it.
 */
function foldedCompact(answer: Record<string, unknown>, instead = "read a section at a time with list or view"): Record<string, unknown> {
  const folded = foldForSize(answer, RESPONSE_BUDGET_BYTES);
  return Buffer.byteLength(compactJson(folded), "utf-8") <= RESPONSE_BUDGET_BYTES
    ? folded
    : { ...folded, overBudget: `Even folded, this answer is over about ${RESPONSE_BUDGET_BYTES / 1024} KB: ${instead}.` };
}

/** A rendered list section (`capped`'s shape) as the size fold reads it. */
type RenderedList = { total?: number; items?: unknown[]; more?: string } & Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What a section folded for size says: the exact call that lists it whole, never a bare count (#2612). */
function foldedMore(name: RunListName, total: number, what: string): string {
  return `${what} ${listAllCall(name, total)}`;
}

/**
 * A content-change folder with only its counts: the folder, what changed in it and how many files and tests name it. The files and the
 * code that names each are `list: "contentChanges"` (#2612).
 */
function slimContentChange(item: unknown): unknown {
  if (!isObject(item)) return item;
  const { sample: _sample, referencedBy, ...rest } = item;
  const by = isObject(referencedBy) ? { total: referencedBy.total, tests: referencedBy.tests } : undefined;
  return { ...rest, ...(by ? { referencedBy: by } : {}) };
}

/**
 * Accepted gaps the code contradicts, each reason said once: the decisions that share a reason, who decided it, when and in which changeset
 * list their elements under it, so a reason a dozen elements share is read once (#2612). `list: "contradictedGaps"` still lists each gap whole.
 */
function groupGapsByReason(items: unknown[]): unknown[] | undefined {
  const groups = new Map<string, { reason: unknown; decidedBy: unknown; decidedAt: unknown; changeset: unknown; gaps: unknown[] }>();
  for (const item of items) {
    if (!isObject(item)) return undefined;
    const { reason, decidedBy, decidedAt, changeset, ...gap } = item;
    const key = JSON.stringify([reason, decidedBy, decidedAt, changeset]);
    (groups.get(key) ?? groups.set(key, { reason, decidedBy, decidedAt, changeset, gaps: [] }).get(key)!).gaps.push(gap);
  }
  // Grouping pays only where a decision covers several gaps.
  if (groups.size === items.length) return undefined;
  return [...groups.values()].map(({ gaps, ...decision }) => ({ ...decision, count: gaps.length, gaps }));
}

/**
 * One fold of an answer over its size budget (#2612): what to shorten, in the order that costs the agent least. Each step keeps every total and
 * says the exact call that lists what it shortened; a step that finds nothing to shorten answers undefined and the next one is tried.
 */
const SIZE_FOLDS: Array<{
  name: string;
  /** Keeps every item of what it folds, only shorter: the folds tried before any list is shortened. */
  light?: true;
  /** Points at what it folded with a call detail: "full" answers: not for an answer that already is one. */
  notInFull?: true;
  /** A full answer keeps what this folds unless nothing else brings it under: then it goes last (#2809). Its pointer is a list: call, not detail: "full". */
  lastInFull?: true;
  fold: (answer: Record<string, unknown>) => Record<string, unknown> | undefined;
}> = [
  {
    // The folders a range's data files changed in, with their counts: the sample file names and the code naming each are one list call away.
    name: "contentChanges (counts per folder)",
    light: true,
    fold: (answer) => {
      const section = answer.contentChanges as RenderedList | undefined;
      if (!section?.items?.some((i) => isObject(i) && ("sample" in i || (isObject(i.referencedBy) && "files" in i.referencedBy)))) return undefined;
      return {
        ...answer,
        contentChanges: {
          ...section,
          items: section.items.map(slimContentChange),
          slimmed: `Each folder shows its counts: list: "contentChanges" lists its files and the code that names them.`,
        },
      };
    },
  },
  {
    // The accepted gaps the code contradicts: a reason shared by several is said once, with the elements it covers.
    name: "acceptedGaps (each reason once)",
    light: true,
    fold: (answer) => {
      const gaps = (answer.acceptedGaps as { contradicted?: RenderedList } | undefined)?.contradicted;
      const grouped = gaps?.items && !("reasons" in gaps) ? groupGapsByReason(gaps.items) : undefined;
      if (!grouped || !gaps) return undefined;
      const { items: _items, ...rest } = gaps;
      return {
        ...answer,
        acceptedGaps: {
          ...(answer.acceptedGaps as Record<string, unknown>),
          contradicted: { ...rest, reasons: grouped, grouped: `Each decision (reason, who, when, in which changeset) is said once with the gaps it covers: list: "contradictedGaps" lists each gap whole.` },
        },
      };
    },
  },
  {
    // The files read and not read: every count whole, the first ten files of each kind.
    name: "scope.notRead (first files)",
    lastInFull: true,
    fold: (answer) => {
      const scope = answer.scope as Pick<RangeCoverage, "read" | "notRead"> | undefined;
      const lists = [scope?.read, ...Object.values(scope?.notRead ?? {})];
      if (!lists.some((list) => (list?.files.length ?? 0) > COMPACT_ATTENTION)) return undefined;
      return { ...answer, scope: { ...scope, ...shortRangeRead(scope!, COMPACT_ATTENTION, answer.warming ? WARMING_FILES_CALL : undefined) } };
    },
  },
  {
    name: "contentChanges (total and call)",
    fold: (answer) => {
      const section = answer.contentChanges as RenderedList | undefined;
      if (!section?.items?.length) return undefined;
      const { items: _items, returned: _returned, nextOffset: _next, offset: _offset, slimmed: _slimmed, ...rest } = section;
      return { ...answer, contentChanges: { ...rest, returned: 0, items: [], more: foldedMore("contentChanges", section.total ?? section.items.length, "Folders the range changed data files in:") } };
    },
  },
  {
    name: "acceptedGaps (total and call)",
    fold: (answer) => {
      const gaps = (answer.acceptedGaps as { contradicted?: RenderedList } | undefined)?.contradicted;
      if (!gaps || (!gaps.items?.length && !(Array.isArray(gaps.reasons) && gaps.reasons.length))) return undefined;
      const { items: _items, reasons: _reasons, grouped: _grouped, returned: _returned, nextOffset: _next, offset: _offset, ...rest } = gaps;
      const total = typeof gaps.total === "number" ? gaps.total : (gaps.items?.length ?? 0);
      return {
        ...answer,
        acceptedGaps: { ...(answer.acceptedGaps as Record<string, unknown>), contradicted: { ...rest, returned: 0, items: [], more: foldedMore("contradictedGaps", total, "Accepted gaps the code contradicts, to ask the user about:") } },
      };
    },
  },
  {
    // What a decide call staged beside elements of its type: the count and what to do about them stay, the rows are one list call away (#2705).
    name: "decide.sameFile (total and call)",
    fold: (answer) => {
      const decide = answer.decide as { sameFile?: RenderedList & { elements?: number } } | undefined;
      const section = decide?.sameFile;
      if (!section?.items?.length) return undefined;
      const { items: _items, returned: _returned, nextOffset: _next, offset: _offset, ...rest } = section;
      // A preview's list call reads its own record: naming a range or a changeset would preview again without the decide items.
      const more = `${foldedMore("sameFile", section.total ?? section.items.length, "Rows of same-file neighbours:")}${answer.preview === true ? " After a preview, call it with preview: true and no since or changeset." : ""}`;
      return { ...answer, decide: { ...decide, sameFile: { ...rest, returned: 0, items: [], more } } };
    },
  },
  {
    // What earlier decisions did (#2911): each kind's count, and the call that lists every item.
    name: "carried (total and call)",
    lastInFull: true,
    fold: (answer) => {
      const carried = answer.carried as Record<string, RenderedList> | undefined;
      const lists = Object.entries(carried ?? {}).filter(([key, list]) => key !== "checkAgain" && list.items?.length);
      if (!carried || !lists.length) return undefined;
      return {
        ...answer,
        carried: {
          ...carried,
          ...Object.fromEntries(lists.map(([key, list]) => [key, { total: list.total, items: [] }])),
          more: `${answer.preview === true ? `list: "carried" with preview: true` : `list: "carried"`} lists every one`,
        },
      };
    },
  },
  {
    // The private helpers whose calls are left out: the count and the call (#2911).
    name: "helperCallsLeftOut (total and call)",
    lastInFull: true,
    fold: (answer) => {
      const unchanged = answer.unchanged as { unmodelledCalls?: { helperCallsLeftOut?: { total: number; first: unknown[] } } } | undefined;
      const section = unchanged?.unmodelledCalls?.helperCallsLeftOut;
      if (!section?.first.length) return undefined;
      return {
        ...answer,
        unchanged: {
          ...unchanged,
          unmodelledCalls: { ...unchanged!.unmodelledCalls, helperCallsLeftOut: { total: section.total, first: [], more: foldedMore("helperCallsLeftOut", section.total, "Helpers whose calls are left out:") } },
        },
      };
    },
  },
  {
    // The route candidates' line per file: the candidates themselves carry their files.
    name: "routeCandidates.byFile (files counted)",
    lastInFull: true,
    fold: (answer) => {
      const section = answer.routeCandidates as (Record<string, unknown> & { total?: number; byFile?: unknown[] }) | undefined;
      if (!section?.byFile?.length) return undefined;
      const { byFile, ...rest } = section;
      return { ...answer, routeCandidates: { ...rest, filesTotal: byFile.length, byFileFolded: `list: "routeCandidates" lists every candidate with its file.` } };
    },
  },
  {
    // The cards a decide call's rules skipped: each group's first few symbols, its count whole.
    name: "decide.skipped (first symbols)",
    lastInFull: true,
    fold: (answer) => foldSkipped(answer, SKIPPED_KEPT),
  },
  {
    name: "decide.skipped (counts)",
    lastInFull: true,
    fold: (answer) => foldSkipped(answer, 0),
  },
  {
    // The reading guide of a run: its first lines, which say how to start, and the rest one detail: "full" call away.
    name: "interpret.start (first lines)",
    notInFull: true,
    fold: (answer) => {
      const interpret = answer.interpret as { start?: unknown[] } | undefined;
      if (!interpret?.start || interpret.start.length <= INTERPRET_START_KEPT) return undefined;
      const { start } = interpret;
      return {
        ...answer,
        interpret: {
          ...interpret,
          start: [...start.slice(0, INTERPRET_START_KEPT), `${start.length - INTERPRET_START_KEPT} more line(s) of how to read the cards: call codebase_extract with the same since and changeset, no decide, and detail: "full" to list them.`],
        },
      };
    },
  },
  {
    name: "repeats (said once)",
    notInFull: true,
    fold: saidOnce,
  },
  {
    // The files a range's run read and did not read (#2911): their counts stay in scope.files, and the list call names every one.
    name: "scope files (counts and call)",
    lastInFull: true,
    fold: (answer) => {
      const scope = answer.scope as (Pick<RangeCoverage, "read" | "notRead"> & Record<string, unknown>) | undefined;
      if (!scope?.read && !scope?.notRead) return undefined;
      const { read: _read, notRead: _notRead, ...counts } = scope;
      return { ...answer, scope: { ...counts, filesList: answer.warming ? WARMING_FILES_CALL : RANGE_FILES_CALL } };
    },
  },
  {
    // The newly exported symbols recorded as not elements: the counts and the call (#2800). Last: they are few, and the
    // ones a count alone would hide.
    name: "notElements.inRange (counts and call)",
    lastInFull: true,
    fold: (answer) => {
      const notElements = answer.notElements as { inRange?: LeftOutOfRange } | undefined;
      const exported = notElements?.inRange?.nowExported;
      if (!exported?.first) return undefined;
      return { ...answer, notElements: { ...notElements, inRange: { ...notElements!.inRange, nowExported: { total: exported.total } } } };
    },
  },
];

/**
 * What an answer says twice, said once (#2911): a stale index's warning, message sentence, reason and file list when a next step says the same
 * with the call; why detect_changes was not used, which detectChangesFallback says; that lists were shortened, which each list's own `more` says;
 * and Tier 1's notice when it only repeats its reason.
 */
function saidOnce(answer: Record<string, unknown>): Record<string, unknown> | undefined {
  const { warning, listsShortened, ...out } = answer;
  const next = Array.isArray(answer.next) ? (answer.next as unknown[]) : [];
  const reindexStep = next.find((step): step is string => typeof step === "string" && step.includes("after the index was taken") && step.includes("codebase_index"));
  let changed = listsShortened !== undefined;
  if (reindexStep && typeof out.message === "string" && out.message.includes(reindexStep)) {
    out.message = out.message.replace(reindexStep, "").replace(/ {2,}/g, " ").trim();
    changed = true;
  }
  const symbols = (out.scope as { changedSymbols?: { fallback?: unknown } } | undefined)?.changedSymbols;
  if (symbols?.fallback !== undefined && symbols.fallback === (out.detectChangesFallback as { why?: unknown } | undefined)?.why) {
    const { fallback: _fallback, ...rest } = symbols;
    out.scope = { ...(out.scope as Record<string, unknown>), changedSymbols: rest };
    changed = true;
  }
  if (warning !== undefined) {
    if (reindexStep && typeof warning === "string" && warning.includes("after the index was taken")) changed = true;
    else out.warning = warning;
  }
  const index = out.index as { reason?: unknown; uncommittedEdits?: unknown[] } | undefined;
  if (reindexStep && index?.uncommittedEdits?.length) {
    const { reason: _reason, uncommittedEdits, ...rest } = index;
    out.index = { ...rest, uncommittedEditsTotal: uncommittedEdits.length };
    changed = true;
  }
  const tier1 = out.tier1 as { reason?: string; notice?: string } | undefined;
  if (tier1?.reason && tier1.notice?.endsWith(tier1.reason)) {
    const { notice: _notice, ...rest } = tier1;
    out.tier1 = rest;
    changed = true;
  }
  return changed ? out : undefined;
}

/** How many symbols of a skipped group an answer over its budget names first. */
const SKIPPED_KEPT = 3;

/** A decide answer's skipped groups with at most `kept` symbols each: the group's count is the whole, and its `next` says what to do about the cards. */
function foldSkipped(answer: Record<string, unknown>, kept: number): Record<string, unknown> | undefined {
  const decide = answer.decide as { attention?: Array<{ skipped?: Array<{ symbols?: unknown[] }> }> } | undefined;
  if (!decide?.attention?.some((a) => a.skipped?.some((g) => (g.symbols?.length ?? 0) > kept))) return undefined;
  const attention = decide.attention.map((a) =>
    a.skipped ? { ...a, skipped: a.skipped.map((g) => ((g.symbols?.length ?? 0) > kept ? { ...g, symbols: g.symbols!.slice(0, kept) } : g)) } : a
  );
  return {
    ...answer,
    decide: {
      ...decide,
      attention,
      symbolsFolded: `A skipped group names ${kept ? `its first ${kept} symbols` : "no symbol"} here, and count is how many cards it holds: view: {} lists those still open, and the others are counted only.`,
    },
  };
}

/** The lines of a run's reading guide (interpret.start) an answer folded to its budget keeps. */
const INTERPRET_START_KEPT = 3;

/**
 * The answer within its byte budget, by shortening its heaviest sections to their counts and the exact call that lists them (#2612), one fold
 * at a time in SIZE_FOLDS order until it fits: the cards and what was decided stay whole, and what was shortened is named (foldedForSize). An
 * answer that fits is returned as it is; one the folds can't bring under the budget is returned folded as far as they go.
 */
export function foldForSize(answer: Record<string, unknown>, budget: number, only: { light?: boolean; full?: boolean } = {}): Record<string, unknown> {
  const fits = (a: Record<string, unknown>) => Buffer.byteLength(compactJson(a), "utf-8") <= budget;
  if (fits(answer)) return answer;
  let current = answer;
  // An answer folded already, and grown since (a rename), keeps naming what was folded.
  const folded: string[] = [...((answer.foldedForSize as string[] | undefined) ?? [])];
  const folds = only.full ? [...SIZE_FOLDS.filter((f) => !f.notInFull && !f.lastInFull), ...SIZE_FOLDS.filter((f) => f.lastInFull)] : SIZE_FOLDS;
  for (const { name, fold, light } of folds) {
    if (only.light && !light) continue;
    const next = fold(current);
    if (!next) continue;
    current = next;
    if (!folded.includes(name)) folded.push(name);
    if (fits({ ...current, foldedForSize: folded })) break;
  }
  return folded.length ? { ...current, foldedForSize: folded } : current;
}

/** Files an incremental re-run's answer names (#2565); the rest are counted. */
const INCREMENTAL_FILES_SHOWN = 20;
const INCREMENTAL_FILES_COMPACT = 5;

/**
 * What an incremental since re-run says it did (#2565, #2670): the earlier run it took the unchanged files from, the files it
 * read again and why, and how many of the cards are of files it didn't read again. The whole range is planned again, so the
 * cards are what a full read gives.
 */
function incrementalBlock(plan: IncrementalPlan, filesRead: number, carried: number, compact: boolean): Record<string, unknown> {
  const shown = compact ? INCREMENTAL_FILES_COMPACT : INCREMENTAL_FILES_SHOWN;
  const from = plan.prior.gitHead.slice(0, 7);
  return {
    from: { commit: from, changeset: plan.prior.changesetName },
    reread: {
      total: plan.files.length,
      files: plan.files.slice(0, shown),
      ...(plan.files.length > shown ? { notListed: plan.files.length - shown } : {}),
      ...plan.why,
      read: filesRead,
    },
    carriedCards: carried,
    note:
      `An incremental re-run: an earlier run of this range was read at ${from}, so only the files changed since (by the commits, uncommitted then or now, or with a decision undone since) were read again ` +
      `(read counts those in the range's code). The symbols of the other files come from that run, and the whole range was planned again with the model, the rules and the calls between files as they are now: ` +
      `the cards and every count are what a full read gives. carriedCards: the ${carried} undecided card(s) of the files not read again.`,
  };
}

/** The response's notes on what fitting it left out, at its top level. */
function fitNotes(fit: PageFit): Record<string, unknown> {
  if (fit.compact) return { detailNote: COMPACT_NOTE };
  return {
    ...(fit.listLimit !== undefined
      ? {
          listsShortened:
            `The lists other than the cards (candidateDeletes, staged.updated, retyped, impacted and the like) show at most ${fit.listLimit} item(s) here, to keep the response small; ` +
            "each total is the full count, and each shortened list's more names the call that reads the rest.",
        }
      : {}),
    ...(fit.overBudget ? { overBudget: `Even shortened, this response is over about ${RESPONSE_BUDGET_BYTES / 1024} KB (${FULL_BUDGET_BYTES / 1024} KB with detail: "full").` } : {}),
  };
}

/** How a page of cards is laid out: by file, or by folder at a depth (groupBy), or a flat list. */
interface PageLayout {
  groupBy?: "file" | "folder";
  depth?: number;
}

/** The page layout a call asks for (groupBy, groupDepth). */
function pageLayout(args: Pick<CodebaseExtractArgs, "groupBy" | "groupDepth">): PageLayout {
  return args.groupBy ? { groupBy: args.groupBy, ...(args.groupDepth ? { depth: args.groupDepth } : {}) } : {};
}

/**
 * What a paging call names to read the same cards: the changeset, the view, the layout and a compact detail (`view: {...}, groupBy: "file", `).
 * The view is always there: without one, a call with offset is a run.
 */
function viewCallArgs(args: Pick<CodebaseExtractArgs, "view" | "groupBy" | "groupDepth" | "detail">, changeset?: string): string {
  return (
    `${changeset ? `changeset: "${changeset}", ` : ""}view: ${JSON.stringify(args.view ?? {})}, ${args.groupBy ? `groupBy: "${args.groupBy}", ` : ""}` +
    `${args.groupBy && args.groupDepth ? `groupDepth: ${args.groupDepth}, ` : ""}` +
    // A compact page's next page is compact too (#2542).
    `${args.detail === "compact" ? 'detail: "compact", ' : ""}`
  );
}

/**
 * A since run's cards with the private helpers and tests of each modelled element folded into one card
 * under it (#1910), and the note that says so. Only a reading aid: the members stay whole, each opened,
 * decided or rejected by its own cardId; a run without since lists its cards as they are.
 */
export function foldedForReading(
  cards: UndecidedCard[],
  since: string | undefined,
  elements: Iterable<{ id: string; status: string; sourceReference?: { locations?: Array<{ file: string; symbol?: string }> } }>
): { cards: UndecidedCard[]; extra: Record<string, unknown> } {
  if (!since) return { cards, extra: {} };
  const held: HeldElement[] = [];
  for (const e of elements) {
    if (e.status === "deleted") continue;
    const locations = (e.sourceReference?.locations ?? []).filter((l) => !!l.file).map((l) => ({ file: l.file, ...(l.symbol ? { symbol: l.symbol } : {}) }));
    if (locations.length) held.push({ id: e.id, locations });
  }
  const folded = foldHelperCards(cards, held);
  if (!folded.groups) return { cards, extra: {} };
  return {
    cards: folded.cards,
    extra: {
      helperGroups: {
        groups: folded.groups,
        cards: folded.folded,
        note:
          `${folded.folded} cards for private helpers and tests of elements the model already holds are folded into ${folded.groups} card(s), one per element ("N helpers/tests of X changed"; kind: "group"), ` +
          "so they read as one. Every symbol is in the group's members with its own card and cardId: open, decide or reject any of them by that cardId. Nothing is hidden or decided by the grouping, and the counts and totals of this answer are of the cards, not the groups.",
      },
    },
  };
}

/** The order a page grouped by file or folder needs: the cards of one group together, each group's cards in their own order. */
function inLayoutOrder<T extends UndecidedCard>(cards: T[], layout: PageLayout): T[] {
  if (!layout.groupBy) return cards;
  const key = (c: T) => groupPath(c.file, layout.depth ?? DEFAULT_GROUP_DEPTH, layout.groupBy === "file");
  const first = new Map<string, number>();
  cards.forEach((c, i) => {
    if (!first.has(key(c))) first.set(key(c), i);
  });
  return cards.map((c, i) => ({ c, i })).sort((a, b) => first.get(key(a.c))! - first.get(key(b.c))! || a.i - b.i).map((x) => x.c);
}

/**
 * A page of cards with each candidate list that two or more of them share stated once (#1298): the
 * page's `candidateLists` holds it under a short name and each such card names it (`candidateList`)
 * instead of repeating it. A list of one type, or one only one card has, stays on its card.
 */
export function sharedCandidateLists(items: Array<Partial<UndecidedCard>>): {
  items: Array<Partial<UndecidedCard> & { candidateList?: string }>;
  candidateLists?: Record<string, string[]>;
} {
  const counts = new Map<string, number>();
  for (const c of items) if ((c.candidates?.length ?? 0) > 1) counts.set(JSON.stringify(c.candidates), (counts.get(JSON.stringify(c.candidates)) ?? 0) + 1);
  const shared = [...counts].filter(([, n]) => n > 1).map(([k]) => k);
  if (!shared.length) return { items };
  const names = new Map(shared.map((k, i) => [k, `L${i + 1}`] as const));
  const candidateLists = Object.fromEntries(shared.map((k) => [names.get(k)!, JSON.parse(k) as string[]]));
  return {
    candidateLists,
    items: items.map((c) => {
      const name = c.candidates ? names.get(JSON.stringify(c.candidates)) : undefined;
      if (!name) return c;
      const { candidates: _candidates, ...rest } = c;
      return { ...rest, candidateList: name };
    }),
  };
}

/** The page-level lists sharedCardFields states once, each keyed by what the cards keep to name it. */
export interface SharedCardFields {
  /** By file: the model's elements of the cards' types in that file (each card of the file had them as sameFile). */
  sameFileElements?: Record<string, unknown>;
  /** By rule: a suggestion's source and evidence (each card whose suggestion has that rule keeps as, rule and confidence). */
  suggestionRules?: Record<string, Record<string, unknown>>;
  /** By hintFrom: the hint (each card keeps hintFrom). */
  hints?: Record<string, string>;
}

/**
 * A compact page of cards with what repeats from card to card stated once (#2542, #2530: a compact card weighed about 650 B, most of it
 * these): each file's sameFile list, a rule's suggestion source and evidence, and a label default hint. Lossless: a value is moved to the
 * page only when two or more cards share it exactly, and each card keeps the key that names it (its file, its suggestion's rule, its
 * hintFrom). Group cards' members are left as they are.
 */
export function sharedCardFields(items: Array<Partial<UndecidedCard>>): { items: Array<Partial<UndecidedCard>>; shared: SharedCardFields } {
  /**
   * The one value every card with `key` has, when two or more cards share it and none differs. A card with the key and no value
   * (valueOf gives null) differs from the rest, so nothing is moved for that key: a card never reads a value it did not have.
   */
  const sharedBy = <V>(keyOf: (c: Partial<UndecidedCard>) => string | undefined, valueOf: (c: Partial<UndecidedCard>) => V | null) => {
    const seen = new Map<string, { json: string; value: V | null; n: number } | null>();
    for (const c of items) {
      const key = keyOf(c);
      if (key === undefined) continue;
      const value = valueOf(c);
      const json = JSON.stringify(value);
      const was = seen.get(key);
      if (was === undefined) seen.set(key, { json, value, n: 1 });
      else if (was && was.json === json) was.n++;
      else seen.set(key, null);
    }
    return new Map([...seen].filter(([, v]) => v && v.n > 1 && v.value !== null).map(([k, v]) => [k, v!.value as V] as const));
  };
  const sameFile = sharedBy(
    (c) => c.file || undefined,
    (c) => (c.sameFile?.length ? c.sameFile : null)
  );
  const rules = sharedBy(
    (c) => (c.suggestion?.rule ? c.suggestion.rule : undefined),
    (c) => {
      const { as: _as, rule: _rule, confidence: _confidence, ...rest } = c.suggestion as unknown as Record<string, unknown>;
      return Object.keys(rest).length ? rest : null;
    }
  );
  const hints = sharedBy(
    (c) => c.hintFrom || undefined,
    (c) => c.hint ?? null
  );
  if (!sameFile.size && !rules.size && !hints.size) return { items, shared: {} };
  return {
    items: items.map((c) => {
      let out: Partial<UndecidedCard> = c;
      if (c.file && sameFile.has(c.file) && c.sameFile) {
        const { sameFile: _s, ...rest } = out;
        out = rest;
      }
      if (c.suggestion?.rule && rules.has(c.suggestion.rule)) {
        const s = c.suggestion as unknown as Record<string, unknown>;
        out = { ...out, suggestion: { as: s.as, rule: s.rule, ...(s.confidence !== undefined ? { confidence: s.confidence } : {}) } as unknown as UndecidedCard["suggestion"] };
      }
      if (c.hintFrom && c.hint && hints.has(c.hintFrom)) {
        const { hint: _h, ...rest } = out;
        out = rest;
      }
      return out;
    }),
    shared: {
      ...(sameFile.size ? { sameFileElements: Object.fromEntries(sameFile) } : {}),
      ...(rules.size ? { suggestionRules: Object.fromEntries(rules) as Record<string, Record<string, unknown>> } : {}),
      ...(hints.size ? { hints: Object.fromEntries(hints) } : {}),
    },
  };
}

/** What a compact page says about the values its cards share (sharedCardFields). */
const SHARED_FIELDS_NOTE =
  "Values two or more cards on this page share are stated once: sameFileElements[file] is the sameFile of each card in that file, " +
  "suggestionRules[rule] the rest of each suggestion with that rule, hints[hintFrom] the hint of each card with that hintFrom.";

/** The undecided section of a response: the page, how it was fitted, and how to read on. */
function undecidedSection(
  p: CardPage,
  items: Array<Partial<UndecidedCard>>,
  fit: PageFit,
  extra: Record<string, unknown> = {},
  layout: PageLayout = {}
): Record<string, unknown> {
  items = items.map(({ code: _code, ...card }) => card);
  // What each type the page's cards name (candidates, hint, Tier 1's type) requires, once per
  // type, so the first model_add from these cards sends valid attributes (#1153).
  const requiredAttributes = requiredAttributesFor(
    items.flatMap((c) => [
      ...(c.candidates ?? []),
      ...(c.hint ? [c.hint] : []),
      ...(c.suggestion && c.suggestion.as !== "none" && c.suggestion.as !== "narrow" ? [c.suggestion.as] : []),
      ...(c.tier1?.layer && c.tier1.type ? [`${c.tier1.layer}.${c.tier1.type}`] : []),
    ])
  );
  // A compact page states what its cards share once (#2542): the cards keep the key that names it.
  const once = fit.detail === "compact" ? sharedCardFields(items) : { items, shared: {} as SharedCardFields };
  const shared = sharedCandidateLists(once.items);
  // Grouped by file (or folder): the file is said once per group, not on every card.
  let groups: Array<{ path: string; items: Array<Partial<UndecidedCard>> }> | undefined;
  if (layout.groupBy) {
    const byPath = new Map<string, Array<Partial<UndecidedCard>>>();
    for (const c of shared.items) {
      const key = groupPath(c.file ?? null, layout.depth ?? DEFAULT_GROUP_DEPTH, layout.groupBy === "file");
      const { file: _file, ...rest } = c;
      (byPath.get(key) ?? byPath.set(key, []).get(key)!).push(layout.groupBy === "file" ? rest : c);
    }
    groups = [...byPath].map(([path, cards]) => ({ path, items: cards }));
  }
  // A page cut short, or a read by offset, has no number to go on by: page: 2 would start past cards a cut left out, so it says
  // where it starts and, while cards are left, the offset to read on from (#2879).
  const { page: _page, pages: _pages, ...span } = p;
  const start = p.offset ?? (p.page - 1) * p.pageSize;
  const next = start + (fit.shown ?? p.items.length);
  return {
    ...(fit.shown === undefined && p.offset === undefined ? p : { ...span, offset: start, ...(next < p.total && next > start ? { nextOffset: next } : {}) }),
    items: groups ? undefined : shared.items,
    ...(groups ? { [layout.groupBy === "file" ? "byFile" : "byFolder"]: groups } : {}),
    ...(shared.candidateLists ? { candidateLists: shared.candidateLists } : {}),
    ...once.shared,
    ...(Object.keys(once.shared).length ? { sharedFieldsNote: SHARED_FIELDS_NOTE } : {}),
    ...(Object.keys(requiredAttributes).length > 0 ? { requiredAttributes } : {}),
    ...extra,
    ...(fit.detail ? { detail: fit.detail, detailNote: `${fit.note} A smaller pageSize gives full cards.` } : {}),
    ...(fit.shown !== undefined
      ? { cut: `This page was cut to its first ${fit.shown} of ${p.items.length} cards to keep the response small. For the rest, ${fit.readOn} (by offset: a page number would pass over cards).` }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

/** Adds whose attributes validate, and the rest as cards with what they lack. */
async function validateAdds(
  adds: PlannedElement[],
  now: string,
  hunks?: CodeChangesResult["hunks"],
  seeds?: Pick<CodeChangesResult, "seeds" | "lineRuleFiles">,
  coverage?: ExtractionCoverage | null
) {
  const valid: Array<{ add: PlannedElement; element: Element }> = [];
  const invalid: UndecidedCard[] = [];
  // Per add id: the attribute values the agent sent that the schema refuses (not the ones it lacks).
  const sentInvalid = new Map<string, string[]>();
  for (const { add, element, errors, sentInvalid: sent } of await validatePlannedAdds(adds, now)) {
    if (errors.length) {
      invalid.push(needsAttributesCard(add, errors, hunks, seeds, coverage));
      if (sent.length) sentInvalid.set(add.id, sent);
    } else valid.push({ add, element });
  }
  return { valid, invalid, sentInvalid };
}

/** The element as the changeset currently has it, in the on-disk shape. */
async function currentSnapshot(model: Model, graph: ChangesetGraph, changeset: Changeset, id: string, layer: string) {
  const element = graph.getElement(id);
  const record = element?.status === "updated" ? graph.getRecord(id) : undefined;
  // What the plan's cards were compared with: the base's newer value for a field the changeset never changed (#2732).
  if (record) return { snapshot: structuredClone(record), stagedAdd: undefined };
  if (element && element.status !== "unchanged") {
    const changes = (changeset.changes as StagedChange[]).filter(
      (c) => (c.type === "add" || c.type === "update") && c.after && graph.resolve(c.elementId) === id
    );
    const last = changes[changes.length - 1];
    if (last?.after) return { snapshot: structuredClone(last.after), stagedAdd: element.status === "added" ? changes.find((c) => c.type === "add") : undefined };
  }
  const base = (await model.getBaseLayer(layer))?.getElement(id);
  return base ? { snapshot: structuredClone(base.toJSON() as unknown as Record<string, unknown>), stagedAdd: undefined } : null;
}

function patched(snapshot: Record<string, unknown>, update: PlannedUpdate, now: string): Record<string, unknown> {
  const after = structuredClone(snapshot);
  for (const [field, value] of Object.entries(update.fields)) {
    if (field === "source_reference") setStagedSourceReference(after, value as SourceReference);
    else if (field.startsWith("attributes.")) {
      after.attributes = { ...((after.attributes as Record<string, unknown>) ?? {}), [field.slice("attributes.".length)]: value };
    } else after[field] = value;
  }
  const metadata = after.metadata as Record<string, unknown> | undefined;
  if (metadata) after.metadata = { ...metadata, updated_at: now };
  return after;
}

/** A suggested link as a result lists it: the relationship, who suggests it and the evidence to weigh it by. */
function suggestedLinkItem(r: PlannedRelationship, project: string, conflicts?: ReadonlyMap<string, SuggestedLinkConflict>) {
  // The call sites name their symbols without the code graph's project prefix, as cards do (#2677): the prefix is the checkout's path
  // and took most of a page. Only here: the plan matches sites against the range's symbols by their full names.
  const short = (q: string) => shortQualifiedName(q, project);
  const sites = r.evidence?.sites.map((s) => ({ ...s, from: short(s.from), to: short(s.to), ...(s.writtenIn ? { writtenIn: short(s.writtenIn) } : {}) }));
  const conflict = conflicts?.get(linkKey(r));
  return {
    key: linkKey(r),
    source: r.source,
    predicate: r.predicate,
    target: r.target,
    suggested: true as const,
    by: `edge:${linkEdge(r)}`,
    ...(r.evidence ? { evidence: { ...r.evidence, sites: sites! } } : {}),
    // The parent the target already has (or the slot's other holder): acceptLinks does not stage it, and the agent decides (#2047).
    ...(conflict ? { conflict: { holder: `${conflict.holder.source} --[${conflict.holder.predicate}]--> ${conflict.holder.target}`, message: conflict.message } } : {}),
  };
}

function relationshipChange(r: PlannedRelationship, origin: ChangeOrigin): Omit<StagedChange, "sequenceNumber"> {
  return {
    type: "relationship-add",
    elementId: `${r.source}::${r.predicate}::${r.target}`,
    layerName: r.sourceLayer,
    after: {
      source: r.source,
      target: r.target,
      predicate: r.predicate,
      layer: r.sourceLayer,
      ...(r.targetLayer !== r.sourceLayer ? { targetLayer: r.targetLayer } : {}),
      category: "structural",
    },
    origin,
  };
}

/**
 * Stage cross-model references (src/analyzers/cross-model.ts) on the elements that hold them:
 * into this run's add or update of the element when it has one, else as an update of the element
 * as the changeset has it. A reference the element already has is left alone; a verified one
 * replaces the unverified guess an earlier run staged for the same call.
 *
 * Returns, besides what it staged, the elements it changed that are not this run's adds, so the
 * extraction record lists them as updates extraction made (verify then doesn't take them for the
 * agent's).
 */
async function stageReferences(
  refs: PlannedReference[],
  batch: Array<Omit<StagedChange, "sequenceNumber">>,
  rewrites: Array<{ elementId: string; change: Omit<StagedChange, "sequenceNumber"> }>,
  model: Model,
  graph: ChangesetGraph,
  changeset: Changeset,
  elements: Map<string, { layer: string; type: string }>,
  now: string
): Promise<{ staged: PlannedReference[]; alreadyPresent: number; updated: string[] }> {
  const staged: PlannedReference[] = [];
  const updated: string[] = [];
  let alreadyPresent = 0;
  const bySource = new Map<string, PlannedReference[]>();
  for (const r of refs) (bySource.get(r.source) ?? bySource.set(r.source, []).get(r.source)!).push(r);
  for (const [id, list] of bySource) {
    const layer = elements.get(id)?.layer ?? list[0].sourceLayer;
    const inBatch = batch.find((c) => (c.type === "add" || c.type === "update") && c.elementId === id && c.after);
    let after = inBatch?.after ?? rewrites.find((r) => graph.resolve(r.elementId) === id)?.change.after;
    let stage: (() => void) | undefined;
    if (!after) {
      const current = await currentSnapshot(model, graph, changeset, id, layer);
      if (!current) continue;
      const next = structuredClone(current.snapshot);
      after = next;
      const stagedAdd = current.stagedAdd;
      stage = stagedAdd
        ? () =>
            rewrites.push({
              elementId: stagedAdd.elementId,
              change: {
                type: "add",
                elementId: stagedAdd.elementId,
                layerName: stagedAdd.layerName,
                ...(stagedAdd.before !== undefined ? { before: stagedAdd.before } : {}),
                after: next,
              },
            })
        : () => batch.push({ type: "update", elementId: id, layerName: layer, before: current.snapshot, after: next });
    }
    const references = Array.isArray(after.references) ? [...(after.references as unknown[])] : [];
    let added = 0;
    for (const r of list) {
      if (r.verified) {
        // An earlier run's unverified guess for this call (its description starts with the same evidence).
        const guess = `${r.evidence}. Unverified`;
        const kept = references.filter((x) => !(x && typeof x === "object" && String((x as { description?: unknown }).description ?? "").startsWith(guess)));
        if (kept.length !== references.length) {
          references.splice(0, references.length, ...kept);
          added++;
        }
      }
      if (hasReference(references, r.target, r.type)) {
        alreadyPresent++;
        continue;
      }
      references.push({ source: id, target: r.target, type: r.type, description: r.description });
      staged.push(r);
      added++;
    }
    if (!added) continue;
    after.references = references;
    const metadata = after.metadata as Record<string, unknown> | undefined;
    if (metadata) after.metadata = { ...metadata, updated_at: now };
    stage?.();
    if (inBatch?.type !== "add") updated.push(id);
  }
  return { staged, alreadyPresent, updated };
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

function byLayer(adds: PlannedElement[], updates: PlannedUpdate[], relationships: PlannedRelationship[]) {
  const out: Record<string, { adds: number; updates: number; relationships: number }> = {};
  const at = (layer: string) => (out[layer] ??= { adds: 0, updates: 0, relationships: 0 });
  for (const a of adds) at(a.layer).adds++;
  for (const u of updates) at(u.layer).updates++;
  for (const r of relationships) at(r.sourceLayer).relationships++;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** Staged adds with no description whose doc evidence the response lists, at most. */
const DESCRIBE_LISTED = 10;

const DOCUMENTATION_NOTE =
  "decision-record cards are architecture decision records: propose a motivation principle, constraint or assessment from each (its decision says what), " +
  "sourced to the record (sourceFile = file, sourceSymbol = symbol), or reject it. Retired records (superseded, deprecated, rejected) get no card. " +
  "A card's docs are doc sections that mention its code: use them for the description you write, and as evidence for upper-layer elements (features, requirements). " +
  "describe lists staged elements with no description whose code the docs mention: model_update their description from the excerpt when it says what the element is.";

const DECISION_CANDIDATES_NOTE =
  "These markdown files have a Decision heading beside Status, Context or Consequences, and codebase-memory made no decision record of them. DR made nothing from them. " +
  "Read each; where it states a decision, model a motivation principle, constraint or assessment with model_add, sourced to the file.";

/** A staged add with no description, and the doc sections that mention its code. */
interface DescribeItem {
  id: string;
  docs: DocEvidence[];
}

/**
 * The documentation section of a response: decision records (cards, modelled, retired), staged adds
 * a doc describes, and why the evidence couldn't be read, when it couldn't. Absent when there is none.
 */
function documentationResult(plan: ElementPlan, describe: DescribeItem[], error: string | undefined, listLimit?: number): Record<string, unknown> {
  const decisions = plan.decisions;
  const candidates = plan.decisionCandidates ?? [];
  if (!decisions && !describe.length && !error && !candidates.length) return {};
  const describeLimit = Math.min(DESCRIBE_LISTED, listLimit ?? DESCRIBE_LISTED);
  const shown = describe.slice(0, describeLimit).map((d) => ({ id: d.id, docs: d.docs.slice(0, 1).map((e) => (e.excerpt ? { ...e, excerpt: clip(e.excerpt, 160) } : e)) }));
  return {
    documentation: {
      ...(decisions
        ? { decisionRecords: { cards: decisions.cards, modelled: decisions.modelled, ...(decisions.retired.length ? { retired: capped(decisions.retired, listLimit, "retiredDecisions") } : {}) } }
        : {}),
      ...(describe.length ? { describe: { total: describe.length, items: shown, ...(shown.length < describe.length ? { truncated: true } : {}) } } : {}),
      ...(candidates.length
        ? { decisionCandidates: { total: candidates.length, items: candidates.slice(0, listLimit ?? DESCRIBE_LISTED), ...(candidates.length > (listLimit ?? DESCRIBE_LISTED) ? { truncated: true } : {}), note: DECISION_CANDIDATES_NOTE } }
        : {}),
      ...(error ? { error: `Decision records and doc sections couldn't be read, so no card carries them: ${error}` } : {}),
      ...(decisions?.cards || describe.length ? { note: DOCUMENTATION_NOTE } : {}),
    },
  };
}

/** Verify mode, the card step: stage cards as the code names them, never as the plan does. */
function verifyCardStep(undecidedPages: number, readOn?: string, grouped = false): string {
  return (
    "Read the diff and the code, then decide the cards: accept the suggestions you agree with in bulk (decide with as: \"suggestion\"), and place the other element cards with decide too (as, name, attributes), named after the card's symbol (or its name), never copied from the plan: " +
    "a layer and type from its candidates (or the undecided.candidateLists entry its candidateList names) or hint. " +
    `Cards are only the declarations the index reports: read the diff for changes no card shows (an entry point, a file-based route, a configuration file) and stage what the code shows with model_add (sourceProvenance: "manual", and this changeset as changeset). ` +
    `Ask the user about cards you can't place, in one short list. ${readFurther(undecidedPages, readOn, grouped)}`
  );
}

function verifyLandStep(plan: { id: string; name: string }): string {
  return (
    `After verify, the plan '${plan.name}' lands (changeset_commit when the user asks), not this changeset: discard this one or keep it as a record. ` +
    `If this one landed first, the plan's adds of the same elements would be skipped, so its descriptions would not apply to them.`
  );
}

/**
 * How a `since` run knew which symbols changed: the analyzer's `detect_changes` (its seeds mark
 * the cards, its impacted callers become review hints), or git's changed lines mapped to the cards,
 * with why.
 */
interface ChangeDetection {
  method: "detect_changes" | "git-hunks";
  /** detect_changes was read from the cache, not asked of the analyzer (#1976). */
  cached?: true;
  /** Why the changed lines were mapped instead. */
  fallback?: string;
  /** What to quote in a report of a fallback whose cause isn't known (#2689). */
  evidence?: string;
  /** Changed symbols by full qualified name (detect_changes only). */
  seeds?: Set<string>;
  /** The files of the changed symbols, by qualified name (detect_changes only). */
  seedFiles?: Map<string, string>;
  /** Files the analyzer seeded whole though git places their changed lines: their cards keep the line rule. */
  lineRuleFiles?: Set<string>;
  impacted: ImpactedSymbol[];
}

/**
 * Ask the analyzer which symbols the range changed. Its answer is used only when it can be
 * trusted for this range: the analyzer has the tool and answers, the index has seen every edit
 * (an edit after the index moves lines the index doesn't know), it diffed from the same merge
 * base, and it saw every changed file git did. Otherwise the hunk mapping is used, and says why.
 * This is not a freshness check: requireFreshIndex has passed already.
 */
/** What the analyzer's detect_changes says when it can't resolve the base branch or HEAD. */
const NOT_A_COMMIT = /is not a commit/;

async function detectChangedSymbols(
  backend: AnalyzerBackend,
  projectRoot: string,
  codebaseRoot: string,
  since: string,
  changes: CodeChangesResult,
  editedSinceIndex: readonly string[],
  /** How long this call waits for detect_changes (ms). Past it the read goes on in the background and the call is resumable (#1976). */
  waitMs: number,
  /** What the cached read is valid for, and the call that continues it. */
  job: { head: string; indexVersion: string; resume: string }
): Promise<ChangeDetection | { running: DetectJob }> {
  const hunks = (fallback: string): ChangeDetection => ({ method: "git-hunks", fallback, impacted: [] });
  if (!backend.detectChanges) return hunks("the analyzer has no detect_changes");
  if (editedSinceIndex.length) {
    return hunks(`${editedSinceIndex.length} source file(s) have uncommitted edits the index hasn't seen, so its symbols' lines there are out of date`);
  }
  // The merge base git resolved in the checkout this call names, not `since` itself: the analyzer
  // runs git in a directory of its own (a worktree's refs, a fetch, can differ there, #1890), and
  // a commit id means the same in all of them.
  const options = { codebaseRoot, since: changes.base || since };
  const ask = async (): Promise<DetectedChanges> => {
    try {
      return await backend.detectChanges!(projectRoot, options);
    } catch (error) {
      // The analyzer answers "not a commit" for a ref it could resolve a minute before (#1695): once more settles it.
      if (!NOT_A_COMMIT.test(error instanceof Error ? error.message : String(error))) throw error;
      return backend.detectChanges!(projectRoot, options);
    }
  };
  const outcome = await detectChangesInBackground({
    projectRoot,
    key: { base: changes.base, head: job.head, indexVersion: job.indexVersion },
    since,
    resume: job.resume,
    ask,
    waitMs,
  });
  if (outcome.kind === "running") return { running: outcome.job };
  if (outcome.kind === "failed") {
    const failed = hunks(`detect_changes failed: ${outcome.error}`);
    return NOT_A_COMMIT.test(outcome.error) ? { ...failed, evidence: notACommitEvidence(codebaseRoot, changes.base, job.head, outcome.job.finishedAt) } : failed;
  }
  const detected = outcome.detected;
  const fromCache = outcome.cached;
  if (detected.mergeBase !== changes.base) {
    return hunks(`detect_changes diffed from ${detected.mergeBase.slice(0, 7)}, not the range's merge base ${changes.base.slice(0, 7)}`);
  }
  const seen = new Set(detected.changedFiles);
  const missed = [...changes.changed].filter((f) => !seen.has(f)).sort();
  if (missed.length) {
    return hunks(
      `detect_changes didn't see ${missed.length} changed file(s) (${missed.slice(0, 3).join(", ")}${missed.length > 3 ? ", ..." : ""}), so the index may predate them`
    );
  }
  // CBM 0.12.1 seeds every symbol of a file it can't place a hunk in (`whole_file`; a pure
  // insertion does it). Those seeds are trusted only for a file git says changed whole (new in the
  // range); every other such file's cards keep the line rule, including one git's diff gives no
  // lines for. When git's diff failed outright (hunksError) there are no lines to apply: the
  // whole-file seeds are the only signal left, so they stand.
  const lineRuleFiles = changes.hunksError
    ? new Set<string>()
    : new Set(detected.seeds.filter((s) => s.reason === "whole_file" && s.file && changes.hunks?.get(s.file) !== "all").map((s) => s.file));
  return {
    method: "detect_changes",
    ...(fromCache ? { cached: true } : {}),
    seeds: new Set(detected.seeds.map((s) => s.qualifiedName)),
    seedFiles: new Map(detected.seeds.filter((s) => s.file).map((s) => [s.qualifiedName, s.file] as const)),
    ...(lineRuleFiles.size ? { lineRuleFiles } : {}),
    impacted: detected.impacted,
  };
}

function describeDetection(d: ChangeDetection): Record<string, unknown> {
  return d.method === "detect_changes"
    ? {
        method: d.method,
        seeds: d.seeds?.size ?? 0,
        impactedCallers: d.impacted.length,
        ...(d.cached ? { cached: true } : {}),
        ...(d.lineRuleFiles?.size ? { lineRuleFiles: d.lineRuleFiles.size } : {}),
      }
    : { method: d.method, fallback: d.fallback };
}

const IMPACT_NOTE =
  "Not staged: existing elements whose code calls code this range changed (detect_changes; via is the changed symbol, " +
  "or the nearer caller, it reaches it through). Their own code didn't change; review whether each still says what its code does.";

/** The next step for impact hints: review, not stage. */
function impactStep(hints: ImpactHint[]): string[] {
  if (!hints.length) return [];
  const shown = hints.slice(0, 5).map((h) => h.id).join(", ");
  return [
    `${hints.length} existing element(s) call code this range changed (impacted: ${shown}${hints.length > 5 ? ", ..." : ""}). ` +
      "Review whether their descriptions and relationships still hold; nothing was staged for them, and model_update is only for one that is now wrong.",
  ];
}

const ON_CHANGED_FILES_LEADS_NOTE =
  "Not staged: the model's elements sourced to a file this range changed (this run's adds and deletes left out), read against the changed lines. " +
  "reading: changed (a symbol it names holds a changed line, or it names the whole file; symbols lists them), unplaced (its symbol could not be placed, so the file is the grain), " +
  "unchanged (its file changed elsewhere). Leads to read, not edits to make: most changes leave a description true.";

const USED_BY_CHANGED_NOTE =
  "Not staged: elements whose own code didn't change but that the changed code calls or runs. why: condition (a condition around the call changed; or, for a call made for what it does, an earlier if that leaves before it changed, " +
  "or its condition reads what a changed function returns, so when it happens may differ), changedLine (called, or run as a program, on a changed line). A common helper (callers: how many symbols call it) is listed last. " +
  "Leads to read: most need no edit. impacted lists the callers of changed code, linksToCheck the calls the range removed. Outside JavaScript and TypeScript only calls on changed lines are found.";

/** The most items a run answer shows of each lead list: `list:` reads the rest. */
const LEAD_ITEMS = 10;

/** The private helpers whose calls are left out (`unchanged.unmodelledCalls`): their count, the first of them, and the call that lists the rest (#2911). */
function helperCallsSection(rows: unknown[], limit: number) {
  const more = limit >= rows.length ? undefined : limit ? listCall("helperCallsLeftOut", limit) : listAllCall("helperCallsLeftOut", rows.length);
  return { total: rows.length, first: rows.slice(0, limit), ...(more ? { more } : {}) };
}

/**
 * The answer's `onChangedFiles` and `usedByChanged` (#2835, #2721): counts and the first items, or (`limit` 0) the counts and the call that
 * lists them alone. `usedByChanged` shows items only with detail: "full" (`usesLimit`): elsewhere it is its count and the call (#2911).
 */
function changedSections(
  leads: ChangedFileLead[],
  uses: ChangedUse[],
  why: { unplacedWhy?: string; notComputed?: string },
  limit: number,
  repeated: { onChangedFiles?: boolean; usedByChanged?: boolean; changeset?: string } = {},
  usesLimit = 0
): Record<string, unknown> {
  const sameAsLastRun = (name: "onChangedFiles" | "usedByChanged", total: number) => `The same ${total} element(s) as the last run of '${repeated.changeset}': list: "${name}" lists them.`;
  const countReading = (of: ChangedFileLead["reading"]) => leads.filter((l) => l.reading === of).length;
  const onChanged = { total: leads.length, changed: countReading("changed"), unplaced: countReading("unplaced"), unchanged: countReading("unchanged") };
  const condition = uses.filter((u) => u.why === "condition").length;
  const common = uses.filter((u) => u.callers !== undefined).length;
  const used = { total: uses.length, condition, changedLine: uses.length - condition, ...(common ? { commonHelpers: common } : {}) };
  const reading = (note: string, shown: number) => (shown ? { note } : {});
  return {
    ...(leads.length
      ? {
          onChangedFiles: repeated.onChangedFiles
            ? { ...onChanged, same: sameAsLastRun("onChangedFiles", leads.length) }
            : { ...capped(leads, limit, "onChangedFiles"), ...onChanged, ...(why.unplacedWhy ? { unplacedWhy: why.unplacedWhy } : {}), ...reading(ON_CHANGED_FILES_LEADS_NOTE, limit) },
        }
      : {}),
    ...(why.notComputed
      ? { usedByChanged: { notComputed: why.notComputed } }
      : uses.length
        ? { usedByChanged: repeated.usedByChanged ? { ...used, same: sameAsLastRun("usedByChanged", uses.length) } : { ...capped(uses, usesLimit, "usedByChanged"), ...used, ...reading(USED_BY_CHANGED_NOTE, usesLimit) } }
        : {}),
  };
}

/** When a file was last written (epoch ms): by an edit, committed or not, or by a checkout. Undefined when it isn't there. */
function writtenAt(codebaseRoot: string, file: string): number | undefined {
  try {
    return statSync(path.join(codebaseRoot, file)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** The JS/TS test files of a codebase that `.cbmignore` doesn't leave out: what a full run is asked to read. None, with git's reason, when git can't list them. */
function codebaseTestFiles(codebaseRoot: string, list: typeof readCodebaseFiles = readCodebaseFiles): { files: string[]; error?: string } {
  const listed = list(codebaseRoot);
  const tests = listed.files.filter((file) => isJsTestFile(file, false));
  const ignored = cbmIgnored(codebaseRoot, tests);
  return { files: tests.filter((file) => !ignored.has(file)), ...(listed.error ? { error: listed.error } : {}) };
}

/** A run's test files that could not be read or looked for, so it says which cases it may lack (#2790). */
function testFilesNotRead({ testFilesNotRead: files, testFilesUnlisted: unlisted }: ExtractionGraph): Record<string, unknown> {
  const notListed = unlisted ? `Git couldn't list the project's files (${unlisted.slice(0, 200)}), so test files the code graph holds no node for were not looked for: their test cases are not in this run.` : undefined;
  if (!files?.length) return notListed ? { testFilesNotRead: { note: notListed } } : {};
  const notReadNote = "These test files are there and could not be read (permissions, or a link out of the project): their test cases are not in this run.";
  return { testFilesNotRead: { total: files.length, files: files.slice(0, 5), ...(files.length > 5 ? { more: 'list: "testFilesNotRead" has them all.' } : {}), note: notListed ? `${notReadNote} ${notListed}` : notReadNote } };
}

/** The next step for symbols recorded as not elements that the range made reachable from other files (#2800): read, nothing staged. */
function exportedStep(left: LeftOutOfRange | null): string[] {
  if (!left?.nowExported) return [];
  return [`${left.nowExported.total} symbol(s) recorded as not elements are exported now: read each (list: "notElementsInRange", with its recorded reason), model one that is an element now, and leave the rest.`];
}

/** The next step for the leads a range's own changes give: read, not stage. It names no `usedByChanged` id unless the answer lists them (`usesListed`, #2911). */
function changedStep(leads: ChangedFileLead[], uses: ChangedUse[], usesListed: boolean): string[] {
  const changed = leads.filter((l) => l.reading === "changed");
  const firstFew = (ids: Array<{ id: string }>) => `${ids.slice(0, 3).map((i) => i.id).join(", ")}${ids.length > 3 ? ", ..." : ""}`;
  const parts = [
    ...(changed.length ? [`${changed.length} element(s) whose own code this range changed (onChangedFiles: ${firstFew(changed)})`] : []),
    ...(uses.length ? [`${uses.length} that the changed code calls or runs (${usesListed ? `usedByChanged: ${firstFew(uses)}` : 'list: "usedByChanged"'})`] : []),
  ];
  return parts.length ? [`Leads to read, nothing staged: ${parts.join(" and ")}. model_update only one that no longer says what its code does.`] : [];
}

/**
 * What staging depends on, as one string: the base model's manifest timestamp, and the extraction
 * changeset's revision token (or, before it exists, whether a changeset of its name does). Read
 * before Tier 1's network time and again before staging.
 */
async function stagingState(manager: StagingAreaManager, changesetId: string | null, name: string, baseModified: string | undefined): Promise<string> {
  const changeset = changesetId ? await manager.load(changesetId) : await manager.load(name);
  const revision = changeset ? `${changeset.id}@${changeset.status}@${changesetRevisionToken(changeset)}` : "none";
  return `${baseModified ?? ""}|${revision}`;
}

/** The next steps Tier 1's block calls for: relay the notice, the accept band, a configuration to fix. */
function tier1Steps(
  block: Tier1Block | null,
  ctx: { acceptTier1: boolean; accept: number; changeset: string; notShown?: number; uncached?: number }
): string[] {
  if (!block) return [];
  const steps: string[] = [];
  if (block.state === "misconfigured" || block.state === "no-credentials") {
    steps.push(
      `Tier 1 is ${block.state} for this checkout, so this run was Tier 0 only (tier1.reason). Tell the user; they fix it with \`dr analyzer tier1 status\` and \`dr analyzer tier1 enable\` (no tool changes tier1.json).`
    );
    return steps;
  }
  const asked = (block.sent ?? 0) + (block.failed ?? 0);
  if (asked > 0 || block.state === "capped" || block.state === "unavailable") {
    steps.push("Tell the user what tier1.notice says: who received code from this run, and this month's Tier-1 spend against the cap.");
  }
  if (ctx.acceptTier1) {
    if (block.staged) {
      steps.push(
        `${block.staged} element(s) from Tier 1's accept band were staged with their relationships as your decision; each staged change's origin says Tier 1 suggested it and you confirmed it.`
      );
    }
    const notShown = ctx.notShown ?? 0;
    const uncached = ctx.uncached ?? 0;
    if (notShown || uncached) {
      steps.push(
        `acceptTier1 stages only what an earlier run showed you, from cached answers: ${[
          ...(notShown ? [`${notShown} accept-band answer(s) weren't shown that way before (their cards now say why)`] : []),
          ...(uncached ? [`${uncached} card(s) had no cached answer`] : []),
        ].join(", and ")}. Call codebase_extract with changeset: "${ctx.changeset}" and no acceptTier1 to see Tier 1's answers, show them to the user, then call it with acceptTier1: true again.`
      );
    }
  } else if (ctx.accept > 0) {
    steps.push(
      `${ctx.accept} card(s) carry Tier 1's accept band (tier1.band "accept", listed first). They are suggestions, not decisions: read each one's code against its tier1 layer and type. ` +
        `Reject, or model_add as you judge, any you disagree with, then call codebase_extract with changeset: "${ctx.changeset}" and acceptTier1: true to take the rest as your decision, staged with their relationships (cached answers only, nothing sent). ` +
        'Cards with tier1.band "not-element" (listed last) are suggested not to be elements: read them, then reject the ones you agree with.'
    );
  }
  return steps;
}

/**
 * Verify mode with nothing to stage or decide: no as-built changeset exists, so no verify that needs one
 * (or the landed extraction `against: {base: true, extracted: true}` reads) has anything to compare with
 * (#2808). What was read is verified against the code; what wasn't, by reading.
 */
function verifyNothingSteps(plan: { id: string; name: string }, since: string, unread: boolean, nothingRead: boolean, onlyDeleted: boolean, limited: boolean): string[] {
  const changes = `changeset_brief with changeset: "${plan.id}", sections: ["changes"]`;
  const byReading =
    `say what you checked, and set the source references you confirmed with changeset_adopt_source_references, changeset: "${plan.id}" and references: [{id, sourceFile, sourceSymbol}] (no against).`;
  const found = onlyDeleted
    ? limited
      ? `This run's files of the range since ${since} were all deleted: there was no changed code of theirs to read, and the range's other files were not read`
      : `The range since ${since} only deleted files: there was no changed code to read`
    : nothingRead
    ? `Nothing was compared with the model: no symbol was read from the files the range since ${since} changed`
    : unread
      ? `Nothing this run read of the range since ${since} differs from the model (scope.notRead names the files it read nothing from)`
      : `Nothing in the range since ${since} is observable to extraction or differs from the model`;
  return [
    `${found}, so no as-built changeset was created: there is none to verify against. '${plan.name}' is still active.`,
    nothingRead
      ? `Verify by reading: read the changed files (scope.notRead, by reason) against what the plan says (${changes}), ${byReading}`
      : `${unread ? `Read the files nothing was read from (scope.notRead) against what the plan says (${changes}), and ${byReading} For the code that was read, call` : "Call"} changeset_verify with changeset: "${plan.id}" and against: {code: true}: it reads the plan against the code graph, with no as-built changeset, and lists what the graph can't see for you to check.`,
  ];
}

/** The step for a run whose cards are grouped: decide in bulk before reading any card. */
function triageStep(cards: number, anyNoElement: boolean): string {
  return (
    `${cards} cards is more than a page, so decide them by group first (undecided.groups and byKind), not one at a time: call codebase_extract with ` +
    "decide: [{where: {files, label, visibility, nested, name, ownerType}, as: \"none\" or a layer.type, reason}] and preview: true to get each item's count and a sample, " +
    "then the same with confirm: true to apply it (a where item that covers cards you were not shown is held until you confirm). Add keep: true for a decision that should hold on every later run and checkout (it is written to " +
    `documentation-robotics/${PROJECT_RULES_FILE}). ` +
    (anyNoElement ? "A group marked noElement is in a folder no model element names: ask the user whether it is product code, and decide it none by files when it is not. " : "") +
    "Read what is left with view."
  );
}

/** The call that reads the cards of a run answered in groups (#2757): the first thing next says. */
function groupedCardsStep(cards: number, pageSize: number | undefined, run: Parameters<typeof runCallArgs>[0], narrowed: { files?: string[]; part: boolean }): string {
  const view = narrowed.files?.length ? `{files: ${JSON.stringify(narrowed.files)}}` : "{}";
  // A view reads the whole record: a pass over some layers or added files grouped fewer cards than it holds.
  const what = narrowed.part && !narrowed.files?.length ? `To read the cards of the run this pass is part of (the ${cards} grouped here among them)` : `To read the ${cards} cards grouped here`;
  return `${what}, call codebase_extract with ${runCallArgs(run)}, view: ${view}${pageSize ? `, pageSize: ${pageSize}` : ""}.`;
}

/** What a preview read says it reads: a preview narrowed to part of the range is not the whole (#2826). */
function previewReadNote(stored: StoredCards): string {
  const of = stored.previewOf;
  const files = of?.files ?? stored.limitedTo?.asked;
  const layers = of?.layers ?? stored.layers;
  const narrowed = [
    ...(files?.length ? [`files: ${JSON.stringify(files)}`] : []),
    ...(layers?.length ? [`layers: ${JSON.stringify(layers)}`] : []),
    ...(of?.forAdded ? ["forAdded: true"] : []),
  ];
  const decided = of?.decided ? ", with that preview's decisions applied" : "";
  return `The last preview's cards and lists${narrowed.length ? `, made with ${narrowed.join(", ")} only` : ""}${decided}: nothing was staged or recorded.`;
}

/** The call that reads the cards a preview would leave (#2833): it stages and records nothing, as the preview did. */
function previewCardsStep(cards: number): string {
  return `To read the ${cards} card(s) it would leave, staging and recording nothing, call codebase_extract with preview: true, view: {}.`;
}

function untouchedStep(untouched: number): string {
  return (
    `The cards are the symbols the range changed. ${untouched} more symbol(s) in the changed files have no element and were not touched by the range: ` +
    "they are counted (undecided.untouched), not listed, and rules that name a type did not stage them. view: {changed: false} lists them."
  );
}

function coverageStep(c: { total: number; staged: number; candidates: number; none: number; codeChanged?: number }): string {
  return (
    `Of the ${c.total} element(s) the plan adds or updates that code can show, the as-built side has ${c.staged}: ${c.candidates} are candidates and ${c.none} have none (list: "planCoverage" lists them). ` +
    (c.codeChanged ? `${c.codeChanged} of the candidates are planned updates with no card (codeChanged): read their change. ` : "") +
    "Stage the candidates that are those elements before verifying, at the plan's granularity (one element per module, not one symbol picked to stand for a file); " +
    "a thin as-built makes verify report planned elements and their relationships as missing when they were built."
  );
}

/** Verify mode: cards whose symbol an element of the plan names, and how to stage them as built. */
function plannedStep(cards: number): string {
  return (
    `${cards} card(s) are code an element of the plan names (card.planned; view: {planned: true} lists them): they are those elements as built. ` +
    "Stage each with decide: [{card: <cardId>, as: <the planned element's layer.type>, reason}] (one call for all of them), named after the card, " +
    "so changeset_verify matches them; reject only those the build dropped."
  );
}

/**
 * How to decide what extraction only suggested (#1492): nothing was staged for links or deletes, so
 * the agent reads each suggestion's evidence against the code and accepts, in bulk, what it judges right.
 */
function suggestionSteps(s: {
  links: number;
  linkEdges: Array<{ value: string; count: number }>;
  deletes: number;
  rerun: string;
}): string[] {
  const steps: string[] = [];
  if (s.links) {
    const by = s.linkEdges.slice(0, 4).map((e) => `${e.value} ${e.count}`).join(", ");
    steps.push(
      `${s.links} relationship(s) are suggested (suggested.links; ${by}), none staged: each rests on a CBM edge, with its call sites and resolution confidence. ` +
        "Start with the confident ones (confidence 0.9 and over, or the same predicate between the same kinds of element), skim a sample against the code, " +
        `then accept in bulk as your own decision: ${s.rerun} and acceptLinks: [{edge: "CALLS", minConfidence: 0.9}] (also predicate, files, source, target, keys, all: true). ` +
        "A call is how the code runs, not what the architecture relates: a suggestion you judge wrong goes in reject: [{relationship: {source, predicate, target}, reason}] (or relationship: \"source::predicate::target\", the key a suggested link carries)."
    );
  }
  if (s.deletes) {
    steps.push(
      `${s.deletes} element(s) are suggested for deletion (candidateDeletes): code they name is gone, all of it or one location of several. Confirm in the code (moved or renamed code is not a deletion: movedTo and otherLocations say what the run saw), ` +
        `then ${s.rerun} and acceptDeletes: [{evidence: "file-deleted"}] (also files, ids, all: true).`
    );
  }
  return steps;
}

/** Why a since run's candidate deletes and codebase_verify's drift can differ: the run judges only the files the range changed. */
function outsideRangeStep(count: number, since: string, limited?: boolean): string {
  return (
    `${count} modelled element(s) are sourced to files ${limited ? `this run did not judge (left out by files, or not changed since ${since})` : `the range since ${since} did not change`}. A range run judges only the code it changed, so none of them is a candidate delete here, and that is not a finding that they are in step: ` +
    "codebase_verify (all layers) judges the whole model and lists any that drifted, for you to check in the code."
  );
}

function helpersStep(h: SharedHelpers): string {
  return (
    `${h.helpers.length} function(s) or component(s) each realize more than ${h.sharedBy} services (sharedHelpers: ${h.links} links, ${h.staging} suggested by this run). ` +
    "Ask the user whether shared helpers belong to every service that calls them; to leave one's links out, decide its relationship as none with keep: true."
  );
}

/** How to read the cards after this page: the cut's paging call when the page was cut. */
/** The files that differ between two commits of `dir`, as paths from `dir` (it may be a folder of the repository), or undefined when git can't say. */
export function filesChangedBetween(dir: string, from: string, to: string): string[] | undefined {
  try {
    const r = spawnSync("git", [...GIT_READ_CONFIG, "diff", "--name-only", "-z", "--relative", "--no-renames", from, to], { cwd: dir, stdio: "pipe", encoding: "utf-8", timeout: 10_000 });
    return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : undefined;
  } catch {
    return undefined;
  }
}

/** The `extended` answer of a reconcile run extended to a newer head (#2525). */
function extendedAnswer(extension: { since: string; from: string; to: string }): Record<string, unknown> {
  return {
    since: extension.since,
    from: extension.from.slice(0, 7),
    to: extension.to.slice(0, 7),
    note:
      `This reconcile was read at ${extension.from.slice(0, 7)} and the code is now at ${extension.to.slice(0, 7)}, so the run was extended (since: ${extension.since} is inside its range): ` +
      "it re-read its own since up to the current head, its new cards are undecided as usual, and its landing stamps the newest head it read. " +
      "Decisions whose code the new commits changed come back as check-again cards (carried).",
  };
}

/**
 * Whether a since run into a staged reconcile extends that run (#2525): the reconcile read `base..gitHead`, and the
 * `since` asked resolves to a commit inside that range (an ancestor of the head it read, at or after where it started).
 * The run then keeps its own since and re-reads it up to the new head, so commits that landed while it was decided
 * come in and its landing stamps the newest head it read. A since outside the range is another run.
 */
export function extendsReconcileRun(dir: string, run: { purpose?: string; base?: string; gitHead: string }, since: string): string | undefined {
  if (run.purpose !== "reconcile" || !run.base) return undefined;
  const git = (args: string[]) => spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd: dir, stdio: "pipe", encoding: "utf-8", timeout: 10_000 });
  const resolved = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${since}^{commit}`]);
  const commit = resolved.status === 0 ? resolved.stdout.trim() : "";
  if (!commit) return undefined;
  const inRange = git(["merge-base", "--is-ancestor", run.base, commit]).status === 0 && git(["merge-base", "--is-ancestor", commit, run.gitHead]).status === 0;
  return inRange ? commit : undefined;
}

/** Where a card's type's required attributes are: on this page, or on the card pages a grouped run points to. */
function requiredWhere(grouped: boolean): string {
  return grouped
    ? "each page of cards, from view: {}, lists them under undecided.requiredAttributes"
    : "undecided.requiredAttributes lists them; spec_type for a type it does not list";
}

function readFurther(undecidedPages: number, readOn?: string, grouped = false): string {
  if (grouped) return `view: {} lists the cards a page at a time (${undecidedPages} pages).`;
  return readOn
    ? `This page was cut to keep the response small: for the cards after it, ${readOn}.`
    : `Read further pages with page: 2 and on (${undecidedPages} in all), keeping pageSize if you passed one.`;
}

/**
 * What the agent has to decide and how to start (#1492, the founding rule): every card carries
 * evidence and, where a rule, the node mapping or Tier 1 has one, a suggestion; none is staged until
 * the agent decides. Counts are over every card of the run, true totals. `keptRules` lists what the
 * agent's own kept rules decided this run, so it re-checks them.
 */
function interpretBlock(cards: readonly UndecidedCard[], keptRules: readonly RuleReport[], total: number, suggestedUpdates = 0, notRead = false): Record<string, unknown> {
  let elements = 0;
  let notElements = 0;
  let narrowed = 0;
  let none = 0;
  let tier1Hinted = 0;
  const bySource = new Map<string, number>();
  const byRule = new Map<string, number>();
  for (const c of cards) {
    const sg = c.suggestion;
    if (!sg) {
      if (c.tier1) tier1Hinted++;
      else none++;
      continue;
    }
    if (sg.as === "none") notElements++;
    else if (sg.as === "narrow") narrowed++;
    else elements++;
    bySource.set(sg.source, (bySource.get(sg.source) ?? 0) + 1);
    byRule.set(sg.rule, (byRule.get(sg.rule) ?? 0) + 1);
  }
  const topRules = [...byRule.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return {
    rule: "You interpret the code; DR does not. Nothing here was staged, hidden or recorded as not an element for you: a suggestion is a starting point from a rule, the node mapping or Tier 1, with the rule that made it, never a decision.",
    cards: total,
    suggestions: {
      elements,
      notElements,
      narrowed,
      withoutSuggestion: none,
      // Cards with no rule suggestion that carry only Tier 1's hint (tier1.band, layer, type): a suggestion too, on the card.
      withTier1Hint: tier1Hinted,
      // Not cards: updates to elements the model already has, suggested with their evidence (suggestedUpdates).
      ...(suggestedUpdates ? { updates: suggestedUpdates } : {}),
      bySource: Object.fromEntries(bySource),
      byRule: Object.fromEntries(topRules.slice(0, 15)),
      ...(topRules.length > 15 ? { moreRules: topRules.length - 15 } : {}),
    },
    ...(keptRules.length
      ? {
          keptRules: keptRules.map((r) => ({
            rule: r.rule,
            as: r.as,
            staged: r.staged,
            notElements: r.notElements,
            ...(r.updated ? { updated: r.updated } : {}),
            // A relationship rule decides links only: they count, so it is not a rule that did nothing (#2821).
            ...(r.relationships ? { relationships: r.relationships } : {}),
            ...(r.staged + r.notElements + (r.updated ?? 0) + (r.relationships ?? 0) === 0 ? { decidedNothing: true } : {}),
          })),
          keptRulesNote: "These rules are your own earlier decisions, applied again this run. Re-check what each decided (list: \"ruleDecided\", rule: <name>) still matches the code; a rule that decided nothing may no longer match it.",
        }
      : {}),
    start: [
      "Read each card's code and evidence (signature, decorators, callers and callees, docs, cluster), then its suggestion.",
      "Accept suggestions you agree with in bulk, as your decision: decide: [{where: {suggestedBy: \"<rule>\"} or {suggestedAs: \"<layer.type>\", confidence: \"high\"} or files, as: \"suggestion\", reason}] (preview: true first, then confirm: true for what you were not shown), or one card: {card, as: \"suggestion\", reason}.",
      "A suggestion from label-default:<Label> (source label-default, confidence low) is only the node mapping's default type for every symbol of that label. A sweep never takes it, not by files, not by suggestedBy \".\", not by a type: take it on a card (card, as: \"suggestion\") or by asking for it (suggestedBy naming label-default, or confidence: low), after reading the code.",
      "Decide the rest yourself: decide with as: <layer.type> or none for a stated rule, model_add for one element, reject for one that is not.",
      "A navigation flow step is drawn in the c4-dynamic diagram only with its links: model the flow composes its step, the step navigates-to its route, and the step uses the application service it relies on or an api.operation serves the step. Not call chains behind it: runtime call chains belong to APM.",
      ...(cards.some((c) => c.sharedUse)
        ? [
            `${cards.filter((c) => c.sharedUse).length} card(s) carry sharedUse: the symbol is used from several files. Before you model it as an element each of them composes, read how the spec models a part more than one whole uses (spec_type on sharedUse.alternatives, or the model-element-pressure-test skill): one whole may compose it and the others use it, or a library element may be composed once and each user places an instance. The tool decided nothing.`,
          ]
        : []),
      ...(notRead ? ["Nothing was read from some of the changed files (scope.notRead, by reason; list: \"rangeFiles\" has every file of the range): read their diffs yourself. Nothing here says the model matches them, and they are not counted missing."] : []),
      "What a tool cannot see or confirm is yours to check in the code; it is never counted as missing.",
    ],
  };
}

/** The step for the test sketches the run left unjudged because their file still quotes the title (#2600). */
function sketchesToCheckStep(count: number): string {
  return (
    `Check sketchesToCheck (${count} test case sketch${count === 1 ? "" : "es"} not judged: the file still quotes the title, but no test the reader found has it). ` +
    "They are not candidate deletes and not drift: read each file, and model_delete the sketch only if its test is gone."
  );
}

function nextSteps(
  changeset: { id: string; name: string },
  previous: { id: string; name: string } | null,
  undecidedPages: number,
  plan: Pick<ElementPlan, "candidateDeletes" | "sketchesToCheck" | "outsideRange" | "retyped"> & { limited?: boolean },
  changedCards = 0,
  since?: string,
  readOn?: string,
  grouped = false,
  /** When the as-built changeset is not active: the changeset that is (#1761, #2472), null when none. */
  stillActive?: { id: string; name: string } | null
): string[] {
  const steps = [
    stillActive === undefined
      ? `The as-built changeset '${changeset.name}' is active: model_add, model_update, model_delete and relationship_add stage into it. Nothing reaches the base model until the user lands it.`
      : `'${changeset.name}' was staged into and is not active${stillActive ? `: '${stillActive.name}' (${stillActive.id}) still is` : " (none is)"}. ` +
        `decide, acceptLinks and acceptDeletes stage into it by name. To stage by hand into it, pass changeset: "${changeset.id}" to model_add, model_update, model_delete and relationship_add; without it they stage into the active changeset. Nothing reaches the base model until the user lands it.`,
  ];
  if (changedCards > 0) {
    steps.push(
      `${changedCards} card(s) have changedInRange: their lines are new or changed in the range, so they come first. The rest are symbols in the same files that the range didn't touch.`
    );
  }
  // A since run with a plan active before it is the verify workflow: this changeset is the
  // as-built side the plan is checked against, not a change to land.
  const verify = !!since && !!previous;
  const rerun = `codebase_extract again with changeset: "${changeset.name}"${since ? `, since: "${since}"` : ""}`;
  if (undecidedPages > 0) {
    steps.push(
      verify
        ? verifyCardStep(undecidedPages, readOn, grouped)
        : "Decide the undecided cards (interpret says how to start). Read each card's code and its suggestion, if it has one; accept the suggestions you agree with in bulk, as your decision, with decide: [{where: {suggestedBy, suggestedAs, confidence or files}, as: \"suggestion\", reason}] (preview: true first, then confirm: true for what you were not shown). For each other card that is a model element, call model_add with a layer and type from its candidates " +
            `(the undecided.candidateLists entry its candidateList names, or its hint), the attributes that type requires (${requiredWhere(grouped)}), a name (the card's name when it has one), sourceFile = file, sourceSymbol = symbol and sourceProvenance: "extracted". ` +
            readFurther(undecidedPages, readOn, grouped),
      "For cards that are not elements, call codebase_extract with reject: [{card: cardId, reason}] so later runs leave them out.",
      verify
        ? `Call ${rerun} for their relationships.`
        : `Then call ${rerun} (it keeps that run's since and layers; on a large range add forAdded: true to read only your elements' files). It finds your elements by their source reference and suggests the relationships the edge mapping gives them (suggested.links, each with its evidence): read them, then accept the ones you judge right with acceptLinks.`
    );
  }
  if (plan.candidateDeletes.length) {
    steps.push(
      "Check candidateDeletes (suggested deletions, each with its evidence: nothing was deleted): read the code, then acceptDeletes for the ones whose code is really gone, or model_delete one (replacedBy names the element staged for a renamed file; replacedByRoute names the route in the code that is a retired route with segments added, scope parameters for one: if it is the same operation, move the old element's relationships onto the element for it before deleting, or the delete drops them). " +
        "reference-never-matched means the start of the range doesn't show the reference either (its detail says why), so fix or delete the element without blaming the range."
    );
  }
  if (plan.sketchesToCheck.length) steps.push(sketchesToCheckStep(plan.sketchesToCheck.length));
  if (since && plan.outsideRange > 0) steps.push(outsideRangeStep(plan.outsideRange, since, plan.limited));
  if (plan.retyped.length) {
    steps.push("retyped lists elements whose type a rule now suggests differently. Leave them unless you read the code and the suggestion is right; changing a type means adding the new element and deleting the old.");
  }
  if (verify) {
    steps.push(
      `Then call changeset_verify with changeset: "${previous!.id}" and against: {changeset: "${changeset.id}"}.`,
      verifyLandStep(previous!)
    );
    return steps;
  }
  steps.push(
    "Cards are only the declarations the index reports: read the code for what none shows (entry points, file-based routes, configuration, schemas held in constants) and model_add it with its sourceFile, then say what you checked, added and couldn't settle."
  );
  steps.push("Call changeset_brief to see what the changeset covers and its gaps, then review_open and give the user the link.");
  steps.push(
    previous
      ? `To check the plan '${previous.name}' against this build, call changeset_verify with changeset: "${previous.id}" and against: {changeset: "${changeset.id}"}.`
      : "The user lands the changeset with changeset_commit when they ask, or in the viewer."
  );
  return steps;
}

/**
 * Next steps for a run that staged nothing but left cards or candidate deletes: no changeset was
 * made, so the agent makes one before staging anything for them.
 */
function pendingSteps(
  name: string,
  previous: { id: string; name: string } | null,
  activeNow: { id: string; name: string } | null,
  /** Whether intent makes the changeset before anything is staged: a bootstrap or a reconcile. */
  reconciling: boolean,
  undecidedPages: number,
  plan: Pick<ElementPlan, "candidateDeletes" | "sketchesToCheck" | "outsideRange"> & { limited?: boolean },
  changedCards: number,
  since?: string,
  readOn?: string,
  grouped = false
): string[] {
  // A since run with a plan is the verify workflow: the changeset to make is the as-built side.
  const verify = !!since && !!previous;
  const steps = [
    `Nothing was staged, so no ${verify ? "as-built " : ""}changeset was made${activeNow ? ` and '${activeNow.name}' is still active` : ""}. Next: ${nextStepToStage(name, since, reconciling)}`,
  ];
  if (changedCards > 0) {
    steps.push(`${changedCards} card(s) have changedInRange: their lines are new or changed in the range, so they come first. The rest are symbols in the same files that the range didn't touch.`);
  }
  if (undecidedPages > 0) {
    steps.push(
      verify
        ? verifyCardStep(undecidedPages, readOn, grouped)
        : `For each card that is a model element, call model_add (into that changeset) with a layer and type from its candidates (the undecided.candidateLists entry its candidateList names, or its hint), the attributes that type requires (${requiredWhere(grouped)}), ` +
            `a name (the card's name when it has one), sourceFile = file, sourceSymbol = symbol and sourceProvenance: "extracted". ${readFurther(undecidedPages, readOn, grouped)}`,
      "For cards that are not elements, call codebase_extract with reject: [{card: cardId, reason}] so later runs leave them out; that needs no changeset.",
      verify
        ? `Call codebase_extract again with changeset: "${name}", since: "${since}" for their relationships.`
        : `After adding elements, call codebase_extract with changeset: "${name}"${since ? `, since: "${since}"` : ""}: it keeps this run's since and layers, and suggests the relationships the edge mapping gives them (suggested.links, each with its evidence) for you to accept with acceptLinks.`
    );
  }
  if (plan.candidateDeletes.length) {
    steps.push(
      "Check candidateDeletes (suggested deletions, each with its evidence: nothing was deleted): read the code, then acceptDeletes (into that changeset) for the ones whose code is really gone, or model_delete one. " +
        "reference-never-matched means the start of the range doesn't show the reference either (its detail says why)."
    );
  }
  if (plan.sketchesToCheck.length) steps.push(sketchesToCheckStep(plan.sketchesToCheck.length));
  if (since && plan.outsideRange > 0) steps.push(outsideRangeStep(plan.outsideRange, since, plan.limited));
  if (verify) {
    steps.push(
      `Then call changeset_verify with changeset: "${previous!.id}" and against: {changeset: "${name}"}.`,
      verifyLandStep(previous!),
      `If no card is an element and nothing is deleted, there is no as-built changeset to verify against: call changeset_verify with changeset: "${previous!.id}" and against: {code: true} instead, which reads the plan against the code and lists what it can't see for you to check.`
    );
    return steps;
  }
  steps.push("If none of these need modelling now, there is nothing to land and nothing to clean up. Cards are only the declarations the index reports, so read the code for what none shows before you call it done.");
  return steps;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/** The answer of a since run whose detect_changes read outlasted the call: nothing staged, the read goes on, and the next call (#1976). */
function resumableAnswer(job: DetectJob, since: string, resumeCall: string, seconds: number, changedFiles: number): Record<string, unknown> {
  const wait = "codebase_extract with status: true and wait: 30";
  return {
    resumable: true,
    nothingStaged: true,
    since,
    detect: { job, changedFiles, cached: false },
    interpret:
      `The run is not lost and nothing was staged. Reading which symbols the range since ${since} changed (detect_changes, ${changedFiles} changed file(s)) takes longer than this call's share of its budget (${seconds} s in), ` +
      `so it continues in the background (job ${job.id}) and its result is kept on disk for this range, head and index: every later call over the range reads it without paying for it again, however you narrow it. ` +
      `Next: call ${wait} until job.state is done (failed says why; a run then reads the changed lines instead), then repeat this call: ${resumeCall}. ` +
      "That call reads the cached result and has its whole budget for the run.",
    next: [`${wait} until job.state is done`, `then: ${resumeCall}`],
  };
}

/** The answer of a status call: the last detect_changes job, and the call that continues it. */
function detectStatusAnswer(job: DetectJob | null, cached: boolean): Record<string, unknown> {
  const wait = "codebase_extract with status: true and wait: 30";
  const interpret = !job
    ? "No detect_changes job has run for this project. A since run starts one when detect_changes outlasts its call, and says so (resumable: true)."
    : job.state === "running"
      ? `detect_changes for the range since ${job.since} is still running in the background (job ${job.id}, started ${job.startedAt}). Call ${wait} again until job.state is done, then repeat the run: ${job.resume}.`
      : job.state === "done"
        ? `detect_changes for the range since ${job.since} is done and ${cached ? "cached" : "no longer cached (the index or HEAD may have moved)"}. ${cached ? `Repeat the run: ${job.resume}. It reads the cached result.` : "A since run asks the analyzer again."}`
        : `The detect_changes job failed: ${job.error ?? "unknown error"}. A since run now starts a new job, or, if asked again within the call, reads the changed lines instead (the answer says so). Repeat the run: ${job.resume}.`;
  return { status: true, job, cached, interpret };
}

const DEFAULT_BUDGET_MS = 100_000;
const NARROW = "Narrow the run with layers, or with since (a git ref), and call codebase_extract again";

interface RerunNarrowing {
  /** The files (or patterns, for a since run) this re-run is limited to. */
  files: Set<string>;
  /** What narrowed it, for the answer. */
  by: string[];
}

/**
 * What a re-run into an extraction changeset narrows to: the files the call names and, with forAdded, the
 * source files of the elements added since the run (those the run itself did not stage). Null when the call narrows
 * nothing by files (a narrower layers alone narrows the planning, not the files read).
 */
function narrowRerun(input: {
  files?: string[];
  forAdded: boolean;
  layers?: string[];
  recordLayers?: string[];
  stagedIds: ReadonlySet<string>;
  elements: Iterable<{ id: string; status?: string; alreadyInBase?: boolean; layer: string; sourceReference?: { locations?: Array<{ file?: string }> } }>;
}): RerunNarrowing | null {
  if (!input.files?.length && !input.forAdded) return null;
  const files = new Set<string>();
  const by: string[] = [];
  for (const f of input.files ?? []) files.add(f.replace(/\\/g, "/").replace(/^\.\//, ""));
  if (input.files?.length) by.push("files");
  if (input.forAdded) {
    by.push("forAdded");
    for (const e of input.elements) {
      if (e.status !== "added" || e.alreadyInBase || input.stagedIds.has(e.id) || (input.layers && !input.layers.includes(e.layer))) continue;
      for (const l of e.sourceReference?.locations ?? []) {
        const file = l.file?.replace(/\\/g, "/").replace(/^\.\//, "");
        if (file) files.add(file);
      }
    }
  }
  return { files, by };
}

/**
 * The error for a run that ran past its budget: how far it got, what scope it was reading (true totals), and the
 * exact calls that continue. Nothing was staged, and it says so; it never reports a partial run as a whole one.
 */
function budgetError(o: {
  seconds: number;
  gotThrough: string;
  scope: string;
  changeset?: string;
  rerun: boolean;
  since?: string;
  layers?: string[];
  runLayers?: string[];
  /** What the failed call already narrowed by: not offered again. */
  used?: { forAdded?: boolean; files?: boolean };
  /** The run is limited by files: a new run's call keeps them. */
  limited?: boolean;
  /** The range's detect_changes read finished before the budget ran out: its result is cached, so the same call doesn't ask the analyzer again (#2397). */
  detectKept?: { symbols: number };
}): CLIError {
  const call = (extra: string) => `codebase_extract with ${[o.changeset ? `changeset: "${o.changeset}"` : "", extra].filter(Boolean).join(", ")}`;
  const options: string[] = [];
  if (o.rerun && o.changeset) {
    if (!o.used?.forAdded) options.push(`${call("forAdded: true")} (only the source files of elements you added since the run: the pass for their suggested links)`);
    const layers = o.layers ?? o.runLayers;
    if (!(o.layers && o.layers.length === 1)) {
      options.push(
        layers?.length
          ? `${call(`layers: ["${layers[0]}"]`)}, then the next layer (this pass's layers: ${layers.join(", ")}; the changeset keeps its run's layers)`
          : `${call('layers: ["<layer>"]')} for one layer at a time (any of the run's layers)`
      );
    }
    if (!o.used?.files) options.push(`${call(o.since ? 'files: ["<folder>/"]' : 'files: ["<exact file>"]')} for ${o.since ? "one folder or file of the run's range" : "one file"} at a time`);
  } else {
    options.push(`${call(`layers: ["<layer>"]`)}${o.since ? `, since: "${o.since}"` : ""}${o.limited ? " and the same files" : ""} for one layer at a time`);
    options.push(`${call(`since: "<a nearer ref>"`)} for a shorter range`);
  }
  return new CLIError(
    `codebase_extract ran past its ${o.seconds} s budget ${o.gotThrough}; no card or change was staged (a reject or decide item you sent may already be recorded). It was reading ${o.scope}.` +
      (o.detectKept
        ? ` Its detect_changes read (${o.detectKept.symbols} changed symbol(s)) finished and is kept for this range, HEAD and index: the same call reads it from the cache and spends the whole budget on the rest.`
        : ""),
    ErrorCategory.USER,
    [`${NARROW}. Exact calls: ${options.join("; or ")}`]
  );
}

/** What budgetError says of a detect_changes read that finished: its result is cached (#2397). */
function detectKeptOf(detection: ChangeDetection | null): { detectKept?: { symbols: number } } {
  return detection?.method === "detect_changes" ? { detectKept: { symbols: detection.seeds?.size ?? 0 } } : {};
}

function sameLayers(a: string[] | null, b: string[] | null): boolean {
  return JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
}

/** Drop the cards files of changesets that are neither staged nor kept as a record after their plan landed (#2904). */
async function pruneCardFiles(projectRoot: string, manager: StagingAreaManager): Promise<void> {
  const dir = extractDir(projectRoot);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const held = new Map((await manager.listMetadata()).filter((c) => c.status === "staged" || c.status === "recorded").map((c) => [c.id, c.status]));
  for (const entry of entries) {
    if (!entry.endsWith(".json") || KEEP_FILES.has(entry)) continue;
    const file = path.join(dir, entry);
    const stored = await readJson<StoredCards>(file);
    const status = stored ? held.get(stored.changesetId) : undefined;
    if (!status) await rm(file, { force: true });
    // A landed record is only read: its saved run, which holds source text and which no call reads, is let go (pruneRuns).
    else if (status === "recorded" && stored!.run) await atomicWrite(file, JSON.stringify({ ...stored, run: undefined }));
  }
}

/**
 * Before waiting cards (pending.json) are removed as stale or replaced by another run's: when the
 * agent has created their changeset, it gets a record of its own, without the cards (they were
 * read at another commit, or belong to the run that replaced them). The record is what keeps the
 * changeset extraction's: landing it is an as-built landing, which stamps the manifest's
 * `reconciled` block (core/reconciliation.ts), and changeset_verify and changeset_commit tell it
 * from a plan by it.
 */
async function keepPendingAsRecord(projectRoot: string, manager: StagingAreaManager, waiting: StoredCards): Promise<void> {
  if (!waiting.changesetName) return;
  const named = await manager.resolve(waiting.changesetName).catch(noneWhenShared);
  if (named?.status !== "staged" || !named.id || existsSync(cardsPath(projectRoot, named.id))) return;
  const record: StoredCards = {
    changesetId: named.id,
    changesetName: named.name,
    gitHead: waiting.gitHead,
    since: waiting.since ?? null,
    ...(waiting.base ? { base: waiting.base } : {}),
    layers: waiting.layers ?? null,
    ...(waiting.limitedTo ? { limitedTo: waiting.limitedTo } : {}),
    baseModified: waiting.baseModified,
    ...(waiting.run ? { run: waiting.run } : {}),
    previousActive: waiting.previousActive,
    ...(waiting.purpose ? { purpose: waiting.purpose } : {}),
    ...(waiting.verifies ? { verifies: waiting.verifies } : {}),
    createdAt: waiting.createdAt,
    cards: [],
    staged: [],
  };
  await writeCardsRecord(projectRoot, named.id, record);
  await declareExtractionPurpose(projectRoot, manager, named, record);
}

/**
 * Declares a changeset with an extraction record extraction's, by the record's run (a verification
 * record, a reconcile or a bootstrap: extractionPurpose), unless it already declares one of those.
 * A changeset created for waiting cards declared it at creation (creationPurpose); this covers one
 * made otherwise, or before purposes were declared, that a run stages into.
 */
async function declareExtractionPurpose(
  rootPath: string,
  manager: StagingAreaManager,
  changeset: Changeset,
  record: Pick<StoredCards, "since" | "gitHead" | "previousActive" | "purpose" | "verifies" | "limitedTo">
): Promise<void> {
  const limitedTo = record.limitedTo?.files;
  if (changeset.purpose && EXTRACTION_PURPOSES.has(changeset.purpose)) {
    // A re-run read the code at a newer head: the record says so, as an extended reconcile's does (#2551).
    const scope = changeset.scope;
    const moved = !!scope?.since && !!record.gitHead && scope.since === record.since && scope.codeCommit !== record.gitHead;
    // A verification record made with no plan known says which it verifies once a run knows it (#2667).
    const verifies = changeset.verifies ?? (changeset.purpose === "verification" ? record.verifies : undefined);
    // So do the files a limited run read, which a newer head can change (#2444).
    const relimited = !!scope && !!limitedTo && !sameLimit(scope.limitedTo, limitedTo);
    if (moved || relimited || verifies !== changeset.verifies) {
      const declaration = { purpose: changeset.purpose, ...(verifies ? { verifies } : {}), ...(scope ? { scope: { ...scope, ...(moved ? { codeCommit: record.gitHead } : {}), ...(limitedTo ? { limitedTo } : {}) } } : {}) };
      await manager.declarePurpose(changeset.id!, declaration);
      Object.assign(changeset, { verifies, scope: declaration.scope });
    }
    return;
  }
  const declared = record.purpose && EXTRACTION_PURPOSES.has(record.purpose) ? readPurpose({ purpose: record.purpose, verifies: record.verifies, scope: record.since ? { since: record.since, codeCommit: record.gitHead, limitedTo } : undefined }) : undefined;
  const declaration = extractionPurpose({ ...record, declared });
  await manager.declarePurpose(changeset.id!, declaration);
  if (isRecordPurpose(declaration.purpose)) await ignoreRecordBaseIndex(rootPath, changeset.id!);
  Object.assign(changeset, { purpose: declaration.purpose, verifies: declaration.verifies, scope: declaration.scope });
}

/** The purpose fields a run's record keeps (StoredCards.purpose, .verifies); none for a run with no since. */
function recordedPurpose(decision: ExtractionPurposeDecision | undefined): Pick<StoredCards, "purpose" | "verifies"> {
  if (!decision) return {};
  return { purpose: decision.declaration.purpose, ...(decision.declaration.verifies ? { verifies: decision.declaration.verifies } : {}) };
}

/**
 * How a run that staged nothing gets a changeset to stage into (#2050): the decision that stages first makes it (#2284), or changeset_create
 * with the run's name (the waiting cards give it the run's purpose); a bootstrap or a reconcile is also made by its intent. A plan the
 * agent already has is never that changeset: it is `plan`.
 */
function nextStepToStage(name: string, since: string | null | undefined, reconciling: boolean): string {
  return (
    `call codebase_extract again with ${runCallArgs({ changeset: name, since })} and your decisions (decide, acceptLinks, acceptDeletes): the first that stages makes the as-built changeset. ` +
    (reconciling ? `With intent: "<what this extraction is for>" the call makes it before that. ` : "") +
    `To model_add first, make it with changeset_create and name: "${name}" (it becomes active: changeset_activate your plan after). Your plan is never that changeset: name it in plan, with since.`
  );
}

/** Whether intent makes a run's changeset with nothing staged: a bootstrap or a reconcile lands as it is, an empty verification record says nothing (#2284). */
function makesOnIntent(run: Pick<StoredCards, "since" | "purpose"> | undefined): boolean {
  return RECONCILING_PURPOSES.includes(run?.purpose ?? (run?.since ? "verification" : "bootstrap"));
}

/** What codebase_extract adds to the shared stale-base warning: its next call is a new run. */
const NEW_RUN_NOTE = "a new run, so its default changeset name is made from that base";

/**
 * The `pending` line of a read that finds a run's record but no changeset (the run staged nothing). A run that left no cards, links
 * or updates says so in one line: nothing was staged, no changeset was made, and its lists are empty (#2054).
 */
function noChangesetYet(name: string, record?: Pick<StoredCards, "cards" | "lists" | "since" | "purpose">): string {
  // The account of the range's files is no list of things to decide: a run that left only that left nothing.
  const lists = Object.keys(record?.lists ?? {});
  if (record && !record.cards.length && !lists.some((list) => list !== "rangeFiles")) {
    return `The run '${name}' staged nothing and left nothing to decide, so no changeset was made and every ${lists.length ? "other list than rangeFiles" : "list of it"} is empty (total 0). Next: ${nextStepToStage(name, record.since, makesOnIntent(record))}`;
  }
  return `No changeset yet: the run that read these cards staged nothing. Next: ${nextStepToStage(name, record?.since, makesOnIntent(record))}`;
}

/**
 * What a read that found no record says to do (#2054, #2073): what record there is (a preview's, a waiting run's, the last run's, under which
 * name), and the call that reads it, or the one that makes a run to read.
 */
async function noRecordHints(projectRoot: string, name: string, changesetExists: boolean, gaveIntent = false, named = true): Promise<string[]> {
  const dir = extractDir(projectRoot);
  const hints: string[] = [];
  const preview = await readJson<StoredCards>(path.join(dir, PREVIEW_FILE));
  if (preview)
    hints.push(
      `A preview's cards and lists are read with preview: true: call codebase_extract with preview: true and the same view or list (the last preview was of '${preview.changesetName}')`
    );
  for (const file of [PENDING_FILE, LAST_RUN_FILE]) {
    const record = await readJson<StoredCards>(path.join(dir, file));
    if (record?.changesetName && record.changesetName !== name) {
      hints.push(
        gaveIntent
          ? // The call named a changeset that no run left cards for and gave its intent (#2509): a read makes a changeset only under the name of the run that left the cards.
            `The last run that staged nothing was '${record.changesetName}' (read at ${record.gitHead.slice(0, 7)}): ${makesOnIntent(record) ? `a view or list makes the changeset only under that run's name, so call codebase_extract with changeset: "${record.changesetName}", the intent and the same view or list` : `call codebase_extract with changeset: "${record.changesetName}" and the same view or list to read its cards; a verification record is made by the decision that stages into it first`}`
          : `The last run that staged nothing was '${record.changesetName}' (read at ${record.gitHead.slice(0, 7)}): call codebase_extract with changeset: "${record.changesetName}" and the same view or list to read it, or with no changeset`
      );
    }
  }
  // A read that names no changeset, in a checkout where no run has left a record: the exact calls that make one (#2581).
  if (!named && !changesetExists && !hints.length) {
    return [
      "To read the whole code, call codebase_extract with no page, view or list: it runs, and makes a changeset only when it stages something or when you pass intent",
      'To read what a change built, call codebase_extract with since: "main" (the ref the work started from; also layers, to narrow it)',
      "Then repeat this call to read the run's lists",
    ];
  }
  hints.push(
    changesetExists
      ? `Changeset '${name}' holds no extraction run: call codebase_extract with a new changeset name (and intent), or with plan: "${name}" and since when '${name}' is a plan, to run one`
      : gaveIntent
        ? `Nothing has been read or created under '${name}', and a view or list reads a run's cards without making one under a new name: to make '${name}' with this intent, call codebase_extract with changeset: "${name}", the intent and the run's arguments (since, layers), without page, view or list`
        : `Nothing has been read or created under '${name}': call codebase_extract with changeset: "${name}", without page, view or list, to run it (add since and layers for a range; it makes a changeset only when it stages something, or when you pass intent)`
  );
  return hints;
}

/**
 * The other run records a read that succeeded did not read, in one line, each with the call that reads it (#2483): a view or list with no
 * changeset reads the newest of the waiting cards and the last run's record, and says nothing of an older run's waiting cards (a newer run
 * that staged nothing took their place under another name) or of a newer preview, which only preview: true reads. Reads and changes nothing.
 * Undefined when there is no other record, or the call named its changeset (it asked for that record).
 */
async function otherRecordsNote(projectRoot: string, read: Pick<StoredCards, "changesetName" | "createdAt">, previewRead: boolean): Promise<string | undefined> {
  if (previewRead) return undefined;
  const dir = extractDir(projectRoot);
  const parts: string[] = [];
  const age = (r: Pick<StoredCards, "createdAt">) => (r.createdAt > read.createdAt ? "newer" : "older");
  const waiting = await readJson<StoredCards>(path.join(dir, PENDING_FILE));
  const last = await readJson<StoredCards>(path.join(dir, LAST_RUN_FILE));
  for (const [what, record] of [["the waiting cards of", waiting], ["the last run that left nothing waiting,", last]] as const) {
    if (!record?.changesetName || record.changesetName === read.changesetName) continue;
    parts.push(`${what} '${record.changesetName}' (an ${age(record)} run, read at ${record.gitHead.slice(0, 7)}): call codebase_extract with changeset: "${record.changesetName}" and the same view or list`);
  }
  const preview = await readJson<StoredCards>(path.join(dir, PREVIEW_FILE));
  if (preview && preview.createdAt > read.createdAt) {
    parts.push(`a newer preview of '${preview.changesetName}' (nothing staged): call codebase_extract with preview: true and the same view or list`);
  }
  return parts.length ? `This read is the record of '${read.changesetName}'. Others here: ${parts.join("; ")}.` : undefined;
}

/**
 * What to do when a call asks for another purpose than the changeset it names has (#1685): the purpose
 * is decided once, when the changeset is made, and no call changes it afterwards.
 */
function purposeFixedHint(changesetName: string, held: ChangesetPurpose, asked: string): string {
  return (
    `A changeset's purpose is fixed when it is made: '${changesetName}' is a ${held} and purpose: ${asked} does not change it. ` +
    `To get a ${asked}, call again with purpose: "${asked}" and since, into another changeset name (the run's cards are read again); ` +
    (asked === "reconcile" ? "or give the since that is the commit the model was last reconciled with (project_status codeDrift.reconciledBy.codeCommit). " : "") +
    `Discard '${changesetName}' with changeset_discard if you no longer need it`
  );
}

/**
 * The refusal when `changeset` names a staged changeset that is not an as-built record (a plan, mostly): codebase_extract would declare it
 * an extraction's and drop what it plans from what can land (#2050). Names what to pass instead.
 */
function planAsBuiltRefusal(changeset: Changeset, since: string | undefined): CLIError {
  const held = changeset.purpose ?? "plan";
  const staged = changeset.changes?.length ?? 0;
  const stagedNote = staged ? ` with ${staged} staged change(s)` : "";
  const asBuiltName = since ? "<a new changeset name>" : "<a changeset name that does not exist yet>";
  return new CLIError(
    `'${changeset.name}' is a ${held}${stagedNote}: codebase_extract stages the as-built record, and staging into it would change its purpose and drop what it plans from what can land. Nothing was read, staged or created`,
    ErrorCategory.USER,
    [
      since
        ? `To verify '${changeset.name}' against the code, pass plan: "${changeset.name}" with since, and changeset: ${asBuiltName} (or leave changeset out for the default name)`
        : `To extract into a new as-built changeset, pass changeset: ${asBuiltName} (or leave changeset out), and intent`,
      "To stage into this plan itself, use model_add and relationship_add: extraction suggests, and what you add by hand carries sourceFile and sourceSymbol",
    ]
  );
}

// ---------------------------------------------------------------------------
// Folders to ignore, and long ranges
// ---------------------------------------------------------------------------

/** At least this many undecided cards before folders are suggested for .cbmignore. */
const IGNORE_HINT_MIN_CARDS = 20;
/** "A few folders". */
const IGNORE_HINT_MAX_FOLDERS = 3;

interface IgnoreCandidates {
  folders: Array<{ folder: string; cards: number }>;
  /** Cards in those folders. */
  cards: number;
  /** Undecided cards in all. */
  of: number;
}

/**
 * The few folders that hold most of the undecided cards and no file a model element names (the
 * outermost such folder of each card), when together they hold more than half of them. Null when
 * the cards are few, the model names no file to tell product code by, or no few folders hold most.
 */
function ignoreCandidates(cards: UndecidedCard[], referenced: Set<string>): IgnoreCandidates | null {
  if (cards.length < IGNORE_HINT_MIN_CARDS || !referenced.size) return null;
  const referencedDirs = new Set<string>();
  for (const f of referenced) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) referencedDirs.add(parts.slice(0, i).join("/"));
  }
  const counts = new Map<string, number>();
  for (const c of cards) {
    const parts = normFile(c.file)?.split("/") ?? [];
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (referencedDirs.has(dir)) continue;
      counts.set(dir, (counts.get(dir) ?? 0) + 1);
      break;
    }
  }
  const floor = Math.max(5, Math.ceil(cards.length * 0.05));
  const top = [...counts]
    .filter(([, n]) => n >= floor)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, IGNORE_HINT_MAX_FOLDERS);
  const covered = top.reduce((sum, [, n]) => sum + n, 0);
  if (!top.length || covered * 2 <= cards.length) return null;
  return { folders: top.map(([folder, n]) => ({ folder: `${folder}/`, cards: n })), cards: covered, of: cards.length };
}

function ignoreStep(c: IgnoreCandidates): string {
  const list = c.folders.map((f) => `${f.folder} (${f.cards})`).join(", ");
  const lines = c.folders.map((f) => `/${f.folder}`).join(", ");
  return (
    `${c.cards} of the ${c.of} undecided cards are in folders no model element names: ${list}. If they aren't product code (ask the user when unsure), ` +
    `add them to .cbmignore at the codebase root (${lines}; gitignore syntax) so they aren't indexed, and have the user commit it ` +
    "(git add -f .cbmignore: DR's local exclude hides it until it is tracked, and an uncommitted line reaches no other checkout or clone), " +
    `re-index with codebase_index and call codebase_extract again; or record their cards with reject: [{files: "${c.folders[0].folder}**", reason}].`
  );
}

/** A since range this long, in commits or in undecided cards, gets a notice and narrower options. */
const LONG_RANGE_COMMITS = 50;
const LONG_RANGE_CARDS = 200;

interface RangeReport {
  /** Commits in the range (absent when git couldn't say). */
  commits?: number;
  changedFiles: number;
  cards: number;
  long: boolean;
  /** Shorter ranges, nearest first, with the cards of this run in the files each changes. */
  narrower: Array<{ since: string; commitsBack: number; estimatedCards: number }>;
}

function describeRange(size: RangeSize | null, changedFiles: number, cards: UndecidedCard[]): RangeReport {
  const narrower = (size?.steps ?? [])
    .map((s) => ({
      since: s.ref.slice(0, 12),
      commitsBack: s.commitsBack,
      estimatedCards: cards.filter((c) => {
        const file = normFile(c.file);
        return !!file && s.files.has(file);
      }).length,
    }))
    .filter((n) => n.estimatedCards < cards.length);
  return {
    ...(size ? { commits: size.commits } : {}),
    changedFiles,
    cards: cards.length,
    long: (size?.commits ?? 0) > LONG_RANGE_COMMITS || cards.length > LONG_RANGE_CARDS,
    narrower,
  };
}

/** Next steps with the range and folder hints right after the first (which says what is active), before the cards are worked through. */
function withCardHints(steps: string[], hints: string[]): string[] {
  return hints.length ? [...steps.slice(0, 1), ...hints, ...steps.slice(1)] : steps;
}

function rangeStep(r: RangeReport, since: string): string {
  const reach = r.commits !== undefined ? `since ${since} reaches back ${r.commits} commit(s)` : `since ${since}`;
  const options = r.narrower.map((n) => `since: "${n.since}" (the last ${n.commitsBack} commits, about ${n.estimatedCards} cards)`).join("; ");
  return (
    `The range ${reach} and changes ${r.changedFiles} file(s), for ${r.cards} undecided card(s). Before working through them, check with the user that ` +
    "they meant all of it" +
    (options
      ? `. Narrower: ${options}. codebase_extract with preview: true and that since counts one without staging; a run with another since needs another changeset name.`
      : ", or narrow the run with layers.")
  );
}

/**
 * Whether a call indexes first (#1347), the one place that decides it: a run does, and so does a
 * first-page view (#1867, #1879: its cards are never read at an older commit; on a fresh index it
 * starts nothing and reads the record), unless autoIndex is false. A call planned from a saved run reads no index and never asks this (#2670). A preview never does, since it
 * changes nothing and an index run writes .dr/ (and may write .cbmignore); a later page or a list
 * reads the last run's record read-only; a call that only rejects or clears decisions records them.
 * A preview or reject-only call is refused on an index stale as a whole (or missing) and answers on one stale in only some files (#2603); a list or later page reads the record (readsRecordOnly, #2538). A batch file may hold decide items, so a call with
 * one counts as a run. decide with view is a run that answers with the view's page of the cards
 * left (#1350), so it indexes first like any run.
 * (If indexing gets more expensive, reconsider whether a view should index; the maintainer chose
 * this for correctness over cost.)
 */
export function indexesFirst(args: CodebaseExtractArgs): boolean {
  if (args.autoIndex === false || args.preview === true || args.list !== undefined) return false;
  const mayDecide = !!args.decide?.length || !!args.file;
  if (args.view !== undefined) return mayDecide || !pastFirst(args);
  if ((args.page ?? 1) > 1) return false;
  return !(!mayDecide && (!!args.reject?.length || args.clearRejected !== undefined));
}

/**
 * Whether a call only reads the record a run wrote (#2538): a list, or a later page, that decides, accepts, rejects and previews nothing.
 * It reads no code graph, so a stale index doesn't refuse it: it reads the record, says the code moved (its `stale` block), and names the
 * run call that reads the code as it is now.
 */
export function readsRecordOnly(args: CodebaseExtractArgs): boolean {
  if (args.preview === true || args.decide?.length || args.file || args.reject?.length || args.clearRejected !== undefined) return false;
  if (args.acceptLinks?.length || args.acceptDeletes?.length || args.acceptTier1) return false;
  return args.list !== undefined || pastFirst(args);
}

/** Whether a call reads the cards past the first page: by page, or by the offset a view starts at (#2431). */
function pastFirst(args: CodebaseExtractArgs): boolean {
  return (args.page ?? 1) > 1 || (args.view !== undefined && args.list === undefined && (args.offset ?? 0) > 0);
}

/**
 * What a refused call is told about indexing (#1867, #1879, #2538): autoIndex is on by default, but a run and a first-page view index
 * first, so a preview or reject-only call that finds the index stale says why it didn't, and names the call that does, with this call's
 * own changeset, since and layers. (A list or later page is not refused: readsRecordOnly; nor is an index stale in only some files: #2603.)
 */
export function whyNotIndexedFirst(args: CodebaseExtractArgs): string {
  if (args.preview === true) return "A preview call never indexes first: run codebase_index, then repeat this call.";
  if (args.autoIndex === false) return "autoIndex: false was passed, so this call doesn't index first; drop it and a run indexes first.";
  const reads = args.list !== undefined ? "list" : pastFirst(args) ? "page" : "reject or clearRejected";
  // Beside a list they filter, files filter it and limit no run.
  const own = runCallArgs({ changeset: args.changeset, since: args.since, layers: args.layers, files: filtersByFiles(args.list) ? undefined : args.files, forAdded: args.forAdded });
  return (
    `A ${reads} call never indexes first (autoIndex applies to runs and to a view on page 1). ` +
    `To index and read the cards in one go: call codebase_extract with ${own ? `${own}, ` : ""}view: {}, which indexes first and re-runs` +
    `${own ? "" : " (name the run's changeset, since and layers when it had them)"}; ` +
    "after a commit, a since re-run reads again only the files the commits since the last run of its range changed, and takes the rest from what that run saved. Then repeat this call."
  );
}

/** The lists a run reads from the code itself, beside the graph: what a saved run keeps so a decision doesn't scan the code again. */
interface RangeScans {
  storeCandidates: StoreCandidate[];
  contentFolders: ContentFolderCandidate[];
  /** Every reference of each content folder, to group the range's changed files by. */
  folderNames: FolderNames;
  storeReadError?: string;
  storeUnreadable: number;
  storeNotReached: number;
  unplacedWrites: CodeSite[];
  routeCandidates: RouteCandidate[];
  routeCandidatesByFile: Array<{ file: string; candidates: number }>;
  routesNotRead: number;
  routesOutsideChangedLines: number;
  routesChangedLinesUnread: boolean;
  apiClientCandidates: ApiClientCandidate[];
  apiClientsNotRead: number;
}

const NO_SCANS: Readonly<RangeScans> = Object.freeze({
  storeCandidates: [],
  contentFolders: [],
  folderNames: {},
  storeUnreadable: 0,
  storeNotReached: 0,
  unplacedWrites: [],
  routeCandidates: [],
  routeCandidatesByFile: [],
  routesNotRead: 0,
  routesOutsideChangedLines: 0,
  routesChangedLinesUnread: false,
  apiClientCandidates: [],
  apiClientsNotRead: 0,
});

/** The scans that belong to a run's layers: a run saved for more layers holds more than a call for fewer asks for. */
function scansForLayers(scans: RangeScans, layers: readonly string[] | undefined): RangeScans {
  const has = (...wanted: string[]) => !layers || wanted.some((l) => layers.includes(l));
  const { storeReadError, storeCandidates, contentFolders, folderNames, storeUnreadable, storeNotReached, unplacedWrites, apiClientCandidates, apiClientsNotRead, ...routes } = scans;
  return {
    ...NO_SCANS,
    ...(storeReadError ? { storeReadError } : {}),
    ...(has("data-store") ? { storeCandidates, contentFolders, folderNames, storeUnreadable, storeNotReached, unplacedWrites } : {}),
    ...(has("api") ? routes : {}),
    ...(has("api", "application") ? { apiClientCandidates, apiClientsNotRead } : {}),
  };
}

type ExtractRun = SavedRun<ChangeDetection, RangeScans>;

/** The saved run a call plans from, and what changed since it was read. */
interface PlannedFrom {
  name: string;
  run: ExtractRun;
  /** The code was indexed again after the run read it, and the run is still planned from: files changed since wait. */
  indexedSince?: true;
  /** The files whose content is no longer what the run read: decisions on them wait. */
  changed: ReadonlySet<string>;
  /** Of those, the ones no commit since changed: a new index has to see them before a run can read them. */
  uncommitted: ReadonlySet<string>;
  /** The record that named the run, when the call is about it: looked at again under the lock, since another call may have replaced it. */
  record?: { file: string; run: string };
}

/**
 * The files whose content changed while a run read the code: edited, or committed. Null when commits were made and git can't
 * list what they changed: the run is not saved. With no list of uncommitted files none is known to be edited, and
 * changedSinceRun counts the files whose text the run doesn't hold as changed.
 */
function editedWhileRead(
  before: Record<string, string | null> | null,
  after: Record<string, string | null> | null,
  headBefore: string,
  headAfter: string | null,
  changedBetween: (from: string, to: string) => string[] | undefined
): string[] | null {
  const committed = headAfter === headBefore ? [] : headAfter ? changedBetween(headBefore, headAfter) : undefined;
  if (!committed) return null;
  const edited = !before || !after ? [] : [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => savedRunSees(f) && before[f] !== after[f]);
  return [...new Set([...committed, ...edited])].sort();
}

const withoutFileAtBase = ({ fileAtBase: _asked, readAtBase: _ahead, ...changes }: CodeChangesResult) => changes;

/** Whether a file is one whose uncommitted changes a saved run records: code, infrastructure and decision records. */
const savedRunSees = (file: string) => isIndexedSource(file) || INFRA_FILE.test(file) || /\.mdx?$/i.test(file);

/** The index a saved run was read from, in the shape {@link requireFreshIndex} answers with. */
function readAsSaved(run: ExtractRun) {
  return { analyzer: run.index.analyzer, freshness: run.index.freshness, index: run.index.judgement, staleFiles: run.index.staleFiles };
}

/** Which files are no longer what a saved run read, at this commit and with the uncommitted edits there are now. */
async function changedSinceSaved(run: ExtractRun, codebaseRoot: string, head: string | null, deps: CodebaseToolDeps) {
  return changedSinceRun(run, {
    codebaseRoot,
    head,
    changedBetween: (from, to) => (deps.filesChanged ?? filesChangedBetween)(codebaseRoot, from, to),
    dirty: await uncommittedFileHashes(codebaseRoot, (f) => savedRunSees(f) || f in run.files),
  });
}

/**
 * The saved run a call plans from (#2670), or null when the call reads the code: a plain run, a call that names another
 * range than its changeset's run, or one with no run before it (it is the run then).
 *
 * A call that decides, accepts or only rejects plans from its changeset's run, whatever has been committed since: what
 * changed since then waits. With no changeset named, and for a preview, a run of the same range at this commit stands in.
 * Outside a git checkout nothing can say what changed since a run, so every call reads the code there.
 * A run read from another index than the current one, at this commit with no file changed, is not used: the call reads the code (#2856).
 * When the changeset names a run that can't be loaded, a decision asks for a new one rather than reading the code itself:
 * its cards would no longer be the ones the agent decided on.
 */
async function savedRunFor(call: {
  args: CodebaseExtractArgs;
  decideItems: readonly DecideItem[];
  rejectItems: readonly RejectItem[];
  acceptsInRun: boolean;
  projectRoot: string;
  codebaseRoot: string;
  manager: StagingAreaManager;
  /** The plan the call is about: with no as-built record active, rejects are for its record. */
  plan: PlanInForce | null;
  deps: CodebaseToolDeps;
  /** Told when a run is passed over because the code was indexed again since it was read (#2856). */
  indexedAgain: () => void;
}): Promise<PlannedFrom | null> {
  const { args, projectRoot, codebaseRoot, manager, deps } = call;
  const decides = call.decideItems.length > 0 || call.acceptsInRun;
  const reads = args.list !== undefined || (args.view !== undefined && !decides) || (args.page !== undefined && args.page > 1 && args.view === undefined);
  if (reads || args.acceptTier1) return null;
  const rejectsOnly = !decides && (call.rejectItems.length > 0 || args.clearRejected !== undefined);
  if (!decides && !rejectsOnly && args.preview !== true) return null;
  if (!(await uncommittedFileHashes(codebaseRoot, () => false))) return null;

  const dir = extractDir(projectRoot);
  const headNow = (deps.gitHead ?? currentGitHead)(codebaseRoot);
  const waiting = await readJson<StoredCards>(path.join(dir, PENDING_FILE));
  const activeId = await manager.getActiveId();
  const active = activeId ? await manager.load(activeId) : null;
  const activeRecord = active?.status === "staged" ? await readJson<StoredCards>(cardsPath(projectRoot, active.id!)) : null;
  const sameSince = (record: StoredCards) => (args.since ?? null) === (record.since ?? null);
  /** A run a call that names no changeset goes on with: of the same range, limited to the same files (#2444). */
  const asked = askedEntries(args.files, codebaseRoot);
  const sameRun = (record: StoredCards) => sameSince(record) && sameLimit(record.limitedTo?.asked, asked);

  /** The staged extractions with a run at this commit, as the handler looks for one when the call names none. */
  const atThisCommit = async () => {
    const found: Array<{ name: string; record: StoredCards }> = [];
    for (const c of await runsAt(projectRoot, manager, headNow ?? "")) {
      const record = await readJson<StoredCards>(cardsPath(projectRoot, c.id!));
      if (record) found.push({ name: c.name, record });
    }
    return found.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
  };

  // The run of the changeset the call is about.
  let own: StoredCards | null = null;
  const waitingRun = waiting?.pending ? waiting : null;
  if (args.changeset) {
    const named = await manager.resolve(args.changeset);
    if (named && named.status !== "staged") return null;
    own = named ? await readJson<StoredCards>(cardsPath(projectRoot, named.id!)) : null;
    if (!own && waiting?.pending && waiting.changesetName === (named?.name ?? args.changeset)) own = waiting;
  } else if (rejectsOnly) {
    // The active extraction, else the plan's, else the only one at this commit; the waiting cards when they are later.
    const planRun = activeRecord ? null : await recordOfPlan(projectRoot, manager, call.plan);
    const runs = activeRecord || planRun ? [] : await atThisCommit();
    const extraction = activeRecord ?? planRun?.record ?? (runs.length === 1 ? runs[0].record : null);
    own = extraction && waitingRun && extraction.createdAt < waitingRun.createdAt ? waitingRun : (extraction ?? waitingRun);
  } else if (decides) {
    // Only a decide item stages into the active as-built record when the call names no changeset (#1907).
    if (call.decideItems.length && active && activeRecord && active.id !== namedPlanId(args.plan, active) && sameRun(activeRecord)) own = activeRecord;
    // Else it goes to the changeset named for its range, when a run at this commit made it.
    else own = (await atThisCommit()).find((r) => r.name.startsWith("extract-") && sameRun(r.record))?.record ?? (waitingRun && sameRun(waitingRun) ? waitingRun : null);
  }

  const indexNow = async (run: ExtractRun) => {
    const now = await readIndexFreshness(projectRoot, run.index.analyzer, codebaseRoot, deps.gitHead);
    return now.indexed ? now.meta : undefined;
  };
  const load = async (name: string | undefined): Promise<PlannedFrom | { missing: string } | null> => {
    const loaded = await loadRun<ChangeDetection, RangeScans>(projectRoot, name);
    if ("missing" in loaded) return loaded;
    const { run } = loaded;
    // Read where git couldn't list uncommitted changes (a folder that isn't a git checkout): nothing says what changed since, so the code is read.
    if (!run.dirty) return null;
    const meta = await indexNow(run);
    const indexedWith = meta && `${run.index.analyzer}@${meta.analyzer_version ?? "?"}`;
    if (indexedWith && indexedWith !== run.analyzer) return { missing: `it was read from an index of ${run.analyzer}, and the index is now of ${indexedWith}` };
    // Cluster evidence is on the cards only when the run asked for it.
    if (args.clusters && !run.clusters) return null;
    const since = await changedSinceSaved(run, codebaseRoot, headNow, deps);
    if ("error" in since) return { missing: since.error };
    // Indexed again at this commit with no file the run read changed: nothing else says the graph may hold other symbols now
    // (a changed ignore list, #2856), so the call reads it, an edited README or a new file beside it or not. With a commit, or an
    // edit to a file the run read, the cards of those files wait instead. A run that doesn't say when its index was taken counts
    // as read from another one.
    const reindexed = !!meta && run.index.freshness?.meta?.timestamp !== meta.timestamp;
    // Every file a decision could be put to: the range's (none listed for the whole codebase), and those with a card, a checked
    // element's code, a link's end or a decision record in them.
    const read = new Set(
      [
        ...(run.readFiles ?? []),
        ...run.checkedFiles,
        ...Object.keys(run.graph.fileSymbols),
        ...run.graph.symbols.map((s) => s.card.file_path),
        ...run.graph.edges.flatMap((e) => [e.from.file, e.to.file]),
        ...(run.graph.decisions ?? []).map((d) => d.file),
      ].flatMap((f) => (f ? [normFile(f)] : []))
    );
    if (reindexed && run.head === headNow && ![...since.changed].some((f) => read.has(f))) {
      call.indexedAgain();
      return null;
    }
    return { name: name!, run, ...since, ...(reindexed ? { indexedSince: true as const } : {}) };
  };

  if (own) {
    if (args.since !== undefined && !sameSince(own)) {
      // Another name for the same range (origin/main for a main that was not behind it) is the same run; another range is read.
      const asked = own.base ? await (deps.codeChanges ?? codeChangesSince)(codebaseRoot, args.since).catch(() => null) : null;
      if (!asked || asked.base !== own.base) return null;
    }
    // It names no run when an earlier DR made it, when it read only part of its range at a newer commit, or when saving failed: the
    // call reads the code, as it did before runs were saved.
    if (!own.run) return null;
    const from = await load(own.run);
    if (from === null) return null;
    if (!("missing" in from)) {
      if (args.preview === true && !decides && !rejectsOnly && (from.run.head !== headNow || from.changed.size)) return null;
      return { ...from, record: { file: own === waiting ? path.join(dir, PENDING_FILE) : cardsPath(projectRoot, own.changesetId), run: own.run } };
    }
    // A rejected relationship, or a cleared rejection, is about no card: it needs no run.
    if (!decides && !call.rejectItems.some((i) => i.card !== undefined || i.files !== undefined)) return null;
    throw new CLIError(`Nothing was staged or recorded: a decision is planned from the run it was made on, and the run of '${own.changesetName}' can't be used: ${from.missing}`, ErrorCategory.USER, [
      `Call codebase_extract with ${runCallArgs({ changeset: own.changesetName, since: own.since, layers: own.layers })} to read the code again, then send the decision again`,
    ]);
  }
  if (rejectsOnly) return null;
  // No run of its own: the latest run of the same range at this commit, when nothing changed since.
  const others = [activeRecord, waiting, await readJson<StoredCards>(path.join(dir, LAST_RUN_FILE)), await readJson<StoredCards>(path.join(dir, PREVIEW_FILE))]
    .filter((c): c is StoredCards => !!c?.run && c.gitHead === headNow && sameRun(c))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const other of others) {
    const from = await load(other.run);
    if (from && !("missing" in from) && !from.changed.size) return from;
  }
  return null;
}

/** How many cards and files each waiting decision names in the answer; the rest are counted. */
const WAITING_SHOWN = 10;

/** The waiting decisions, one entry per item of the call. */
function byItem(waiting: readonly WaitingDecision[]): WaitingDecision[] {
  const items = new Map<string, WaitingDecision>();
  for (const w of waiting) {
    const key = `${w.in} ${w.index}`;
    const had = items.get(key);
    items.set(key, had ? { ...had, cards: [...new Set([...had.cards, ...w.cards])], files: [...new Set([...had.files, ...w.files])].sort() } : w);
  }
  return [...items.values()];
}

export function createCodebaseExtractHandler(deps: CodebaseToolDeps = defaultCodebaseToolDeps) {
  /** listBytes: what a list read's answer may weigh when another answer goes with it (withListAfterDecision, #2677). */
  const runHandler = async function codebaseExtractHandler(rawArgs: RawCodebaseExtractArgs, context?: McpToolContext, listBytes?: number): Promise<CallToolResult> {
    return runTool(() => inTurn(async (turn) => {
      const acceptLinks = normalizeAcceptLinks(rawArgs.acceptLinks);
      const acceptDeletes = normalizeAcceptDeletes(rawArgs.acceptDeletes);
      const { acceptLinks: _links, acceptDeletes: _deletes, ...rest } = rawArgs;
      const args: CodebaseExtractArgs = { ...rest, ...(acceptLinks ? { acceptLinks } : {}), ...(acceptDeletes ? { acceptDeletes } : {}) };
      // A list read's page size is wrong input whatever else the call does: refused first (#2595).
      if (args.list !== undefined) listPageLimit(args.limit, MAX_LISTED, args.list);
      const startedAt = Date.now();
      const deadline = startedAt + (deps.budgetMs ?? DEFAULT_BUDGET_MS);
      /** What the run got through, with the time it was in when it did: said when the budget runs out. */
      const ranStages: string[] = [];
      const { projectRoot, codebaseRoot } = await canonicalRoots(await loadModel(args.rootPath));
      await turn.start(projectRoot);
      const model = await loadModel(args.rootPath);
      // What came before the changes are read, with the time it took: a budget error names the stage a run was in, so a slow load isn't read as slow reading.
      ranStages.push(`loading the model (${Math.round((Date.now() - startedAt) / 1000)} s in)`);

      const argLayers = args.layers?.length ? [...new Set(args.layers)] : undefined;
      const unknownLayers = (argLayers ?? []).filter((l) => !isValidLayer(l));
      if (unknownLayers.length) {
        throw new CLIError(`Unknown layer${unknownLayers.length > 1 ? "s" : ""}: ${unknownLayers.join(", ")}`, ErrorCategory.USER, [
          `Use canonical layer names: ${formatValidOptions(getAllLayerIds())}`,
        ]);
      }

      // The recorded decisions are the worktree's, not a run's: listed with or without a run, whatever
      // the index or the commit (#1332). Only decisions.json is read.
      if (args.linkFilter && args.list !== "suggestedLinks") {
        throw new CLIError(`linkFilter reads list: "suggestedLinks"${args.list ? `, and this call has list: "${args.list}"` : ", and this call has no list"}`, ErrorCategory.USER, [
          'Call codebase_extract with list: "suggestedLinks" and linkFilter: {edge, predicate, files, source, target, minConfidence or keys}',
          "To stage links by those conditions, acceptLinks takes them with the run's own arguments",
        ]);
      }
      if (args.list !== undefined && args.list !== "groups" && args.view && Object.keys(args.view).length && !args.decide?.length && !args.file && !acceptLinks && !acceptDeletes) {
        throw notFilteredBy("view", args.list);
      }
      if (args.linkFilter && !linkFilterGiven(args.linkFilter)) {
        throw new CLIError("linkFilter names no condition", ErrorCategory.USER, [
          'Give edge, predicate, files, source, target, minConfidence or keys, or leave linkFilter out to list every suggested link (list: "suggestedLinks")',
        ]);
      }
      if ((args.list === "notElements" || args.list === "notRelationships") && !args.reject?.length && !args.decide?.length && args.clearRejected === undefined && !args.file) {
        if (args.list === "notRelationships" && args.files) throw notFilteredBy("files", args.list);
        const decisions = await readDecisions(projectRoot);
        const limit = listPageLimit(args.limit, MAX_LISTED, args.list);
        const narrowedTo = args.list === "notElements" ? askedEntries(args.files, codebaseRoot) : undefined;
        const items: unknown[] = args.list === "notElements" ? notElementItems(decisions, narrowedTo) : notRelationshipItems(decisions);
        return jsonResult(
          listWithinBudget(items, args.offset ?? 0, limit, (held) => ({
            list: args.list,
            note:
              args.list === "notElements"
                ? "This worktree's recorded not-an-element decisions (its own file in its git directory, started from a copy of the main checkout's file; git does not track it, and another worktree's rejections do not reach it). " +
                  "decide with keep: true turns them into rules every checkout applies, and retires the records its rule covers."
                : "This worktree's recorded not-a-relationship decisions, each with the reason it was recorded (a relationship the agent rejected, or one this tool staged that was unstaged): runs don't stage or suggest them again. " +
                  "Its own file in its git directory, as the not-an-element decisions are; git does not track it. clearRejected with source::predicate::target forgets one.",
            ...(narrowedTo ? notElementsNarrowed(decisions, narrowedTo, items.length) : {}),
            ...pageOf(items, held, args.offset ?? 0, (next) => `Call codebase_extract with list: "${args.list}"${narrowedTo ? `, files: ${JSON.stringify(narrowedTo)}` : ""}${args.limit === undefined ? "" : `, limit: ${limit}`} and offset: ${next} for the next ones.`),
            ...(held < Math.min(limit, items.length - Math.min(args.offset ?? 0, items.length))
              ? { fewerThanLimit: `This page holds ${held} item(s), fewer than the limit (${limit}), to stay under about ${Math.round((listBytes ?? RESPONSE_BUDGET_BYTES) / 1024)} KB; the total is the true count.` }
              : {}),
          }), listBytes),
          { compact: true }
        );
      }

      // The background detect_changes job of a since run (#1976): its state, and what to call next. Starts nothing.
      if (args.status) {
        const { job, cached } = await detectJobStatus(projectRoot, Math.min(args.wait ?? 0, 50) * 1000);
        return jsonResult(detectStatusAnswer(job, cached), { compact: true });
      }

      const manager = new StagingAreaManager(model.rootPath, model);
      // reject and decide items, inline or from a file (batch-file.ts: one JSON object holding the lists).
      let rejectItems: RejectItem[] = args.reject ?? [];
      let decideItems = args.decide ?? [];
      if (args.file) {
        if (args.reject?.length || args.decide?.length) {
          throw new CLIError("codebase_extract: send either file or the inline reject and decide lists, not both", ErrorCategory.USER, [
            'Put both lists in the file ({"reject": [...], "decide": [...]}), or send them inline',
          ]);
        }
        const fromFile = await readBatchFile("codebase_extract", args.file, model.rootPath, {
          reject: z.array(rejectItemSchema).optional(),
          decide: z.array(decideItemSchema).optional(),
        });
        rejectItems = fromFile.reject ?? [];
        decideItems = fromFile.decide ?? [];
      }
      // decide, acceptLinks or acceptDeletes with view is a run that answers with that view's page of the cards left (#1350, #1739).
      const acceptsInRun = !!(args.acceptLinks?.length || args.acceptDeletes?.length);
      // A decision, an accepted suggestion or a preview is planned from what the run read (#2670): no index is needed and no code is read.
      // The plan the call is about, and with no changeset named the as-built record it goes on with, chosen as if it had been named (#2454, #2472).
      const planNow = await planInForce(projectRoot, manager, args.plan);
      let chosen: AsBuiltRun | null = null;
      // The files the call names (#2444): with since and no changeset, the run is limited to them, whatever the range's whole-range record holds.
      // Beside a list they filter (LISTS_BY_FILES) with nothing to apply, they neither limit nor narrow a run (#2473).
      const listFiles = filtersByFiles(args.list) ? askedEntries(args.files, codebaseRoot) : undefined;
      const asked = filtersByFiles(args.list) && !decideItems.length && !acceptsInRun ? undefined : askedEntries(args.files, codebaseRoot);
      /** What the call named, before choose() fills the changeset in: a preview records it (#2826). */
      const namedChangeset = args.changeset;
      /** The as-built record of the whole range that a new limited run leaves as it is: the answer names it. */
      let wholeRecord: string | undefined;
      const headNow = (deps.gitHead ?? currentGitHead)(codebaseRoot);
      const choose = async () => {
        if (args.changeset) return;
        const decides = decideItems.length > 0 || acceptsInRun;
        if ((decides || args.acceptTier1) && !asked && args.since !== undefined && headNow) {
          const isAncestor = (a: string, b: string) => (deps.isAncestor ?? isAncestorCommit)(codebaseRoot, a, b);
          const kept = await limitLeftOut({ projectRoot, manager, head: headNow, since: args.since, isAncestor });
          if (kept) {
            args.changeset = kept.changeset;
            return;
          }
        }
        const goesOnWith = (limitedTo: string[] | undefined) =>
          changesetForRun({
            projectRoot,
            manager,
            head: headNow,
            plan: planNow,
            since: args.since,
            layers: argLayers,
            purpose: args.purpose,
            decides,
            limitedTo,
            isAncestor: (a, b) => (deps.isAncestor ?? isAncestorCommit)(codebaseRoot, a, b),
          });
        chosen = await goesOnWith(args.since !== undefined ? asked : undefined);
        if (asked && args.since !== undefined) wholeRecord = (await goesOnWith(undefined))?.name;
        // The record is chosen by id: it goes on by id where its name would be refused as shared (#2738).
        if (chosen) args.changeset = (await manager.resolve(chosen.name).catch(noneWhenShared)) ? chosen.name : chosen.id;
      };
      const readsRecord = args.list !== undefined || (args.page ?? 1) > 1 || args.view !== undefined;
      const onlyRejects = !decideItems.length && !acceptsInRun && (rejectItems.length > 0 || args.clearRejected !== undefined);
      // A preview read chooses no run: it reads the preview's record.
      const readsPreview = args.preview === true && readsRecord && !decideItems.length && !acceptsInRun;
      if (!readsPreview && (decideItems.length || acceptsInRun || asked || !(readsRecord || onlyRejects))) await choose();
      // A read, or a reject of cards, that names its range and no changeset is of the latest run of that range, whichever is active (#2927).
      const rejectsOnlyCards = !readsRecord && onlyRejects && rejectItems.some((i) => i.card !== undefined || i.files !== undefined);
      let noRunOfRange: { others: string[]; named: boolean } | undefined;
      // A previewed reject may be of the cards the last preview showed, when that is of this range at this commit (#2322).
      let ofPreview = false;
      if (!readsPreview && args.since !== undefined && !args.changeset && !asked && (rejectsOnlyCards || (readsRecord && !decideItems.length && !acceptsInRun))) {
        const since = args.since;
        const found = await runOfRange({
          projectRoot,
          manager,
          head: headNow,
          plan: planNow,
          since,
          layers: argLayers,
          purpose: args.purpose,
          rejects: rejectsOnlyCards,
          isAncestor: (a, b) => (deps.isAncestor ?? isAncestorCommit)(codebaseRoot, a, b),
          baseOf: async () => (await (deps.codeChanges ?? codeChangesSince)(codebaseRoot, since).catch(() => null))?.base,
          extendsRun: (run) => (deps.extendsRun ?? extendsReconcileRun)(codebaseRoot, run, since) !== undefined,
        });
        if (found.changeset) args.changeset = found.changeset;
        else {
          const shown = rejectsOnlyCards && args.preview ? await readJson<StoredCards>(path.join(extractDir(projectRoot), PREVIEW_FILE)) : null;
          ofPreview = !!shown?.cards?.length && shown.since === since && shown.gitHead === headNow;
          if (!ofPreview && found.others.length) noRunOfRange = found;
        }
      }
      let passedOver = false;
      const saved = await savedRunFor({ args, decideItems, rejectItems, acceptsInRun, projectRoot, codebaseRoot, manager, plan: planNow, deps, indexedAgain: () => (passedOver = true) });

      // The uncommitted files before the index is judged: one edited (or committed) from here until the graph is read is marked in the saved
      // run, so decisions on it wait (#2670).
      const dirtyBefore = saved ? null : await uncommittedFileHashes(codebaseRoot, savedRunSees);

      // A record kept after its plan landed takes no run: no call on it indexes, a read answers from the record and any other call is
      // refused as recorded. A stale index doesn't stop either (#2904).
      // A first page that found it by its range (#2927) is not one that named it: on a stale index it indexes and re-runs, as any view.
      const ofLanded = !!args.changeset && (await manager.resolve(args.changeset).catch(noneWhenShared))?.status === "recorded";
      const landed = ofLanded && !!namedChangeset;
      const onlyReads = readsRecord && !decideItems.length && !acceptsInRun && !rejectItems.length && args.clearRejected === undefined && args.acceptTier1 !== true && args.preview !== true;

      // A run builds a missing or stale index first, within its budget (#1347); other calls refuse as before.
      const indexing = !saved && !landed && indexesFirst(args)
        ? await indexFirst({ projectRoot, codebaseRoot }, deps, {
            tool: "codebase_extract",
            deadline: indexFirstDeadline(startedAt, deadline),
            uncommittedEdits: true,
            signal: context?.signal,
          })
        : null;
      const {
        analyzer,
        freshness,
        index: indexJudgement,
        staleFiles,
      } = saved ? readAsSaved(saved.run) : await requireFreshIndex(projectRoot, codebaseRoot, deps, "codebase_extract", {
        uncommittedEdits: true,
        // An index stale in only some source files answers (#2603): what the graph says of those files is held out and named below.
        perFile: true,
        ...(indexing
          ? { assessment: indexing.assessment, indexedFirst: indexing.indexedFirst }
          : { whenRefused: landed ? `'${args.changeset}' is a record kept after its plan landed, and no call on it indexes first.` : whyNotIndexedFirst(args) }),
        ...(!indexing && (landed || readsRecordOnly(args)) ? { readsRecord: true } : {}),
      });
      const landedRead = ofLanded && onlyReads && !indexing?.indexedFirst;
      // Planning from a saved run is planning at the commit it was read at, whatever HEAD is now.
      const head = saved ? saved.run.head : freshness.currentGitHead;

      const pageSize = args.pageSize ?? DEFAULT_PAGE_SIZE;
      // The page size asked for is the page size: a page too large for the response budget is cut, and says how to read on.
      const effectivePageSize = pageSize;
      const baseModified = model.manifest.modified;
      // A view that had to index first re-runs too (#1867, #1879): its cards are of this commit's run, not an older one.
      const viewAfterRun = (decideItems.length > 0 || acceptsInRun || indexing?.indexedFirst != null) && args.view !== undefined && args.list === undefined;
      // A view or a list reads the last run's record, as a later page does: nothing is extracted or staged.
      const reading = !viewAfterRun && (args.view !== undefined || args.list !== undefined);
      const paging = !viewAfterRun && ((args.page ?? 1) > 1 || reading);
      if (viewAfterRun && args.since !== undefined) {
        // It is a run now: it goes on with what a run of the range does, not with the record it would have read.
        args.changeset = namedChangeset;
        await choose();
      }
      // What reads the range a refused read or reject names, for that call to be sent again (#2927).
      const readFirst = () =>
        `Or read the code for these arguments first: call codebase_extract with ${[runCallArgs({ since: args.since, layers: args.layers, files: asked && args.files }), ...(args.purpose ? [`purpose: "${args.purpose}"`] : []), ...(args.plan ? [`plan: "${args.plan}"`] : [])].filter(Boolean).join(", ") || "no arguments"}, then send this call again without changeset`;
      if (noRunOfRange && !viewAfterRun) {
        throw new CLIError(`No run of since: ${args.since} is in this checkout to ${rejectsOnlyCards ? "reject from" : "read"}: the runs here are ${noRunOfRange.others.slice(0, 5).join(", ")}${noRunOfRange.others.length > 5 ? ` and ${noRunOfRange.others.length - 5} more` : ""}. Nothing was read, recorded, staged or created`, ErrorCategory.USER, [
          ...(noRunOfRange.named ? ["For one of those runs, pass its changeset and leave since out"] : []),
          readFirst(),
        ]);
      }
      if (paging && decideItems.length) {
        throw new CLIError("decide is applied in a run; it can't be combined with page without view, nor with list when the items come from file", ErrorCategory.USER, [
          "Call codebase_extract with decide and the run's own arguments (changeset, or since and layers); add view: {} (and page) to get the cards left",
          ...(args.list !== undefined ? [`To read the list after the decisions: the same call with the decide items inline, which answers with list: "${args.list}" in listRead, or codebase_extract with list: "${args.list}" after it`] : []),
        ]);
      }
      // A call that only rejects cards or clears decisions records them and runs nothing.
      // With acceptLinks or acceptDeletes it is a run (#1641): they are accepted in it, and the rejects are recorded in it.
      const decisionsOnly = !paging && !decideItems.length && !acceptsInRun && (rejectItems.length > 0 || args.clearRejected !== undefined);
      // A preview counts what a run would do, and stages and records nothing: with reject or
      // clearRejected only, it says what they would record or clear (#1322).
      const preview = args.preview === true;
      // preview with page, view or list reads the last preview's record.
      const previewRead = preview && paging;
      // acceptTier1 is a run: it stages Tier 1's accept band, so it needs Tier 1 and a run to stage in.
      const acceptTier1 = args.acceptTier1 === true;
      if (acceptTier1 && (paging || decisionsOnly || preview || args.tier1 === false)) {
        throw new CLIError("acceptTier1 stages Tier 1's accept band in a run; it can't be combined with page, reject, clearRejected, preview or tier1: false", ErrorCategory.USER, [
          "Call codebase_extract with acceptTier1: true and the run's own arguments (changeset, or since and layers)",
        ]);
      }
      if (acceptsInRun && paging) {
        throw new CLIError("acceptLinks and acceptDeletes accept suggestions in a run; they can't be combined with page without view", ErrorCategory.USER, [
          "Call codebase_extract with acceptLinks or acceptDeletes and the run's own arguments (changeset, or since and layers); add view: {} (and page) to get the cards left, with pageSize to bound it",
        ]);
      }
      const rejects = rejectItems.length ? splitRejects(rejectItems) : null;
      // The project's own rules (documentation-robotics/extraction-rules.yaml), for a run.
      let fileRules = paging || decisionsOnly ? [] : await loadProjectRules(projectRoot);

      // The changeset: the one named; else, for a page or decisions call, the active extraction
      // changeset (it has a cards file); else the default name for this commit (and range).
      // A preview read takes none of them: it reads the preview's record, whatever the runs' records hold (#2826).
      let changeset: Changeset | null = args.changeset && !previewRead ? await manager.resolve(args.changeset) : null;
      let name = changeset?.name ?? args.changeset ?? "";
      /** A record that `files` with since and no changeset name (#2444): one limited to the same. Any record when the call names none. */
      const namedByFiles = (record: StoredCards) => !asked || args.since === undefined || sameLimit(record.limitedTo?.asked, asked);
      // With files, choose() has found any staged run of them: the active or latest one of the range is another.
      if (!args.changeset && (paging || decisionsOnly) && !previewRead && !ofPreview && !(asked && args.since !== undefined)) {
        const activeId = await manager.getActiveId();
        const active = activeId ? await manager.load(activeId) : null;
        const activeRecord = active?.status === "staged" ? await readJson<StoredCards>(cardsPath(projectRoot, active.id!)) : null;
        if (active && activeRecord) {
          // A later run at this commit left the active one as it was (#2472): its cards are the ones the agent was shown last.
          const later = await latestRunAt(projectRoot, manager, head);
          changeset = later && later.createdAt > activeRecord.createdAt ? later.changeset : active;
          name = changeset.name;
        } else {
          // The extraction changeset isn't the active one (the agent switched back to its plan):
          // the run at this commit into a staged changeset, when there is only one. With several,
          // guessing could reject (and unstage) from the wrong one, so the call is refused.
          const ofPlan = await recordOfPlan(projectRoot, manager, planNow);
          const runs = ofPlan ? [(await manager.load(ofPlan.id))!] : await runsAt(projectRoot, manager, head);
          if (runs.length === 1) {
            changeset = runs[0];
            name = runs[0].name;
          } else if (runs.length > 1) {
            throw new CLIError(
              `Several extraction changesets have runs at this commit (${runs.map((r) => `'${r.name}'`).sort().join(", ")}), and none is active`,
              ErrorCategory.USER,
              ["Pass changeset with the name of the one you mean"]
            );
          }
        }
      }
      // The last run that staged nothing made no changeset; its cards wait under its name until
      // that changeset exists (the agent creates it to stage its decisions), which adopts them.
      // Cards read at another commit are stale: not adopted (their since would be another run's),
      // and removed under the lock below.
      const pendingRecord = await readJson<StoredCards>(path.join(extractDir(projectRoot), PENDING_FILE));
      // A read (view, list, page) takes the waiting cards of any commit: it says when the code has moved since, and never removes them (#2054).
      const pending = pendingRecord?.pending && (pendingRecord.gitHead === head || paging) ? pendingRecord : null;
      const stalePending = !!pendingRecord?.pending && pendingRecord.gitHead !== head && !paging;
      const pendingFor = (n: string | undefined) => (pending && n && pending.changesetName === n ? pending : null);
      let stored = changeset ? await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!)) : null;
      stored ??= previewRead ? null : pendingFor(changeset?.name ?? args.changeset);
      if (
        !args.changeset &&
        (paging || decisionsOnly) &&
        !previewRead &&
        !ofPreview &&
        pending &&
        namedByFiles(pending) &&
        (!changeset || !stored || stored.createdAt < pending.createdAt)
      ) {
        // A page or decisions call after a run that made no changeset (later than the active
        // extraction changeset's last run): that run's cards, in the changeset of its name once the
        // agent has created it.
        const named = await manager.resolve(pending.changesetName);
        changeset = named?.status === "staged" ? named : null;
        name = pending.changesetName;
        stored = pending;
      }
      // A read after a run that staged nothing and left nothing waiting: the record of that run (#2054), at whatever commit it was read.
      if (paging && !previewRead && (args.changeset ? !changeset && !stored : true)) {
        const record = await readJson<StoredCards>(path.join(extractDir(projectRoot), LAST_RUN_FILE));
        if (record && (args.changeset ? args.changeset === record.changesetName : namedByFiles(record) && (!stored || stored.createdAt < record.createdAt))) {
          changeset = null;
          stored = record;
          name = record.changesetName;
        }
      }

      // decide with no changeset named stages into the active changeset when that is an as-built record (an extraction already, or an
      // empty one made for it): not into a second one named for the commit, which leaves the first orphaned (#1907).
      let usedActive: string | null = null;
      if (!changeset && !args.changeset && !paging && !decisionsOnly && decideItems.length && !stored?.pending) {
        const activeId = await manager.getActiveId();
        const active = activeId ? await manager.load(activeId) : null;
        if (active?.status === "staged" && active.id !== namedPlanId(args.plan, active) && (await isAsBuiltRecord(projectRoot, active))) {
          // An extraction of another scope (a since run, when this call names none or another) is another run: the default name applies.
          const record = await readJson<StoredCards>(cardsPath(projectRoot, active.id!));
          const sameScope = !record || ((args.since ?? undefined) === (record.since ?? undefined) && sameLimit(record.limitedTo?.asked, asked) && !(await ofAnotherPlan(projectRoot, active, planNow)));
          if (sameScope) {
            changeset = active;
            name = active.name;
            stored = record;
            usedActive = active.name;
          } else if (args.since === undefined && record?.since) {
            // A decide that names no since and no changeset, while a since run's extraction is active, would extract the whole repository
            // into a new bootstrap changeset and stage the decisions there, silently (#2067): refuse, naming what to pass.
            throw new CLIError(
              `The active changeset '${active.name}' is an extraction of a since run (since: ${record.since}): a decide that names no since and no changeset would start a new bootstrap changeset and stage there`,
              ErrorCategory.USER,
              [
                `To decide in that run, repeat the call with changeset: "${active.name}" (and since: "${record.since}")`,
                "For a bootstrap of the whole repository, name its changeset: changeset: <a new name>",
              ]
            );
          }
        }
      }

      // A decision stays inside the range its as-built record was made with (#2675).
      if ((decideItems.length || acceptsInRun) && args.since === undefined && !paging && !decisionsOnly) {
        const outside = await rangeLeftOut({ projectRoot, manager, head, changeset, stored, named: args.changeset !== undefined, latest: pending });
        if (outside) throw outside;
      }

      // A changeset's purpose is fixed when it is made (#1685), also when its run's record is gone.
      if (
        !stored &&
        args.purpose &&
        changeset?.status === "staged" &&
        changeset.purpose &&
        EXTRACTION_PURPOSES.has(changeset.purpose) &&
        changeset.purpose !== args.purpose
      ) {
        throw new CLIError(`'${changeset.name}' is a ${changeset.purpose}: this call names purpose: ${args.purpose}`, ErrorCategory.USER, [
          purposeFixedHint(changeset.name, changeset.purpose, args.purpose),
        ]);
      }
      // A run or page into an extraction changeset (or the cards waiting for it) keeps its run's
      // since and layers; a call that names others is refused.
      let since = args.since;
      let layers = argLayers;
      // A since run into a staged reconcile, starting inside its range, extends it to the new head (#2525).
      let extension: { since: string; from: string; to: string } | undefined;
      const holdsRun = !!stored && (changeset ? changeset.status === "staged" : !!stored.pending) && !decisionsOnly;
      // A read is of the range it names whatever the record is (one kept after its plan landed, or of a run that left nothing), and so is a
      // reject of cards (#2927). A relationship or a cleared decision is about no run.
      const rejectsCards = decisionsOnly && rejectItems.some((i) => i.card !== undefined || i.files !== undefined);
      if (stored && (holdsRun || paging || rejectsCards)) {
        const conflicts: string[] = [];
        if (args.since !== undefined && (args.since !== (stored.since ?? undefined) || ((paging || rejectsCards) && MOVES_WITH_HEAD.test(args.since) && stored.gitHead !== headNow))) {
          // Another name for the same range (origin/main for a main that was not behind it) is the same run: the run's since stays (#2191).
          let askedError: string | undefined;
          const asked = stored.base
            ? await (deps.codeChanges ?? codeChangesSince)(codebaseRoot, args.since).catch((e: unknown) => {
                askedError = e instanceof Error ? e.message : String(e);
                return null;
              })
            : null;
          const extendsRun = !(asked && asked.base === stored.base) && changeset?.status === "staged"
            ? (deps.extendsRun ?? extendsReconcileRun)(codebaseRoot, { purpose: stored.purpose ?? changeset.purpose, base: stored.base, gitHead: stored.gitHead }, args.since)
            : undefined;
          if (extendsRun && stored.gitHead !== head && !paging && !decisionsOnly) {
            extension = { since: args.since, from: stored.gitHead, to: head };
          } else if (extendsRun) {
            // Inside the run's range with nothing new since it read: the same run.
          } else if (!(asked && asked.base === stored.base)) {
            conflicts.push(
              `since: ${args.since} (its run had since: ${stored.since ?? "none"}${stored.base ? `, which starts at ${stored.base.slice(0, 7)}` : ""}${asked ? `; ${args.since} starts at ${asked.base.slice(0, 7)}` : askedError ? `; ${askedError}` : ""})`
            );
          }
        }
        if (holdsRun && args.purpose && stored.purpose && args.purpose !== stored.purpose) {
          conflicts.push(`purpose: ${args.purpose} (its run was a ${stored.purpose})`);
        }
        // Fewer layers than the run had is a narrower pass inside its range; layers it did not have are another run.
        const outsideRun = holdsRun && stored.layers ? (argLayers ?? []).filter((l) => !stored!.layers!.includes(l)) : [];
        if (outsideRun.length) {
          conflicts.push(`layers: ${outsideRun.join(", ")} (its run had layers: ${stored.layers!.join(", ")}; a re-run may name some of those)`);
        }
        if (conflicts.length) {
          const purposeFixed = !!(args.purpose && stored.purpose && args.purpose !== stored.purpose);
          throw new CLIError(`'${stored.changesetName}' holds another run's extraction: this call names ${conflicts.join(" and ")}. Nothing was read, ${rejectsCards ? "recorded, " : ""}staged or created`, ErrorCategory.USER, [
            ...(purposeFixed ? [purposeFixedHint(stored.changesetName, stored.purpose!, args.purpose!)] : []),
            "Leave since and layers out to use that run's",
            ...((stored.purpose ?? changeset?.purpose) === "reconcile"
              ? ["A since inside this reconcile's range (at or after where it started, up to the head it read) extends it to the current head"]
              : []),
            paging || rejectsCards
              ? purposeFixed ? "Leave purpose out to read or reject from the run there is" : readFirst()
              : "Or pass another changeset name for a run with these arguments",
          ]);
        }
      }
      if (stored && holdsRun) {
        since = stored.since ?? undefined;
        layers = argLayers && !sameLayers(stored.layers, argLayers) ? argLayers : (stored.layers ?? undefined);
        // A re-run of a staged reconcile at a newer head (its own since, or none named) takes in the new commits the same way.
        if (!extension && !paging && since && stored.gitHead !== head && changeset?.status === "staged" && (stored.purpose ?? changeset.purpose) === "reconcile") {
          extension = { since: args.since ?? since, from: stored.gitHead, to: head };
        }
      }
      // The layers the record keeps: the run's own, even when this call narrowed them.
      const recordLayers = holdsRun ? (stored!.layers ?? undefined) : layers;
      // The files of the run (#2444), resolved once: `limit` is what it reads of the range (its record's, else what this call names for a new
      // run) and `narrowFiles` what this pass alone narrows to (`files` beside a run with no limit, or naming part of one). Nothing after reads args.files.
      const heldLimit = stored ? (holdsRun || paging || decisionsOnly ? stored.limitedTo?.asked : undefined) : changeset?.scope?.limitedTo;
      let limit = heldLimit;
      let narrowFiles = asked;
      // Beside a list they don't filter, files can only name the run whose list is read (#2922).
      if (asked && args.list !== undefined && !previewRead && !decideItems.length && !acceptsInRun && !sameLimit(heldLimit, asked)) {
        throw notFilteredBy("files", args.list, since && !args.changeset ? ["To read the list of a run limited to these files, run the same call without list first"] : []);
      }
      /** This pass reads or plans only part of what a run of the record would. */
      const partial = () => !!narrowFiles?.length || args.forAdded === true || !sameLayers(recordLayers ?? null, layers ?? null);
      if (heldLimit) {
        if (!stored && asked && !sameLimit(heldLimit, asked)) {
          throw new CLIError(`'${name}' holds a run limited by files that this checkout has no record of. Nothing was read, staged or created`, ErrorCategory.USER, [
            "Call it once with changeset and since and no files (it keeps its limit), then narrow or extend it",
          ]);
        }
        const heldFiles = stored?.limitedTo?.files ?? heldLimit;
        const outside = (asked ?? []).filter((entry) => !heldFiles.some((file) => fileMatches(file, [entry])));
        // A list that covers the run's: the change grew (a review fix), and the run's decisions stand. Only on a call that reads the whole of it:
        // a decision is planned from what the run read, and a pass over part of it must not record the new files as read.
        const grows =
          !!asked && !sameLimit(heldLimit, asked) && holdsRun && !paging && !preview && !decideItems.length && !acceptsInRun && !acceptTier1 &&
          args.forAdded !== true && sameLayers(recordLayers ?? null, layers ?? null) &&
          // Every entry it had, or every file it read: an entry is never matched against another entry, which says nothing of the files (src/* and src/**).
          (heldLimit.every((entry) => asked.includes(entry)) || heldFiles.every((file) => fileMatches(file, asked)));
        if (!asked || grows || sameLimit(heldLimit, asked)) {
          narrowFiles = undefined;
          if (grows) limit = asked;
        } else if (outside.length) {
          throw new CLIError(`'${stored?.changesetName ?? name}' holds a run limited to other files: ${outside.join(", ")} names none of them. Nothing was read, staged or created`, ErrorCategory.USER, [
            "Leave files out to go on in that run, with its own limit",
            "To add files to it (the change grew), name all of its files with the new ones, on a call that reads the run: no decisions, preview, page, forAdded or fewer layers",
            "For a run of other files, call with since and files and no changeset, or a new changeset name",
          ]);
        }
      } else if (asked && since && !holdsRun && !paging && !decisionsOnly) {
        limit = asked;
        narrowFiles = undefined;
      }
      // A preview read reads a preview made with them (withPreviewBeforeRead).
      if ((narrowFiles?.length || args.forAdded) && !(holdsRun && !paging) && !previewRead) {
        throw new CLIError("codebase_extract: files and forAdded narrow a re-run into a changeset that holds an extraction run; there is none for this call", ErrorCategory.USER, [
          ...(asked && since && paging && !args.changeset ? ["No run limited to these files has been made here: run the same call without view, list or page first"] : []),
          "Pass changeset with the name of the extraction changeset, or leave files and forAdded out",
          ...(args.files?.length && !since ? ["Or pass since too: a run is then limited to those files of the range"] : []),
        ]);
      }
      if (limit && args.purpose && args.purpose !== "verification") {
        throw new CLIError(`codebase_extract: files limits this run to part of the range, so it can't be a ${args.purpose}: landing that would say the model matches code the run never read`, ErrorCategory.USER, [
          "Leave purpose out (the record is a verification record), or leave files out to read the whole range",
        ]);
      }
      // Refused before anything runs, spends or writes (a preview included).
      if (args.purpose && !since) {
        throw new CLIError("codebase_extract: purpose says what a since run is for; this run has no since (it is a bootstrap)", ErrorCategory.USER, [
          "Pass since (the ref the work started from), or leave purpose out",
        ]);
      }

      // The plan to compare against, when named (#1352): the active changeset is not touched.
      let namedPlan: { id: string; name: string } | null = null;
      if (args.plan) {
        if (!since) {
          throw new CLIError("codebase_extract: plan is what a since run is compared with; this run has no since", ErrorCategory.USER, [
            "Pass since (the ref the work started from), or leave plan out",
          ]);
        }
        const found = await manager.resolve(args.plan);
        if (!found) {
          throw new CLIError(`codebase_extract: plan '${args.plan}' is not a changeset`, ErrorCategory.NOT_FOUND, ["changeset_list shows the staged changesets, by id and name"]);
        }
        if (found.status !== "staged") {
          // A landed plan names the call that checks it in the message itself, not only in the suggestions (#2241).
          const landed = found.status === "committed" ? `. To check it now that it has landed: changeset_verify with changeset: "${found.name}" and against: {code: true}, or leave plan out` : "";
          throw new CLIError(`codebase_extract: plan '${found.name}' is ${found.status}, not staged: there is nothing left to compare the build with${landed}`, ErrorCategory.USER, [
            "Name a staged plan, or leave plan out",
            ...(found.status === "committed" ? [LANDED_PLAN_CHECK(found.name)] : []),
          ]);
        }
        if (changeset?.id === found.id || (!changeset && args.changeset === found.name)) {
          throw new CLIError(`codebase_extract: '${found.name}' is both the plan and the changeset to stage into`, ErrorCategory.USER, [
            "Name another changeset to stage the as-built side into, or leave changeset out for the default name",
          ]);
        }
        namedPlan = { id: found.id!, name: found.name };
      }
      // A later run into a changeset keeps the plan its first run had, whichever is active now.
      let besidePlan: { id: string; name: string } | null = namedPlan;
      if (!besidePlan && stored?.previousActive) {
        const kept = await manager.load(stored.previousActive.id);
        if (kept?.status === "staged" && (await purposeOf(projectRoot, kept)).purpose === "plan") besidePlan = { id: kept.id!, name: kept.name };
      }
      // Else the plan in force. Compared with, never replaced as the active changeset (#2472).
      if (!besidePlan && planNow && planNow.id !== changeset?.id && planNow.name !== args.changeset) besidePlan = { id: planNow.id, name: planNow.name };
      // Only a since run is the as-built side of a plan; a bootstrap only remembers which plan it can be checked against.
      if (since) namedPlan = besidePlan;
      // The scope: every file, or the files changed since a ref (a run, or a default name to find).
      let changes: CodeChangesResult | null = null;
      if (since && (!(paging || decisionsOnly) || (!changeset && !stored))) changes = saved ? changesOf(saved.run) : await (deps.codeChanges ?? codeChangesSince)(codebaseRoot, since);

      if (!changeset && !args.changeset && !stored?.pending) {
        const newLimit = changes ? asked : undefined;
        const defaultName = defaultRecordName(head, changes?.base, !!newLimit);
        name = defaultName;
        changeset = await manager.load(name);
        // A default name already landed (or discarded) at this commit, or the as-built side of another plan: take the next free one.
        const waitingOfOtherFiles = () => pending?.changesetName === name && !sameLimit(pending.limitedTo?.asked, newLimit);
        const taken = async (c: Changeset) =>
          c.status !== "staged" ||
          (await ofAnotherPlan(projectRoot, c, since ? namedPlan && { ...namedPlan, named: false } : null)) ||
          !sameLimit(await limitHeld(projectRoot, c, null), newLimit);
        for (let n = 2; waitingOfOtherFiles() || (changeset && (await taken(changeset))); n++) {
          name = `${defaultName}-${n}`;
          changeset = await manager.load(name);
        }
        if (changeset) changeset = await manager.resolve(name);
        stored = (changeset ? await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!)) : null) ?? pendingFor(name);
      }
      if (changeset && changeset.status !== "staged" && !(landedRead && stored)) {
        // A decided or landed changeset is kept as it was made; the code may have moved since (#2275). Name a free one to read it again into.
        const isRecord = await isAsBuiltRecord(projectRoot, changeset);
        const base = isRecord ? changeset.name : `${changeset.name}-as-built`;
        let again = isRecord ? `${base}-2` : base;
        for (let n = isRecord ? 3 : 2; await manager.load(again); n++) again = `${base}-${n}`;
        // A landed plan can't be named as plan (#2418): it's committed, so there is nothing left to compare a build with. Its check is against the code.
        const planArg = isRecord || changeset.status === "committed" ? "" : `, plan: "${changeset.name}"`;
        throw new CLIError(`Changeset '${changeset.name}' is ${changeset.status} and can't take the extraction: nothing was read, staged or created`, ErrorCategory.USER, [
          isRecord
            ? `To read the code as it is now, run codebase_extract again with changeset: "${again}"${since ? ` and since: "${since}"` : ""}: '${changeset.name}' stays as the record of what was read when it was made, so a run into it would stage nothing new`
            : `A ${changeset.status} plan is not where an extraction is read into. To read the code as it is now, run codebase_extract again with changeset: "${again}"${planArg}${since ? `, since: "${since}"` : ""}: ${changeset.status === "committed" ? "a new as-built record of the code, read with no plan to compare (a landed plan is not a plan to name)" : "that is the as-built record the plan is checked against"}`,
          "Then changeset_verify against that new changeset, and changeset_adopt_source_references from it: its references are read from the code as it stands, not from the older record",
          ...(!isRecord && changeset.status === "committed" ? [LANDED_PLAN_CHECK(changeset.name)] : []),
          ...(isRecord && changeset.verifies ? [LANDED_PLAN_CHECK((await manager.load(changeset.verifies))?.name ?? changeset.verifies)] : []),
        ]);
      }
      // A plan is never the as-built side (#2050): staging into it would declare it a verification record and drop what it plans from what can land.
      // A preview refuses too, so it says so before anything is converted. An empty changeset that says as-built, or one a run made, is the as-built side.
      if (changeset && !stored && !(await isAsBuiltRecord(projectRoot, changeset))) throw planAsBuiltRefusal(changeset, since);

      const backend = paging || decisionsOnly || saved ? null : await deps.getAnalyzer(analyzer);
      if (!paging && !decisionsOnly && !saved) {
        if (!backend) throw analyzerNotFoundError(analyzer);
        if (!backend.extract) {
          throw new CLIError(`The ${analyzer} analyzer can't extract (it has no Tier-0 rules)`, ErrorCategory.USER);
        }
      }

      // Tier 1, for a run (not a page, a decisions call or a preview, which ask it nothing):
      // tier1.json resolved and the model built from it, without a request. tier1: false reads no
      // tier1.json at all.
      const tier1Session: Tier1Session | null =
        paging || decisionsOnly || preview || args.tier1 === false ? null : await openExtractTier1(projectRoot, analyzer, codebaseRoot, { ...(deps.tier1 ?? {}), ...(deps.tier1Spec ? { spec: deps.tier1Spec } : {}) });
      if (acceptTier1) {
        if (tier1Session?.state !== "ready") {
          throw new CLIError(
            `acceptTier1 needs Tier 1, which is ${tier1Session?.state ?? "off"} for this checkout${tier1Session?.block.reason ? `: ${tier1Session.block.reason}` : ""}`,
            ErrorCategory.USER,
            ["Stage the cards with model_add instead; the user enables Tier 1 with `dr analyzer tier1 enable`"]
          );
        }
        if (!tier1Session.thresholds) {
          throw new CLIError(
            `acceptTier1 needs Tier 1's accept band, and ${tier1Session.model.id.canonicalModel} has no thresholds for ${tier1Session.qset}: every card escalates with its hint`,
            ErrorCategory.USER,
            ["Stage the cards with model_add, using their tier1 hints"]
          );
        }
      }

      // One call per project at a time, from reading the decisions and the model to staging.
      const decidesHere = decideItems.length > 0 || acceptsInRun || decisionsOnly;
      const sameRun = turn.sameRun(saved?.record?.run);
      await turn.take({ decides: decidesHere, writes: !preview && !(paging && !args.intent && !rejectItems.length && args.clearRejected === undefined), budgetMs: deps.budgetMs ?? DEFAULT_BUDGET_MS, waitMs: deps.waitMs });
      // The project's write lock (shared.ts), taken before the check that the model didn't move and
      // held through staging and activation, so no other tool's write lands in between.
      let releaseWriteLock: (() => void) | undefined;
      let planSpan: ReturnType<typeof startSpan> = null;
      try {
        // Decisions, read under the lock: drop inferred ones whose changeset is gone, then what
        // this call clears, then what it rejects. A preview changes nothing, a stale pending file included.
        if (stalePending && !preview) {
          const again = await readJson<StoredCards>(path.join(extractDir(projectRoot), PENDING_FILE));
          if (again?.pending && again.gitHead !== head) {
            await keepPendingAsRecord(projectRoot, manager, again);
            await rm(path.join(extractDir(projectRoot), PENDING_FILE), { force: true });
          }
        }
        if (saved?.record && !preview) {
          const now = await readJson<StoredCards>(saved.record.file);
          // Another decision on the same run writes the record again and names the same run: nothing was read, so this one still stands.
          if (!sameRun || now?.run !== saved.record.run) {
            throw new CLIError("Nothing was staged or recorded: while this call waited, another codebase_extract call read the code again or moved these cards into their changeset", ErrorCategory.USER, [
              "Send the decision again: it is planned from the run as it is now. Read its cards first if that call read the code",
            ]);
          }
        }
        const decisions = await readDecisions(projectRoot);
        // Metadata only (#2194): a changeset's changes.yaml can run to megabytes, and only the one check that reads what staged changesets add needs them.
        const allChangesets = await manager.listMetadata();
        const stagedIds = new Set(allChangesets.filter((c) => c.status === "staged").map((c) => c.id));
        const landedIds = new Set(allChangesets.filter((c) => c.status === "committed" || c.status === "recorded").map((c) => c.id));
        let pruned = false;
        let prunedElement = false;
        // An unstaged element or relationship stays decided once its changeset lands without it;
        // discarding the changeset drops the decision.
        for (const [key, d] of Object.entries(decisions.notElements)) {
          if (d.how === "unstaged" && !(d.changesetId && (stagedIds.has(d.changesetId) || landedIds.has(d.changesetId)))) {
            delete decisions.notElements[key];
            pruned = prunedElement = true;
          }
        }
        for (const [key, d] of Object.entries(decisions.notRelationships)) {
          if (d.how === "unstaged" && !(d.changesetId && (stagedIds.has(d.changesetId) || landedIds.has(d.changesetId)))) {
            delete decisions.notRelationships[key];
            pruned = true;
          }
        }
        // An unstaged relationship whose landed end was deleted since (or renamed: a new id) names
        // nothing any run can stage again. Rejections stay until cleared. Not on a page (no run) or a
        // preview (it writes nothing).
        if (!paging && !preview && (await pruneOrphanedRelationshipDecisions(decisions, await loadModel(args.rootPath), () => manager.list(), landedIds))) {
          pruned = true;
        }
        /** Whether a file's content is no longer what the saved run this call plans from read (#2670). */
        const hasChanged = (file: string | null | undefined): boolean => !!file && !!saved?.changed.has(normFile(file));
        const waitingDecisions: WaitingDecision[] = [];
        const rejectWaits = (c: { file: string | null }) => hasChanged(c.file);
        /** Notes the cards files items left waiting, and answers with the items that had no other card. */
        const filesWait = (inFiles: ReturnType<typeof filesReject>): RejectProblem[] =>
          [...inFiles.waiting].flatMap(([index, cards]) => {
            const files = [...new Set(cards.map((c) => normFile(c.file)!))].sort();
            waitingDecisions.push({ in: "reject", index, cards: cards.map((c) => `${c.file}#${c.symbol}`), files });
            if (inFiles.refs.some((r) => r.index === index)) return [];
            return [{ index, item: `files: ${rejectItems[index]?.files}`, status: "waiting" as const, message: `${cards.length} card(s) in ${files.length} file(s) that changed since their run was read: nothing recorded for them` }];
          });
        /** The `waiting` block of an answer: the call's decisions on code that changed since the run, and the calls that read it. */
        const waitingSection = (): Record<string, unknown> => {
          if (!saved || !waitingDecisions.length) return {};
          const files = [...new Set(waitingDecisions.flatMap((w) => w.files))].sort();
          const again = `codebase_extract with ${runCallArgs({ changeset: changeset?.name ?? stored?.changesetName ?? name, since, layers: recordLayers })}`;
          return {
            waiting: {
              cards: new Set(waitingDecisions.flatMap((w) => w.cards)).size,
              // One entry per item of the call, its cards and files shortened with a count.
              decisions: byItem(waitingDecisions).map(({ in: list, index, cards, files: of }) => ({
                in: list,
                index,
                cards: cards.slice(0, WAITING_SHOWN),
                ...(cards.length > WAITING_SHOWN ? { cardsNotListed: cards.length - WAITING_SHOWN } : {}),
                files: of.slice(0, WAITING_SHOWN),
                ...(of.length > WAITING_SHOWN ? { filesNotListed: of.length - WAITING_SHOWN } : {}),
              })),
              note:
                `${files.length} file(s) changed since the run this call plans from was read (at ${head.slice(0, 7)}), so nothing was decided for the cards in them: what you read may no longer be the code. ` +
                "Every other decision of the call was handled as sent.",
              next: `${files.some((f) => saved.uncommitted.has(f)) ? `${refreshIndexCall(args.rootPath)}, then ` : ""}${again} to read the changed files, read their cards, then send those decisions again.`,
            },
          };
        };
        /** Which run a call was planned from, when it read no code itself. */
        const savedRunScope = () =>
          saved
            ? {
                savedRun: {
                  commit: head.slice(0, 7),
                  changedSince: saved.changed.size,
                  // Not the note, which a compact answer leaves out.
                  ...(saved.indexedSince ? { indexedSince: "The code was indexed again after that run: a symbol only the new index holds is not in this plan. codebase_extract without decisions reads it." } : {}),
                  note:
                    "Planned from what that run read: no code was read again. The model, the plan, the rules and the recorded rejections are as they are now." +
                    (saved.changed.size ? " changedSince counts the files whose code is no longer what it read: codebase_extract without decisions reads them." : ""),
                },
              }
            : passedOver
              ? { savedRunNotUsed: "The code was indexed again since the saved run read it, so this call read the code: its decisions apply to what the index holds now." }
              : {};
        const unjudgedSection = (p: Pick<ElementPlan, "unjudged">, limit: number | undefined) =>
          p.unjudged.length
            ? { unjudged: { ...capped(p.unjudged, limit, "unjudged"), note: "Elements not judged: the run this call was planned from did not read their files, so whether their code is still there is not known. Neither missing nor drift: codebase_extract without decisions reads them, or read the file." } }
            : {};
        const recordedNow: Array<{ symbol: string; file: string | null; how: NotElementDecision["how"] }> = [];
        const recordedRelationshipsNow: Array<RelationshipRef & { how: NotRelationshipDecision["how"] }> = [];
        let cleared = 0;
        let clearedRelationships = 0;
        if (args.clearRejected) ({ elements: cleared, relationships: clearedRelationships } = clearDecisions(decisions, args.clearRejected));
        const decidedBefore = { ...decisions.notElements };
        // What a reject names that is staged in the extraction changeset now: unstaged below, after
        // recording. Only a changeset this extraction stages into (it has cards, or adopted the
        // waiting ones) is touched, and in it only extracted elements.
        const toUnstage = new Map<string, string>();
        /** A reject item's element-id symbols that another element names too: reject item index → those elements (#1255). */
        const symbolKeptFor = new Map<number, string[]>();
        /** Reject items that name code no run showed as a card, by index, and whether its file has the symbol (#2378). */
        const outsideCards = new Map<number, { key: string; alsoKey?: string; found: boolean; route: boolean }>();
        /** A route item recorded under another spelling than it named, by index: that spelling (#2930). */
        const respelled = new Map<number, string>();
        /** Why the code's routes could not be read, so a route no card shows was not checked (#2930). */
        let routesUnread: string | undefined;
        /** The symbols this call's rejects decide, for the changeset's committed summary (#2695). */
        const settledNow: Array<{ file: string | null; symbol: string }> = [];
        const inBase: string[] = [];
        const keptElements: Array<{ id: string; alsoNames: string[] }> = [];
        const relationshipsToUnstage: Array<RelationshipRef & { key: string }> = [];
        const relationshipsInBase: string[] = [];
        const rejectProblems: RejectProblem[] = [];
        /** Cards a files item covered, by the item's index. */
        const rejectedPerItem = new Map<number, number>();
        /** Cards a files item left out, by why (#1254, #1394), by the item's index. */
        const skippedPerItem = new Map<number, FilesSkipped>();
        /** Items written as rules (keep: true), by index, with the rule's name (#1332). */
        const keptRejects = new Map<number, string>();
        /** A kept item's cards no rule can hold, recorded in this checkout instead: how many, and why. */
        const notKept = new Map<number, { cards: number; why: string }>();
        /** Rules the kept reject items write, once the call's checks pass (none in a preview). */
        const rulesToKeep: ProjectRule[] = [];
        /** Whether this call changed the rules file, by a kept decide or reject item. */
        let rulesFileWritten = false;
        const keepRejectRule = async (rule: ProjectRule) => {
          const saved = await saveProjectRule(projectRoot, rule);
          rulesFileWritten ||= !saved.duplicateOf || saved.replaced;
          keptUnder(rule.name, saved.duplicateOf);
        };
        const rejectedAt = new Date().toISOString();
        const keepAt = (index: number) => rejectItems[index]?.keep === true;
        // A files item in a call with decide waits for the run: decide applies first, and the item
        // covers only the cards it left undecided (#1394).
        const deferredFiles: FilesRef[] = decideItems.length && rejects ? rejects.files : [];
        // Names a kept rule may not take: the rules file's (a rule of the same name would be replaced).
        const keepsRules = rejectItems.some((r) => r.keep);
        const takenRuleNames = new Set(keepsRules ? (await loadProjectRules(projectRoot)).map((r) => r.rule.name) : []);
        const keptRuleFor = (index: number, rule: Omit<ProjectRule, "name">): void => {
          const ruleName = ruleNameFor(rule, takenRuleNames);
          takenRuleNames.add(ruleName);
          rulesToKeep.push({ name: ruleName, ...rule });
          keptRejects.set(index, keptRejects.has(index) ? `${keptRejects.get(index)}, ${ruleName}` : ruleName);
        };
        // A kept rule the file already holds under another name is reported under that name.
        const keptUnder = (ruleName: string, existing: string | undefined) => {
          if (!existing) return;
          for (const [index, names] of keptRejects) keptRejects.set(index, names.split(", ").map((n) => (n === ruleName ? existing : n)).join(", "));
        };
        const noteNotKept = (index: number, why: string) => {
          const n = notKept.get(index);
          notKept.set(index, { cards: (n?.cards ?? 0) + 1, why: n?.why ?? why });
        };
        /** Kept files items no rule may be written for, with why: their cards are recorded here. */
        const refusedFiles = new Map<number, string>();
        /**
         * The kept files items whose cards a rule can hold (#1332): a rule on the pattern is written
         * for each, once, when one of its cards is code. Not when the item left out cards the plan
         * names or this call's decide items decided: a none rule on the pattern would take those on
         * the next run (the planned ones verify needs staged; a typed item sent again loses to a none
         * rule). The others' cards are recorded here, and refusedFiles says why.
         */
        const keepFilesRules = (items: FilesRef[], taken: ReadonlyArray<{ index: number; card: { file: string | null; label?: string } }>, label: string) => {
          const ruled = new Set<number>();
          for (const f of items) {
            if (!keepAt(f.index) || rejectProblems.some((p) => p.index === f.index)) continue;
            const skipped = skippedPerItem.get(f.index);
            if (skipped?.planned || skipped?.decided || skipped?.held) {
              const what = [
                ...(skipped.planned ? [`${skipped.planned} card(s) the plan names`] : []),
                ...(skipped.decided ? [`${skipped.decided} card(s) this call's decide items decided`] : []),
                ...(skipped.held ? [`${skipped.held} card(s) a held decide item covers`] : []),
              ].join(" and ");
              refusedFiles.set(f.index, `its pattern also covers ${what}, which a rule on it would take from the next run on`);
              continue;
            }
            if (!taken.some((t) => t.index === f.index && !unkeepable(t.card))) continue;
            keptRuleFor(f.index, { where: { files: f.files }, as: "none", reason: f.reason, decided: { at: rejectedAt, changeset: label } });
            ruled.add(f.index);
          }
          return ruled;
        };
        const NO_CODE_CARD = "its pattern covers no code card for a rule to hold";
        /** What code an element id in a files item's except names (#1994); set once the reject items are read, and used by the deferred files items too. */
        let elementCodeResolver: (entry: string) => string[] | null = () => null;
        // A preview of a reject with no run's cards in this worktree reads the cards the last preview at this commit showed (#2322):
        // those are the cards the agent was looking at, and nothing is recorded either way.
        // Only for a reject-only call on no changeset, or beside a read of the preview (#2927): a call that also runs, or names a changeset,
        // is not about the preview's cards.
        if (rejects && preview && (previewRead || (decisionsOnly && !changeset && !args.changeset)) && !stored?.cards?.length) {
          const shown = await readJson<StoredCards>(path.join(extractDir(projectRoot), PREVIEW_FILE));
          // A preview read is of the preview just made with this call's arguments.
          const sameRange = previewRead || args.since === undefined || args.since === (shown?.since ?? undefined);
          if (shown && shown.gitHead === head && shown.cards?.length && sameRange) stored = shown;
        }
        if (rejects) {
          const changesetLabel = changeset?.name ?? stored?.changesetName ?? name;
          const changesetRef = { name: changesetLabel, id: changeset?.id ?? null };
          const extractionChangeset = changeset && stored ? changeset : null;
          const graph = extractionChangeset ? await ChangesetGraph.build(model, extractionChangeset) : null;
          // Everything is checked before anything is recorded.
          const relationshipGraph = rejects.relationships.length || rejects.groups.length ? (graph ?? (await ChangesetGraph.build(model, changeset ?? emptyChangeset()))) : null;
          // A files + predicate item stands for each relationship of that predicate whose source element is sourced in those files.
          const groupProblems: RejectProblem[] = [];
          const groupRefs: typeof rejects.relationships = [];
          for (const g of rejects.groups) {
            const hits = relationshipGraph ? relationshipsInFiles(relationshipGraph, g.files, g.predicate) : [];
            // Links the last run only suggested: by the file of the call that suggests them.
            for (const l of stored?.suggestedLinks ?? []) {
              const [source, predicate, target] = l.key.split("::");
              if (predicate === g.predicate && source && target && l.files?.some((f) => fileMatches(f, [g.files])) && !hits.some((h) => h.source === source && h.target === target)) {
                hits.push({ source, predicate, target });
              }
            }
            if (!hits.length) {
              groupProblems.push({ index: g.index, item: `files: ${g.files}, predicate: ${g.predicate}`, status: "no-match", message: `no '${g.predicate}' relationship of '${changesetLabel}' or the model has a source element in '${g.files}'` });
            }
            for (const relationship of hits) groupRefs.push({ relationship, reason: g.reason, index: g.index });
          }
          const fromRelationships = relationshipGraph
            ? relationshipsToReject([...rejects.relationships, ...groupRefs], stored, changeset, relationshipGraph, decisions, changesetLabel)
            : { found: [], problems: [] };
          fromRelationships.problems.push(...groupProblems);
          for (const r of fromRelationships.found) if (rejects.groups.some((g) => g.index === r.index)) rejectedPerItem.set(r.index, (rejectedPerItem.get(r.index) ?? 0) + 1);
          // The code an element names now, in the extraction changeset (or the base) and in the
          // active changeset when it is another (a plan): a files item leaves those cards out, and
          // the cards a plan's elements name (card.planned).
          const filesNow = deferredFiles.length ? [] : rejects.files;
          let modelled: Set<string> | null = null;
          if (filesNow.length) {
            modelled = modelledKeys(graph ?? (await ChangesetGraph.build(model, changeset ?? emptyChangeset())));
            const activeId = await manager.getActiveId();
            const active = activeId && activeId !== changeset?.id ? await manager.load(activeId) : null;
            if (active?.status === "staged") modelledKeys(await ChangesetGraph.build(model, active), modelled);
          }
          // Elements this extraction already staged in those files are decided, not undecided: a files item
          // leaves them alone and counts them (#1861). Unstaging one is a reject of its element id or its card.
          const stagedInFiles = filesNow.length ? stagedExtractedCards(graph, extractionChangeset) : [];
          // An except entry may name any staged element by its id, on the extraction changeset or the active plan: it protects that element's code (#1994).
          const exceptGraphs: ChangesetGraph[] = graph ? [graph] : [];
          if (rejects.files.some((f) => f.except?.length)) {
            const planId = planNow?.id ?? (await manager.getActiveId());
            const active = planId && planId !== changeset?.id ? await manager.load(planId) : null;
            if (active?.status === "staged") exceptGraphs.push(await ChangesetGraph.build(model, active));
          }
          // Whose a file#symbol no run showed is: the model's, this extraction's or the plan's (#2378). Built only when an item names one that way.
          const symbolOwners = async (extraction: ChangesetGraph | null): Promise<(key: string) => string[]> => {
            if (!rejects.cards.some((c) => c.card.includes("#"))) return () => [];
            const graphs = [extraction ?? (await ChangesetGraph.build(model, changeset ?? emptyChangeset()))];
            for (const id of new Set([await manager.getActiveId(), planNow?.id, stored?.previousActive?.id])) {
              const other = id && id !== changeset?.id ? await manager.load(id) : null;
              if (other?.status === "staged") graphs.push(await ChangesetGraph.build(model, other));
            }
            return ownersOfSymbols(graphs);
          };
          elementCodeResolver = (entry: string): string[] | null => {
            for (const g of exceptGraphs) {
              const e = g.elements.get(entry);
              if (!e || e.status === "deleted") continue;
              return (e.sourceReference?.locations ?? []).filter((l) => l.symbol).map((l) => decisionKey(normFile(l.file), l.symbol!));
            }
            return null;
          };
          const stagedElementCards = new Set(stagedInFiles.map((c) => c.cardId));
          const inFiles = filesReject([...(stored?.cards ?? []), ...stagedInFiles], filesNow, changesetLabel, (c) =>
            stagedElementCards.has(c.cardId)
              ? "staged"
              : rejectWaits(c)
              ? "waiting"
              : c.planned
                ? "planned"
                : modelled?.has(decisionKey(normFile(c.file), c.symbol))
                  ? "modelled"
                  : null,
          undefined,
          (c) => !!stored?.rangeOnly && !inPile(c),
          elementCodeResolver
          );
          for (const [index, counts] of inFiles.skipped) skippedPerItem.set(index, counts);
          const filesWaiting = filesWait(inFiles);
          // A card a decide item of this call names is decide's: the reject item says so and records nothing.
          const decideKeys = new Set<string>();
          const runCards: CardRef[] = [...(stored?.cards ?? []), ...((stored?.earlierCards ?? []) as CardRef[])];
          for (const d of decideItems) {
            if (d.card === undefined) continue;
            for (const c of cardsNamed(runCards, d.card)) decideKeys.add(decisionKey(normFile(c.file), c.symbol));
            decideKeys.add(d.card);
          }
          const cardRefs = [...rejects.cards, ...inFiles.refs];
          // Read for a kept item, whose rule is what drift reads, and a route, which a record may spell another way.
          const recorded = rejects.cards.some((c) => keepAt(c.index) || parseRouteReference(c.card)) ? await symbolsOfLandedRecords(projectRoot) : undefined;
          // The routes the code has, read once, when a reject names a route that no card does (#2930).
          let codeRoutes: Array<{ file: string; symbol: string }> = [];
          const rejectables = changesetRejectables(extractionChangeset, graph);
          const carded = [...runCards, ...rejectables];
          if (cardRefs.some((r) => parseRouteReference(r.card) && !cardsNamed(carded, r.card).length)) {
            try {
              const reader = await deps.getAnalyzer(analyzer);
              if (!reader?.codeRoutes) throw new Error(`the ${analyzer} analyzer does not read routes`);
              codeRoutes = await reader.codeRoutes(projectRoot, { codebaseRoot });
            } catch (error) {
              routesUnread = error instanceof Error ? error.message : String(error);
            }
          }
          const prefixesOf = routerPrefixReader((file) => readFileSync(path.join(codebaseRoot, file), "utf-8"));
          const spelled = (file: string, symbol: string) => routeInCode(codeRoutes, prefixesOf(file), file, symbol);
          const fromCards = cardRefs.length
            ? cardsToReject(stored, rejectables, changesetLabel, cardRefs, {
                owners: await symbolOwners(graph),
                read: (file, symbol) => {
                  const at = path.resolve(codebaseRoot, file);
                  if (path.relative(codebaseRoot, at).startsWith("..") || !existsSync(at)) return "no-file";
                  if (routeKey(symbol) === null) return fileHoldsSymbol(codebaseRoot, file, symbol) ? "in-file" : "not-found";
                  // A route the code has, or one written out as a string (a test titled by its route).
                  return spelled(file, symbol) !== undefined || quotesText(at, symbol) ? "in-file" : "not-found";
                },
                recorded: (file, symbol) => recordedSpelling(recorded?.get(decisionKey(file, symbol)), symbol),
                spelled,
              })
            : { found: [], problems: [] };
          const decidedHere: RejectProblem[] = [];
          // A card (or an element's code) that changed since the run was read waits (#2670); the call's other rejects apply.
          const waitingHere: RejectProblem[] = [];
          fromCards.found = fromCards.found.filter((f) => {
            if (!hasChanged(f.file)) return true;
            waitingDecisions.push({ in: "reject", index: f.index, cards: [`${f.file}#${f.symbol}`], files: [normFile(f.file)!] });
            if (!waitingHere.some((p) => p.index === f.index)) {
              waitingHere.push({ index: f.index, item: `card: ${f.symbol}`, status: "waiting", message: `${f.file} changed since the run the card is from was read: nothing recorded for it` });
            }
            return false;
          });
          if (decideKeys.size) {
            const decidedItems = new Set(rejects.cards.filter((c) => decideKeys.has(c.card)).map((c) => c.index));
            fromCards.found = fromCards.found.filter((f) => {
              const decided = decidedItems.has(f.index) || [f.symbol, f.alsoAs].some((s) => s !== undefined && decideKeys.has(decisionKey(normFile(f.file), s)));
              if (decided && !decidedHere.some((p) => p.index === f.index)) {
                decidedHere.push({
                  index: f.index,
                  item: `card: ${f.symbol}`,
                  status: "decided",
                  message: "a decide item of this call names the same card, and decide wins: nothing recorded for it",
                });
              }
              return !decided;
            });
          }
          // An item that names nothing is reported and the rest are recorded (#1213); a call in
          // which no item applies is refused, as a mistyped single reject was before.
          rejectProblems.push(...rejects.problems, ...fromRelationships.problems, ...inFiles.problems, ...fromCards.problems, ...decidedHere, ...waitingHere, ...filesWaiting);
          rejectProblems.sort((a, b) => a.index - b.index);
          if (rejectProblems.length && !fromRelationships.found.length && !fromCards.found.length && !deferredFiles.length && !decidedHere.length && !waitingHere.length && !filesWaiting.length) {
            throw new CLIError(
              `Can't reject: ${rejectProblems.map((p) => `${p.item} (${p.message})`).join("; ")}. Nothing was recorded`,
              ErrorCategory.USER,
              [
                "Pass the cardId (or file#symbol) of a card, or the id of an element this extraction staged",
                "For files, a file, folder or glob relative to the codebase root, as the cards' file gives it (docs/**, scripts/)",
                "For a relationship, source, predicate and target as the staged relationship names them (changeset_show lists them)",
              ]
            );
          }
          const rejectedRelationships = fromRelationships.found;
          const rejected = fromCards.found;
          for (const ref of inFiles.refs) rejectedPerItem.set(ref.index, (rejectedPerItem.get(ref.index) ?? 0) + 1);
          // A kept files item is a rule on its pattern; the cards it covers now are that rule's.
          const filesItems = new Set(filesNow.map((f) => f.index));
          const ruledFiles = keepFilesRules(
            filesNow,
            rejected.map((card) => ({ index: card.index, card })),
            changesetLabel
          );
          // A relationship still staged in the extraction changeset is unstaged; one the base model
          // has stays (rejecting is about what extraction stages).
          const stagedNow = stagedRelationshipAdds(extractionChangeset, relationshipGraph);
          for (const r of rejectedRelationships) {
            if (keepAt(r.index)) {
              keptRuleFor(r.index, {
                relationship: { source: r.source, predicate: r.predicate, target: r.target },
                as: "none",
                reason: r.reason,
                decided: { at: rejectedAt, changeset: changesetLabel },
              });
            } else {
              decisions.notRelationships[r.key] = {
                source: r.source,
                predicate: r.predicate,
                target: r.target,
                reason: r.reason,
                how: "rejected",
                changeset: changesetLabel,
                ...(changeset ? { changesetId: changeset.id! } : {}),
                at: rejectedAt,
              };
              recordedRelationshipsNow.push({ source: r.source, predicate: r.predicate, target: r.target, how: "rejected" });
            }
            const inGraph = relationshipGraph!.getRelationship(r.source, r.predicate, r.target);
            if (stagedNow.has(r.key)) relationshipsToUnstage.push(r);
            else if (inGraph && (inGraph.status === "unchanged" || inGraph.alreadyInBase)) relationshipsInBase.push(r.key);
          }
          const rejectedKeys = new Map<string, string>();
          // An element named by its id is unstaged alone when another element names one of its symbols
          // too (one that this call doesn't reject): the symbol is that element's, not a non-element
          // (#1255). Decided once per element, and only for an element the changeset adds now.
          const rejectedIds = new Set(rejected.flatMap((c) => (c.elementId ? [c.elementId] : [])));
          const aloneOwners = new Map<string, string[]>();
          for (const card of rejected) {
            const id = card.elementId;
            const element = id ? graph?.elements.get(id) : undefined;
            if (!id || aloneOwners.has(id) || !element || element.status !== "added" || element.alreadyInBase) continue;
            const owners = [
              ...new Set(rejected.filter((c) => c.elementId === id).flatMap((c) => otherOwnersOfSymbol(graph, decisionKey(c.file, c.symbol), id))),
            ].filter((o) => !rejectedIds.has(o));
            if (owners.length) aloneOwners.set(id, owners);
          }
          for (const card of rejected) {
            const key = decisionKey(card.file, card.symbol);
            const owners = card.elementId ? aloneOwners.get(card.elementId) : undefined;
            if (card.elementId && owners) {
              symbolKeptFor.set(card.index, owners);
              toUnstage.set(card.elementId, card.symbol);
              continue;
            }
            // The route's spelling, and the one a landed record gives it when that is another path.
            const spellings = [card.symbol, ...(card.alsoAs !== undefined ? [card.alsoAs] : [])];
            for (const symbol of spellings) {
              rejectedKeys.set(decisionKey(card.file, symbol), card.symbol);
              settledNow.push({ file: card.file, symbol });
            }
            const route = routeKey(card.symbol) !== null;
            // A decision is stored once for each key (which a last slash doesn't change); a kept rule, once for each spelling.
            const byKey = [...new Map(spellings.map((symbol) => [decisionKey(card.file, symbol), symbol] as const).reverse())];
            if (card.outsideCards) {
              const also = byKey.length > 1 ? { alsoKey: decisionKey(card.file, card.alsoAs!) } : {};
              outsideCards.set(card.index, { key, ...also, found: card.outsideCards === "in-file", route });
            }
            const sent = parseRouteReference(rejectItems[card.index]?.card ?? "")?.symbol;
            const under = keepAt(card.index) ? spellings : byKey.map(([, symbol]) => symbol);
            if (under.length > 1 || (sent !== undefined && route && sent !== card.symbol)) respelled.set(card.index, under.join(" and "));
            if (keepAt(card.index)) {
              const unseen = route ? `${routesUnread ? "the code's routes could not be read" : "no such route was read in its file"}, so a rule on it may hold nothing (if the code has it, ${routesUnread ? "index the code and call again, or " : ""}write the rule in documentation-robotics/extraction-rules.yaml)` : "its file does not have the symbol's text, so a rule on it may hold nothing";
              const why = card.outsideCards === "not-found" && !card.recorded ? unseen : unkeepable(card);
              if (!why && filesItems.has(card.index) && ruledFiles.has(card.index)) continue;
              if (!why && !filesItems.has(card.index)) {
                // A card kept is a rule on its file and symbol. It was named one at a time, as a recorded
                // decision is.
                for (const symbol of spellings) {
                  keptRuleFor(card.index, {
                    // The file exactly: a path with glob characters names only itself.
                    where: { file: card.file!, symbol: exactly(symbol) },
                    as: "none",
                    reason: card.reason,
                    decided: { at: rejectedAt, changeset: changesetLabel },
                  });
                }
                continue;
              }
              noteNotKept(card.index, why ?? refusedFiles.get(card.index) ?? NO_CODE_CARD);
            }
            for (const [at, symbol] of byKey) {
              decisions.notElements[at] = notElementRecord({ ...card, symbol }, card.reason, "rejected", changesetRef, rejectedAt);
              recordedNow.push({ symbol, file: card.file, how: "rejected" });
            }
          }
          // Elements that name a rejected symbol. One the changeset adds is unstaged when every
          // symbol it names is rejected; one that also names other code stays, and is listed. One
          // the base model has stays (rejecting is about what extraction stages, not what the
          // model says).
          const stagedByExtraction = new Map<string, string>();
          for (const st of stored?.staged ?? []) {
            const key = decisionKey(st.file, st.symbol);
            if (rejectedKeys.has(key)) stagedByExtraction.set(st.id, key);
          }
          for (const e of graph?.elements.values() ?? []) {
            if (e.status === "deleted") continue;
            const keys = new Set(
              (e.sourceReference?.locations ?? []).filter((l) => l.symbol).map((l) => decisionKey(normFile(l.file), l.symbol!))
            );
            const hit = stagedByExtraction.get(e.id) ?? [...keys].find((k) => rejectedKeys.has(k));
            if (!hit) continue;
            if (!stagedByExtraction.has(e.id) && e.sourceReference?.provenance !== "extracted") continue;
            if (e.status !== "added" || e.alreadyInBase) {
              inBase.push(e.id);
              continue;
            }
            const others = [...keys].filter((k) => !rejectedKeys.has(k));
            if (others.length) keptElements.push({ id: e.id, alsoNames: others });
            else toUnstage.set(e.id, rejectedKeys.get(hit)!);
          }
        }
        // Kept reject items go in the project's rules file (a preview writes nothing), and a run applies them.
        if (!preview && rulesToKeep.length) {
          for (const rule of rulesToKeep) await keepRejectRule(rule);
          if (!paging && !decisionsOnly) fileRules = await loadProjectRules(projectRoot);
        }
        if (!preview && (pruned || cleared || clearedRelationships || recordedNow.length || recordedRelationshipsNow.length)) {
          await writeDecisions(projectRoot, decisions);
        }
        const notElementKeys = new Set(Object.keys(decisions.notElements));

        // Unstage what was rejected while staged, with the relationships staged for it, so the
        // decision holds now and not only once the changeset lands. A preview unstages nothing.
        const unstaged: Array<{ id: string; symbol: string; changes: number }> = [];
        const unstageFailed: Array<{ id: string; error: string }> = [];
        for (const [id, symbol] of preview ? [] : toUnstage) {
          const result = await changesetUnstageHandler({ elementId: id, changeset: changeset!.id!, rootPath: args.rootPath });
          const body = JSON.parse((result.content[0] as { text: string }).text) as {
            unstaged?: unknown[];
            unstagedCount?: number;
            error?: string;
            message?: string;
          };
          // unstagedCount is every change removed; unstaged lists only the first of them.
          const removed = body.unstagedCount ?? body.unstaged?.length ?? 0;
          if (result.isError) unstageFailed.push({ id, error: body.error ?? body.message ?? "unstage failed" });
          else if (removed > 0) unstaged.push({ id, symbol, changes: removed });
        }
        const unstagedRels: string[] = [];
        for (const r of preview ? [] : relationshipsToUnstage) {
          const result = await changesetUnstageHandler({
            source: r.source,
            predicate: r.predicate,
            target: r.target,
            changeset: changeset!.id!,
            rootPath: args.rootPath,
          });
          const body = JSON.parse((result.content[0] as { text: string }).text) as {
            unstagedCount?: number;
            error?: string;
            message?: string;
          };
          if (result.isError) unstageFailed.push({ id: r.key, error: body.error ?? body.message ?? "unstage failed" });
          else if ((body.unstagedCount ?? 0) > 0) unstagedRels.push(r.key);
        }
        if ((unstaged.length || unstagedRels.length) && stored && changeset) {
          // The record of what extraction staged no longer holds what was unstaged. Waiting cards
          // become this changeset's record here (adopted, as a run would adopt them).
          const gone = new Set(unstaged.map((u) => u.id));
          const goneRels = new Set(unstagedRels);
          const { pending: wasPending, ...rest } = stored;
          const updated = (stored.updated ?? []).filter((u) => !gone.has(u.id));
          const stagedRelationships = (stored.stagedRelationships ?? []).filter((k) => !goneRels.has(k));
          stored = {
            ...rest,
            changesetId: changeset.id!,
            changesetName: changeset.name,
            staged: (stored.staged ?? []).filter((s) => !gone.has(s.id)),
            ...(updated.length ? { updated } : { updated: undefined }),
            ...(stagedRelationships.length ? { stagedRelationships } : { stagedRelationships: undefined }),
          };
          await writeCardsRecord(projectRoot, changeset.id!, stored);
          if (wasPending) await rm(path.join(extractDir(projectRoot), PENDING_FILE), { force: true });
        }
        if (!preview && (cleared || prunedElement)) await forgetFiles(projectRoot);
        else if (!preview && settledNow.length && changeset?.status === "staged") await settleUndecided(projectRoot, changeset.id!, settledNow);
        if (unstaged.length || unstagedRels.length) await reloadModel(args.rootPath);
        // Each reject item's result, in the shape of the other batch writes (batch-result.ts): counts
        // over the whole call, and in full only the items that did nothing. A preview's say what a
        // call without preview would do (#1322). A files item deferred until the run's decide items
        // applied gets its result once they have.
        const problemAt = new Map(rejectProblems.map((p) => [p.index, p] as const));
        type RejectResult = BatchItemResult & FilesSkipped & { item?: string; recorded?: number; rule?: string; recordedLocally?: number; notKept?: string };
        const rejectItemResult = (index: number): RejectResult => {
          const item = rejectItems[index];
          const problem = problemAt.get(index);
          if (problem) return { index, status: problem.status, item: problem.item, reason: problem.message };
          const kept = keptRejects.get(index);
          const local = notKept.get(index);
          const owners = symbolKeptFor.get(index);
          // An element rejected by its id whose symbol another element names: unstaged alone, nothing recorded (#1255).
          if (owners) {
            return {
              index,
              status: preview ? "would-unstage" : "unstaged",
              notes: [`${item.card} is unstaged and its symbol is not recorded as a non-element: ${owners.join(", ")} name${owners.length === 1 ? "s" : ""} it too.`],
            };
          }
          const outside = outsideCards.get(index);
          const as = respelled.get(index);
          const how = as === undefined ? "as you named it" : `as ${as}`;
          return {
            index,
            ...(outside
              ? outside.found
                ? { notes: [`No run showed ${outside.key} as a card; its file has it. ${preview ? "It would be recorded" : "Recorded"} ${how}.`] }
                : {
                    warnings: [
                      (!outside.route
                        ? `${outside.key}: the file is there but its text does not have that symbol${/[.]/.test(outside.key.slice(outside.key.indexOf("#"))) ? "" : " (a method is named Class.method)"}. `
                        : routesUnread
                          ? `${outside.key}: the code's routes could not be read (${routesUnread}), so it was not checked. `
                          : `${outside.key}: the analyzer reads no such route in that file (codebase_verify lists the routes it reads; it may not read how yours is registered). `) +
                        `${preview ? "It would be recorded" : "Recorded"} ${how}${preview ? "" : kept ? "; if the name is wrong, remove its rule from documentation-robotics/extraction-rules.yaml" : `; if the name is wrong, undo it with clearRejected: ["${[outside.key, ...(outside.alsoKey ? [outside.alsoKey] : [])].join('", "')}"]`}.`,
                    ],
                  }
              : as !== undefined
                ? { notes: [`${preview ? "It would be recorded" : "Recorded"} ${how}.`] }
                : {}),
            status: kept ? (preview ? "would-keep" : "kept") : preview ? "would-record" : "recorded",
            ...(kept ? { rule: kept } : {}),
            ...(item.files !== undefined ? { recorded: rejectedPerItem.get(index) ?? 0 } : {}),
            ...skippedPerItem.get(index),
            // A kept item's cards no rule can hold: recorded in this checkout, with why (#1332).
            ...(local
              ? { recordedLocally: local.cards, notKept: `${local.cards} card(s) recorded for this worktree, not as a rule: ${local.why}` }
              : refusedFiles.has(index)
                ? { notKept: `No rule written: ${refusedFiles.get(index)}` }
                : {}),
          };
        };
        // A decide or reject result lists a few reasons and positions, the rest counted, unless the call asked for more (limit, verbose) or the whole report (#2406).
        const shortened = <R extends Parameters<typeof shortenBatch>[0]>(report: R): R => (args.detail === "full" || args.limit !== undefined || args.verbose ? report : shortenBatch(report));
        const rejectSection = () => {
          const results = rejectItems.map((_, index) => rejectItemResult(index));
          const recordedLocally = !preview && results.some((r) => r.status === "recorded" || r.recordedLocally);
          const skippedModelled = results.reduce((n, r) => n + (r.modelled ?? 0) + (r.planned ?? 0) + (r.decided ?? 0) + (r.staged ?? 0) + (r.untouched ?? 0) + (r.waiting ?? 0) + (r.held ?? 0), 0);
          return {
            ...(rejectItems.length
              ? {
                  reject: {
                    ...batchReport(results, { verbose: args.verbose, limit: args.limit, written: ["recorded", "kept", "would-record", "would-keep"] }),
                    ...(preview ? { preview: "Nothing was recorded, kept or unstaged: each item says what it would do." } : {}),
                    ...(skippedModelled
                      ? {
                          leftOut:
                            `${skippedModelled} card(s) in the files named were left out, counted per item: modelled (an element names the symbol now), ` +
                            "planned (an element of the plan names it: stage it as the plan's type), waiting (its file changed since the run was read), decided (this call's decide items decided it), held (a decide item held for confirm covers it), staged (an element this extraction already staged for it: reject its id or its card to unstage it) or untouched (a symbol a since run's range did not touch: " +
                            "files covers the cards the range changed; add untouched: true to the item to record those too).",
                        }
                      : {}),
                    ...(recordedLocally
                      ? {
                          local:
                            "Recorded for this worktree only: later runs here leave them out (git does not track the record; clearRejected forgets one). keep: true on an item writes it " +
                            `as a rule to documentation-robotics/${PROJECT_RULES_FILE} instead (commit that file), and decide with keep: true retires the recorded decisions its rule covers.`,
                        }
                      : {}),
                  },
                }
              : {}),
            ...(unstaged.length
              ? {
                  unstaged: {
                    items: unstaged,
                    note: `Rejected while staged: unstaged from '${changeset!.name}', with the relationships staged for them (changes counts both).`,
                  },
                }
              : {}),
            ...(preview && (toUnstage.size || relationshipsToUnstage.length)
              ? {
                  wouldUnstage: {
                    elements: [...toUnstage.keys()],
                    relationships: relationshipsToUnstage.map((r) => r.key),
                    note: `Staged in '${changeset?.name ?? name}' now: a call without preview unstages them.`,
                  },
                }
              : {}),
            ...(unstagedRels.length
              ? { unstagedRelationships: { items: unstagedRels, note: `Rejected while staged: unstaged from '${changeset!.name}'.` } }
              : {}),
            ...(unstageFailed.length ? { unstageFailed } : {}),
            ...(inBase.length
              ? { inModel: { ids: [...new Set(inBase)], note: "Already in the base model: rejecting doesn't remove them. model_delete them if they should go." } }
              : {}),
            ...(relationshipsInBase.length
              ? {
                  relationshipsInModel: {
                    items: relationshipsInBase,
                    note: "Already in the base model: rejecting doesn't remove them. relationship_delete them if they should go.",
                  },
                }
              : {}),
            ...(keptElements.length
              ? {
                  kept: {
                    items: keptElements,
                    note: "Still staged: each also names code that wasn't rejected (alsoNames). Unstage it with changeset_unstage, or drop the rejected location with model_update, if it should change.",
                  },
                }
              : {}),
          };
        };

        // What a preview reports as recorded is what the checkout holds, not what it would hold.
        const onDisk = preview ? await readDecisions(projectRoot) : decisions;
        if (decisionsOnly) {
          const rerunName = changeset?.name ?? stored?.changesetName;
          const rerun = rerunName ? `changeset: "${rerunName}"` : "the arguments of the last run";
          const applied = rejectItems.length - problemAt.size;
          return jsonResult(
            {
              changeset: changeset ? { id: changeset.id, name: changeset.name } : null,
              ...(preview ? { preview: true } : {}),
              ...notElementsResult(onDisk, 0, preview ? [] : recordedNow, preview ? 0 : cleared, MAX_LISTED, args.verbose),
              ...notRelationshipsResult(onDisk, 0, preview ? [] : recordedRelationshipsNow, preview ? 0 : clearedRelationships, MAX_LISTED, args.verbose),
              ...(preview && (cleared || clearedRelationships) ? { wouldClear: { elements: cleared, relationships: clearedRelationships } } : {}),
              ...rejectSection(),
              ...waitingSection(),
              message: preview
                ? `Preview: nothing was recorded, cleared, kept or unstaged. ${applied} of ${rejectItems.length} reject item(s) would apply` +
                  `${cleared || clearedRelationships ? `, and ${cleared + clearedRelationships} decision(s) would be cleared` : ""}.`
                : unstaged.length || unstagedRels.length
                  ? `Recorded, and unstaged ${[
                      ...(unstaged.length ? [`${unstaged.length} element(s)`] : []),
                      ...(unstagedRels.length ? [`${unstagedRels.length} relationship(s)`] : []),
                    ].join(" and ")} it had staged; nothing was extracted.`
                  : rejectProblems.length
                    ? `Recorded ${applied} of ${rejectItems.length} reject item(s); ${problemAt.size} ${waitingDecisions.length ? "waited or named nothing" : "named nothing"} (reject.attention). Nothing was extracted or staged.`
                    : "Recorded; nothing was extracted or staged.",
              next: preview
                ? ["To record them, call codebase_extract with the same arguments and no preview."]
                : [
                    `Call codebase_extract with ${rerun} to refresh the cards: it leaves out what is recorded, and says how many.`,
                    ...(keptRejects.size ? [`This call kept rule(s) in documentation-robotics/${PROJECT_RULES_FILE}: commit that file with the model, so other checkouts apply them.`] : []),
                  ],
            },
            { compact: true }
          );
        }

        // Later pages, views and lists: the last run's record, marking any card the agent has modelled since.
        if (paging) {
          if (previewRead) {
            stored = await readJson<StoredCards>(path.join(extractDir(projectRoot), PREVIEW_FILE));
            changeset = null;
            if (!stored) {
              throw new CLIError("No preview to read: preview: true with view, list or page reads the last preview's cards and lists", ErrorCategory.USER, [
                "Call codebase_extract with preview: true and the run's arguments first",
              ]);
            }
          }
          // A paging read that names a changeset and gives an intent makes the changeset, as any run does (#2493): the run that left these
          // cards waiting made none, and the call that names it with its purpose is the one the answer's next step points at.
          let createdHere = false;
          if (!previewRead && args.intent && namedChangeset && !changeset && stored?.pending && stored.changesetName === namedChangeset && makesOnIntent(stored)) {
            changeset = await manager.create(namedChangeset, args.intent, { kind: "extract" });
            createdHere = true;
            if (!(await manager.getActiveId())) await manager.setActive(changeset.id!);
            await reloadModel(args.rootPath);
            name = changeset.name;
          }
          if (!stored) {
            // A run's record stays with its changeset: one that is no longer the active one is named, never said not to exist (#2904).
            const last = !changeset && !args.changeset && !asked ? await latestRun(projectRoot, manager) : null;
            throw new CLIError(
              changeset
                ? `No cards recorded for '${changeset.name}'`
                : args.changeset
                  ? `No extraction changeset or run record named '${name}' yet: nothing has been read or created under that name`
                  : last
                    ? `The last run's record in this checkout belongs to changeset '${last.name}', which is not active, so a view or list with no changeset does not read it: nothing was read or created`
                    : "No run has been made in this checkout yet, so there is nothing for this list or view to read: nothing was read or created",
              ErrorCategory.USER,
              last
                ? [
                    `Call codebase_extract with changeset: "${last.name}" and the same view or list to read it (that run was read at ${last.record.gitHead.slice(0, 7)}${last.record.since ? `, with since: "${last.record.since}"` : ""})`,
                    "Or call codebase_extract without page, view or list to run again (add since for a range)",
                  ]
                : await noRecordHints(projectRoot, name, !!changeset, !!args.intent, !!args.changeset)
            );
          }
          const runName = changeset?.name ?? stored.changesetName;
          // The code moved since the run: its record is still read (#2054), with what the commits since changed among the cards' files, for the agent to weigh.
          let stale: Record<string, unknown> | undefined;
          // The run call that reads the code as it is now: the run's own changeset, since and layers (#2538). After a new commit it is a run
          // with no view, which re-runs on a fresh index too; on a stale index view: {} indexes first and re-runs, then answers with its cards.
          // A landed record takes no run: the call that reads the code now names no changeset.
          const landedRecord = changeset?.status === "recorded";
          // With no changeset to carry the run's limit (#2444), the call names it.
          const runCall = runCallArgs({ changeset: landedRecord ? undefined : runName, since: stored.since, layers: stored.layers, files: landedRecord ? stored.limitedTo?.asked : undefined }) || "no arguments";
          const refresh = `${runCall}, view: {}`;
          // A preview read is sent to a preview again, never to a run that stages (#2833). It says what the preview had and leaves the
          // call to the agent: a changeset may have landed or gone since, so no copy of that call is sure to run.
          const had = previewRead
            ? runCallArgs({
                ...stored.previewOf,
                since: stored.since,
                layers: stored.previewOf?.layers ?? stored.layers,
                files: stored.previewOf?.files ?? stored.limitedTo?.asked,
              })
            : "";
          const previewAgain = `call codebase_extract with preview: true${had ? ` and that preview's arguments (it had ${had})` : ""}, then read it with preview: true, view: {}`;
          if (stored.gitHead !== head) {
            // A later commit that touches none of the files the cards are in leaves them as read (#1697).
            const changed = filesChangedBetween(codebaseRoot, stored.gitHead, head);
            const cardFiles = new Set(stored.cards.map((c) => normFile(c.file)).filter(Boolean));
            const touched = changed ? changed.filter((f) => cardFiles.has(normFile(f))) : undefined;
            // A record with no cards has no file to check the commits against: it is read as of its commit, and says so.
            if (!changed || touched!.length > 0 || !cardFiles.size) {
              stale = {
                readAt: stored.gitHead.slice(0, 7),
                now: head.slice(0, 7),
                ...(touched?.length ? { changedCardFiles: { total: touched.length, files: touched.slice(0, 5) } } : {}),
                note:
                  `'${runName}' was read at ${stored.gitHead.slice(0, 7)}; the code is now at ${head.slice(0, 7)}` +
                  (touched?.length
                    ? `, and the commits since changed ${touched.length} file(s) the cards are in`
                    : changed
                      ? ""
                      : " (the files they changed could not be read)") +
                  `. The record is read as it was: check it against the code` +
                  (previewRead
                    ? `. To read the code as it is now, ${previewAgain}.`
                    : `, and call codebase_extract with ${runCall} to read the code as it is now (it indexes first when the index is stale).`),
              };
            }
          }
          // The index is stale and this read did not index (#2538): the record is read all the same, and says the run call that reads the code now.
          if (!stale && indexJudgement.state === "stale") {
            stale = {
              index: "stale",
              note:
                `The index is stale (${indexJudgement.reason}); this read takes '${runName}' as it was recorded. ` +
                // A preview never indexes.
                (!previewRead
                  ? `Call codebase_extract with ${refresh} to index and read the code as it is now.`
                  : `Run codebase_index, then ${previewAgain}.`),
            };
          }
          const otherRecords = namedChangeset ? undefined : await otherRecordsNote(projectRoot, stored, previewRead);
          // A landed record's changes are in the model already.
          const graph = await ChangesetGraph.build(model, changeset && !landedRecord ? changeset : emptyChangeset());
          const modelledAt = new Map<string, string>();
          const referencedCount = new Map<string, number>();
          for (const e of graph.elements.values()) {
            if (e.status === "deleted") continue;
            for (const l of e.sourceReference?.locations ?? []) {
              if (l.symbol) modelledAt.set(`${l.file}#${l.symbol}`, e.id);
              const file = normFile(l.file);
              if (file) referencedCount.set(file, (referencedCount.get(file) ?? 0) + 1);
            }
          }
          const live = stored.cards
            .filter((c) => {
              // A check-again card stays one until its symbol is recorded again with the code it has now.
              const key = decisionKey(c.file, c.symbol);
              return !notElementKeys.has(key) || (!!c.checkAgain && decisions.notElements[key]?.code?.codeHash !== c.code?.codeHash);
            })
            .map((c) => {
              if (c.checkAgain) return unstagedSince(c, graph);
              const modelled = c.file ? modelledAt.get(`${c.file}#${c.symbol}`) : undefined;
              return modelled ? { ...c, modelled } : c;
            });
          // A since run's pile is what the range changed, unless the view asks for the rest.
          const view: CardFilter = { ...(args.view ?? {}) };
          if (stored.rangeOnly && view.changed === undefined) view.changed = true;
          const cards = filterCards(live, view);
          // What the default pile leaves out: cards of the same view that the range did not touch.
          const untouched = stored.rangeOnly && view.changed === true ? filterCards(live, { ...view, changed: false }).length : 0;
          const readHeader = {
            changeset: changeset ? { id: changeset.id, name: changeset.name } : null,
            ...(previewRead
              ? { preview: true, note: previewReadNote(stored) }
              : changeset
                ? landedRecord
                  ? { note: `'${changeset.name}' is the record kept after its plan landed: its cards and lists are read as they were, and nothing is decided or staged into it.` }
                  : createdHere
                  ? { created: `Made the as-built changeset '${changeset.name}' from this call's intent, with the run's purpose${(await manager.getActiveId()) === changeset.id ? ", and made it active" : ""} (it holds the cards below, none staged).` }
                  : {}
                : { pending: noChangesetYet(runName, stored) }),
            ...(stale ? { stale } : {}),
            ...(otherRecords ? { otherRecords } : {}),
            scope: { since: stored.since, layers: stored.layers ?? "all", ...(stored.limitedTo ? { limitedTo: limitBlock(stored.limitedTo) } : {}) },
            // Landing changed the base model, and a landed record is not refreshed.
            ...(stored.baseModified !== baseModified && !landedRecord
              ? {
                  warning:
                    "The base model changed since these cards were read; " +
                    (previewRead ? `to refresh them, ${previewAgain}.` : "call codebase_extract without page, view or list to refresh them."),
                }
              : {}),
          };
          const filtered = args.view && Object.keys(args.view).length ? { view: args.view } : {};
          if (args.list !== undefined) {
            const limit = listPageLimit(args.limit, args.list === "groups" ? DEFAULT_GROUPS : MAX_LISTED, args.list);
            const offset = args.offset ?? 0;
            const narrowedTo = listFiles;
            const storedLists: Record<string, unknown[]> = {
              ...(stored.lists ?? {}),
              groups: groupCards(cards, referencedCount, { depth: args.groupDepth ?? DEFAULT_GROUP_DEPTH, since: !!stored.since, byFile: args.groupBy === "file" }),
              notElements: notElementItems(decisions, narrowedTo),
              notRelationships: notRelationshipItems(decisions),
            };
            const listName = args.list === "ruleDecided" ? (args.rule ? `ruleDecided:${args.rule}` : "") : args.list;
            // A list the run answers when it has items is empty, not missing, when it has none (#1992): total 0 is an answer.
            // A rule that decided nothing in the run has an empty list too (#2460).
            const recordedItems = storedLists[listName] ?? ((RUN_LISTS as readonly string[]).includes(args.list) && (args.list !== "ruleDecided" || args.rule) ? [] : undefined);
            // suggestedLinks read by the conditions acceptLinks takes (#2476): the same rule matches them (acceptLinks stages those without a conflict or a missing end).
            // One to or from an element unstaged since the run is no longer a suggestion (#2832).
            const gone = previewRead ? undefined : unstagedIds(changeset, model);
            const linksInRecord =
              args.list === "suggestedLinks" ? (recordedItems as ListedSuggestedLink[] | undefined)?.filter((l) => !gone?.has(l.source) && !gone?.has(l.target)) : undefined;
            const linkRead = linksInRecord && args.linkFilter ? suggestedLinkMatches(args.linkFilter, linksInRecord) : undefined;
            const listed = linkRead ? linkRead.matched : (linksInRecord ?? recordedItems);
            // notElements is narrowed as it is read from the decisions; a run's own lists, here.
            const narrowed = narrowedTo && listed && args.list !== "notElements" ? (listed as Parameters<ReturnType<typeof namedBy>>[0][]).filter(namedBy(narrowedTo)) : listed;
            // Which element each case's sketch is, as the record has it now: decided since the run or not.
            const items =
              args.list === "notFollowed"
                ? (narrowed as Array<{ file: string; symbol: string }> | undefined)?.map((row) => {
                    const element = modelledAt.get(`${row.file}#${row.symbol}`);
                    return element ? { ...row, element } : row;
                  })
                : narrowed;
            if (!items) {
              if (args.list === "ruleDecided") {
                // Without rule: the rules that decided something in the run, each a call that lists them (#2460).
                const rules = Object.keys(storedLists).filter((key) => key.startsWith("ruleDecided:")).map((key) => key.slice("ruleDecided:".length)).sort();
                throw new CLIError('list: "ruleDecided" needs rule: the name of the project rule whose decisions to list', ErrorCategory.USER, [
                  rules.length > 0
                    ? `Rules that decided something in the last run: ${rules.join(", ")}. Call codebase_extract with list: "ruleDecided", rule: "${rules[0]}" for the first.`
                    : "No rule decided anything in the last run: list: \"ruleDecided\" with any rule answers empty.",
                ]);
              }
              throw new CLIError(`The last run of '${runName}' has no list '${args.list}'`, ErrorCategory.USER, [
                `The lists list takes: ${[...RUN_LISTS].join(", ")}`,
              ]);
            }
            const extra =
              args.list === "groups"
                ? `${args.groupBy ? `, groupBy: "${args.groupBy}"` : ""}${args.groupDepth ? `, groupDepth: ${args.groupDepth}` : ""}${args.view ? `, view: ${JSON.stringify(args.view)}` : ""}`
                : args.rule
                  ? `, rule: "${args.rule}"`
                  : linkRead
                    ? `, linkFilter: ${JSON.stringify(args.linkFilter)}`
                    : narrowedTo
                      ? `, files: ${JSON.stringify(narrowedTo)}`
                      : "";
            return jsonResult(
              listWithinBudget(items, offset, limit, (held) => asPreviewReads(previewRead, {
                ...readHeader,
                list: args.list,
                ...(args.rule ? { rule: args.rule } : {}),
                ...(args.list === "ruleDecided" && !storedLists[listName]
                  ? (() => {
                      // Empty is an answer, but a misspelled rule reads the same: name the rules that did decide something (#2460).
                      const decided = Object.keys(storedLists).filter((key) => key.startsWith("ruleDecided:")).map((key) => key.slice("ruleDecided:".length)).sort();
                      return { ruleNote: `Rule '${args.rule}' decided nothing in the last run of '${runName}'. Rules that decided something: ${decided.join(", ") || "none"}.` };
                    })()
                  : {}),
                ...filtered,
                ...(narrowedTo ? (args.list === "notElements" ? notElementsNarrowed(decisions, narrowedTo, items.length) : { files: narrowedTo, inAll: recordedItems?.length ?? 0 }) : {}),
                ...(args.list === "groups" ? { cards: cards.length, ...(untouched ? { untouched } : {}) } : {}),
                ...(args.list === "rangeFiles" ? { files: rangeCoverage(items as RangeFile[]).counts, note: items.length ? RANGE_FILES_NOTE : "The run had no since, so no range of files to account for." } : {}),
                ...(args.list === "notElementsInRange" && !items.length && !stored?.since ? { note: 'The run had no since, so no range to compare. list: "notElements" has every recorded decision.' } : {}),
                ...(args.list === "contentChanges" ? contentChangesUnit(contentChangeFiles(items as ContentChangeGroup[])) : {}),
                ...(args.list === "usedByChanged" && items.length ? { note: USED_BY_CHANGED_NOTE } : {}),
                ...(linksInRecord
                  ? {
                      // The true totals of what this read lists, by group, so a large set can be read by the group that matters (#2476).
                      ...(linkRead
                        ? {
                            linkFilter: args.linkFilter,
                            suggestedInAll: linksInRecord.length,
                            ...(linkRead.noConfidence
                              ? { noRecordedConfidence: `${linkRead.noConfidence} suggested link(s) meet the filter's other conditions but record no resolution confidence (a tests link inferred from a test file's name has none), so minConfidence matches none of them: leave it out to read them.` }
                              : {}),
                            ...(!linkRead.matched.length
                              ? { matchedNothing: `No suggested link meets linkFilter: ${linksInRecord.length} are suggested in all (list: "suggestedLinks" without linkFilter lists them; byEdge and byPredicate below count them).` }
                              : {}),
                          }
                        : {}),
                      byEdge: tally(linkRead && linkRead.matched.length ? linkRead.matched : linksInRecord, (l) => l.by.replace(/^edge:/, "")),
                      byPredicate: tally(linkRead && linkRead.matched.length ? linkRead.matched : linksInRecord, (l) => l.predicate),
                    }
                  : {}),
                ...(() => {
                  // A page holds at most the limit and keeps the whole answer within the response budget (#1671, #2589): a list of heavy items (links with their call sites) comes in pages that fit one result.
                  const call = (next: number) =>
                    `Call codebase_extract with ${landedRecord ? `changeset: "${runName}", ` : ""}list: "${args.list}"${extra}${args.limit === undefined ? "" : `, limit: ${limit}`} and offset: ${next} for the next ones.`;
                  return {
                    ...pageOf(items, held, offset, call),
                    ...(held < Math.min(limit, items.length - Math.min(offset, items.length))
                      ? { fewerThanLimit: `This page holds ${held} item(s), fewer than the limit (${limit}), to stay under about ${Math.round((listBytes ?? RESPONSE_BUDGET_BYTES) / 1024)} KB; the total is the true count.` }
                      : {}),
                  };
                })(),
              }), listBytes),
              { compact: true }
            );
          }
          const pageNumber = args.page ?? 1;
          const layout = pageLayout(args);
          const inLayout = inLayoutOrder(cards, layout);
          const readFolded = foldedForReading(inLayout, stored.since ?? undefined, graph.elements.values());
          const p = page(readFolded.cards, pageNumber, effectivePageSize, args.offset);
          const nextOffset = args.offset === undefined ? undefined : args.offset + p.items.length;
          const viewArg = viewCallArgs(args, previewRead ? undefined : args.changeset);
          // The cards this page lists are in the agent's view: a decide item covering only those needs no confirm (#1941). The whole page: one cut for size
          // says which cards it left out and the call that reads them (fitCards), so they are cards of the page the agent was told about, not held for it (#2614).
          // Not for cards of a run the code has moved on from (stale): they are read, not offered to decide.
          if (!previewRead && !stale && !landedRecord) await writeShown(projectRoot, runName, head, listedCards(p.items), codebaseRoot);
          return jsonResult(
            asPreviewReads(previewRead, fitCards(p.items, p, (items, fit) => ({
              ...readHeader,
              ...fitNotes(fit),
              ...filtered,
              undecided: undecidedSection(
                p,
                items,
                fit,
                {
                  ...readFolded.extra,
                  // total counts cards, not the groups some of them fold into: the one number of the cards left (#2160).
                  ...(readFolded.cards.length !== inLayout.length ? { total: inLayout.length } : {}),
                  ...(untouched
                    ? { untouched: { total: untouched, more: `Symbols in the changed files that the range did not touch: call codebase_extract with ${landedRecord ? `changeset: "${runName}", ` : ""}view: ${JSON.stringify({ ...(args.view ?? {}), changed: false })} to list them.` } }
                    : {}),
                },
                layout
              ),
              ...notElementsResult(onDisk, stored!.cards.length - live.length, preview ? [] : recordedNow, preview ? 0 : cleared, fit.listLimit, args.verbose),
              ...notRelationshipsResult(onDisk, 0, preview ? [] : recordedRelationshipsNow, preview ? 0 : clearedRelationships, fit.listLimit, args.verbose),
              ...rejectSection(),
              ...(fit.readOn
                ? { next: `This page was cut to keep the response small: for the cards after it, ${fit.readOn}.` }
                : nextOffset !== undefined
                  ? nextOffset < p.total && p.items.length
                    ? { next: `Call codebase_extract with ${viewArg}offset: ${nextOffset} and pageSize: ${p.pageSize} for the next cards.` }
                    : {}
                  : pageNumber < p.pages
                  ? { next: `Call codebase_extract with ${viewArg}page: ${pageNumber + 1}${args.pageSize ? `, pageSize: ${p.pageSize}` : ""} for the next cards.` }
                  : {}),
            }), viewArg, { compact: args.detail === "compact", full: args.detail === "full" })),
            { compact: true }
          );
        }
        // Uncommitted source edits, deletes and renames the index hasn't seen, from the shared
        // freshness rule (judgeIndex, which honours deps.sourceEdits).
        const edited = indexJudgement.editedSince;

        // What the model has: the base, plus the extraction changeset's own changes when it exists.
        let working: Changeset = changeset ?? emptyChangeset();
        let before = await ChangesetGraph.build(model, working);
        ranStages.push(`building the model graph (${Math.round((Date.now() - startedAt) / 1000)} s in)`);
        const referenced = new Set<string>();
        /** Elements sourced to each file: what the triage groups say the model already has there. */
        const referencedCount = new Map<string, number>();
        const liveKeys = new Set<string>();
        const liveIds = new Set<string>();
        // The elements this changeset adds, by the symbols they name: a card the agent staged.
        const addedAt = new Map<string, string>();
        /** The same symbols as the elements spell them: a key is not (a route's parameters). */
        const addedSymbols = new Map<string, { file: string; symbol: string }>();
        const readLive = () => {
          for (const held of [referenced, referencedCount, liveKeys, liveIds, addedAt, addedSymbols]) held.clear();
          for (const e of before.elements.values()) {
            if (e.status === "deleted") continue;
            liveIds.add(e.id);
            for (const l of e.sourceReference?.locations ?? []) {
              const file = l.file?.replace(/\\/g, "/").replace(/^\.\//, "");
              if (file) {
                referenced.add(file);
                referencedCount.set(file, (referencedCount.get(file) ?? 0) + 1);
              }
              if (!l.symbol) continue;
              const key = decisionKey(file || null, l.symbol);
              liveKeys.add(key);
              if (e.status === "added" && !e.alreadyInBase && !addedAt.has(key)) {
                addedAt.set(key, e.id);
                if (file) addedSymbols.set(key, { file, symbol: l.symbol });
              }
            }
          }
        };
        readLive();

        // Elements this tool staged into the changeset that the agent unstaged from it (the
        // changeset keeps a tombstone of the unstaged add): not elements, while it stays staged.
        const storedBefore = stored;
        const unstagedAdds = new Set(
          (changeset?.unstaged ?? []).filter((t) => !t.rewritten && t.change.type === "add").map((t) => t.change.elementId)
        );
        // Those a run was unstaging when it was cut off were no decision of the agent's.
        for (const id of storedBefore?.leaving ?? []) unstagedAdds.delete(id);
        let stillStaged: StagedBySymbol[] = [];
        /** The code of the last run's cards: a check-again card was shown the code as it changed, not as the element was decided on. */
        const codeNow = new Map((storedBefore?.cards ?? []).flatMap((c) => (c.code ? [[decisionKey(c.file, c.symbol), c.code] as const] : [])));
        for (const st of storedBefore?.staged ?? []) {
          const key = decisionKey(st.file, st.symbol);
          if (liveIds.has(st.id) || liveKeys.has(key)) {
            stillStaged.push(st);
          } else if (unstagedAdds.has(st.id) && !decisions.notElements[key]) {
            decisions.notElements[key] = {
              file: st.file,
              symbol: st.symbol,
              label: st.label,
              ...(codeNow.has(key) || st.code ? { code: codeNow.get(key) ?? st.code } : {}),
              reason: `${st.id} was staged by codebase_extract and then unstaged`,
              how: "unstaged",
              changeset: changeset!.name,
              changesetId: changeset!.id!,
              at: new Date().toISOString(),
            };
            notElementKeys.add(key);
            recordedNow.push({ symbol: st.symbol, file: st.file, how: "unstaged" });
          }
        }
        // Cards of earlier runs the agent has staged since (model_add with the card's file and
        // symbol): recorded with the element staged for them, so the record of what extraction
        // staged covers what came from its cards too (changeset_verify reads it).
        const recorded = new Set(stillStaged.map((st) => `${st.id} ${decisionKey(st.file, st.symbol)}`));
        for (const c of [...(storedBefore?.cards ?? []), ...(storedBefore?.earlierCards ?? [])]) {
          const key = decisionKey(c.file, c.symbol);
          const id = addedAt.get(key);
          if (!id || recorded.has(`${id} ${key}`)) continue;
          recorded.add(`${id} ${key}`);
          const element = before.getElement(id);
          stillStaged.push({ id, file: c.file, symbol: c.symbol, label: c.label, ...(c.code ? { code: c.code } : {}), ...stagedAs(element?.name, element?.attributes), origin: { by: "agent" } });
        }
        // Relationships this tool staged into the changeset that are gone from it while both ends
        // stay (the agent unstaged them), and those of extraction changesets that landed without
        // them: not relationships, so later runs don't stage them again.
        const live = (id: string) => liveIds.has(id);
        const relationshipsBefore = unstagedRelationships(storedBefore, changeset, live);
        for (const r of relationshipsBefore.unstaged) {
          if (decisions.notRelationships[r.key]) continue;
          decisions.notRelationships[r.key] = {
            source: r.source,
            predicate: r.predicate,
            target: r.target,
            reason: "staged by codebase_extract and then unstaged",
            how: "unstaged",
            changeset: changeset!.name,
            changesetId: changeset!.id!,
            at: new Date().toISOString(),
          };
          recordedRelationshipsNow.push({ source: r.source, predicate: r.predicate, target: r.target, how: "unstaged" });
        }
        if (!preview) {
          const landedUnstages = await recordLandedUnstages(projectRoot, manager, decisions, live, (key) => liveKeys.has(key));
          for (const e of landedUnstages.elements) notElementKeys.add(decisionKey(e.file, e.symbol));
          recordedNow.push(...landedUnstages.elements);
          recordedRelationshipsNow.push(...landedUnstages.relationships);
        }
        if (!preview && (recordedNow.some((r) => r.how === "unstaged") || recordedRelationshipsNow.length)) await writeDecisions(projectRoot, decisions);

        // With since: only code and infrastructure (SQL, compose and Kubernetes YAML, Dockerfiles).
        // DR's own folders are out already; leave out other files that no element names (docs,
        // lockfiles). Decision records the range changed come back in below, once extraction has
        // said which files they are.
        let rangeChanges: CodeChangesResult | null = null;
        let inCodeScope: ((file: string) => boolean) | null = null;
        /** Git's account of the range as it was read, before it is cut to code: what a saved run keeps. */
        const changesRead = changes;
        /** The range cut to code, before a limited run or a narrowed re-run cuts it further. */
        let codeRange: CodeChangesResult | null = null;
        let rangeLimit: RangeLimit | null = null;
        if (changes) {
          const drDirs = [path.join(projectRoot, "documentation-robotics"), path.join(projectRoot, ".dr")]
            .map((d) => path.relative(codebaseRoot, d).split(path.sep).join("/"))
            .filter((d) => d && !d.startsWith(".."));
          rangeChanges = scopeChanges(changes, (f) => !inDirs(f, drDirs));
          const wholeRange = rangeChanges;
          // A limited run sees only its files of the range (#2444): every pass below reads this account.
          if (limit) {
            rangeLimit = limitRange(rangeChanges, limit, since!, codebaseRoot);
            const covered = new Set(rangeLimit.limitedTo.files);
            rangeChanges = scopeChanges(rangeChanges, (f) => covered.has(f));
            if (holdsRun && stored?.limitedTo && partial()) rangeLimit = readBefore(rangeLimit, stored.limitedTo.files, name);
          }
          const readBySaved = saved?.run.readFiles ? new Set(saved.run.readFiles) : null;
          const ofRange = changes.changed;
          // From a saved run, the changed files in scope are the ones it read: an element added since names no file into it.
          inCodeScope = (f) =>
            readBySaved && ofRange.has(f) ? readBySaved.has(f) : isExtractedFile(f) || referenced.has(f);
          changes = scopeChanges(rangeChanges, inCodeScope);
          // Not cut to the files a saved run read: its graph holds the whole range's symbol lines.
          codeRange = scopeChanges(wholeRange, (f) => isExtractedFile(f) || referenced.has(f));
        }
        // A narrower re-run (files, forAdded): inside the run's range, never beyond it.
        let narrowing = narrowRerun({
          files: narrowFiles,
          forAdded: args.forAdded === true,
          layers: argLayers,
          recordLayers,
          // The pass that accepts links is for the elements just staged too (#1664): their files are read again.
          stagedIds: new Set(acceptsInRun ? [] : (stored?.staged ?? []).map((st) => st.id)),
          elements: before.elements.values(),
        });
        if (narrowing && args.forAdded && !narrowing.files.size) {
          return jsonResult(
            {
              changeset: changeset?.name ?? name,
              nothingToRun: true,
              message:
                "No element with a source file and in these layers was found among those added since the run (elements the run staged, and ones an earlier forAdded pass already recorded, are not read again), so there is nothing to read. Nothing was read or staged. " +
                "Add the elements with model_add (sourceFile and sourceSymbol) first, or call codebase_extract with files or layers to narrow the pass yourself.",
            },
            { compact: true }
          );
        }
        // An incremental since re-run (#2565): an earlier run of this range, read at an ancestor of HEAD, stands in for the files
        // the commits since left alone: only the others are read again, and the whole range is planned again (#2670).
        // A run that decides, rejects, accepts, narrows itself, previews, asks for clusters or Tier 1's band reads the whole range, as before.
        // What shapes the symbols read besides their files' code: DR's own version (its card builder, Tier 0 rules and mappings) and
        // the .cbmignore that decides which files the graph has. The project's rules and Tier 1 are planning's, read fresh.
        const cbmignoreText = (() => {
          try {
            return readFileSync(path.join(codebaseRoot, ".cbmignore"), "utf-8");
          } catch {
            return null;
          }
        })();
        const basisReadWith = createHash("sha1")
          .update(JSON.stringify({ dr: await getCliVersion(), cbmignore: cbmignoreText }))
          .digest("hex")
          .slice(0, 16);
        const basisAnalyzer = `${analyzer}@${freshness.meta?.analyzer_version ?? "?"}`;
        // The routes with no file of their own the range reaches (#2565): read once a since run needs them, to compare or to record.
        const readRoutesNow = () =>
          routeReach(
            changes!.changed,
            backend?.withCodeGraph ? () => backend.withCodeGraph!(projectRoot, (g) => g.rows(ROUTE_EDGE_FILES), { codebaseRoot }) : undefined
          );
        let routesNow: { reach: string[] } | { error: string } | null = null;
        let incrementalPlan: IncrementalPlan | null = null;
        /** What an incremental re-run takes from the earlier run: the files it doesn't read again, and their symbols. */
        let carriedNodes: { files: Set<string>; nodes: GraphNode[] } | null = null;
        let wholeRead: WholeRead | null = null;
        const mayRunIncrementally =
          !saved && !!since && !!changes && !narrowing && !preview && !decideItems.length && !rejectItems.length && args.clearRejected === undefined &&
          !acceptsInRun && !acceptTier1 && !args.clusters;
        if (mayRunIncrementally) {
          const candidates: StoredCards[] = [];
          if (holdsRun) candidates.push(stored!);
          else if (!stored) {
            if (pendingRecord?.pending) candidates.push(pendingRecord);
            const lastRun = await readJson<StoredCards>(path.join(extractDir(projectRoot), LAST_RUN_FILE));
            if (lastRun) candidates.push(lastRun);
            const activeId = await manager.getActiveId();
            const active = activeId && activeId !== namedPlan?.id ? await manager.load(activeId) : null;
            const activeRecord = active?.status === "staged" ? await readJson<StoredCards>(cardsPath(projectRoot, active.id!)) : null;
            if (activeRecord) candidates.push(activeRecord);
          }
          const decidedNow = new Set([...liveKeys, ...notElementKeys, ...Object.keys(decisions.notElements)]);
          routesNow = await readRoutesNow();
          const found = incrementalRerun({
            candidates: candidates.filter((c) => sameLimit(c.limitedTo?.asked, limit)),
            head,
            base: changes!.base,
            layers: layers ?? null,
            baseModified,
            basis: { analyzer: basisAnalyzer, readWith: basisReadWith },
            routes: routesNow,
            decidedNow: (key) => decidedNow.has(key),
            uncommittedNow: [...new Set([...(indexJudgement.uncommittedRead ?? []), ...indexJudgement.editedSince])],
            changedBetween: (from, to) => (deps.filesChanged ?? filesChangedBetween)(codebaseRoot, from, to),
            isAncestor: (a, b) => (deps.isAncestor ?? isAncestorCommit)(codebaseRoot, a, b),
          });
          if (found && "files" in found) {
            // The files the commits left alone are taken from what the earlier run read, and the whole range is planned again.
            const earlier = await loadRun<ChangeDetection, RangeScans>(projectRoot, (found.prior as StoredCards).run, basisAnalyzer);
            if ("run" in earlier && earlier.run.readWith === basisReadWith && earlier.run.graph.nodes) {
              // A file the earlier run's index was behind on was not read as it was, whatever the commits since did.
              const again = new Set([...found.files, ...earlier.run.index.staleFiles, ...earlier.run.editedDuringRead]);
              const read = new Set(earlier.run.readFiles ?? []);
              const files = new Set([...changes!.changed].filter((f) => read.has(f) && !again.has(f)));
              carriedNodes = { files, nodes: earlier.run.graph.nodes.filter((n) => files.has(n.file_path)) };
              incrementalPlan = found;
            } else {
              wholeRead = { prior: found.prior, reason: "missing" in earlier ? `the earlier run can't be used: ${earlier.missing}` : earlier.run.readWith !== basisReadWith ? "the codebase's .cbmignore changed since the earlier run read the code" : "the earlier run's symbols were not saved" };
            }
          } else if (found && !("files" in found)) {
            wholeRead = found;
          }
        }
        let exactFiles: Set<string> | null = null;
        if (narrowing?.files.size) {
          const wanted = [...narrowing.files];
          if (changes) changes = scopeChanges(changes, (f) => fileMatches(f, wanted));
          else {
            const patterns = wanted.filter((f) => /[*?[\]{}]/.test(f) || f.endsWith("/"));
            if (patterns.length) {
              throw new CLIError(`codebase_extract: files names folders or globs (${patterns.join(", ")}) and this run has no since; without one, files takes exact file paths`, ErrorCategory.USER, [
                "Name the files, or use forAdded or layers to narrow it",
              ]);
            }
            exactFiles = new Set(wanted);
          }
        }
        // Which symbols the range changed: the analyzer's detect_changes when it can answer for
        // this range (its seeds mark the cards), else the changed lines mapped to the cards.
        ranStages.push(`reading the changes (${Math.round((Date.now() - startedAt) / 1000)} s in)`);
        // detect_changes gets at most half of what is left of the budget; a range too large for it is read from its changed lines.
        const resumeCall = `codebase_extract with ${JSON.stringify(Object.fromEntries(Object.entries(rawArgs).filter(([, v]) => v !== undefined && v !== false)))}`;
        const detected = saved
          ? saved.run.detection
          : changes
          ? await detectChangedSymbols(backend!, projectRoot, codebaseRoot, since!, changes, edited, Math.max(0, Math.floor((deadline - Date.now()) / 2)), {
              head,
              indexVersion: `${freshness.meta?.timestamp ?? ""}@${freshness.meta?.analyzer_version ?? ""}`,
              resume: resumeCall,
            })
          : null;
        if (detected && "running" in detected) {
          return jsonResult(resumableAnswer(detected.running, since!, resumeCall, Math.round((Date.now() - startedAt) / 1000), changes!.changed.size), { compact: true });
        }
        // The analyzer answered for the whole range: a limited run keeps what it says of its own files (#2444).
        const detection: ChangeDetection | null = detected && rangeLimit ? limitDetection(detected, new Set(rangeLimit.limitedTo.files), changesRead!.changed) : detected;
        ranStages.push(`detect_changes (${Math.round((Date.now() - startedAt) / 1000)} s in${detection?.method === "git-hunks" ? `; its changed lines stood in: ${detection.fallback}` : ""})`);
        if (changes && detection?.seeds) changes = { ...changes, seeds: detection.seeds, lineRuleFiles: detection.lineRuleFiles };

        const scopeText = () => `${changes ? `${changes.changed.size} changed file(s) since ${since}` : exactFiles ? `${exactFiles.size} file(s)` : "the whole codebase"}, layers: ${layers?.join(", ") ?? "all"}`;
        // The graph is asked about every file of the range the run reads, so one with no card says what the graph has in it (#2632).
        const checkFiles = new Set<string>(changes?.changed);
        for (const e of before.elements.values()) {
          if (e.status === "deleted" || (layers && !layers.includes(e.layer))) continue;
          for (const l of e.sourceReference?.locations ?? []) {
            const file = l.file?.replace(/\\/g, "/").replace(/^\.\//, "");
            if (file && l.symbol && !changes && (!exactFiles || exactFiles.has(file))) checkFiles.add(file);
          }
        }

        // Federation (opt-in, codebase_index crossRepo): read the CROSS_* edges too, for the targets
        // whose model the manifest still declares. An unreadable file or an undeclared model is said.
        const crossRepoLoad = await loadCrossRepoConfig(projectRoot, analyzer);
        const crossDeclared = crossRepoLoad.config ? declaredTargets(crossRepoLoad.config.targets, model.manifest.models) : null;
        const crossRepo = crossRepoLoad.config && crossDeclared?.targets.length ? { ...crossRepoLoad.config, targets: crossDeclared.targets } : null;
        // The last index run's pass: skipped or failed, and targets indexed at another commit than their HEAD.
        const crossLastRun = crossRepoRunWarnings(crossRepoLoad.config?.lastRun, deps.targetGit);
        const crossWarnings = [
          ...(crossRepoLoad.warning ? [crossRepoLoad.warning] : []),
          ...(crossDeclared?.undeclared.length ? [undeclaredTargetsWarning(crossDeclared.undeclared)] : []),
          ...crossLastRun.warnings,
        ];
        if (Date.now() > deadline) {
          throw budgetError({ seconds: Math.round((deadline - startedAt) / 1000), gotThrough: `before reading the symbols (${ranStages.join("; ")})`, scope: scopeText(), changeset: changeset?.name ?? args.changeset, rerun: holdsRun, since, layers, limited: !!limit, runLayers: recordLayers, used: { forAdded: args.forAdded === true, files: !!narrowFiles?.length }, ...detectKeptOf(detection) });
        }
        const saves = !saved && !narrowing;
        /** The files this run searches the graph for; an incremental one takes the others' symbols from the earlier run. */
        const searched = changes ? new Set([...changes.changed].filter((f) => !carriedNodes?.files.has(f))) : exactFiles;
        let extraction: ExtractionGraph;
        try {
          if (saved) extraction = narrowing?.files.size ? graphOfFiles(saved.run.graph, [...narrowing.files]) : saved.run.graph;
          else {
            extraction = await startActiveSpan(
              "codebase_extract.read",
              async (span) => {
                // A full run reads every test file of the codebase, the ones the graph holds no node for too (#2790).
                const tests = searched ? undefined : codebaseTestFiles(codebaseRoot, deps.codebaseFiles);
                const read = await backend!.extract!(projectRoot, {
                  codebaseRoot,
                  ...(searched ? { files: searched } : {}),
                  ...(tests ? { alsoReadTestFiles: tests.files } : {}),
                  ...(carriedNodes ? { carried: carriedNodes } : {}),
                  checkFiles: [...checkFiles],
                  // The whole range's code files, so a run over some of them can still say whether a callee's own code changed (#2721).
                  ...(changes ? { changedFiles: codeRange!.changed } : {}),
                  deadline,
                  // A preview counts what would be staged; cluster evidence is never staged, so it isn't asked for.
                  ...(args.clusters && !preview ? { clusters: true } : {}),
                  ...(crossRepo ? { crossModel: true } : {}),
                });
                setSpanAttribute(span, "extract.symbols", read.symbols.length);
                if (tests?.error) read.testFilesUnlisted = tests.error;
                return read;
              },
              {
                "extract.read": incrementalPlan ? "merged" : narrowing ? "narrowed" : "whole",
                ...(wholeRead ? { "extract.read.reason": wholeRead.reason } : {}),
                "extract.files": searched?.size ?? -1,
                "extract.files.carried": carriedNodes?.files.size ?? 0,
              }
            );
          }
        } catch (error) {
          if (error instanceof ExtractionTimeoutError) {
            throw budgetError({
              seconds: Math.round((deadline - startedAt) / 1000),
              gotThrough: `while ${error.stage}${ranStages.length ? ` (${ranStages.join("; ")})` : ""}`,
              scope: scopeText(),
              changeset: changeset?.name ?? args.changeset,
              rerun: holdsRun,
              since,
              layers,
              limited: !!limit,
              runLayers: recordLayers,
              used: { forAdded: args.forAdded === true, files: !!narrowFiles?.length },
              ...detectKeptOf(detection),
            });
          }
          throw error;
        }
        // A decision record (markdown, so not source) the range changed is in scope even when no
        // element names its file yet: its card, or the retirement it records, is the range's.
        if (rangeChanges && inCodeScope && extraction.decisions?.length) {
          const recordFiles = new Set(extraction.decisions.map((r) => r.file));
          const keep = inCodeScope;
          if ([...rangeChanges.changed].some((f) => recordFiles.has(f) && !keep(f))) {
            // A narrower pass stays inside the files it read (#2565), and keeps what detect_changes said of them.
            const wanted = narrowing?.files.size ? [...narrowing.files] : null;
            const scoped = scopeChanges(rangeChanges, (f) => (keep(f) || recordFiles.has(f)) && (!wanted || fileMatches(f, wanted)));
            changes = changes?.seeds ? { ...scoped, seeds: changes.seeds, lineRuleFiles: changes.lineRuleFiles } : scoped;
          }
        }

        // What this run read, to be saved for the decisions on it (#2670). A pass over some of the range's files saves none: it is
        // no run of the range. The graph is taken now, before planning marks it.
        const savedGraph = saves ? packGraph(extraction) : null;
        const reader = new FileReader(codebaseRoot, (file) => readFileSync(file, "utf-8"));
        const baseFiles: Record<string, { text?: string | null }> = {};
        if (saves) {
          if (changes) reader.hold(changes.changed);
          else for (const f of new Set([...checkFiles, ...referenced, ...extraction.symbols.flatMap((s) => (s.card.label === "Route" && s.card.file_path ? [s.card.file_path] : []))])) reader.text(f);
          if (changes?.fileAtBase) {
            const ask = changes.fileAtBase;
            changes = {
              ...changes,
              fileAtBase: (file) => {
                const text = ask(file);
                baseFiles[file] = text === undefined ? {} : { text };
                return text;
              },
            };
            // What the base held of every changed file with a symbol: a symbol decided after this run is compared with it too (#2800).
            const renamed = new Map([...changes.deleted].flatMap(([from, to]) => (to ? [[to, from] as const] : [])));
            const compared = new Set(extraction.symbols.flatMap((s) => {
              const file = normFile(s.card.file_path);
              return file && changes!.changed.has(file) ? [renamed.get(file) ?? file] : [];
            }));
            changes.readAtBase?.(compared);
            for (const file of compared) changes.fileAtBase!(file);
          }
        }
        const dirtyNow = saves ? await uncommittedFileHashes(codebaseRoot, (f) => savedRunSees(f) || f in reader.files) : null;
        const editedDuringRead = saves ? editedWhileRead(dirtyBefore, dirtyNow, head, (deps.gitHead ?? currentGitHead)(codebaseRoot), (from, to) => (deps.filesChanged ?? filesChangedBetween)(codebaseRoot, from, to)) : null;

        // The decisions made before this run, read against the code as it is now (#2454): what changed is a card again, and what is gone or
        // renamed is edited in the changeset with this run's own changes. A run planned from a saved one looks for nothing gone: that run did.
        const edits = new StagedEdits(working, before);
        const testsRead = new Set(extraction.testFiles ?? []);
        const holding = new Set(extraction.symbols.map((s) => normFile(s.card.file_path)));
        const behind = new Set([...staleFiles, ...edited].map((f) => normFile(f)!));
        /** The files changed from a commit to now; null when git can't say. */
        const changedFrom = new Map<string, Set<string> | null>();
        const carriedDecisions = carryDecisions({
          staged: stillStaged,
          notElements: decisions.notElements,
          notElementKeys,
          graph: before,
          liveKeys,
          symbols: extraction.symbols,
          cardsBefore: [...(storedBefore?.cards ?? []), ...(storedBefore?.earlierCards ?? [])],
          fileState: (file) => {
            const f = normFile(file)!;
            if (behind.has(f) || hasChanged(f)) return "unread";
            if (holding.has(f) || testsRead.has(f) || extraction.fileSymbols[f]?.length) return "read";
            if (!existsSync(path.join(codebaseRoot, f))) return "missing";
            if (since && !changes?.changed.has(f)) return "outside";
            // The index is at this file's code and has no symbol in it: read, with nothing in it, unless it was told to leave the file out.
            return (indexJudgement.state === "stale" && !staleFiles.length) || cbmIgnored(codebaseRoot, [f]).size ? "unread" : "empty";
          },
          inGraph: (file, symbol) => !!extraction.fileSymbols[file]?.includes(symbol) || extraction.routes.includes(symbol),
          inText: (file, symbol) => fileNamesSymbol(codebaseRoot, file, symbol),
          isRecord: (file, symbol) => !!extraction.decisions?.some((d) => d.file === file && d.id === symbol) || (/\.(mdx?|adoc|rst)$/i.test(file) && path.posix.basename(file).replace(/\.[^.]+$/, "") === symbol),
          looksForGone: !saved && !narrowing && sameLayers(recordLayers ?? null, layers ?? null),
          ...(changeset?.id ? { changesetId: changeset.id } : {}),
          ...(storedBefore?.gitHead ? { recordHead: storedBefore.gitHead } : {}),
          changedSince: (file, commit) => {
            if (!commit) return true;
            if (!changedFrom.has(commit)) {
              const files = commit === head ? [] : (deps.filesChanged ?? filesChangedBetween)(codebaseRoot, commit, head);
              changedFrom.set(commit, files ? new Set([...files, ...Object.keys(dirtyBefore ?? {})].map((f) => normFile(f)!)) : null);
            }
            return changedFrom.get(commit)?.has(normFile(file)!) ?? true;
          },
        });
        const { checkAgain } = carriedDecisions;
        for (const [key, again] of checkAgain) if (again.decided === "none") notElementKeys.delete(key);
        const carriedEdit = editCarried(carriedDecisions, stillStaged, edits, before);
        const carriedDone = carriedEdit.done;
        stillStaged = carriedEdit.staged;
        /** Reads the model again over the edits made to the changeset so far. */
        const rereadLive = async () => {
          working = edits.changeset;
          before = await ChangesetGraph.build(model, working);
          readLive();
        };
        if (edits.any) await rereadLive();

        const descriptionsFile = path.join(extractDir(projectRoot), DESCRIPTIONS_FILE);
        const extractedDescriptions = (await readJson<Record<string, string>>(descriptionsFile)) ?? {};
        // The call's decide items, as rules beside the project's, and decisions on single cards.
        // Cards a decide item may name: the last run's, else the waiting ones, else the last preview's at this commit.
        const lastPreview = decideItems.some((d) => d.card !== undefined) && !storedBefore?.cards && !pendingFor(name)?.cards
          ? await readJson<StoredCards>(path.join(extractDir(projectRoot), PREVIEW_FILE))
          : null;
        const previewCards = lastPreview && lastPreview.gitHead === head ? [...lastPreview.cards, ...((lastPreview.earlierCards ?? []) as UndecidedCard[])] : [];
        // A card item not among those is looked for among this run's symbols (#1394): its cardId, symbol or file#symbol.
        const runCards: CardRef[] = decideItems.some((d) => d.card !== undefined)
          ? extraction.symbols.map((s) => ({
              cardId: s.card.id,
              file: s.card.file_path,
              symbol: sourceSymbolOf(s),
              label: s.card.label,
              qualifiedName: s.card.qualified_name,
            }))
          : [];
        // An item may name an element of the plan (element): the plan named, the active one, or the one the run into this changeset replaced.
        const targetPlanId = namedPlan?.id ?? (planNow && planNow.id !== changeset?.id ? planNow.id : storedBefore?.previousActive?.id);
        const targetPlanChangeset = targetPlanId && decideItems.some((d) => d.element !== undefined) ? await manager.load(targetPlanId) : null;
        const targetPlan = targetPlanChangeset?.status === "staged" ? await ChangesetGraph.build(model, targetPlanChangeset) : null;
        const ownersBefore = ownersOfSymbols([before]);
        const decided = compileDecide(
          decideItems,
          storedBefore?.cards ?? pendingFor(name)?.cards ?? previewCards,
          new Set(fileRules.map((r) => r.rule.name)),
          runCards,
          {
            // A check-again card's own element does not stand in the way: this call decides whether it stays.
            owners: (card) => {
              const key = decisionKey(normFile(card.file), card.symbol);
              return checkAgain.has(key) ? [] : ownersBefore(key);
            },
            find: (id) => decisionTarget(id, before, targetPlan),
            modelled: (ref) => modelledNote(ref, before, { name: changeset?.name ?? name, exists: !!changeset }),
            separateTests: (target, card) => separateTests(target, card, extraction.symbols, (file, symbol) => fileHoldsSymbol(codebaseRoot, file, symbol)),
          }
        );
        // A decision on a card whose file changed since the run was read waits (#2670); the call's other decisions apply.
        for (const [cardId, d] of [...decided.byCard]) {
          if (!hasChanged(d.card.file)) continue;
          decided.byCard.delete(cardId);
          decided.refusedCards.add(cardId);
          waitingDecisions.push({ in: "decide", index: d.index, cards: [`${d.card.file}#${d.card.symbol}`], files: [normFile(d.card.file)!] });
          decided.problems.push({
            index: d.index,
            status: "waiting",
            as: d.decision.kind === "type" ? `${d.decision.layer}.${d.decision.type}` : d.decision.kind,
            reason: `${d.card.symbol} waits: ${d.card.file} changed since the run it is a card of was read`,
          });
        }
        refuseSecondNames(decided, sharedElementOf(carriedDecisions, extraction.symbols, before));
        // A kept item that has a kept rule's name replaces it: the old rule has no say in this run.
        const replaced = new Set(decided.rules.map((r) => r.compiled.rule.name));
        const rules: CompiledRule[] = [...decided.rules.map((r) => r.compiled), ...fileRules.filter((r) => !replaced.has(r.rule.name))];
        // A member's owner for ownerType: the element the model (or this changeset) has for its class.
        const ownerTypeOf = ownerTypeResolver(before, extraction.project);
        // With a range whose changed lines are known, a rule that names a type stages only what the range changed.
        // Without the changed lines (git couldn't give them) nothing says which symbols the range touched: every card is listed.
        const rangeChanged = changes && changes.hunks && !changes.hunksError ? changes : null;
        // What decisions recorded before this call left out of the range's cards, each symbol with what changed (#2378, #2800). Unknown without the changed lines.
        const inRangeNotElements = rangeChanged
          ? notElementsInRange(
              extraction.symbols
                .map((s) => ({ key: decisionKey(s.card.file_path ?? null, sourceSymbolOf(s)), file: normFile(s.card.file_path), name: s.card.name, label: s.card.label, changed: symbolChangedInRange(s, rangeChanged.hunks, rangeChanged) }))
                .filter(({ key }) => !checkAgain.has(key)),
              decidedBefore,
              rangeChanged,
              saved ? (file) => saved.run.files[file]?.text : (file) => reader.text(file),
              (file) => writtenAt(codebaseRoot, file)
            )
          : null;
        const leftOut = inRangeNotElements && leftOutOfRange(inRangeNotElements);
        // The calls test case cards could not follow: kept as a list, so deciding a card does not lose them (#2789).
        const notFollowed = notFollowedCases(extraction.symbols.map((s) => ({ file: normFile(s.card.file_path), symbol: sourceSymbolOf(s), calls: s.card.notFollowed })));
        const notFollowedSection = () =>
          notFollowed.length
            ? {
                notFollowed: {
                  total: notFollowed.length,
                  more: 'list: "notFollowed" lists them: calls in test cases to check, never drift; nothing is staged from them.',
                },
              }
            : {};
        // The cards the agent was shown: a where item that reaches others is held for confirm, alone (#1941, #2660).
        const shownIds = decideItems.length ? await readShown(projectRoot, changeset?.name ?? name, head, codebaseRoot) : new Set<string>();
        const holds = !preview && !args.confirm;
        // Only a symbol that is a card of this run counts: one already recorded as not an element, or one an element names (staged or in the model), is never listed in an answer.
        let named = modelledKeys(before);
        // One decided before whose code changed since is a card again.
        const isCard = (s: ExtractedSymbol) => {
          const key = decisionKey(s.card.file_path ?? null, sourceSymbolOf(s));
          return checkAgain.has(key) || (!notElementKeys.has(key) && !named.has(key));
        };
        /** What the call's decisions and the kept rules did, as last planned. */
        let applied!: AppliedDecisions;
        /** Decisions that say a check-again card's type again with attributes it can't have. */
        let refusedSame: NotReplaced[] = [];
        /** The rules this call's own decide items made, beside the ones kept in the project's file. */
        const ofThisCall = new Set([...decided.rules.map((r) => `${PROJECT_RULE_PREFIX}${r.compiled.rule.name}`), ...[...decided.byCard.values()].map((d) => d.rule)]);
        const planFrom = (graph: ExtractionGraph) => {
          const byRules = applyDecisions(graph, decided, rules, {
            ownerTypeOf,
            isCard,
            ...(rangeChanged ? { changed: (s) => symbolChangedInRange(s, rangeChanged.hunks, rangeChanged) } : {}),
            ...(saved?.changed.size ? { waits: (s) => hasChanged(s.card.file_path) } : {}),
            ...(holds ? { shown: shownIds } : {}),
          });
          applied = leftToTheAgent(byRules, graph, carriedDecisions, ofThisCall, before, new Set(refusedSame.map((n) => n.cardId)));
          const planned = planWith(applied.extraction);
          countConfirmed(planned, carriedDone);
          return planned;
        };
        // With a plan named or active before a since run: the code its elements name, so a card the plan names pairs with the element it updates (#2190).
        const planForCards = since ? targetPlanId : undefined;
        const plannedAt = planForCards ? plannedKeys(await manager.load(planForCards)) : new Map<string, string>();
        // The spec's own "Use X instead when" guidance, for a card whose symbol several files use (#2362); a spec that can't be read leaves the card's usage without alternatives.
        const alternativesOf = await (deps.tier1Spec ? Promise.resolve(deps.tier1Spec) : loadSpecCriteria()).then(alternativesFrom, () => undefined);
        // The source files the index holds as they were (#2603): a candidate delete or a sketch to check in one of them is held out below, not judged.
        const staleHeld = new Set(indexJudgement.state === "stale" && !readsRecordOnly(args) ? staleFiles : []);
        let heldStale: HeldForStaleIndexPlan = { candidateDeletes: [], sketchesToCheck: [], cardsInStaleFiles: 0 };
        const planWith = (graph: ExtractionGraph) => {
          const planned = planElements(graph, before, {
            // A sketch stands for one test: one that stands for another test is no place this card's could be another location of (#2774).
            apart: (near, card) => {
              const [layer, type] = near.type.split(".");
              // Its tests in the card's file, at the path they have now, and any it names in another.
              const elsewhere = elementLocations(before.getElement(near.id)).filter((l) => l.file !== card.file);
              const locations = [...near.symbols.map((symbol) => ({ file: card.file, symbol })), ...elsewhere];
              return separateTests({ layer, type, locations }, card, graph.symbols, (file, symbol) => fileHoldsSymbol(codebaseRoot, file, symbol)).length > 0;
            },
            layers,
            plannedBy: plannedAt,
            ...(alternativesOf ? { alternativesOf } : {}),
            changes,
            extractedDescriptions,
            notElements: notElementKeys,
            checkAgain,
            ...(saved
              ? {
                  fileExists: (file) => (saved.run.files[file]?.text ?? null) !== null,
                  fileText: (file) => saved.run.files[file]?.text ?? null,
                  holdsFile: filesHeldBy(saved.run),
                }
              : {
                  fileExists: (file) => existsSync(path.join(codebaseRoot, file)),
                  fileText: (file) => reader.text(file),
                }),
          });
          if (!staleHeld.size) return planned;
          const held = holdStaleInPlan(planned, staleHeld);
          heldStale = held.held;
          return held.plan;
        };
        /** Why a planned add can't be staged: its attributes, or a type the declared spec lacks. */
        const refusedAdds = async (adds: PlannedElement[]) => {
          const out = new Map<string, { errors: string[]; sent: string[] }>();
          for (const { add, errors, sentInvalid: sent } of await validatePlannedAdds(adds, new Date().toISOString())) {
            const gap = typeNotInDeclaredSpec(model.manifest, `${add.layer}.${normalizeNodeType(add.layer, add.type)}`);
            if (errors.length) out.set(add.id, { errors: errors.map((e) => e.replace(/^Element '[^']*':\s*/, "")), sent });
            else if (gap && !gap.assumed) out.set(add.id, { errors: [gap.message], sent: [] });
          }
          return out;
        };
        // The `staleIndex` block of the answer on an index stale in only some files (#2603), worked out when the answer is built (the plan can be planned again).
        const staleIndexBlock = (): { staleIndex?: NonNullable<ReturnType<typeof staleIndexSection<object>>> } => {
          if (!staleHeld.size) return {};
          const { candidateDeletes: heldDeletes, sketchesToCheck: heldSketches, cardsInStaleFiles } = heldStale;
          // What is held is counted and its first few named; every one is listed by the run's list (#2609), the call in `more` when some are not here.
          const heldBlock = <T>(items: T[], first: (item: T) => unknown, name: RunListName) => ({
            count: items.length,
            first: items.slice(0, HELD_SHOWN).map(first),
            ...(items.length > HELD_SHOWN ? { more: listCall(name, HELD_SHOWN) } : {}),
          });
          const section = staleIndexSection([...staleHeld].sort(), {
            refresh: refreshIndexCall(args.rootPath),
            again: "call codebase_extract again",
            held: {
              kind: STALE_INDEX_KIND,
              ...(heldDeletes.length ? { candidateDeletes: heldBlock(heldDeletes, ({ id, file }) => ({ id, file }), "heldDeletes") } : {}),
              ...(heldSketches.length ? { sketchesToCheck: heldBlock(heldSketches, ({ id, locations }) => ({ id, locations }), "heldSketches") } : {}),
              ...(cardsInStaleFiles ? { cardsInStaleFiles } : {}),
            },
            unnamed:
              "Candidate deletes and sketches to check in those files are held out (held, neither missing nor drift: read the file; list: \"heldDeletes\" and list: \"heldSketches\" list every one); " +
              "their cards stay, read from the index as it was, so check them against the file before deciding. ",
          });
          return section ? { staleIndex: section } : {};
        };
        const planStartedAt = Date.now();
        planSpan = startSpan("codebase_extract.plan", {
          "extract.from": saved ? "saved-run" : "read",
          "extract.decisions": decideItems.length + (args.acceptLinks?.length ?? 0) + (args.acceptDeletes?.length ?? 0) + rejectItems.length,
          "extract.files.changed_since": saved?.changed.size ?? 0,
        });
        let plan = planFrom(extraction);
        let notReplaced: NotReplaced[] = [];
        if (carriedDecisions.stagedAgain.size) {
          const stagedThen = stillStaged;
          const putBack = markCarried(carriedDecisions, edits, carriedDone);
          const settle = async (except?: ReadonlySet<string>) => {
            const open = checkAgain.size;
            stillStaged = settleCarried(carriedDecisions, applied.extraction.symbols, ofThisCall, stagedThen, edits, before, carriedDone, except);
            if (checkAgain.size === open && !except) return;
            await rereadLive();
            named = modelledKeys(before);
            plan = planFrom(extraction);
          };
          refusedSame = await refusedAttributes(carriedDecisions, applied.extraction.symbols, ofThisCall, before, refusedAdds);
          await settle(refusedSame.length ? new Set(refusedSame.map((n) => n.key)) : undefined);
          // A decision that would stage nothing replaces nothing: its card keeps the element it has, and says why.
          const nothing = await replacedByNothing(carriedDone, applied.extraction.symbols, plan, before, refusedAdds);
          notReplaced = [...refusedSame, ...nothing];
          if (nothing.length) {
            putBack();
            await rereadLive();
            await settle(new Set(notReplaced.map((n) => n.key)));
          }
        }
        const planningMs = Date.now() - planStartedAt;

        // Tier 1 (TIER1_DESIGN.md section 1.1): the first pass says which cards Tier 0 narrowed or
        // left open; Tier 1 answers those (suggest mode: hints). With acceptTier1 the accept band
        // changes the plan (the agent's decision), so a second pass plans it through the same code as the agent's other decisions.
        let tier1Block: Tier1Block | null = args.tier1 === false ? skippedBlock() : tier1Session && tier1Session.state !== "ready" ? tier1Session.block : null;
        let tier1Run: ExtractTier1Result | null = null;
        // Time Tier 1 took: never counted against the run's budget when the run is checked before
        // staging, so Tier 1 running long can't stop the agent's decisions from being staged (§4.6).
        let tier1Ms = 0;
        // What the model and the changeset were before Tier 1's network time: checked again before staging.
        let stagedState: string | null = null;
        // Held for warming (TIER1_DESIGN.md section 4.4): the index job's cache fill runs and this
        // run's uncached cards are more than its time lets Tier 1 ask. Nothing is sent or staged.
        let heldForWarming = false;
        // The index job's cache fill, while it runs (warming).
        const warming = tier1Session?.state === "ready" ? await runningFill(projectRoot, analyzer, deps.isAlive ? { isAlive: deps.isAlive } : {}) : null;
        const askable = tier1Session?.state === "ready" ? tier1Askable(plan.undecided) : [];
        const symbolsByCard = new Map(tier1Session?.state === "ready" ? extraction.symbols.map((s) => [s.card.id, s] as const) : []);
        if (tier1Session?.state === "ready" && warming && !acceptTier1) {
          const uncached = await countUncached(tier1Session, askable, symbolsByCard, deps.tier1Spec ?? (await loadSpecCriteria()));
          const capacity = deps.warmingCapacity ?? warmingCapacity(tier1DeadlineAt(startedAt, deadline, planningMs), tier1Session.config.concurrency);
          if (holdsForWarming(uncached.requests, capacity)) {
            heldForWarming = true;
            tier1Block = warmingBlock(tier1Session, warming, { cards: askable.length, uncached: uncached.cards, capacity });
          }
        }
        if (tier1Session?.state === "ready" && !heldForWarming) {
          stagedState = await stagingState(manager, changeset?.id ?? null, name, baseModified);
          const tier1StartedAt = Date.now();
          tier1Run = await runExtractTier1(tier1Session, {
            cards: askable,
            symbols: symbolsByCard,
            deadlineAt: tier1DeadlineAt(startedAt, deadline, planningMs),
            accept: acceptTier1,
            // What the agent was shown: the extraction record's cards, this run's and earlier ones'.
            shown: shownHints([...(storedBefore?.earlierCards ?? []), ...(storedBefore?.cards ?? [])]),
            layers: layers ?? null,
            ...(context?.signal ? { signal: context.signal } : {}),
            ...(deps.tier1Spec ? { spec: deps.tier1Spec } : {}),
          });
          tier1Ms = Date.now() - tier1StartedAt;
          tier1Block = tier1Run.block;
          if (warming && tier1Block.state === "on") {
            // Answered what it could itself; the fill goes on in the background.
            tier1Block.state = "warming";
            tier1Block.warming = warming;
          }
          if (tier1Run.accepted.size) {
            extraction = withTier1Decided(extraction, tier1Run.accepted);
            plan = planFrom(extraction);
          }
        }

        const now = new Date().toISOString();
        const { valid: validAll, invalid: invalidAll, sentInvalid } = await validateAdds(plan.adds, now, changes?.hunks, changes ?? undefined, await loadExtractionCoverage(analyzer));
        // A type or relationship type the spec the model declares lacks is not staged: a landing
        // would refuse it (#1411). Against the version assumed for a manifest with no spec_version
        // it is staged, as model_add stages it, with the warning. Leaving an element out also
        // leaves out its relationships: they are planned from the staged elements only.
        const notInDeclaredSpec: Array<{ kind: "element" | "relationship"; id: string; type: string; since: string; file?: string; symbol?: string }> = [];
        const assumedSpecWarnings: string[] = [];
        const valid = validAll.filter(({ add }) => {
          const type = `${add.layer}.${normalizeNodeType(add.layer, add.type)}`;
          const gap = typeNotInDeclaredSpec(model.manifest, type);
          if (gap?.assumed) assumedSpecWarnings.push(gap.message);
          if (!gap || gap.assumed) return true;
          const file = add.symbol.card.file_path;
          notInDeclaredSpec.push({ kind: "element", id: add.id, type, since: gap.since, ...(file ? { file: normFile(file), symbol: sourceSymbolOf(add.symbol) } : {}) });
          return false;
        });
        const adds = valid.map((v) => v.add);
        const invalid = invalidAll;
        // An add a rule decided whose attributes don't validate is a needs-attributes card, not something the rule staged.
        const validAddIds = new Set(adds.map((a) => a.id));
        const needsAttributesByRule = new Map<string, number>();
        const sentInvalidByRule = new Map<string, string[]>();
        for (const [ruleName, d] of plan.byRule) {
          const kept = d.staged.filter((id) => validAddIds.has(id));
          if (kept.length !== d.staged.length) needsAttributesByRule.set(ruleName, d.staged.length - kept.length);
          const sent = d.staged.flatMap((id) => sentInvalid.get(id) ?? []);
          if (sent.length) sentInvalidByRule.set(ruleName, sent);
          d.staged = kept;
        }
        for (const { rule, errors, sent } of notReplaced) {
          if (errors.length) needsAttributesByRule.set(rule, (needsAttributesByRule.get(rule) ?? 0) + 1);
          if (sent.length) sentInvalidByRule.set(rule, [...(sentInvalidByRule.get(rule) ?? []), ...sent]);
        }
        // Staged adds with no description that a doc section describes (cards carry their own docs).
        const describe: DescribeItem[] = adds.filter((a) => !a.description && a.symbol.docs?.length).map((a) => ({ id: a.id, docs: a.symbol.docs! }));
        // Tier 1 only suggests: every card stays a card, with its hint, the accept band first and the not-element band last.
        const hinted = withTier1Hints(sortUndecided(attributeChangedLines([...plan.undecided, ...invalid.map((c) => asCheckAgain(c, checkAgain))], changes?.hunks)), tier1Run?.hints ?? new Map());
        const keptAsStaged = new Map(notReplaced.map((n) => [n.cardId, n]));
        let undecided = !keptAsStaged.size ? hinted : hinted.map((c) => {
          const n = keptAsStaged.get(c.cardId);
          return n ? { ...c, reason: `${c.reason} This call's decision was not taken: ${n.errors.join("; ") || (n.heldBy ? `${n.heldBy} names this symbol too, so no element of another type was made for it: unstage or retype that one first` : "this run does not cover its layer")}.` } : c;
        });
        // A since run with a plan active (verify mode): a card whose symbol an element of the plan
        // names is that planned element as built, and says so (#1394).
        if (plannedAt.size) {
          undecided = undecided.map((c) => {
            const planned = plannedAt.get(decisionKey(normFile(c.file), c.symbol));
            return planned ? { ...c, planned } : c;
          });
        }
        // A files reject in this call covers the cards its decide items left undecided (#1394): those
        // cards are recorded (or kept as a rule) once the run is staged, and are not cards of this run.
        let deferredTaken: Array<{ card: UndecidedCard; reason: string; index: number }> = [];
        /** The deferred kept files items a rule holds (their code cards are the rule's, not records). */
        let deferredRuled = new Set<number>();
        const keptBeforeDeferred = rulesToKeep.length;
        if (deferredFiles.length) {
          if (heldForWarming) {
            for (const f of deferredFiles) {
              problemAt.set(f.index, {
                index: f.index,
                item: `files: ${f.files}`,
                status: "no-match",
                message: "the run was held while Tier 1 warms, so its decide items didn't apply and this item recorded nothing: send it again with the run",
              });
            }
          } else {
            // The cards this call's decide items decided are theirs, a needs-attributes card among
            // them (sent again with attributes, it must still be a card), and the plan's are the plan's.
            const callRules = new Set([
              ...decided.rules.map((r) => `${PROJECT_RULE_PREFIX}${r.compiled.rule.name}`),
              ...[...decided.byCard.values()].map((d) => d.rule),
            ]);
            const heldCards = new Set([...applied.held].flatMap((rule) => [...(applied.covered.get(rule) ?? [])]));
            const inFiles = filesReject(undecided, deferredFiles, changeset?.name ?? name, (c) =>
              decided.byCard.has(c.cardId) || decided.refusedCards.has(c.cardId) || (c.rule && callRules.has(c.rule)) ? "decided" : rejectWaits(c) ? "waiting" : heldCards.has(c.cardId) ? "held" : c.planned ? "planned" : null,
              (entry) => [...decided.byCard.values()].some((d) => d.card.cardId === entry || namesCode(d.card, entry)),
              (c) => !!rangeChanged && !inPile(c),
              elementCodeResolver
            );
            for (const p of inFiles.problems) problemAt.set(p.index, { ...p, message: `${p.message} once this call's decide items applied` });
            for (const [index, counts] of inFiles.skipped) skippedPerItem.set(index, counts);
            for (const p of filesWait(inFiles)) problemAt.set(p.index, p);
            const byId = new Map(undecided.map((c) => [c.cardId, c] as const));
            deferredTaken = inFiles.refs.map((r) => ({ card: byId.get(r.card)!, reason: r.reason, index: r.index }));
            for (const r of inFiles.refs) rejectedPerItem.set(r.index, (rejectedPerItem.get(r.index) ?? 0) + 1);
            deferredRuled = keepFilesRules(
              deferredFiles.filter((f) => !problemAt.has(f.index)),
              deferredTaken,
              changeset?.name ?? name
            );
            for (const t of deferredTaken) {
              if (keepAt(t.index) && !deferredRuled.has(t.index)) noteNotKept(t.index, unkeepable(t.card) ?? refusedFiles.get(t.index) ?? NO_CODE_CARD);
            }
            for (const t of deferredTaken) if (keepAt(t.index) && deferredRuled.has(t.index) && unkeepable(t.card)) noteNotKept(t.index, unkeepable(t.card)!);
            const taken = new Set(inFiles.refs.map((r) => r.card));
            undecided = undecided.filter((c) => !taken.has(c.cardId));
            plan.tally.recorded += taken.size;
          }
        }
        // The cards of the files an incremental re-run (#2565) took from the earlier run: planned again here, from the graph as it is now.
        const carriedForward = carriedNodes ? undecided.filter((c) => !!c.file && carriedNodes!.files.has(c.file)).length : 0;
        // A since run's pile is what the range changed. Symbols it did not touch in the same files
        // are counted and kept in the record (view: {changed: false} lists them), not listed.
        const rangeOnly = !!rangeChanged;
        const shown = rangeOnly ? undecided.filter(inPile) : undecided;
        const untouchedCards = undecided.length - shown.length;
        // A narrower re-run (files, forAdded, fewer layers) read part of the run's range: the run's cards it did
        // not read, and nobody has decided, stay in the pile; the pile is not cut to what this pass saw.
        const narrowedRun = holdsRun && (!!narrowing || !sameLayers(recordLayers ?? null, layers ?? null));
        // The record a narrower pass carries from: the run it narrows.
        const carrySource = storedBefore;
        // The one account of the range's files (#2632): each changed or deleted file once, read or not and why. The scope of the answer,
        // its message and the rangeFiles list all come from it.
        const cbmignoredFiles = new Set<string>();
        const accountOfRange = (): RangeFile[] | null => {
          if (!changes || !rangeChanges) return null;
          // A pass inside a run's range (#2565) speaks only for the files it read: the run it stands on speaks for the others, with the cards still
          // open. A run of another commit speaks for none.
          const earlierRun = narrowedRun && carrySource?.gitHead === head ? carrySource : null;
          const openNow = new Map(shown.map((c) => [c.cardId, c] as const));
          for (const c of earlierRun?.cards ?? []) {
            if (openNow.has(c.cardId) || (narrowing && changes.changed.has(c.file ?? "")) || (rangeOnly && !inPile(c))) continue;
            const key = decisionKey(c.file, c.symbol);
            if (!liveKeys.has(key) && !notElementKeys.has(key) && !decisions.notElements[key]) openNow.set(c.cardId, c);
          }
          const perFile = (files: Iterable<string | null | undefined>) => {
            const counts = new Map<string, number>();
            for (const f of files) if (f) counts.set(normFile(f), (counts.get(normFile(f)) ?? 0) + 1);
            return counts;
          };
          const symbols = perFile([...extraction.symbols.map((s) => s.card.file_path), ...(extraction.decisions ?? []).map((d) => d.file)]);
          return accountForRangeFiles({
            changed: rangeChanges.changed,
            deleted: rangeChanges.deleted,
            read: changes.changed,
            graphFiles: new Set([...Object.keys(extraction.fileSymbols), ...symbols.keys()]),
            symbols,
            cards: perFile([...openNow.values()].map((c) => c.file)),
            ...(detection?.seedFiles ? { changedSymbols: perFile(detection.seedFiles.values()) } : {}),
            modelElements: referencedCount,
            isCode: inCodeScope ?? (() => false),
            isVendored: (f) => VENDOR_EXCLUDE.test(f),
            stale: new Set([...staleHeld, ...edited]),
            cbmignored: (files) => {
              if (saved) return new Set(files.filter((f) => saved.run.cbmignored.includes(f)));
              const ignored = cbmIgnored(codebaseRoot, files);
              for (const f of ignored) cbmignoredFiles.add(f);
              return ignored;
            },
            earlier: earlierRun?.lists?.rangeFiles as RangeFile[] | undefined,
          });
        };
        const rangeFiles = accountOfRange();
        const rangeRead = rangeFiles && rangeCoverage(rangeFiles);
        const rangeReadCount = rangeRead && rangeReadCounts(rangeRead);
        // Code that changed after the index was taken (#2672): the run has not read what it says now, so it is never done until the index has it.
        const unseenFiles = rangeFiles ? rangeFiles.filter((f) => f.status === "staleIndex").map((f) => f.file) : [...new Set([...staleHeld, ...edited])].sort();
        const unseenStep = unseenFiles.length
          ? `${unseenFiles.length} source file(s) changed after the index was taken, so this run did not read what they say now (${unseenFiles.slice(0, 3).join(", ")}${unseenFiles.length > 3 ? ", ..." : ""}): ` +
            `call ${refreshIndexCall(args.rootPath)}, then codebase_extract again with the same arguments.`
          : "";
        /** The range in the answer's scope: how many files of each kind (they add up to the range's), which were read, and which were not and why. */
        const rangeScope = (lists: "full" | "compact" | "counts") => ({
          base: changes!.base,
          changedFiles: rangeChanges!.changed.size,
          deletedFiles: rangeRead!.counts.deleted ?? 0,
          files: rangeRead!.counts,
          ...(lists === "counts" ? { filesList: RANGE_FILES_CALL } : lists === "compact" ? compactRangeRead(rangeRead!, heldForWarming && !preview ? WARMING_FILES_CALL : undefined) : shortRangeRead(rangeRead!, Infinity)),
        });
        const kept = new Set(adds);
        for (const add of plan.adds) {
          if (!kept.has(add)) {
            plan.elementOf.delete(add.symbol.qualifiedName);
            delete plan.descriptions[add.id];
          }
        }
        // Who decided each add (section 7): the agent (a decide item, a project rule), or Tier 1's answer the agent accepted.
        const addOrigins = new Map<string, ChangeOrigin>();
        for (const a of adds) {
          const accepted = isTier1Rule(a.rule) ? tier1Run?.accepted.get(a.symbol.card.id) : undefined;
          // A project rule, or a decide item of this call, is the agent's decision applied by rule.
          addOrigins.set(a.id, accepted ? accepted.origin : { by: "agent", rule: a.rule, ...(a.symbol.acceptedFrom ? { suggestedBy: a.symbol.acceptedFrom } : {}) });
        }
        if (tier1Block && tier1Run) tier1Block.staged = adds.filter((a) => isTier1Rule(a.rule)).length;

        const elements = new Map<string, { layer: string; type: string }>();
        for (const e of before.elements.values()) if (e.status !== "deleted") elements.set(e.id, { layer: e.layer, type: e.type });
        for (const a of adds) elements.set(a.id, { layer: a.layer, type: a.type });
        const seeds = changes ? changedSymbolNames(extraction.symbols, changes) : undefined;
        const plannedAll = planRelationships(extraction, before, plan.elementOf, elements, hasTriple, layers, {
          includePresent: true,
          notElements: new Set(Object.keys(decisions.notElements)),
          ...(seeds ? { seeds } : {}),
          // Without the analyzer's changed symbols, the changed lines say which calls are the range's.
          ...(!seeds && changes?.hunks && !changes.hunksError
            ? { rangeSymbols: new Set(extraction.symbols.filter((s) => symbolChangedInRange(s, changes!.hunks, changes!)).map((s) => s.qualifiedName)) }
            : {}),
          ...(changes ? { renames: renamesOf(changes) } : {}),
        });
        // A since run suggests the links the range's own code makes: a link between untouched symbols that
        // only share a changed file is left out and counted (#1640, #1674).
        const rangeSeeds = changes && !changes.hunksError ? { seeds, changed: changes.changed } : null;
        const planned =
          rangeSeeds?.seeds
            ? { ...plannedAll, relationships: plannedAll.relationships.filter((r) => linkTouchesRange(r, rangeSeeds)) }
            : plannedAll;
        const linksOutsideRange = plannedAll.relationships.length - planned.relationships.length;
        const { alreadyPresent, weakCalls } = planned;
        // Relationships decided not to be in the code are not staged again: by a recorded decision, or by a rule.
        const notDecided = planned.relationships.filter((r) => !decisions.notRelationships[relationshipKey(r)]);
        const relationshipsByRule = new Map<string, string[]>();
        const notRejected = notDecided.filter((r) => {
          const rule = relationshipRuleFor(rules, r);
          if (!rule) return true;
          (relationshipsByRule.get(rule.rule.name) ?? relationshipsByRule.set(rule.rule.name, []).get(rule.rule.name)!).push(relationshipKey(r));
          return false;
        });
        const relationshipsSkipped = planned.relationships.length - notDecided.length;
        // Relationships this extraction staged earlier that a decide item of this call now rules out: unstaged below.
        const callRules = new Set(decided.rules.map((r) => r.compiled.rule.name));
        const ruledOutStaged: Array<{ source: string; predicate: string; target: string; rule: string }> = [];
        if (callRules.size && changeset) {
          const stagedByExtraction = new Set(storedBefore?.stagedRelationships ?? []);
          for (const r of planned.present ?? []) {
            const rule = relationshipRuleFor(rules, r);
            if (!rule || !callRules.has(rule.rule.name) || !stagedByExtraction.has(relationshipKey(r))) continue;
            ruledOutStaged.push({ source: r.source, predicate: r.predicate, target: r.target, rule: rule.rule.name });
            (relationshipsByRule.get(rule.rule.name) ?? relationshipsByRule.set(rule.rule.name, []).get(rule.rule.name)!).push(relationshipKey(r));
          }
        }
        // A relationship an accepted gap says is deliberately absent is not staged: it is reported
        // as contradicted (#1026).
        const specOfEnd = (id: string) => {
          const e = elements.get(id);
          return e ? `${e.layer}.${normalizeNodeType(e.layer, e.type)}` : undefined;
        };
        const { kept: keptByGaps, contradicted: contradictedGaps } = splitByAcceptedGaps(
          notRejected,
          specOfEnd,
          (id) => before.getElement(id)?.acceptedGaps
        );
        // Likewise a relationship type the declared spec lacks (#1411)
        const suggestedAll = keptByGaps.filter((r) => {
          const source = specOfEnd(r.source);
          const target = specOfEnd(r.target);
          const gap = source && target ? relationshipNotInDeclaredSpec(model.manifest, source, r.predicate, target) : null;
          if (gap?.assumed) assumedSpecWarnings.push(gap.message);
          if (!gap || gap.assumed) return true;
          notInDeclaredSpec.push({
            kind: "relationship",
            id: `${r.source} --[${r.predicate}]--> ${r.target}`,
            type: `${source}.${r.predicate}.${target}`,
            since: gap.since,
          });
          return false;
        });
        // The links are suggestions with their evidence (#1492): the agent accepts them, in bulk if it
        // likes, as its own decision, and only those are staged.
        const acceptance = acceptedLinks(args.acceptLinks ?? [], suggestedAll);
        // A link whose code changed since the run was read, at either end, waits (#2670): it stays a suggestion.
        const codeOf = (id: string) => [
          ...(before.getElement(id)?.sourceReference?.locations ?? []).map((l) => l.file),
          ...adds.filter((a) => a.id === id).map((a) => a.symbol.card.file_path),
        ];
        const changedFilesOf = (files: Array<string | null | undefined>) => [...new Set(files.filter(hasChanged).map((f) => normFile(f!)))].sort();
        const linkWaitsOn = new Map(
          (saved?.changed.size ? acceptance.accepted : []).flatMap((r) => {
            const files = changedFilesOf([...linkFiles(r), ...codeOf(r.source), ...codeOf(r.target)]);
            return files.length ? [[linkKey(r), files] as const] : [];
          })
        );
        if (linkWaitsOn.size) {
          const waitingLinks = acceptance.accepted.filter((r) => linkWaitsOn.has(linkKey(r)));
          acceptance.accepted = acceptance.accepted.filter((r) => !linkWaitsOn.has(linkKey(r)));
          (args.acceptLinks ?? []).forEach((item, index) => {
            const cards = acceptedLinks([item], waitingLinks).accepted.map(linkKey);
            if (cards.length) waitingDecisions.push({ in: "acceptLinks", index, cards, files: [...new Set(cards.flatMap((k) => linkWaitsOn.get(k)!))].sort() });
          });
        }
        // A link that would be a second parent the catalog allows no second of (one-to-many: a target takes one) is not staged: it stays a
        // suggestion with the parent it has on its card, for the agent to decide (#2047). Nothing is rejected for it.
        const linkConflicts = suggestedLinkConflicts(
          suggestedAll,
          before.relationships().filter((rel) => rel.status !== "deleted"),
          specOfEnd,
          new Set(acceptance.accepted.map(linkKey))
        );
        // A holder this same call deletes (acceptDeletes: a symbol that moved) is only held, not gone: the delete may be blocked, so
        // the link stays a suggestion and its card says to accept it again once the delete is staged.
        const deleteWaitsOn = (d: { id: string; file: string }) => (saved?.changed.size ? changedFilesOf([d.file, ...codeOf(d.id)]) : []);
        const deletingIds = new Set(acceptedDeletes(args.acceptDeletes ?? [], plan.candidateDeletes).accepted.filter((d) => !deleteWaitsOn(d).length).map((d) => d.id));
        for (const [k, c] of linkConflicts) {
          if (!deletingIds.has(c.holder.source) && !deletingIds.has(c.holder.target)) continue;
          linkConflicts.set(k, {
            ...c,
            message: `${c.message.split(" Not staged.")[0]} Not staged: ${c.holder.source} --[${c.holder.predicate}]--> ${c.holder.target} names an element this call's acceptDeletes deletes, and a delete that is blocked leaves it in place. Accept this link again once the delete is staged.`,
          });
        }
        const relationships = acceptance.accepted.filter((r) => !linkConflicts.has(linkKey(r)));
        const acceptedKeys = new Set(relationships.map(linkKey));
        const suggestedLinks = suggestedAll.filter((r) => !acceptedKeys.has(linkKey(r)));
        // Of the links this run suggests, accepted ones too: not those the range left out or a decision rejected (#2774).
        const inferredTests = suggestedAll.filter((r) => r.edge === INFERRED_TEST_EDGE).length;
        const acceptConflicts = acceptance.accepted.filter((r) => linkConflicts.has(linkKey(r)));

        // What each rule decided, and how each decide item of this call fared.
        // Every rule, one that decided nothing included: a rule that matches nothing may be mistyped.
        const ruleReports: RuleReport[] = rules.filter((r) => !applied.held.has(r.rule.name)).map((r) => ruleReport(r.rule, plan, applied.untouched, relationshipsByRule, undefined, applied.overrode));
        // A kept none item covers symbols already recorded as not elements: the rule holds them now,
        // so those records are retired (#1332).
        const retiredByRule = new Map<string, string[]>();
        for (const d of decided.rules) {
          const r = d.compiled;
          if (!d.keep || r.decision.kind !== "none" || !r.rule.where || applied.held.has(r.rule.name)) continue;
          const keys: string[] = [];
          for (const s of extraction.symbols) {
            const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
            if (decisions.notElements[key]?.how !== "rejected" || keys.includes(key)) continue;
            if (r.matches(subjectOf(s, ownerTypeOf(s)))) keys.push(key);
          }
          if (keys.length) retiredByRule.set(r.rule.name, keys);
        }
        // The default page is shared among the held items, so many of them keep the answer inside its budget (#2911).
        const heldPage = { offset: args.offset ?? 0, limit: args.limit ?? Math.ceil(DEFAULT_HELD_SYMBOLS / Math.max(applied.held.size, 1)) };
        const { decideResults, heldItems, waitingDecisions: decisionsThatWait } = decideResultsOf({
          decided,
          plan,
          fileRules,
          ruleReports,
          needsAttributesByRule,
          sentInvalidByRule,
          retiredByRule,
          applied,
          invalidCards: new Set([...invalid, ...notReplaced.filter((n) => n.errors.length)].map((c) => c.cardId)),
          symbols: extraction.symbols,
          plannedAt,
          notElementKeys,
          liveKeys,
          graph: before,
          changeset: { name: changeset?.name ?? name, exists: !!changeset },
          replaced: carriedDone.replaced,
          shownIds,
          preview: !!preview,
          heldForWarming,
          page: heldPage,
        });
        waitingDecisions.push(...decisionsThatWait);
        // Rules the file already held under another name: saved, but not by this call.
        const heldAlready = new Map<string, string>();

        // A where item that covers more than the agent was shown waits for confirm, and only it (#1941, #2552). With nothing else to apply, the answer says just that.
        const othersApplied = decideResults.some((r) => r.status === "applied" || r.kept) || !!args.acceptLinks?.length || !!args.acceptDeletes?.length || rejectItems.length > problemAt.size || cleared + clearedRelationships > 0;
        const heldAnswer = heldSection(heldItems, shownIds.size, heldPage, othersApplied);
        if (heldItems.size && !othersApplied) {
          const onlyHeld = {
              changeset: changeset ? { id: changeset.id, name: changeset.name } : null,
              ...heldAnswer,
              // limit and offset page the held symbols, not the report: the report keeps its own default page (#2028).
              decide: batchReport(decideResults, { verbose: args.verbose, written: ["applied", "kept"] }),
              ...rejectSection(),
              ...waitingSection(),
              next: [
                "Nothing was staged or recorded. Read the held items' counts and symbols, then call codebase_extract again with the same decide items and confirm: true to apply them, or with narrower items.",
              ],
          };
          return jsonResult(args.detail === "full" ? onlyHeld : foldedCompact(onlyHeld, "send fewer decide items in a call, or a smaller limit"), { compact: true });
        }

        // Everything staged in one write: adds, updates (an update of an element this changeset
        // adds rewrites the add in place), relationships.
        const batch: Array<Omit<StagedChange, "sequenceNumber">> = [];
        const rewrites: Array<{ elementId: string; change: Omit<StagedChange, "sequenceNumber"> }> = [];
        for (const { add, element } of valid) {
          batch.push({
            type: "add",
            elementId: add.id,
            layerName: add.layer,
            after: element.toJSON() as unknown as Record<string, unknown>,
            // A copy each, so changes.yaml spells each one out rather than aliasing a shared object.
            origin: structuredClone(addOrigins.get(add.id)!),
          });
        }
        const stagedUpdates: PlannedUpdate[] = [];
        for (const update of plan.updates) {
          const current = await currentSnapshot(model, before, working, update.id, update.layer);
          if (!current) continue;
          const after = patched(current.snapshot, update, now);
          if (current.stagedAdd) {
            rewrites.push({
              elementId: current.stagedAdd.elementId,
              change: {
                type: "add",
                elementId: current.stagedAdd.elementId,
                layerName: current.stagedAdd.layerName,
                ...(current.stagedAdd.before !== undefined ? { before: current.stagedAdd.before } : {}),
                after,
              },
            });
          } else {
            batch.push({ type: "update", elementId: update.id, layerName: update.layer, before: current.snapshot, after });
          }
          stagedUpdates.push(update);
        }
        for (const r of relationships) {
          const reason = acceptance.reasons.get(linkKey(r));
          batch.push(relationshipChange(r, { by: "agent", suggestedBy: `edge:${linkEdge(r)}`, ...(reason ? { reason } : {}) }));
        }

        // Candidate deletes are suggestions with their evidence (#1492): the element's code is gone, as
        // far as the index can see. Only the ones the agent accepts (acceptDeletes) are staged, with
        // the relationships that name them, as the agent's own decision. A candidate that is the
        // as-built changeset's own add, is not in the base model, or that elements which stay still
        // reference is not staged, and says why.
        const stagedDeletes: StagedDelete[] = [];
        plan.candidateDeletes = addedForNoCode(plan.candidateDeletes, before, carriedDecisions);
        // What the plan updates or deletes is said on the suggestion (#1712, #2317).
        const planSide = since && planForCards ? await plannedSide(model, manager, planForCards) : null;
        if (planSide) markPlanned(plan.candidateDeletes, planSide);
        const suggestedDeletes = [...plan.candidateDeletes];
        const notSuggestedIn: SuggestionContext = { graph: before, planned: planSide, ...(layers ? { layers } : {}), changes, plan, heldStale: heldStale.candidateDeletes };
        const plannedNotListed = plannedDeletesNotSuggested(suggestedDeletes, notSuggestedIn);
        const deleteAcceptance = acceptedDeletes(args.acceptDeletes ?? [], plan.candidateDeletes);
        const deletesWaiting = deleteAcceptance.accepted.filter((d) => deleteWaitsOn(d).length);
        if (deletesWaiting.length) {
          deleteAcceptance.accepted = deleteAcceptance.accepted.filter((d) => !deletesWaiting.includes(d));
          (args.acceptDeletes ?? []).forEach((item, index) => {
            const hit = acceptedDeletes([item], deletesWaiting).accepted;
            if (hit.length) waitingDecisions.push({ in: "acceptDeletes", index, cards: hit.map((d) => d.id), files: [...new Set(hit.flatMap(deleteWaitsOn))].sort() });
          });
        }
        const candidateDeletesListed = plan.candidateDeletes.length;
        if (deleteAcceptance.accepted.length) {
          const tracker = dependencyTracker(model);
          const going = new Set(deleteAcceptance.accepted.map((d) => d.id));
          const why = new Map<string, string>();
          const ready = new Map<string, { snapshot: Record<string, unknown>; base: { id?: unknown; path?: unknown } }>();
          for (const d of deleteAcceptance.accepted) {
            const current = await currentSnapshot(model, before, working, d.id, d.layer);
            const base = (await model.getBaseLayer(d.layer))?.getElement(d.id);
            if (!current || current.stagedAdd || !base) {
              why.set(d.id, "the as-built changeset adds this element, or the base model does not have it");
              going.delete(d.id);
            } else ready.set(d.id, { snapshot: current.snapshot, base });
          }
          for (let changed = true; changed; ) {
            changed = false;
            for (const id of [...going]) {
              const dependents = tracker.traceDependencies(id, TraceDirection.DOWN, null).filter((dep) => !going.has(dep));
              if (dependents.length === 0) continue;
              why.set(id, `${dependents.length} element(s) still reference it (${dependents.slice(0, 3).join(", ")})`);
              going.delete(id);
              changed = true;
            }
          }
          const left: CandidateDelete[] = [];
          for (const d of plan.candidateDeletes) {
            if (!going.has(d.id)) {
              left.push(why.has(d.id) ? { ...d, detail: `${asSentence(d.detail)} Not staged: ${why.get(d.id)}` } : d);
              continue;
            }
            const { snapshot, base } = ready.get(d.id)!;
            const origin: ChangeOrigin = { by: "agent", suggestedBy: `candidate-delete:${d.evidence}` };
            batch.push({ type: "delete", elementId: d.id, layerName: d.layer, before: snapshot, origin: { ...origin } });
            // The relationships that name it go with it, as model_delete stages them, so a landing leaves none dangling.
            const names = new Set(elementIdentifiers(base, d.id));
            for (const rel of model.relationships.getAll().filter((r) => names.has(r.source) || names.has(r.target))) {
              const key = `${rel.source}::${rel.predicate}::${rel.target}`;
              if (batch.some((c) => c.type === "relationship-delete" && c.elementId === key)) continue;
              batch.push({
                type: "relationship-delete",
                elementId: key,
                layerName: rel.layer,
                before: {
                  source: rel.source,
                  target: rel.target,
                  predicate: rel.predicate,
                  layer: rel.layer,
                  ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
                  ...(rel.properties ? { properties: rel.properties } : {}),
                },
                origin: { ...origin },
              });
            }
            stagedDeletes.push({ id: d.id, layer: d.layer, type: d.type, evidence: d.evidence, file: d.file, ...(d.symbol ? { symbol: d.symbol } : {}), detail: d.detail });
          }
          // Not staged ones stay suggestions; the ones accepted stay in the record as what extraction offered.
          plan.candidateDeletes = left;
        }

        // Links whose calls the range removed (#2712): read before the run is saved, so it holds the base texts asked for.
        const { links: linksWithout, notRead: callersNotRead } = since && changes ? linksToCheck({
          graph: before,
          changes,
          fileText: saved ? (file) => saved.run.files[file]?.text : (file) => reader.text(file),
          suggested: suggestedDeletes,
          planned: planSide,
          ...(layers ? { layers } : {}),
          root: codebaseRoot,
        }) : { links: [], notRead: [] };

        // Existing elements whose code calls what the range changed, though their own code didn't
        // change: hints for the agent to review, never staged.
        let impactHints: ImpactHint[] = [];
        if (detection?.method === "detect_changes" && detection.impacted.length) {
          const ownCodeChanged = new Set<string>([...adds.map((a) => a.id), ...plan.updates.map((u) => u.id)]);
          for (const qn of detection.seeds ?? []) {
            const id = plan.elementOf.get(qn);
            if (id) ownCodeChanged.add(id);
          }
          impactHints = impactedElements(before, detection.impacted, extraction.project, {
            layers,
            exclude: ownCodeChanged,
            seedFiles: detection.seedFiles,
            weakCalls: weakCallKeys(extraction),
          });
        }

        // What the range changed, named (#2835): the model's elements sourced to its changed files, read against the changed lines. And
        // what the changed code uses (#2721): elements whose own code it left alone but calls or runs. Both are leads, never staged.
        let changedLeads: ChangedFileLead[] = [];
        let changedUses: ChangedUse[] = [];
        let leadsUnplacedWhy: string | undefined;
        let usesNotComputed: string | undefined;
        if (since && changes) {
          const renames = renamesOf(changes);
          // What this run adds or deletes is said where it is staged or suggested.
          const going = new Set([...adds.map((a) => a.id), ...suggestedDeletes.map((d) => d.id), ...stagedDeletes.map((d) => d.id)]);
          const candidates = [...before.elements.values()]
            .filter((e) => e.status !== "deleted" && e.status !== "added" && !going.has(e.id) && (!layers || layers.includes(e.layer)))
            .map((e) => ({ id: e.id, locations: elementLocations(e, { renames }) }));
          // A file the index is behind on has other lines than the graph's: its elements are unplaced, never unchanged.
          const symbolLines = extraction.symbolLines && new Map([...extraction.symbolLines].filter(([f]) => !behind.has(normFile(f)!)));
          const hunks = changesRead!.hunksError ? undefined : changesRead!.hunks;
          const placeOn = (files: Set<string>) => leadsOnChangedFiles(candidates, files, hunks, symbolLines && (async () => symbolLines));
          const placed = await placeOn(changes.changed);
          // A run over some of the range's files names the elements of those files, each read against the whole range: one
          // whose changed source it left out is neither unchanged here nor listed in usedByChanged.
          const ofRange = new Set([...codeRange!.changed, ...changes.changed]);
          const whole = ofRange.size > changes.changed.size ? (await placeOn(ofRange)).leads : placed.leads;
          const named = new Set(placed.leads.map((l) => l.id));
          changedLeads = whole.filter((l) => named.has(l.id));
          leadsUnplacedWhy = placed.unplacedWhy;
          const used = usedByChanged({
            changes,
            range: changesRead!,
            stale: behind,
            textOf: saved ? (file) => saved.run.files[file]?.text : (file) => reader.text(file),
            extraction,
            graph: before,
            renames,
            exclude: new Set([...going, ...whole.filter((l) => l.reading === "changed").map((l) => l.id), ...[...before.elements.values()].filter((e) => e.status === "added").map((e) => e.id)]),
            ...(layers ? { layers } : {}),
          });
          changedUses = used.uses;
          usesNotComputed = used.notComputed;
        }

        // Cross-model references to the configured repositories' models, on the callers' elements.
        let crossModel: {
          plan: CrossModelPlan;
          staged: PlannedReference[];
          alreadyPresent: number;
          updated: string[];
          unreadable: Array<{ model: string; file: string; error: string }>;
        } | null = null;
        if (crossRepo && extraction.crossEdges) {
          const targetStates = await crossModelTargets(crossRepo, extraction.crossProjects ?? {});
          const crossPlan = planCrossModelReferences({
            extraction,
            existing: before,
            elementOf: plan.elementOf,
            elements,
            hasTriple,
            targets: targetStates,
            layers,
          });
          // Layer files of the other models DR couldn't parse: their elements are unknown, so say so.
          // (One entry per model: a target with several CBM projects shares its model.)
          const externals = new Map([...targetStates.values()].filter((s) => s.external).map((s) => [s.external!, s.target.model]));
          const unreadable = [...externals].flatMap(([external, name]) => external.unreadable.map((u) => ({ model: name, ...u })));
          if (unreadable.length) {
            crossWarnings.push(
              `${unreadable.length} layer file(s) of ${[...new Set(unreadable.map((u) => `@${u.model}`))].join(", ")} could not be parsed; ` +
                "references to their elements can't be verified (unreadableModelFiles)"
            );
          }
          crossModel = {
            plan: crossPlan,
            unreadable,
            ...(await stageReferences(crossPlan.references, batch, rewrites, model, before, working, elements, now)),
          };
        }

        const summary = {
          adds: adds.length,
          updates: stagedUpdates.length,
          relationships: relationships.length,
          cards: shown.length,
          deletes: stagedDeletes.length,
          candidateDeletes: plan.candidateDeletes.length,
          suggestedLinks: suggestedLinks.length,
        };
        // Tier 1's time is left out: it stops asking at its own deadline, and a run that would have
        // fitted without it is staged even when Tier 1 ran long (Tier 1 never fails the run, §4.6).
        if (Date.now() - tier1Ms > deadline) {
          throw budgetError({
            seconds: Math.round((deadline - startedAt) / 1000),
            gotThrough: `before staging (it had planned ${summary.adds} adds, ${summary.updates} updates and ${summary.relationships} relationships, with ${summary.cards} cards, ${summary.suggestedLinks} suggested links)`,
            scope: scopeText(),
            changeset: changeset?.name ?? args.changeset,
            rerun: holdsRun,
            since,
            layers,
            runLayers: recordLayers,
            used: { forAdded: args.forAdded === true, files: !!narrowFiles?.length },
          });
        }
        if (context?.signal?.aborted) {
          throw new CLIError("codebase_extract was cancelled before staging; nothing was staged", ErrorCategory.USER);
        }
        if (!preview && !heldForWarming) releaseWriteLock = await acquireProjectWriteLock(args.rootPath);
        // Tier 1's network time is a window in which the agent (or the user) may have staged into
        // the changeset or landed something: refuse rather than stage over a model that moved.
        if (stagedState !== null && !preview && (await stagingState(manager, changeset?.id ?? null, name, (await loadModel(args.rootPath)).manifest.modified)) !== stagedState) {
          throw new CLIError(
            `The model or '${changeset?.name ?? name}' changed while Tier 1 was answering, so codebase_extract staged nothing rather than stage over it`,
            ErrorCategory.USER,
            ["Call codebase_extract again with the same arguments: Tier 1's answers are cached, so the rerun sends nothing and costs nothing"]
          );
        }
        // What the call records beside the changeset, as it is now: a changeset write that fails takes it back (#2761).
        const putBackRecords = !preview && !heldForWarming ? await markRecords(projectRoot) : null;
        // The write's own error is the one to answer with.
        const restoreFailed = (error: unknown) => console.error(`[mcp] codebase_extract: could not put the decision records back: ${error}`);
        // What this call's decide items settle beyond staging. A kept rule goes in the project's
        // rules file; one not kept records each symbol or relationship it ruled out, as reject does,
        // so later runs in this checkout leave them out.
        if (!preview && !heldForWarming && (decided.rules.length || decided.byCard.size)) {
          const decidedIn = changeset?.name ?? name;
          let wrote = false;
          const recordNone = (ruleName: string, reason: string) => {
            for (const n of plan.byRule.get(ruleName)?.none ?? []) {
              const key = decisionKey(n.file, n.symbol);
              if (decisions.notElements[key] && !checkAgain.has(key)) continue;
              decisions.notElements[key] = notElementRecord(n, reason, "rejected", { name: decidedIn, id: changeset?.id ?? null }, now);
              recordedNow.push({ symbol: n.symbol, file: n.file, how: "rejected" });
              wrote = true;
            }
          };
          const statusOf = (index: number) => decideResults.find((x) => x.index === index)?.status ?? "";
          const toKeep = new Set(decided.rules.filter((d) => d.keep && !UNAPPLIED.has(statusOf(d.index))).map((d) => d.compiled.rule.name));
          for (const d of decided.rules) {
            const r = d.compiled.rule;
            const status = statusOf(d.index);
            toKeep.delete(r.name);
            if (UNAPPLIED.has(status) || (!d.keep && status === "no-match")) continue;
            if (d.keep) {
              const saved = await saveProjectRule(projectRoot, { ...r, decided: { at: now, changeset: decidedIn } }, toKeep);
              rulesFileWritten ||= !saved.duplicateOf || saved.replaced;
              if (saved.undecides) await forgetFiles(projectRoot);
              if (saved.duplicateOf) {
                heldAlready.set(r.name, saved.duplicateOf);
                const result = decideResults.find((x) => x.index === d.index);
                if (result) result.notes = [...(result.notes ?? []), `The rules file already holds this rule as '${saved.duplicateOf}': not written again${saved.replaced ? `, and '${r.name}' as it was is gone` : ""}.`];
              }
              // The records the kept rule now holds go: the rule decides those symbols on every checkout.
              for (const key of retiredByRule.get(r.name) ?? []) {
                delete decisions.notElements[key];
                wrote = true;
              }
              continue;
            }
            recordNone(r.name, r.reason);
            for (const key of relationshipsByRule.get(r.name) ?? []) {
              const [source, predicate, target] = key.split("::");
              if (!source || !predicate || !target || decisions.notRelationships[key]) continue;
              decisions.notRelationships[key] = {
                source,
                predicate,
                target,
                reason: r.reason,
                how: "rejected",
                changeset: decidedIn,
                ...(changeset ? { changesetId: changeset.id! } : {}),
                at: now,
              };
              recordedRelationshipsNow.push({ source, predicate, target, how: "rejected" });
              wrote = true;
            }
          }
          for (const d of decided.byCard.values()) recordNone(cardRuleName(d.index), d.reason);
          if (wrote) await writeDecisions(projectRoot, decisions);
        }
        // The files rejects that waited for this call's decide items: recorded now, or kept as rules.
        if (!preview && !heldForWarming && deferredTaken.length) {
          const decidedIn = changeset?.name ?? name;
          let wrote = false;
          for (const { card, reason, index } of deferredTaken) {
            if (keepAt(index) && deferredRuled.has(index) && !unkeepable(card)) continue;
            const key = decisionKey(card.file, card.symbol);
            if (decisions.notElements[key] && !checkAgain.has(key)) continue;
            decisions.notElements[key] = notElementRecord(card, reason, "rejected", { name: decidedIn, id: changeset?.id ?? null }, now);
            recordedNow.push({ symbol: card.symbol, file: card.file, how: "rejected" });
            wrote = true;
          }
          if (wrote) await writeDecisions(projectRoot, decisions);
        }
        if (!preview && !heldForWarming) {
          for (const rule of rulesToKeep.slice(keptBeforeDeferred)) await keepRejectRule(rule);
        }

        // How far a since range reaches (git can't say: just the counts), and the few folders that
        // hold most of the cards when no element names a file in them.
        let range: RangeReport | null = null;
        let rangeSizeRead: RangeSize | null = null;
        if (since && changes) {
          let size: RangeSize | null = null;
          try {
            // Narrower ranges cost a git diff each: only for a long range, or a preview.
            const wantSteps = (commits: number) => !!preview || commits > LONG_RANGE_COMMITS || shown.length > LONG_RANGE_CARDS;
            size = saved ? saved.run.rangeSize : (deps.rangeSize ?? gitRangeSize)(codebaseRoot, changes.base, wantSteps);
          } catch {
            size = null;
          }
          rangeSizeRead = size;
          range = describeRange(size, changes.changed.size, shown);
        }
        const namedFiles = new Set(referenced);
        for (const a of adds) {
          const file = normFile(a.symbol.card.file_path);
          if (file) namedFiles.add(file);
        }
        const ignore = ignoreCandidates(shown, namedFiles);

        // The triage views: the cards grouped and counted, the functions many services share, what
        // each rule decided. All computed over the whole run, then listed a page at a time.
        const isService = (id: string) => {
          const e = elements.get(id);
          return !!e && e.layer === "application" && e.type === "applicationservice";
        };
        const helpers: SharedHelpers = sharedHelperGroups([...suggestedAll, ...(planned.present ?? [])], suggestedAll, isService, args.sharedBy ?? DEFAULT_SHARED_BY);
        const groupLimit = args.limit ?? DEFAULT_GROUPS;
        const groupDepth = args.groupDepth ?? DEFAULT_GROUP_DEPTH;
        const allGroups = groupCards(shown, referencedCount, { depth: groupDepth, since: !!since });
        const byKind = kindRows(shown, !!since && !rangeOnly);
        const untouchedSection = untouchedCards
          ? {
              untouched: {
                total: untouchedCards,
                more: "Symbols in the changed files that the range did not touch: they are not cards of this run. Call codebase_extract with view: {changed: false} to list them.",
              },
            }
          : {};
        const groupsSection = (listLimit?: number) => ({
          groups: {
            ...pageOf(
              allGroups,
              Math.min(groupLimit, listLimit ?? groupLimit),
              args.offset ?? 0,
              (next) => `Call codebase_extract with list: "groups"${args.groupDepth ? `, groupDepth: ${groupDepth}` : ""}, limit: ${groupLimit || DEFAULT_GROUPS} and offset: ${next} for the next groups.`
            ),
            depth: groupDepth,
          },
          byKind,
        });
        const savedByThisCall = decided.rules.map((d) => d.compiled.rule.name).filter((rule, i) => decideResults.some((r) => r.index === decided.rules[i].index && r.saved === "rules-file") && !heldAlready.has(rule));
        const rulesSection = (listLimit?: number) =>
          fileRules.length || ruleReports.length
            ? {
                rules: {
                  file: `documentation-robotics/${PROJECT_RULES_FILE}`,
                  inFile: fileRules.length,
                  // The rules this call wrote to the file (a kept decide item): inFile counts what the file held when the call read it.
                  ...(savedByThisCall.length ? { savedByThisCall } : {}),
                  decided: capped(ruleReports, listLimit, "rules"),
                  ...(ruleReports.length
                    ? {
                        note:
                          "What each rule decided in this run, before cards were made: notElements, staged, relationships kept from staging, and a sample. " +
                          'list: "ruleDecided" with rule: <name> lists everything one rule decided. ' +
                          RULE_SAVED_NOTE,
                      }
                    : {}),
                },
              }
            : {};
        // Where every symbol went, in one line that sums to the symbols read (the run's budget).
        const invalidByRule = invalid.filter((c) => isProjectRule(c.rule) || isTier1Rule(c.rule)).length;
        const t = plan.tally;
        const budgetParts = {
          recorded: t.recorded,
          modelled: t.modelled,
          outsideLayers: t.outsideLayers,
          decidedByRules: { notElements: t.ruleNone, staged: t.ruleStaged - invalidByRule },
          open: shown.length,
          ...(untouchedCards ? { untouched: untouchedCards } : {}),
          ...(t.untouched ? { untouchedTests: t.untouched } : {}),
        };
        const overrodeTotals = [...applied.overrode.values()].reduce((o, x) => ({ decided: o.decided + x.decided, rejected: o.rejected + x.rejected }), { decided: 0, rejected: 0 });
        const budgetSection = {
          budget: {
            symbols:
              budgetParts.recorded +
              budgetParts.modelled +
              budgetParts.outsideLayers +
              budgetParts.decidedByRules.notElements +
              budgetParts.decidedByRules.staged +
              budgetParts.open +
              (budgetParts.untouched ?? 0) +
              (budgetParts.untouchedTests ?? 0),
            ...budgetParts,
            ...(overrodeTotals.decided || overrodeTotals.rejected ? { rulesOverrodeTier0: overrodeTotals } : {}),
            note:
              "Every symbol this run read, once: recorded (a decision recorded earlier), modelled (an element names it), outsideLayers, decided by your rules and decide items " +
              "(staged counts symbols, so infrastructure merged into one element counts each), " +
              (untouchedCards ? "untouched (in changed files, not changed by the range), " : "") +
              (t.untouched ? "untouchedTests (test cases of changed files that the range's lines did not change: left alone), " : "") +
              "and open: the cards left for you (needs-attributes cards included). The parts sum to symbols. Cards with a suggestion are in open: nothing is staged for a suggestion until you decide. rulesOverrodeTier0 counts what your rules decided differently from Tier 0's or the node mapping's suggestions (per rule in rules.decided).",
          },
        };
        // What the call staged beside an element of its type, once per file for the whole call (#2705).
        const sameFileRows = decideItems.length ? sameFileByFile(decided, plan) : [];
        const decideBase = decideItems.length
          ? {
              decide: {
                ...shortened(
                  batchReport(decideResults, {
                    verbose: args.verbose,
                    // With an item held, limit pages its symbols (#2028).
                    limit: (heldItems.size ? undefined : args.limit) ?? (args.detail === "full" ? undefined : COMPACT_ATTENTION),
                    written: ["applied", "kept", "would-apply"],
                    writtenNeedsAttention: decisionNeedsAttention,
                  })
                ),
                ...(preview || heldForWarming ? {} : whatWasRecorded(decided, decideResults, heldAlready, rulesFileWritten)),
              },
            }
          : undefined;
        const decideSection = (listLimit?: number) =>
          decideBase
            ? { decide: { ...decideBase.decide, ...sameFileSection(sameFileRows, capped(sameFileRows.map(shortSameFileRow), listLimit, "sameFile"), preview) } }
            : {};
        // What a rule did to Tier 0's suggestions, where the answer starts, never only as a nested count (#1424).
        const warnings = [
          ...ruleWarnings(ruleReports, preview || heldForWarming),
          ...keptRuleConflicts(applied, decided, new Set(plan.undecided.map((c) => c.cardId)), extraction.symbols),
        ];
        // detect_changes did not answer and git's changed lines stood in: said first, with what to do (#1991).
        const fallbackNotice = detection?.method === "git-hunks" ? detectionFallbackNotice(detection.fallback, detection.evidence) : undefined;
        const helpersSection = (listLimit?: number) =>
          helpers.helpers.length
            ? {
                sharedHelpers: {
                  sharedBy: helpers.sharedBy,
                  links: helpers.links,
                  staging: helpers.staging,
                  helpers: capped(helpers.helpers, Math.min(listLimit ?? 20, 20), "sharedHelpers"),
                  note:
                    `Each of these realizes more than ${helpers.sharedBy} services (sharedBy; pass another number to move the line): shared helpers, probably, not the behaviour of any one service. ` +
                    `Nothing is left out because of it: ${helpers.staging} of their ${helpers.links} 'realizes' links are suggested by this run (none is staged until you accept it). To leave a helper's links out, on record: ` +
                    'decide: [{relationship: {source: "<its id>", predicate: "realizes"}, as: "none", reason, keep: true}] (preview: true counts what it removes).',
                },
              }
            : {};

        // Files the range changed that no card reads (fixtures, data files) and the folders code names
        // as files it uses: listed for the agent to check, never drift and never staged (#1196).
        // Read for the record's layers too: the saved run answers the calls after this one, whatever layers they ask for.
        const scanLayers = layers && recordLayers ? [...new Set([...layers, ...recordLayers])] : undefined;
        const readScans = (): RangeScans => {
          const scans: RangeScans = { ...NO_SCANS };
          const sources = (deps.codebaseFiles ?? readCodebaseFiles)(codebaseRoot);
          if (sources.error) scans.storeReadError = sources.error;
          if (!scanLayers || scanLayers.includes("data-store")) {
            // The lines the range changed, else its files (git couldn't give the hunks): what it touched is listed first, and alone in the answer (#2726).
            const range: RangeLines | undefined = rangeChanges
              ? { changed: rangeChanges.changed, deleted: [...rangeChanges.deleted.keys()], ...(rangeChanges.hunks && !rangeChanges.hunksError ? { hunks: rangeChanges.hunks } : {}) }
              : undefined;
            const found = findContentFolders(sources, range, deadline);
            const written = scanWrittenDirectories(sources, range, deadline);
            scans.contentFolders = found.candidates;
            scans.folderNames = found.named;
            scans.storeCandidates = rangeFirst([...found.candidates, ...written.candidates], touchedByRange);
            scans.unplacedWrites = written.unplaced;
            scans.storeUnreadable = found.unreadable.length;
            scans.storeNotReached = Math.max(found.notReached, written.notReached);
          }
          if (!scanLayers || scanLayers.includes("api")) {
            // Only the routes the code serves: a route it calls (unhandled) must not hide a registration of the same verb and path (#2062).
            // Read from every route in the graph, not only this run's cards: a since run's cards cover only routes in its range.
            const graphRoutes = extraction.graphRoutes ?? [];
            const routeCards = new Set([
              ...extraction.symbols.filter((s) => s.card.label === "Route" && !s.unhandled).flatMap((s) => routeKey(s.card.qualified_name) ?? []),
              ...graphRoutes.filter((r) => r.served).flatMap((r) => routeKey(r.qualifiedName) ?? []),
            ]);
            // A line the graph already has as a call into (or an unlinked registration of) a route, from that file, is on that route's card.
            const reachedFrom = new Set(
              graphRoutes
                .filter((r) => !r.served)
                .flatMap((r) => {
                  const key = routeKey(r.qualifiedName);
                  return key ? r.files.map((f) => `${key}@${f}`) : [];
                }),
            );
            // Only the lines the range changed (#2521); without them (git couldn't give the hunks) each changed file is listed whole, and says so.
            const found = findRouteCandidates(sources, rangeChanges?.changed, routeCards, reachedFrom, rangeChanges && !rangeChanges.hunksError ? rangeChanges.hunks : undefined);
            scans.routeCandidates = found.candidates;
            scans.routeCandidatesByFile = found.byFile;
            scans.routesNotRead = found.notRead.length;
            scans.routesOutsideChangedLines = found.outsideChangedLines ?? 0;
            scans.routesChangedLinesUnread = !!found.changedLinesUnread;
          }
          if (!scanLayers || scanLayers.includes("api") || scanLayers.includes("application")) {
            const found = findApiClientCandidates(sources, rangeChanges?.changed);
            scans.apiClientCandidates = found.candidates;
            scans.apiClientsNotRead = found.notRead.length;
          }
          return scans;
        };
        // A pass over some of the range's files lists none of these: they are the range's, and stay in its record.
        const scansRead = narrowing || exactFiles ? null : saved ? saved.run.scans : Date.now() < deadline ? readScans() : null;
        const {
          storeCandidates,
          contentFolders,
          folderNames,
          storeReadError,
          storeUnreadable,
          storeNotReached,
          unplacedWrites,
          routeCandidates,
          routeCandidatesByFile,
          routesNotRead,
          routesOutsideChangedLines,
          routesChangedLinesUnread,
          apiClientCandidates,
          apiClientsNotRead,
        } = scansRead ? scansForLayers(scansRead, layers) : NO_SCANS;
        let contentChanges: ContentChangeGroup[] = [];
        if (scansRead && rangeChanges && inCodeScope) {
          const notRead = (f: string) => !inCodeScope!(f);
          contentChanges = groupContentChanges([...rangeChanges.changed].filter(notRead), [...rangeChanges.deleted.keys()].filter(notRead), contentFolders, folderNames);
        }
        // The run's lists in full, so one the response shortens is reachable with list: <name>.
        const updatedList = stagedUpdates.map((u) => ({ id: u.id, fields: Object.keys(u.fields) }));
        // What the code says that the model's elements don't yet: suggestions with their evidence, staged only for an agent decision (#1492).
        const suggestedUpdatesList = plan.suggestedUpdates.map((u) => ({
          id: u.id,
          symbol: sourceSymbolOf(u.symbol),
          file: u.symbol.card.file_path,
          fields: Object.keys(u.fields),
          suggestion: suggestionOf(u.symbol.tier0) ?? undefined,
        }));
        const impactedList = impactHints.map(({ id, symbol, hop, via, viaEdge, rolledUp }) => ({ id, symbol, hop, via, viaEdge, ...(rolledUp ? { rolledUp } : {}) }));
        const runLists: Record<string, unknown[]> = {};
        const keepList = (listName: string, items: unknown[]) => {
          if (items.length) runLists[listName] = items;
        };
        keepList("candidateDeletes", plan.candidateDeletes);
        keepList("sameFile", sameFileRows);
        keepList("sketchesToCheck", plan.sketchesToCheck);
        keepList("linksToCheck", linksWithout);
        keepList("plannedDeletesNotSuggested", plannedNotListed);
        keepList("unjudged", plan.unjudged);
        keepList("heldDeletes", heldStale.candidateDeletes);
        keepList("heldSketches", heldStale.sketchesToCheck);
        keepList("suggestedLinks", suggestedLinks.map((r) => suggestedLinkItem(r, extraction.project, linkConflicts)));
        keepList("deleted", stagedDeletes);
        keepList("retyped", plan.retyped);
        keepList("outsideLayers", plan.leftOutByLayers);
        keepList("updated", updatedList);
        keepList("suggestedUpdates", suggestedUpdatesList);
        keepList("impacted", impactedList);
        keepList("onChangedFiles", changedLeads);
        keepList("usedByChanged", changedUses);
        keepList("rules", ruleReports);
        keepList("sharedHelpers", helpers.helpers);
        keepList("sharedTestHelpers", planned.sharedTestHelpers);
        keepList("unplacedWrites", unplacedWrites);
        keepList("unwiredTests", planned.unwiredTests);
        keepList("weakCalls", planned.weakCallPairs);
        keepList("unmodelledCalls", planned.unmodelledCalls);
        keepList("helperCallsLeftOut", planned.helperCallsLeftOut);
        keepList("contradictedGaps", contradictedGaps);
        keepList("declaredSpecNotStaged", notInDeclaredSpec);
        keepList("retiredDecisions", plan.decisions?.retired ?? []);
        keepList("storeCandidates", storeCandidates);
        keepList("routeCandidates", routeCandidates);
        keepList("apiClientCandidates", apiClientCandidates);
        keepList("contentChanges", contentChanges);
        keepList("rangeFiles", rangeFiles ?? []);
        keepList("leftOut", rangeLimit?.leftOut ?? []);
        keepList("carried", carriedItems(carriedDecisions, carriedDone));
        keepList("notElementsInRange", inRangeNotElements?.rows ?? []);
        keepList("notFollowed", notFollowed);
        keepList("testFilesNotRead", (extraction.testFilesNotRead ?? []).map((file) => ({ file })));
        for (const r of rules) {
          const d = plan.byRule.get(r.rule.name);
          keepList(`ruleDecided:${r.rule.name}`, [
            ...(d?.staged ?? []).map((id) => ({ staged: id })),
            ...(d?.none ?? []).map((n) => ({ notElement: `${n.file ?? ""}#${n.symbol}`, label: n.label })),
            ...(relationshipsByRule.get(r.rule.name) ?? []).map((key) => ({ relationship: key })),
          ]);
        }
        // The files with uncommitted changes the run read: those the index saw and those it didn't.
        // Files the index read are hashed; files edited after the index was taken were not read, so they are marked
        // never to settle: committing them must not move the reconciled commit past code the model lacks.
        const uncommittedAsRead = async (): Promise<Record<string, string | null>> => {
          const readFiles = (indexJudgement.uncommittedRead ?? []).filter((f) => !indexJudgement.editedSince.includes(f)).sort();
          return {
            ...(readFiles.length ? await hashFiles(codebaseRoot, readFiles) : {}),
            ...Object.fromEntries(indexJudgement.editedSince.map((f) => [f, UNREAD_EDIT])),
          };
        };
        // The routes are read once a since run needs them, to compare with an earlier run's or to record for a later one.
        const routesRecorded = saved?.run.routes ? { reach: saved.run.routes } : saves && since && rangeChanges && changes ? (routesNow ?? (await readRoutesNow())) : null;
        // What the run read, saved before any record names it (#2670). A run that can't save it says so. A pass over part of the range saves
        // none: the record keeps its earlier run while that is still what the pass read, and names none after, so decisions read the code.
        const stillRead = async (name: string): Promise<boolean> => {
          const earlier = await loadRun<ChangeDetection, RangeScans>(projectRoot, name);
          if ("missing" in earlier) return false;
          const since = await changedSinceSaved(earlier.run, codebaseRoot, head, deps);
          return !("error" in since) && ![...since.changed].some((f) => !narrowing?.files.size || fileMatches(f, [...narrowing.files]));
        };
        const earlierRun = narrowing && holdsRun && storedBefore?.gitHead === head ? storedBefore.run : undefined;
        let runName = saved?.name ?? (earlierRun && (await stillRead(earlierRun)) ? earlierRun : undefined);
        let runNotSaved: string | undefined;
        if (saves && savedGraph !== null && !heldForWarming && editedDuringRead) {
          try {
            const kept = await saveRun(
              projectRoot,
              {
                format: SAVED_RUN_FORMAT,
                dr: await getCliVersion(),
                cardVersion: CARD_VERSION,
                analyzer: basisAnalyzer,
                readWith: basisReadWith,
                head,
                since: since ?? null,
                base: rangeChanges?.base ?? null,
                index: { analyzer, freshness, judgement: indexJudgement, staleFiles },
                readFiles: changes ? [...changes.changed] : null,
                checkedFiles: [...checkFiles],
                clusters: !!args.clusters && !preview,
                changes: changesRead ? withoutFileAtBase(changesRead) : null,
                detection,
                files: reader.files,
                baseFiles,
                scans: scansRead,
                ...(routesRecorded && "reach" in routesRecorded ? { routes: routesRecorded.reach } : {}),
                rangeSize: rangeSizeRead,
                cbmignored: [...cbmignoredFiles],
                uncommitted: await uncommittedAsRead(),
                dirty: dirtyNow,
                editedDuringRead,
              },
              savedGraph
            );
            runName = kept.name;
            setSpanAttribute(planSpan, "extract.saved.bytes", kept.bytes);
          } catch (error) {
            runNotSaved = `What this run read could not be saved (${error instanceof Error ? error.message : String(error)}), so a decision on it reads the code again.`;
          }
        } else if (saves && !heldForWarming && !editedDuringRead) {
          runNotSaved = "What this run read was not saved: commits were made while it read the code, and git couldn't list what they changed. A decision on it reads the code again.";
        }
        // A preview, and a run held while the index job fills Tier 1's cache (warming), stage and
        // record nothing: they say what a run would do.
        if (preview || heldForWarming) {
          const target = changeset?.name ?? name;
          if (preview) {
            // The preview's cards and lists, so every list it shortens can be read in full with
            // preview: true and list or view. Not a decision, not staged: the next preview replaces it.
            const record: StoredCards = {
              changesetId: "",
              changesetName: target,
              gitHead: head,
              since: since ?? null,
              layers: layers ?? null,
              ...(rangeLimit ? { limitedTo: rangeLimit.limitedTo } : {}),
              baseModified,
              createdAt: now,
              ...(runName ? { run: runName } : {}),
              cards: undecided,
              ...(preview
                ? {
                    previewOf: {
                      ...(namedChangeset !== undefined ? { changeset: namedChangeset } : {}),
                      ...(args.since !== undefined ? { since: args.since } : {}),
                      ...(args.layers?.length ? { layers: args.layers } : {}),
                      ...(asked ? { files: asked } : {}),
                      ...(args.forAdded ? { forAdded: true as const } : {}),
                      ...(decideItems.length ? { decided: true as const } : {}),
                    },
                  }
                : {}),
              // Cards this preview's card items decided, so a run that applies them still finds them.
              ...(decided.byCard.size ? { earlierCards: [...decided.byCard.values()].map((d) => d.card) } : {}),
              ...(rangeOnly ? { rangeOnly: true } : {}),
              ...(Object.keys(runLists).length ? { lists: runLists } : {}),
            };
            await writeFile(path.join(extractDir(projectRoot), PREVIEW_FILE), JSON.stringify(record), "utf-8");
            await pruneRuns(projectRoot);
          }
          const would =
            `A run with these arguments would stage ${summary.adds} add(s), ${summary.updates} update(s)${summary.deletes ? `, ${summary.deletes} delete(s)` : ""} ` +
            `and ${summary.relationships} relationship(s) into '${target}', and leave ${summary.cards} card(s) and ${summary.candidateDeletes} candidate delete(s).${summary.cards ? "" : leftOutNote(leftOut)}${rangeLimit ? ` ${limitSentence(rangeLimit.limitedTo).trim()}` : ""}`;
          // Held to the budget as a run's answer is (#2911): its pointers are made the preview's own before the fold, and after it.
          const heldToBudget = (answer: Record<string, unknown>) => {
            if (args.detail === "full") return asPreviewReads(preview, foldForSize(asPreviewReads(preview, answer), FULL_BUDGET_BYTES, { full: true }));
            const instead = preview ? "preview fewer decide items at a time, without verbose or a large limit" : "repeat the call once Tier 1's cache is filled";
            return asPreviewReads(preview, foldedCompact(asPreviewReads(preview, answer), instead));
          };
          return jsonResult(
            heldToBudget({
              ...(fallbackNotice ? { detectChangesFallback: fallbackNotice } : {}),
              ...(warnings.length ? { ruleWarnings: warnings } : {}),
              ...(preview
                ? { preview: true, message: `Preview: nothing was staged or recorded. ${would}${unseenStep ? ` ${unseenStep}` : ""}` }
                : {
                    warming: true,
                    message:
                      "Tier 1 is warming: the codebase_index job is filling its answer cache, and this run has more cards without a cached answer " +
                      `than it could ask in its time, so nothing was sent to Tier 1 and nothing was staged (tier1.notice). ${would}`,
                  }),
              ...(heldForWarming && tier1Block ? { tier1: tier1Block } : {}),
              ...carriedAnswer(carriedDecisions, carriedDone, shown, { preview: true, listed: `list: "carried" with preview: true lists every one` }),
              ...waitingSection(),
              ...(runNotSaved ? { runNotSaved } : {}),
              changeset: target,
              analyzer,
              index: describeIndex(freshness, indexJudgement),
              ...staleIndexBlock(),
              scope: {
                since: since ?? null,
                ...(rangeRead ? rangeScope(args.detail === "compact" ? "compact" : "full") : { files: "all" }),
                ...(detection ? { changedSymbols: describeDetection(detection) } : {}),
                layers: layers ?? "all",
                ...(rangeLimit ? { limitedTo: limitBlock(rangeLimit) } : {}),
                ...savedRunScope(),
              },
              ...(detection?.method === "detect_changes"
                ? {
                    impacted: {
                      total: impactHints.length,
                      ...(impactHints.length ? { more: 'Call codebase_extract with list: "impacted" to list them.' } : {}),
                    },
                  }
                : {}),
              ...changedSections(changedLeads, changedUses, { unplacedWhy: leadsUnplacedWhy, notComputed: usesNotComputed }, 0),
              ...(range ? { range } : {}),
              wouldStage: {
                adds: summary.adds,
                updates: summary.updates,
                ...(summary.deletes ? { deletes: summary.deletes } : {}),
                relationships: summary.relationships,
                ...(crossModel?.staged.length ? { references: crossModel.staged.length } : {}),
                byLayer: byLayer(adds, stagedUpdates, relationships),
              },
              ...(suggestedUpdatesList.length ? {
                    suggested: {
                      updates: {
                        total: suggestedUpdatesList.length,
                        note: "Not staged: updates to elements the model has that you would accept with decide as: suggestion.",
                        // asPreviewReads makes this call a read of the preview's own record: preview: true.
                        more: 'Call codebase_extract with list: "suggestedUpdates" to list them.',
                      },
                    },
                  } : {}),
              // What a run would say about federation: an unreadable cross-repo.json, models no
              // longer declared, model files that couldn't be parsed.
              ...(crossDeclared?.undeclared.length || crossWarnings.length
                ? {
                    crossModel: {
                      ...(crossDeclared?.undeclared.length ? { undeclared: crossDeclared.undeclared } : {}),
                      ...(crossWarnings.length ? { warnings: crossWarnings } : {}),
                    },
                  }
                : {}),
              candidateDeletes: summary.candidateDeletes,
              undecided: {
                total: summary.cards,
                ...(changes ? { changedInRange: shown.filter((c) => c.changedInRange).length } : {}),
                ...untouchedSection,
                ...groupsSection(),
              },
              ...budgetSection,
              ...rulesSection(),
              ...decideSection(args.detail === "full" ? undefined : COMPACT_ATTENTION),
              ...rejectSection(),
              ...helpersSection(),
              ...notFollowedSection(),
              ...testFilesNotRead(extraction),
              ...(ignore ? { ignoreCandidates: ignore } : {}),
              ...notElementsResult(onDisk, plan.skipped, [], 0, MAX_LISTED, undefined, leftOut),
              ...notRelationshipsResult(onDisk, relationshipsSkipped, [], 0),
              next: [
                ...(preview
                  ? [
                      ...(summary.cards ? [previewCardsStep(summary.cards)] : []),
                      "To run it, call codebase_extract with the same arguments and no preview.",
                    ]
                  : [
                      "Tell the user Tier 1 is filling its answer cache in the background (tier1.warming: cards done of total, cost so far, about how long is left). " +
                        "Wait for it: call codebase_index with status: true and wait: 30 until job.tier1.state isn't running (project_status shows it too), " +
                        "then call codebase_extract again with the same arguments: every card is then answered from the cache, at no cost. " +
                        "Or, if the user doesn't want to wait, call it with tier1: false for a Tier-0-only run now.",
                    ]),
                ...(range?.narrower.length
                  ? [
                      `For a narrower range, call it with since set to one of: ${range.narrower
                        .map((n) => `"${n.since}" (the last ${n.commitsBack} commits, about ${n.estimatedCards} cards)`)
                        .join(", ")}; add preview: true to count it first.`,
                    ]
                  : []),
                ...exportedStep(leftOut),
                ...(ignore ? [ignoreStep(ignore)] : []),
              ],
              durationMs: Date.now() - startedAt,
            }),
            { compact: true }
          );
        }

        // The changeset active now: a run replaces none (#2472). The plan this as-built side is compared with is another matter.
        const activeId = await manager.getActiveId();
        const activeNow = activeId ? { id: activeId, name: (await manager.load(activeId))?.name ?? activeId } : null;
        const recordedPrevious = besidePlan;

        // The purpose of the changeset this run makes (#1370): decided once and kept in the run's
        // record, so a changeset created later for waiting cards declares the same. A run into a
        // changeset that already holds one keeps the purpose recorded then.
        let purposeDecision: ExtractionPurposeDecision | undefined;
        if (since) {
          // A verification record made when no plan was known takes the plan known now (#2667).
          const verifies = stored?.verifies ?? (stored?.purpose === "verification" ? namedPlan?.id : undefined);
          const earlier = stored?.purpose
            ? readPurpose({ purpose: stored.purpose, verifies, scope: stored.since ? { since: stored.since, codeCommit: stored.gitHead, limitedTo: rangeLimit?.limitedTo.files ?? stored.limitedTo?.files } : undefined })
            : undefined;
          const allKnownNames = new Map<string, string>();
          const stagedPlans: Array<{ id: string; name: string }> = [];
          for (const other of await manager.listMetadata()) {
            allKnownNames.set(other.id!, other.name);
            if (other.status !== "staged" || other.id === changeset?.id) continue;
            if ((await purposeOf(projectRoot, other)).purpose === "plan") stagedPlans.push({ id: other.id!, name: other.name });
          }
          purposeDecision = earlier
            ? {
                declaration: earlier,
                note:
                  earlier.purpose === "verification"
                    ? `A verification record, never landed.${earlier.verifies ? ` It verifies the plan '${allKnownNames.get(earlier.verifies) ?? earlier.verifies}'.` : " It found no staged plan to verify."}`
                    : "A reconcile: landing it reconciles the model with the code it read.",
              }
            : decideExtractionPurpose({
                since,
                limitedTo: rangeLimit?.limitedTo.files,
                gitHead: head,
                explicit: args.purpose,
                // An active plan makes the run its verification; one named only says which it would verify (#1352).
                previousActive: args.plan ? null : namedPlan,
                plan: namedPlan,
                sinceCommit: (deps.resolveCommit ?? resolveCommit)(codebaseRoot, since),
                reconciledCommit: model.manifest.reconciled?.read_commit ?? model.manifest.reconciled?.code_commit,
                stagedPlans,
              });
        }

        // A run makes a changeset only to stage into it: a run that stages nothing leaves its cards
        // and candidate deletes for the agent without creating or activating an empty changeset
        // (which would then sit in project_status as the next thing to resume).
        const stages = batch.length > 0 || rewrites.length > 0 || edits.any;
        const hasWork = stages || undecided.length > 0 || plan.candidateDeletes.length > 0 || suggestedLinks.length > 0;
        let created = false;
        // Updates whose value lands over a newer one of the base's (#2732).
        let resolvedConflicts: ElementRebase[] = [];
        let active = !!changeset && activeId === changeset.id;
        // With intent the caller has a confirmed purpose for the changeset: a bootstrap or a reconcile is created for the
        // cards too, so their elements are staged into one of the right purpose, with no changeset_create detour.
        // A reconcile or bootstrap the caller asked for (intent, or a changeset named) is made even when it
        // stages nothing (#1331): landing it as it is records that the model matches the code it read.
        // A verification record that staged nothing is not: there is nothing to record (#2284).
        const declaredPurpose = purposeDecision?.declaration.purpose ?? (since ? "reconcile" : "bootstrap");
        const reconciling = makesOnIntent({ since: since ?? null, purpose: declaredPurpose as ChangesetPurpose });
        const emptyReconcile = !changeset && !hasWork && !layers && (!!args.intent || !!args.changeset) && reconciling;
        if (changeset ? hasWork || edits.any : stages || (!!args.intent && hasWork && reconciling) || emptyReconcile) {
          if (!changeset) {
            // Its purpose: a verification record of the plan active before (verify mode), a
            // reconcile (since, no plan) or a bootstrap (the whole code).
            changeset = await manager.create(
              name,
              args.intent ?? `As-built extraction of the code at ${head.slice(0, 7)}${limit ? ", limited by files" : ""}${since ? `, files changed since ${since}` : ""}. Staged by codebase_extract.`,
              { kind: "extract" },
              purposeDecision?.declaration ?? extractionPurpose({ since, gitHead: head, previousActive: recordedPrevious })
            ).catch(async (error) => {
              await putBackRecords?.().catch(restoreFailed);
              throw error;
            });
            created = true;
          }
          const changesNow = async () => JSON.stringify((await manager.load(changeset!.id!).catch(() => null))?.changes ?? null);
          let changesBefore: string | undefined;
          try {
            changesBefore = await changesNow();
            // The founding rule at the write: nothing is staged without the agent's decision (#1492).
            assertAgentDecided(batch);
            const write = edits.with(batch, rewrites);
            // Said in the record first, as it is on disk, so a run cut off after the write is not read as the agent's own unstaging.
            const asRead = write.removals.length ? await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!)) : null;
            if (asRead) {
              const followed = new Set(carriedDone.renamed.map((r) => r.to.id));
              await writeCardsRecord(projectRoot, changeset.id!, { ...asRead, staged: [...(asRead.staged ?? []), ...stillStaged.filter((st) => followed.has(st.id))], leaving: write.removals.map((c) => c.elementId) });
            }
            try {
              resolvedConflicts = await manager.stageMany(changeset.id!, write.changes, write.rewrites, write.removals);
            } catch (error) {
              // Put back only when nothing was written: an error can also come after the changeset was saved.
              const held = asRead ? await manager.load(changeset.id!).catch(() => null) : null;
              if (held && write.removals.every(({ elementId }) => held.changes.some((c) => c.elementId === elementId))) await writeCardsRecord(projectRoot, changeset.id!, asRead!);
              throw error;
            }
          } catch (error) {
            // An error can come after the changeset was saved: what it holds then stays recorded.
            if (created || changesBefore === undefined || (await changesNow()) === changesBefore) await putBackRecords?.().catch(restoreFailed);
            // A changeset this run made and couldn't fill is not left behind.
            if (created) await manager.delete(changeset.id!).catch(() => undefined);
            throw error;
          }
          // Activate last, once staging has succeeded: only a bootstrap or a reconcile, and only when nothing is active (#2472).
          if (created && !activeId && reconciling) {
            await manager.setActive(changeset.id!);
            active = true;
          }
          await reloadModel(args.rootPath);
          if (Object.keys(plan.descriptions).length) {
            await writeFile(descriptionsFile, JSON.stringify({ ...extractedDescriptions, ...plan.descriptions }), "utf-8");
          }
        }
        // Cards earlier runs returned that this one doesn't (the agent modelled them), so reject
        // can still name them.
        const nowCards = new Set(undecided.map((c) => c.cardId));
        // The lists a narrower pass records: the run's, with what this pass read in place of what it read again.
        const carriedLists = (): Record<string, unknown[]> => {
          // A pass over some files replaces what it read again and keeps the rest; one over fewer layers replaces the lists it has.
          const merged = narrowing ? mergeRunLists(carrySource?.lists, runLists, changes?.changed ?? exactFiles ?? new Set()) : { ...carrySource?.lists, ...runLists };
          if (merged.suggestedLinks) merged.suggestedLinks = (merged.suggestedLinks as Array<{ key: string }>).filter((l) => !acceptedKeys.has(l.key) && !decisions.notRelationships[l.key]);
          // What a stale index holds out is this pass's own (#2609): which files are stale changes between runs, so an earlier run's held items are never carried; nor is what a run did with the decisions before it.
          // A plan read this pass gives the whole coverage list: a row for an element taken out of the plan does not stay (#2720).
          for (const held of ["heldDeletes", "heldSketches", "carried", "sameFile", ...(listedCoverage ? (["planCoverage"] as const) : [])] as const) {
            if (runLists[held]) merged[held] = runLists[held];
            else delete merged[held];
          }
          // The account is of the whole range already: this pass's entries, and the earlier run's for the files it didn't read (#2632).
          if (runLists.rangeFiles) merged.rangeFiles = runLists.rangeFiles;
          if (runLists.leftOut) merged.leftOut = runLists.leftOut;
          // Decided since: no longer one the declared spec kept out.
          if (merged.declaredSpecNotStaged) merged.declaredSpecNotStaged = (merged.declaredSpecNotStaged as typeof notInDeclaredSpec).filter((n) => !n.file || !n.symbol || !decidedKeys.has(decisionKey(n.file, n.symbol)) || notInDeclaredSpec.includes(n));
          return merged;
        };
        const wantedFiles = narrowing ? [...narrowing.files] : null;
        const decidedKeys = new Set([...liveKeys, ...notElementKeys, ...Object.keys(decisions.notElements), ...adds.map((a) => decisionKey(a.symbol.card.file_path, sourceSymbolOf(a.symbol)))]);
        // What a since run's cards were read with (#2565): a later run of the range compares it before carrying them.
        // Only a run that read with no narrowing of its own: a run that narrowed itself (files, forAdded, fewer layers) read part
        // of the range, held or not, so its cards stand for the range only through the run it narrowed, at this commit.
        const selfNarrowed = !!narrowing || (holdsRun && !sameLayers(recordLayers ?? null, layers ?? null));
        const runBasis: IncrementalBasis | undefined = !since || !rangeChanges
          ? undefined
          : selfNarrowed
            ? // Its cards outside the narrowing were read at the earlier run's commit: they stand for this one only if that is this commit.
              holdsRun && storedBefore?.gitHead === head ? storedBefore?.basis : undefined
            : { analyzer: basisAnalyzer, readWith: saved?.run.readWith ?? basisReadWith, decided: decidedByFile(rangeChanges.changed, decidedKeys), ...(routesRecorded && "reach" in routesRecorded ? { routes: routesRecorded.reach } : {}) };
        const carriedCards = narrowedRun ? (carrySource?.cards ?? []).filter((c) => !nowCards.has(c.cardId) && (c.checkAgain || !decidedKeys.has(decisionKey(c.file, c.symbol))) && !(wantedFiles && c.file && fileMatches(c.file, wantedFiles))) : [];
        const carried = new Set(carriedCards.map((c) => c.cardId));
        const earlierCards = new Map<string, EarlierCard>();
        for (const c of [...(storedBefore?.earlierCards ?? []), ...(storedBefore?.cards ?? [])]) {
          // The whole card (candidates, name, proposed), so verify can check type and name against it.
          if (!nowCards.has(c.cardId) && !carried.has(c.cardId)) earlierCards.set(c.cardId, c);
        }
        // Updates extraction staged: earlier runs' while their change is still staged, merged with
        // this run's, one entry per element with the union of its fields and the value extraction
        // wrote for each (this run's wins), so verify can tell a later hand edit from it.
        const updatedFields = new Map<string, Map<string, unknown>>();
        for (const u of storedBefore?.updated ?? []) {
          const status = before.getElement(u.id)?.status;
          if (status !== "updated" && status !== "added") continue;
          updatedFields.set(u.id, new Map(u.fields.map((f) => [f, u.values && Object.prototype.hasOwnProperty.call(u.values, f) ? u.values[f] : undefined])));
        }
        for (const u of stagedUpdates) {
          const fields = updatedFields.get(u.id) ?? updatedFields.set(u.id, new Map()).get(u.id)!;
          for (const [f, value] of Object.entries(u.fields)) fields.set(f, structuredClone(value));
        }
        // Cross-model references staged on existing elements are extraction's updates too (no value:
        // verify compares the fields it reads, and references isn't one).
        for (const id of crossModel?.updated ?? []) {
          const fields = updatedFields.get(id) ?? updatedFields.set(id, new Map()).get(id)!;
          if (!fields.has("references")) fields.set("references", undefined);
        }
        const updatedRecord = [...updatedFields].map(([id, fields]) => {
          const names = [...fields.keys()].sort();
          const values = Object.fromEntries(names.filter((f) => fields.get(f) !== undefined).map((f) => [f, fields.get(f)]));
          return { id, fields: names, ...(Object.keys(values).length ? { values } : {}) };
        });
        const candidateDeleteIds = [...new Set([...(storedBefore?.candidateDeletes ?? []), ...plan.candidateDeletes.map((d) => d.id), ...stagedDeletes.map((d) => d.id)])];
        // The last run's suggestions only: changeset_verify lists a planned link among them for the agent to check.
        const suggestedLinkKeys = suggestedLinks.map((r) => ({ key: linkKey(r), ...(linkFiles(r).length ? { files: linkFiles(r) } : {}) }));
        // A narrower re-run keeps the run's suggestions it did not read again, less the links now staged or in the model.
        let suggestedElsewhere = 0;
        if (narrowedRun) {
          const gone = new Set([...acceptedKeys, ...(planned.present ?? []).map(linkKey), ...suggestedLinkKeys.map((l) => l.key), ...Object.keys(decisions.notRelationships)]);
          // A link whose code is in this pass's files was read again: it is not carried unless this pass suggested it.
          const rest = (carrySource?.suggestedLinks ?? []).filter((l) => !gone.has(l.key) && !(wantedFiles && l.files?.some((f) => fileMatches(f, wantedFiles))));
          suggestedElsewhere = rest.length;
          suggestedLinkKeys.push(...rest);
        }
        const accumulated = {
          ...(updatedRecord.length ? { updated: updatedRecord } : {}),
          ...(candidateDeleteIds.length ? { candidateDeletes: candidateDeleteIds } : {}),
          ...(suggestedLinkKeys.length ? { suggestedLinks: suggestedLinkKeys } : {}),
          ...(plan.candidateDeletes.length ? { suggestedDeletes: plan.candidateDeletes.map((d) => d.id) } : {}),
        };
        // Verify mode: which planned elements the as-built side has, and which cards could be the others.
        let coverage: PlanCoverageItem[] = [];
        // The list the run records: this pass's rows, and an earlier pass's for the planned elements outside its layers. Null when no plan was read.
        let listedCoverage: PlanCoverageItem[] | null = null;
        let rejectionsUnread: string[] = [];
        if (since && recordedPrevious) {
          const planChangeset = await manager.load(recordedPrevious.id);
          // The plan's adds that code can show, paired with the as-built side by the matcher
          // changeset_verify uses (#1323): id, name, then source file and symbol.
          const fullPlan = planChangeset ? await planFromModel(model, planChangeset) : null;
          const inScope = (e: { layer: string }) => !INTENT_LAYERS.has(e.layer) && !(layers && !layers.includes(e.layer));
          const plannedAdds = (fullPlan?.elements ?? []).filter((e) => e.op === "add" && inScope(e));
          // The plan's updates are covered too (#2177): an element the plan changes and the model has, named by what it names now and what the plan adds.
          // Only an element that names code: an update of a description or an attribute of one that has none is no code's to show.
          const plannedUpdates = (fullPlan?.elements ?? []).filter((e) => e.op === "update" && inScope(e) && (before.elements.get(e.id) ? elementLocations(before.elements.get(e.id)!).length > 0 : !!e.sourceReference?.locations?.length));
          const plannedRefs: PlannedElementRef[] = [...plannedAdds, ...plannedUpdates].map((e) => ({
            id: e.id,
            layer: e.layer,
            type: e.type,
            name: e.name,
            ...(e.description ? { description: e.description } : {}),
            ...(e.op === "update" ? { op: "update" as const } : {}),
            locations: [...(e.sourceReference?.locations ?? []), ...(e.op === "update" && before.elements.get(e.id) ? elementLocations(before.elements.get(e.id)!) : [])]
              .filter((l) => !!l.file)
              .map((l) => ({ file: normFile(l.file)!, ...(l.symbol ? { symbol: l.symbol } : {}) })),
          }));
          const built = builtFromGraph(before);
          const staging: BuiltElement[] = adds.map((a) => ({
            id: a.id,
            layer: a.layer,
            type: a.type,
            name: a.name,
            ...(a.description ? { description: a.description } : {}),
            attributes: a.attributes,
            ...(a.sourceReference ? { sourceReference: a.sourceReference } : {}),
            change: "added" as const,
          }));
          built.elements.push(...staging);
          built.changedElements = [...(built.changedElements ?? []), ...staging];
          const matchPlan: Plan = { label: recordedPrevious.name, elements: plannedAdds, relationships: fullPlan?.relationships ?? [], notes: [] };
          const baseIndex = planChangeset ? await tryReadBaseIndex(model.rootPath, planChangeset.id) : undefined;
          if (baseIndex?.index) matchPlan.baseElementIds = Object.keys(baseIndex.index.elements);
          // As changeset_verify asks it: a symbol still declared was not renamed, so another one is not its build (#2693).
          const { files: planFiles } = await readBuildFiles(model.codebaseRoot, undefined, plannedRefs.flatMap((p) => p.locations.map((l) => l.file)));
          const matching = matchPlannedElements(matchPlan, built, { stillDeclared: (p) => !!declaredSymbol(p, planFiles) });
          const rank = { candidates: 0, none: 1, staged: 2 } as const;
          // A planned symbol with no card may be one a recorded rejection stopped, which the answer says (#2684).
          const { rejectionOf, errors } = await recordedRejections(projectRoot, await manager.listMetadata(), decisions.notElements);
          rejectionsUnread = errors;
          // A narrower pass read part of the range: the cards it carries are candidates still.
          const changedOf =
            rangeChanges &&
            codeChangedIn(rangeChanges, extraction.symbols, {
              // The files this pass read: a limited run's, and of those the ones a narrower pass names.
              read: (f) => (!rangeLimit || rangeLimit.limitedTo.files.includes(f)) && (!narrowing?.files.size || fileMatches(f, [...narrowing.files])),
              inRange: (f) => !!changesRead?.changed.has(f) || !!changesRead?.deleted.has(f),
            });
          coverage = planCoverage(plannedRefs, matching.pairs, [...undecided, ...carriedCards], {
            // Updates this run stages, and ones an earlier call or model_update already staged (before holds them as updated).
            staged: new Set([...plan.updates.map((u) => u.id), ...plannedUpdates.filter((u) => before.elements.get(u.id)?.status === "updated").map((u) => u.id)]),
            suggested: new Set(plan.suggestedUpdates.map((u) => u.id)),
            changed: changedOf || undefined,
          }, rejectionOf);
          // Of an update a narrower pass didn't read, the candidates the run that did read it gave stand (#2720). Only those: what is
          // staged is counted afresh, and a "none" said then may not hold now.
          if (narrowing && changedOf) {
            const earlier = new Map(((carrySource?.lists?.planCoverage ?? []) as PlanCoverageItem[]).flatMap((c) => (c.status === "candidates" ? [[c.planned, c] as const] : [])));
            const unread = new Set(plannedRefs.filter((p) => p.op === "update" && changedOf(p) === "unread").map((p) => p.id));
            coverage = coverage.map((c) => (c.status === "none" && unread.has(c.planned) ? (earlier.get(c.planned) ?? c) : c));
          }
          const byStatus = (a: PlanCoverageItem, b: PlanCoverageItem) => rank[a.status] - rank[b.status] || a.planned.localeCompare(b.planned);
          coverage.sort(byStatus);
          if (fullPlan) {
            const outside = new Set(fullPlan.elements.filter((e) => layers && !layers.includes(e.layer)).map((e) => e.id));
            listedCoverage = [...coverage, ...((carrySource?.lists?.planCoverage ?? []) as PlanCoverageItem[]).filter((c) => outside.has(c.planned))].sort(byStatus);
          }
        }
        const coverageCounts = {
          total: coverage.length,
          staged: coverage.filter((c) => c.status === "staged").length,
          candidates: coverage.filter((c) => c.status === "candidates").length,
          none: coverage.filter((c) => c.status === "none").length,
          // Of the candidates, the planned updates with no card: their changed code is what to read.
          ...(coverage.some((c) => c.codeChanged) ? { codeChanged: coverage.filter((c) => c.codeChanged).length } : {}),
        };
        keepList("planCoverage", listedCoverage ?? coverage);
        const pendingPath = path.join(extractDir(projectRoot), PENDING_FILE);
        const lastRunPath = path.join(extractDir(projectRoot), LAST_RUN_FILE);
        const uncommittedHashes = saved ? saved.run.uncommitted : await uncommittedAsRead();
        const uncommittedRecord: Pick<StoredCards, "uncommitted"> = Object.keys(uncommittedHashes).length ? { uncommitted: uncommittedHashes } : {};
        // A symbol recorded as not an element and staged by this call is one now; and records compared for the first time keep their code's hash.
        const elementNow = adds.map((a) => decisionKey(a.symbol.card.file_path, sourceSymbolOf(a.symbol))).filter((key) => decisions.notElements[key]);
        for (const key of elementNow) delete decisions.notElements[key];
        if (elementNow.length || carriedDecisions.hashed) await writeDecisions(projectRoot, decisions);
        // The record of the last run is this run's: an earlier run's empty record goes.
        await rm(lastRunPath, { force: true });
        if (changeset) {
          const staged = [...stillStaged];
          for (const a of adds) {
            staged.push({
              id: a.id,
              file: a.symbol.card.file_path,
              symbol: sourceSymbolOf(a.symbol),
              label: a.symbol.card.label,
              ...(a.symbol.code ? { code: a.symbol.code } : {}),
              ...stagedAs(a.name, a.attributes),
              ...(a.defaulted?.length ? { defaulted: a.defaulted } : {}),
              origin: addOrigins.get(a.id)!,
            });
          }
          // The links the agent accepted from the suggestions stay recorded: one it unstages later is its decision that the link is wrong.
          const stagedRelationships = [...new Set([...carriedLinks(relationshipsBefore.still, carriedDone), ...relationships.map(relationshipKey)])];
          const formerNames = (await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!)))?.formerNames;
          const record: StoredCards = {
            changesetId: changeset.id!,
            changesetName: changeset.name,
            ...(formerNames ? { formerNames } : {}),
            gitHead: head,
            since: since ?? null,
            ...(since && changes?.base ? { base: changes.base } : {}),
            layers: recordLayers ?? null,
            ...(rangeLimit ? { limitedTo: rangeLimit.limitedTo } : {}),
            baseModified,
            ...(runName ? { run: runName } : {}),
            ...(runBasis ? { basis: runBasis } : {}),
            previousActive: recordedPrevious,
            ...recordedPurpose(purposeDecision),
            ...uncommittedRecord,
            createdAt: now,
            cards: narrowedRun ? [...undecided, ...carriedCards] : undecided,
            staged,
            ...(earlierCards.size ? { earlierCards: [...earlierCards.values()] } : {}),
            ...accumulated,
            ...(rangeOnly ? { rangeOnly: true } : {}),
            ...(Object.keys(runLists).length || narrowedRun ? { lists: narrowedRun ? carriedLists() : runLists } : {}),
            ...(stagedRelationships.length ? { stagedRelationships } : {}),
          };
          // A pass over fewer layers makes no card for the symbols of the others, and one from another base has files and lines
          // the run it carries from didn't read as changed: neither can say what is undecided (#2695).
          if (narrowedRun && (!sameLayers(recordLayers ?? null, layers ?? null) || (carrySource?.base ?? null) !== (changes?.base ?? null))) await forgetFiles(projectRoot, changeset.id!);
          // Symbols with no card (#2695): one an element made by hand names, and, outside the files a narrower pass read, one still open since such an element went.
          const fromRuns = new Set(staged.map((s) => decisionKey(s.file, s.symbol)));
          const byHand = [...addedSymbols].flatMap(([key, named]) => (fromRuns.has(key) ? [] : [named]));
          const openBefore = narrowedRun ? ((await readExtractionSummary(projectRoot, changeset.id!))?.files?.undecided ?? []).flatMap((u) => u.symbols.map((symbol) => ({ file: u.file, symbol }))) : [];
          const noCard = [
            ...byHand.filter((b) => rangeChanges?.changed.has(b.file)),
            ...openBefore.filter((o) => !decidedKeys.has(decisionKey(o.file, o.symbol)) && !(wantedFiles && fileMatches(o.file, wantedFiles))),
          ];
          await writeCardsRecord(projectRoot, changeset.id!, record, { ran: narrowedRun ? "part" : "whole", noCard });
          // The record makes a changeset this run didn't create extraction's: it declares so.
          await declareExtractionPurpose(projectRoot, manager, changeset, record);
          // Waiting cards this changeset now holds.
          if (pending?.changesetName === changeset.name) await rm(pendingPath, { force: true });
        } else if (undecided.length || plan.candidateDeletes.length || suggestedLinks.length || plan.suggestedUpdates.length || (since ? storeCandidates.some(touchedByRange) : storeCandidates.length) || contentChanges.length) {
          const record: StoredCards = {
            changesetId: "",
            changesetName: name,
            gitHead: head,
            since: since ?? null,
            ...(since && changes?.base ? { base: changes.base } : {}),
            layers: recordLayers ?? null,
            ...(rangeLimit ? { limitedTo: rangeLimit.limitedTo } : {}),
            baseModified,
            ...(runName ? { run: runName } : {}),
            ...(runBasis ? { basis: runBasis } : {}),
            previousActive: recordedPrevious,
            ...recordedPurpose(purposeDecision),
            ...uncommittedRecord,
            createdAt: now,
            cards: narrowedRun ? [...undecided, ...carriedCards] : undecided,
            staged: [],
            ...(earlierCards.size ? { earlierCards: [...earlierCards.values()] } : {}),
            ...accumulated,
            ...(rangeOnly ? { rangeOnly: true } : {}),
            ...(Object.keys(runLists).length ? { lists: runLists } : {}),
            pending: true,
          };
          // Another run's waiting cards, whose changeset the agent may have created: it stays extraction's.
          const replaced = await readJson<StoredCards>(pendingPath);
          if (replaced?.pending && replaced.changesetName !== name) await keepPendingAsRecord(projectRoot, manager, replaced);
          await writeFile(pendingPath, JSON.stringify(record), "utf-8");
        } else {
          if (pending?.changesetName === name) await rm(pendingPath, { force: true });
          // The run staged nothing and left nothing to wait for: its record says so, so view and list answer its empty lists instead of being refused (#2054).
          const empty: StoredCards = {
            changesetId: "",
            changesetName: name,
            gitHead: head,
            since: since ?? null,
            ...(since && changes?.base ? { base: changes.base } : {}),
            layers: recordLayers ?? null,
            ...(rangeLimit ? { limitedTo: rangeLimit.limitedTo } : {}),
            baseModified,
            ...(runName ? { run: runName } : {}),
            ...(runBasis ? { basis: runBasis } : {}),
            previousActive: recordedPrevious,
            ...recordedPurpose(purposeDecision),
            ...uncommittedRecord,
            createdAt: now,
            cards: [],
            staged: [],
            ...(rangeOnly ? { rangeOnly: true } : {}),
            // The lists the run held that are not suggestions to decide (impacted elements, plan coverage, calls): a list read answers them, not an empty total.
            ...(Object.keys(runLists).length ? { lists: runLists } : {}),
            pending: true,
          };
          await writeFile(lastRunPath, JSON.stringify(empty), "utf-8");
        }
        await pruneCardFiles(projectRoot, manager);
        await pruneRuns(projectRoot);
        setSpanAttribute(planSpan, "extract.staged", adds.length + plan.updates.length);
        setSpanAttribute(planSpan, "extract.waiting", waitingDecisions.length);
        setSpanAttribute(planSpan, "extract.cards", undecided.length);
        // A real run supersedes the last preview: its store (cards and lists, about 2 MB on a large codebase) goes.
        await rm(path.join(extractDir(projectRoot), PREVIEW_FILE), { force: true });

        // Relationships this extraction staged in an earlier run that a decide item of this call
        // rules out: unstaged now, so the decision holds in the changeset and not only in later runs.
        let ruledOutUnstaged = 0;
        if (ruledOutStaged.length && changeset) {
          releaseWriteLock?.();
          releaseWriteLock = undefined;
          const result = await changesetUnstageHandler({
            changes: ruledOutStaged.map(({ source, predicate, target }) => ({ source, predicate, target })),
            changeset: changeset.id!,
            rootPath: args.rootPath,
          });
          const body = JSON.parse((result.content[0] as { text: string }).text) as { results?: Array<{ status?: string }>; unstaged?: unknown[] };
          ruledOutUnstaged = result.isError ? 0 : (body.results?.filter((r) => r.status === "unstaged").length ?? body.unstaged?.length ?? 0);
          const gone = new Set(ruledOutStaged.map(relationshipKey));
          const record = await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!));
          if (record?.stagedRelationships) {
            record.stagedRelationships = record.stagedRelationships.filter((k) => !gone.has(k));
            await writeCardsRecord(projectRoot, changeset.id!, record);
          }
          await reloadModel(args.rootPath);
        }

        // decide with view: the answer is that view's page of the cards left (#1350); a later page is a read.
        const layout = pageLayout(args);
        const viewFilter: CardFilter = { ...(args.view ?? {}) };
        if (rangeOnly && viewFilter.changed === undefined) viewFilter.changed = true;
        const viewedAll = viewAfterRun ? inLayoutOrder(filterCards(undecided, viewFilter), layout) : shown;
        const runFolded = foldedForReading(viewedAll, since, before.elements.values());
        const viewed = runFolded.cards;
        const viewOffset = viewAfterRun ? args.offset : undefined;
        const cards = page(viewed, viewAfterRun ? (args.page ?? 1) : 1, effectivePageSize, viewOffset);
        const nextOffset = viewOffset === undefined ? undefined : viewOffset + cards.items.length;
        // More cards than a page: the answer is the groups, and the cards are read by view and page.
        const grouped = !viewAfterRun && shown.length > effectivePageSize;
        // Cards the plan's elements name (verify mode): stage them as the planned type, by card.
        const plannedCards = shown.filter((c) => c.planned).length;
        const changedCards = rangeOnly ? 0 : shown.filter((c) => c.changedInRange).length;
        // A since run that named no changeset and went on with no record says which earlier one it left as it was (#2914).
        const notUpdated =
          since && changes?.base && !namedChangeset && !chosen && !usedActive
            ? await earlierRecordNotUpdated({
                projectRoot,
                manager,
                head,
                base: changes.base,
                since,
                current: changeset?.id,
                named: rangeLimit ? wholeRecord : undefined,
                plan: planNow,
                layers: argLayers,
                purpose: args.purpose,
                limitedTo: asked,
                isAncestor: (a, b) => (deps.isAncestor ?? isAncestorCommit)(codebaseRoot, a, b),
                wasTip: (commit) => wasTipOfBranch(codebaseRoot, commit),
              })
            : null;
        const changesetRef = changeset ? { id: changeset.id!, name: changeset.name } : null;
        const viewArg = viewCallArgs(args, args.changeset ?? (active ? undefined : (changesetRef?.name ?? name)));
        // The impacted list in full once per extraction: a later run with the same list gives its count (#1350).
        const sameAsBefore = (list: "impacted" | "onChangedFiles" | "usedByChanged", items: unknown[]) =>
          items.length > 0 && !!storedBefore?.lists?.[list] && JSON.stringify(storedBefore.lists[list]) === JSON.stringify(items);
        const impactedRepeated = sameAsBefore("impacted", impactedList);
        const leadsRepeated = { onChangedFiles: sameAsBefore("onChangedFiles", changedLeads), usedByChanged: sameAsBefore("usedByChanged", changedUses) };
        const verifyMode = !!since && !!recordedPrevious;
        // Relationships held back because an accepted gap says they are absent: the model and the
        // code disagree, so a run that stages nothing else must not say they agree.
        const contradiction = contradictedGaps.length
          ? `${contradictedGaps.length} relationship(s) the code shows contradict an accepted gap and were not staged ` +
            "(acceptedGaps.contradicted): ask the user whether the decision is stale or the code drifted."
          : "";
        // A layers filter that left symbols out: "nothing to stage" is then about those layers only,
        // and must not read as "the model is complete".
        const outsideNote =
          layers && plan.outsideLayers
            ? ` This is for the layer(s) asked for (${layers.join(", ")}) only: ${plan.outsideLayers} symbol(s) belong to other layers and were left out ` +
              "(unchanged.outsideLayers, each with why in outsideLayers: none was kept or dropped on a guess, check them), so it says nothing about the rest of the model. A run without layers shows them (a changeset keeps its run's layers, so name another one if this run has one)."
            : "";
        // What this pass read, so its message claims nothing about code it did not (#2632): a run that read no symbol compared nothing.
        const filesCompared = rangeFiles?.filter((f) => (f.status === "carded" || f.status === "read") && changes!.changed.has(f.file)).length ?? 0;
        const nothingRead = !budgetSection.budget.symbols && !filesCompared;
        const filesNotRead = rangeReadCount?.notRead ?? 0;
        // An answer of no cards says how much of the range that covers, and which kinds of file it doesn't (#2808).
        const theRange = rangeLimit ? "run's" : "range's";
        const notReadNote = filesNotRead
          ? ` ${filesNotRead} of the ${theRange} ${rangeChanges!.changed.size} changed file(s) gave no symbol to compare` +
            `${kindsNotRead(rangeFiles!, rangeChanges!.changed)}, so "0 cards" does not cover them: scope.notRead names them by reason (${RANGE_FILES_CALL}). ` +
            "Check them by reading their diffs: nothing here says the model matches them."
          : "";
        // A range that only deleted files has no changed file to read.
        const onlyDeleted = !!rangeChanges && !rangeChanges.changed.size && rangeChanges.deleted.size > 0;
        const thisCode = filesNotRead || unseenStep ? "the code this run read" : "this code";
        const noneRead = onlyDeleted
          ? `the ${theRange} changes are ${rangeChanges!.deleted.size} deleted file(s) and no changed one (${RANGE_FILES_CALL}), so no symbol was read`
          : `no symbol was read from ${rangeChanges ? `the ${theRange} ${rangeChanges.changed.size} changed file(s)` : "the code"}, so nothing was compared with the model`;
        const baseMessage = !hasWork
          ? verifyMode && !changeset
            ? contradiction
              ? `Nothing staged, but the code disagrees with the model: ${contradiction} No as-built changeset was created; ${activeNow ? `'${activeNow.name}' is still active.` : `the plan is '${recordedPrevious!.name}'.`}`
              : `Nothing to stage: ${nothingRead ? noneRead : filesNotRead ? "nothing this run read differs from the model" : "nothing in the range is observable to extraction or differs from the model"}. No as-built changeset was created; ${activeNow ? `'${activeNow.name}' is still active.` : `the plan is '${recordedPrevious!.name}'.`}`
            : changeset && created
              ? nothingRead
                ? `Nothing to stage: ${noneRead}. '${changeset.name}' was created${active ? " and made active" : ""}, empty, as asked. Landing it moves the drift baseline to ${head.slice(0, 7)}: read the changed files first, and stage what the model should say of them.`
                : `Nothing to stage: the model already says what ${thisCode} says${contradiction ? `, except that ${contradiction}` : ""}. '${changeset.name}' was created${active ? " and made active" : ""}, empty, as asked: ` +
                  (filesNotRead
                    ? `landing it as it is moves the drift baseline to ${head.slice(0, 7)}, the files not read included, so read their diffs first.`
                    : `landing it as it is records that the model matches the code at ${head.slice(0, 7)} (changeset_commit_preview says so) and moves the drift baseline there.`)
              : changeset
              ? contradiction
                ? `Nothing more staged in '${changeset.name}', but the code disagrees with it: ${contradiction}`
                : nothingRead
                  ? `Nothing more to stage in '${changeset.name}': ${noneRead}.`
                  : `Nothing more to stage: '${changeset.name}' already says what ${thisCode} says.`
              : contradiction
                ? `Nothing staged, but the code disagrees with the model: ${contradiction} No changeset was created or activated.`
                : `Nothing to stage: ${nothingRead ? noneRead : `the model already says what ${thisCode} says`}. No changeset was created or activated.`
          : !changeset
            ? `Nothing was staged, so no changeset was made. ${shown.length} card(s)` +
              `${changedCards ? ` (${changedCards} changed in the range)` : ""} and ${plan.candidateDeletes.length} candidate delete(s) are left to decide: ` +
              `call codebase_extract with ${runCallArgs({ changeset: name, since })} and your decisions. A plan you already have goes in plan, with since, never in changeset.`
            : undefined;
        const contentFiles = contentChangeFiles(contentChanges);
        // The message counts what contentChanges.total counts, folders, and says so; the files in them are the second number (#2618).
        const contentNote = contentChanges.length
          ? ` The range also changed files extraction reads no card from, in ${contentChanges.length} folder(s) (${contentFiles} file(s) in all): contentChanges.total counts the folders (unit: "folders"), its files the files, ` +
            "not drift, listed for you to check (list: \"contentChanges\" lists them); a plan for them starts from storeCandidates or the model's elements for those folders."
          : "";
        const sketchesNote = plan.sketchesToCheck.length
          ? ` ${plan.sketchesToCheck.length} test case sketch(es) were not judged because their file still quotes the title though no test the reader found has it: sketchesToCheck lists them for you to check (not deletes, not drift).`
          : "";
        const linksNote = linksWithout.length ? ` ${linksWithout.length} link(s) of the model had a call at the start of the range and have none now: linksToCheck lists them for you to check (nothing staged, not drift).` : "";
        const runMessage = baseMessage ? `${baseMessage}${unseenStep ? ` ${unseenStep}` : ""}${!hasWork ? outsideNote : ""}${shown.length ? "" : `${notReadNote}${leftOutNote(leftOut)}`}${sketchesNote}${linksNote}${contentNote}` : !shown.length && notReadNote ? notReadNote.trim() : baseMessage;
        // A limited run says so first (#2444), and that the range's whole-range record, if any, is as it was.
        const message = rangeLimit
          ? `${limitSentence(rangeLimit.limitedTo)}${wholeRecord ? `'${wholeRecord}', the record of the whole range, is unchanged: pass changeset with that name and files to narrow a pass inside it instead. ` : ""}${runMessage ?? ""}`.trim()
          : runMessage;
        // The cards left to decide: a since run's untouched symbols are not cards of this run (budget.untouched counts them), so every count of the open cards is this one (#2160, #2226).
        const interpret = interpretBlock(
          shown,
          // Every rule the agent kept, including one that decided nothing this run: it may no longer match the code.
          ruleReports.filter((r) => fileRules.some((f) => f.rule.name === r.rule)),
          shown.length,
          plan.suggestedUpdates.length,
          !!rangeReadCount?.notRead
        );
        const suggestedElements = interpret.suggestions as { elements: number; notElements: number; narrowed: number; updates?: number };
        // A call that decides or accepts answers with counts and what needs attention (#1650): the agent asked for no cards.
        const actingCall = decideItems.length > 0 || acceptsInRun || acceptTier1;
        const compactAnswer = args.detail === "compact" || (args.detail === undefined && actingCall && !viewAfterRun);
        const stepsPlan = rangeLimit ? { ...plan, limited: true } : plan;
        // A since run lists the store candidates and unplaced writes the range touched, and counts the rest (#2726).
        const rangeStores = since ? storeCandidates.filter(touchedByRange) : storeCandidates;
        const rangeWrites = since ? unplacedWrites.filter((w) => w.changedInRange) : unplacedWrites;
        const rangeUnmodelled = planned.unmodelledCalls.filter((u) => !planned.unmodelledUntouched.has(u.callee));
        // A run of some files says so of what it counts apart; a narrowed pass's lists are merged, so no offset is sure.
        const apart = { limited: !!rangeLimit, merged: !!narrowing };
        const renderAnswer = (items: Array<Partial<UndecidedCard>>, fit: PageFit) => {
        // A compact answer shows the totals of the lists that are suggestions and bulk, and keeps the ones that need attention.
        const bulk = fit.compact ? 0 : fit.listLimit;
        // The range's other files and the plan's elements, each a `list` call away: a compact answer to a call that decides or accepts counts them (#2720).
        const counted = fit.compact && actingCall;
        return {
            ...(fallbackNotice ? { detectChangesFallback: fallbackNotice } : {}),
            // The one number of cards left to decide, first after a warning, with the call that lists them (#2160).
            open: { cards: shown.length, ...(shown.length ? { list: "view: {}" } : {}), ...(untouchedCards ? { untouched: untouchedCards } : {}) },
            changeset: changesetRef ? { ...changesetRef, created, active, ...(changeset?.purpose ? { purpose: changeset.purpose } : {}) } : null,
            ...(usedActive
              ? {
                  changesetChosen:
                    `No changeset was named, so decide staged into the active changeset '${usedActive}', an as-built record. Pass changeset with another name to stage elsewhere.`,
                }
              : (chosen as AsBuiltRun | null)
                ? { changesetChosen: `No changeset was named, so this run went on with '${name}', the as-built record of the same range and plan. Pass changeset with another name for a separate one.` }
                : notUpdated
                  ? {
                      changesetChosen:
                        `'${notUpdated.name}' holds an earlier record of this range, read at ${notUpdated.gitHead.slice(0, 7)}, and this run did not update it: ${notUpdated.why}. ` +
                        `To go on with it, call codebase_extract with ${runCallArgs({ changeset: notUpdated.name, since })}.`,
                    }
                  : {}),
            ...(recordedPrevious ? { plan: recordedPrevious } : {}),
            ...(active ? {} : { stillActive: activeNow }),
            ...(extension ? { extended: extendedAnswer(extension) } : {}),
            ...carriedAnswer(carriedDecisions, carriedDone, shown, { preview: false, listed: `list: "carried" lists every one`, limit: fit.listLimit }),
            ...(message ? { message } : {}),
            ...heldAnswer,
            ...waitingSection(),
            ...(runNotSaved ? { runNotSaved } : {}),
            // No changeset yet (nothing staged): say how the purpose gets onto one, since changeset_create takes no purpose argument (#1731).
            ...(purposeDecision
              ? {
                  purposeNote: changesetRef
                    ? purposeDecision.note
                    : `${purposeDecision.note} No changeset has it yet: the first decision that stages makes one, or changeset_create with name: "${name}" (it takes no purpose argument).`,
                }
              : {}),
            ...(warnings.length ? { ruleWarnings: fit.compact ? firstLines(warnings, "rule warning(s)") : warnings } : {}),
            interpret,
            ...fitNotes(fit),
            ...(edited.length
              ? {
                  warning:
                    `${edited.length} source file(s) have uncommitted edits made after the index was taken, which this run may not have seen ` +
                    `(${edited.slice(0, 5).join(", ")}${edited.length > 5 ? ", ..." : ""}). Re-index with codebase_index, then call codebase_extract again.`,
                }
              : {}),
            ...(changes?.behindUpstream ? { sinceWarning: sinceWarning(changes, NEW_RUN_NOTE) } : {}),
            ...(changes?.hunksError
              ? {
                  hunksWarning: changes.seeds
                    ? `The range's changed lines couldn't be read (${changes.hunksError}), so no module, route or test card of a file the range didn't add ` +
                      "says changedInRange; detect_changes marked the others, a file it seeded whole (whole_file) included."
                    : `The range's changed lines couldn't be read (${changes.hunksError}), so no card of a file the range didn't add says changedInRange; ` +
                      "the cards are those of every changed file.",
                }
              : {}),
            analyzer,
            // The shared judgement: `fresh-with-uncommitted-edits` when the warning above is given.
            index: describeIndex(freshness, indexJudgement),
            ...staleIndexBlock(),
            scope: {
              since: since ?? null,
              // A call that decides or accepts keeps the counts: the run it follows listed the files.
              ...(rangeRead ? rangeScope(!compactAnswer ? "full" : actingCall ? "counts" : "compact") : { files: "all" }),
              ...(detection ? { changedSymbols: describeDetection(detection) } : {}),
              layers: layers ?? "all",
              ...(rangeLimit ? { limitedTo: limitBlock(rangeLimit) } : {}),
              ...savedRunScope(),
              ...(incrementalPlan
                ? { incremental: incrementalBlock(incrementalPlan, searched?.size ?? 0, carriedForward, compactAnswer) }
                : wholeRead
                  ? { incremental: { wholeRead: wholeRead.reason, earlierRun: { commit: wholeRead.prior.gitHead.slice(0, 7), changeset: wholeRead.prior.changesetName } } }
                  : {}),
              ...(narrowedRun
                ? {
                    narrowed: {
                      ...(narrowing ? { by: narrowing.by, files: narrowing.files.size, filesRead: changes ? changes.changed.size : (exactFiles?.size ?? 0), note: "files is what was asked for; filesRead is what was read (a file outside the run's range is not read)." } : {}),
                      runLayers: recordLayers ?? "all",
                      note:
                        "A narrower pass inside the run's range: it read only this scope. The run's other cards, candidate deletes and suggestions are kept as they were " +
                        `(${suggestedElsewhere} suggested link(s) outside this scope are still listed in the record; suggested.links here counts this scope only).`,
                      suggestedLinksElsewhere: suggestedElsewhere,
                    },
                  }
                : {}),
            },
            ...(contentChanges.length
              ? {
                  contentChanges: {
                    // Listed for the agent to check, not a bulk suggestion: a compact answer keeps them (#2433), except one to a call that decides or accepts (#2720), and one held to the budget says the call that lists them.
                    ...capped(contentChanges, counted ? 0 : fit.compact ? COMPACT_CONTENT_CHANGES : fit.listLimit, "contentChanges"),
                    // total counts the folders the list holds (unit says so); files counts what changed in them (#2226, #2618).
                    ...contentChangesUnit(contentFiles),
                    note: CONTENT_CHANGES_NOTE,
                  },
                }
              : {}),
            ...(routeCandidates.length || routesOutsideChangedLines || extraction.handRoutesPartial?.length || extraction.handRoutesError
              ? {
                  routeCandidates: {
                    ...capped(routeCandidates, bulk, "routeCandidates"),
                    // Registrations in a changed file on lines the range did not change: counted, not listed (#2521).
                    ...(routesOutsideChangedLines ? { outsideChangedLines: routesOutsideChangedLines } : {}),
                    ...(routesChangedLinesUnread && routeCandidates.length
                      ? { changedLinesUnread: "The range's changed lines could not be read, so each changed file's registrations are listed whole, changed or not." }
                      : {}),
                    // Every file, one short line each: the candidates themselves are the paged list (no silent limits).
                    ...(routeCandidatesByFile.length ? { byFile: routeCandidatesByFile } : {}),
                    ...(routesNotRead ? { sourceFilesNotRead: routesNotRead } : {}),
                    ...(extraction.handRoutesPartial?.length
                      ? { handRoutedPartly: { files: extraction.handRoutesPartial, note: HAND_ROUTED_PARTLY_NOTE } }
                      : {}),
                    ...(extraction.handRoutesError ? { handRoutesError: `The project's files could not be listed (${extraction.handRoutesError}), so no hand-written routes were read.` } : {}),
                    note: ROUTE_CANDIDATES_NOTE,
                  },
                }
              : {}),
            ...(apiClientCandidates.length
              ? {
                  apiClientCandidates: {
                    ...capped(apiClientCandidates, bulk, "apiClientCandidates"),
                    ...(apiClientsNotRead ? { sourceFilesNotRead: apiClientsNotRead } : {}),
                    note: API_CLIENT_CANDIDATES_NOTE,
                  },
                }
              : {}),
            ...(storeCandidates.length || storeReadError
              ? {
                  storeCandidates: {
                    ...rangeSection(rangeStores, storeCandidates.length, bulk, "storeCandidates", apart),
                    // Shortened with the other lists (bulk): 10 at most, none in a compact answer or a shortened one (#2589).
                    ...(unplacedWrites.length
                      ? {
                          unplacedWrites: {
                            ...rangeSection(rangeWrites, unplacedWrites.length, Math.min(bulk ?? 10, 10), "unplacedWrites", apart),
                            note: "Write calls whose directory the reader could not place (a bare file name, an argument): listed to check, not candidates.",
                          },
                        }
                      : {}),
                    ...(storeUnreadable ? { sourceFilesNotRead: storeUnreadable } : {}),
                    ...(storeNotReached ? { sourceFilesNotReached: `${storeNotReached} source file(s) were not read: the run's time budget ran out first, so this list may be missing folders. Call codebase_extract again.` } : {}),
                    ...(storeReadError ? { error: `The codebase's files could not be listed (${storeReadError}), so no store candidates were looked for.` } : {}),
                    note: STORE_CANDIDATES_NOTE,
                  },
                }
              : {}),
            ...(detection?.method === "detect_changes"
              ? {
                  impacted: impactedRepeated
                    ? {
                        total: impactedList.length,
                        unchanged: `The same ${impactedList.length} element(s) as the last run of '${changesetRef?.name ?? name}': list: "impacted" lists them.`,
                      }
                    : { ...capped(impactedList, bulk, "impacted"), note: IMPACT_NOTE },
                }
              : {}),
            ...changedSections(changedLeads, changedUses, { unplacedWhy: leadsUnplacedWhy, notComputed: usesNotComputed }, fit.noLeads ? 0 : Math.min(bulk ?? LEAD_ITEMS, LEAD_ITEMS), {
              ...leadsRepeated,
              changeset: changesetRef?.name ?? name,
            }, args.detail === "full" && !fit.noLeads ? Math.min(bulk ?? LEAD_ITEMS, LEAD_ITEMS) : 0),
            cards: {
              // The cards left for you to decide: undecided.total, budget.open and interpret.cards say the same number (#2160, #2226).
              open: shown.length,
              needsAttributes: invalid.length,
              tier0: extraction.summary,
              note: "open: what is left for you to decide (undecided.total, budget.open, interpret.cards). tier0: the analyzer's tally before rules and decisions, its decided and rejected only suggestions. budget says where every symbol went.",
            },
            staged: {
              adds: adds.length,
              updates: stagedUpdates.length,
              relationships: relationships.length,
              byLayer: byLayer(adds, stagedUpdates, relationships),
              ...(stagedUpdates.length ? { updated: capped(updatedList, bulk, "updated") } : {}),
              ...(resolvedConflicts.length ? { resolvedConflicts } : {}),
              ...(stagedDeletes.length
                ? {
                    deleted: capped(stagedDeletes, bulk, "deleted"),
                    deletedNote:
                      "Suggested deletes you accepted (acceptDeletes), staged as deletes with origin agent, suggestedBy candidate-delete:<evidence>, " +
                      "together with the relationships that name them. changeset_unstage takes one back if the code is not really gone.",
                  }
                : {}),
            },
            ...(crossModel || crossWarnings.length
              ? {
                  crossModel: {
                    ...(crossModel
                      ? {
                          staged: crossModel.staged.length,
                          unverified: crossModel.staged.filter((r) => !r.verified).length,
                          alreadyPresent: crossModel.alreadyPresent,
                          references: capped(
                            crossModel.staged.map((r) => ({ source: r.source, type: r.type, target: r.target, verified: r.verified })),
                            fit.listLimit
                          ),
                          ...(crossModel.plan.unresolved.length ? { unresolved: capped(crossModel.plan.unresolved, fit.listLimit) } : {}),
                          ...(Object.keys(crossModel.plan.skipped).length ? { skipped: crossModel.plan.skipped } : {}),
                          ...(crossModel.plan.unknownProjects.length ? { unknownProjects: crossModel.plan.unknownProjects } : {}),
                          ...(crossModel.unreadable.length ? { unreadableModelFiles: capped(crossModel.unreadable, fit.listLimit) } : {}),
                        }
                      : { staged: 0 }),
                    ...(crossDeclared?.undeclared.length ? { undeclared: crossDeclared.undeclared } : {}),
                    ...(crossLastRun.stale.length ? { stale: crossLastRun.stale.map(({ message: _m, ...s }) => s) } : {}),
                    ...(crossWarnings.length ? { warnings: crossWarnings } : {}),
                    note:
                      "References to other models (@model/...) from codebase-memory-mcp's cross-repository edges, staged on the calling element " +
                      "(its references field, not a relationship). verified: false means that model was not on disk to check, so the target is " +
                      "the id extraction gives that route there. A caller that is not an element yet gets its reference on a later run.",
                  },
                }
              : {}),
            // Always there, so no suggested updates (total 0) and a list never computed don't look the same (#1992).
            suggested: {
                    // Elements: the cards' suggestions, by what they suggest (the cards themselves carry each one's rule, confidence and source).
                    ...(suggestedElements.elements + suggestedElements.notElements + suggestedElements.narrowed > 0
                      ? { elements: { elements: suggestedElements.elements, notElements: suggestedElements.notElements, narrowed: suggestedElements.narrowed } }
                      : {}),
                    updates: suggestedUpdatesList.length
                      ? {
                          ...capped(suggestedUpdatesList, bulk, "suggestedUpdates"),
                          note:
                            "Not staged: the code says these elements the model already has differ (source references, facts, description). Read the code and the evidence, then accept them as your decision " +
                            'with decide: [{where: {files, symbol or label...}, as: "suggestion", reason}] (a where item covers the symbols the element names too; suggestedBy needs a type suggestion, which these may not have), or leave them.',
                        }
                      : { total: 0, items: [], note: 'No updates to elements the model already has are suggested: the code says nothing the elements lack. list: "suggestedUpdates" answers with this empty list.' },
                    ...(linksOutsideRange > 0 ? { linksOutsideRange: { count: linksOutsideRange, note: "Links whose calls, usages and imports the range did not touch (both ends untouched symbols that share a changed file), and calls from a file's top level, where the analyzer has no symbol to say what changed: left out of a since run, not rejected. A run without since lists them." } } : {}),
                    ...(suggestedLinks.length
                      ? {
                          links: {
                            byEdge: tally(suggestedLinks, linkEdge),
                            byPredicate: tally(suggestedLinks, (r) => r.predicate),
                            ...capped(suggestedLinks.map((r) => suggestedLinkItem(r, extraction.project, linkConflicts)), bulk, "suggestedLinks"),
                            note:
                              "Relationships the edge mapping suggests from CBM edges (a call, a usage, a test file's name): none is staged, because a call is not a rule for how the code is modelled. " +
                              "Each carries its evidence (the edge, up to three call sites, the best resolution confidence and how it was resolved, and rolledUpEnds when a symbol with no element counts as its class's or module's element, its enclosing function's, or the element sourced at its whole file; a site's writtenIn names the function its line is in, when from is the file, a variable or another closure of that name; CALL_VIA_HELPER is a call the source makes through a private helper with no element, which via names). You decide: read a sample against the code, " +
                              "then acceptLinks in bulk (edge, predicate, files, source, target, minConfidence, keys, all) as your own decision, and reject the wrong ones. " +
                              "A link with a conflict would be a second parent (or a second link out of its source) the catalog allows no second of: acceptLinks does not stage it, and the conflict names the link that holds the slot, for you to decide. " +
                              "weakCalls (unchanged) are lower-confidence links the index matched by name: listed to check, not acceptable here; wire a real one with relationship_add.",
                          },
                        }
                      : {}),
                    ...(args.acceptLinks?.length || args.acceptDeletes?.length
                      ? {
                          accepted: {
                            ...(args.acceptLinks?.length
                              ? {
                                  links: {
                                    staged: relationships.length,
                                    items: args.acceptLinks.map((_, i) => ({ index: i, matched: acceptance.matched[i] ?? 0 })),
                                    ...(acceptConflicts.length
                                      ? {
                                          notStaged: {
                                            count: acceptConflicts.length,
                                            message:
                                              "Accepted by an item but not staged: it would be a second parent, or a second link out of its source, where the catalog allows one (a one-to-many link takes one parent, a many-to-one gives one). Each stays in suggested.links with the parent it has on its card " +
                                              "(conflict). You decide: move it (relationship_delete the parent, accept again), keep the parent and reject this suggestion, or say the second placement in the element's description. Nothing was rejected.",
                                            links: acceptConflicts.slice(0, fit.compact ? COMPACT_ATTENTION : 20).map((r) => ({ key: linkKey(r), ...linkConflicts.get(linkKey(r))! })),
                                          },
                                        }
                                      : {}),
                                    ...(acceptance.empty.length ? { problems: acceptance.empty.map((i) => ({ index: i, message: "names no condition: give edge, predicate, files, source, target, minConfidence or keys, or all: true to accept every suggestion" })) } : {}),
                                    ...(acceptance.unmatched.length ? { matchedNothing: acceptance.unmatched, hint: "These items matched no suggested link (suggested.links lists what is left; a link already staged or in the model is not suggested again)." } : {}),
                                    ...(acceptance.noConfidence.length
                                      ? {
                                          noRecordedConfidence: acceptance.noConfidence.map((n) => ({
                                            index: n.index,
                                            links: n.links,
                                            message: `${n.links} suggested link(s) meet this item's other conditions but have no recorded resolution confidence (a tests link inferred from a test file's name has none), so minConfidence matched none of them. Leave minConfidence out and name them by predicate, edge or files, as your own decision once you have read their evidence.`,
                                          })),
                                        }
                                      : {}),
                                  },
                                }
                              : {}),
                            ...(args.acceptDeletes?.length
                              ? {
                                  deletes: acceptDeletesReport(args.acceptDeletes, deleteAcceptance, {
                                    staged: stagedDeletes.length,
                                    listed: candidateDeletesListed,
                                    rerun: `${runCallArgs({ changeset: changesetRef?.name ?? name, since, layers })}${args.plan ? `, plan: "${args.plan}"` : ""}`,
                                    shown: fit.compact ? COMPACT_ATTENTION : 20,
                                    staleHeld: heldStale.candidateDeletes,
                                    suggested: suggestedDeletes,
                                    whyNot: (id) => whyNotSuggested(id, notSuggestedIn),
                                  }),
                                }
                              : {}),
                          },
                        }
                      : {}),
            },
            unchanged: {
              elements: plan.unchanged,
              modelled: plan.modelled,
              relationships: alreadyPresent,
              // Links the index matched by name only, with nothing to corroborate them: not staged,
              // listed for the agent to check against the code.
              ...(weakCalls
                ? {
                    weakCalls,
                    weakCallPairs: capped(planned.weakCallPairs, fit.compact ? 0 : Math.min(fit.listLimit ?? 20, 20), "weakCalls"),
                    weakCallsNote:
                      "Call-graph links left out because the index matched them by name: reason name-matched is a low-confidence call nothing corroborates, or an assignment to a local variable of that name; " +
                      "member-of-unreferenced-class is a read, write or call of a class member (Xform.pts) from a file that never imports, calls or names the class. " +
                      "They are hints, not drift: read the code, and wire a real one with relationship_add.",
                  }
                : {}),
              // Calls to code no element names: no link is suggested for them, the agent decides what to model.
              ...(planned.unmodelledCalls.length || planned.unmodelledNameMatches || planned.helperCallsLeftOut.length
                ? {
                    unmodelledCalls: {
                      ...(planned.unmodelledNameMatches ? { nameMatchesLeftOut: planned.unmodelledNameMatches } : {}),
                      ...(planned.helperCallsLeftOut.length ? { helperCallsLeftOut: helperCallsSection(planned.helperCallsLeftOut, fit.compact ? 3 : Math.min(fit.listLimit ?? 10, 10)) } : {}),
                      ...rangeSection(rangeUnmodelled, planned.unmodelledCalls.length, fit.compact ? 0 : Math.min(fit.listLimit ?? 20, 20), "unmodelledCalls", apart),
                      note:
                        "Calls from an element's code to code no element names and no element contains (its class or module, or an element sourced at its whole file), so no link is suggested: " +
                        "a function or class that only shares the callee's file is not what the call reaches. With since, items and total are the callees a changed symbol calls or is; outsideRange counts the rest. nameOnlyCalls counts the calls the index matched by the name alone, with no import of the callee's file that it resolved: read the caller before you believe those (callees with only such calls sort last). nameMatchesLeftOut counts the uses not listed because only a variable's name, or a name of one or two letters, matched them. helperCallsLeftOut names private helpers with no element whose calls to elements (reaches) or to callees no element names (unmodelled) are not suggested for the callers listed, because more than three elements call the helper (shared) or these do only through more than three helpers (deep): read them, and relationship_add a link that is real. Read the callee: model it (model_add), or leave it out when it is a detail of its callers.",
                    },
                  }
                : {}),
              rejected: plan.rejected,
              ...(plan.outsideLayers ? { outsideLayers: plan.outsideLayers } : {}),
            },
            ...(notInDeclaredSpec.length || assumedSpecWarnings.length
              ? {
                  declaredSpec: {
                    ...(notInDeclaredSpec.length
                      ? {
                          modelVersion: model.manifest.specVersion,
                          notStaged: capped(notInDeclaredSpec, fit.listLimit, "declaredSpecNotStaged"),
                          note:
                            `Not staged: the code shows these elements and relationships, but spec ` +
                            `${model.manifest.specVersion}, the model's version, has no such type or relationship ` +
                            "type (each exists from the spec version given as since), so a landing would refuse " +
                            `them. project_upgrade moves the model to spec ${getCliBundledSpecVersion()}; extract ` +
                            "again after it.",
                        }
                      : {}),
                    ...(assumedSpecWarnings.length ? { warnings: [...new Set(assumedSpecWarnings)] } : {}),
                  },
                }
              : {}),
            ...(contradictedGaps.length
              ? {
                  acceptedGaps: {
                    contradicted: capped(contradictedGaps, fit.listLimit, "contradictedGaps"),
                    note:
                      "Not staged: the code shows a connection the element accepted as a gap. Either the decision is stale " +
                      "(gap_reopen in a changeset, then extract again) or the code drifted; ask the user which.",
                  },
                }
              : {}),
            candidateDeletes: {
              ...capped(plan.candidateDeletes, bulk, "candidateDeletes"),
              note:
                "Suggested deletions, none staged on their own: code the element names is gone (file-deleted, symbol-missing) or its reference never matched (reference-never-matched), " +
                "or the file was renamed (file-renamed; replacedBy names the element at the new path). A route the code no longer has may name replacedByRoute (a route that is it with segments added: a suggestion from the path, never a rule) or replacementCandidates (several equally close); move the element's relationships onto its replacement before deleting it. A candidate with movedTo names where its symbol probably went (the files of the range that declare it now, with cardId the card for it): update the element (model_update), or decide that card with element, rather than delete it and add a second one. One with otherLocations has a location that is gone beside others not found gone: remove or replace the gone ones (alsoGone lists more than one) rather than delete the element. acceptDeletes with all leaves both out. Each has its evidence. Read the code, then acceptDeletes (by evidence, files or ids) for the ones that are really gone, " +
                "or model_delete one. An element that stays and still references a suggested delete blocks it (detail says so). staged.deleted lists the ones you accepted.",
            },
            ...(plan.sketchesToCheck.length
              ? { sketchesToCheck: { ...capped(plan.sketchesToCheck, bulk, "sketchesToCheck"), note: SKETCHES_TO_CHECK_NOTE } }
              : {}),
            ...(linksWithout.length || callersNotRead.length
              ? { linksToCheck: { ...capped(linksWithout, bulk, "linksToCheck"), note: linksToCheckNote(callersNotRead) } }
              : {}),
            ...(plannedNotListed.length
              ? { plannedDeletesNotSuggested: { ...capped(plannedNotListed, bulk, "plannedDeletesNotSuggested"), note: PLANNED_DELETES_NOTE } }
              : {}),
            ...unjudgedSection(plan, bulk),
            ...(plan.leftOutByLayers.length
              ? {
                  outsideLayers: {
                    ...capped(plan.leftOutByLayers, bulk, "outsideLayers"),
                    note:
                      "What the layers asked for left out, each with the layer(s) it belongs to by what says so and why it was left out. " +
                      "None was decided, kept or dropped for you: a card a rule or its label's default (label-default, low confidence) puts in another layer, a symbol nothing places in a layer, an element another layer's rule types. " +
                      "Check them (run without layers, or name their layer) before reading this run as the whole picture.",
                  },
                }
              : {}),
            ...notElementsResult(decisions, plan.skipped, recordedNow, cleared, bulk, args.verbose, leftOut),
            ...notRelationshipsResult(decisions, relationshipsSkipped, recordedRelationshipsNow, 0, bulk, args.verbose),
            ...(range?.long ? { range } : {}),
            ...(ignore ? { ignoreCandidates: ignore } : {}),
            undecided: grouped
              ? {
                  total: shown.length,
                  pageSize: cards.pageSize,
                  pages: cards.pages,
                  ...(changes && !rangeOnly ? { changedInRange: changedCards } : {}),
                  ...untouchedSection,
                  ...groupsSection(fit.listLimit),
                  cards:
                    `${shown.length} cards are more than a page (${cards.pageSize}), so they are grouped here and not listed. ` +
                    'Call codebase_extract with view: {} for the cards a page at a time, or view: {files: "<a group\'s path>"} (with label, visibility or kind) for some of them.',
                }
              : undecidedSection(
                  cards,
                  items,
                  fit,
                  {
                    ...runFolded.extra,
                    // total counts cards, not the groups some of them fold into: the one number of the cards left (#2160).
                    ...(viewed.length !== viewedAll.length ? { total: viewedAll.length } : {}),
                    ...(changes && !rangeOnly ? { changedInRange: changedCards } : {}),
                    ...untouchedSection,
                    ...(plannedCards ? { planned: plannedCards } : {}),
                    ...(viewAfterRun
                      ? {
                          view: args.view,
                          ofAll: shown.length,
                          ...((nextOffset === undefined ? cards.page < cards.pages : nextOffset < cards.total && cards.items.length) && !fit.readOn
                            ? { more: `Call codebase_extract with ${viewArg}${nextOffset === undefined ? `page: ${cards.page + 1}${args.pageSize ? `, pageSize: ${cards.pageSize}` : ""}` : `offset: ${nextOffset} and pageSize: ${cards.pageSize}`} for the next cards (a read: nothing is extracted).` }
                            : {}),
                        }
                      : {}),
                  },
                  layout
                ),
            ...notFollowedSection(),
            ...testFilesNotRead(extraction),
            ...(planned.unwiredTests.length || inferredTests || planned.sharedTestHelpers.length
              ? {
                  testLinks: {
                    ...(inferredTests ? { inferredFromFileName: inferredTests } : {}),
                    ...(planned.sharedTestHelpers.length
                      ? (() => {
                          // Shortened with the other lists (bulk): 20 at most, none in a compact answer or a shortened one (#2612); what is not listed says the call that lists it.
                          const listed = fit.compact ? 0 : Math.min(bulk ?? 20, 20);
                          return {
                            sharedHelpers: {
                              total: planned.sharedTestHelpers.length,
                              listed: planned.sharedTestHelpers.slice(0, listed),
                              ...(listed < planned.sharedTestHelpers.length
                                ? { more: listed ? listCall("sharedTestHelpers", listed) : listAllCall("sharedTestHelpers", planned.sharedTestHelpers.length) }
                                : {}),
                            },
                          };
                        })()
                      : {}),
                    unwired: {
                      cases: planned.unwiredTests.reduce((n, f) => n + f.cases, 0),
                      files: capped(planned.unwiredTests, Math.min(bulk ?? 20, 20), "unwiredTests"),
                    },
                    note:
                      "Test cases with an element that test nothing: no call from the test reaches an element, and no source file is named as the test file is. " +
                      "inferredFromFileName counts links made from the name alone (foo.spec.ts tests the element that owns foo.ts; origin rule edge:TEST_FILE_NAME); a link made by following a test's calls through a symbol a rule rejected has origin rule edge:TEST_CALL_VIA_REJECTED. " +
                      "sharedHelpers are elements many test files call: a tests link is suggested only from a file named after one or a case whose title names it. " +
                      "Each unwired file lists candidates, the elements its calls or its name point at: work for you to check, then wire with relationship_add (testcasesketch tests <element>). " +
                      "A wrong group of test links goes in reject as {files: <test file or glob>, predicate: \"tests\", reason}.",
                  },
                }
              : {}),
            ...rejectSection(),
            ...budgetSection,
            ...rulesSection(bulk),
            // Not a bulk list: it is what to check about what was just staged, so a compact answer lists its first rows.
            ...decideSection(fit.compact ? Math.min(fit.listLimit ?? COMPACT_ATTENTION, COMPACT_ATTENTION) : fit.listLimit),
            ...helpersSection(bulk),
            ...(since && recordedPrevious && !coverage.length
              ? {
                  planCoverage: {
                    plan: recordedPrevious.name,
                    ...coverageCounts,
                    note:
                      "The plan adds and updates no element that code can show (intent layers hold elements with no declaration, and a layer-scoped run leaves the others out), so there is nothing to pair here. " +
                      "changeset_verify compares the plan's other changes (relationships, deletions) with the as-built side.",
                  },
                }
              : {}),
            ...(coverage.length
              ? {
                  planCoverage: {
                    plan: recordedPrevious!.name,
                    ...coverageCounts,
                    ...(rejectionsUnread.length ? { rejectionsUnread } : {}),
                    ...(counted
                      ? { more: 'list: "planCoverage" lists each element with its candidates (nothing is extracted or staged).' }
                      : {
                          items: fit.compact
                            ? compactCoverage(coverage.filter((c) => c.status !== "staged"))
                            : capped(
                                coverage.filter((c) => c.status !== "staged"),
                                Math.min(fit.listLimit ?? 30, 30),
                                "planCoverage"
                              ),
                          note:
                            "The plan's added and updated elements that code can show, against this as-built side (an update is staged when this run stages it; a suggested update is a candidate until you accept it). candidates: no as-built element yet, and these cards could be it " +
                            "(stage a card with decide: [{card, as: <the planned type>, reason}] when it is that element), or an update whose code changed (codeChanged: read it). none: nothing in the range is a candidate. " +
                            "items lists those two; the staged ones are counted. One file can back elements in several layers, so staging one does not cover another.",
                        }),
                  },
                }
              : {}),
            ...(ruledOutUnstaged
              ? { unstagedByRule: { relationships: ruledOutUnstaged, message: `Staged by an earlier run and ruled out by this call's decide: unstaged from '${changeset!.name}'.` } }
              : {}),
            ...documentationResult(plan, describe, extraction.docsError, bulk),
            ...(extraction.clusters ? { clusters: clustersSection(extraction.clusters, bulk) } : {}),
            ...(tier1Block ? { tier1: tier1Block } : {}),
            durationMs: Date.now() - startedAt,
            next: shortNext([
              ...(unseenStep ? [unseenStep] : []),
              ...(linksWithout.length ? [linksStep(linksWithout.length)] : []),
              ...(!hasWork
                ? verifyMode
                  ? changesetRef
                    ? nextSteps(changesetRef, recordedPrevious, 0, stepsPlan, 0, since, undefined, false, active ? undefined : activeNow)
                    : [...verifyNothingSteps(recordedPrevious!, since!, filesNotRead > 0, nothingRead && !onlyDeleted, onlyDeleted, !!rangeLimit?.limitedTo.leftOut), ...(plan.sketchesToCheck.length ? [sketchesToCheckStep(plan.sketchesToCheck.length)] : [])]
                  : plan.sketchesToCheck.length
                    ? [sketchesToCheckStep(plan.sketchesToCheck.length)]
                    : []
                : withCardHints(
                    changesetRef
                      ? nextSteps(changesetRef, recordedPrevious, cards.pages, stepsPlan, changedCards, since, fit.readOn, grouped, active ? undefined : activeNow)
                      : pendingSteps(name, recordedPrevious, activeNow, reconciling, cards.pages, stepsPlan, changedCards, since, fit.readOn, grouped),
                    [
                      ...(range?.long && shown.length ? [rangeStep(range, since!)] : []),
                      ...(grouped ? [triageStep(shown.length, allGroups.some((g) => g.noElement))] : []),
                      ...(untouchedCards ? [untouchedStep(untouchedCards)] : []),
                      ...(coverageCounts.candidates || coverageCounts.none ? [coverageStep(coverageCounts)] : []),
                      ...(plannedCards ? [plannedStep(plannedCards)] : []),
                      ...(helpers.helpers.length ? [helpersStep(helpers)] : []),
                      ...(decided.rules.some((r) => r.keep) && decideResults.some((r) => r.status === "kept")
                        ? [`This call kept rule(s) in documentation-robotics/${PROJECT_RULES_FILE}: commit that file with the model, so other checkouts apply them.`]
                        : []),
                      ...(ignore ? [ignoreStep(ignore)] : []),
                    ]
                  )),
              ...exportedStep(leftOut),
              ...changedStep(leadsRepeated.onChangedFiles ? [] : changedLeads, leadsRepeated.usedByChanged ? [] : changedUses, args.detail === "full"),
              ...(impactedRepeated ? [] : impactStep(impactHints)),
              ...suggestionSteps({
                links: suggestedLinks.length,
                linkEdges: tally(suggestedLinks, linkEdge),
                deletes: plan.candidateDeletes.length,
                rerun: `call codebase_extract again with ${changesetRef ? `changeset: "${changesetRef.name}"` : `changeset: "${name}" and intent`}${since ? `, since: "${since}"` : ""}`,
              }),
              ...tier1Steps(tier1Block, {
                acceptTier1,
                accept: undecided.filter((c) => c.tier1?.band === "accept").length,
                changeset: changesetRef?.name ?? name,
                notShown: tier1Run?.notShown ?? 0,
                uncached: tier1Run?.uncached ?? 0,
              }),
            ], args.detail === "full", grouped ? [groupedCardsStep(shown.length, args.pageSize, { changeset: changesetRef?.name ?? name, since, layers: recordLayers }, { files: narrowFiles, part: partial() })] : []),
          };
        };
        // The cards this answer lists are the ones in the agent's view (#1941): a grouped or compact answer lists none, and leaves what an earlier answer listed.
        // The whole page, as above: a page fitCards cuts for size is recorded with the cards it left out (#2614).
        if (!preview && (!compactAnswer || viewAfterRun)) {
          await writeShown(projectRoot, changeset?.name ?? name, head, grouped ? [] : listedCards(cards.items), codebaseRoot);
        }
        return jsonResult(
          compactAnswer
            ? foldedCompact(compactRun(renderAnswer([], { compact: true }), cards.total, cards.pages))
            : fitCards(grouped ? [] : cards.items, cards, renderAnswer, viewArg, { full: args.detail === "full" }),
          { compact: true }
        );
      } finally {
        endSpan(planSpan);
        releaseWriteLock?.();
      }
    }));
  };
  return withPreviewTurns(withPreviewBeforeRead(withListAfterDecision(withRecordNamedForItsRange(runHandler))));
}

/**
 * A record read again at another commit is named for what it holds now (#2774). After a call that wrote one, a default name that says
 * another commit or range is renamed, every pointer of the answer with it, and `changeset.renamedFrom` says what it was. The old name still
 * reaches it (the record's formerNames). A preview or a read renames nothing.
 */
function withRecordNamedForItsRange(run: (args: RawCodebaseExtractArgs, context?: McpToolContext, listBytes?: number) => Promise<CallToolResult>) {
  return async function codebaseExtractHandler(rawArgs: RawCodebaseExtractArgs, context?: McpToolContext, listBytes?: number): Promise<CallToolResult> {
    const roots = async () => {
      const model = await loadModel(rawArgs.rootPath);
      return { projectRoot: (await canonicalRoots(model)).projectRoot, manager: new StagingAreaManager(model.rootPath, model) };
    };
    let args = rawArgs;
    if (rawArgs.changeset && DEFAULT_RECORD_NAME.test(rawArgs.changeset)) {
      // A model the run refuses: the run says why.
      const now = await roots()
        .then(({ projectRoot, manager }) => renamedRecord(projectRoot, manager, rawArgs.changeset!))
        .catch(() => null);
      if (now) args = { ...rawArgs, changeset: now };
    }
    const made = await run(args, context, listBytes);
    const reads =
      args.preview ||
      args.status ||
      ((args.list !== undefined || args.view !== undefined || (args.page ?? 1) > 1) && !args.decide?.length && !args.file && args.acceptLinks === undefined && args.acceptDeletes === undefined && !args.acceptTier1);
    if (made.isError || reads) return made;
    const text = made.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    let answer: { changeset?: { id?: string | null; name?: string; renamedFrom?: string } | null };
    try {
      answer = JSON.parse(text);
    } catch {
      return made;
    }
    const id = answer.changeset?.id;
    if (!id) return made;
    // The run has staged: a rename that fails leaves the name, never the run's answer.
    const renamed = await renameAfterRun(id).catch(() => null);
    if (!renamed) return made;
    const { was, name } = renamed;
    // Every call the answer names goes to the new name. The old one is not part of a longer name (another record's).
    const pointer = new RegExp(`(?<![\\w+.-])${was.replace(/[.+]/g, "\\$&")}(?![\\w+-]|\\.[\\w.])`, "g");
    const renamedAnswer = JSON.parse(text.replace(pointer, name)) as typeof answer;
    renamedAnswer.changeset!.renamedFrom = was;
    // The answer was fitted to its budget before it said so (#2911).
    const fitted = args.detail === "full" ? renamedAnswer : foldForSize(renamedAnswer as Record<string, unknown>, RESPONSE_BUDGET_BYTES);
    return jsonResult(fitted, { compact: true });

    async function renameAfterRun(id: string): Promise<{ was: string; name: string } | null> {
      const { projectRoot, manager } = await roots();
      const release = await acquireProjectWriteLock(rawArgs.rootPath);
      try {
        const record = await readJson<StoredCards>(cardsPath(projectRoot, id));
        const changeset = await manager.load(id);
        // A record with since and no base says no range to name it for.
        if (!record || record.pending || changeset?.status !== "staged" || (record.since && !record.base)) return null;
        const was = changeset.name;
        const renamed = await renameRecord(manager, changeset, defaultRecordName(record.gitHead, record.since ? record.base : undefined, !!record.limitedTo));
        if (!renamed) return null;
        const name = renamed.name;
        try {
          await writeCardsRecord(projectRoot, id, { ...record, changesetName: name, formerNames: [...(record.formerNames ?? []), was] });
        } catch (error) {
          // Without the former name in its record the old name would reach nothing: it keeps it.
          await manager.update(id, { name: was });
          throw error;
        }
        await renameShown(projectRoot, was, name);
        return { was, name };
      } finally {
        release();
      }
    }
  };
}

/**
 * A decide, acceptLinks or acceptDeletes call that also names list (#2564): the decisions are applied in a run, and the list is then read
 * from the record that run left, so the suggested links (or any list) a decision leaves come in the answer of the call that made it, not a
 * second call. The list comes under `listRead`, in a page that takes what the run's answer leaves of the compact budget, and at least
 * half of it: the call for the rest is in it.
 * A call without both, or one whose run answered an error, goes to the handler as it is.
 */
function withListAfterDecision(run: (args: RawCodebaseExtractArgs, context?: McpToolContext, listBytes?: number) => Promise<CallToolResult>) {
  const textOf = (r: CallToolResult) => r.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return async function codebaseExtractHandler(rawArgs: RawCodebaseExtractArgs, context?: McpToolContext): Promise<CallToolResult> {
    // An accept item that does not parse is the run's error to say (it names the keys an item takes): the call goes to it as it is.
    let decides = !!rawArgs.decide?.length;
    try {
      decides ||= !!normalizeAcceptLinks(rawArgs.acceptLinks)?.length || !!normalizeAcceptDeletes(rawArgs.acceptDeletes)?.length;
    } catch {
      return run(rawArgs, context);
    }
    if (rawArgs.list === undefined || typeof rawArgs.list !== "string" || !decides || rawArgs.preview || rawArgs.view !== undefined) return run(rawArgs, context);
    const { list, limit, offset, rule, linkFilter, groupBy, groupDepth, ...runArgs } = rawArgs;
    // The decisions are not applied when the list they would read after is asked for in a page of none (#2595).
    if (limit === 0) return run(rawArgs, context);
    const made = await run(runArgs, context);
    if (made.isError) return made;
    let answer: Record<string, unknown>;
    try {
      answer = JSON.parse(textOf(made)) as Record<string, unknown>;
    } catch {
      return made;
    }
    const changesetName = (answer.changeset as { name?: string } | null | undefined)?.name ?? rawArgs.changeset;
    // The list is read from the record the run left. Its page takes what the decisions' answer leaves of the compact budget, and at least
    // half of it, so a large answer can't shrink the page to an item or two; its next call keeps the limit asked for (#2677).
    const room = Math.max(COMPACT_BUDGET_BYTES - Buffer.byteLength(textOf(made)), COMPACT_BUDGET_BYTES / 2);
    const read = await run(
      { rootPath: rawArgs.rootPath, ...(changesetName ? { changeset: changesetName } : {}), list, limit, offset, rule, linkFilter, groupBy, groupDepth, ...(filtersByFiles(list) ? { files: rawArgs.files } : {}) },
      context,
      room
    );
    if (read.isError) return read;
    const listRead = JSON.parse(textOf(read)) as Record<string, unknown>;
    // What the run's own answer already says (the changeset, its scope, the record's notes) is not repeated.
    for (const key of ["changeset", "scope", "pending", "created", "stale", "otherRecords", "warning", "message"]) delete listRead[key];
    return jsonResult({ ...answer, listRead }, { compact: true });
  };
}

/** Preview calls take turns, so a preview read is answered from the preview it made. */
function withPreviewTurns(run: (args: RawCodebaseExtractArgs, context?: McpToolContext) => Promise<CallToolResult>) {
  return async function codebaseExtractHandler(rawArgs: RawCodebaseExtractArgs, context?: McpToolContext): Promise<CallToolResult> {
    // A status call reads a job, not the saved preview: it waits behind nothing.
    if (rawArgs.preview !== true || rawArgs.status === true) return run(rawArgs, context);
    let root: string;
    try {
      root = (await canonicalRoots(await loadModel(rawArgs.rootPath))).projectRoot;
    } catch {
      // A model the run refuses: it says why.
      return run(rawArgs, context);
    }
    // A call cancelled while it waited is not run: it would hold up the calls behind it for nothing.
    return inPreviewTurn(root, async () =>
      context?.signal?.aborted ? errorResult(new CLIError("codebase_extract was cancelled while it waited for another preview; nothing was read", ErrorCategory.USER)) : run(rawArgs, context)
    );
  };
}

/**
 * A preview read (preview with view, list or page) that names a since, changeset, layers, files or forAdded previews with them first,
 * then reads that preview; one that names none reads the last preview (#2826). Nothing decides whether a saved preview matches the
 * arguments: two runs differ in too many ways for that (a changeset's limit, a reconcile, another ref). A preview stages and records nothing.
 */
function withPreviewBeforeRead(run: (args: RawCodebaseExtractArgs, context?: McpToolContext) => Promise<CallToolResult>) {
  return async function codebaseExtractHandler(rawArgs: RawCodebaseExtractArgs, context?: McpToolContext): Promise<CallToolResult> {
    // A reject beside the read is put to the cards of the preview made here, not of the last one (#2927).
    const { view, list, page, offset, limit, rule, linkFilter, groupBy, groupDepth, reject: _reject, clearRejected: _clears, ...runArgs } = rawArgs;
    // Beside a list they filter, files are the read's, not the preview's.
    const { files: _filterFiles, ...unfiltered } = runArgs;
    const previewArgs: RawCodebaseExtractArgs = filtersByFiles(list) ? unfiltered : runArgs;
    const reads = rawArgs.preview === true && (view !== undefined || list !== undefined || (page ?? 1) > 1);
    const { since, layers, files, changeset, forAdded } = previewArgs;
    const names = since !== undefined || !!layers?.length || files !== undefined || changeset !== undefined || forAdded === true;
    // A call that decides or accepts is run as it was. list: "notElements" and "notRelationships" read the decisions, no run.
    const acts = !!(rawArgs.decide?.length || rawArgs.acceptLinks || rawArgs.acceptDeletes || rawArgs.file);
    if (!reads || !names || acts || list === "notElements" || list === "notRelationships") return run(rawArgs, context);
    const savedAt = async () => {
      try {
        const { projectRoot } = await canonicalRoots(await loadModel(rawArgs.rootPath));
        return (await readJson<StoredCards>(path.join(extractDir(projectRoot), PREVIEW_FILE)))?.createdAt;
      } catch {
        // A model the run refuses: the preview says why.
        return undefined;
      }
    };
    const before = await savedAt();
    const previewed = await run(previewArgs, context);
    if (previewed.isError) return previewed;
    // A preview that did not finish (a detect_changes job or a Tier-1 fill still running) saved nothing: its answer says what to do.
    const now = await savedAt();
    return now === undefined || now === before ? previewed : run(rawArgs, context);
  };
}

export const codebaseExtractHandler = createCodebaseExtractHandler();

export const codebaseExtractTool: McpToolDefinition<typeof inputSchema> = {
  name: "codebase_extract",
  description:
    "Model the indexed code as an as-built changeset. You interpret the code: DR reads it into cards with evidence and, where a Tier-0 rule, the node mapping or Tier 1 has one, " +
    "a suggestion (with the rule and its confidence), and stages only what you decide (your decide items, your kept rules, model_add, acceptTier1). Nothing is staged, rejected or hidden for you. " +
    "Every run starts with interpret: counts of suggestions by source and rule, what your kept rules decided (re-check them), and how to start. A page of cards comes with undecided.requiredAttributes: " +
    "what each type its cards name (candidates, hint, Tier 1) requires, with the values each attribute takes, for the model_add that stages a card. " +
    "More cards than a page come back grouped, not listed: undecided.groups (by folder: counts by label and visibility, what the model has there, " +
    "noElement for a folder no element names) and byKind, with the totals over every card. Decide them in bulk with decide: [{where, as, reason}] " +
    "(as: a layer.type, none, or suggestion to accept each card's own suggestion; where: files (a path, folder or glob), file (a path, exactly), label, visibility (the value the cards report: exported, local, public, private, protected, none, or nested for a function declared inside another), nested, name (the bare name), symbol (the card's Class.method), declaration, ownerType, suggestedBy, suggestedAs, confidence; " +
    "attributes for what a type requires): with preview: true it returns each item's count " +
    "and a sample and changes nothing; without, it stages or records what the items cover (recorded for this worktree, not in git), and keep: true writes an item to " +
    `documentation-robotics/${PROJECT_RULES_FILE} (commit it) so every later run and checkout applies it. In a since run an item covers the cards the range changed, as a reject by files does: ` +
    "the symbols it did not touch are counted (untouched) and left alone, not recorded, whatever the item names (files, a label, a visibility): an item that matched only untouched symbols is matched-untouched, not applied. " +
    `A sweep over the whole codebase is a rule in ${PROJECT_RULES_FILE}, which a since run applies to every symbol. Each run reports what every rule decided (rules), and each says saved: rules-file (in the rules file), this-run (this run only) or would-save (a kept item in a preview). ` +
    "ruleWarnings, first in the answer, names each none rule that overrode suggested elements. decide with view answers with that view's page of the cards left. " +
    "With since, files limits a run to those files of the range, for one change of a range that also holds others (list them with git diff --name-only --no-renames --relative <base> <head>; it is by file, so a file both touched shows both): " +
    "scope.limitedTo says what was left out, and its record is never read as the whole range's. " +
    "Read cards with view (a filter; {} for all) and page; read any shortened list in full with list, limit and offset. Every list gives its true total " +
    "and, when shortened, the call for the rest. " +
    "Stages only what you decided and what differs from the model (matched by source file and symbol): new symbols are cards with a suggestion, and what the code says about an element the model has is a suggested update (suggestedUpdates), neither staged until you decide. " +
    "A run saves what it read, in this checkout's git-ignored .dr/ (source text of the files it read included): a later call that decides, accepts, rejects or previews is planned from it and reads no code (scope.savedRun), unless the code was indexed again at the same commit with no file it read changed. " +
    "What it decides on a file that changed since that run waits, listed in waiting with the call that reads the file, and the call's other decisions apply; unjudged lists elements whose files that run did not read. " +
    "Relationships (from calls and other CBM edges, and tests links inferred from a test file's name) and deletions are suggestions: suggested.links lists each relationship with its evidence (the edge, call sites, resolution confidence) and candidateDeletes each element with code that is gone (file-deleted, symbol-missing, ...), and nothing is staged for either until you accept it, in bulk, with acceptLinks (by edge, predicate, files, source, target, minConfidence, keys or all) or acceptDeletes (by evidence, files, ids or all), as your own decision (origin agent); list: \"suggestedLinks\" with linkFilter reads them by the same conditions. A test case's tests links are calls its code makes, so setup calls are among them, and notFollowed (on an open card; list: \"notFollowed\" after it is decided) names calls that could not be followed, not all of them: read the case. testFilesNotRead names test files a full run could not read. A since run also says, on each suggested delete, where its symbol is declared now (movedTo) or which of its locations are not found gone (otherLocations), why each element the plan deletes is not suggested (plannedDeletesNotSuggested), and lists the model's links that a call supported at since and none does now (linksToCheck): to check against the code, never drift and never staged. It counts in notElements.inRange the changed symbols decided not to be elements (list: \"notElementsInRange\"; read nowExported first). since (a git ref) limits it to " +
    "files changed since then, for verifying a branch (read the diff and the code too: a change no card shows is yours to find and stage): its cards are the symbols the range changed, and the symbols it did not touch are counted " +
    "(undecided.untouched; view: {changed: false} lists them). With a plan active before a since run, or named with plan (a staged changeset's id or name), planCoverage pairs the plan's elements with the as-built side as changeset_verify does (id, name, source file and symbol; a probable pairing says why) and lists those with " +
    "no as-built element yet, with the cards that could be them. " +
    "With since, scope.changedSymbols says how changed symbols were found (the analyzer's detect_changes, or git's changed " +
    "lines, with why; detectChangesFallback, first in the answer, says when detect_changes failed and what to do next), and impacted lists existing elements whose code calls changed code, onChangedFiles the ones sourced to changed files (reading: changed, unplaced, unchanged) and usedByChanged unchanged ones the changed code calls or runs (counted; list: or detail: \"full\" names them): review hints, never staged. " +
    "With since, scope accounts for every changed file: scope.files counts them by what became of them, scope.read names the ones read, scope.notRead the ones nothing was read from, by reason (read their diffs: nothing says the model matches them), and list: \"rangeFiles\" lists them all. " +
    "Extraction reads no card from files that are not code (fixtures, sample projects, data files): with since, the ones the range changed come back as contentChanges, grouped by folder, and folders that code names by path " +
    "come back as storeCandidates, each with the code that names it, what the folder holds and a suggested FILE_STORE database, and so do directories the code writes (caches, settings folders), each with its writers, readers and the lines that digest values to name an entry (keyDerivation, for the access pattern's keyCondition). Both are evidence for you to check, never drift, and nothing is staged for them: " +
    "decide from the code whether a folder is state the code uses as files, then model_add it and link the code and tests that access it. " +
    "With since, storeCandidates, unplacedWrites and unmodelledCalls hold only what the range touched; outsideRange counts the rest and names the list: call that reads it. " +
    "Where the code calls an API it does not own (a generated client and its OpenAPI document, a URL, a base URL read from the environment), a run lists apiClientCandidates, each with what it is based on and a suggested external application component: evidence, never drift, nothing staged. " +
    "Check each against the code (is this a call to that API, which operations, through what), model the client linked to the operations it calls and to the external component, and answer an `ask` from the code or the user, never by guessing the system's name. codebase_verify then lists consumedApis: clients and operations the model leaves unlinked. " +
    "Code that is not an element goes in reject (with a reason): a card, or a symbol or element it staged, which is then " +
    "unstaged; or files (a path or glob) for every undecided card in them, except what an element or the plan names, what this extraction already staged (decided cards are not undecided: reject its element id to unstage one), what except lists, and, " +
    "with decide in the call, what decide decided; in a since run files covers the cards the range changed (the ones listed), and the symbols it did not touch only with untouched: true on the item. keep: true writes a reject as a rule instead of this checkout's record (not for a files item that left out " +
    "planned or decided cards, a decision record or a card with no file: those are recorded, and notKept says why). A wrong relationship goes in reject as " +
    "relationship: {source, predicate, target} or its key \"source::predicate::target\" (the key of a suggested link), or a file's links of one predicate as a group in files + predicate (a test file's tests links). Kept until clearRejected in this worktree, later runs leave them out. An element " +
    "or relationship it staged that you unstage from a changeset is also left out, while that changeset is staged and " +
    "after it lands; discarding it forgets that. reject and decide items can come from a JSON file (file); their results are counts and the items " +
    "that need attention (verbose: true for every item). sharedHelpers lists functions that realize more services than sharedBy: decide their relationship none if they are shared helpers. " +
    "A long since range says so (range) with narrower since refs; preview: true counts a run, with its groups, without staging anything. " +
    "A run or page into an extraction changeset keeps that run's since and layers; a re-run may narrow inside them (fewer layers, files, or forAdded: true for the files of elements you added) to get suggested links for new elements fast, and a run that runs past its budget says how far it got and the exact narrower call. " +
    "With no changeset named, a run goes on with the staged as-built record of the same range and plan, at whatever commit it was read, else makes extract-<sha>. Such a default name follows the range read again (changeset.renamedFrom; the old name still works here), and changesetChosen names an earlier record of the range this run did not update. Decisions made in it stand: a decided card whose code changed since comes back first as a check-again card (checkAgain: what was decided, and why) and stays staged until you decide it again; " +
    "a renamed test's sketch follows the test; a staged item whose symbol is gone is unstaged, or listed to check when that can't be confirmed (carried says all of it). " +
    "The changeset is created when a decision stages something; a bootstrap or a reconcile is also created by intent (the confirmed purpose, used as its description), a verification record never empty. " +
    "A run never replaces the active changeset: only a bootstrap or a reconcile becomes active, when nothing is. plan names the plan the run is compared with, stillActive the changeset that is active when this one is not. Calls sent at once take turns. " +
    "A run, and a view (page 1), indexes first when the code is not indexed or the index is stale (index.indexedFirst says why and how long it took; a view then re-runs, so its cards are of this commit; " +
    "a run that outlasts this call's budget is left running and the error says how to wait; autoIndex: false refuses instead). A since run's detect_changes is read in the background and cached by (merge base, head, index): when it outlasts the call the answer is resumable: true (nothing staged) and interpret says to call with status: true, wait: 30 until job.state is done and then repeat the call. Never writes the base model or commits. " +
    "In a since run, the cards of private helpers and tests of an element the model already holds are folded into one card per element (kind: \"group\", \"N helpers/tests of X changed\"): its members are the full cards, " +
    "each opened, decided or rejected by its own cardId; nothing is hidden or decided by the grouping. " +
    "When the checkout opted in to Tier 1 (a decision model; the user enables it), cards Tier 0 narrowed or left open carry its " +
    "suggestion (tier1: band, layer, type, p), the accept band first, and the tier1 block says who received code and the month's " +
    "spend (tell the user its notice). Tier 1 only suggests: acceptTier1: true is your decision to take the accept band once you read it " +
    "(cached answers, nothing sent). " +
    "tier1: false skips Tier 1. While the codebase_index job fills Tier 1's cache, tier1.state is warming; " +
    "a run with more uncached cards than it could ask returns warming: true and stages nothing (wait for the fill, or tier1: false). " +
    "Staged adds and relationships carry origin (agent, or tier1 for an accepted Tier-1 answer; a rule's adds are the agent's, with the rule's name).",
  inputSchema,
  // A run records its cards, and a first page may index first (indexesFirst); a preview, a page of the record and a status poll leave only scratch records under .dr/.
  writes: (args) => args.status !== true && args.preview !== true && !readsRecordOnly(args as CodebaseExtractArgs),
  handler: codebaseExtractHandler,
};
