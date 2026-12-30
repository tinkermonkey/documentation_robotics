/**
 * codebase_verify — compare what the code analyzer found in the code with the model, layer by
 * layer, as structured data: HTTP routes against API operations (analyzers/verify-engine.ts), and
 * SQL tables, infrastructure and test cases against the data-store, technology and testing layers
 * (analyzers/layer-verify.ts). A model element sourced to a file the analyzer didn't index is
 * reported as not indexed, not as drift. `status` leads the result: each layer is in step,
 * partial, drifted or not checked (analyzers/verify-status.ts), and a layer with anything left
 * uncompared is never reported as in step. The same report as `dr analyzer verify --json`, through
 * the analyzer's verify(), except for the default layers: this tool checks every layer with a
 * check, while `dr analyzer verify` without --layer checks only the API layer. Read-only.
 *
 * `since` (a git ref), `files` (paths and globs) and `detail` read one PR's drift in one call (#2508, #2531): `since` marks
 * the entries, links and rows the range's changed files touch (`in_range`), lists them first and counts the rest, and marks
 * each drift entry with `difference_at_base` (analyzers/difference-at-base.ts, #2315), which the drift lists are ordered by
 * before `in_range`; `files`
 * narrows the lists and counts what it left out (analyzers/verify-scope.ts). Both leave the statuses and summary whole, and say
 * when `since` names a local branch behind its upstream (`sinceWarning`, analyzers/code-changes.ts).
 *
 * It needs a usable index (codebase-shared.ts judgeIndex): when there is none, a run is in
 * flight, or source files changed in commits since the last one, it says so and points at
 * codebase_index. Uncommitted edits newer than the index give a warning, not a refusal.
 */

import { z } from "zod";
import { filesArgument, limitArgument, sectionsArgument, sinceArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { splitVerifyLayers, VERIFIABLE_LAYERS } from "../../analyzers/active-analyzer.js";
import { apiLayerReport } from "../../analyzers/verify-engine.js";
import { readDifferenceAtBase } from "../../analyzers/difference-at-base.js";
import { suggestionDriftFor } from "../../analyzers/suggestion-drift.js";
import { parseRouteReference, routeReference } from "../../analyzers/extraction-plan.js";
import { findApiClientCandidates } from "../../analyzers/cards/api-client-candidates.js";
import { readCodebaseFiles } from "../../analyzers/codebase-files.js";
import {
  checkConsumedApis,
  countConsumedApis,
  consumedApiGroups,
  type GroupedConsumedApi,
  CONSUMED_APIS_NOTE,
  type CheckedElement,
  type ConsumedApiCheck,
} from "../../analyzers/consumed-api-check.js";
import type { LayerVerifyEntry, LayerVerifyReport, NotCheckedGroup, VerifyReport, VerifySummary } from "../../analyzers/types.js";
import { PagedLists, type MultiListPage, type PageArgs } from "../../core/list-page.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES, nextPageCall, USEFUL_PAGE } from "../../core/paging.js";
import { compactJson, detailField, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { codeChangesSince, sinceWarning } from "../../analyzers/code-changes.js";
import { VerifyScope, verifyScopeBlocks } from "../../analyzers/verify-scope.js";
import { ChangesetGraph, type GraphElement } from "../../core/changeset-graph.js";
import { Changeset } from "../../core/changeset.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { elementLocations } from "../../core/code-matcher.js";
import type { Model } from "../../core/model.js";
import { codebaseVerifyInterpret } from "../../core/verify-interpret.js";
import {
  routeHandlerContradictions,
  type ContradictedByHandler,
  type LocatedElement,
} from "../../core/accepted-gaps-verify.js";
import {
  analyzerNotFoundError,
  canonicalRoots,
  defaultCodebaseToolDeps,
  refreshIndexCall,
  requireFreshIndex,
  staleIndexSection,
  type CodebaseToolDeps,
} from "./codebase-shared.js";
import { holdStaleFiles } from "../../analyzers/verify-stale.js";

/**
 * Entries returned per list by default. A page size and a size target (four layers of findings in
 * the 15 KB compact budget, #2553), never a cut-off: every list gives its true total and the offset
 * of its next page.
 */
export const VERIFY_PAGE_SIZE = 50;
/**
 * The size the default page aims at, in bytes of the printed result. Without a limit the page is
 * the most entries per list (VERIFY_MIN_PAGE_SIZE to VERIFY_MAX_PAGE_SIZE) that fit it: all of them
 * still reachable. An explicit limit is a ceiling on that (#1895).
 */
export const VERIFY_SIZE_TARGET = COMPACT_ANSWER_BYTES;
export const VERIFY_MIN_PAGE_SIZE = 1;
/** The most entries per list a default page holds, however small they are. */
export const VERIFY_MAX_PAGE_SIZE = 1_000;
/** How many of the lists a page stops short of `more` names; page.totals has every length. */
const NAMED_SHORT_LISTS = 4;

/**
 * The lists of a result, by the name `page.totals` gives them under a layer (`testing.relationships.tests_to_check`
 * is `relationships.tests_to_check` of the testing layer; `api.matched` is the top-level `matched`). `sections` takes
 * these names: the same list of every layer asked for. `consumedApis` is the consumed-APIs block's findings, grouped;
 * `acceptedGaps.contradicted` the top-level accepted gaps the code contradicts.
 */
export const VERIFY_SECTIONS = [
  "matched",
  "in_graph_only",
  "in_model_only",
  "not_indexed",
  "ignored",
  "suggested_to_check_groups",
  "test_files",
  "not_checked",
  "relationships.matched",
  "relationships.in_graph_only",
  "relationships.tests_to_check",
  "relationships.inferred_to_check",
  "relationships.accepted_gaps",
  "relationships.ignored",
  "acceptedGaps.contradicted",
  "consumedApis",
] as const;

/** The section a list belongs to: a not-checked group's ids (`not_checked[0].ids`) are the `not_checked` section. */
export const sectionOfList = (name: string): string => name.replace(/^not_checked\[\d+\]\.ids$/, "not_checked");

/** Which lists carry entries when `sections` is given; undefined when it is not (every list does). */
export function sectionIncluder(sections: readonly string[] | undefined): ((name: string) => boolean) | undefined {
  if (!sections || sections.length === 0) return undefined;
  const wanted = new Set(sections);
  return (name) => wanted.has(sectionOfList(name));
}

/**
 * What a default answer gives up, in this order, while some list would get fewer than {@link USEFUL_PAGE}
 * entries (#2673, #2811). An answer with room gives up nothing. First the explanation (the not-checked
 * groups in brief, no `checks`, no empty rows), then the lists nobody has to read, then the long
 * to-check lists, then the suggestion groups, which are never differences. What is left out is counted,
 * and `sections` reads it.
 */
export const GIVES_WAY: ReadonlyArray<readonly string[]> = [
  [],
  ["matched", "relationships.matched", "ignored", "relationships.ignored", "relationships.accepted_gaps", "not_checked"],
  ["relationships.tests_to_check", "relationships.inferred_to_check", "test_files"],
  ["suggested_to_check_groups"],
];
export { USEFUL_PAGE };
/**
 * In brief, the recorded rejections and the kept rules when none of them held anything out of this
 * report: their counts alone, without the file and the sentence about it.
 */
function nothingApplied(report: VerifyReport): Record<string, unknown> {
  const none = (applied: Record<string, number> | undefined) => Object.values(applied ?? {}).every((n) => n === 0);
  const { rejections, rules } = report;
  return {
    ...(rejections && !rejections.error && none(rejections.applied) ? { rejections: { found: rejections.found, recorded: rejections.recorded, applied: rejections.applied } } : {}),
    ...(rules && !rules.error && none(rules.applied) ? { rules: { read: rules.read, applied: rules.applied } } : {}),
  };
}

/** A wider line than the other tools': indentation was a seventh of the answer's size budget. */
const VERIFY_LINE = 1_000;

const inputSchema = {
  layers: z
    .array(z.string())
    .optional()
    .describe(`Layers to verify (default: all of ${VERIFIABLE_LAYERS.join(", ")}, the layers with a check); others are listed as not verified.`),
  limit: limitArgument(
      `The most entries to return from each list (default: as many as fit the ${Math.round(VERIFY_SIZE_TARGET / 1024)} KB compact budget, ` +
        `${VERIFY_MIN_PAGE_SIZE} to ${VERIFY_MAX_PAGE_SIZE}; a limit of yours may fill the ${Math.round(DEFAULT_ANSWER_BYTES / 1024)} KB one tool result holds; page.limit says what was used). A page size, not a cut-off: ` +
        "statuses, coverage and summary counts are over everything, and page.totals gives every list's true length (under since or files, the lists as scoped: range and filter count the rest)."
    ),
  summary: z
    .boolean()
    .optional()
    .describe(
      "Return only the summary: each layer's status, coverage and summary counts, page.totals (every list's true length), interpret and scope, with no entries. " +
        "Read it first on a large model, then call again with layers: [one layer] for that layer's entries."
    ),
  sections: sectionsArgument(
    VERIFY_SECTIONS,
    "Only these lists carry entries (default: every list, but a large answer gives the page to the differences and counts the rest): the others are counted in page.totals and left empty, and the explanation the first answer carried is not repeated. " +
      "A section is the same list of every layer asked for (testing's relationships.in_graph_only, and the api layer's, are both `relationships.in_graph_only`; narrow with layers). " +
      "consumedApis lists the consumed-API findings grouped per element; without it the answer holds only their counts."
  ),
  since: sinceArgument(
    "A git ref (branch, tag or commit): marks (in_range: true) every entry, link and test-file row in a file the range since its merge base with HEAD changed or deleted (uncommitted edits included), " +
      "lists those first and counts the rest per list under range, so a PR's drift is read in one call. The file is the grain of in_range. Drift entries (in_graph_only, in_model_only, relationships.in_graph_only) also say difference_at_base: whether the same difference was there at the merge base (absent, present or unknown), read from the base's files and model; those lists put absent first, then unknown, then present, in_range first within each. Nothing is hidden or decided: statuses, coverage and summary stay over everything. " +
      "A local branch behind its upstream (a main not pulled) widens the range to earlier work: the answer's sinceWarning says so and names the upstream (origin/main) to pass."
  ),
  files: filesArgument(
    "A file, a folder or a glob from the codebase root (cli/src/mcp/, cli/src/**/*.ts; * stays in one folder), or a list: every list holds only the entries in matching files (a link when an end of it is in one), " +
      "and filter counts what it left out per list. With since, the entries of these files in the range come first (on the drift lists, after the order by difference_at_base)."
  ),
  detail: detailField().describe(
    "full: every list, and not_checked whole, however little fits a page. With since, compact (the default) lists only the in-range entries and the drift entries absent at the base (or unknown for a reason of their own), and counts the others (range.lists). summary: true is the counts alone."
  ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Skip this many entries of each list: repeat the call with the same arguments and the result's page.nextOffset for the next page."),
  rootPath: rootPathSchema,
};

export type CodebaseVerifyArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/** What a first answer says about its reach, so its findings aren't read as more than they are. */
export const VERIFY_SCOPE =
  `codebase_verify checks the ${VERIFIABLE_LAYERS.join(", ")} layers against the code, each only in part (a layer's \`checks\`, also in the summary: true answer, says what is compared): it says nothing about the rest. ` +
  "A partial or unchecked layer is not in step, nor is a drifted one. Nothing under not_checked, tests_to_check, inferred_to_check, suggested_to_check or not_indexed is drift.";

/** Said when the code serves no routes the analyzer can read: a library's operations are not drift. */
export const NO_ROUTES_NOTE =
  "The analyzer found no HTTP routes served in the code (a library, a CLI, a frontend, or routes it can't read). An API " +
  "operation sourced to code is then listed under the api layer's not_checked, not as drift, unless its source file is gone " +
  "or no longer names it; don't change the model because of it.";

/** Said when routes are in the code only: which tools close the gap. */
export const IN_CODE_ONLY_HINT =
  "Routes in the code only: codebase_extract stages an operation for each you model (model_add needs sourceFile and sourceSymbol, or http_method and http_path); " +
  "record one that is not product code with codebase_extract reject: [{card: \"<source_file>#<METHOD> <path>\", reason}] (reject_call holds it). Nothing leaves the list until you do.";

/**
 * The model_delete call that deletes the elements of a page of `in_model_only`, with their full ids
 * (#1979). It is offered, never sent: the list says the code has no symbol an element names, which
 * is evidence to read, not a ruling, so the agent reads the code behind each, takes out any it
 * finds is still there, and sends the rest. With a changeset active the deletes stage into it.
 * Undefined for an empty page.
 */
export function modelDeleteCallFor(entries: Array<{ id: string; path?: string }>) {
  if (entries.length === 0) return undefined;
  return {
    tool: "model_delete",
    arguments: { ids: entries.map((e) => e.path ?? e.id) },
    note:
      "Ready to send once you have read the code and confirmed each of these is gone (in_model_only is evidence: the code has no symbol the element names, or its file is gone, " +
      "which a renamed file or symbol also reads as). Drop the ids of any you find still in the code, or record them with the right source reference instead. Nothing is deleted for you; " +
      "with a changeset active the deletes stage into it, else name one as `changeset`.",
  };
}

/**
 * The codebase_extract reject call that records a page of `in_graph_only` routes as not elements, each
 * named `file#METHOD /path` (#2189): a route in the code only has no card, so the card, files and
 * relationship forms don't reach it. Offered, never sent: a route in the code only is evidence to read
 * (a test fixture, an example, or product code the model lacks), so the agent reads the code behind each,
 * drops the ones it models instead, and writes each reason. Undefined when no route on the page has a file.
 */
export function rejectRoutesCallFor(entries: Array<{ http_method?: string; http_path?: string; source_file: string }>) {
  // Only a route whose reference reject reads back (a path starting with "/", no space in it): the call never offers an item it refuses.
  const routes = entries.filter((e) => e.source_file && e.http_method && e.http_path && parseRouteReference(routeReference(e.source_file, e.http_method, e.http_path)));
  if (routes.length === 0) return undefined;
  return {
    tool: "codebase_extract",
    arguments: {
      reject: routes.map((e) => ({ card: routeReference(e.source_file, e.http_method!, e.http_path!), reason: "<why this route is not product code>" })),
    },
    note:
      "Read each route's code, write every reason, drop the routes you will model or are unsure of. Nothing is recorded until you send it (keep: true writes a project rule).",
  };
}

/** How many entries of a suggestion group are shown as a sample (#2403). */
export const SUGGESTION_SAMPLE = 3;

/** One rule and kind's suggestions: counted, what they share said once, and a sample. */
export interface SuggestionGroup {
  suggested_by: string;
  as: string;
  count: number;
  confidence?: string;
  /** Why the confidence is low, for a type that is only the default for a label. */
  reason?: string;
  sample: Array<Partial<LayerVerifyEntry>>;
}

/**
 * Suggestions of one rule and kind grouped and counted, with a sample (#2403): a testing layer
 * returned about 9,800 of them, which hid the real differences. Largest group first; the entries
 * stay in the layer's own report (codebase_extract has them as cards). A sample holds what is its
 * own: the rule, the type and the reason the group's entries share are on the group (#2673).
 */
export function groupSuggestions(entries: LayerVerifyEntry[], sampled = SUGGESTION_SAMPLE): SuggestionGroup[] {
  const groups = new Map<string, { suggested_by: string; as: string; count: number; sample: LayerVerifyEntry[] }>();
  for (const e of entries) {
    const rule = e.suggested_by ?? e.suggestion?.rule ?? "unknown rule";
    const as = e.suggestion?.as ?? e.type;
    const key = `${rule}\u0000${as}`;
    const g = groups.get(key) ?? { suggested_by: rule, as, count: 0, sample: [] };
    g.count++;
    if (g.sample.length < sampled) g.sample.push(e);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count || a.suggested_by.localeCompare(b.suggested_by))
    .map(({ sample, ...group }) => {
      // A rule's reason says only what the group and its note say; a label default's says why to doubt it.
      const { suggestion, reason } = sample[0];
      return {
        ...group,
        ...(suggestion?.confidence ? { confidence: suggestion.confidence } : {}),
        ...(suggestion?.source === "label-default" && reason ? { reason } : {}),
        sample: sample.map((e) => {
          const { type: _type, suggested_by: _by, suggestion: _suggestion, reason: _reason, symbol, ...rest } = e;
          return { ...rest, ...(symbol !== undefined && symbol !== e.name ? { symbol } : {}) };
        }),
      };
    });
}

/** One test file's row of the testing layer's findings (#2449). */
export interface TestFileRow {
  file: string;
  /** Test cases the model has a sketch for, tied to a test here. */
  matched: number;
  /** Sketches sourced to this file that the file no longer has. */
  in_model_only: number;
  /** Tests here that extraction finds and the model has no sketch for. */
  in_graph_only: number;
  /** Tests here a rule suggests are test cases the model lacks (never a gap). */
  suggested_to_check: number;
  /** The model's tests links from sketches here that the code graph can't confirm. */
  tests_to_check: number;
  /** Tests links from sketches here the code shows only by inference. */
  inferred_to_check: number;
  /** Tests links from sketches here that the code shows and the model lacks. */
  links_in_graph_only: number;
}

const NO_FILE = "(no file)";

/**
 * The testing layer's findings counted per test file, largest to read first (#2449): hundreds of
 * suggested tests and links to check came one by one, a page at a time, with nothing to say how many
 * of a file's tests the model already ties to a sketch. A table of counts over the layer's own lists
 * (which stay whole, and `sections` still lists): it decides nothing. Undefined for another layer.
 */
export function testFileTable(layer: LayerVerifyReport): TestFileRow[] | undefined {
  if (layer.layer !== "testing") return undefined;
  const rows = new Map<string, TestFileRow>();
  const row = (file: string | undefined): TestFileRow => {
    const key = file || NO_FILE;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { file: key, matched: 0, in_model_only: 0, in_graph_only: 0, suggested_to_check: 0, tests_to_check: 0, inferred_to_check: 0, links_in_graph_only: 0 }));
    return r;
  };
  const fileOfSketch = new Map(layer.buckets.matched.map((e) => [e.id, e.files[0]]));
  for (const e of layer.buckets.matched) row(e.files[0]).matched++;
  for (const e of layer.buckets.in_model_only) row(e.files[0]).in_model_only++;
  for (const e of layer.buckets.in_graph_only) row(e.files[0]).in_graph_only++;
  for (const e of layer.buckets.suggested_to_check ?? []) row(e.files[0]).suggested_to_check++;
  for (const l of layer.relationships?.tests_to_check ?? []) row(fileOfSketch.get(l.source)).tests_to_check++;
  for (const l of layer.relationships?.inferred_to_check ?? []) row(fileOfSketch.get(l.source)).inferred_to_check++;
  for (const l of layer.relationships?.in_graph_only ?? []) row(fileOfSketch.get(l.source)).links_in_graph_only++;
  const toRead = (r: TestFileRow) => r.in_model_only + r.in_graph_only + r.suggested_to_check + r.tests_to_check + r.inferred_to_check + r.links_in_graph_only;
  return [...rows.values()].sort((a, b) => toRead(b) - toRead(a) || b.matched - a.matched || a.file.localeCompare(b.file));
}

/** A row as the answer lists it: a count that is zero is left out, absent means none. */
const compactRow = (r: TestFileRow): Partial<TestFileRow> => Object.fromEntries(Object.entries(r).filter(([k, v]) => k === "file" || v !== 0));

/**
 * The one ready call for a test file with suggested test cases (#2471): codebase_extract takes that
 * file's suggestions as test case sketches, as the agent's decision. Offered on the file's row and
 * never sent. tests_to_check has no call and no "checked" mark: that list stays until the model changes.
 * `only` names the tests the call may take, where the file has suggestions an ignore rule covers:
 * codebase_extract doesn't read .dr-verify-ignore.yaml, so the file alone would take those too.
 */
export function testFileCall(row: TestFileRow, rootPath?: string, only?: readonly string[]) {
  if (!row.suggested_to_check || row.file === NO_FILE) return undefined;
  return {
    tool: "codebase_extract",
    arguments: {
      layers: ["testing"],
      decide: [
        {
          where: { file: row.file, suggestedAs: "testing.testcasesketch", ...(only ? { name: `^(?:${only.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$` } : {}) },
          as: "suggestion",
          reason: "<why these are test cases to model>",
        },
      ],
      ...(rootPath ? { rootPath } : {}),
    },
  };
}

/**
 * What the table says of itself, once. The calls are on the rows only when sections names test_files
 * (as the consumed-APIs findings are): a call per row in every answer took the other lists' room.
 */
const TEST_FILES_NOTE =
  "Per test file, most left to read first, a zero count left out; counts over the lists above, which stay whole. Evidence, not a decision. ";
const TEST_FILE_CALLS_ELSEWHERE = 'sections: ["test_files"] adds a ready call per file with suggestions.';
const TEST_FILE_CALLS_NOTE =
  "call takes that file's suggestions as test case sketches, as your decision: nothing is sent for you. Write its reason and send it; " +
  "cards no codebase_extract answer has listed to you are held and named, so read them, then send it again with confirm: true " +
  '(as: "none" records them as not elements instead). tests_to_check has no call: it stays until the model changes.';

/** What the test-file table counts over every file: the summary answer keeps this, not the rows. */
export function testFileSummary(rows: readonly TestFileRow[]) {
  const open = (r: TestFileRow) => r.in_model_only + r.in_graph_only + r.suggested_to_check + r.tests_to_check + r.inferred_to_check + r.links_in_graph_only > 0;
  return {
    files: rows.length,
    with_sketches: rows.filter((r) => r.matched > 0).length,
    with_open_items: rows.filter(open).length,
    sketches_tied: rows.reduce((n, r) => n + r.matched, 0),
    suggested_to_check: rows.reduce((n, r) => n + r.suggested_to_check, 0),
    tests_to_check: rows.reduce((n, r) => n + r.tests_to_check, 0),
    suggested_in_files_with_sketches: rows.filter((r) => r.matched > 0).reduce((n, r) => n + r.suggested_to_check, 0),
  };
}

/** The sum of the verified layers' own summaries (#2262): what the answer's top-level `summary` holds. */
export function layerTotals(layers: readonly LayerVerifyReport[], api?: VerifySummary) {
  const sum = (pick: (l: LayerVerifyReport) => number | undefined) => layers.reduce((n, l) => n + (pick(l) ?? 0), 0);
  const withRels = layers.filter((l) => l.summary.relationships);
  const relSum = (pick: (r: NonNullable<LayerVerifyReport["summary"]["relationships"]>) => number | undefined) =>
    withRels.reduce((n, l) => n + (pick(l.summary.relationships!) ?? 0), 0);
  return {
    matched_count: sum((l) => l.summary.matched_count),
    gap_count: sum((l) => l.summary.gap_count),
    drift_count: sum((l) => l.summary.drift_count),
    not_indexed_count: sum((l) => l.summary.not_indexed_count),
    elements_without_source_ref: sum((l) => l.summary.elements_without_source_ref),
    elements_not_checked: sum((l) => l.summary.elements_not_checked),
    // Counted only when a layer has any, as each layer's own summary does.
    ...(sum((l) => l.summary.ignored_count) ? { ignored_count: sum((l) => l.summary.ignored_count) } : {}),
    ...(sum((l) => l.summary.suggested_to_check_count) ? { suggested_to_check_count: sum((l) => l.summary.suggested_to_check_count) } : {}),
    ...(withRels.length > 0
      ? {
          relationships: {
            matched_count: relSum((r) => r.matched_count),
            gap_count: relSum((r) => r.gap_count),
            drift_count: relSum((r) => r.drift_count),
            tests_to_check_count: relSum((r) => r.tests_to_check_count),
            ...(relSum((r) => r.inferred_to_check_count) ? { inferred_to_check_count: relSum((r) => r.inferred_to_check_count) } : {}),
            ...(relSum((r) => r.ignored_count) ? { ignored_count: relSum((r) => r.ignored_count) } : {}),
          },
        }
      : {}),
    // The API layer's own totals, when it was checked: the other layers have no counterpart.
    ...(api ? { total_graph_entries: api.total_graph_entries, total_model_entries: api.total_model_entries } : {}),
  };
}

/** One layer's report with each list a page; `page.totals` holds every list's true length. */
type PagedLayer = Omit<LayerVerifyReport, "buckets"> & { buckets: Record<string, unknown> } & { page: MultiListPage; model_delete?: ReturnType<typeof modelDeleteCallFor>; test_files?: ReturnType<typeof testFileSummary> & { groups: Array<Partial<TestFileRow> & { call?: ReturnType<typeof testFileCall> }>; note: string } };

/** A not-checked group with a page of its ids, and `duplicate_of` for those alone. */
function groupPage<G extends NotCheckedGroup>({ duplicate_of, ...group }: G, ids: string[]) {
  const listed = duplicate_of ? ids.filter((id) => duplicate_of[id]) : [];
  return { ...group, ids, ...(listed.length ? { duplicate_of: Object.fromEntries(listed.map((id) => [id, duplicate_of![id]])) } : {}) };
}

/**
 * A layer's report with every list a page of it: its buckets, the ids of its not-checked groups
 * and its relationships. The status, coverage, summary and each group's count are untouched: they
 * are over the whole layer. One window applies to every list, so one call returns the next page of
 * each.
 */
export function pageLayerReport(
  layer: LayerVerifyReport,
  args: PageArgs,
  include?: (name: string) => boolean,
  scope?: VerifyScope,
  /** The caller's rootPath, carried by the ready calls so they reach the same checkout. */
  rootPath?: string,
  /** `sections` names test_files: its rows carry their ready calls. */
  withCalls = include?.("test_files") === true
): { layer: PagedLayer; pager: PagedLists } {
  const pager = new PagedLists(args, VERIFY_PAGE_SIZE, include);
  // A list under `files` and `since` (analyzers/verify-scope.ts): narrowed, its in-range entries marked and first, the rest counted.
  const entries = (name: string, list: LayerVerifyEntry[]): LayerVerifyEntry[] => (scope ? scope.list(`${layer.layer}.${name}`, list, (e) => e.files) : list);
  const links = <L extends { source: string; target: string }>(name: string, list: L[]): L[] => (scope ? scope.list(`${layer.layer}.${name}`, list, (l) => scope.filesOfLink(l)) : list);
  // An entry whose symbol is its name (a test case's title) says it once: on a layer of thousands
  // that is a third of the page.
  const lean = (entries: LayerVerifyEntry[]) =>
    entries.map((e) => (e.symbol !== undefined && e.symbol === e.name ? (({ symbol: _symbol, ...rest }) => rest)(e) : e));
  const inModelOnly = pager.list("in_model_only", entries("in_model_only", layer.buckets.in_model_only));
  // A sketch the matcher offers rename candidates for is left out of the ready delete: it is probably renamed, not gone (#2057).
  const modelDelete = modelDeleteCallFor(inModelOnly.filter((e) => !(e as LayerVerifyEntry).renamed_to?.length));
  const buckets = {
    matched: lean(pager.list("matched", entries("matched", layer.buckets.matched))),
    in_graph_only: lean(pager.list("in_graph_only", entries("in_graph_only", layer.buckets.in_graph_only))),
    in_model_only: lean(inModelOnly),
    not_indexed: lean(pager.list("not_indexed", entries("not_indexed", layer.buckets.not_indexed))),
    ...(layer.buckets.ignored ? { ignored: lean(pager.list("ignored", entries("ignored", layer.buckets.ignored))) } : {}),
  };
  // Suggestions are grouped by rule and kind, counted, with a sample: thousands of them hid the real differences (#2403).
  // The scope reads the suggestions themselves, before they are grouped; suggested_to_check_total stays the layer's whole count.
  const suggestedScoped = layer.buckets.suggested_to_check ? entries("suggested_to_check", layer.buckets.suggested_to_check) : undefined;
  const suggested = layer.buckets.suggested_to_check?.length
    ? {
        suggested_to_check_groups: pager.list("suggested_to_check_groups", groupSuggestions(suggestedScoped ?? [], Math.min(SUGGESTION_SAMPLE, args.limit ?? SUGGESTION_SAMPLE))),
        suggested_to_check_total: layer.buckets.suggested_to_check.length,
        suggested_to_check_note: "Grouped by rule and kind, with a sample: evidence to check in the code, never drift or a gap. codebase_extract has a card for each symbol.",
      }
    : undefined;
  const notChecked = layer.not_checked?.map((group, i) => {
    const all = scope ? scope.list(`${layer.layer}.not_checked[${i}].ids`, group.ids, (id) => scope.filesOfId(id)) : group.ids;
    return groupPage(group, pager.list(`not_checked[${i}].ids`, all));
  });
  const relationships = layer.relationships
    ? {
        matched: pager.list("relationships.matched", links("relationships.matched", layer.relationships.matched)),
        in_graph_only: pager.list("relationships.in_graph_only", links("relationships.in_graph_only", layer.relationships.in_graph_only)),
        tests_to_check: pager.list("relationships.tests_to_check", links("relationships.tests_to_check", layer.relationships.tests_to_check)),
        ...(layer.relationships.inferred_to_check
          ? { inferred_to_check: pager.list("relationships.inferred_to_check", links("relationships.inferred_to_check", layer.relationships.inferred_to_check)) }
          : {}),
        ...(layer.relationships.accepted_gaps
          ? { accepted_gaps: pager.list("relationships.accepted_gaps", links("relationships.accepted_gaps", layer.relationships.accepted_gaps)) }
          : {}),
        ...(layer.relationships.ignored ? { ignored: pager.list("relationships.ignored", links("relationships.ignored", layer.relationships.ignored)) } : {}),
      }
    : undefined;
  const fileRows = testFileTable(layer);
  // A file with suggestions an ignore rule covers: its call names the tests it takes.
  const namesToTake = (file: string): string[] | undefined =>
    layer.buckets.ignored?.some((e) => e.suggestion && e.files[0] === file)
      ? (layer.buckets.suggested_to_check ?? []).filter((e) => e.files[0] === file).map((e) => e.name)
      : undefined;
  const testFiles = fileRows
    ? {
        ...testFileSummary(fileRows),
        groups: pager.list("test_files", scope ? scope.list(`${layer.layer}.test_files`, fileRows, (r) => [r.file]) : fileRows).map((r) => {
          const call = withCalls ? testFileCall(r, rootPath, namesToTake(r.file)) : undefined;
          return { ...compactRow(r), ...(call ? { call } : {}) };
        }),
        note: TEST_FILES_NOTE + (withCalls ? TEST_FILE_CALLS_NOTE : TEST_FILE_CALLS_ELSEWHERE),
      }
    : undefined;
  return {
    pager,
    layer: {
      ...layer,
      ...(notChecked ? { not_checked: notChecked } : {}),
      ...(testFiles ? { test_files: testFiles } : {}),
      ...(relationships ? { relationships } : {}),
      // The suggestions come last in the buckets, grouped.
      buckets: { ...buckets, ...(suggested ?? {}) },
      ...(modelDelete ? { model_delete: modelDelete } : {}),
      page: pager.page(),
    },
  };
}

/**
 * What `layers` carries for a layer. Its status text and coverage are in `status`, and its lists'
 * lengths in the answer's `page`, so neither is said twice (#2673). The API layer's lists are the
 * top-level buckets (the same entries, in the route form), so its entry here keeps the status and
 * summary and names where its lists are, instead of repeating them (#1587).
 */
export function layerForResult(paged: PagedLayer): Record<string, unknown> {
  const { status_text: _text, coverage: _coverage, page: _page, ...layer } = paged;
  if (paged.layer !== "api") return layer;
  const { buckets: _buckets, not_checked: _notChecked, relationships: _relationships, model_delete: _delete, ...rest } = layer;
  return { ...rest, lists: "the top-level buckets and not_checked are the API layer's lists" };
}

/**
 * The summary-first answer (#1895): the result with every list left out. Statuses, coverage,
 * summaries and each list's true length (page.totals) stay; the entries come from a call without
 * `summary`, for one layer at a time.
 */
export function summaryOf(result: Record<string, any>): Record<string, unknown> {
  const { buckets: _buckets, more: _more, limitReduced: _reduced, page, range, filter, layers, hints: _hints, acceptedGaps, consumedApis, model_delete: _delete, reject_call: _reject, ...rest } = result;
  return {
    ...rest,
    ...(range ? { range } : {}),
    ...(filter ? { filter } : {}),
    page: { totals: page.totals },
    ...(layers
      ? {
          layers: layers.map((l: Record<string, any>) => {
            const { buckets: _b, not_checked: _n, relationships: _r, page: _p, lists: _l, model_delete: _d, test_files, ...keep } = l;
            // The test-file table's counts over every file stay; its rows come with sections: ["test_files"].
            return test_files ? { ...keep, test_files: (({ groups: _groups, ...counts }) => counts)(test_files) } : keep;
          }),
        }
      : {}),
    ...(consumedApis ? { consumedApis: (({ items: _items, ...counts }) => counts)(consumedApis) } : {}),
    // The list is paged, so its length is page.totals' one, not this page's.
    ...(acceptedGaps ? { acceptedGaps: { contradictedCount: page.totals["api.acceptedGaps.contradicted"], note: acceptedGaps.note } } : {}),
    more:
      range || filter
        ? "This is the summary: page.totals counts each list as since and files left it (the entries kept); range.lists and filter.lists count what each set aside, and statuses, coverage and summary are over everything. For entries call codebase_verify again without summary, with layers: [one layer] and limit."
        : "This is the summary: page.totals gives every list's true length. For entries call codebase_verify again without summary, with layers: [one layer] and limit.",
  };
}

/** A reason's headline: what stands before its first ": " or ". ", when that leaves no bracket open. */
function headline(reason: string): string {
  const cut = reason.split(/: |\. /)[0];
  return cut.split("(").length === cut.split(")").length ? cut : reason;
}

/** A group held out for a stale index stays whole in a brief answer: it is a warning. */
const staysWhole = (group: { to_check?: string }): boolean => group.to_check?.includes("staleIndex.") === true;

/**
 * The not-checked groups as a paged answer shows them until they are asked for (#2673): each reason's
 * headline, its count and a sample of ids. What would make a group checkable comes with
 * `sections: ["not_checked"]`.
 */
function briefNotChecked<G extends { reason: string; to_check?: string }>(groups: G[]): Array<Omit<G, "to_check"> & { to_check?: string }> {
  return groups.map((group) => {
    if (staysWhole(group)) return group;
    const { to_check: _toCheck, ...kept } = group;
    return { ...kept, reason: headline(group.reason) };
  });
}

/**
 * A follow-up call's answer (`sections`, or a later page): the counts and the lists, without what the
 * first answer already explained (#2673, #2739). The status rows lose their text, a layer loses `checks`
 * and everything about a list it holds no entry of, and the answer loses `scope`, the hints, and (unless
 * their lists are asked for) the decisions and suggestion drift. Warnings all stay.
 */
export function followUpAnswer(result: Record<string, any>, sections: readonly string[] | undefined): Record<string, unknown> {
  const { status, layers, buckets, scope: _scope, hints: _hints, note, suggestionDrift, rejections, rules, range, filter, acceptedGaps, ...rest } = result;
  const asks = (section: string) => sections?.includes(section) ?? false;
  // A status text and the note carry caveats about the API lists (routes a description only declares, no
  // routes read at all): they stay when those lists, or what was not checked, are asked for, and on a later
  // page of every list.
  const routes = !sections?.length || ["matched", "in_graph_only", "in_model_only", "not_checked"].some(asks);
  // The groups asked for are all kept, those `since` or `files` left no id in too: the reason and how to
  // check it are what was asked. Otherwise a group with no id on this page says nothing new.
  const groups = (list: Array<{ ids: unknown[] }> | undefined) => {
    const held = list?.filter((g) => asks("not_checked") || g.ids.length > 0);
    return held?.length ? { not_checked: held } : {};
  };
  const { not_checked: topNotChecked, ...topBuckets } = buckets ?? {};
  const { note: _rangeNote, ...rangeCounts } = range ?? {};
  const { note: _filterNote, ...filterCounts } = filter ?? {};
  return {
    status: status.map(({ text, ...row }: Record<string, unknown>) => (routes && row.layer === "api" ? { ...row, text } : row)),
    ...rest,
    ...(acceptedGaps?.contradicted.length ? { acceptedGaps } : {}),
    ...(note && routes ? { note } : {}),
    buckets: { ...topBuckets, ...groups(topNotChecked) },
    ...(layers
      ? {
          layers: layers.map((layer: Record<string, any>) => {
            const { checks: _checks, not_checked, tests_to_check_note, inferred_to_check_note, test_files, ...kept } = layer;
            const { suggested_to_check_note, ...layerBuckets } = kept.buckets ?? {};
            return {
              ...kept,
              ...(kept.buckets ? { buckets: { ...layerBuckets, ...(layerBuckets.suggested_to_check_groups?.length ? { suggested_to_check_note } : {}) } } : {}),
              ...(kept.relationships?.tests_to_check?.length ? { tests_to_check_note } : {}),
              ...(kept.relationships?.inferred_to_check?.length ? { inferred_to_check_note } : {}),
              ...groups(not_checked),
              ...(test_files?.groups.length ? { test_files } : {}),
            };
          }),
        }
      : {}),
    ...(range ? { range: { ...rangeCounts, ...(range.detail === "compact" ? { note: rangeNotListed(_rangeNote) } : {}) } } : {}),
    ...(filter ? { filter: filterCounts } : {}),
    // A decisions or rules file that could not be read is a warning, on every answer.
    ...(rejections && (asks("ignored") || asks("relationships.ignored") || rejections.error) ? { rejections } : {}),
    ...(rules && (asks("ignored") || asks("relationships.ignored") || rules.error) ? { rules } : {}),
    ...(asks("suggested_to_check_groups") ? { suggestionDrift } : {}),
  };
}

/** The sentence of a compact range note a follow-up still needs: how to read what was only counted. */
const rangeNotListed = (note: string) => note.slice(Math.max(note.indexOf("Not listed here"), 0));

/**
 * The files each model element is sourced to, by its id and its path: how a link's two ends and a not-checked id are placed
 * in a file when `since` or `files` is asked (the entries of a list carry their own files).
 */
async function viewElements(model: Model): Promise<Map<string, GraphElement>> {
  // The same view the analyzer compares: the active changeset's, so an element only the plan has is placed in its files too.
  const manager = new StagingAreaManager(model.rootPath, model);
  const active = await manager.getActive();
  const now = new Date().toISOString();
  const base = new Changeset({ id: "verify-base", name: "base model", created: now, modified: now, status: "committed", baseSnapshot: "", changes: [] });
  const graph = await ChangesetGraph.build(model, active ?? base);
  return new Map([...graph.elements.values()].filter((e) => e.status !== "deleted").map((e) => [e.id, e]));
}

/** The files each element is sourced to, by id. */
function elementFiles(elements: ReadonlyMap<string, GraphElement>): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const e of elements.values()) {
    const sourced = [...new Set(elementLocations(e).map((l) => l.file))];
    if (sourced.length === 0) continue;
    files.set(e.id, sourced);
  }
  return files;
}

/**
 * What the model leaves unlinked of the APIs the code calls (#1946): a client with no element, an
 * element for it that reaches no operation or external component, an operation nothing reaches.
 * Leads for the agent to check, never drift. Undefined when there are none or the files can't be read.
 */
async function consumedApisOf(model: Model, sources: ReturnType<typeof readCodebaseFiles>) {
  const { candidates, filesOf } = findApiClientCandidates(sources, undefined);
  if (candidates.length === 0) return undefined;
  const elements: CheckedElement[] = [];
  for (const layerName of model.getLayerNames()) {
    const layer = await model.getLayer(layerName);
    for (const e of layer?.listElements() ?? []) {
      const kind = (e.attributes as Record<string, unknown> | undefined)?.type;
      elements.push({
        id: e.id,
        ...(e.path ? { path: e.path } : {}),
        ...(e.name ? { name: e.name } : {}),
        layer: layerName,
        type: e.type,
        ...(typeof kind === "string" ? { kind } : {}),
        files: (e.source_reference?.locations ?? []).map((l: { file: string }) => l.file),
      });
    }
  }
  return checkConsumedApis(candidates, elements, model.relationships.getAll(), filesOf);
}

/**
 * What an answer says when `limit` was lowered to fit one tool result (#2197, #2673): the limit asked for, the one
 * used, the lists that hold the bytes (the longest, by their true length) and the call that reads one of
 * them on its own. `page.limit` is the one used; `page.limitAsked` is the one asked for.
 */
export function limitReduced(
  asked: number,
  used: number,
  page: { totals: Record<string, number>; nextOffset?: number },
  layers: readonly string[] | undefined,
  include?: (name: string) => boolean,
  /** The caller's own arguments: the calls named carry them (since, files, detail, rootPath), so each is the caller's call, narrowed. */
  own?: Record<string, unknown>
): { limitReduced: string; limitAsked: number } {
  // A list `sections` left out holds no entries on this page: it is not why the limit was lowered.
  const longest = Object.entries(page.totals)
    .filter(([key, n]) => n > used && (include?.(key.slice(key.indexOf(".") + 1)) ?? true))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  const call = (key: string) => {
    const dot = key.indexOf(".");
    const layer = key.slice(0, dot);
    // The one list at the limit asked: alone it has the whole budget, so more of it fits.
    const { limit: _limit, offset: _offset, layers: _layers, sections: _sections, summary: _summary, ...rest } = own ?? {};
    return `codebase_verify ${JSON.stringify({ ...rest, layers: [layer], sections: [sectionOfList(key.slice(dot + 1))], limit: asked })}`;
  };
  // A call that already asks for one list of one layer is not offered itself again.
  const alone = (own?.sections as readonly string[] | undefined)?.length === 1 && layers?.length === 1;
  const nextCall = own ? nextPageCall("codebase_verify", own, page.nextOffset ?? 0) : `codebase_verify again with offset: ${page.nextOffset ?? 0}`;
  return {
    limitAsked: asked,
    limitReduced:
      `limit ${asked} would pass the ${Math.round(DEFAULT_ANSWER_BYTES / 1024)} KB one tool result holds, so each list holds ${used}, not ${asked}.` +
      (longest.length > 0 ? ` The longest lists: ${longest.map(([name, n]) => `${name} (${n})`).join(", ")}.` : "") +
      (longest.length > 0 && !alone ? ` To read one list on its own: ${call(longest[0][0])}. Or call ` : " Call ") +
      `${nextCall} for the next page${alone ? "" : " of every list"}.`,
  };
}

/** The call that lists the consumed-APIs findings, grouped per element; `scoped` are the caller's `since`, `files` and `rootPath`. */
export function consumedApisCall(layers: readonly string[] | undefined, scoped: Pick<CodebaseVerifyArgs, "since" | "files" | "rootPath"> = {}): string {
  const { since, files, rootPath } = scoped;
  return `codebase_verify ${JSON.stringify({ ...(layers && layers.length > 0 ? { layers } : {}), sections: ["consumedApis"], since, files, rootPath })}`;
}

/**
 * The consumed-APIs block of an answer (#2056, #2422). Counts only, with the call that lists them (the
 * compact-answer form: a model that has a client per environment variable listed 37 findings in every
 * call, whatever layer was asked for); the grouped findings, paged with the other lists, when `sections`
 * names consumedApis. Under `files` the counts and the list are over the findings about those files, and
 * `since` orders them and counts the rest, as for every list (#2817).
 */
export function consumedApisSection(
  check: ConsumedApiCheck | undefined,
  options: {
    listed: boolean;
    layers: readonly string[] | undefined;
    list: <T>(name: string, all: readonly T[]) => T[];
    scope?: VerifyScope;
    scoped?: Pick<CodebaseVerifyArgs, "since" | "files" | "rootPath">;
  }
): Record<string, unknown> | undefined {
  if (!check) return undefined;
  const { scope } = options;
  const grouped = consumedApiGroups(check.findings);
  const files = new Map(grouped.map((g) => [g.group, g.findings.flatMap((f) => f.files)]));
  const filesOf = (group: GroupedConsumedApi) => files.get(group) ?? [];
  const kept = scope ? grouped.filter((g) => scope.inFiles(filesOf(g.group))) : grouped;
  // Scoped even when only counted, so `range` and `filter` say what was set apart.
  const all = grouped.map((g) => g.group);
  const groups = scope ? scope.list("api.consumedApis", all, filesOf) : all;
  const counts = countConsumedApis({ ...check, findings: kept.flatMap((g) => g.findings) });
  const head = { total: counts.findings, groups: counts.groups, elements: counts.elements, byKind: counts.byKind };
  if (counts.findings === 0) return { ...head, note: "No finding is about the files asked for; filter counts what files left out." };
  if (!options.listed) {
    return {
      ...head,
      note: "Leads to check against the code, never drift.",
      more: `None of the ${counts.findings} findings (${counts.groups} grouped per element) are listed here: ${consumedApisCall(options.layers, options.scoped)} lists them.`,
    };
  }
  return { ...head, note: CONSUMED_APIS_NOTE, items: options.list("consumedApis", groups) };
}

export function createCodebaseVerifyHandler(deps: CodebaseToolDeps = defaultCodebaseToolDeps) {
  return async function codebaseVerifyHandler(args: CodebaseVerifyArgs): Promise<CallToolResult> {
    return runTool(async () => {
      const model = await loadModel(args.rootPath);
      // The same spelling codebase_index's run indexed under (see canonicalRoots).
      const { projectRoot, codebaseRoot } = await canonicalRoots(model);

      const { verifiable, unsupported } = splitVerifyLayers(args.layers && args.layers.length > 0 ? args.layers : VERIFIABLE_LAYERS);
      const notVerified = unsupported.map((layer) => ({ layer, reason: "No verification available for this layer" }));
      if (verifiable.length === 0) {
        return jsonResult({
          status: notVerified.map((n) => ({ layer: n.layer, status: "not_checked" as const, text: `Not checked: ${n.reason}.` })),
          layers_verified: [],
          layers_not_verified: notVerified,
          scope: VERIFY_SCOPE,
          interpret: codebaseVerifyInterpret(),
        });
      }

      // An index stale only in some source files still answers (#2603): what the graph holds of those files is left out of the comparison and listed as not checked.
      const { analyzer, index, staleFiles } = await requireFreshIndex(projectRoot, codebaseRoot, deps, "codebase_verify", {
        uncommittedEdits: true,
        perFile: true,
      });
      const refresh = refreshIndexCall(args.rootPath);
      const heldFiles = index.state === "stale" ? staleFiles : [];

      const backend = await deps.getAnalyzer(analyzer);
      if (!backend) throw analyzerNotFoundError(analyzer);

      // `since`: the files the range changed, read as codebase_extract reads them (and the same warning for a base that is behind).
      const changes = args.since ? await (deps.codeChanges ?? codeChangesSince)(codebaseRoot, args.since) : undefined;
      const staleBase = changes ? sinceWarning(changes) : undefined;

      const verified = await backend.verify(projectRoot, {
        layers: verifiable,
        changesetAware: true,
        codebaseRoot,
      });
      const { report, held: staleHeld } = holdStaleFiles(verified, new Set(heldFiles));
      const staleIndex = staleIndexSection(heldFiles, {
        refresh,
        again: "call codebase_verify again",
        held: staleHeld,
        unnamed: "What each layer held out of its lists because of them is counted under held, and the model's elements among it are listed as not checked: nothing in those files is counted as missing or as drift. ",
      });
      // The layers the analyzer couldn't check (its check failed) and the ones no check exists for.
      const notVerifiedAll = [...(report.layers_not_verified ?? []), ...notVerified];
      const failed = new Set(notVerifiedAll.map((n) => n.layer));
      // Routes the code serves, as the analyzer reads them: matched, in the code only, or left out
      // by a rule or a recorded rejection. Routes an API description declares are not served ones.
      const routesInCode = report.summary.total_graph_entries - report.buckets.matched.filter((m) => m.declared_in).length - report.buckets.in_graph_only.filter((g) => g.declared_in).length;
      const acceptedGaps = await acceptedGapsInRoutes(model, report.buckets.matched);
      // What the cascade suggested then and now (two recorded snapshots), or why it can't say: leads, never gaps.
      // Only the findings' counts (and the call that lists them) by default; the code is read when the api layer is asked for or the findings are (#2056).
      const consumedListed = args.sections?.includes("consumedApis") ?? false;
      const consumedRead = verifiable.includes("api") || consumedListed;
      const consumedCheck = consumedRead ? await consumedApisOf(model, (deps.codebaseFiles ?? readCodebaseFiles)(codebaseRoot)) : undefined;
      let include = sectionIncluder(args.sections);
      // Whether the explanation is in brief: a default page that would be too small (GIVES_WAY).
      let inBrief = false;
      // A call that asks for some lists, or for a later page, follows one that carried the explanation.
      const followUp = !args.summary && args.detail !== "full" && ((args.sections?.length ?? 0) > 0 || (args.offset ?? 0) > 0);
      // `files` and `since` order and count the lists (analyzers/verify-scope.ts); links and not-checked ids are placed by their elements' files.
      const elements = args.files !== undefined || changes ? await viewElements(model) : undefined;
      // With `since`, each drift entry also says whether its difference was there at the base (analyzers/difference-at-base.ts).
      const atBase = changes && elements ? await readDifferenceAtBase({ changes, codebaseRoot, projectRoot, elements, modelAtBase: deps.modelAtBase }) : undefined;
      const scope = new VerifyScope({
        ...(args.files !== undefined ? { files: args.files } : {}),
        ...(changes && args.since
          ? { range: { since: args.since, base: changes.base, changed: changes.changed, deleted: new Set([...changes.deleted.keys()]) } }
          : {}),
        compact: args.detail !== "full",
        idFiles: elements && elementFiles(elements),
        ...(atBase ? { atBase } : {}),
      });
      const suggestionDrift = await suggestionDriftFor(projectRoot, analyzer, {
        ...(args.limit ? { limit: args.limit } : {}),
        ...(scope.active ? { narrow: (name, items, fileOf) => scope.list(`suggestionDrift.${name}`, items, (item) => [fileOf(item) ?? ""]) } : {}),
      });
      // What a follow-up call must carry to read the same files.
      const scoped = { since: args.since, files: args.files, rootPath: args.rootPath };
      const apiVerified = verifiable.includes("api") && !failed.has("api");
      // Each layer's result first: in step, partial, drifted, or not checked. A layer whose check failed,
      // or that has no check, was not checked.
      // A backend that returns only the API buckets still gets the API layer's status.
      const layers = report.layers ?? (apiVerified ? [apiLayerReport(report)] : []);
      // Every list is a page (limit, offset); what is not whole is named, with the call for the rest.
      // Where the page starts, and whether the answer follows one that carried the explanation. Set to the
      // first answer's while deciding what a default page lists.
      let form = { offset: args.offset, followUp };
      const pageAt = (pageArgs: PageArgs) => {
        const paged = layers.map((l) => pageLayerReport(l, pageArgs, include, scope, args.rootPath, args.sections?.includes("test_files") === true));
        const top = new PagedLists(pageArgs, VERIFY_PAGE_SIZE, include);
        // The top-level buckets are the API layer's lists, on the same page.
        const route = <T extends { source_file: string }>(name: string, list: T[]): T[] => (scope.active ? scope.list(`api.${name}`, list, (e) => [e.source_file]) : list);
        // An ignored route is named file#METHOD /path; an ignored element is placed by the element's own files.
        const ignoredFiles = (e: { id: string }) => (e.id.includes("#") ? [e.id.slice(0, e.id.indexOf("#"))] : scope.filesOfId(e.id));
        const buckets = {
          ...report.buckets,
          matched: top.list("matched", route("matched", report.buckets.matched)),
          in_graph_only: top.list("in_graph_only", route("in_graph_only", report.buckets.in_graph_only)),
          in_model_only: top.list("in_model_only", route("in_model_only", report.buckets.in_model_only)),
          ignored: top.list("ignored", scope.active ? scope.list("api.ignored", report.buckets.ignored, ignoredFiles) : report.buckets.ignored),
          ...(report.buckets.not_indexed ? { not_indexed: top.list("not_indexed", route("not_indexed", report.buckets.not_indexed)) } : {}),
          ...(report.buckets.not_checked
            ? {
                not_checked: report.buckets.not_checked.map((group, i) => {
                  const all = scope.active ? scope.list(`api.not_checked[${i}].ids`, group.ids, (id) => scope.filesOfId(id)) : group.ids;
                  return groupPage(group, top.list(`not_checked[${i}].ids`, all));
                }),
              }
            : {}),
        };
        return { paged, top, buckets };
      };
      // Without a limit, the page is as large as fits the size target at this offset (a later page
      // holds only the long lists, so it holds more of them: nextOffset follows whatever size was
      // used, so the pages stay contiguous) (between VERIFY_MIN_PAGE_SIZE and VERIFY_MAX_PAGE_SIZE
      // entries per list), so a layer of thousands pages in tens of calls, not hundreds. An explicit
      // limit is a ceiling on it. The size is measured on the whole result, built at each candidate
      // limit and printed as the caller receives it (compact JSON): an estimate from part of it ran
      // over the target by whatever the rest held (a long path, a warning).
      /** The not-checked groups are in brief until they are asked for. */
      const brief = () => inBrief && !args.sections?.includes("not_checked");
      /**
       * A layer as the answer shows it: a note only with the list it reads; in brief, the not-checked
       * groups' headlines and no `checks` (the counts-only answer keeps them).
       */
      const shown = (layer: PagedLayer): PagedLayer => {
        const { checks, tests_to_check_note, inferred_to_check_note, test_files, not_checked, ...rest } = layer as PagedLayer & { checks?: string };
        const lists = (section: string) => include?.(section) ?? true;
        const { note, ...testFiles } = test_files ?? {};
        return {
          ...rest,
          ...(checks !== undefined && (args.summary || !inBrief) ? { checks } : {}),
          ...(not_checked ? { not_checked: brief() ? briefNotChecked(not_checked) : not_checked } : {}),
          ...(tests_to_check_note && lists("relationships.tests_to_check") ? { tests_to_check_note } : {}),
          ...(inferred_to_check_note && lists("relationships.inferred_to_check") ? { inferred_to_check_note } : {}),
          ...(test_files ? { test_files: lists("test_files") ? test_files : testFiles } : {}),
        } as PagedLayer;
      };
      const compose = (limit: number) => {
        const page = pageAt({ limit, offset: form.offset });
        const { paged, top, buckets } = page;
        // The consumed-APIs findings page with the other lists when asked for; otherwise their counts.
        const consumedApis = consumedRead
          ? consumedApisSection(consumedCheck, { listed: consumedListed, layers: args.layers, list: (name, all) => top.list(name, all), scope, scoped })
          : { notChecked: `layers leaves out the api layer, so the code's API clients were not read: ${consumedApisCall(args.layers, scoped)} reads them.` };
        const consumedShort = top.pages["consumedApis"];
        const gaps = acceptedGaps && {
          ...acceptedGaps,
          // `since` only orders these: a model change alone can bring one, in a file the range left alone.
          contradicted: top.list(
            "acceptedGaps.contradicted",
            scope.list("api.acceptedGaps.contradicted", acceptedGaps.contradicted, (c) => [c.evidence.file, ...scope.filesOfId(c.element)], { keepOutOfRange: true })
          ),
        };
        const gapsShort = top.pages["acceptedGaps.contradicted"];
        // The top-level lists of the API layer that have their own pages.
        const topUnfinished = [consumedShort, gapsShort].some((p) => p?.nextOffset !== undefined);
        const apiDelete = modelDeleteCallFor(buckets.in_model_only);
        const apiReject = rejectRoutesCallFor(buckets.in_graph_only as Array<{ http_method?: string; http_path?: string; source_file: string }>);
        const shortened = paged.filter((p) => Object.keys(p.pager.pages).length > 0);
        const nextOffset = shortened.some((p) => p.pager.nextOffset !== undefined) || topUnfinished ? top.offset + top.limit : undefined;
        // The multi-list page: one offset pages every list, and totals holds each list's true length
        // (the top-level buckets as `api.<list>`, each layer's as `<layer>.<list>`).
        const totals: Record<string, number> = {};
        for (const [name, n] of Object.entries(top.totals)) totals[`api.${name}`] = n;
        for (const p of paged) for (const [name, n] of Object.entries(p.pager.totals)) totals[`${p.layer.layer}.${name}`] = n;
        const pageInfo = {
          limit: top.limit,
          offset: top.offset,
          totals,
          ...(args.sections?.length ? { sections: args.sections } : {}),
          ...(nextOffset !== undefined ? { nextOffset } : {}),
        };
        // Every list this page stops short of, the longest first, and the ones it only counts.
        const short = [
          ...shortened.flatMap((p) => Object.entries(p.pager.pages).map(([name, g]) => ({ text: `${p.layer.layer}.${name} ${g.returned} of ${g.total}`, ...g }))),
          ...(consumedShort ? [{ text: `consumedApis (${consumedShort.returned} of ${consumedShort.total} groups)`, ...consumedShort }] : []),
          ...(gapsShort ? [{ text: `api.acceptedGaps.contradicted ${gapsShort.returned} of ${gapsShort.total}`, ...gapsShort }] : []),
        ].sort((a, b) => b.total - a.total);
        // The layers a next page still has something of, when not all of them do.
        const unfinished = [...new Set([...shortened.filter((p) => p.pager.nextOffset !== undefined).map((p) => p.layer.layer), ...(topUnfinished ? ["api"] : [])])];
        const counted =
          include && !args.sections?.length
            ? VERIFY_SECTIONS.filter((section) => !include!(section) && Object.entries(totals).some(([key, n]) => n > 0 && sectionOfList(key.slice(key.indexOf(".") + 1)) === section))
            : [];
        // In brief, a total that says nothing more is left out: an empty list's (on a `since` range they
        // were most of the object), and a not-checked group's ids, which the group's `count` gives.
        // A difference list's zero stays: "none" must not look like "never compared".
        if (inBrief) for (const [name, n] of Object.entries(totals)) if ((n === 0 && !/\.in_(graph|model)_only$/.test(name)) || (brief() && /not_checked\[\d+\]\.ids$/.test(name))) delete totals[name];
        const sentences = [
          ...(short.length > 0
            ? [
                `Lists are pages of ${top.limit} entries from ${top.offset}` +
                  (args.limit === undefined ? ` (sized to keep this result near the ${Math.round(VERIFY_SIZE_TARGET / 1024)} KB compact budget)` : "") +
                  `; counts are over everything. Not whole here: ${short.slice(0, NAMED_SHORT_LISTS).map((g) => g.text).join(", ")}` +
                  (short.length > NAMED_SHORT_LISTS ? ` and ${short.length - NAMED_SHORT_LISTS} more (page.totals)` : "") +
                  ".",
                nextOffset !== undefined
                  ? `For the next page call ${nextPageCall("codebase_verify", args, nextOffset)}` +
                    (args.limit === undefined
                      ? ` (about ${Math.ceil(Math.max(1, ...short.map((g) => g.total - (g.offset + g.returned))) / Math.max(top.limit, 1))} calls at this size at most)`
                      : "") +
                    (unfinished.length > 0 && unfinished.length < paged.length ? ` (layers: ${JSON.stringify(unfinished)} is enough)` : "") +
                    "."
                  : "This is the last page: call again with offset: 0 for the start.",
                // What gets more into one answer.
                args.sections?.length || counted.length > 0 ? "" : "sections: [...] reads only the lists you name, so more of them fit a page.",
              ]
            : []),
          ...(counted.length > 0 ? [`Counted, not listed: call with sections: ${JSON.stringify(counted)} to read them, alone or with others.`] : []),
          // Said whenever a reason in brief is shown, so it does not read as drift. A follow-up shows only the groups with an id here.
          ...(brief() && [buckets, ...paged.map((p) => p.layer)].some((of) => of.not_checked?.some((g) => !staysWhole(g) && (!form.followUp || g.ids.length > 0)))
            ? [`No not_checked entry is drift: its reasons here are headlines, without to_check; sections: ["not_checked"] has why and how to check.`]
            : []),
        ].filter(Boolean);
        const more = sentences.length > 0 ? sentences.join(" ") : undefined;
        const status = [
          ...layers.map((l) => ({ layer: l.layer, status: l.status, text: l.status_text, coverage: l.coverage })),
          ...notVerifiedAll.map((n) => ({ layer: n.layer, status: "not_checked" as const, text: `Not checked: ${n.reason}.` })),
        ];
        // The engine's hints name no tool (the CLI prints them too): say which tools apply here.
        const { hints: _engineHints, ...rest } = report;
        const hints = [
          ...(buckets.in_graph_only.length > 0 ? [IN_CODE_ONLY_HINT] : []),
        ];
        return {
          status,
          ...(staleBase ? { sinceWarning: staleBase } : {}),
          page: pageInfo,
          ...(more ? { more } : {}),
          ...rest,
          ...(inBrief ? nothingApplied(report) : {}),
          buckets: brief() && buckets.not_checked ? { ...buckets, not_checked: briefNotChecked(buckets.not_checked) } : buckets,
          // The sum of the layers' own summaries: the API layer's alone read all zero on a call for the testing layer (#2262).
          summary: layerTotals(layers, apiVerified ? report.summary : undefined),
          ...(report.layers ? { layers: paged.map((p) => layerForResult(shown(p.layer))) } : {}),
          ...(apiDelete ? { model_delete: apiDelete } : {}),
          ...(apiReject ? { reject_call: apiReject } : {}),
          ...(hints.length > 0 ? { hints } : {}),
          ...(staleIndex ? { staleIndex } : {}),
          ...(scope.active ? verifyScopeBlocks(
                scope,
                `codebase_verify ${JSON.stringify({
                  since: args.since,
                  ...(args.files !== undefined ? { files: args.files } : {}),
                  ...(args.layers ? { layers: args.layers } : {}),
                  ...(args.sections ? { sections: args.sections } : {}),
                  detail: "full",
                  ...(args.rootPath ? { rootPath: args.rootPath } : {}),
                })}`,
                inBrief
              ) : {}),
          // The layers compared with the code: not one whose check failed, and not one whose check
          // ran and could compare nothing (status not_checked).
          ...(report.layers_verified
            ? { layers_verified: report.layers_verified.filter((l) => !failed.has(l) && !layers.some((x) => x.layer === l && x.status === "not_checked")) }
            : {}),
          ...(gaps && top.totals["acceptedGaps.contradicted"] ? { acceptedGaps: gaps } : {}),
          ...(consumedApis ? { consumedApis } : {}),
          suggestionDrift,
          ...(notVerifiedAll.length > 0 ? { layers_not_verified: notVerifiedAll } : {}),
          scope: VERIFY_SCOPE,
          // Counted over every list, not this page: the totals the layers' own statuses hold.
          interpret: codebaseVerifyInterpret({
            layers,
            buckets: report.buckets,
            ...(form.followUp ? { followUp: { sections: args.sections } } : {}),
            ...(staleIndex ? { stale: { files: staleIndex.total, items: staleHeld.reduce((n, h) => n + h.elements + h.codeOnly, 0) } } : {}),
          }),
          ...(apiVerified && routesInCode === 0 ? { note: NO_ROUTES_NOTE } : {}),
          ...(index.state === "fresh-with-uncommitted-edits"
            ? { warning: `This report may miss uncommitted edits: ${index.reason}. Call codebase_index with wait: 30 to re-index them.` }
            : {}),
        };
      };
      // The answer at a limit as it is sent: a limit lowered below the one asked carries limitReduced, which counts toward the size.
      const answerAt = (limit: number) => {
        const composed = compose(limit);
        const result: Record<string, any> = form.followUp ? followUpAnswer(composed, args.sections) : composed;
        return args.limit !== undefined && limit < args.limit ? { ...result, ...limitReduced(args.limit, limit, composed.page, args.layers, include, args) } : result;
      };
      const sizeOf = (limit: number) => Buffer.byteLength(compactJson(answerAt(limit), VERIFY_LINE), "utf-8");
      // The most entries per list that keep the result within its budget. Without a limit that is the
      // compact budget. A `limit` of the caller's own may fill one tool result, and
      // is still a ceiling: a limit of 40 on four layers is 40 entries in each of dozens of lists,
      // which overran the client's tool-output limit (#1895).
      const budget = args.limit !== undefined ? DEFAULT_ANSWER_BYTES : VERIFY_SIZE_TARGET;
      const fitting = (ceiling: number, floor: number) => {
        let low = floor;
        let high = ceiling;
        if (sizeOf(high) <= budget) return high;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (sizeOf(mid) <= budget) low = mid;
          else high = mid - 1;
        }
        return low;
      };
      const sized = () => (args.limit === undefined ? fitting(VERIFY_MAX_PAGE_SIZE, VERIFY_MIN_PAGE_SIZE) : fitting(args.limit, 1));
      if (args.summary) return jsonResult(summaryOf(compose(1)), { compact: true, lineWidth: VERIFY_LINE });
      // Decided as the first answer is, so every later page of the call lists the same (GIVES_WAY).
      if (!args.sections?.length && args.detail !== "full") {
        const own = form;
        form = { offset: 0, followUp: false };
        const givenUp = new Set<string>();
        for (const tier of GIVES_WAY) {
          if (sized() >= Math.min(USEFUL_PAGE, args.limit ?? USEFUL_PAGE)) break;
          inBrief = true;
          for (const section of tier) givenUp.add(section);
          if (givenUp.size > 0) include = (name) => !givenUp.has(sectionOfList(name));
        }
        form = own;
      }
      // Short objects on one line: a long list is the bulk of the result.
      return jsonResult(answerAt(sized()), { compact: true, lineWidth: VERIFY_LINE });
    });
  };
}

/**
 * Accepted gaps (#1026) the code contradicts: a matched operation whose route handler the model
 * holds as an application function, where the operation or the handler accepted a gap toward the
 * other. Undefined when none is.
 */
async function acceptedGapsInRoutes(
  model: Model,
  matched: Array<{ id: string; source_file: string; source_symbol: string }>
): Promise<{ contradicted: ContradictedByHandler[]; note: string } | undefined> {
  if (matched.length === 0) return undefined;
  const elements: LocatedElement[] = [];
  let anyGaps = false;
  for (const layerName of model.getLayerNames()) {
    const layer = await model.getLayer(layerName);
    for (const e of layer?.listElements() ?? []) {
      anyGaps ||= e.acceptedGaps().length > 0;
      elements.push({
        id: e.id,
        path: e.path || undefined,
        layer: layerName,
        type: e.type,
        locations: e.source_reference?.locations ?? [],
        acceptedGaps: e.acceptedGaps(),
      });
    }
  }
  if (!anyGaps) return undefined;
  const contradicted = routeHandlerContradictions(matched, elements);
  if (contradicted.length === 0) return undefined;
  return {
    contradicted,
    note:
      "The code routes these operations to a handler the model holds as an application function, and the operation (or " +
      "the handler) accepted a gap toward the other: the decision is stale (gap_reopen in a changeset) or the code " +
      "drifted. Ask the user which.",
  };
}

export const codebaseVerifyHandler = createCodebaseVerifyHandler();

export const codebaseVerifyTool: McpToolDefinition<typeof inputSchema> = {
  name: "codebase_verify",
  description:
    "Compares the indexed code with the model (the active changeset's view when one is active), per layer: HTTP routes " +
    "against API operations, and the routes an OpenAPI file declares against the operations sourced to it; SQL tables " +
    "against data-store collections; compose services, Kubernetes objects, images and launched programs against technology " +
    "elements (system software sourced to a dependency manifest against what it lists); test cases and their tests " +
    "relationships against the testing layer. layers (default all of api, data-store, technology, testing) picks which. " +
    "Every answer carries `interpret`: what each list is, where it came from (a symbol a Tier 0 rule suggests is an element is under suggested_to_check, with suggested_by naming the rule: never a gap or drift), that the judgement is yours, and how to start. " +
    "consumedApis (when present) counts where the model leaves an API the code calls unlinked: a client the model lacks, a client element that reaches no operation or external component, an operation of an API description the code holds that nothing reaches: leads, never drift. It carries the counts and the call that lists them; sections: [\"consumedApis\"] lists the findings grouped per element (named by dotted id), each with what to check, paged with limit and offset. It is read only when layers includes api (or sections names it). sections: [...] gives entries for only the lists named (the others stay counted in page.totals): one list at the limit you ask for. A call with sections or offset follows the first answer and does not repeat its explanation (status text, scope, hints, notes). since (a git ref) and files (paths or globs) read one PR's drift in one call: since marks (in_range: true) the entries, links and test-file rows in files the range changed or deleted, and marks each drift entry (in_graph_only, in_model_only, relationships.in_graph_only) with difference_at_base: absent (the same difference was not there at the merge base), present (it was) or unknown (it can't be told: the entry or range says why). It counts both per list under range and lists absent entries first (detail: compact, the default with since, lists the in-range ones, the absent ones and the unknown ones with a reason of their own; full lists all). It reads the base's files and model, never an index of the base. files narrows every list (consumedApis, acceptedGaps and suggestionDrift's included) to matching files and counts what it left out under filter; statuses, coverage and summary stay over everything, and nothing is decided for you. A since that names a local branch behind its upstream says so in sinceWarning, with the since to pass. suggestionDrift compares what the cascade suggested for each symbol at the last two full `dr analyzer classify` runs (state: compared, with the symbols whose suggestion moved, new and gone, and basis: what differs besides the code), or not_checked with why: a lead to read in the code, never drift or a gap, and not_checked never means no drift. "+
    "The comparison is evidence, not a verdict: you read the code behind what it lists, and what it can't see or confirm is yours to check, never counted as drift. " +
    "The top-level summary is the sum of the verified layers' own summaries (each layer's is under layers). The testing layer carries test_files: one row per test file with how many of its tests the model ties to a sketch and what is left to read there (sections: [\"test_files\"] lists the rows; the summary answer keeps their counts). With sections: [\"test_files\"] a row with suggested tests also carries call, the codebase_extract call that takes that file's suggestions as sketches: yours to send or not. " +
    "reject_call (with routes in the code only) is the codebase_extract reject call for the routes on the page, each named file#METHOD /path: write each reason, drop the routes you model, send it. A route in a test file is listed like any other: nothing leaves the list until you record it. " +
    "Read status first: each layer is in_step (every element compared, nothing differs), partial (nothing differs among what was compared, but some elements were not, however many: never read that as in step), drifted, or not_checked (nothing could be " +
    "compared: never read that as in step), with its coverage (model elements, how many were checked). Each layer under " +
    "layers has buckets: matched, in_graph_only (in the code, not the model), suggested_to_check (when a rule suggests a symbol is an element the model lacks), in_model_only (in the model, not found in the " +
    "code: read the code to confirm it is drift, each with its reason) and not_indexed (a parse gap, not drift), a not_checked list by reason with what " +
    "would make each group checkable (duplicate_of names the sketch a duplicate one repeats), and a summary; the top-level buckets are the API layer's. Every list is a page: " +
    "limit entries (default: as many as fit the 15 KB compact budget; a limit of yours may fill one 40 KB tool result and is lowered only past that, and limitReduced says so, with limitAsked, what bounds it, the longest lists and the call that reads one of them at the limit asked) from offset. When a default answer on a large model would give each list under " + `${USEFUL_PAGE} entries, it gives the page to the differences: matched, relationships.matched, ignored and accepted_gaps (links' lists too) and the ids of not_checked are counted and not listed (then tests_to_check, inferred_to_check and test_files too, then suggested_to_check_groups), not_checked reasons are in brief without to_check, checks is left out, and rules and rejections that applied nothing keep only their counts; more names what was counted, sections lists it in full, and detail: \"full\" leaves nothing out. ` + " summary: true returns only each layer's status, coverage, counts and page.totals, no entries (read it first on a large model, then ask for one layer). Statuses, coverage and counts are always over everything; " +
    "page.totals gives every list's true length (a brief answer leaves out empty ones), page.nextOffset is the next offset (absent on the last page), and more " +
    "names the call for the next page. Symbols " +
    "codebase_extract recorded as not elements (reject) are left out of in_graph_only and listed under ignored; rejections " +
    "says where those decisions were read from, how many, and how many each layer applied (they are local to a checkout). " +
    "The project's kept rules (documentation-robotics/extraction-rules.yaml) are applied as codebase_extract applies them: what a rule " +
    "says is not an element is listed under ignored with the rule, and rules says how many rules were read and applied. " +
    "A tests link the code shows that a kept rule or a recorded rejection covers is under relationships.ignored, counted and no difference, and one an accepted gap (gap_accept) covers is under relationships.accepted_gaps. The top-level acceptedGaps.contradicted is the reverse (a decision the code contradicts), paged with the other lists. It doesn't check other layers. Needs an index: with none, while a run is in flight, or when the index is stale as a whole (no git HEAD, another analyzer's), it says so and names the codebase_index call. " +
    "An index stale in only some source files still answers: what the graph holds of those files is left out of the comparison (staleIndex names them and counts what each layer held out), the model's elements in them are listed under not_checked (kind staleIndex, never missing or drift) with the exact codebase_index call that refreshes it, and everything else is compared as always. Read-only.",
  inputSchema,
  writes: () => false,
  handler: codebaseVerifyHandler,
};
