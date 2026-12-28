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
 * The extraction changeset is active afterwards, so the agent's model_add calls stage into it;
 * the one active before is returned as previousActive. A run that stages nothing creates and
 * activates no changeset: its cards wait in pending.json for the changeset the agent creates.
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

import { readDecisionsText, writeDecisionsText } from "../../core/extraction-decisions.js";
import { recordedRejections } from "../../analyzers/recorded-rejections.js";
import { writeExtractionSummary } from "../../core/extraction-summary.js";
import { ignoreRecordBaseIndex } from "../../core/changeset-base-index.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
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
import { CARD_VERSION, INFRA_FILE, SOURCE_EXT, VENDOR_EXCLUDE } from "../../analyzers/cards/build.js";
import { findContentFolders, groupContentChanges, scanWrittenDirectories, type CodeSite, type ContentChangeGroup, type ContentFolderCandidate, type StoreCandidate } from "../../analyzers/cards/store-candidates.js";
import { readCodebaseFiles } from "../../analyzers/codebase-files.js";
import { findRouteCandidates, type RouteCandidate } from "../../analyzers/cards/route-candidates.js";
import { findApiClientCandidates, type ApiClientCandidate } from "../../analyzers/cards/api-client-candidates.js";
import { elementLocations, routeKey } from "../../core/code-matcher.js";
import { rangeSize as gitRangeSize, type RangeSize } from "../../analyzers/range-size.js";
import { ExtractionTimeoutError, type ExtractedSymbol, type ExtractionGraph } from "../../analyzers/cards/extract.js";
import type { GraphNode } from "../../analyzers/cards/types.js";
import { currentGitHead, readIndexFreshness } from "../../analyzers/active-analyzer.js";
import { endSpan, setSpanAttribute, startActiveSpan, startSpan } from "../../telemetry/index.js";
import type { DocEvidence } from "../../analyzers/cards/docs.js";
import type { AnalyzerBackend } from "../../analyzers/base-analyzer.js";
import { getCliVersion } from "../../analyzers/version.js";
import type { DetectedChanges, ImpactedSymbol } from "../../analyzers/types.js";
import { detectChangesInBackground, detectJobStatus, detectionFallbackNotice, type DetectJob } from "./codebase-extract-detect.js";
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
import { decidedByFile, incrementalRerun, isAncestorCommit, mergeRunLists, ROUTE_EDGE_FILES, routeReach, type IncrementalBasis, type IncrementalPlan, type WholeRead } from "./codebase-extract-incremental.js";
import type { ClusterReport } from "../../analyzers/cards/clusters.js";
import {
  attributeChangedLines,
  decisionKey,
  parseRouteReference,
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
  planRelationships,
  sortUndecided,
  sameFileNote,
  sourceSymbolOf,
  symbolChangedInRange,
  type ElementPlan,
  type PlannedElement,
  type PlannedRelationship,
  type CandidateDelete,
  type PlannedUpdate,
  type UndecidedCard,
  type UndecidedKind,
} from "../../analyzers/extraction-plan.js";
import { relationshipNotInDeclaredSpec, typeNotInDeclaredSpec } from "../../core/declared-spec.js";
import { getCliBundledSpecVersion } from "../../utils/spec-version.js";
import { assertAgentDecided, Changeset, type ChangeOrigin, type StagedChange } from "../../core/changeset.js";
import { ChangesetGraph, changesetRevisionToken } from "../../core/changeset-graph.js";
import { splitByAcceptedGaps } from "../../core/accepted-gaps-verify.js";
import { normalizeNodeType } from "../../generated/node-types.js";
import { stagedRelationshipTriple } from "../../core/relationship-staging.js";
import { Element } from "../../core/element.js";
import type { Model } from "../../core/model.js";
import { setStagedSourceReference, stagedSourceReference } from "../../core/staged-source-reference.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { builtFromGraph, planFromModel, type BuiltElement, type Plan } from "../../core/changeset-verify.js";
import { matchPlannedElements } from "../../core/changeset-matching.js";
import { tryReadBaseIndex } from "../../core/changeset-base-index.js";
import { TraceDirection } from "../../core/dependency-tracker.js";
import { elementIdentifiers } from "../../core/relationships.js";
import { spawnSync } from "node:child_process";
import { dependencyTracker } from "./model-delete.js";
import { hashFiles, UNREAD_EDIT } from "../../core/reconciliation.js";
import {
  decideExtractionPurpose,
  EXTRACTION_PURPOSE_ARGS,
  extractionOrigin,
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
import { atomicWrite } from "../../utils/file-io.js";
import { detailField, acquireProjectWriteLock, compactJson, jsonResult, loadModel, reloadModel, rootPathSchema, runTool, type McpToolContext, type McpToolDefinition } from "./shared.js";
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
  applyProjectRules,
  filesMatcher,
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
  ruleNameNote,
  cardsBeyondView,
  heldMessage,
  cardRuleName,
  withCardDecisions,
  type CardRef,
  type DecideItem,
  type DecideResult,
  type RuleReport,
  type RuleSaved,
  RULE_SAVED_NOTE,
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
const MAX_LISTED = 100;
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

/** The two forms a reject's relationship takes, for its description and the refusal of a shape that is neither (#2596). */
const RELATIONSHIP_FORMS = 'the key "source::predicate::target" (as a suggested link\'s key) or {source, predicate, target}';

const rejectItemSchema = strictItem("A reject[] item", {
        card: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The card's cardId, its symbol (or file#symbol), the id of an element this extraction staged, or a route in the code only that codebase_verify lists, as file#METHOD /path (file:METHOD /path is read as it): a route needs no card."
          ),
        files: z
          .string()
          .min(1)
          .optional()
          .describe(
            "A file, a folder or a glob relative to the codebase root (docs/**, scripts/, src/test-pages/**/*.tsx): every undecided card of the last run in matching files."
          ),
        relationship: z
          .union(
            [
              strictItem("A reject[] item's relationship", {
                source: z.string().min(1).describe("The source element id."),
                predicate: z.string().min(1).describe("The predicate, e.g. depends-on."),
                target: z.string().min(1).describe("The target element id."),
              }),
              z.string().min(1),
            ],
            {
              // Every refusal names both forms: an object with a key it doesn't take says which, and then the key form too (#2596).
              error: (issue) => {
                if (issue.code !== "invalid_union") return undefined;
                const unknownKeys = (issue.errors ?? []).flat().find((e) => e.code === "unrecognized_keys" && e.message);
                if (unknownKeys) return `${unknownKeys.message} A relationship is ${RELATIONSHIP_FORMS}.`;
                return `'reject[].relationship' is not one of its forms: pass ${RELATIONSHIP_FORMS}. Got ${JSON.stringify(issue.input)}.`;
              },
            }
          )
          .optional()
          .describe(
            `A relationship extraction staged (or would stage) that the code doesn't have: ${RELATIONSHIP_FORMS}. The key is the one a suggested link, a recorded not-a-relationship decision and clearRejected carry.`
          ),
        predicate: z
          .string()
          .min(1)
          .optional()
          .describe(
            "With files: not the cards in those files but the relationships with this predicate whose source element is sourced there, as a group (files plus predicate \"tests\" is every test link of a test file or folder)."
          ),
        except: z
          .array(z.string().min(1))
          .optional()
          .describe("With files: cards to leave out of it (cardId, symbol or file#symbol), such as the ones you will model."),
        untouched: z
          .boolean()
          .optional()
          .describe(
            "With files, in a since run: also record the symbols the range did not touch in those files (undecided.untouched). Without it, files covers the cards the range changed, " +
              "the ones you were shown, and leaves the untouched symbols alone (counted per item as untouched)."
          ),
        keep: z
          .boolean()
          .optional()
          .describe(
            "true: write it as a rule to documentation-robotics/extraction-rules.yaml (commit that file) instead of recording it for this worktree, " +
              "so other checkouts leave it out too. A card becomes a rule on its file and symbol; files a rule on the pattern (not with except); a relationship a relationship rule."
          ),
        reason: z.string().min(1).describe("Why it is not a model element (or relationship), in a few words."),
      });

/**
 * The lists `list` reads from a run's record. Every shortened list's hint names one of these
 * (capped's name is typed by it), so the call the hint gives is one the schema accepts.
 */
const RUN_LISTS = [
  "groups",
  "candidateDeletes",
  "sketchesToCheck",
  "heldDeletes",
  "heldSketches",
  "unjudged",
  "deleted",
  "updated",
  "retyped",
  "impacted",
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
] as const;

/** A list `list` can read: the name a shortened list's hint gives. */
type RunListName = (typeof RUN_LISTS)[number];

/**
 * Which suggested links the agent accepts, as its own decision. Every condition given must hold; an
 * item with none is refused (`all: true` says "every suggestion", on purpose).
 */
const acceptLinkItemSchema = strictItem("An acceptLinks[] item", {
  edge: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The evidence the suggestion rests on: the CBM edge (CALLS, USAGE, ...), TEST_FILE_NAME (a tests link inferred from a test file's name) or TEST_CALL_VIA_REJECTED."),
  predicate: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("The suggested relationship's predicate (tests, depends-on, ...)."),
  files: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("A file, a folder or a glob: suggestions whose source element's code (a test's file for a tests link) is in it."),
  source: z.string().min(1).optional().describe("A suggestion's source element id."),
  target: z.string().min(1).optional().describe("A suggestion's target element id."),
  minConfidence: z.number().min(0).max(1).optional().describe("Only suggestions whose best call has at least this resolution confidence (a suggestion with no recorded confidence is not matched, and the answer says when that is why an item matched nothing)."),
  keys: z.array(z.string().min(1)).optional().describe("Specific suggestions, as source::predicate::target."),
  all: z.literal(true).optional().describe("Every suggestion this run lists. A decision to take all of them: read them first."),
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
  all: z.literal(true).optional().describe("Every suggested delete this run lists. A decision to take all of them: read them first."),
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
  'with the run\'s own arguments: codebase_extract with changeset, since and acceptDeletes: {all: true} accepts every suggested delete but the likely renames and moves, which only an ids item takes';

const inputSchema = {
  changeset: changesetArgument("Name (or id) of the as-built changeset to stage into. Created when absent, reused when it is staged. " +
        "Default: extract-<short git HEAD>, or extract-<since base>..<HEAD> with since; but a call with decide and no changeset stages into the active changeset when that is an as-built record " +
        "(an extraction with the same since, or an empty one that says as-built in its name or description), and changesetChosen says so. " +
        "Never a plan: a changeset that is a plan (changeset_create made it) is refused, because staging into it would change its purpose; pass the plan as plan (with since) " +
        "and a name that does not exist yet here, or leave this out.", { minLength: 1 }),
  since: sinceArgument(
    "A git ref (branch, tag or commit). Extract only the files changed since its merge base with HEAD, plus " +
      "uncommitted ones. To verify a branch's build, pass the branch it started from. A local branch that is behind its upstream (a main not pulled) widens the range " +
      "to earlier work: the answer's sinceWarning says so and names the upstream (origin/main) to pass instead; the range asked for is still the one read. " +
      "Into a staged reconcile, a since inside its range (from where it started up to the head it read) extends it: the run re-reads its own since up to the current head, " +
      "keeps its decisions, and lists in extended.changedDecided the decided cards the new commits changed, for you to read again (#2525)."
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
        "and the as-built changeset names it as the plan it verifies, whichever changeset is active; the active changeset is left alone (without plan, the plan is " +
        "the changeset that was active, and the run replaces it as the active one). since decides the purpose as it does with no plan: the reconciled commit " +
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
    .min(1)
    .optional()
    .describe(
      "A re-run into an extraction changeset only: narrow it to these files, folders or globs (from the codebase root) inside the run's range, so a large changeset re-runs within its time. " +
        "Cards, candidate deletes and suggestions of the last run outside the files stay as they were; the changeset keeps its run's since and layers."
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
        "Recorded decisions are this worktree's: each worktree starts from a copy of the main checkout's file, and later ones don't reach the others (not in git); keep: true writes a rule instead. A card you can name as file#symbol, and a route as file#METHOD /path (codebase_verify's in_graph_only routes, which have no card), is rejected without a run having shown it; any other name needs the run that shows its cards (codebase_extract with since in this worktree). With preview: true nothing is recorded or unstaged and each item says would-record."
    ),
  clearRejected: z
    .union([z.literal(true), z.array(z.string().min(1))])
    .optional()
    .describe(
      "Forget not-an-element and not-a-relationship decisions: true for all, or a list of symbols (or file#symbol) as notElements " +
        "lists them, and relationships as source::predicate::target."
    ),
  preview: z
    .literal(true)
    .optional()
    .describe(
      "Count what a run with these arguments would stage (only what your decide items and rules decide) and how many cards it would leave, with the range's commits and narrower " +
        "since refs, without staging or recording anything. Use it before a since run that may reach far back. It asks Tier 1 nothing, so its suggestion counts are Tier 0's. " +
        "With reject or clearRejected it records, clears and unstages nothing: each reject item says would-record, with its count."
    ),
  confirm: z
    .literal(true)
    .optional()
    .describe(
      "Apply decide items that reach beyond the cards you were shown. A where item that covers cards no answer of this run listed to you (a folder, a label, a visibility, a suggestion rule: " +
        "any sweep) is held: nothing is applied, and the answer gives each item's count and the symbols it covers (limit and offset page them). Check them, narrow the item or send the same call with " +
        "confirm: true. An item that covers only cards an answer of this run listed, and one `card`, applies as sent (a re-run keeps what you were shown). A typed item whose cards a none item of the same call takes is held the same way."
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
        "or one card, or a relationship, and says as (a layer.type, none, or suggestion) with a reason. The run applies them ahead of the project's " +
        "rules file: a typed item stages every card it covers as that type, named from the card as Tier 0 names them (in a since run, only " +
        "the symbols the range changed, with the item's attributes for what the type requires and the code can't give); none records them as not elements; " +
        "suggestion takes each covered card's own suggestion (its type, or none) as your decision, which is how you accept suggestions in bulk: pick them with " +
        "where.suggestedBy (the suggesting rule, a regular expression), suggestedAs (api.operation, none) and confidence, or by files, label and the other conditions (it can't be kept). " +
        "Nothing is staged for a suggestion until an item or model_add decides it; ruleWarnings, at the top of the answer, says how many suggested elements a none item overrode. " +
        "where.name matches the bare name (_copy_grooves), where.symbol the card's symbol (Assembly._copy_grooves). " +
        "A none item applies ahead of every typed item of the call, but your explicit decision beats a suggestion kept as a rule: a typed item with where.files (or file), " +
        "or one card item, wins over a none rule kept in the rules file for the cards it names, and the answer lists the cards it took from the rule; a broad where without files that reaches a card only " +
        "through the rule is still taken by the rule. On a card item, name is the staged element's name (its id is that name kebab-cased); attributes also go with as: suggestion, for each card's suggested type. " +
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
        'attention: what was staged, what the call applied, and each list\'s total (the run\'s evidence lists, such as storeCandidates, unmodelledCalls and weakCallPairs, show their total and the list: call that reads them), ' +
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
      "What this extraction is for, once the user confirmed it: the description of the changeset the run creates. With it the run creates the " +
        "changeset (under changeset, or the default name) even when it stages nothing, so model_add has a changeset of the right purpose to stage into. " +
        "A read of the last run (view, page or list) that names the changeset the run left waiting and gives intent makes it too, with the run's purpose and its cards. " +
        "A first run without changeset and intent stages nothing and makes no changeset: give both on the first run to stage in one call."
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
        "which name to pass here. ruleDecided needs rule (the rule's name). notElements and notRelationships read this checkout's recorded decisions, run or no run. " +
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
  offset: z.number().int().min(0).optional().describe("With list (or a run's groups): where the page starts (default 0)."),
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
 * The last run on a changeset: its undecided cards, for paging, the arguments and model they came
 * from, and the changeset that was active before the first run.
 */
interface StoredCards {
  /** The saved run (codebase-extract-run.ts) its cards came from: what a decision is planned from, without reading the code again (#2670). */
  run?: string;
  changesetId: string;
  changesetName: string;
  gitHead: string;
  since: string | null;
  /** With `since`: the merge base of `since` and HEAD the run read from, so a later verify can say the record's base moved (#2090). */
  base?: string;
  layers: string[] | null;
  /** The base model's manifest timestamp when the cards were read. */
  baseModified?: string;
  /** A since run: what its cards were read with, so a later run of the range can carry them for files the commits since left alone (#2565). */
  basis?: IncrementalBasis;
  previousActive?: { id: string; name: string } | null;
  /** The run named its plan (`plan`), so previousActive is that plan and the run left the active changeset alone (#1352). */
  planNamed?: boolean;
  /** The purpose the run declared, and for a verification record the plan it verifies (core/changeset-purpose.ts). */
  purpose?: ChangesetPurpose;
  verifies?: string;
  /** Source files with uncommitted changes when the run read the code (#1330): what it modelled may exist in no commit. */
  uncommitted?: Record<string, string | null>;
  createdAt: string;
  cards: UndecidedCard[];
  /** The elements extraction staged into this changeset, by the symbol they came from. */
  staged?: StagedBySymbol[];
  /**
   * Cards earlier runs returned that are no longer undecided (the agent modelled them), so a
   * `reject` can still name them by cardId, e.g. after unstaging the element it added for one.
   */
  earlierCards?: EarlierCard[];
  /**
   * A run that staged nothing and so made no changeset (`changesetId` is empty): its cards, kept
   * in {@link PENDING_FILE} for paging and `reject`, and adopted by the changeset of that name
   * once it exists.
   */
  pending?: true;
  /**
   * Updates extraction itself staged into this changeset, with the fields it changed (an update
   * folded into an add this changeset stages included), accumulated across runs. An entry goes
   * when its change is unstaged or the element is rejected.
   */
  updated?: Array<{
    id: string;
    fields: string[];
    /**
     * The value extraction wrote for each field, keyed as in `fields`: a top-level field by its
     * on-disk name (`description`, `name`, `source_reference`), an attribute as
     * `attributes.<key>` (`attributes.http_path`). The latest run's value wins.
     */
    values?: Record<string, unknown>;
  }>;
  /** Ids extraction listed as candidate deletes for this changeset, accumulated across runs. */
  candidateDeletes?: string[];
  /** The relationships the last run suggested (`source::predicate::target`), none staged: the agent decides them. */
  suggestedLinks?: Array<{ key: string; files?: string[] }>;
  /** The deletions the last run suggested and nobody accepted (ids): the agent decides them. */
  suggestedDeletes?: string[];
  /** A since run whose changed lines were known: the default pile is the cards the range changed. */
  rangeOnly?: boolean;
  /**
   * The last run's lists in full, by the name `list` reads them under (candidateDeletes, updated,
   * retyped, impacted, sharedHelpers, planCoverage, unwiredTests, ruleDecided:<rule>, ...), so a
   * list the response shortened is still reachable.
   */
  lists?: Record<string, unknown[]>;
  /**
   * The relationships extraction staged into this changeset (`source::predicate::target`), while
   * they are staged. One that goes while both its ends stay was unstaged: a not-a-relationship
   * decision ({@link NotRelationshipDecision}).
   */
  stagedRelationships?: string[];
}

/** A card of an earlier run, as the card was (older records kept only the identifying fields). */
type EarlierCard = Pick<UndecidedCard, "cardId" | "file" | "symbol" | "label" | "qualifiedName"> & Partial<UndecidedCard>;

interface StagedBySymbol {
  id: string;
  file: string | null;
  symbol: string;
  label: string;
  /** The element name it was staged with. */
  name?: string;
  /** The attributes it was staged with, when it had any. */
  attributes?: Record<string, unknown>;
  /** Attributes whose staged value is a placeholder extraction made up, not read from the code (changeset_verify doesn't compare them). */
  defaulted?: string[];
  /**
   * Who decided it: the origin of the add extraction staged (Tier 0's rule, or Tier 1's decision
   * with its model and probabilities), or `agent` for a card the agent staged. Absent in older records.
   */
  origin?: ChangeOrigin;
}

/** An element's name and attributes for its {@link StagedBySymbol} entry. */
function stagedAs(name: string | undefined, attributes: Record<string, unknown> | undefined): Pick<StagedBySymbol, "name" | "attributes"> {
  return { ...(name ? { name } : {}), ...(attributes && Object.keys(attributes).length ? { attributes: structuredClone(attributes) } : {}) };
}

/** Descriptions extraction wrote from docstrings, by element id (see PlanOptions.extractedDescriptions). */
const DESCRIPTIONS_FILE = "descriptions.json";

/** "Not an element" decisions, by {@link decisionKey}. */
const DECISIONS_FILE = "decisions.json";

interface NotElementDecision {
  file: string | null;
  symbol: string;
  label?: string;
  reason: string;
  /** `rejected`: the agent passed it in `reject`. `unstaged`: extraction staged it and it was unstaged. */
  how: "rejected" | "unstaged";
  changeset: string;
  /**
   * The changeset it came from. An `unstaged` decision lasts while that changeset is staged or
   * landed (landing it without the element confirms the unstage); discarding it drops the
   * decision. A `rejected` one lasts until cleared. Keyed by file and symbol, not element id, so a
   * renamed element doesn't orphan it.
   */
  changesetId?: string;
  at: string;
}

/** A relationship that is not in the code, by {@link relationshipKey}. */
interface NotRelationshipDecision {
  source: string;
  predicate: string;
  target: string;
  reason: string;
  /** `rejected`: the agent passed it in `reject`. `unstaged`: extraction staged it and it was unstaged. */
  how: "rejected" | "unstaged";
  changeset: string;
  /**
   * The changeset it came from. An `unstaged` decision lasts while that changeset is staged or
   * landed (landing it without the relationship confirms the unstage); discarding it drops the
   * decision. A `rejected` one lasts until cleared.
   */
  changesetId?: string;
  at: string;
}

interface DecisionsFile {
  version: 1;
  notElements: Record<string, NotElementDecision>;
  /** Absent in files written before relationships could be decided. */
  notRelationships?: Record<string, NotRelationshipDecision>;
}

/** A relationship's key, as extraction stages it (the staged change's elementId). */
function relationshipKey(r: { source: string; predicate: string; target: string }): string {
  return `${r.source}::${r.predicate}::${r.target}`;
}

/** The last preview's cards and lists, read by a later call with preview: true and view or list. */
const PREVIEW_FILE = "preview.json";

/**
 * A preview's response, with every call it names for the rest (a `more`, a `next` step's view or
 * list call) made a read of the preview's own record: `preview: true` added.
 */
function asPreviewReads<T>(preview: boolean, value: T): T {
  if (!preview) return value;
  const fix = (v: unknown): unknown => {
    if (typeof v === "string") {
      return v.replace(/(call codebase_extract with )(?=(?:list|view|limit|offset|groupBy|groupDepth|page)\b)/gi, "$1preview: true, ");
    }
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
    return v;
  };
  return fix(value) as T;
}

/** How many symbols of a held decide item one answer lists. */
const DEFAULT_HELD_SYMBOLS = 50;

/** The cards of the last run that staged nothing, so made no changeset ({@link StoredCards.pending}). */
const PENDING_FILE = "pending.json";

/**
 * The record of the last run that staged nothing and left nothing to wait for (no cards, links, updates or content changes), so made
 * no changeset and has no waiting cards (#2054): `view` and `list` read it, and answer that run's empty lists, instead of being refused.
 * It is replaced by the next run and never adopted by a changeset.
 */
const LAST_RUN_FILE = "last-run.json";

/**
 * The cards the answers of a run listed one by one, kept across its re-runs: what a decide item may cover without `confirm` (#1941, #2617).
 * The answer that groups a pile, or answers compactly, lists none and leaves the record as it was, so an agent that has only read
 * groups confirms what it sweeps, and one that read a page keeps it.
 */
const SHOWN_FILE = "shown.json";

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

const KEEP_FILES = new Set([DESCRIPTIONS_FILE, DECISIONS_FILE, PENDING_FILE, LAST_RUN_FILE, PREVIEW_FILE, SHOWN_FILE]);

function extractDir(projectRoot: string): string {
  return path.join(projectRoot, ".dr", "analyzers", "extract");
}

/**
 * Writes a changeset's extraction record (`.dr/`, ignored by git) and, beside the changeset itself,
 * the small summary of it that travels with the changeset (core/extraction-summary.ts, #1431).
 */
async function writeCardsRecord(projectRoot: string, changesetId: string, record: StoredCards): Promise<void> {
  await atomicWrite(cardsPath(projectRoot, changesetId), JSON.stringify(record));
  await writeExtractionSummary(projectRoot, record);
}

function cardsPath(projectRoot: string, changesetId: string): string {
  return path.join(extractDir(projectRoot), `${changesetId.replace(/[^\w.-]/g, "_")}.json`);
}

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

function emptyChangeset(): Changeset {
  const now = new Date().toISOString();
  return new Changeset({ id: "extract-preview", name: "extract", created: now, modified: now, status: "staged", baseSnapshot: "", changes: [] });
}

function page<T>(items: T[], pageNumber: number, pageSize: number) {
  const pages = Math.ceil(items.length / pageSize);
  return {
    total: items.length,
    page: pageNumber,
    pageSize,
    pages,
    items: items.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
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
  answer: (held: number) => Record<string, unknown>
): Record<string, unknown> {
  const bytes = (value: unknown) => Buffer.byteLength(compactJson(value), "utf-8");
  let held = itemsWithinBudget(items, offset, limit, Math.max(RESPONSE_BUDGET_BYTES - bytes(answer(0)), 1));
  let result = answer(held);
  while (held > 1 && bytes(result) > RESPONSE_BUDGET_BYTES) result = answer(--held);
  return result;
}

/** What each id-only reason means, for a suggested delete an item's conditions held for but only its id takes (#2588). */
const ID_ONLY_WHY: Record<NonNullable<ReturnType<typeof idOnlyReason>>, string> = {
  renamedTo: "a test with a near title is in the same file: probably renamed",
  movedTo: "cards for its symbol are in another file: probably moved",
  plannedUpdate: "the plan updates this element: probably renamed or moved",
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
  run: { staged: number; listed: number; rerun: string; shown: number; staleHeld?: readonly { id: string; file: string }[] }
): Record<string, unknown> {
  const held = acceptance.heldBack;
  // The call names the ones listed here, so it is complete as written; list: "candidateDeletes" reads the rest.
  const heldIds = held.slice(0, run.shown).map((d) => d.id);
  const takeCall = `call codebase_extract with ${run.rerun ? `${run.rerun}, ` : ""}acceptDeletes: [{ids: ${JSON.stringify(heldIds)}}]`;
  const unmatchedMessage = (i: number): string => {
    // A suggested delete held out because its file changed since the index was taken (#2603): said so, never "nothing to accept".
    const item = items[i];
    const itemFiles = new Set(item.files === undefined ? [] : Array.isArray(item.files) ? item.files : [item.files]);
    const heldForStale = (run.staleHeld ?? []).filter((d) => item.all || item.ids?.includes(d.id) || itemFiles.has(d.file));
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
      ? `Matched no delete it can take: the ${heldHere} its conditions hold for are likely renames or moves, which only an id takes (heldBack lists them).`
      : `Matched none of the ${run.listed} suggested delete(s): list: "candidateDeletes" lists them with their evidence and files.`;
  };
  return {
    staged: run.staged,
    items: items.map((_, i) => ({
      index: i,
      matched: acceptance.matched[i] ?? 0,
      ...(acceptance.unmatched.includes(i) ? { message: unmatchedMessage(i) } : {}),
    })),
    ...(acceptance.empty.length ? { problems: acceptance.empty.map((i) => ({ index: i, message: "names no condition: give evidence, files or ids, or all: true" })) } : {}),
    ...(acceptance.unmatched.length ? { matchedNothing: acceptance.unmatched } : {}),
    ...(held.length
      ? {
          heldBack: {
            count: held.length,
            message:
              `${held.length} suggested delete(s) these items' conditions hold for were left out: each is probably a rename or a move (why), so all, evidence and files never take it, only its id. ` +
              "Read the code: when the element's code was renamed or moved, update the element (model_update) instead of deleting it; when it is really gone, " +
              `${takeCall} stages ${heldIds.length === 1 ? "it" : held.length > heldIds.length ? `the ${heldIds.length} listed here` : "them"} as your decision` +
              `${held.length > heldIds.length ? ` (list: "candidateDeletes" lists the other ${held.length - heldIds.length})` : ""}.`,
            items: held.slice(0, run.shown).map((d) => {
              const why = idOnlyReason(d)!;
              const to = why === "renamedTo" ? d.renamedTo?.[0]?.symbol : why === "movedTo" ? d.movedTo?.[0]?.file ?? undefined : undefined;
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
  "Read the referencing or writing files, then model_add the elements you agree with and link the code and tests that access them; skip what is only named or is scratch space. What the reader could not see is in each candidate's check.";

/**
 * A list of the response at its default length: its true total, the items shown, and, when it is
 * shortened, the call that returns the rest (`list: <name>`, which reads the run's record).
 */
function capped<T>(items: T[], limit = MAX_LISTED, name?: RunListName) {
  // A list shown with no items (the compact answer, a response held to its budget) says the call that lists them all, not "the rest" from offset 0 (#2433).
  return pageOf(items, limit, 0, name ? (next) => (next === 0 ? listAllCall(name, items.length) : listCall(name, next)) : undefined);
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
  /** Nothing fitted: even this, the smallest response, is over the budget. */
  overBudget?: true;
}

type CardPage = ReturnType<typeof page<UndecidedCard>>;

/** How many items the other lists show, largest first, when they alone would fill the budget. */
const LIST_LIMITS = [MAX_LISTED, 20, 5, 1, 0];

/** The paging call that continues after a page cut to its first `shown` cards. */
function cutInstruction(p: CardPage, shown: number, prefix = ""): string {
  const next = (p.page - 1) * p.pageSize + shown;
  return (
    `call codebase_extract with ${prefix}page: ${Math.floor(next / shown) + 1} and pageSize: ${shown}` +
    `${next % shown ? " (its first cards may repeat ones you have)" : ""}`
  );
}

/** The card fields of an answer's undecided section: a card's own notes stay when the answer's reading notes are left out. */
const CARD_FIELDS = new Set(["items", "byFolder", "byFile", "candidateLists"]);

/**
 * The staged elements that sit beside one of their type in the same file, each set of neighbours said once (#2589): elements
 * beside the same ones are listed together, five groups at most, and a group names its first three neighbours and counts the rest.
 */
export function besideWarning(adds: ReadonlyArray<{ id: string; sameFile?: ReadonlyArray<{ id: string }> }>): string {
  const groups = new Map<string, { ids: string[]; beside: string[] }>();
  for (const a of adds) {
    const beside = (a.sameFile ?? []).map((n) => n.id);
    const key = beside.join("\n");
    const group = groups.get(key) ?? groups.set(key, { ids: [], beside }).get(key)!;
    group.ids.push(a.id);
  }
  const all = [...groups.values()];
  const named = (ids: string[], at: number) => (ids.length > at ? `${ids.slice(0, at).join(", ")} and ${ids.length - at} more` : ids.join(", "));
  return (
    all
      .slice(0, 5)
      .map((g) => `${named(g.ids, 5)} (beside ${named(g.beside, 3)})`)
      .join("; ") + (all.length > 5 ? `; and ${all.length - 5} more set(s) of neighbours` : "")
  );
}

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
 * shortened (`listLimit`), the cards shortened, then compact, and last the page is cut short (`shown`, with `readOn`).
 * When even one compact card and empty lists don't fit, the smallest response is returned with `overBudget`.
 * `render` builds the whole response from the page's cards and how it fitted them.
 */
function fitCards(
  cards: UndecidedCard[],
  p: CardPage,
  render: (items: Array<Partial<UndecidedCard>>, fit: PageFit) => Record<string, unknown>,
  /** What the paging call needs before `page` to read the same cards (`view: {...}, `). */
  prefix = "",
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
  let last: { draw: typeof render; lists: PageFit } = { draw: render, lists: {} };
  const smallest = (): Record<string, unknown> => {
    const smallestFit: PageFit = {
      ...last.lists,
      // The smallest answer shows no list items at all: a list's items are a sample, the card is what is asked for.
      listLimit: 0,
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
      if (fitted(draw([], candidate), true)) {
        lists = candidate;
        break;
      }
    }
    // The reading notes go before any list is shortened.
    if (!lists || (lists.listLimit !== undefined && !lastLevel)) {
      last = { draw, lists: lists ?? { listLimit: 0 } };
      continue;
    }
    last = { draw, lists };
    let result: Record<string, unknown> | undefined;
    if (!options.compact) {
      result = fitted(draw(cards, lists));
      if (result) return result;
    }
    for (const detail of options.compact ? (["compact"] as const) : (["shortened", "compact"] as const)) {
      result = fitted(
        draw(
          cards.map((c) => cardAt(c, detail)),
          { ...lists, detail, note: PAGE_NOTES[detail] }
        )
      );
      if (result) return result;
    }
    // Cards are cut only once the notes are out too.
    if (!lastLevel) continue;
    for (let shown = compact.length - 1; shown >= 1; shown--) {
      result = fitted(draw(compact.slice(0, shown), { ...lists, detail: "compact", note: PAGE_NOTES.compact, shown, readOn: cutInstruction(p, shown, prefix) }));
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
 */
function shortNext(steps: string[], all: boolean): string[] {
  if (all || steps.length <= 1) return steps;
  const calls = steps.filter((s) => !STATUS_STEP.test(s));
  const first = calls[0] ?? steps[0];
  const left = steps.length - 1;
  return [first, `${left} more step(s) follow this one (what to check, and how the changeset stands): call codebase_extract again with the same arguments and detail: "full" to list them.`];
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
export function compactRangeRead(coverage: RangeCoverage): Pick<RangeCoverage, "read" | "notRead"> {
  return shortRangeRead(coverage, COMPACT_ATTENTION);
}

/** The files read and not read, at most `limit` of each list: every total whole, a shortened list with the call for the rest. */
function shortRangeRead({ read, notRead }: Pick<RangeCoverage, "read" | "notRead">, limit: number): Pick<RangeCoverage, "read" | "notRead"> {
  return {
    ...(read ? { read: someFiles(read, limit) } : {}),
    ...(notRead ? { notRead: Object.fromEntries(Object.entries(notRead).map(([reason, list]) => [reason, someFiles<unknown>(list, limit)])) as RangeCoverage["notRead"] } : {}),
  };
}

/** A file list's first `limit` files, its total whole and the call for the rest: what an answer keeps of it. */
function someFiles<T>(list: RangeFileList<T>, limit = COMPACT_ATTENTION): RangeFileList<T> & { filesNotListed?: number; more?: string } {
  const files = list.files.slice(0, limit);
  const left = list.total - files.length;
  return {
    total: list.total,
    files,
    // The note says what the flags on a file mean (cbmignored, modelElements): it stays with the list a compact answer keeps.
    ...(list.note ? { note: list.note } : {}),
    ...(left > 0 ? { filesNotListed: left, more: `${left} more: call codebase_extract with list: "rangeFiles".` } : {}),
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
  const { items: _i, byFolder: _d, byFile: _f, candidateLists: _c, requiredAttributes: _r, groups: _g, ...counts } = undecided;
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
        ? `${left} card(s) are left undecided and are not listed in a compact answer: call codebase_extract with view: {} (and page) to read them, or detail: "full" for the whole report.`
        : "No card is left undecided.",
    },
  });
}

/**
 * A compact answer held to the compact budget (#2612): folded to its counts and list calls when a range is large enough to push it over, and
 * said so when even that is not enough (overBudget), as a page of cards says it.
 */
function foldedCompact(answer: Record<string, unknown>): Record<string, unknown> {
  const folded = foldForSize(answer, RESPONSE_BUDGET_BYTES);
  return Buffer.byteLength(compactJson(folded), "utf-8") <= RESPONSE_BUDGET_BYTES
    ? folded
    : { ...folded, overBudget: `Even folded, this compact answer is over about ${RESPONSE_BUDGET_BYTES / 1024} KB: read a section at a time with list or view.` };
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
    notInFull: true,
    fold: (answer) => {
      const scope = answer.scope as Pick<RangeCoverage, "read" | "notRead"> | undefined;
      const lists = [scope?.read, ...Object.values(scope?.notRead ?? {})];
      if (!lists.some((list) => (list?.files.length ?? 0) > COMPACT_ATTENTION)) return undefined;
      return { ...answer, scope: { ...scope, ...shortRangeRead(scope!, COMPACT_ATTENTION) } };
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
    // The reading guide of a run: its first lines, which say how to start, and the rest one detail: "full" call away. The last fold, for an answer nothing else brings under.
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
];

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
  const folded: string[] = [];
  for (const { name, fold, light, notInFull } of SIZE_FOLDS) {
    if ((only.light && !light) || (only.full && notInFull)) continue;
    const next = fold(current);
    if (!next) continue;
    current = next;
    folded.push(name);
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

/** What a paging call names before `page` to read the same cards: the view, the layout and a compact detail (`view: {...}, groupBy: "file", `). */
function viewCallArgs(args: Pick<CodebaseExtractArgs, "view" | "groupBy" | "groupDepth" | "detail">): string {
  return (
    `${args.view ? `view: ${JSON.stringify(args.view)}, ` : ""}${args.groupBy ? `groupBy: "${args.groupBy}", ` : ""}` +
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
  requestedPageSize: number,
  extra: Record<string, unknown> = {},
  layout: PageLayout = {}
): Record<string, unknown> {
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
  return {
    ...p,
    items: groups ? undefined : shared.items,
    ...(groups ? { [layout.groupBy === "file" ? "byFile" : "byFolder"]: groups } : {}),
    ...(shared.candidateLists ? { candidateLists: shared.candidateLists } : {}),
    ...once.shared,
    ...(Object.keys(once.shared).length ? { sharedFieldsNote: SHARED_FIELDS_NOTE } : {}),
    ...(Object.keys(requiredAttributes).length > 0 ? { requiredAttributes } : {}),
    ...extra,
    ...(requestedPageSize > p.pageSize ? { pageSizeCapped: `pageSize ${requestedPageSize} was capped at ${p.pageSize}; use page: 2 and on for more.` } : {}),
    ...(fit.detail ? { detail: fit.detail, detailNote: `${fit.note} A smaller pageSize gives full cards.` } : {}),
    ...(fit.shown !== undefined
      ? { cut: `This page was cut to its first ${fit.shown} of ${p.items.length} cards to keep the response small. For the rest, ${fit.readOn}.` }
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
function suggestedLinkItem(r: PlannedRelationship, conflicts?: ReadonlyMap<string, SuggestedLinkConflict>) {
  const conflict = conflicts?.get(linkKey(r));
  return {
    key: linkKey(r),
    source: r.source,
    predicate: r.predicate,
    target: r.target,
    suggested: true as const,
    by: `edge:${linkEdge(r)}`,
    ...(r.evidence ? { evidence: r.evidence } : {}),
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

/**
 * What a call recorded, as counts (#1182): the decisions the caller asked for are counted, not
 * echoed; the ones this tool inferred (an element or relationship it staged that was unstaged) are
 * listed, since nobody sent them. `verbose` lists every one.
 */
function recordedSummary<T extends { how: "rejected" | "unstaged" }>(recorded: T[], verbose: boolean | undefined) {
  const inferred = recorded.filter((r) => r.how === "unstaged");
  const listed = verbose ? recorded : inferred;
  return {
    total: recorded.length,
    rejected: recorded.length - inferred.length,
    unstaged: inferred.length,
    // Never shortened: an inferred decision is one nobody sent, so each is shown.
    ...(listed.length ? { items: listed } : {}),
    ...(!verbose && recorded.length > inferred.length ? { note: "The rejected ones are counted, not listed; verbose: true lists every one." } : {}),
  };
}

function notElementsResult(
  decisions: DecisionsFile,
  skipped: number,
  recorded: Array<{ symbol: string; file: string | null; how: NotElementDecision["how"] }>,
  cleared: number,
  _listLimit = MAX_LISTED,
  verbose?: boolean
) {
  const total = Object.keys(decisions.notElements).length;
  if (!total && !skipped && !recorded.length && !cleared) return {};
  return {
    notElements: {
      total,
      skipped,
      ...(recorded.length ? { recorded: recordedSummary(recorded, verbose) } : {}),
      ...(cleared ? { cleared } : {}),
      note: 'Symbols decided not to be elements (rejected, or unstaged after this tool staged them). Runs leave them out; clearRejected forgets them; list: "notElements" lists them.',
    },
  };
}

/** Verify mode, the card step: stage cards as the code names them, never as the plan does. */
function verifyCardStep(undecidedPages: number, readOn?: string, grouped = false): string {
  return (
    "Read the diff and the code, then decide the cards: accept the suggestions you agree with in bulk (decide with as: \"suggestion\"), and stage the other element cards with model_add, named after the card's symbol (the card's name when it has one), never the plan's element, and never copy plan elements here: " +
    'a layer and type from its candidates (or the undecided.candidateLists entry its candidateList names) or hint, sourceFile = file, sourceSymbol = symbol, sourceProvenance: "extracted". ' +
    `Cards are only the declarations the index reports: read the diff for changes no card shows (an entry point, a file-based route, a configuration file) and stage what the code shows (sourceProvenance: "manual"). ` +
    `Ask the user about cards you can't place, in one short list. ${readFurther(undecidedPages, readOn, grouped)}`
  );
}

/** Verify mode, after verify: the plan lands, not the as-built changeset. */
/** What a decision that beat a kept none rule says: the cards it took from the rule (#1896), the first few named. */
function overrodeNoneNote(o: { by: string; cards: string[] } | undefined): string | null {
  if (!o?.cards.length) return null;
  const shown = o.cards.slice(0, 10).join(", ");
  return (
    `${o.cards.length} card(s) the kept none rule '${o.by}' covers were decided by this item instead (an explicit decision on named cards or files beats a kept none rule): ${shown}` +
    `${o.cards.length > 10 ? `, and ${o.cards.length - 10} more` : ""}. The rule still holds every other card it covers.`
  );
}

function verifyLandStep(plan: { id: string; name: string }, why = "", resume = true): string {
  return (
    `After verify, the plan '${plan.name}' lands (changeset_commit when the user asks), not this changeset: discard this one or keep it as a record. ` +
    `Landing it first drifts the plan's base, so the plan would need force.` +
    (resume ? ` Call changeset_activate with "${plan.id}" to resume the plan${why}.` : "")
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
  if (outcome.kind === "failed") return hunks(`detect_changes failed: ${outcome.error}`);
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
 * Verify mode with nothing to stage or decide: no as-built changeset exists, so the plan is
 * verified against the model, with extraction's blind spots applied.
 */
function verifyNothingSteps(plan: { id: string; name: string }, since: string, unread: boolean): string[] {
  return [
    `${unread ? `Nothing this run read of the range since ${since} differs from the model (scope.notRead names the files it read nothing from: read their diffs)` : `Nothing in the range since ${since} is observable to extraction or differs from the model`}, so no as-built changeset was created: there is none to verify against. '${plan.name}' is still active.`,
    `Call changeset_verify with changeset: "${plan.id}" and against: {base: true, extracted: true}: it compares the plan with the model, and what extraction can't see is unverifiable rather than missing.`,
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

function untouchedStep(untouched: number): string {
  return (
    `The cards are the symbols the range changed. ${untouched} more symbol(s) in the changed files have no element and were not touched by the range: ` +
    "they are counted (undecided.untouched), not listed, and rules that name a type did not stage them. view: {changed: false} lists them."
  );
}

function coverageStep(c: { total: number; staged: number; candidates: number; none: number }): string {
  return (
    `Of the ${c.total} element(s) the plan adds that code can show, the as-built side has ${c.staged}: ${c.candidates} have candidate cards and ${c.none} have none (planCoverage). ` +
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
      `${s.deletes} element(s) are suggested for deletion (candidateDeletes): the index no longer finds their code. Confirm in the code (a moved or renamed file is not a deletion), ` +
        `then ${s.rerun} and acceptDeletes: [{evidence: "file-deleted"}] (also files, ids, all: true).`
    );
  }
  return steps;
}

/** Why a since run's candidate deletes and codebase_verify's drift can differ: the run judges only the files the range changed. */
function outsideRangeStep(count: number, since: string): string {
  return (
    `${count} modelled element(s) are sourced to files the range since ${since} did not change. A range run judges only the code it changed, so none of them is a candidate delete here, and that is not a finding that they are in step: ` +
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
    const r = spawnSync("git", ["-c", "core.quotepath=false", "diff", "--name-only", "-z", "--relative", "--no-renames", from, to], { cwd: dir, stdio: "pipe", encoding: "utf-8", timeout: 10_000 });
    return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : undefined;
  } catch {
    return undefined;
  }
}

/** A decided card of an extended reconcile that the new commits changed, with its earlier decision (#2525). */
interface ChangedDecidedCard {
  cardId: string;
  file: string | null;
  symbol: string;
  decision: "staged" | "not-an-element" | "decided";
  element?: string;
  reason?: string;
}

/** The decided cards of `run` (out of the pile, staged, or not an element) whose files are in `changed` (the extension's new commits). */
export function decidedCardsChanged(
  changed: string[] | undefined,
  run: Pick<StoredCards, "earlierCards" | "staged" | "cards"> | null | undefined,
  notElements: Record<string, { reason: string }>
): ChangedDecidedCard[] | undefined {
  if (!changed) return undefined;
  const files = new Set(changed.map(normFile));
  const earlier = new Set((run?.earlierCards ?? []).map((c) => c.cardId));
  const out: ChangedDecidedCard[] = [];
  const seen = new Set<string>();
  // A card is decided once it left the pile (earlierCards), or while a decision stands for it: staged, or not an element.
  for (const card of [...(run?.earlierCards ?? []), ...(run?.cards ?? [])]) {
    if (seen.has(card.cardId) || !card.file || !files.has(normFile(card.file))) continue;
    seen.add(card.cardId);
    const key = decisionKey(card.file, card.symbol);
    const staged = run?.staged?.find((st) => decisionKey(st.file, st.symbol) === key);
    const rejected = notElements[key];
    if (!staged && !rejected && !earlier.has(card.cardId)) continue;
    out.push({
      cardId: card.cardId,
      file: card.file,
      symbol: card.symbol,
      ...(staged ? { decision: "staged" as const, element: staged.id } : rejected ? { decision: "not-an-element" as const, reason: rejected.reason } : { decision: "decided" as const }),
    });
  }
  return out;
}

/** The `extended` answer of a reconcile run extended to a newer head (#2525). */
function extendedAnswer(extension: { since: string; from: string; to: string }, changedDecided: ChangedDecidedCard[] | undefined): Record<string, unknown> {
  const listed = changedDecided?.slice(0, 20);
  return {
    since: extension.since,
    from: extension.from.slice(0, 7),
    to: extension.to.slice(0, 7),
    note:
      `This reconcile was read at ${extension.from.slice(0, 7)} and the code is now at ${extension.to.slice(0, 7)}, so the run was extended (since: ${extension.since} is inside its range): ` +
      "it re-read its own since up to the current head, its new cards are undecided as usual, and its landing stamps the newest head it read. " +
      (changedDecided === undefined
        ? "The files the new commits changed could not be read, so check the decided cards against them."
        : changedDecided.length
          ? `The new commits changed the files of ${changedDecided.length} card(s) decided before: each is listed with its decision, still decided. Read their code again; confirm the decisions in bulk if they hold, or change them.`
          : "The new commits changed no decided card's file."),
    ...(changedDecided?.length ? { changedDecided: { total: changedDecided.length, cards: listed } } : {}),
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
  const git = (args: string[]) => spawnSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf-8", timeout: 10_000 });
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
    ? `This page was cut to keep the response small: for the cards after it, ${readOn}, and page on with that pageSize.`
    : `Read further pages with page: 2 and on (${undecidedPages} in all).`;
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
            ...(r.staged + r.notElements + (r.updated ?? 0) === 0 ? { decidedNothing: true } : {}),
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
  plan: Pick<ElementPlan, "candidateDeletes" | "sketchesToCheck" | "outsideRange" | "retyped">,
  changedCards = 0,
  since?: string,
  readOn?: string,
  grouped = false,
  /** A plan was named in the call, so the as-built changeset was not made active (#1352). */
  leftActive = false,
  /** With a plan named: the changeset still active after the call (#1761), null when none. */
  stillActive?: { id: string; name: string } | null
): string[] {
  const steps = [
    leftActive
      ? `The as-built changeset '${changeset.name}' was staged into without becoming active: the plan was named, so the active changeset is as you left it` +
        `${stillActive ? `: '${stillActive.name}' (${stillActive.id}) is still active` : ": none is active"}. ` +
        `model_add, model_update, model_delete and relationship_add stage into the active changeset: call changeset_activate with "${changeset.id}" to stage by hand into this one, and activate yours again after. Nothing reaches the base model until the user lands it.`
      : `The as-built changeset '${changeset.name}' is active: model_add, model_update, model_delete and relationship_add stage into it. Nothing reaches the base model until the user lands it.`,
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
        "reference-never-matched means the element's reference was wrong before the range: the range removed nothing, so fix or delete the element without blaming the range."
    );
  }
  if (plan.sketchesToCheck.length) steps.push(sketchesToCheckStep(plan.sketchesToCheck.length));
  if (since && plan.outsideRange > 0) steps.push(outsideRangeStep(plan.outsideRange, since));
  if (plan.retyped.length) {
    steps.push("retyped lists elements whose type a rule now suggests differently. Leave them unless you read the code and the suggestion is right; changing a type means adding the new element and deleting the old.");
  }
  if (verify) {
    steps.push(
      `Then call changeset_verify with changeset: "${previous!.id}" and against: {changeset: "${changeset.id}"}.`,
      verifyLandStep(previous!, "", !leftActive)
    );
    return steps;
  }
  steps.push(
    "Cards are only the declarations the index reports: read the code for what none shows (entry points, file-based routes, configuration, schemas held in constants) and model_add it with its sourceFile, then say what you checked, added and couldn't settle."
  );
  steps.push("Call changeset_brief to see what the changeset covers and its gaps, then review_open and give the user the link.");
  if (previous) {
    steps.push(
      `'${previous.name}' was active before this call. To check it against this build, call changeset_verify with changeset: "${previous.id}" and against: {changeset: "${changeset.id}"}. Call changeset_activate with "${previous.id}" to resume it.`
    );
  } else {
    steps.push("The user lands the changeset with changeset_commit when they ask, or in the viewer.");
  }
  return steps;
}

/**
 * Next steps for a run that staged nothing but left cards or candidate deletes: no changeset was
 * made, so the agent makes one before staging anything for them.
 */
function pendingSteps(
  name: string,
  active: { id: string; name: string } | null,
  undecidedPages: number,
  plan: Pick<ElementPlan, "candidateDeletes" | "sketchesToCheck" | "outsideRange">,
  changedCards: number,
  since?: string,
  readOn?: string,
  grouped = false,
  /** The plan was named in the call: it need not be active, and the as-built changeset is staged into by name. */
  planNamed = false
): string[] {
  // A since run with a plan active is the verify workflow: the changeset to create is the
  // as-built side, and creating it deactivates the plan.
  const verify = !!since && !!active;
  const steps = [
    verify && planNamed
      ? `Nothing was staged, so no as-built changeset was created. Before you stage a card or delete a candidate, call codebase_extract again with changeset: "${name}", since: "${since}", plan: "${active!.name}" and intent ` +
        `(what the user confirmed it is for): it creates the as-built changeset for the plan, and the active changeset stays as it is.`
      : verify
      ? `Nothing was staged, so no as-built changeset was created and '${active!.name}' is still active. Before you stage a card or delete a candidate, call codebase_extract with ` +
        `${runCallArgs({ changeset: name, since })} and intent: "<what this extraction is for>": it makes the as-built changeset from this run's record and makes it active, ` +
        `so model_add and model_delete stage into it and not into the plan (changeset_create with name: "${name}" does the same with no intent).`
      : `Nothing was staged, so no changeset was created or activated. Before you model a card or delete a candidate, call codebase_extract again with ` +
        `${runCallArgs({ changeset: name, since })} and intent: "<what this extraction is for>": it creates that changeset with the extraction's purpose and makes it active, ` +
        `so model_add and model_delete stage into it. changeset_create with name: "${name}" does the same with no intent; without either they would ${active ? `stage into '${active.name}'` : "write the base model"}.`,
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
        "reference-never-matched means the element's reference was wrong before the range: the range removed nothing."
    );
  }
  if (plan.sketchesToCheck.length) steps.push(sketchesToCheckStep(plan.sketchesToCheck.length));
  if (since && plan.outsideRange > 0) steps.push(outsideRangeStep(plan.outsideRange, since));
  if (verify) {
    steps.push(
      `Then call changeset_verify with changeset: "${active!.id}" and against: {changeset: "${name}"}.`,
      verifyLandStep(active!, " (changeset_create deactivated it)", !planNamed),
      `If no card is an element and nothing is deleted, there is no as-built changeset to verify against: call changeset_verify with changeset: "${active!.id}" and against: {base: true, extracted: true} instead.`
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
    options.push(`${call(`layers: ["<layer>"]`)}${o.since ? `, since: "${o.since}"` : ""} for one layer at a time`);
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

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

/** Drop the cards files of changesets that are no longer staged. */
async function pruneCardFiles(projectRoot: string, manager: StagingAreaManager): Promise<void> {
  const dir = extractDir(projectRoot);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const staged = new Set((await manager.listMetadata()).filter((c) => c.status === "staged").map((c) => c.id));
  for (const entry of entries) {
    if (!entry.endsWith(".json") || KEEP_FILES.has(entry)) continue;
    const stored = await readJson<StoredCards>(path.join(dir, entry));
    if (!stored || !staged.has(stored.changesetId)) await rm(path.join(dir, entry), { force: true });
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
  const named = await manager.load(waiting.changesetName);
  if (named?.status !== "staged" || !named.id || existsSync(cardsPath(projectRoot, named.id))) return;
  const record: StoredCards = {
    changesetId: named.id,
    changesetName: named.name,
    gitHead: waiting.gitHead,
    since: waiting.since ?? null,
    ...(waiting.base ? { base: waiting.base } : {}),
    layers: waiting.layers ?? null,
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
  record: Pick<StoredCards, "since" | "gitHead" | "previousActive" | "purpose" | "verifies">
): Promise<void> {
  if (changeset.purpose && EXTRACTION_PURPOSES.has(changeset.purpose)) {
    // A re-run read the code at a newer head: the record says so, as an extended reconcile's does (#2551).
    const scope = changeset.scope;
    if (scope?.since && record.gitHead && scope.since === record.since && scope.codeCommit !== record.gitHead) {
      const declaration = { purpose: changeset.purpose, ...(changeset.verifies ? { verifies: changeset.verifies } : {}), scope: { ...scope, codeCommit: record.gitHead } };
      await manager.declarePurpose(changeset.id!, declaration);
      Object.assign(changeset, { scope: declaration.scope });
    }
    return;
  }
  const declared = record.purpose && EXTRACTION_PURPOSES.has(record.purpose) ? readPurpose({ purpose: record.purpose, verifies: record.verifies, scope: record.since ? { since: record.since, codeCommit: record.gitHead } : undefined }) : undefined;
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

/** The purposes of the changesets codebase_extract stages. */
const EXTRACTION_PURPOSES = new Set<ChangesetPurpose>(["bootstrap", "reconcile", "verification"]);

/**
 * How a run that staged nothing gets a changeset to stage into (#2050): the as-built changeset is made by this tool, or by changeset_create
 * with the run's name (the waiting cards give it the run's purpose). A plan the agent already has is never that changeset: it is `plan`.
 */
function nextStepToStage(name: string, since?: string | null): string {
  return (
    `call codebase_extract again with ${runCallArgs({ changeset: name, since })} and intent: "<what this extraction is for>": it makes the as-built changeset with the run's purpose, keeps these cards for it and makes it active; ` +
    `or changeset_create with name: "${name}" does the same with no intent. A plan you already have goes in plan, with since, never in changeset: it is the other side of the comparison and its purpose is never changed.`
  );
}

/** What codebase_extract adds to the shared stale-base warning: its next call is a new run. */
const NEW_RUN_NOTE = "a new run, so its default changeset name is made from that base";

/**
 * The `pending` line of a read that finds a run's record but no changeset (the run staged nothing). A run that left no cards, links
 * or updates says so in one line: nothing was staged, no changeset was made, and its lists are empty (#2054).
 */
function noChangesetYet(name: string, record?: Pick<StoredCards, "cards" | "lists" | "since">): string {
  // The account of the range's files is no list of things to decide: a run that left only that left nothing.
  const lists = Object.keys(record?.lists ?? {});
  if (record && !record.cards.length && !lists.some((list) => list !== "rangeFiles")) {
    return `The run '${name}' staged nothing and left nothing to decide, so no changeset was made and every ${lists.length ? "other list than rangeFiles" : "list of it"} is empty (total 0). Next: ${nextStepToStage(name, record.since)}`;
  }
  return `No changeset yet: the run that read these cards staged nothing. Next: ${nextStepToStage(name, record?.since)}`;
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
            `The last run that staged nothing was '${record.changesetName}' (read at ${record.gitHead.slice(0, 7)}): a view or list makes the changeset only under that run's name, so call codebase_extract with changeset: "${record.changesetName}", the intent and the same view or list`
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

/** The id of the active changeset when the call's `plan` names it (by name or id), else null: the plan is never the as-built side (#1907). */
function namedPlanId(plan: string | undefined, active: Changeset): string | null {
  return plan && (plan === active.id || plan === active.name) ? active.id! : null;
}

/**
 * Whether a staged changeset is an as-built record codebase_extract may stage a decide call into when none is named (#1907): one that
 * holds an extraction (its run's record, an extraction purpose, or the description codebase_extract writes), or one still empty that
 * says it is the as-built side (as-built in its name or description). A plan, or an empty changeset that doesn't say, is not.
 */
async function isAsBuiltRecord(projectRoot: string, changeset: Changeset): Promise<boolean> {
  if (changeset.purpose && EXTRACTION_PURPOSES.has(changeset.purpose)) return true;
  if (existsSync(cardsPath(projectRoot, changeset.id!))) return true;
  if ((await extractionOrigin(projectRoot, changeset)).asBuilt) return true;
  return (changeset.changes?.length ?? 0) === 0 && /as[-\s]?built/i.test(`${changeset.name} ${changeset.description ?? ""}`);
}

/** The staged changesets with an extraction run at this commit. */
async function runsAt(projectRoot: string, manager: StagingAreaManager, head: string): Promise<Changeset[]> {
  let entries: string[];
  try {
    entries = await readdir(extractDir(projectRoot));
  } catch {
    return [];
  }
  const out: Changeset[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json") || KEEP_FILES.has(entry)) continue;
    const stored = await readJson<StoredCards>(path.join(extractDir(projectRoot), entry));
    if (!stored || stored.pending || stored.gitHead !== head || !stored.changesetId) continue;
    const changeset = await manager.load(stored.changesetId);
    if (changeset?.status === "staged") out.push(changeset);
  }
  return out;
}

/** The decisions as read: both kinds present. */
type Decisions = DecisionsFile & { notRelationships: Record<string, NotRelationshipDecision> };

async function readDecisions(projectRoot: string): Promise<Decisions> {
  const { text } = await readDecisionsText(projectRoot);
  let stored: DecisionsFile | null = null;
  try {
    stored = text === null ? null : (JSON.parse(text) as DecisionsFile);
  } catch {
    stored = null;
  }
  return {
    version: 1,
    notElements: stored?.notElements && typeof stored.notElements === "object" ? stored.notElements : {},
    notRelationships: stored?.notRelationships && typeof stored.notRelationships === "object" ? stored.notRelationships : {},
  };
}

async function writeDecisions(projectRoot: string, decisions: DecisionsFile): Promise<void> {
  const { notRelationships, ...rest } = decisions;
  const out: DecisionsFile = { ...rest, ...(notRelationships && Object.keys(notRelationships).length ? { notRelationships } : {}) };
  await writeDecisionsText(projectRoot, JSON.stringify(out, null, 2));
}

/**
 * Drops `unstaged` relationship decisions whose end is known to be gone: their changeset landed (so
 * both ends were in the base model then, as recording requires them live), and an end is now in
 * neither the base model (as on disk now: the caller passes loadModel's, reread after a landing
 * made outside this process) nor any staged changeset's adds (one may stage it again). A `rejected`
 * decision is never dropped: it lasts until clearRejected. Nor is one whose changeset is still
 * staged (an end unstaged and staged again keeps it) or a cross-model end (`@model/…`). Returns how
 * many went.
 */
async function pruneOrphanedRelationshipDecisions(
  decisions: Decisions,
  model: Model,
  changesets: () => Promise<Changeset[]>,
  landedIds: Set<string | undefined>
): Promise<number> {
  const candidates = Object.entries(decisions.notRelationships).filter(
    ([, d]) => d.how === "unstaged" && !!d.changesetId && landedIds.has(d.changesetId)
  );
  if (!candidates.length) return 0;
  const known = new Set<string>();
  const base = await ChangesetGraph.build(model, emptyChangeset());
  for (const e of base.elements.values()) {
    known.add(e.id);
    if (e.uuid) known.add(e.uuid);
  }
  for (const c of await changesets()) {
    if (c.status !== "staged") continue;
    for (const change of c.changes ?? []) {
      if (change.type !== "add" && change.type !== "update") continue;
      known.add(change.elementId);
      for (const field of ["path", "id"] as const) {
        const value = change.after?.[field];
        if (typeof value === "string" && value) known.add(value);
      }
    }
  }
  const gone = (id: string) => !id.startsWith("@") && !known.has(id);
  let dropped = 0;
  for (const [key, d] of candidates) {
    if (gone(d.source) || gone(d.target)) {
      delete decisions.notRelationships[key];
      dropped++;
    }
  }
  return dropped;
}

/**
 * Relationships extraction staged into a changeset (its record's `stagedRelationships`) that the
 * changeset no longer stages: unstaged, or (when an end is gone with them) dropped with an element.
 * Returns the ones still staged and those unstaged while both ends are elements: a not-a-relationship
 * decision each. `live` says whether an element id is in the model as the changeset leaves it.
 */
function unstagedRelationships(
  record: StoredCards | null,
  changeset: Changeset | null,
  live: (id: string) => boolean
): { still: string[]; unstaged: Array<{ source: string; predicate: string; target: string; key: string }> } {
  const still: string[] = [];
  const unstaged: Array<{ source: string; predicate: string; target: string; key: string }> = [];
  if (!record?.stagedRelationships?.length || !changeset) return { still, unstaged };
  const staged = stagedRelationshipAdds(changeset);
  for (const key of record.stagedRelationships) {
    if (staged.has(key)) {
      still.push(key);
      continue;
    }
    const [source, predicate, target] = key.split("::");
    if (source && predicate && target && live(source) && live(target)) unstaged.push({ source, predicate, target, key });
  }
  return { still, unstaged };
}

/**
 * Elements extraction staged into a changeset (its record's `staged`) that the changeset no longer
 * adds, while neither the element nor any element naming its symbol is in the model as the
 * changeset leaves it: unstaged. `liveKey` says whether an element names a {@link decisionKey}.
 */
function unstagedElements(
  record: StoredCards | null,
  changeset: Changeset | null,
  live: (id: string) => boolean,
  liveKey: (key: string) => boolean
): StagedBySymbol[] {
  if (!record?.staged?.length || !changeset) return [];
  const added = new Set<string>();
  for (const c of changeset.changes ?? []) {
    if (c.type !== "add") continue;
    added.add(c.elementId);
    const p = c.after?.path;
    if (typeof p === "string" && p) added.add(p);
  }
  return record.staged.filter((st) => !added.has(st.id) && !live(st.id) && !liveKey(decisionKey(st.file, st.symbol)));
}

/**
 * Records, as `unstaged` decisions, the elements and relationships extraction staged into a
 * changeset that landed without them (an unstage with no run between it and the landing). Runs
 * before the landed changeset's record is pruned; the record loses its `staged` and
 * `stagedRelationships` once read, so a decision cleared later isn't recorded again. Returns what
 * it recorded.
 */
async function recordLandedUnstages(
  projectRoot: string,
  manager: StagingAreaManager,
  decisions: Decisions,
  live: (id: string) => boolean,
  liveKey: (key: string) => boolean
): Promise<{
  elements: Array<{ symbol: string; file: string | null; how: "unstaged" }>;
  relationships: Array<{ source: string; predicate: string; target: string; how: "unstaged" }>;
}> {
  const recorded: Array<{ source: string; predicate: string; target: string; how: "unstaged" }> = [];
  const recordedElements: Array<{ symbol: string; file: string | null; how: "unstaged" }> = [];
  const result = { elements: recordedElements, relationships: recorded };
  let entries: string[];
  try {
    entries = await readdir(extractDir(projectRoot));
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json") || KEEP_FILES.has(entry)) continue;
    const file = path.join(extractDir(projectRoot), entry);
    const record = await readJson<StoredCards>(file);
    if (!record || !record.changesetId || record.pending) continue;
    if (!record.stagedRelationships?.length && !record.staged?.length) continue;
    const landed = await manager.load(record.changesetId);
    if (landed?.status !== "committed") continue;
    for (const st of unstagedElements(record, landed, live, liveKey)) {
      const key = decisionKey(st.file, st.symbol);
      if (decisions.notElements[key]) continue;
      decisions.notElements[key] = {
        file: st.file,
        symbol: st.symbol,
        ...(st.label ? { label: st.label } : {}),
        reason: `${st.id} was staged by codebase_extract, unstaged, and '${landed.name}' landed without it`,
        how: "unstaged",
        changeset: landed.name,
        changesetId: landed.id!,
        at: new Date().toISOString(),
      };
      recordedElements.push({ symbol: st.symbol, file: st.file, how: "unstaged" });
    }
    for (const r of unstagedRelationships(record, landed, live).unstaged) {
      if (decisions.notRelationships[r.key]) continue;
      decisions.notRelationships[r.key] = {
        source: r.source,
        predicate: r.predicate,
        target: r.target,
        reason: `staged by codebase_extract, unstaged, and '${landed.name}' landed without it`,
        how: "unstaged",
        changeset: landed.name,
        changesetId: landed.id!,
        at: new Date().toISOString(),
      };
      recorded.push({ source: r.source, predicate: r.predicate, target: r.target, how: "unstaged" });
    }
    const { stagedRelationships: _read, staged: _readElements, ...rest } = record;
    await writeFile(file, JSON.stringify(rest), "utf-8");
  }
  return result;
}

/**
 * A piece of code a `reject` may name: a card of this extraction (this run's or an earlier one's),
 * a symbol it staged, or an element of its changeset that names code (staged now, or unstaged).
 */
interface Rejectable {
  file: string | null;
  symbol: string;
  label?: string;
  cardId?: string;
  qualifiedName?: string;
  elementId?: string;
}

/**
 * The code an extraction changeset's own extracted elements name: its staged adds, and the adds
 * unstaged from it. Only `extracted` provenance: an element someone wrote by hand (a planned one,
 * with a manual reference) is never a rejection target.
 */
function changesetRejectables(changeset: Changeset | null, graph: ChangesetGraph | null): Rejectable[] {
  const out: Rejectable[] = [];
  for (const e of graph?.elements.values() ?? []) {
    if (e.status !== "added" || e.sourceReference?.provenance !== "extracted") continue;
    for (const l of e.sourceReference.locations ?? []) {
      if (l.symbol) out.push({ file: normFile(l.file), symbol: l.symbol, elementId: e.id });
    }
  }
  for (const t of changeset?.unstaged ?? []) {
    if (t.rewritten || t.change.type !== "add") continue;
    const ref = stagedSourceReference(t.change.after as Record<string, unknown> | undefined);
    if (ref?.provenance !== "extracted") continue;
    for (const l of ref.locations ?? []) {
      if (l.symbol) out.push({ file: normFile(l.file), symbol: l.symbol, elementId: t.change.elementId });
    }
  }
  return out;
}

/**
 * The extracted elements this extraction staged (not the unstaged ones), one per symbol they name,
 * as cards a `reject` with `files` can match by file: the element id is the card id, which
 * `cardsToReject` reads as the element to unstage. Only adds that carry an origin, which codebase_extract
 * writes: an element the agent staged with model_add has none, and a files reject leaves it alone (#1461).
 */
function stagedExtractedCards(graph: ChangesetGraph | null, changeset: Changeset | null): UndecidedCard[] {
  const fromExtraction = new Set(
    ((changeset?.changes ?? []) as StagedChange[]).filter((c) => c.type === "add" && c.origin).map((c) => c.elementId)
  );
  const out: UndecidedCard[] = [];
  for (const e of graph?.elements.values() ?? []) {
    if (e.status !== "added" || e.sourceReference?.provenance !== "extracted" || !fromExtraction.has(e.id)) continue;
    for (const l of e.sourceReference.locations ?? []) {
      if (l.symbol) out.push({ cardId: e.id, file: normFile(l.file), symbol: l.symbol, label: e.name } as unknown as UndecidedCard);
    }
  }
  return out;
}

/**
 * The other live elements of the graph that name a symbol (`file#symbol`), besides the one a reject
 * names by id: rejecting an element by its id unstages that element only, and the symbol stays an
 * element's when another still names it (#1255: a planned sketch pointed at the test the duplicate
 * was staged for).
 */
function otherOwnersOfSymbol(graph: ChangesetGraph | null, key: string, exceptId: string): string[] {
  const owners: string[] = [];
  for (const e of graph?.elements.values() ?? []) {
    if (e.id === exceptId || e.status === "deleted") continue;
    if ((e.sourceReference?.locations ?? []).some((l) => l.symbol && decisionKey(normFile(l.file), l.symbol) === key)) owners.push(e.id);
  }
  return owners;
}

/**
 * What a `reject` names, one symbol per entry, and the entries it can't place ({@link RejectProblem}).
 * An entry may be a cardId (of the last run, or an earlier run's card the agent has modelled
 * since), an element id the extraction staged, or a symbol (bare, file#symbol or qualified name)
 * that only one of those has.
 */
function cardsToReject(
  stored: StoredCards | null,
  fromChangeset: Rejectable[],
  changesetName: string,
  refs: Array<{ card: string; reason: string; index: number }>
): { found: Array<{ file: string | null; symbol: string; label?: string; reason: string; index: number; elementId?: string }>; problems: RejectProblem[] } {
  const known: Rejectable[] = [
    ...(stored?.cards ?? []).map((c) => ({ file: c.file, symbol: c.symbol, label: c.label, cardId: c.cardId, qualifiedName: c.qualifiedName })),
    ...(stored?.earlierCards ?? []).map((c) => ({ file: c.file, symbol: c.symbol, label: c.label, cardId: c.cardId, qualifiedName: c.qualifiedName })),
    ...(stored?.staged ?? []).map((s) => ({ file: s.file, symbol: s.symbol, label: s.label, elementId: s.id })),
    ...fromChangeset,
  ];
  const found: Array<{ file: string | null; symbol: string; label?: string; reason: string; index: number; elementId?: string }> = [];
  const problems: RejectProblem[] = [];
  // The same symbol can be known several ways (a card, then the element staged for it).
  const distinctSymbols = (matches: Rejectable[]): Rejectable[] => {
    const bySymbol = new Map<string, Rejectable>();
    for (const m of matches) {
      const key = decisionKey(m.file, m.symbol);
      const seen = bySymbol.get(key);
      if (!seen || (!seen.label && m.label)) bySymbol.set(key, m);
    }
    return [...bySymbol.values()];
  };
  const noRun = !stored?.cards?.length && !stored?.earlierCards?.length;
  for (const ref of refs) {
    // An element id names the element: every symbol it names (one per source location).
    const ofElement = known.filter((k) => k.elementId === ref.card);
    if (ofElement.length) {
      for (const d of distinctSymbols(ofElement)) found.push({ file: d.file, symbol: d.symbol, label: d.label, reason: ref.reason, index: ref.index, elementId: ref.card });
      continue;
    }
    const byCard = known.filter((k) => k.cardId === ref.card);
    const matches = byCard.length
      ? byCard
      : known.filter((k) => namesCode(k, ref.card));
    const distinct = distinctSymbols(matches);
    if (distinct.length === 1) found.push({ file: distinct[0].file, symbol: distinct[0].symbol, label: distinct[0].label, reason: ref.reason, index: ref.index });
    else if (distinct.length > 1) {
      problems.push({
        index: ref.index,
        item: `card: ${ref.card}`,
        status: "ambiguous",
        message: `names more than one card: ${distinct.map((d) => d.cardId ?? `${d.file ?? ""}#${d.symbol}`).join(", ")}`,
      });
    } else if (parseRouteReference(ref.card)) {
      // A route has no card unless a run shows one: codebase_verify lists the routes in the code only, each as file#METHOD /path, and this
      // records that route as named (#2189). The agent's own decision, as a card named as file#symbol is.
      const route = parseRouteReference(ref.card)!;
      found.push({ file: normFile(route.file), symbol: route.symbol, label: "Route", reason: ref.reason, index: ref.index });
    } else if (noRun) {
      // No run in this worktree has shown cards: a card named as file#symbol is the agent's own decision, so it is recorded as named.
      const hash = ref.card.indexOf("#");
      if (hash > 0 && hash < ref.card.length - 1 && !/\s/.test(ref.card)) {
        found.push({ file: normFile(ref.card.slice(0, hash)), symbol: ref.card.slice(hash + 1), reason: ref.reason, index: ref.index });
      } else {
        problems.push({
          index: ref.index,
          item: `card: ${ref.card}`,
          status: "unknown",
          message:
            `no cards recorded for '${changesetName}' in this worktree to reject from: cards are kept per worktree, so a run in another checkout does not count. ` +
            "Run codebase_extract with since (the base commit) here first, or name the code as file#symbol.",
        });
      }
    } else {
      problems.push({ index: ref.index, item: `card: ${ref.card}`, status: "unknown", message: `not among the cards or staged symbols of '${changesetName}'` });
    }
  }
  return { found, problems };
}

/**
 * Drop decisions: all, or the element decisions whose key, symbol or file#symbol is listed and the
 * relationship decisions whose source::predicate::target is. Returns how many of each.
 */
function clearDecisions(decisions: Decisions, which: true | string[]): { elements: number; relationships: number } {
  let elements = 0;
  for (const [key, d] of Object.entries(decisions.notElements)) {
    if (which === true || which.some((w) => w === key || w === d.symbol || w === `${d.file ?? ""}#${d.symbol}`)) {
      delete decisions.notElements[key];
      elements++;
    }
  }
  let relationships = 0;
  for (const key of Object.keys(decisions.notRelationships)) {
    if (which === true || which.includes(key)) {
      delete decisions.notRelationships[key];
      relationships++;
    }
  }
  return { elements, relationships };
}

type RejectItem = NonNullable<CodebaseExtractArgs["reject"]>[number];
type RelationshipRef = { source: string; predicate: string; target: string };

/**
 * A `reject` item that was not applied: it is malformed, or names nothing this extraction has. The
 * other items of the call are still recorded (#1213).
 */
interface RejectProblem {
  /** The item's place in the call's `reject` list, from 0. */
  index: number;
  /** What the item named, as sent (`files: docs/**`). */
  item: string;
  status: "malformed" | "no-match" | "unknown" | "ambiguous" | "decided" | "waiting";
  message: string;
}

/**
 * A reject item's relationship (#2596): the object, or the key `source::predicate::target` that a suggested link, a recorded decision and
 * clearRejected carry. A string that is not three parts of that form is no relationship (undefined): the item is a problem naming both forms.
 */
export function relationshipRefOf(given: string | RelationshipRef): RelationshipRef | undefined {
  if (typeof given !== "string") return given;
  const [source, predicate, target, ...rest] = given.split("::").map((part) => part.trim());
  return source && predicate && target && !rest.length ? { source, predicate, target } : undefined;
}

/** A reject's items by what they name; an item that doesn't name exactly one of card, files and relationship is a problem. */
function splitRejects(items: RejectItem[]) {
  const cards: Array<{ card: string; reason: string; index: number }> = [];
  const files: FilesRef[] = [];
  const relationships: Array<{ relationship: RelationshipRef; reason: string; index: number }> = [];
  /** `files` plus `predicate`: every relationship with the predicate whose source is sourced in those files. */
  const groups: Array<{ files: string; predicate: string; reason: string; index: number }> = [];
  const problems: RejectProblem[] = [];
  items.forEach((item, index) => {
    if (item.predicate !== undefined) {
      if (item.files === undefined || item.card !== undefined || item.relationship !== undefined || item.except !== undefined || item.keep) {
        problems.push({ index, item: `predicate: ${item.predicate}`, status: "malformed", message: "predicate goes with files alone (no card, relationship, except or keep): files plus predicate rejects the relationships of that predicate staged now, in this worktree" });
      } else groups.push({ files: item.files, predicate: item.predicate, reason: item.reason, index });
      return;
    }
    const named = (["card", "files", "relationship"] as const).filter((k) => item[k] !== undefined);
    if (named.length !== 1) {
      problems.push({
        index,
        item: named.length ? named.join(" and ") : "(nothing)",
        status: "malformed",
        message: `names ${named.length ? named.join(" and ") : "none of card, files and relationship"}: each item names exactly one of them`,
      });
    } else if (item.except !== undefined && item.files === undefined) {
      problems.push({
        index,
        item: "card or relationship with except",
        status: "malformed",
        message: "except goes with files: it leaves cards out of a files item",
      });
    } else if (item.untouched !== undefined && item.files === undefined) {
      problems.push({
        index,
        item: "card or relationship with untouched",
        status: "malformed",
        message: "untouched goes with files: it says a files item also covers the symbols a since run's range did not touch",
      });
    } else if (item.keep && item.except?.length) {
      problems.push({
        index,
        item: `files: ${item.files}`,
        status: "malformed",
        message: "keep can't carry except: a kept rule covers its whole pattern. Keep a narrower pattern, or decide with a where",
      });
    } else if (item.card !== undefined) cards.push({ card: item.card, reason: item.reason, index });
    else if (item.files !== undefined) files.push({ files: item.files, reason: item.reason, index, ...(item.except ? { except: item.except } : {}), ...(item.untouched ? { untouched: true } : {}) });
    else {
      const relationship = relationshipRefOf(item.relationship!);
      if (relationship) relationships.push({ relationship, reason: item.reason, index });
      else {
        problems.push({
          index,
          item: `relationship: ${JSON.stringify(item.relationship)}`,
          status: "malformed",
          message: `is not a relationship: give ${RELATIONSHIP_FORMS}`,
        });
      }
    }
  });
  return { cards, files, relationships, groups, problems };
}

/** A `files` reject item: the pattern, and the cards it must leave out (`except`). */
type FilesRef = { files: string; reason: string; index: number; except?: string[]; untouched?: boolean };

/** Why a files reject leaves a card out: an element names it, the plan names it, this call's decide items decided it, except names it, or its file changed since the run (#2670). */
type FilesSkip = "modelled" | "planned" | "decided" | "staged" | "excepted" | "untouched" | "waiting";
type FilesSkipped = Partial<Record<FilesSkip, number>>;

/**
 * The one files reject (#1254, #1394): the cards given (the last run's, or the ones a run's decide
 * items left) in matching files, as card refs (the first reason wins for a card two patterns match),
 * less the cards it must leave out. `skip` says why a card is left out (an element or the plan names
 * it, or this call's decide items decided it); the item's `except` names more. Each left-out card is
 * counted under its reason. A pattern no card is in, or an `except` entry that names none of its
 * cards, is a problem: that item records nothing, so a typo never records the card it meant to keep,
 * and the other items still apply.
 */
function filesReject(
  cards: readonly UndecidedCard[],
  refs: FilesRef[],
  changesetName: string,
  skip: (card: UndecidedCard) => Exclude<FilesSkip, "excepted" | "untouched"> | null,
  /** Whether an `except` entry names a card this call's decide items already took: satisfied, not a typo (#1692). */
  namesDecided: (entry: string) => boolean = () => false,
  /**
   * Whether a card is a symbol a since run's range did not touch (#1648): the record holds those too,
   * and a files item leaves them alone unless it says `untouched`.
   */
  untouchedCard: (card: UndecidedCard) => boolean = () => false,
  /**
   * The code (`file#symbol` keys) of the staged element an `except` entry names by its id, in the extraction changeset or on the active plan, or null
   * when it names no such element (#1994): the entry is satisfied, and every card of that code is left out.
   */
  elementCode: (entry: string) => string[] | null = () => null
): { refs: Array<{ card: string; reason: string; index: number }>; problems: RejectProblem[]; skipped: Map<number, FilesSkipped>; waiting: Map<number, UndecidedCard[]> } {
  /** Per item, the cards it left out because their files changed since the run was read (#2670). */
  const waiting = new Map<number, UndecidedCard[]>();
  const out = new Map<string, { reason: string; index: number }>();
  const problems: RejectProblem[] = [];
  const skipped = new Map<number, FilesSkipped>();
  for (const ref of refs) {
    const match = filesMatcher(ref.files);
    const hits = cards.filter((c) => {
      const file = normFile(c.file);
      return !!file && match(file);
    });
    if (!hits.length) {
      problems.push({
        index: ref.index,
        item: `files: ${ref.files}`,
        status: "no-match",
        message: cards.length
          ? `no undecided card of '${changesetName}' is in '${ref.files}'`
          : `no cards of '${changesetName}' to reject from: no run in this worktree, and no preview at this commit and range, has shown cards. ` +
            "Run codebase_extract with since (the base commit) and no reject first (or with preview: true and no reject, to see the cards without staging), then reject",
      });
      continue;
    }
    const unmatched = (ref.except ?? []).filter((x) => !cardsNamed(hits, x).length && !namesDecided(x) && !elementCode(x));
    if (unmatched.length) {
      problems.push({
        index: ref.index,
        item: `files: ${ref.files}`,
        status: "no-match",
        message:
          `except names no card in '${ref.files}': ${unmatched.join(", ")}. Nothing was recorded for this item, so no card meant to be kept was taken; ` +
          "send it again with the cardId, symbol or file#symbol the cards list",
      });
      continue;
    }
    const exceptedCode = new Set((ref.except ?? []).flatMap((x) => elementCode(x) ?? []));
    const excepted = new Set([
      ...(ref.except ?? []).flatMap((x) => cardsNamed(hits, x).map((c) => c.cardId)),
      ...hits.filter((c) => exceptedCode.has(decisionKey(normFile(c.file), c.symbol))).map((c) => c.cardId),
    ]);
    const counts: FilesSkipped = {};
    for (const c of hits) {
      const why: FilesSkip | null = excepted.has(c.cardId)
        ? "excepted"
        : !ref.untouched && untouchedCard(c)
          ? "untouched"
          : skip(c);
      if (why) counts[why] = (counts[why] ?? 0) + 1;
      if (why === "waiting") waiting.set(ref.index, [...(waiting.get(ref.index) ?? []), c]);
      else if (why) continue;
      else if (!out.has(c.cardId)) out.set(c.cardId, { reason: ref.reason, index: ref.index });
    }
    if (Object.keys(counts).length) skipped.set(ref.index, counts);
  }
  return { refs: [...out].map(([card, { reason, index }]) => ({ card, reason, index })), problems, skipped, waiting };
}

/** A "not an element" decision for one symbol, as every path that records one writes it. */
function notElementRecord(
  card: { file: string | null; symbol: string; label?: string },
  reason: string,
  how: NotElementDecision["how"],
  changeset: { name: string; id?: string | null },
  at: string
): NotElementDecision {
  return {
    file: card.file,
    symbol: card.symbol,
    ...(card.label ? { label: card.label } : {}),
    reason,
    how,
    changeset: changeset.name,
    ...(changeset.id ? { changesetId: changeset.id } : {}),
    at,
  };
}

/**
 * Why a rejected card can't be kept as a rule, so it is recorded in this checkout instead (#1332):
 * a decision record's card (rules decide code symbols; decision records are planned apart), or a card
 * with no file (a rule on its symbol alone would hide that symbol in every file). Null when it can.
 */
function unkeepable(card: { file: string | null; label?: string }): string | null {
  if (card.label === "ADR") return "a decision record's card: a kept rule covers code symbols; a decision record is modelled apart, from what it states";
  if (!card.file) return "it has no file, and a rule on its symbol alone would match that symbol in every file";
  return null;
}

/** The `file#symbol` keys ({@link decisionKey}) the live elements of a graph name: code an element models. */
function modelledKeys(graph: ChangesetGraph, into = new Set<string>()): Set<string> {
  for (const e of graph.elements.values()) {
    if (e.status === "deleted") continue;
    for (const l of e.sourceReference?.locations ?? []) if (l.symbol) into.add(decisionKey(normFile(l.file), l.symbol));
  }
  return into;
}

/**
 * The code a plan's elements name, by {@link decisionKey}, with the planned element's id: the
 * source references of the elements it adds or updates.
 */
function plannedKeys(plan: Changeset | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of (plan?.changes ?? []) as StagedChange[]) {
    if ((c.type !== "add" && c.type !== "update") || !c.after) continue;
    const after = c.after as Record<string, unknown>;
    const id = typeof after.path === "string" && after.path ? after.path : c.elementId;
    for (const l of stagedSourceReference(after)?.locations ?? []) {
      if (!l.symbol || !l.file) continue;
      const key = decisionKey(normFile(l.file), l.symbol);
      if (!out.has(key)) out.set(key, id);
    }
  }
  return out;
}

/** A regular expression that matches exactly this text. */
function exactly(text: string): string {
  return `^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

/** A relationship with both ends as the graph names them (a UUID becomes its dotted id). */
function resolvedTriple(r: RelationshipRef, graph?: ChangesetGraph | null): RelationshipRef {
  return graph ? { source: graph.resolve(r.source), predicate: r.predicate, target: graph.resolve(r.target) } : r;
}

/** The relationship adds a changeset stages, by {@link relationshipKey}, ends resolved through `graph` when given. */
function stagedRelationshipAdds(changeset: Changeset | null, graph?: ChangesetGraph | null): Set<string> {
  const keys = new Set<string>();
  for (const c of (changeset?.changes ?? []) as StagedChange[]) {
    if (c.type !== "relationship-add") continue;
    const triple = stagedRelationshipTriple(c);
    if (triple) keys.add(relationshipKey(resolvedTriple(triple, graph)));
  }
  return keys;
}

/**
 * The relationships a reject names, each one extraction staged into this changeset (staged now or
 * unstaged since), one the changeset or the base model has, or one a decision already names; the
 * others are problems, so a mistyped one records nothing. Ends are resolved through the graph (a
 * UUID becomes its dotted id), so the decision is keyed as runs and unstaging key it.
 */
function relationshipsToReject(
  refs: Array<{ relationship: RelationshipRef; reason: string; index: number }>,
  stored: StoredCards | null,
  changeset: Changeset | null,
  graph: ChangesetGraph,
  decisions: Decisions,
  changesetName: string
): { found: Array<RelationshipRef & { key: string; reason: string; index: number }>; problems: RejectProblem[] } {
  const known = new Set([
    ...(stored?.stagedRelationships ?? []).map((k) => {
      const [source, predicate, target] = k.split("::");
      return source && predicate && target ? relationshipKey(resolvedTriple({ source, predicate, target }, graph)) : k;
    }),
    ...stagedRelationshipAdds(changeset, graph),
    // What the last run suggested: rejecting one is the agent's decision that it is not in the code.
    ...(stored?.suggestedLinks ?? []).map((l) => {
      const [source, predicate, target] = l.key.split("::");
      return source && predicate && target ? relationshipKey(resolvedTriple({ source, predicate, target }, graph)) : l.key;
    }),
  ]);
  for (const t of changeset?.unstaged ?? []) {
    if (t.change.type !== "relationship-add") continue;
    const triple = stagedRelationshipTriple(t.change as StagedChange);
    if (triple) known.add(relationshipKey(resolvedTriple(triple, graph)));
  }
  const found: Array<RelationshipRef & { key: string; reason: string; index: number }> = [];
  const problems: RejectProblem[] = [];
  for (const { relationship: given, reason, index } of refs) {
    const r = resolvedTriple(given, graph);
    const key = relationshipKey(r);
    // A link between two elements the model has is a decision the agent can record as wrong even when no run
    // staged or suggested it: codebase_verify lists tests links the code shows only by inference (#2178).
    const bothEnds = !!graph.getElement(r.source) && !!graph.getElement(r.target);
    if (known.has(key) || bothEnds || graph.getRelationship(r.source, r.predicate, r.target) || decisions.notRelationships[key]) {
      found.push({ source: r.source, predicate: r.predicate, target: r.target, key, reason, index });
    } else {
      problems.push({
        index,
        item: `relationship: ${key}`,
        status: "unknown",
        message: `not a relationship '${changesetName}' stages or staged, nor one between two elements the model has`,
      });
    }
  }
  return { found, problems };
}

/**
 * The live relationships with `predicate` whose source element names code in `files` (a path or
 * glob): a file's test links as a group (#1412).
 */
function relationshipsInFiles(graph: ChangesetGraph, files: string, predicate: string): RelationshipRef[] {
  const match = filesMatcher(files);
  const out: RelationshipRef[] = [];
  for (const r of graph.relationships()) {
    // Links the base model already has (wired by hand, or landed) are not extraction's to reject as a group.
    if (r.predicate !== predicate || r.status === "deleted" || r.status === "unchanged") continue;
    const source = graph.getElement(r.source);
    const hit = (source?.sourceReference?.locations ?? []).some((l) => typeof l.file === "string" && match(normFile(l.file) ?? ""));
    if (hit) out.push({ source: r.source, predicate: r.predicate, target: r.target });
  }
  return out;
}

/** The recorded not-a-relationship decisions as `list: "notRelationships"` lists them. */
function notRelationshipItems(decisions: Pick<Decisions, "notRelationships">) {
  return Object.entries(decisions.notRelationships).map(([key, d]) => ({ key, source: d.source, predicate: d.predicate, target: d.target, how: d.how, reason: d.reason, changeset: d.changeset, at: d.at }));
}

function notRelationshipsResult(
  decisions: Decisions,
  skipped: number,
  recorded: Array<RelationshipRef & { how: NotRelationshipDecision["how"] }>,
  cleared: number,
  _listLimit = MAX_LISTED,
  verbose?: boolean
) {
  const total = Object.keys(decisions.notRelationships).length;
  if (!total && !skipped && !recorded.length && !cleared) return {};
  return {
    notRelationships: {
      total,
      skipped,
      ...(recorded.length ? { recorded: recordedSummary(recorded, verbose) } : {}),
      ...(cleared ? { cleared } : {}),
      note: 'Relationships decided not to be in the code (rejected, or unstaged after this tool staged them). Runs don\'t stage them; clearRejected with source::predicate::target forgets one. list: "notRelationships" lists them with their reasons.',
    },
  };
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
  if (args.view !== undefined) return mayDecide || (args.page ?? 1) <= 1;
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
  return args.list !== undefined || (args.page ?? 1) > 1;
}

/** The arguments of the run call that reads the code as it is now (#2538): the run's changeset, since and layers, written as a call takes them. */
export function runCallArgs(run: { changeset?: string; since?: string | null; layers?: string[] | null }): string {
  return [
    ...(run.changeset ? [`changeset: "${run.changeset}"`] : []),
    ...(run.since ? [`since: "${run.since}"`] : []),
    ...(run.layers?.length ? [`layers: ${JSON.stringify(run.layers)}`] : []),
  ].join(", ");
}

/**
 * What a refused call is told about indexing (#1867, #1879, #2538): autoIndex is on by default, but a run and a first-page view index
 * first, so a preview or reject-only call that finds the index stale says why it didn't, and names the call that does, with this call's
 * own changeset, since and layers. (A list or later page is not refused: readsRecordOnly; nor is an index stale in only some files: #2603.)
 */
export function whyNotIndexedFirst(args: CodebaseExtractArgs): string {
  if (args.autoIndex === false) return "autoIndex: false was passed, so this call doesn't index first; drop it and a run indexes first.";
  const reads = args.preview === true ? "preview" : args.list !== undefined ? "list" : (args.page ?? 1) > 1 ? "page" : "reject or clearRejected";
  const own = runCallArgs({ changeset: args.changeset, since: args.since, layers: args.layers });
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
  const { storeReadError, storeCandidates, contentFolders, storeUnreadable, storeNotReached, unplacedWrites, apiClientCandidates, apiClientsNotRead, ...routes } = scans;
  return {
    ...NO_SCANS,
    ...(storeReadError ? { storeReadError } : {}),
    ...(has("data-store") ? { storeCandidates, contentFolders, storeUnreadable, storeNotReached, unplacedWrites } : {}),
    ...(has("api") ? routes : {}),
    ...(has("api", "application") ? { apiClientCandidates, apiClientsNotRead } : {}),
  };
}

type ExtractRun = SavedRun<ChangeDetection, RangeScans>;

/** The saved run a call plans from, and what changed since it was read. */
interface PlannedFrom {
  name: string;
  run: ExtractRun;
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

const withoutFileAtBase = ({ fileAtBase: _asked, ...changes }: CodeChangesResult) => changes;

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
  deps: CodebaseToolDeps;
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
    const named = await manager.load(args.changeset);
    if (named && named.status !== "staged") return null;
    own = named ? await readJson<StoredCards>(cardsPath(projectRoot, named.id!)) : null;
    if (!own && waiting?.pending && waiting.changesetName === (named?.name ?? args.changeset)) own = waiting;
  } else if (rejectsOnly) {
    // The active extraction, else the only one at this commit; the waiting cards when they are later.
    const runs = activeRecord ? [] : await atThisCommit();
    const extraction = activeRecord ?? (runs.length === 1 ? runs[0].record : null);
    own = extraction && waitingRun && extraction.createdAt < waitingRun.createdAt ? waitingRun : (extraction ?? waitingRun);
  } else if (decides) {
    // Only a decide item stages into the active as-built record when the call names no changeset (#1907).
    if (call.decideItems.length && active && activeRecord && active.id !== namedPlanId(args.plan, active) && sameSince(activeRecord)) own = activeRecord;
    // Else it goes to the changeset named for its range, when a run at this commit made it.
    else own = (await atThisCommit()).find((r) => r.name.startsWith("extract-") && sameSince(r.record))?.record ?? (waitingRun && sameSince(waitingRun) ? waitingRun : null);
  }

  const analyzerNow = async (run: ExtractRun) => {
    const now = await readIndexFreshness(projectRoot, run.index.analyzer, codebaseRoot, deps.gitHead);
    return now.indexed ? `${run.index.analyzer}@${now.meta.analyzer_version ?? "?"}` : undefined;
  };
  const load = async (name: string | undefined): Promise<PlannedFrom | { missing: string } | null> => {
    const loaded = await loadRun<ChangeDetection, RangeScans>(projectRoot, name);
    if ("missing" in loaded) return loaded;
    const { run } = loaded;
    // Read where git couldn't list uncommitted changes (a folder that isn't a git checkout): nothing says what changed since, so the code is read.
    if (!run.dirty) return null;
    const indexedWith = await analyzerNow(run);
    if (indexedWith && indexedWith !== run.analyzer) return { missing: `it was read from an index of ${run.analyzer}, and the index is now of ${indexedWith}` };
    // Cluster evidence is on the cards only when the run asked for it.
    if (args.clusters && !run.clusters) return null;
    const since = await changedSinceSaved(run, codebaseRoot, headNow, deps);
    return "error" in since ? { missing: since.error } : { name: name!, run, ...since };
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
    .filter((c): c is StoredCards => !!c?.run && c.gitHead === headNow && sameSince(c))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const other of others) {
    const from = await load(other.run);
    if (from && !("missing" in from) && !from.changed.size) return from;
  }
  return null;
}

/** A decision of the call that waits: its files changed since the run was read, so what it decided on may no longer be the code (#2670). */
interface WaitingDecision {
  /** Which list of the call it is in, and its place there. */
  in: "decide" | "acceptLinks" | "acceptDeletes" | "reject";
  index: number;
  /** The cards (or links, or elements) of the item that wait; the item's others apply. */
  cards: string[];
  files: string[];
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
  const runHandler = async function codebaseExtractHandler(rawArgs: RawCodebaseExtractArgs, context?: McpToolContext): Promise<CallToolResult> {
    return runTool(async () => {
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
      const model = await loadModel(args.rootPath);
      const { projectRoot, codebaseRoot } = await canonicalRoots(model);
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
      if (args.linkFilter && !linkFilterGiven(args.linkFilter)) {
        throw new CLIError("linkFilter names no condition", ErrorCategory.USER, [
          'Give edge, predicate, files, source, target, minConfidence or keys, or leave linkFilter out to list every suggested link (list: "suggestedLinks")',
        ]);
      }
      if ((args.list === "notElements" || args.list === "notRelationships") && !args.reject?.length && !args.decide?.length && args.clearRejected === undefined && !args.file) {
        const decisions = await readDecisions(projectRoot);
        const limit = listPageLimit(args.limit, MAX_LISTED, args.list);
        const items: unknown[] =
          args.list === "notElements"
            ? Object.entries(decisions.notElements).map(([key, d]) => ({ key, symbol: d.symbol, file: d.file, how: d.how, reason: d.reason }))
            : notRelationshipItems(decisions);
        return jsonResult(
          listWithinBudget(items, args.offset ?? 0, limit, (held) => ({
            list: args.list,
            note:
              args.list === "notElements"
                ? "This worktree's recorded not-an-element decisions (its own file in its git directory, started from a copy of the main checkout's file; git does not track it, and another worktree's rejections do not reach it). " +
                  "decide with keep: true turns them into rules every checkout applies, and retires the records its rule covers."
                : "This worktree's recorded not-a-relationship decisions, each with the reason it was recorded (a relationship the agent rejected, or one this tool staged that was unstaged): runs don't stage or suggest them again. " +
                  "Its own file in its git directory, as the not-an-element decisions are; git does not track it. clearRejected with source::predicate::target forgets one.",
            ...pageOf(items, held, args.offset ?? 0, (next) => `Call codebase_extract with list: "${args.list}"${args.limit === undefined ? "" : `, limit: ${limit}`} and offset: ${next} for the next ones.`),
            ...(held < Math.min(limit, items.length - Math.min(args.offset ?? 0, items.length))
              ? { fewerThanLimit: `This page holds ${held} item(s), fewer than the limit (${limit}), to stay under about ${RESPONSE_BUDGET_BYTES / 1024} KB; the total is the true count.` }
              : {}),
          })),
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
      const saved = await savedRunFor({ args, decideItems, rejectItems, acceptsInRun, projectRoot, codebaseRoot, manager, deps });

      // The uncommitted files before the index is judged: one edited (or committed) from here until the graph is read is marked in the saved
      // run, so decisions on it wait (#2670).
      const dirtyBefore = saved ? null : await uncommittedFileHashes(codebaseRoot, savedRunSees);

      // A run builds a missing or stale index first, within its budget (#1347); other calls refuse as before.
      const indexing = !saved && indexesFirst(args)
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
        ...(indexing ? { assessment: indexing.assessment, indexedFirst: indexing.indexedFirst } : { whenRefused: whyNotIndexedFirst(args) }),
        ...(!indexing && readsRecordOnly(args) ? { readsRecord: true } : {}),
      });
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
      let name = args.changeset ?? "";
      let changeset: Changeset | null = args.changeset ? await manager.load(args.changeset) : null;
      if (!args.changeset && (paging || decisionsOnly)) {
        const activeId = await manager.getActiveId();
        const active = activeId ? await manager.load(activeId) : null;
        if (active?.status === "staged" && existsSync(cardsPath(projectRoot, active.id!))) {
          changeset = active;
          name = active.name;
        } else {
          // The extraction changeset isn't the active one (the agent switched back to its plan):
          // the run at this commit into a staged changeset, when there is only one. With several,
          // guessing could reject (and unstage) from the wrong one, so the call is refused.
          const runs = await runsAt(projectRoot, manager, head);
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
      stored ??= pendingFor(changeset?.name ?? args.changeset);
      if (
        !args.changeset &&
        (paging || decisionsOnly) &&
        pending &&
        (!changeset || !stored || stored.createdAt < pending.createdAt)
      ) {
        // A page or decisions call after a run that made no changeset (later than the active
        // extraction changeset's last run): that run's cards, in the changeset of its name once the
        // agent has created it.
        const named = await manager.load(pending.changesetName);
        changeset = named?.status === "staged" ? named : null;
        name = pending.changesetName;
        stored = pending;
      }
      // A read after a run that staged nothing and left nothing waiting: the record of that run (#2054), at whatever commit it was read.
      if (paging && !previewRead && (args.changeset ? !changeset && !stored : true)) {
        const record = await readJson<StoredCards>(path.join(extractDir(projectRoot), LAST_RUN_FILE));
        if (record && (args.changeset ? args.changeset === record.changesetName : !stored || stored.createdAt < record.createdAt)) {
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
          const sameScope = !record || (args.since ?? undefined) === (record.since ?? undefined);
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
      if (stored && (changeset ? changeset.status === "staged" : !!stored.pending) && !decisionsOnly) {
        const conflicts: string[] = [];
        if (args.since !== undefined && args.since !== (stored.since ?? undefined)) {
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
          if (extendsRun && stored.gitHead !== head && !paging) {
            extension = { since: args.since, from: stored.gitHead, to: head };
          } else if (extendsRun) {
            // Inside the run's range with nothing new since it read: the same run.
          } else if (!(asked && asked.base === stored.base)) {
            conflicts.push(
              `since: ${args.since} (its run had since: ${stored.since ?? "none"}${stored.base ? `, which starts at ${stored.base.slice(0, 7)}` : ""}${asked ? `; ${args.since} starts at ${asked.base.slice(0, 7)}` : askedError ? `; ${askedError}` : ""})`
            );
          }
        }
        if (args.purpose && stored.purpose && args.purpose !== stored.purpose) {
          conflicts.push(`purpose: ${args.purpose} (its run was a ${stored.purpose})`);
        }
        // Fewer layers than the run had is a narrower pass inside its range; layers it did not have are another run.
        const outsideRun = stored.layers ? (argLayers ?? []).filter((l) => !stored!.layers!.includes(l)) : [];
        if (outsideRun.length) {
          conflicts.push(`layers: ${outsideRun.join(", ")} (its run had layers: ${stored.layers!.join(", ")}; a re-run may name some of those)`);
        }
        if (conflicts.length) {
          const purposeFixed = !!(args.purpose && stored.purpose && args.purpose !== stored.purpose);
          throw new CLIError(`'${stored.changesetName}' holds another run's extraction: this call names ${conflicts.join(" and ")}. Nothing was read, staged or created`, ErrorCategory.USER, [
            ...(purposeFixed ? [purposeFixedHint(stored.changesetName, stored.purpose!, args.purpose!)] : []),
            "Leave since and layers out to use that run's",
            ...((stored.purpose ?? changeset?.purpose) === "reconcile"
              ? ["A since inside this reconcile's range (at or after where it started, up to the head it read) extends it to the current head"]
              : []),
            "Or pass another changeset name for a run with these arguments",
          ]);
        }
        since = stored.since ?? undefined;
        layers = argLayers && !sameLayers(stored.layers, argLayers) ? argLayers : (stored.layers ?? undefined);
        // A re-run of a staged reconcile at a newer head (its own since, or none named) takes in the new commits the same way.
        if (!extension && !paging && since && stored.gitHead !== head && changeset?.status === "staged" && (stored.purpose ?? changeset.purpose) === "reconcile") {
          extension = { since: args.since ?? since, from: stored.gitHead, to: head };
        }
      }
      // The layers the record keeps: the run's own, even when this call narrowed them.
      const holdsRun = !!stored && (changeset ? changeset.status === "staged" : !!stored.pending) && !decisionsOnly;
      const recordLayers = holdsRun ? (stored!.layers ?? undefined) : layers;
      if ((args.files?.length || args.forAdded) && !(holdsRun && !paging)) {
        throw new CLIError("codebase_extract: files and forAdded narrow a re-run into a changeset that holds an extraction run; there is none for this call", ErrorCategory.USER, [
          "Pass changeset with the name of the extraction changeset, or leave files and forAdded out",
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
        const found = await manager.load(args.plan);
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
      // A later run into a changeset made with a named plan keeps that plan, and leaves the active changeset alone too.
      if (!namedPlan && stored?.planNamed && stored.previousActive) {
        const kept = await manager.load(stored.previousActive.id);
        if (kept?.status === "staged") namedPlan = { id: kept.id!, name: kept.name };
      }
      // The scope: every file, or the files changed since a ref (a run, or a default name to find).
      let changes: CodeChangesResult | null = null;
      if (since && (!(paging || decisionsOnly) || (!changeset && !stored))) changes = saved ? changesOf(saved.run) : await (deps.codeChanges ?? codeChangesSince)(codebaseRoot, since);

      if (!changeset && !args.changeset && !stored?.pending) {
        // A whole-codebase run and a `since` run at the same commit are different changesets. A
        // range with no commits (only uncommitted edits) is named for the working tree.
        const defaultName = !changes
          ? `extract-${head.slice(0, 7)}`
          : changes.base === head
            ? `extract-${head.slice(0, 7)}+worktree`
            : `extract-${changes.base.slice(0, 7)}..${head.slice(0, 7)}`;
        name = defaultName;
        changeset = await manager.load(name);
        // A default name already landed (or discarded) at this commit: take the next free one.
        for (let n = 2; changeset && changeset.status !== "staged"; n++) {
          name = `${defaultName}-${n}`;
          changeset = await manager.load(name);
        }
        stored = (changeset ? await readJson<StoredCards>(cardsPath(projectRoot, changeset.id!)) : null) ?? pendingFor(name);
      }
      if (changeset && changeset.status !== "staged") {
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
      await mkdir(extractDir(projectRoot), { recursive: true });
      const lock = new FileLock(path.join(extractDir(projectRoot), "run"));
      try {
        await lock.acquire({ timeout: 2000, staleLockThreshold: (deps.budgetMs ?? DEFAULT_BUDGET_MS) + 60_000 });
      } catch {
        throw new CLIError("Another codebase_extract run is in progress for this project", ErrorCategory.USER, [
          "Wait for it to finish, then call codebase_extract again",
        ]);
      }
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
          if (now?.run !== saved.record.run) {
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
        // An unstaged element or relationship stays decided once its changeset lands without it;
        // discarding the changeset drops the decision.
        for (const [key, d] of Object.entries(decisions.notElements)) {
          if (d.how === "unstaged" && !(d.changesetId && (stagedIds.has(d.changesetId) || landedIds.has(d.changesetId)))) {
            delete decisions.notElements[key];
            pruned = true;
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
                  note:
                    "Planned from what that run read: no code was read again. The model, the plan, the rules and the recorded rejections are as they are now." +
                    (saved.changed.size ? " changedSince counts the files whose code is no longer what it read: codebase_extract without decisions reads them." : ""),
                },
              }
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
        // What a reject names that is staged in the extraction changeset now: unstaged below, after
        // recording. Only a changeset this extraction stages into (it has cards, or adopted the
        // waiting ones) is touched, and in it only extracted elements.
        const toUnstage = new Map<string, string>();
        /** A reject item's element-id symbols that another element names too: reject item index → those elements (#1255). */
        const symbolKeptFor = new Map<number, string[]>();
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
            if (skipped?.planned || skipped?.decided) {
              const what = [
                ...(skipped.planned ? [`${skipped.planned} card(s) the plan names`] : []),
                ...(skipped.decided ? [`${skipped.decided} card(s) this call's decide items decided`] : []),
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
        // Only for a reject-only call on no changeset: a call that also runs, or names a changeset, is not about the preview's cards.
        if (rejects && preview && decisionsOnly && !changeset && !args.changeset && !stored?.cards?.length) {
          const shown = await readJson<StoredCards>(path.join(extractDir(projectRoot), PREVIEW_FILE));
          const sameRange = args.since === undefined || args.since === (shown?.since ?? undefined);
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
            const activeId = await manager.getActiveId();
            const active = activeId && activeId !== changeset?.id ? await manager.load(activeId) : null;
            if (active?.status === "staged") exceptGraphs.push(await ChangesetGraph.build(model, active));
          }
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
          (c) => !!stored?.rangeOnly && !c.changedInRange,
          elementCodeResolver
          );
          for (const [index, counts] of inFiles.skipped) skippedPerItem.set(index, counts);
          const filesWaiting = filesWait(inFiles);
          // A card a decide item of this call names is decide's: the reject item says so and records nothing.
          const decideKeys = new Set<string>();
          for (const d of decideItems) {
            if (d.card === undefined) continue;
            const known = [...(stored?.cards ?? []), ...((stored?.earlierCards ?? []) as CardRef[])];
            for (const c of cardsNamed(known, d.card)) decideKeys.add(decisionKey(normFile(c.file), c.symbol));
            decideKeys.add(d.card);
          }
          const cardRefs = [...rejects.cards, ...inFiles.refs];
          const fromCards = cardRefs.length
            ? cardsToReject(stored, changesetRejectables(extractionChangeset, graph), changesetLabel, cardRefs)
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
              const decided = decidedItems.has(f.index) || decideKeys.has(decisionKey(normFile(f.file), f.symbol));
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
            rejectedKeys.set(key, card.symbol);
            if (keepAt(card.index)) {
              const why = unkeepable(card);
              if (!why && filesItems.has(card.index) && ruledFiles.has(card.index)) continue;
              if (!why && !filesItems.has(card.index)) {
                // A card kept is a rule on its file and symbol. It was named one at a time, as a recorded
                // decision is.
                keptRuleFor(card.index, {
                  // The file exactly: a path with glob characters names only itself.
                  where: { file: card.file!, symbol: exactly(card.symbol) },
                  as: "none",
                  reason: card.reason,
                  decided: { at: rejectedAt, changeset: changesetLabel },
                });
                continue;
              }
              noteNotKept(card.index, why ?? refusedFiles.get(card.index) ?? NO_CODE_CARD);
            }
            decisions.notElements[key] = notElementRecord(card, card.reason, "rejected", changesetRef, rejectedAt);
            recordedNow.push({ symbol: card.symbol, file: card.file, how: "rejected" });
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
          for (const rule of rulesToKeep) keptUnder(rule.name, (await saveProjectRule(projectRoot, rule)).duplicateOf);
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
          return {
            index,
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
          const skippedModelled = results.reduce((n, r) => n + (r.modelled ?? 0) + (r.planned ?? 0) + (r.decided ?? 0) + (r.staged ?? 0) + (r.untouched ?? 0) + (r.waiting ?? 0), 0);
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
                            "planned (an element of the plan names it: stage it as the plan's type), waiting (its file changed since the run was read), decided (this call's decide items decided it), staged (an element this extraction already staged for it: reject its id or its card to unstage it) or untouched (a symbol a since run's range did not touch: " +
                            "files covers the cards the range changed; add untouched: true to the item to record those too).",
                        }
                      : {}),
                    ...(recordedLocally
                      ? {
                          local:
                            "Recorded in the decisions file the repository's checkouts share (every checkout leaves them out; git does not track it). keep: true on an item writes it " +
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
          if (!previewRead && args.intent && args.changeset && !changeset && stored?.pending && stored.changesetName === args.changeset) {
            changeset = await manager.create(args.changeset, args.intent, { kind: "extract" });
            createdHere = true;
            if (!args.plan) await manager.setActive(changeset.id!);
            await reloadModel(args.rootPath);
            name = changeset.name;
          }
          if (!stored) {
            throw new CLIError(
              changeset
                ? `No cards recorded for '${changeset.name}'`
                : args.changeset
                  ? `No extraction changeset or run record named '${name}' yet: nothing has been read or created under that name`
                  : "No run has been made in this checkout yet, so there is nothing for this list or view to read: nothing was read or created",
              ErrorCategory.USER,
              await noRecordHints(projectRoot, name, !!changeset, !!args.intent, !!args.changeset)
            );
          }
          const runName = changeset?.name ?? stored.changesetName;
          // The code moved since the run: its record is still read (#2054), with what the commits since changed among the cards' files, for the agent to weigh.
          let stale: Record<string, unknown> | undefined;
          // The run call that reads the code as it is now: the run's own changeset, since and layers (#2538). After a new commit it is a run
          // with no view, which re-runs on a fresh index too; on a stale index view: {} indexes first and re-runs, then answers with its cards.
          const runCall = runCallArgs({ changeset: runName, since: stored.since, layers: stored.layers });
          const refresh = `${runCall}, view: {}`;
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
                  `. The record is read as it was: check it against the code, and call codebase_extract with ${runCall} to read the code as it is now (it indexes first when the index is stale).`,
              };
            }
          }
          // The index is stale and this read did not index (#2538): the record is read all the same, and says the run call that reads the code now.
          if (!stale && indexJudgement.state === "stale") {
            stale = {
              index: "stale",
              note: `The index is stale (${indexJudgement.reason}); this read takes '${runName}' as it was recorded. Call codebase_extract with ${refresh} to index and read the code as it is now.`,
            };
          }
          const otherRecords = args.changeset ? undefined : await otherRecordsNote(projectRoot, stored, previewRead);
          const graph = await ChangesetGraph.build(model, changeset ?? emptyChangeset());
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
            .filter((c) => !notElementKeys.has(decisionKey(c.file, c.symbol)))
            .map((c) => {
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
              ? { preview: true, note: "The last preview's cards and lists: nothing was staged or recorded." }
              : changeset
                ? createdHere
                  ? { created: `Made the as-built changeset '${changeset.name}' from this call's intent, with the run's purpose, and made it active (it holds the cards below, none staged).` }
                  : {}
                : { pending: noChangesetYet(runName, stored) }),
            ...(stale ? { stale } : {}),
            ...(otherRecords ? { otherRecords } : {}),
            scope: { since: stored.since, layers: stored.layers ?? "all" },
            ...(stored.baseModified !== baseModified
              ? { warning: "The base model changed since these cards were read; call codebase_extract without page, view or list to refresh them." }
              : {}),
          };
          const filtered = args.view && Object.keys(args.view).length ? { view: args.view } : {};
          if (args.list !== undefined) {
            const limit = listPageLimit(args.limit, args.list === "groups" ? DEFAULT_GROUPS : MAX_LISTED, args.list);
            const offset = args.offset ?? 0;
            const storedLists: Record<string, unknown[]> = {
              ...(stored.lists ?? {}),
              groups: groupCards(cards, referencedCount, { depth: args.groupDepth ?? DEFAULT_GROUP_DEPTH, since: !!stored.since, byFile: args.groupBy === "file" }),
              notElements: Object.entries(decisions.notElements).map(([key, d]) => ({ key, symbol: d.symbol, file: d.file, how: d.how, reason: d.reason })),
              notRelationships: notRelationshipItems(decisions),
            };
            const listName = args.list === "ruleDecided" ? (args.rule ? `ruleDecided:${args.rule}` : "") : args.list;
            // A list the run answers when it has items is empty, not missing, when it has none (#1992): total 0 is an answer.
            // A rule that decided nothing in the run has an empty list too (#2460).
            const recordedItems = storedLists[listName] ?? ((RUN_LISTS as readonly string[]).includes(args.list) && (args.list !== "ruleDecided" || args.rule) ? [] : undefined);
            // suggestedLinks read by the conditions acceptLinks takes (#2476): the same rule matches them (acceptLinks stages those without a conflict or a missing end).
            const linksInRecord = args.list === "suggestedLinks" ? (recordedItems as ListedSuggestedLink[] | undefined) : undefined;
            const linkRead = linksInRecord && args.linkFilter ? suggestedLinkMatches(args.linkFilter, linksInRecord) : undefined;
            const items = linkRead ? linkRead.matched : recordedItems;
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
                ...(args.list === "groups" ? { cards: cards.length, ...(untouched ? { untouched } : {}) } : {}),
                ...(args.list === "rangeFiles" ? { files: rangeCoverage(items as RangeFile[]).counts, note: items.length ? RANGE_FILES_NOTE : "The run had no since, so no range of files to account for." } : {}),
                ...(args.list === "contentChanges" ? contentChangesUnit(contentChangeFiles(items as ContentChangeGroup[])) : {}),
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
                    `Call codebase_extract with list: "${args.list}"${extra}${args.limit === undefined ? "" : `, limit: ${limit}`} and offset: ${next} for the next ones.`;
                  return {
                    ...pageOf(items, held, offset, call),
                    ...(held < Math.min(limit, items.length - Math.min(offset, items.length))
                      ? { fewerThanLimit: `This page holds ${held} item(s), fewer than the limit (${limit}), to stay under about ${RESPONSE_BUDGET_BYTES / 1024} KB; the total is the true count.` }
                      : {}),
                  };
                })(),
              })),
              { compact: true }
            );
          }
          const pageNumber = args.page ?? 1;
          const layout = pageLayout(args);
          const inLayout = inLayoutOrder(cards, layout);
          const readFolded = foldedForReading(inLayout, stored.since ?? undefined, graph.elements.values());
          const p = page(readFolded.cards, pageNumber, effectivePageSize);
          const viewArg = viewCallArgs(args);
          // The cards this page lists are in the agent's view: a decide item covering only those needs no confirm (#1941). The whole page: one cut for size
          // says which cards it left out and the call that reads them (fitCards), so they are cards of the page the agent was told about, not held for it (#2614).
          // Not for cards of a run the code has moved on from (stale): they are read, not offered to decide.
          if (!previewRead && !stale) await writeShown(projectRoot, runName, head, listedCards(p.items), codebaseRoot);
          return jsonResult(
            asPreviewReads(previewRead, fitCards(p.items, p, (items, fit) => ({
              ...readHeader,
              ...fitNotes(fit),
              ...filtered,
              undecided: undecidedSection(
                p,
                items,
                fit,
                pageSize,
                {
                  ...readFolded.extra,
                  // total counts cards, not the groups some of them fold into: the one number of the cards left (#2160).
                  ...(readFolded.cards.length !== inLayout.length ? { total: inLayout.length } : {}),
                  ...(untouched
                    ? { untouched: { total: untouched, more: `Symbols in the changed files that the range did not touch: call codebase_extract with view: ${JSON.stringify({ ...(args.view ?? {}), changed: false })} to list them.` } }
                    : {}),
                },
                layout
              ),
              ...notElementsResult(onDisk, stored!.cards.length - live.length, preview ? [] : recordedNow, preview ? 0 : cleared, fit.listLimit, args.verbose),
              ...notRelationshipsResult(onDisk, 0, preview ? [] : recordedRelationshipsNow, preview ? 0 : clearedRelationships, fit.listLimit, args.verbose),
              ...rejectSection(),
              ...(fit.readOn
                ? { next: `This page was cut to keep the response small: for the cards after it, ${fit.readOn}.` }
                : pageNumber < p.pages
                  ? { next: `Call codebase_extract with ${viewArg}page: ${pageNumber + 1} for the next cards.` }
                  : {}),
            }), viewArg, { compact: args.detail === "compact", full: args.detail === "full" })),
            { compact: true }
          );
        }
        // Uncommitted source edits, deletes and renames the index hasn't seen, from the shared
        // freshness rule (judgeIndex, which honours deps.sourceEdits).
        const edited = indexJudgement.editedSince;

        // What the model has: the base, plus the extraction changeset's own changes when it exists.
        const before = await ChangesetGraph.build(model, changeset ?? emptyChangeset());
        ranStages.push(`building the model graph (${Math.round((Date.now() - startedAt) / 1000)} s in)`);
        const referenced = new Set<string>();
        /** Elements sourced to each file: what the triage groups say the model already has there. */
        const referencedCount = new Map<string, number>();
        const liveKeys = new Set<string>();
        const liveIds = new Set<string>();
        // The elements this changeset adds, by the symbols they name: a card the agent staged.
        const addedAt = new Map<string, string>();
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
            if (e.status === "added" && !e.alreadyInBase && !addedAt.has(key)) addedAt.set(key, e.id);
          }
        }

        // Elements this tool staged into the changeset that the agent unstaged from it (the
        // changeset keeps a tombstone of the unstaged add): not elements, while it stays staged.
        const storedBefore = stored;
        const unstagedAdds = new Set(
          (changeset?.unstaged ?? []).filter((t) => !t.rewritten && t.change.type === "add").map((t) => t.change.elementId)
        );
        const stillStaged: StagedBySymbol[] = [];
        for (const st of storedBefore?.staged ?? []) {
          const key = decisionKey(st.file, st.symbol);
          if (liveIds.has(st.id) || liveKeys.has(key)) {
            stillStaged.push(st);
          } else if (unstagedAdds.has(st.id) && !decisions.notElements[key]) {
            decisions.notElements[key] = {
              file: st.file,
              symbol: st.symbol,
              label: st.label,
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
          stillStaged.push({ id, file: c.file, symbol: c.symbol, label: c.label, ...stagedAs(element?.name, element?.attributes), origin: { by: "agent" } });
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
        if (changes) {
          const drDirs = [path.join(projectRoot, "documentation-robotics"), path.join(projectRoot, ".dr")]
            .map((d) => path.relative(codebaseRoot, d).split(path.sep).join("/"))
            .filter((d) => d && !d.startsWith(".."));
          rangeChanges = scopeChanges(changes, (f) => !inDirs(f, drDirs));
          const readBySaved = saved?.run.readFiles ? new Set(saved.run.readFiles) : null;
          const ofRange = changes.changed;
          // From a saved run, the changed files in scope are the ones it read: an element added since names no file into it.
          inCodeScope = (f) =>
            readBySaved && ofRange.has(f) ? readBySaved.has(f) : ((SOURCE_EXT.test(f) || INFRA_FILE.test(f)) && !VENDOR_EXCLUDE.test(f)) || referenced.has(f);
          changes = scopeChanges(rangeChanges, inCodeScope);
        }
        // A narrower re-run (files, forAdded): inside the run's range, never beyond it.
        let narrowing = narrowRerun({
          files: args.files,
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
            candidates,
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
        const detection: ChangeDetection | null = detected;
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
          throw budgetError({ seconds: Math.round((deadline - startedAt) / 1000), gotThrough: `before reading the symbols (${ranStages.join("; ")})`, scope: scopeText(), changeset: changeset?.name ?? args.changeset, rerun: holdsRun, since, layers, runLayers: recordLayers, used: { forAdded: args.forAdded === true, files: !!args.files?.length }, ...detectKeptOf(detection) });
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
                const read = await backend!.extract!(projectRoot, {
                  codebaseRoot,
                  ...(searched ? { files: searched } : {}),
                  ...(carriedNodes ? { carried: carriedNodes } : {}),
                  checkFiles: [...checkFiles],
                  deadline,
                  // A preview counts what would be staged; cluster evidence is never staged, so it isn't asked for.
                  ...(args.clusters && !preview ? { clusters: true } : {}),
                  ...(crossRepo ? { crossModel: true } : {}),
                });
                setSpanAttribute(span, "extract.symbols", read.symbols.length);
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
              runLayers: recordLayers,
              used: { forAdded: args.forAdded === true, files: !!args.files?.length },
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
          }
        }
        const dirtyNow = saves ? await uncommittedFileHashes(codebaseRoot, (f) => savedRunSees(f) || f in reader.files) : null;
        const editedDuringRead = saves ? editedWhileRead(dirtyBefore, dirtyNow, head, (deps.gitHead ?? currentGitHead)(codebaseRoot), (from, to) => (deps.filesChanged ?? filesChangedBetween)(codebaseRoot, from, to)) : null;

        const descriptionsFile = path.join(extractDir(projectRoot), DESCRIPTIONS_FILE);
        const extractedDescriptions = (await readJson<Record<string, string>>(descriptionsFile)) ?? {};
        // The call's decide items, as rules ahead of the project's file, and decisions on single cards.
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
        const decided = compileDecide(
          decideItems,
          storedBefore?.cards ?? pendingFor(name)?.cards ?? previewCards,
          new Set(fileRules.map((r) => r.rule.name)),
          runCards
        );
        // A decision on a card whose file changed since the run was read waits (#2670); the call's other decisions apply.
        for (const [cardId, d] of [...decided.byCard]) {
          if (!hasChanged(d.card.file)) continue;
          decided.byCard.delete(cardId);
          waitingDecisions.push({ in: "decide", index: d.index, cards: [`${d.card.file}#${d.card.symbol}`], files: [normFile(d.card.file)!] });
          decided.problems.push({
            index: d.index,
            status: "waiting",
            as: d.decision.kind === "type" ? `${d.decision.layer}.${d.decision.type}` : d.decision.kind,
            reason: `${d.card.symbol} waits: ${d.card.file} changed since the run it is a card of was read`,
          });
        }
        const rules: CompiledRule[] = [...decided.rules.map((r) => r.compiled), ...fileRules];
        // A member's owner for ownerType: the element the model (or this changeset) has for its class.
        const ownerTypeOf = ownerTypeResolver(before, extraction.project);
        // With a range whose changed lines are known, a rule that names a type stages only what the range changed.
        // Without the changed lines (git couldn't give them) nothing says which symbols the range touched: every card is listed.
        const rangeChanged = changes && changes.hunks && !changes.hunksError ? changes : null;
        let ruleUntouched = new Map<string, number>();
        let ruleOverrode = new Map<string, { decided: number; rejected: number; types?: Record<string, number> }>();
        let ruleShadowed = new Map<string, { by: string; count: number }>();
        let ruleOverrodeNone = new Map<string, { by: string; cards: string[] }>();
        let ruleWaiting = new Map<string, ExtractedSymbol[]>();
        /** The cards each project rule decided in this plan (a rule's name to card ids). */
        let ruleCovered = new Map<string, Set<string>>();
        const planFrom = (graph: ExtractionGraph) => {
          const applied = applyProjectRules(withCardDecisions(graph, decided.byCard), rules, {
            decidedCards: new Set(decided.byCard.keys()),
            cardRules: new Map([...decided.byCard].map(([id, d]) => [id, cardRuleName(d.index)] as const)),
            callRules: new Set(decided.rules.map((r) => r.compiled.rule.name)),
            ownerTypeOf,
            ...(rangeChanged ? { changed: (s) => symbolChangedInRange(s, rangeChanged.hunks, rangeChanged) } : {}),
            ...(saved?.changed.size ? { waits: (s) => hasChanged(s.card.file_path) } : {}),
          });
          ruleWaiting = applied.waiting;
          ruleUntouched = applied.untouched;
          ruleOverrode = applied.overrode;
          ruleShadowed = applied.shadowed;
          ruleOverrodeNone = applied.overrodeNone;
          ruleCovered = new Map();
          // Only a symbol that is a card of this run counts: one already recorded as not an element, or one an element names (staged or in the model), is never listed in an answer.
          const named = modelledKeys(before);
          for (const s of applied.extraction.symbols) {
            const rule = s.tier0?.rule;
            if (!rule?.startsWith(PROJECT_RULE_PREFIX)) continue;
            const key = decisionKey(s.card.file_path ?? null, sourceSymbolOf(s));
            if (notElementKeys.has(key) || named.has(key)) continue;
            const name = rule.slice(PROJECT_RULE_PREFIX.length);
            (ruleCovered.get(name) ?? ruleCovered.set(name, new Set()).get(name)!).add(s.card.id);
          }
          return planWith(applied.extraction);
        };
        // With a plan named or active before a since run: the code its elements name, so a card the plan names pairs with the element it updates (#2190).
        const activeNow = await manager.getActiveId();
        const planForCards = since ? (namedPlan?.id ?? (activeNow && activeNow !== changeset?.id ? activeNow : storedBefore?.previousActive?.id)) : undefined;
        const plannedAt = planForCards ? plannedKeys(await manager.load(planForCards)) : new Map<string, string>();
        // The spec's own "Use X instead when" guidance, for a card whose symbol several files use (#2362); a spec that can't be read leaves the card's usage without alternatives.
        const alternativesOf = await (deps.tier1Spec ? Promise.resolve(deps.tier1Spec) : loadSpecCriteria()).then(alternativesFrom, () => undefined);
        // The source files the index holds as they were (#2603): a candidate delete or a sketch to check in one of them is held out below, not judged.
        const staleHeld = new Set(indexJudgement.state === "stale" && !readsRecordOnly(args) ? staleFiles : []);
        let heldStale: HeldForStaleIndexPlan = { candidateDeletes: [], sketchesToCheck: [], cardsInStaleFiles: 0 };
        const planWith = (graph: ExtractionGraph) => {
          const planned = planElements(graph, before, {
            layers,
            plannedBy: plannedAt,
            ...(alternativesOf ? { alternativesOf } : {}),
            changes,
            extractedDescriptions,
            notElements: notElementKeys,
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
        const notInDeclaredSpec: Array<{ kind: "element" | "relationship"; id: string; type: string; since: string }> = [];
        const assumedSpecWarnings: string[] = [];
        const valid = validAll.filter(({ add }) => {
          const type = `${add.layer}.${normalizeNodeType(add.layer, add.type)}`;
          const gap = typeNotInDeclaredSpec(model.manifest, type);
          if (gap?.assumed) assumedSpecWarnings.push(gap.message);
          if (!gap || gap.assumed) return true;
          notInDeclaredSpec.push({ kind: "element", id: add.id, type, since: gap.since });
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
        // Staged adds with no description that a doc section describes (cards carry their own docs).
        const describe: DescribeItem[] = adds.filter((a) => !a.description && a.symbol.docs?.length).map((a) => ({ id: a.id, docs: a.symbol.docs! }));
        // Tier 1 only suggests: every card stays a card, with its hint, the accept band first and the not-element band last.
        const hinted = withTier1Hints(sortUndecided(attributeChangedLines([...plan.undecided, ...invalid], changes?.hunks)), tier1Run?.hints ?? new Map());
        let undecided = hinted;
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
            const inFiles = filesReject(undecided, deferredFiles, changeset?.name ?? name, (c) =>
              decided.byCard.has(c.cardId) || (c.rule && callRules.has(c.rule)) ? "decided" : rejectWaits(c) ? "waiting" : c.planned ? "planned" : null,
              (entry) => [...decided.byCard.values()].some((d) => d.card.cardId === entry || namesCode(d.card, entry)),
              (c) => !!rangeChanged && !c.changedInRange,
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
        const shown = rangeOnly ? undecided.filter((c) => c.changedInRange) : undecided;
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
            if (openNow.has(c.cardId) || (narrowing && changes.changed.has(c.file ?? "")) || (rangeOnly && !c.changedInRange)) continue;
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
          ...(lists === "counts" ? { filesList: RANGE_FILES_CALL } : lists === "compact" ? compactRangeRead(rangeRead!) : shortRangeRead(rangeRead!, Infinity)),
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
        const plannedAll = planRelationships(extraction, before, plan.elementOf, elements, hasTriple, layers, { includePresent: true });
        // A since run suggests the links the range's own code makes: a link between untouched symbols that
        // only share a changed file is left out and counted (#1640, #1674).
        const rangeSeeds = changes && !changes.hunksError ? { seeds: changes.seeds, changed: changes.changed } : null;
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
        const acceptConflicts = acceptance.accepted.filter((r) => linkConflicts.has(linkKey(r)));

        // What each rule decided, and how each decide item of this call fared.
        // Every rule, one that decided nothing included: a rule that matches nothing may be mistyped.
        const ruleReports: RuleReport[] = rules.map((r) => ruleReport(r.rule, plan, ruleUntouched, relationshipsByRule, undefined, ruleOverrode));
        const reportedSomething = (r: RuleReport) => r.notElements + r.staged + (r.updated ?? 0) + (r.relationships ?? 0) + (r.untouched ?? 0) > 0;
        // A kept none item covers symbols already recorded as not elements: the rule holds them now,
        // so those records are retired (#1332).
        const retiredByRule = new Map<string, string[]>();
        for (const d of decided.rules) {
          const r = d.compiled;
          if (!d.keep || r.decision.kind !== "none" || !r.rule.where) continue;
          const keys: string[] = [];
          for (const s of extraction.symbols) {
            const key = decisionKey(s.card.file_path, sourceSymbolOf(s));
            if (decisions.notElements[key]?.how !== "rejected" || keys.includes(key)) continue;
            if (r.matches(subjectOf(s, ownerTypeOf(s)))) keys.push(key);
          }
          if (keys.length) retiredByRule.set(r.rule.name, keys);
        }
        const decideResults: DecideResult[] = [...decided.problems];
        // The cards the agent was shown: a where item that covers others is held for confirm (#1941).
        const shownIds = decideItems.length ? await readShown(projectRoot, changeset?.name ?? name, head, codebaseRoot) : new Set<string>();
        const symbolOfCard = new Map(extraction.symbols.map((x) => [x.card.id, `${x.card.file_path ?? ""}#${sourceSymbolOf(x)}`] as const));
        /** The decide items held: what they cover beyond the agent's view, or what a none item of the call takes from them. */
        const heldItems = new Map<number, { why: "beyond-view" | "shadowed"; symbols: string[] }>();
        const callRuleNames = new Set(decided.rules.map((r) => r.compiled.rule.name));
        // What a type requires, and the item's attributes: what a needs-attributes card lacks (#1380).
        const NEEDS = (n: number, as: string) =>
          `${n} card(s) it covers need attributes the code can't give for ${as}: they are needs-attributes cards, not staged. ` +
          "Send the item again with attributes (requiredAttributes says what the type requires and the values each takes).";
        const required = (as: string) => {
          const attrs = requiredAttributesFor([as]);
          return Object.keys(attrs).length ? { requiredAttributes: attrs } : {};
        };
        const updatable = new Set(plan.suggestedUpdates.map((u) => decisionKey(u.symbol.card.file_path ?? null, sourceSymbolOf(u.symbol))));
        for (const d of decided.rules) {
          const r = d.compiled.rule;
          const found = ruleReports.find((x) => x.rule === r.name);
          const report = found && reportedSomething(found) ? found : undefined;
          const needs = needsAttributesByRule.get(r.name) ?? 0;
          const retired = retiredByRule.get(r.name)?.length ?? 0;
          // The open cards it covers whose files changed since the run was read: they wait, and its others apply (#2670).
          // A symbol an element names waits when the run had an update to suggest for it, or when the item covers nothing else.
          const waitingOf = (counts: (key: string) => boolean) => (ruleWaiting.get(r.name) ?? []).flatMap((x) => {
            const key = decisionKey(x.card.file_path ?? null, sourceSymbolOf(x));
            return notElementKeys.has(key) || !counts(key) ? [] : [{ card: `${x.card.file_path}#${sourceSymbolOf(x)}`, file: normFile(x.card.file_path)! }];
          });
          let waitingCards = waitingOf((key) => !liveKeys.has(key) || updatable.has(key));
          if (!waitingCards.length && !report && !needs && !retired) waitingCards = waitingOf(() => true);
          if (waitingCards.length) waitingDecisions.push({ in: "decide", index: d.index, cards: waitingCards.map((w) => w.card), files: [...new Set(waitingCards.map((w) => w.file))].sort() });
          if (!report && !needs && !retired && waitingCards.length) {
            decideResults.push({
              index: d.index,
              status: "waiting",
              rule: r.name,
              as: r.as,
              waiting: waitingCards.length,
              reason: `${waitingCards.length} card(s) it covers wait: their files changed since the run they are cards of was read`,
              ...(d.keep ? { kept: !preview } : {}),
            });
            continue;
          }
          // A none item applies ahead of every typed item, whatever the order sent (#1741): say so when it took cards a typed item covers.
          const shadow = ruleShadowed.get(r.name);
          const shadowNote = shadow
            ? `${shadow.count} card(s) it covers were taken by the none item '${shadow.by}': a none item applies ahead of every typed item, whatever the order. ` +
              "Narrow the none item (where.files a smaller folder), name the card with `card`, or give the typed item where.files: an item that names files beats a none rule kept in the rules file (not a none item of this call)."
            : null;
          // A typed item that names files, or a card item, beat a kept none rule (#1896): list the cards it took from it.
          const overrodeKept = overrodeNoneNote(ruleOverrodeNone.get(r.name));
          // A typed item whose cards a none item of this call takes is held, though nothing is left for it to decide (#1977).
          const shadowedBy = shadow && callRuleNames.has(shadow.by) ? shadow : undefined;
          if (shadowedBy) heldItems.set(d.index, { why: "shadowed", symbols: [] });
          if (!report && !needs && !retired) {
            decideResults.push({
              index: d.index,
              status: "no-match",
              rule: r.name,
              as: r.as,
              reason: r.relationship
                ? "covers no relationship this run would stage or has staged"
                : shadowNote ?? "covers no undecided card and no update to an element the model has",
              // A kept item is a rule, whatever it matched (#2097): the file holds it for the code it covers in later runs.
              ...(d.keep
                ? {
                    kept: !preview,
                    notes: [
                      `${preview ? "Would be kept" : "Kept"}: it matched nothing in this run, so nothing was staged or recorded; ${PROJECT_RULES_FILE} holds the rule for the code it covers in later runs. ` +
                        "Check it is spelled as you mean: a rule that matches nothing may be mistyped.",
                    ],
                  }
                : {}),
            });
            continue;
          }
          // A where item that covers cards no answer of this run listed, or a typed one a none item of this call takes cards from, is held (#1941, #1977).
          const beyond = r.where ? cardsBeyondView(ruleCovered.get(r.name) ?? [], shownIds) : [];
          if (!shadowedBy && beyond.length) heldItems.set(d.index, { why: "beyond-view", symbols: beyond.map((id) => symbolOfCard.get(id) ?? id).sort() });
          const stagedHere = new Set(plan.byRule.get(r.name)?.staged ?? []);
          const besideOthers = plan.adds.filter((a) => stagedHere.has(a.id) && a.sameFile?.length);
          const sameFileWarn = besideOthers.length
            ? `${besideOthers.length} element(s) it staged sit beside an element of their type in the same file: ${besideWarning(besideOthers)}. ` +
              "If one is another location of that element, model_update it with the symbol (sourceFile, sourceSymbol) and unstage the add; two elements in one file are legitimate."
            : null;
          const nameNote = d.named ? ruleNameNote(d.named, found ? (plan.byRule.get(r.name)?.staged ?? []) : []) : null;
          // An item that matched only symbols the range did not touch stages and records nothing: not "applied" (#2097, #2183).
          const matchedNow = (report?.notElements ?? 0) + (report?.staged ?? 0) + (report?.updated ?? 0);
          const onlyUntouched = !matchedNow && !report?.relationships && (report?.untouched ?? 0) > 0 && !needs && !retired;
          decideResults.push({
            index: d.index,
            status: onlyUntouched ? "matched-untouched" : preview ? "would-apply" : d.keep ? "kept" : "applied",
            rule: r.name,
            as: r.as,
            ...(onlyUntouched
              ? {
                  reason:
                    `matched ${report!.untouched} symbol(s) the range did not touch and nothing it changed: nothing was staged or recorded. ` +
                    (d.keep
                      ? `The rule is kept, so ${PROJECT_RULES_FILE} applies it to those symbols in a run without since. `
                      : `keep: true writes it to ${PROJECT_RULES_FILE}, which applies it to every symbol. `) +
                    "To take them now, run without since, or decide the cards with view: {changed: false}.",
                }
              : {}),
            ...(beyond.length ? { beyondView: beyond.length, inView: Math.max((ruleCovered.get(r.name)?.size ?? 0) - beyond.length, 0) } : {}),
            matched: matchedNow,
            ...(report?.updated ? { updated: report.updated } : {}),
            staged: report?.staged ?? 0,
            notElements: report?.notElements ?? 0,
            ...(waitingCards.length ? { waiting: waitingCards.length } : {}),
            ...(report?.relationships ? { relationships: report.relationships } : {}),
            ...(report?.untouched ? { untouched: report.untouched } : {}),
            ...(found?.overrodeTier0?.decided ? { tier0Overridden: found.overrodeTier0.decided } : {}),
            ...(retired ? { retired } : {}),
            sample: report?.sample ?? [],
            ...(needs || shadowNote || overrodeKept || nameNote || sameFileWarn
              ? {
                  warnings: [
                    ...(sameFileWarn ? [sameFileWarn] : []),
                    ...(needs ? [NEEDS(needs, r.as)] : []),
                    ...(shadowNote ? [shadowNote] : []),
                    ...(overrodeKept ? [overrodeKept] : []),
                    ...(nameNote ? [nameNote] : []),
                  ],
                }
              : {}),
            ...(needs ? required(r.as) : {}),
            ...(d.keep && !preview ? { kept: true } : {}),
          });
        }
        const stillUndecided = new Map(plan.undecided.map((c) => [c.cardId, c.kind] as const));
        for (const d of decided.byCard.values()) {
          const got = plan.byRule.get(cardRuleName(d.index));
          const needs = needsAttributesByRule.get(cardRuleName(d.index)) ?? 0;
          const sentBad = sentInvalidByRule.get(cardRuleName(d.index)) ?? [];
          const done = (got?.staged.length ?? 0) + (got?.none.length ?? 0);
          // An add beside an element of its type in the same file: said on the result, with the update that would add it there (#2089).
          const sameFileAdd = plan.adds.find((a) => a.id === got?.staged[0] && a.sameFile?.length && a.symbol.card.file_path);
          decideResults.push({
            index: d.index,
            status: done ? (preview ? "would-apply" : "applied") : sentBad.length ? "invalid-attributes" : needs ? "needs-attributes" : "no-match",
            as: d.decision.kind === "type" ? `${d.decision.layer}.${d.decision.type}` : d.decision.kind,
            ...(got?.staged.length ? { id: got.staged[0], staged: 1 } : {}),
            ...(sameFileAdd ? { sameFile: sameFileAdd.sameFile } : {}),
            ...(got?.none.length ? { notElements: 1 } : {}),
            ...(done && (ruleOverrodeNone.get(cardRuleName(d.index)) || sameFileAdd)
              ? {
                  warnings: [
                    ...(ruleOverrodeNone.get(cardRuleName(d.index)) ? [overrodeNoneNote(ruleOverrodeNone.get(cardRuleName(d.index)))!] : []),
                    ...(sameFileAdd ? [sameFileNote(sourceSymbolOf(sameFileAdd.symbol), sameFileAdd.symbol.card.file_path!, sameFileAdd.sameFile!)] : []),
                  ],
                }
              : {}),
            ...(done
              ? {}
              : {
                  reason: sentBad.length
                    ? `${d.card.symbol} was not staged: ${sentBad.join("; ")}. Send the item again with a value the schema accepts ` +
                      "(requiredAttributes says what the type requires and the values each takes)"
                    : needs
                    ? `${d.card.symbol} needs attributes the code can't give for that type: it is a needs-attributes card. Send the item again with attributes ` +
                      "(requiredAttributes says what the type requires and the values each takes)"
                    : stillUndecided.has(d.card.cardId)
                    ? `${d.card.symbol} is still an undecided card (${stillUndecided.get(d.card.cardId)}) but this item did not decide it: the type is in a layer this run does not cover, or the range did not change it. ` +
                      "Run without layers (or with its layer), or leave since out, and send the item again"
                    : `${d.card.symbol} is no longer an undecided card of this run (it has an element, or a recorded decision)`,
                  ...((needs || sentBad.length) && d.decision.kind === "type" ? required(`${d.decision.layer}.${d.decision.type}`) : {}),
                }),
          });
        }
        decideResults.sort((a, b) => a.index - b.index);

        // Where every rule lives (#1940): in the rules file, or applied to this run only. A kept item is written below
        // (once a call is not a preview and not held for warming; those say would-save), whatever it matched: a kept item is a rule (#2097).
        // Rules the file already held under another name: saved, but not by this call.
        const heldAlready = new Set<string>();
        const savedByRule = new Map<string, RuleSaved>(fileRules.map((f) => [f.rule.name, "rules-file" as const]));
        for (const d of decided.rules) {
          const result = decideResults.find((x) => x.index === d.index && x.rule === d.compiled.rule.name);
          const keeps = d.keep && result !== undefined;
          const saved: RuleSaved = keeps ? (preview || heldForWarming ? "would-save" : "rules-file") : savedByRule.get(d.compiled.rule.name) ?? "this-run";
          savedByRule.set(d.compiled.rule.name, saved);
          if (result && result.status !== "invalid") result.saved = saved;
        }
        for (const report of ruleReports) report.saved = savedByRule.get(report.rule) ?? "this-run";

        // A decide that covers more than the agent was shown, or a typed item a none item of the call swallows, applies nothing until the agent confirms (#1941, #1977).
        if (!preview && !args.confirm && heldItems.size) {
          const offset = args.offset ?? 0;
          const limit = args.limit ?? DEFAULT_HELD_SYMBOLS;
          const results = decideResults.map((r) => {
            const held = heldItems.get(r.index);
            const written = r.status === "applied" || r.status === "kept";
            if (!held) return written ? { ...r, status: r.status === "kept" ? "would-keep" : "would-apply", saved: r.status === "kept" ? "would-save" : "this-run" } : r;
            const { sample: _sample, saved: _saved, ...rest } = r;
            return {
              ...rest,
              status: "held",
              hold: held.why,
              ...(held.symbols.length
                ? {
                    symbols: held.symbols.slice(offset, offset + limit),
                    symbolsPage: { total: held.symbols.length, offset, returned: Math.min(limit, Math.max(0, held.symbols.length - offset)) },
                  }
                : {}),
            };
          });
          const heldList = [...heldItems].map(([index, h]) => ({ index, why: h.why }));
          // The held items with more symbols than this answer lists, and the call that reads on (#2028).
          const heldMore = [...heldItems].flatMap(([index, h]) =>
            h.symbols.length > offset + limit
              ? [
                  {
                    index,
                    total: h.symbols.length,
                    // limit: 0 lists none: the call that lists them names a page size, so reading on always moves on (#2595).
                    next: limit
                      ? `Call codebase_extract with the same arguments and offset: ${offset + limit} (limit: ${limit}) for the next held symbols of item ${index}.`
                      : `Call codebase_extract with the same arguments and offset: ${offset}, limit: ${DEFAULT_HELD_SYMBOLS} for the held symbols of item ${index}.`,
                  },
                ]
              : []
          );
          // Reject items of the call that name a card, a relationship or an element were recorded before the decide could be held; a files item waits for the decide.
          const waiting = new Set(deferredFiles.map((f) => f.index));
          const recordedNow = rejectItems.flatMap((_, i) => (waiting.has(i) || problemAt.has(i) ? [] : [i]));
          const rejectNote =
            rejectItems.length && (recordedNow.length || waiting.size || rejectProblems.length)
              ? {
                  recorded: recordedNow,
                  ...(waiting.size ? { waiting: [...waiting], waitingNote: "a files item covers only the cards the decide items leave, so it waits for them: send it again with the decide" } : {}),
                  ...(rejectProblems.length ? { problems: rejectProblems.map((p) => ({ index: p.index, item: p.item, reason: p.message })) } : {}),
                }
              : null;
          return jsonResult(
            {
              changeset: changeset ? { id: changeset.id, name: changeset.name } : null,
              held: {
                items: heldList.length,
                message: heldMessage(heldList, shownIds.size),
              },
              // limit and offset page the held symbols, not the report: the report keeps its own default page (#2028).
              decide: batchReport(results as DecideResult[], { verbose: args.verbose, written: ["would-apply", "would-keep"] }),
              ...(heldMore.length ? { heldSymbols: heldMore } : {}),
              ...(rejectNote ? { reject: rejectNote } : {}),
              next: [
                `${rejectNote ? "No decide item was applied. " : "Nothing was staged or recorded. "}Read the held items' counts and symbols, then call codebase_extract again with the same decide items and confirm: true to apply them, or with narrower items${rejectNote ? ", and leave out the reject items recorded above (they would find nothing a second time)" : ""}.`,
              ],
            },
            { compact: true }
          );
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
          const current = await currentSnapshot(model, before, changeset ?? emptyChangeset(), update.id, update.layer);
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
        // An element the plan updates whose symbol is gone was probably renamed or moved: say so on the candidate (#1712).
        if (since && planForCards && plan.candidateDeletes.length) {
          const verified = await manager.load(planForCards);
          const verifiedPlan = verified ? await planFromModel(model, verified) : null;
          const updating = new Set((verifiedPlan?.elements ?? []).filter((e) => e.op === "update").map((e) => e.id));
          for (const d of plan.candidateDeletes) {
            if (!updating.has(d.id)) continue;
            d.plannedUpdate = true;
            d.detail += " The plan updates this element, so the symbol was probably renamed or moved: find the card that is it and update the element, or name its id in acceptDeletes to delete it anyway.";
          }
        }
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
            const current = await currentSnapshot(model, before, changeset ?? emptyChangeset(), d.id, d.layer);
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
              left.push(why.has(d.id) ? { ...d, detail: `${d.detail}. Not staged: ${why.get(d.id)}` } : d);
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
            ...(await stageReferences(crossPlan.references, batch, rewrites, model, before, changeset ?? emptyChangeset(), elements, now)),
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
            used: { forAdded: args.forAdded === true, files: !!args.files?.length },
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
        // What this call's decide items settle beyond staging. A kept rule goes in the project's
        // rules file; one not kept records each symbol or relationship it ruled out, as reject does,
        // so later runs in this checkout leave them out.
        if (!preview && !heldForWarming && (decided.rules.length || decided.byCard.size)) {
          const decidedIn = changeset?.name ?? name;
          let wrote = false;
          const recordNone = (ruleName: string, reason: string) => {
            for (const n of plan.byRule.get(ruleName)?.none ?? []) {
              const key = decisionKey(n.file, n.symbol);
              if (decisions.notElements[key]) continue;
              decisions.notElements[key] = notElementRecord(n, reason, "rejected", { name: decidedIn, id: changeset?.id ?? null }, now);
              recordedNow.push({ symbol: n.symbol, file: n.file, how: "rejected" });
              wrote = true;
            }
          };
          for (const d of decided.rules) {
            const r = d.compiled.rule;
            if (!d.keep && decideResults.find((x) => x.index === d.index)?.status === "no-match") continue;
            if (d.keep) {
              const saved = await saveProjectRule(projectRoot, { ...r, decided: { at: now, changeset: decidedIn } });
              if (saved.duplicateOf) {
                heldAlready.add(r.name);
                const result = decideResults.find((x) => x.index === d.index);
                if (result) result.notes = [...(result.notes ?? []), `The rules file already holds this rule as '${saved.duplicateOf}': not written again.`];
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
          for (const d of decided.byCard.values()) if (d.decision.kind === "none") recordNone(cardRuleName(d.index), d.reason);
          if (wrote) await writeDecisions(projectRoot, decisions);
        }
        // The files rejects that waited for this call's decide items: recorded now, or kept as rules.
        if (!preview && !heldForWarming && deferredTaken.length) {
          const decidedIn = changeset?.name ?? name;
          let wrote = false;
          for (const { card, reason, index } of deferredTaken) {
            if (keepAt(index) && deferredRuled.has(index) && !unkeepable(card)) continue;
            const key = decisionKey(card.file, card.symbol);
            if (decisions.notElements[key]) continue;
            decisions.notElements[key] = notElementRecord(card, reason, "rejected", { name: decidedIn, id: changeset?.id ?? null }, now);
            recordedNow.push({ symbol: card.symbol, file: card.file, how: "rejected" });
            wrote = true;
          }
          if (wrote) await writeDecisions(projectRoot, decisions);
        }
        if (!preview && !heldForWarming) {
          for (const rule of rulesToKeep.slice(keptBeforeDeferred)) keptUnder(rule.name, (await saveProjectRule(projectRoot, rule)).duplicateOf);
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
        const savedByThisCall = ruleReports.filter((r) => r.saved === "rules-file" && !heldAlready.has(r.rule) && !fileRules.some((f) => f.rule.name === r.rule)).map((r) => r.rule);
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
        const overrodeTotals = [...ruleOverrode.values()].reduce((o, x) => ({ decided: o.decided + x.decided, rejected: o.rejected + x.rejected }), { decided: 0, rejected: 0 });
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
        // A none item that was not kept is recorded in this checkout's .dr/, never in documentation-robotics/extraction-rules.yaml (#1994).
        const keptNone = decideResults.filter((r) => r.status === "kept" && r.as === "none").length;
        const recordedNone = decideResults.filter((r) => r.status === "applied" && r.as === "none" && r.rule).length;
        const decideSection = decideItems.length
          ? {
              decide: {
                ...shortened(batchReport(decideResults, { verbose: args.verbose, limit: args.limit ?? (args.detail === "full" ? undefined : COMPACT_ATTENTION), written: ["applied", "kept", "would-apply"] })),
                ...(recordedNone && !preview
                  ? {
                      rulesFile:
                        `${recordedNone} none item(s) were recorded as not elements for this worktree (not in git); ${PROJECT_RULES_FILE} was ${keptNone ? "written for the kept ones only" : "not changed"}. ` +
                        "keep: true on an item writes it to that file for every later run and checkout.",
                    }
                  : {}),
              },
            }
          : {};
        // What a rule did to Tier 0's suggestions, where the answer starts, never only as a nested count (#1424).
        const warnings = ruleWarnings(ruleReports, preview || heldForWarming);
        // detect_changes did not answer and git's changed lines stood in: said first, with what to do (#1991).
        const fallbackNotice = detection?.method === "git-hunks" ? detectionFallbackNotice(detection.fallback) : undefined;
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
            const found = findContentFolders(sources, rangeChanges?.changed, deadline);
            const written = scanWrittenDirectories(sources, rangeChanges?.changed, deadline);
            scans.contentFolders = found.candidates;
            scans.storeCandidates = [...found.candidates, ...written.candidates];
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
          contentChanges = groupContentChanges([...rangeChanges.changed].filter(notRead), [...rangeChanges.deleted.keys()].filter(notRead), contentFolders);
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
        keepList("sketchesToCheck", plan.sketchesToCheck);
        keepList("unjudged", plan.unjudged);
        keepList("heldDeletes", heldStale.candidateDeletes);
        keepList("heldSketches", heldStale.sketchesToCheck);
        keepList("suggestedLinks", suggestedLinks.map((r) => suggestedLinkItem(r, linkConflicts)));
        keepList("deleted", stagedDeletes);
        keepList("retyped", plan.retyped);
        keepList("outsideLayers", plan.leftOutByLayers);
        keepList("updated", updatedList);
        keepList("suggestedUpdates", suggestedUpdatesList);
        keepList("impacted", impactedList);
        keepList("rules", ruleReports);
        keepList("sharedHelpers", helpers.helpers);
        keepList("sharedTestHelpers", planned.sharedTestHelpers);
        keepList("unplacedWrites", unplacedWrites);
        keepList("unwiredTests", planned.unwiredTests);
        keepList("weakCalls", planned.weakCallPairs);
        keepList("unmodelledCalls", planned.unmodelledCalls);
        keepList("contradictedGaps", contradictedGaps);
        keepList("declaredSpecNotStaged", notInDeclaredSpec);
        keepList("retiredDecisions", plan.decisions?.retired ?? []);
        keepList("storeCandidates", storeCandidates);
        keepList("routeCandidates", routeCandidates);
        keepList("apiClientCandidates", apiClientCandidates);
        keepList("contentChanges", contentChanges);
        keepList("rangeFiles", rangeFiles ?? []);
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
              baseModified,
              createdAt: now,
              ...(runName ? { run: runName } : {}),
              cards: undecided,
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
            `and ${summary.relationships} relationship(s) into '${target}', and leave ${summary.cards} card(s) and ${summary.candidateDeletes} candidate delete(s).`;
          return jsonResult(
            asPreviewReads(preview, {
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
              ...decideSection,
              ...rejectSection(),
              ...helpersSection(),
              ...(ignore ? { ignoreCandidates: ignore } : {}),
              ...notElementsResult(onDisk, plan.skipped, [], 0),
              ...notRelationshipsResult(onDisk, relationshipsSkipped, [], 0),
              next: [
                ...(preview
                  ? ["To run it, call codebase_extract with the same arguments and no preview."]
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
                ...(ignore ? [ignoreStep(ignore)] : []),
              ],
              durationMs: Date.now() - startedAt,
            }),
            { compact: true }
          );
        }

        // The changeset active before: the one active now, or (on a later run, when the extraction
        // changeset is already active) the one the first run replaced, while it is still staged.
        const activeId = await manager.getActiveId();
        let previousActive: { id: string; name: string } | null = null;
        if (activeId && activeId !== changeset?.id) {
          const prev = await manager.load(activeId);
          previousActive = { id: activeId, name: prev?.name ?? activeId };
        } else if (storedBefore?.previousActive) {
          const prev = await manager.load(storedBefore.previousActive.id);
          if (prev?.status === "staged") previousActive = { id: prev.id!, name: prev.name };
        }
        // The record keeps the plan the first run replaced: that is the plan this as-built side
        // verifies, even when a later run happens while another changeset is active. The next
        // steps verify against it too; the result's previousActive still says what this run replaced.
        let recordedPrevious = previousActive;
        // With a plan named the active changeset is untouched; say which one it is (#1761), since previousActive is null then.
        const stillActive = namedPlan && activeId ? { id: activeId, name: (await manager.load(activeId))?.name ?? activeId } : null;
        // A plan named in the call is the plan, and nothing was replaced as the active changeset.
        if (namedPlan) {
          previousActive = null;
          recordedPrevious = namedPlan;
        } else if (storedBefore?.previousActive && storedBefore.previousActive.id !== previousActive?.id) {
          const first = await manager.load(storedBefore.previousActive.id);
          if (first?.status === "staged") recordedPrevious = { id: first.id!, name: first.name };
        }
        // Only a plan is verified: an active reconcile, bootstrap or record replaced by this run is not the plan its
        // as-built side is compared with (#2525), so a since run then decides its purpose as with no plan active.
        if (!namedPlan && recordedPrevious) {
          const replaced = await manager.load(recordedPrevious.id);
          if (replaced && (await purposeOf(projectRoot, replaced)).purpose !== "plan") recordedPrevious = null;
        }

        // The purpose of the changeset this run makes (#1370): decided once and kept in the run's
        // record, so a changeset created later for waiting cards declares the same. A run into a
        // changeset that already holds one keeps the purpose recorded then.
        let purposeDecision: ExtractionPurposeDecision | undefined;
        if (since) {
          const earlier = stored?.purpose
            ? readPurpose({ purpose: stored.purpose, verifies: stored.verifies, scope: stored.since ? { since: stored.since, codeCommit: stored.gitHead } : undefined })
            : undefined;
          const planNamed = (id?: string) => (id ? { id, name: allKnownNames.get(id) ?? id } : undefined);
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
                    ? `A verification record, never landed.${earlier.verifies ? ` It verifies the plan '${planNamed(earlier.verifies)!.name}'.` : " It found no staged plan to verify."}`
                    : "A reconcile: landing it reconciles the model with the code it read.",
              }
            : decideExtractionPurpose({
                since,
                gitHead: head,
                explicit: args.purpose,
                previousActive: namedPlan ? null : recordedPrevious,
                plan: namedPlan,
                sinceCommit: (deps.resolveCommit ?? resolveCommit)(codebaseRoot, since),
                reconciledCommit: model.manifest.reconciled?.read_commit ?? model.manifest.reconciled?.code_commit,
                stagedPlans,
              });
        }

        // A run makes a changeset only to stage into it: a run that stages nothing leaves its cards
        // and candidate deletes for the agent without creating or activating an empty changeset
        // (which would then sit in project_status as the next thing to resume).
        const stages = batch.length > 0 || rewrites.length > 0;
        const hasWork = stages || undecided.length > 0 || plan.candidateDeletes.length > 0 || suggestedLinks.length > 0;
        let created = false;
        let active = !!changeset && activeId === changeset.id;
        // With intent the caller has a confirmed purpose for the changeset: it is created for the
        // cards too, so their elements are staged into one of the right purpose, with no changeset_create detour.
        // A reconcile or bootstrap the caller asked for (intent, or a changeset named) is made even when it
        // stages nothing (#1331): landing it as it is records that the model matches the code it read.
        // A verification record of a plan that staged nothing is not: there is nothing to record.
        const declaredPurpose = purposeDecision?.declaration.purpose ?? (since ? "reconcile" : "bootstrap");
        const emptyReconcile = !changeset && !hasWork && !layers && (!!args.intent || !!args.changeset) && RECONCILING_PURPOSES.includes(declaredPurpose as ChangesetPurpose);
        if (changeset ? hasWork : stages || (!!args.intent && hasWork) || emptyReconcile) {
          if (!changeset) {
            // Its purpose: a verification record of the plan active before (verify mode), a
            // reconcile (since, no plan) or a bootstrap (the whole code).
            changeset = await manager.create(
              name,
              args.intent ?? `As-built extraction of the code at ${head.slice(0, 7)}${since ? `, files changed since ${since}` : ""}. Staged by codebase_extract.`,
              { kind: "extract" },
              purposeDecision?.declaration ?? extractionPurpose({ since, gitHead: head, previousActive: recordedPrevious })
            );
            created = true;
          }
          try {
            // The founding rule at the write: nothing is staged without the agent's decision (#1492).
            assertAgentDecided(batch);
            await manager.stageMany(changeset.id!, batch, rewrites);
          } catch (error) {
            // A changeset this run made and couldn't fill is not left behind.
            if (created) await manager.delete(changeset.id!).catch(() => undefined);
            throw error;
          }
          // Activate last, once staging has succeeded.
          // With a plan named, the active changeset is left as it was (#1352).
          if (!namedPlan && activeId !== changeset.id) await manager.setActive(changeset.id!);
          active = !namedPlan || activeId === changeset.id;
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
          // What a stale index holds out is this pass's own (#2609): which files are stale changes between runs, so an earlier run's held items are never carried.
          for (const held of ["heldDeletes", "heldSketches"] as const) {
            if (runLists[held]) merged[held] = runLists[held];
            else delete merged[held];
          }
          // The account is of the whole range already: this pass's entries, and the earlier run's for the files it didn't read (#2632).
          if (runLists.rangeFiles) merged.rangeFiles = runLists.rangeFiles;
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
        const carriedCards = narrowedRun ? (carrySource?.cards ?? []).filter((c) => !nowCards.has(c.cardId) && !decidedKeys.has(decisionKey(c.file, c.symbol)) && !(wantedFiles && c.file && fileMatches(c.file, wantedFiles))) : [];
        const carried = new Set(carriedCards.map((c) => c.cardId));
        // An extended reconcile (#2525): the decided cards whose files the new commits changed are listed with their decision,
        // for the agent to read again; they stay decided, never silently. Cards the commits left alone stay decided as they were.
        const changedDecided = extension ? decidedCardsChanged((deps.filesChanged ?? filesChangedBetween)(codebaseRoot, extension.from, extension.to), storedBefore, decisions.notElements) : undefined;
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
          const matching = matchPlannedElements(matchPlan, built);
          const rank = { candidates: 0, none: 1, staged: 2 } as const;
          // A planned symbol with no card may be one a recorded rejection stopped, which the answer says (#2684).
          const { rejectionOf, errors } = await recordedRejections(projectRoot, await manager.listMetadata(), decisions.notElements);
          rejectionsUnread = errors;
          coverage = planCoverage(plannedRefs, matching.pairs, undecided, {
            // Updates this run stages, and ones an earlier call or model_update already staged (before holds them as updated).
            staged: new Set([...plan.updates.map((u) => u.id), ...plannedUpdates.filter((u) => before.elements.get(u.id)?.status === "updated").map((u) => u.id)]),
            suggested: new Set(plan.suggestedUpdates.map((u) => u.id)),
          }, rejectionOf).sort((a, b) => rank[a.status] - rank[b.status] || a.planned.localeCompare(b.planned));
        }
        const coverageCounts = {
          total: coverage.length,
          staged: coverage.filter((c) => c.status === "staged").length,
          candidates: coverage.filter((c) => c.status === "candidates").length,
          none: coverage.filter((c) => c.status === "none").length,
        };
        keepList("planCoverage", coverage);
        const pendingPath = path.join(extractDir(projectRoot), PENDING_FILE);
        const lastRunPath = path.join(extractDir(projectRoot), LAST_RUN_FILE);
        const uncommittedHashes = saved ? saved.run.uncommitted : await uncommittedAsRead();
        const uncommittedRecord: Pick<StoredCards, "uncommitted"> = Object.keys(uncommittedHashes).length ? { uncommitted: uncommittedHashes } : {};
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
              ...stagedAs(a.name, a.attributes),
              ...(a.defaulted?.length ? { defaulted: a.defaulted } : {}),
              origin: addOrigins.get(a.id)!,
            });
          }
          // The links the agent accepted from the suggestions stay recorded: one it unstages later is its decision that the link is wrong.
          const stagedRelationships = [...new Set([...relationshipsBefore.still, ...relationships.map(relationshipKey)])];
          const record: StoredCards = {
            changesetId: changeset.id!,
            changesetName: changeset.name,
            gitHead: head,
            since: since ?? null,
            ...(since && changes?.base ? { base: changes.base } : {}),
            layers: recordLayers ?? null,
            baseModified,
            ...(runName ? { run: runName } : {}),
            ...(runBasis ? { basis: runBasis } : {}),
            previousActive: recordedPrevious,
            ...(namedPlan ? { planNamed: true } : {}),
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
          await writeCardsRecord(projectRoot, changeset.id!, record);
          // The record makes a changeset this run didn't create extraction's: it declares so.
          await declareExtractionPurpose(projectRoot, manager, changeset, record);
          // Waiting cards this changeset now holds.
          if (pending?.changesetName === changeset.name) await rm(pendingPath, { force: true });
        } else if (undecided.length || plan.candidateDeletes.length || suggestedLinks.length || plan.suggestedUpdates.length || storeCandidates.length || contentChanges.length) {
          const record: StoredCards = {
            changesetId: "",
            changesetName: name,
            gitHead: head,
            since: since ?? null,
            ...(since && changes?.base ? { base: changes.base } : {}),
            layers: recordLayers ?? null,
            baseModified,
            ...(runName ? { run: runName } : {}),
            ...(runBasis ? { basis: runBasis } : {}),
            previousActive,
            ...(namedPlan ? { planNamed: true } : {}),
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
            baseModified,
            ...(runName ? { run: runName } : {}),
            ...(runBasis ? { basis: runBasis } : {}),
            previousActive,
            ...(namedPlan ? { planNamed: true } : {}),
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
        const viewArg = viewAfterRun ? viewCallArgs(args) : "";
        const cards = page(viewed, viewAfterRun ? (args.page ?? 1) : 1, effectivePageSize);
        // More cards than a page: the answer is the groups, and the cards are read by view and page.
        const grouped = !viewAfterRun && shown.length > effectivePageSize;
        // Cards the plan's elements name (verify mode): stage them as the planned type, by card.
        const plannedCards = shown.filter((c) => c.planned).length;
        const changedCards = rangeOnly ? 0 : shown.filter((c) => c.changedInRange).length;
        const changesetRef = changeset ? { id: changeset.id!, name: changeset.name } : null;
        // The impacted list in full once per extraction: a later run with the same list gives its count (#1350).
        const impactedRepeated =
          impactedList.length > 0 && !!storedBefore?.lists?.impacted && JSON.stringify(storedBefore.lists.impacted) === JSON.stringify(impactedList);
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
        const notReadNote = filesNotRead
          ? ` ${filesNotRead} of the range's ${rangeChanges!.changed.size} changed file(s) gave no symbol to compare: scope.notRead names them by reason (${RANGE_FILES_CALL}). Read their diffs: nothing here says the model matches them.`
          : "";
        const thisCode = filesNotRead || unseenStep ? "the code this run read" : "this code";
        const noneRead = `no symbol was read from ${rangeChanges ? `the range's ${rangeChanges.changed.size} changed file(s)` : "the code"}, so nothing was compared with the model`;
        const baseMessage = !hasWork
          ? verifyMode && !changeset
            ? contradiction
              ? `Nothing staged, but the code disagrees with the model: ${contradiction} No as-built changeset was created; ${previousActive ? `'${previousActive.name}' is still active.` : `the plan is '${recordedPrevious!.name}'.`}`
              : `Nothing to stage: ${nothingRead ? noneRead : filesNotRead ? "nothing this run read differs from the model" : "nothing in the range is observable to extraction or differs from the model"}. No as-built changeset was created; ${previousActive ? `'${previousActive.name}' is still active.` : `the plan is '${recordedPrevious!.name}'.`}`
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
              `${changedCards ? ` (${changedCards} changed in the range)` : ""} and ${plan.candidateDeletes.length} candidate delete(s) are left for you to decide; ` +
              `to stage any, call codebase_extract with ${runCallArgs({ changeset: name, since })} and intent: "<what this extraction is for>": it makes the changeset and keeps these cards for it. A plan you already have goes in plan, with since, never in changeset (next says how).`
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
        const message = baseMessage ? `${baseMessage}${unseenStep ? ` ${unseenStep}` : ""}${!hasWork ? `${outsideNote}${notReadNote}` : ""}${sketchesNote}${contentNote}` : baseMessage;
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
        const renderAnswer = (items: Array<Partial<UndecidedCard>>, fit: PageFit) => {
        // A compact answer shows the totals of the lists that are suggestions and bulk, and keeps the ones that need attention.
        const bulk = fit.compact ? 0 : fit.listLimit;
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
              : {}),
            previousActive,
            ...(namedPlan ? { stillActive } : {}),
            ...(extension ? { extended: extendedAnswer(extension, changedDecided) } : {}),
            ...(message ? { message } : {}),
            ...waitingSection(),
            ...(runNotSaved ? { runNotSaved } : {}),
            // No changeset yet (nothing staged): say how the purpose gets onto one, since changeset_create takes no purpose argument (#1731).
            ...(purposeDecision
              ? {
                  purposeNote: changesetRef
                    ? purposeDecision.note
                    : `${purposeDecision.note} Nothing was staged, so no changeset has this purpose yet: changeset_create with name: "${name}" (it takes no purpose argument) ` +
                      `makes it a ${purposeDecision.declaration.purpose} from this run's record, or call codebase_extract again with changeset: "${name}" and intent.`,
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
                    // Listed for the agent to check, not a bulk suggestion: a compact answer keeps them (#2433), and one held to the budget says the call that lists them.
                    ...capped(contentChanges, fit.compact ? COMPACT_CONTENT_CHANGES : fit.listLimit, "contentChanges"),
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
                    ...capped(storeCandidates, bulk, "storeCandidates"),
                    // Shortened with the other lists (bulk): 10 at most, none in a compact answer or a shortened one (#2589).
                    ...(unplacedWrites.length ? { unplacedWrites: { ...capped(unplacedWrites, Math.min(bulk ?? 10, 10), "unplacedWrites"), note: "Write calls whose directory the reader could not place (a bare file name, an argument): listed to check, not candidates." } } : {}),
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
                    ...(linksOutsideRange > 0 ? { linksOutsideRange: { count: linksOutsideRange, note: "Links whose calls, usages and imports the range did not touch (both ends untouched symbols that share a changed file): left out of a since run, not rejected. A run without since lists them." } } : {}),
                    ...(suggestedLinks.length
                      ? {
                          links: {
                            byEdge: tally(suggestedLinks, linkEdge),
                            byPredicate: tally(suggestedLinks, (r) => r.predicate),
                            ...capped(suggestedLinks.map((r) => suggestedLinkItem(r, linkConflicts)), bulk, "suggestedLinks"),
                            note:
                              "Relationships the edge mapping suggests from CBM edges (a call, a usage, a test file's name): none is staged, because a call is not a rule for how the code is modelled. " +
                              "Each carries its evidence (the edge, up to three call sites, the best resolution confidence and how it was resolved, and rolledUpEnds when a symbol with no element counts as its class's or module's element, or the element sourced at its whole file). You decide: read a sample against the code, " +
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
                      "Call-graph links left out because the index matched them by name: reason name-matched is a low-confidence call nothing corroborates; " +
                      "member-of-unreferenced-class is a read, write or call of a class member (Xform.pts) from a file that never imports, calls or names the class. " +
                      "They are hints, not drift: read the code, and wire a real one with relationship_add.",
                  }
                : {}),
              // Calls to code no element names: no link is suggested for them, the agent decides what to model.
              ...(planned.unmodelledCalls.length
                ? {
                    unmodelledCalls: {
                      ...capped(planned.unmodelledCalls, fit.compact ? 0 : Math.min(fit.listLimit ?? 20, 20), "unmodelledCalls"),
                      note:
                        "Calls from an element's code to code no element names and no element contains (its class or module, or an element sourced at its whole file), so no link is suggested: " +
                        "a function or class that only shares the callee's file is not what the call reaches. nameOnlyCalls counts the calls the index matched by the name alone, with no import of the callee's file that it resolved: read the caller before you believe those (callees with only such calls sort last). Read the callee: model it (model_add), or leave it out when it is a detail of its callers.",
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
                "Suggested deletions, none staged on their own: the index no longer finds the element's code (file-deleted, symbol-missing) or its reference never matched (reference-never-matched), " +
                "or the file was renamed (file-renamed; replacedBy names the element at the new path). A route the code no longer has may name replacedByRoute (a route that is it with segments added: a suggestion from the path, never a rule) or replacementCandidates (several equally close); move the element's relationships onto its replacement before deleting it. A candidate with movedTo names the cards for its symbol in another file: it probably moved, so update the element (model_update) rather than delete it and add a card's symbol as a second one; acceptDeletes with all leaves it out. Each has its evidence. Read the code, then acceptDeletes (by evidence, files or ids) for the ones that are really gone, " +
                "or model_delete one. An element that stays and still references a suggested delete blocks it (detail says so). staged.deleted lists the ones you accepted.",
            },
            ...(plan.sketchesToCheck.length
              ? { sketchesToCheck: { ...capped(plan.sketchesToCheck, bulk, "sketchesToCheck"), note: SKETCHES_TO_CHECK_NOTE } }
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
            ...notElementsResult(decisions, plan.skipped, recordedNow, cleared, bulk, args.verbose),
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
                  pageSize,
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
                          ...(cards.page < cards.pages && !fit.readOn
                            ? { more: `Call codebase_extract with ${viewArg}page: ${cards.page + 1} for the next cards (a read: nothing is extracted).` }
                            : {}),
                        }
                      : {}),
                  },
                  layout
                ),
            ...(planned.unwiredTests.length || planned.inferredTests || planned.sharedTestHelpers.length
              ? {
                  testLinks: {
                    ...(planned.inferredTests ? { inferredFromFileName: planned.inferredTests } : {}),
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
                      "sharedHelpers are elements many test files call and none is named after: no tests link was staged for them. " +
                      "Each unwired file lists candidates, the elements its calls or its name point at: work for you to check, then wire with relationship_add (testcasesketch tests <element>). " +
                      "A wrong group of test links goes in reject as {files: <test file or glob>, predicate: \"tests\", reason}.",
                  },
                }
              : {}),
            ...rejectSection(),
            ...budgetSection,
            ...rulesSection(bulk),
            ...decideSection,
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
                    items: fit.compact
                      ? compactCoverage(coverage.filter((c) => c.status !== "staged"))
                      : capped(
                          coverage.filter((c) => c.status !== "staged"),
                          Math.min(fit.listLimit ?? 30, 30),
                          "planCoverage"
                        ),
                    note:
                      "The plan's added and updated elements that code can show, against this as-built side (an update is staged when this run stages it; a suggested update is a candidate until you accept it). candidates: no as-built element yet, and these cards could be it " +
                      "(stage a card with decide: [{card, as: <the planned type>, reason}] when it is that element). none: nothing in the range is a candidate. " +
                      "items lists those two; the staged ones are counted. One file can back elements in several layers, so staging one does not cover another.",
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
              ...(!hasWork
                ? verifyMode
                  ? changesetRef
                    ? nextSteps(changesetRef, recordedPrevious, 0, plan, 0, since, undefined, false, !!namedPlan, stillActive)
                    : [...verifyNothingSteps(recordedPrevious!, since!, filesNotRead > 0), ...(plan.sketchesToCheck.length ? [sketchesToCheckStep(plan.sketchesToCheck.length)] : [])]
                  : plan.sketchesToCheck.length
                    ? [sketchesToCheckStep(plan.sketchesToCheck.length)]
                    : []
                : withCardHints(
                    changesetRef
                      ? nextSteps(changesetRef, recordedPrevious, cards.pages, plan, changedCards, since, fit.readOn, grouped, !!namedPlan, stillActive)
                      : pendingSteps(name, recordedPrevious, cards.pages, plan, changedCards, since, fit.readOn, grouped, !!namedPlan),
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
            ], args.detail === "full"),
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
        await lock.release().catch(() => undefined);
      }
    });
  };
  return withListAfterDecision(runHandler);
}

/**
 * A decide, acceptLinks or acceptDeletes call that also names list (#2564): the decisions are applied in a run, and the list is then read
 * from the record that run left, so the suggested links (or any list) a decision leaves come in the answer of the call that made it, not a
 * second call. The list comes under `listRead`, held to the compact budget with the whole answer: the call for the rest is in it.
 * A call without both, or one whose run answered an error, goes to the handler as it is.
 */
function withListAfterDecision(run: (args: RawCodebaseExtractArgs, context?: McpToolContext) => Promise<CallToolResult>) {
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
    // The list is read from the record the run left, in pages that keep the whole answer within the compact budget.
    for (let held = limit ?? 20; ; held = Math.max(1, Math.floor(held / 2))) {
      const read = await run(
        { rootPath: rawArgs.rootPath, ...(changesetName ? { changeset: changesetName } : {}), list, limit: held, offset, rule, linkFilter, groupBy, groupDepth },
        context
      );
      if (read.isError) return read;
      const listRead = JSON.parse(textOf(read)) as Record<string, unknown>;
      // What the run's own answer already says (the changeset, its scope, the record's notes) is not repeated.
      for (const key of ["changeset", "scope", "pending", "created", "stale", "otherRecords", "warning", "message"]) delete listRead[key];
      const combined = jsonResult({ ...answer, listRead }, { compact: true });
      if (held === 1 || Buffer.byteLength(textOf(combined)) <= COMPACT_BUDGET_BYTES) return combined;
    }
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
    "Read cards with view (a filter; {} for all) and page; read any shortened list in full with list, limit and offset. Every list gives its true total " +
    "and, when shortened, the call for the rest. " +
    "Stages only what you decided and what differs from the model (matched by source file and symbol): new symbols are cards with a suggestion, and what the code says about an element the model has is a suggested update (suggestedUpdates), neither staged until you decide. " +
    "A run saves what it read, in this checkout's git-ignored .dr/ (source text of the files it read included): a later call that decides, accepts, rejects or previews is planned from it and reads no code (scope.savedRun). " +
    "What it decides on a file that changed since that run waits, listed in waiting with the call that reads the file, and the call's other decisions apply; unjudged lists elements whose files that run did not read. " +
    "Relationships (from calls and other CBM edges, and tests links inferred from a test file's name) and deletions are suggestions: suggested.links lists each relationship with its evidence (the edge, call sites, resolution confidence) and candidateDeletes each element whose code is gone (file-deleted, symbol-missing, ...), and nothing is staged for either until you accept it, in bulk, with acceptLinks (by edge, predicate, files, source, target, minConfidence, keys or all) or acceptDeletes (by evidence, files, ids or all), as your own decision (origin agent); list: \"suggestedLinks\" with linkFilter reads them by the same conditions. since (a git ref) limits it to " +
    "files changed since then, for verifying a branch (read the diff and the code too: a change no card shows is yours to find and stage): its cards are the symbols the range changed, and the symbols it did not touch are counted " +
    "(undecided.untouched; view: {changed: false} lists them). With a plan active before a since run, or named with plan (a staged changeset's id or name; the active changeset is then left alone, the as-built changeset is not made active and verifies that plan), planCoverage pairs the plan's elements with the as-built side as changeset_verify does (id, name, source file and symbol; a probable pairing says why) and lists those with " +
    "no as-built element yet, with the cards that could be them. " +
    "With since, scope.changedSymbols says how changed symbols were found (the analyzer's detect_changes, or git's changed " +
    "lines, with why; detectChangesFallback, first in the answer, says when detect_changes failed and what to do next), and impacted lists existing elements whose code calls changed code: review hints, never staged. " +
    "With since, scope accounts for every changed file: scope.files counts them by what became of them, scope.read names the ones read, scope.notRead the ones nothing was read from, by reason (read their diffs: nothing says the model matches them), and list: \"rangeFiles\" lists them all. " +
    "Extraction reads no card from files that are not code (fixtures, sample projects, data files): with since, the ones the range changed come back as contentChanges, grouped by folder, and folders that code names by path " +
    "come back as storeCandidates, each with the code that names it, what the folder holds and a suggested FILE_STORE database, and so do directories the code writes (caches, settings folders), each with its writers, readers and the lines that digest values to name an entry (keyDerivation, for the access pattern's keyCondition). Both are evidence for you to check, never drift, and nothing is staged for them: " +
    "decide from the code whether a folder is state the code uses as files, then model_add it and link the code and tests that access it. " +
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
    "The changeset (default extract-<sha>) is created and made active when the run stages something, or when intent is given (the confirmed purpose, used as its description); " +
    "a run that only leaves cards or candidate deletes creates nothing and says which changeset to create first. previousActive is the one " +
    "active before the first run (null when plan is named: the run replaces nothing, and stillActive says which changeset is active after it). A run, and a view (page 1), indexes first when the code is not indexed or the index is stale (index.indexedFirst says why and how long it took; a view then re-runs, so its cards are of this commit; " +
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
