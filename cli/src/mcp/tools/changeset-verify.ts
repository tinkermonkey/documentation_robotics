/**
 * changeset_verify — compare a planned changeset with what was built. It changes no element: copying
 * the source references it lists onto the plan is changeset_adopt_source_references. It notes the
 * verify on a staged plan for its landing to read (core/verify-note.ts). Returns the compact report
 * by default (`compactVerifyReport`); `detail: "full"` returns every field, its lists paged when large.
 * See `cli/src/core/changeset-verify.ts` and docs/CHANGE_MODELING.md.
 */

import { z } from "zod";
import { changesetArgument, limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import { itemOrOther, strictItem } from "../strict-schema.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Changeset } from "../../core/changeset.js";
import {
  compactVerifyReport,
  fromGraphElement,
  planFromModel,
  verifyChangesetInModel,
  VERIFY_LIST_LIMIT,
  VERIFY_SECTION_PAGE_SIZE,
  VERIFY_SECTIONS,
  type GiveWay,
  type VerifySection,
} from "../../core/changeset-verify.js";
import { CODE_EVIDENCE_SECTIONS, CODE_GRAPH_SECTIONS, compactCodeEvidence, type CodeEvidenceSection } from "../../core/code-evidence-compact.js";
import { staleLocationsOnPlan, staleOnPlanText } from "../../core/source-reference-adoption.js";
import type { CodeEvidenceReport } from "../../core/code-evidence.js";
import type { Model } from "../../core/model.js";
import { countsOfCodeEvidence, countsOfReport, noteVerify, type VerifyOutcome } from "../../core/verify-note.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { readSymbolInFile } from "../../core/symbol-in-file.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { canonicalRoots, defaultCodebaseToolDeps, refreshIndexCall, requireFreshIndex, staleIndexNote, type CodebaseToolDeps } from "./codebase-shared.js";
import { findCallPath, findSymbol } from "../../analyzers/call-path.js";
import { cardId } from "../../analyzers/cards/build.js";
import { collectJsTestCases } from "../../analyzers/cards/test-cases.js";
import { verifyAgainstCode } from "../../core/code-evidence.js";
import { loadExtractionCoverage } from "../../core/extraction-observability.js";
import { routerPrefixReader } from "../../core/code-matcher.js";
import { readFileSync } from "node:fs";
import * as nodePath from "node:path";
import { detailField, compactJson, jsonResult, loadModel, reloadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { verifyWithCodeGraph } from "./verify-code-graph.js";
import { assertChangesetsExist, callsInto, closedPlanNote, CHANGESET_ALIAS_DESCRIPTION, changesetArg, milestoneArgs, milestoneField, missingChangesets, resolveChangeset } from "./changeset-shared.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES, largestFitting, USEFUL_PAGE } from "../../core/paging.js";
import { milestoneScope, scopeViewOfGraph } from "../../core/milestone-scope.js";

/**
 * The size a compact or sections answer aims at without a limit: the 15 KB compact budget every tool keeps
 * (#2541; it was 40 KB, about one tool result, #1350). detail: "full" and a limit of the caller's own go beyond it.
 */
export const VERIFY_RESULT_TARGET = COMPACT_ANSWER_BYTES;

/**
 * The as-built changeset `against` names: `against.changeset`, or its older name
 * `against.changesetId` (#1158). The refusal for both with different values says it is in `against`.
 */
function againstChangeset(against: { changeset?: string; changesetId?: string }): string | undefined {
  try {
    return changesetArg(against);
  } catch (error) {
    if (!(error instanceof CLIError)) throw error;
    throw new CLIError(`In "against": ${error.message}`, ErrorCategory.USER, [
      'Pass only "against.changeset"; "against.changesetId" is its older name',
    ]);
  }
}

const againstShape = strictItem("against", {
    changeset: z
      .string()
      .optional()
      .describe(
        "The as-built changeset (by ID or name). Build it from codebase_extract's cards (with since) and your reading of the code, " +
          "never a copy of the plan: a copy matches by definition."
      ),
    changesetId: z.string().optional().describe(CHANGESET_ALIAS_DESCRIPTION),
    base: z
      .boolean()
      .optional()
      .describe("Compare with the base model, e.g. after the as-built changeset was committed on the branch."),
    extracted: z
      .boolean()
      .optional()
      .describe(
        "With base: the base holds a landed extraction of the build, so what extraction can't see is " +
          "unverifiable rather than missing, as against an extracted as-built changeset."
      ),
    code: z
      .boolean()
      .optional()
      .describe(
        "Read the plan against the code graph as it is now, with no as-built changeset (for a plan that already landed, or any plan whose " +
          "code exists). Returns evidence per planned element (is its symbol in the code, in its file or elsewhere) and link (does the code " +
          "call from one end to the other, directly or through other symbols), not a verdict. Needs the code indexed (codebase_index)."
      ),
}).describe('What was built: {"changeset": "..."}, {"base": true} (with "extracted": true after an extraction landed), or {"code": true}.');


/**
 * A string in `against` is the as-built changeset's name or id. "code" or "base", with no changeset of that name, meant the
 * object form (#2474): the refusal names it instead of answering that no such changeset exists.
 */
async function assertNotAFormName(rootPath: string | undefined, against: unknown, offerCode: boolean): Promise<void> {
  if (typeof against !== "string") return;
  const form = against.toLowerCase();
  if (form !== "code" && form !== "base") return;
  if ((await missingChangesets(rootPath, [against])).length === 0) return;
  const instead =
    form === "base"
      ? 'to compare with the base model, pass "against": {"base": true}'
      : offerCode
        ? 'to read the plan against the code graph, pass "against": {"code": true}'
        : '"against": {"code": true} is for changeset_verify only, so compare with an as-built changeset or {"base": true}';
  throw new CLIError(`No changeset is named '${against}', and a string in against is a changeset's name or id: ${instead}`, ErrorCategory.USER, [
    'Use "changeset_list" to see the staged changesets',
  ]);
}

/** What `against` names, as one object: a string is the as-built changeset's name or id (#1907). */
export type AgainstObject = z.infer<typeof againstShape>;
export function normalizeAgainst(against: string | AgainstObject): AgainstObject;
export function normalizeAgainst(against: string | AgainstObject | undefined): AgainstObject | undefined;
export function normalizeAgainst(against: string | AgainstObject | undefined): AgainstObject | undefined {
  return typeof against === "string" ? { changeset: against } : against;
}

/**
 * changeset_brief's sections a call may send here too (#2436): why verify has none of them. Its counts
 * head every answer, so there is no summary section to ask for.
 */
const VERIFY_SECTIONS_NOT_TAKEN: Record<string, string> = {
  summary: "the counts head every changeset_verify answer: leave sections out for the compact report, which is the summary",
  byLayer: "pass layers to narrow the items and their counts to some layers",
  changes: "that is a changeset_brief section: changeset_verify lists matched, missing, divergent and the others",
  unwired: "that is a changeset_brief section, for catalog links a plan's elements lack: changeset_verify lists the planned links the code lacks as missing, and the ones it can't see or the build doesn't show as unverifiable",
};

/** The forms `against` takes, said whenever it is missing or wrong (#1928). */
const AGAINST_FORMS =
  'the as-built changeset\'s name or id as a string, or an object: {"changeset": "<as-built changeset>"}, ' +
  '{"base": true} (with "extracted": true after an extraction landed), or {"code": true} (changeset_verify only)';

/** The plan and what it was built as: the inputs changeset_verify and changeset_adopt_source_references share. */
export const verifyComparisonInputs = {
  changeset: changesetArgument("The planned changeset, by ID or name. Defaults to the active changeset."),
  planned: z.string().optional().describe(CHANGESET_ALIAS_DESCRIPTION),
  against: itemOrOther([z.string().min(1), againstShape], { name: "against", forms: AGAINST_FORMS })
    .optional()
    .describe(
      'What was built: the as-built changeset\'s name or id as a string, or {"changeset": "..."}, {"base": true} (with "extracted": true after an extraction landed), or {"code": true}. ' +
        "Default: the plan's only staged as-built record (codebase_extract's verification record of it), named in the notes; with several, the call is refused naming them."
    ),
  matchBySource: z
    .boolean()
    .optional()
    .describe("Also match elements of the same layer and type that share a source file (default true)."),
  rootPath: rootPathSchema,
};

export type VerifyComparisonArgs = z.infer<z.ZodObject<typeof verifyComparisonInputs>>;

const inputSchema = {
  ...verifyComparisonInputs,
  detail: detailField()
    .describe(
      "compact (default): the counts and confidence; missing, divergent and probable matches one line each; source " +
        "references; the warning; unverifiable items one line per reason; unplanned changes counted per type. full: " +
        "every field of the report (every match with its notes and unverifiable fields, every unplanned item), its lists in pages past one tool result."
    ),
  sections: sectionsArgument([...VERIFY_SECTIONS, ...CODE_GRAPH_SECTIONS] as const, "Return only these sections, each in full (elements and relationships), under the counts, a page of limit entries each; " +
        "with detail: \"full\" they come whole, as changeset_brief gives them. Against an as-built changeset or the base: " +
        VERIFY_SECTIONS.join(", ") + ". Against the code ({code: true}): " + CODE_EVIDENCE_SECTIONS.join(", ") + ' (elementsNotChecked and relationshipsNotChecked list what the graph could not look up, each with its reason; toRead the files to read). ' +
        '["unplanned"] lists the unplanned items the compact report counts; ["matched"] every match with its notes; ' +
        '["probable"] the probable matches with their reasons; ["sourceReferences"] each gap with the reference to adopt, and each stale location with the call that removes it. ' +
        '["divergent"] carries takeBuilt on each item: ready model_update, relationship_delete and relationship_add calls ' +
        'that take the built value (as does a match in ["matched"] whose status the build moved forward); ["unplanned"] carries takeBuilt on each item the build added: a ready model_add (and a ' +
        "relationship_add per link to the plan or the model), a ready relationship_add for a link no element the build added carries (one an added element carries has takeBuiltWith naming it, and no takeBuilt of its own), or a ready model_delete for an element the build deleted that the plan keeps. They are offered, never applied: " +
        "judge each first. Each call names the plan as its changeset while the plan is staged; to send several in one list, put changeset once on the call, not on its items.", VERIFY_SECTIONS_NOT_TAKEN),
  layers: z
    .array(z.string())
    .optional()
    .describe(
      "Only the items touching elements in these layers (canonical layer names): a match by its " +
        "planned or built element, a relationship by either end. Combines with ids (either keeps an item). The " +
        "counts are computed over those items, with the whole plan's in wholePlan (subset says what the numbers cover)."
    ),
  ids: z
    .array(z.string())
    .optional()
    .describe(
      "Only the items touching these element ids. The counts are computed over them (a slice of a big plan reads as " +
        "complete when its own elements are), with the whole plan's in wholePlan."
    ),
  milestone: milestoneField,
  limit: limitArgument(
      `The most entries to return from each list: lines of the compact report (default ${VERIFY_LIST_LIMIT}) or items of a section ` +
        `(default ${VERIFY_SECTION_PAGE_SIZE}), fewer when the default would make the answer larger than about ${Math.round(VERIFY_RESULT_TARGET / 1024)} KB (page.limit says what was used); ` +
        "any size is accepted and taken as given. A page size, not a cut-off: the summary counts are " +
        "over everything, and page.totals gives every list's true length."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Skip this many entries of each list: repeat the call with the same arguments and the result's page.nextOffset for the next page."),
};

export type ChangesetVerifyArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/**
 * Compares the plan with what was built, reading the model fresh from disk. Shared by
 * changeset_verify and changeset_adopt_source_references, so both see the same matches.
 */
export async function runVerify(
  args: VerifyComparisonArgs,
  extra: {
    /** Set by the caller that wants the code graph's evidence: call paths and symbol lines (verify-code-graph.ts). */
    codeGraph?: CodebaseToolDeps;
    /** The caller is changeset_verify, which can read the plan against the code, so its refusal offers that (#1965). */
    offerCode?: boolean;
    /** The caller is changeset_verify: the verify is noted on the plan, which its landing reads (#2432). */
    note?: boolean;
  } = {}
): Promise<{
  model: Model;
  manager: StagingAreaManager;
  planned: Changeset;
  /** The plan as the call named it (`changeset`, or its older name `planned`); undefined for the active one. */
  plannedName?: string;
  /** The as-built changeset compared against, when `against.changeset` named one. */
  asBuilt?: Changeset;
  report: Awaited<ReturnType<typeof verifyChangesetInModel>>;
}> {
  const plannedName = changesetArg(args, { alias: "planned" });
  const against = normalizeAgainst(args.against);
  const asBuiltName = against ? againstChangeset(against) : undefined;
  if (against?.code) {
    throw new CLIError('"against.code" is for changeset_verify only', ErrorCategory.USER, [
      "changeset_adopt_source_references copies references from an as-built changeset or the base model",
    ]);
  }
  if (asBuiltName && against!.base) {
    throw new CLIError('Pass either "against.changeset" or "against.base", not both', ErrorCategory.USER);
  }
  if (against?.extracted && !against.base) {
    throw new CLIError('"against.extracted" goes with "against.base"', ErrorCategory.USER, [
      "An as-built changeset from codebase_extract is recognised on its own",
    ]);
  }
  if (!asBuiltName && !against?.base) {
    throw new CLIError("Nothing to verify against", ErrorCategory.USER, [
      "Run codebase_extract with since (the branch's base) to read the build into an as-built record of the plan, then verify again",
      'Pass "against": {"changeset": "<as-built changeset>"} to compare with another changeset',
      'Pass "against": {"base": true} to compare with the base model',
      ...(extra.offerCode
        ? [
            'Pass "against": {"code": true} to read the plan against the code graph, with no as-built changeset: the way to verify a change whose code ' +
              "codebase_extract can't read (Ansible, workflow or other configuration files). Items it can't look up come back not checked, with the files to read by hand; that is never drift",
          ]
        : [
            'Or, for references you confirmed by reading the code, pass "references" ({id, sourceFile, sourceSymbol}) with no ids and no against to set them on the plan',
          ]),
    ]);
  }
  // A name that matches no changeset is refused before the model is read (#1743).
  await assertChangesetsExist(args.rootPath, [plannedName]);
  await assertNotAFormName(args.rootPath, args.against, extra.offerCode === true);
  await assertChangesetsExist(args.rootPath, [asBuiltName]);
  // Always read the model fresh: the build is often committed outside MCP (`dr changeset commit` is
  // not exposed here), and a cached model would compare against the base as it was when the server
  // started. Verify is infrequent, so the reload is cheap insurance.
  const model = await reloadModel(args.rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  const asBuilt = asBuiltName ? await resolveChangeset(manager, asBuiltName) : undefined;
  // `against` names the as-built record and `changeset` the plan, whether or not `changeset` is sent (#2488).
  // With no plan named the plan is the active changeset; when none is active, or the active one is itself an
  // as-built record (a reconcile is made active, or the agent activated it, #2174), it is the plan the record verifies. A
  // record whose plan can't be found is refused, never compared with itself or read as the plan.
  let planned: Changeset;
  let defaultedPlan: string | undefined;
  if (plannedName) {
    planned = await resolveChangeset(manager, plannedName, "changeset");
  } else {
    const activeId = await manager.getActiveId();
    const active = activeId ? await manager.load(activeId) : null;
    const activeIsRecord = active ? (await manager.purposeOf(active)).purpose === "verification" : false;
    if (active && !activeIsRecord) {
      planned = active;
      const asBuiltPlan = asBuilt ? (await manager.purposeOf(asBuilt)).verifies : undefined;
      if (asBuilt && asBuiltPlan && asBuiltPlan !== active.id) {
        defaultedPlan = `No changeset was named, so the active changeset '${active.name}' is the plan, though '${asBuilt.name}' records a build of '${asBuiltPlan}'. Pass changeset to name the plan.`;
      }
    } else {
      const asBuiltPurpose = asBuilt ? await manager.purposeOf(asBuilt) : undefined;
      const record = asBuiltPurpose?.purpose === "verification" ? asBuilt : active ?? undefined;
      if (!record) {
        planned = await resolveChangeset(manager, undefined, "changeset"); // none active: refused with the calls that fix it
      } else {
        const verifies = (await manager.purposeOf(record)).verifies;
        const plan = verifies ? await manager.load(verifies).catch(() => null) : null;
        if (!plan) {
          throw new CLIError(
            `No changeset was named, and '${record.name}' is an as-built record whose plan ${verifies ? `('${verifies}') is no longer staged` : "is not recorded"}`,
            ErrorCategory.USER,
            [
              `Pass the plan: changeset_verify ${JSON.stringify({ changeset: "<the plan>", against: record.name })} (against is the as-built record, changeset the plan)`,
              'Use "changeset_list" to find the plan',
            ]
          );
        }
        planned = plan;
        defaultedPlan = active
          ? `No changeset was named and the active one is the as-built record, so the plan it verifies, '${planned.name}', was used. Pass changeset to name another.`
          : `No changeset was named and none is active, so the plan '${record.name}' verifies, '${planned.name}', was used. Pass changeset to name another.`;
      }
    }
  }
  if (asBuilt) {
    if (planned.id === asBuilt.id) {
      throw new CLIError(`"${asBuilt.name}" is both the changeset and against: the as-built record would be compared with itself`, ErrorCategory.USER, [
        `Pass changeset: the plan (changeset_verify ${JSON.stringify({ changeset: "<the plan>", against: asBuilt.name })})`,
      ]);
    }
    const plannedPurpose = await manager.purposeOf(planned);
    if (plannedPurpose.purpose === "verification" && (await manager.purposeOf(asBuilt)).purpose !== "verification") {
      throw new CLIError(
        `"${planned.name}" is an as-built record and "${asBuilt.name}" is not: the plan and the record are the wrong way round`,
        ErrorCategory.USER,
        [
          `against names the as-built record and changeset the plan: changeset_verify ${JSON.stringify({ changeset: plannedPurpose.verifies ?? asBuilt.name, against: planned.name })}`,
        ]
      );
    }
  }
  // Compared with the base without a landed extraction, a plan is only compared with what was there before: not a check of a build.
  const note = extra.note && (asBuilt || against!.extracted === true)
    ? (outcome: VerifyOutcome) =>
        noteVerify({ manager, rootPath: model.rootPath, codebaseRoot: model.codebaseRoot ?? model.rootPath, planned, against: asBuilt ?? "base", outcome })
    : undefined;
  const comparison = {
    planned,
    against: asBuilt ? { changeset: asBuilt } : { base: true as const, extracted: against!.extracted === true },
    matchBySource: args.matchBySource,
  };
  const verifying = extra.codeGraph ? verifyWithCodeGraph(model, comparison, extra.codeGraph) : verifyChangesetInModel(model, comparison);
  const report = await verifying.catch(async (error) => {
    await note?.("failed");
    throw error;
  });
  if (note) report.notes.push(...(await note(countsOfReport(report.summary))));
  if (defaultedPlan) report.notes.unshift(defaultedPlan);
  return { model, manager, planned, ...(plannedName ? { plannedName } : {}), ...(asBuilt ? { asBuilt } : {}), report };
}

/**
 * changeset_verify's answer: the compact report or the sections asked for, each list a page. Without
 * a limit the page holds the default number of entries per list, or fewer when that would make the
 * answer larger than {@link VERIFY_RESULT_TARGET} bytes: the most that fit (at least one), with
 * `sized` saying so. page.nextOffset follows the size used, so the pages stay contiguous whatever
 * size each call picks. An explicit limit is taken as given. detail: "full" without sections is
 * sized by {@link fitFullAnswer}; with them, the sections come whole.
 */
export function fitVerifyReport(
  report: Parameters<typeof compactVerifyReport>[0],
  options: Parameters<typeof compactVerifyReport>[1] & {}
): ReturnType<typeof compactVerifyReport> | (ReturnType<typeof compactVerifyReport> & { sized: string }) {
  if (options.detail === "full" && !options.sections?.length) {
    return fitFullAnswer((limit) => compactVerifyReport(report, { ...options, ...(limit !== undefined ? { limit } : {}) }), options.limit);
  }
  const at = (giveWay?: GiveWay) =>
    fitPages((limit) => compactVerifyReport(report, { ...options, ...(giveWay ? { giveWay } : {}), ...(limit !== undefined ? { limit } : {}) }), options);
  let answer = at();
  if (!("sized" in answer) || options.sections?.length) return answer;
  // The fixed text gives way before the entries: the reading notes as soon as the default page doesn't fit, the
  // rest only while a list would still get under a useful page (#2673, #2739, #2923).
  answer = at(1);
  for (const giveWay of [2, 3] as const) {
    const limit = "sized" in answer ? (answer as { page?: { limit: number } }).page?.limit : undefined;
    if (limit === undefined || limit >= USEFUL_PAGE) break;
    answer = at(giveWay);
  }
  return answer;
}

/**
 * detail: "full" without sections (#2885), against anything: the report as it is when it fits one tool result,
 * else every list a page at the most entries that do. A limit of the caller's own is taken as given.
 */
function fitFullAnswer<T extends object>(at: (limit?: number) => T, limit: number | undefined): T | (T & { sized: string }) {
  const first = at(limit);
  const size = (r: unknown) => Buffer.byteLength(compactJson(r), "utf-8");
  if (limit !== undefined || size(first) <= DEFAULT_ANSWER_BYTES) return first;
  const longest = Math.max(1, ...Object.values((at(1) as { page: { totals: Record<string, number> } }).page.totals));
  const sized = (entries: number, over = false) => ({
    sized:
      `Lists are pages of ${entries} entries here, to keep this answer within one tool result (${Math.round(DEFAULT_ANSWER_BYTES / 1024)} KB)` +
      (over ? " (even so it is larger: its fixed parts, or what one entry holds, are)" : "") +
      ". page.totals gives each list's length and more names the call for the next page. limit takes any size: a large one returns every list whole.",
    ...at(entries),
  });
  const entries = largestFitting(1, longest, (n) => size(sized(n)) <= DEFAULT_ANSWER_BYTES);
  return sized(entries, size(sized(entries)) > DEFAULT_ANSWER_BYTES);
}

/**
 * The code evidence's answer, sized the same way (#2458): without a limit, pages are as long as keeps it
 * near {@link VERIFY_RESULT_TARGET}.
 */
export function fitCodeEvidence(
  report: CodeEvidenceReport,
  options: Parameters<typeof compactCodeEvidence>[1] & {}
): ReturnType<typeof compactCodeEvidence> | (ReturnType<typeof compactCodeEvidence> & { sized: string }) {
  const at = (limit?: number) => compactCodeEvidence(report, { ...options, ...(limit !== undefined ? { limit } : {}) });
  if (options.detail === "full" && !options.sections?.length) return fitFullAnswer(at, options.limit);
  return fitPages(at, options);
}

/** The pages of `at(limit)`: the call's limit as given, else the most entries per list that keep the answer near the target. */
function fitPages<T extends object>(
  at: (limit?: number) => T,
  options: { limit?: number; detail?: "compact" | "full"; sections?: readonly unknown[] }
): T | (T & { sized: string }) {
  const first = at(options.limit);
  if (options.detail === "full" || options.limit !== undefined) return first;
  const size = (r: unknown) => Buffer.byteLength(compactJson(r), "utf-8");
  if (size(first) <= VERIFY_RESULT_TARGET) return first;
  const defaultLimit = options.sections?.length ? VERIFY_SECTION_PAGE_SIZE : VERIFY_LIST_LIMIT;
  // The size is of the answer as sent, with the `sized` note on it: measuring the report alone left
  // the note's bytes over the target.
  const sized = (limit: number, over: boolean) => ({
    ...at(limit),
    sized:
      `Lists are pages of ${limit} entries here, not the default ${defaultLimit}, to keep this answer near ${Math.round(VERIFY_RESULT_TARGET / 1024)} KB` +
      (over ? " (even so it is larger: its fixed parts, or what one entry holds, are)" : "") +
      ". The counts are over everything; page.totals gives each list's length and more names the call for the next page. limit takes any size.",
  });
  let low = 1;
  let high = defaultLimit - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(sized(mid, false)) <= VERIFY_RESULT_TARGET) low = mid;
    else high = mid - 1;
  }
  return sized(low, size(sized(low, false)) > VERIFY_RESULT_TARGET);
}

/**
 * The milestone filter a call gives, read from the plan as it leaves the model (the elements
 * scheduled for the milestone and what in the plan reaches them), or undefined without one.
 */
export async function milestoneFilter(
  model: Model,
  planned: Changeset,
  milestone: string | string[] | undefined
): Promise<{ milestones: string[]; elements: string[] } | undefined> {
  const names = milestoneArgs(milestone);
  if (names.length === 0) return undefined;
  const scope = milestoneScope(scopeViewOfGraph(await ChangesetGraph.build(model, planned)), names);
  return { milestones: scope.milestones.map((m) => m.id), elements: scope.elements };
}

/** changeset_verify against the code graph (#1465): evidence per planned element and link, no verdict. The whole report; the call's answer is {@link changesetVerifyHandler}'s. */
export async function verifyAgainstCodeGraph(args: ChangesetVerifyArgs, deps: CodebaseToolDeps = defaultCodebaseToolDeps): Promise<CodeEvidenceReport> {
  return (await readCodeEvidence(args, deps)).report;
}

/** The code evidence, with the milestone filter the call gives (the elements scheduled for it and what reaches them in the plan). */
async function readCodeEvidence(args: ChangesetVerifyArgs, deps: CodebaseToolDeps) {
  const against = normalizeAgainst(args.against) ?? {};
  if (againstChangeset(against) || against.base || against.extracted) {
    throw new CLIError('Pass "against": {"code": true} alone', ErrorCategory.USER, [
      'Use "against": {"changeset": ...} or {"base": true} to compare with an as-built changeset or the base model',
    ]);
  }
  await assertChangesetsExist(args.rootPath, [changesetArg(args, { alias: "planned" })]);
  const model = await reloadModel(args.rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  const planned = await resolveChangeset(manager, changesetArg(args, { alias: "planned" }), "changeset");
  const milestone = await milestoneFilter(model, planned, args.milestone);
  const note = (outcome: VerifyOutcome) =>
    noteVerify({ manager, rootPath: model.rootPath, codebaseRoot: model.codebaseRoot ?? model.rootPath, planned, against: "code", outcome });
  // A read that fails (no index, say) is the plan's last verify too.
  const report = await reportAgainstCode(args, deps, model, planned).catch(async (error) => {
    await note("failed");
    throw error;
  });
  return { report, milestone, note };
}

async function reportAgainstCode(args: ChangesetVerifyArgs, deps: CodebaseToolDeps, model: Model, planned: Changeset) {
  const plan = await planFromModel(model, planned);
  const { projectRoot, codebaseRoot } = await canonicalRoots(model);
  // An index stale only in some source files still answers (#2597): the plan's items in those files come back not checked, with the call that refreshes the index; the rest are looked up as always.
  const { analyzer, staleFiles } = await requireFreshIndex(projectRoot, codebaseRoot, deps, "changeset_verify", { uncommittedEdits: true, perFile: true });
  const refresh = refreshIndexCall(args.rootPath);
  const backend = await deps.getAnalyzer(analyzer);
  if (!backend?.withCodeGraph) throw new CLIError(`The ${analyzer} analyzer can't be read for call paths`, ErrorCategory.USER);
  // The element as the plan leaves it: an update's base locations, and a link's end the plan doesn't change (#2351).
  const projected = await ChangesetGraph.build(model, planned);
  const lookup = (id: string) => {
    const element = projected.getElement(id);
    return element ? fromGraphElement(element) : undefined;
  };
  // The router prefixes a route's file declares, so a route the graph reads without its prefix pairs (#2159, #2274).
  const coverage = await loadExtractionCoverage(analyzer);
  const prefixesOf = routerPrefixReader((file) => readFileSync(nodePath.join(codebaseRoot, file), "utf-8"));
  const report = await backend.withCodeGraph(
    projectRoot,
    (graph) =>
      verifyAgainstCode(plan, {
        symbols: async (sites) => Promise.all(sites.map((site) => findSymbol(graph, site, { prefixesOf }))),
        inFile: (site) => readSymbolInFile(codebaseRoot, site.file, site.symbol),
        testTitles: async (files) => {
          const read = await collectJsTestCases(graph, (qn) => cardId(graph.project, qn), { sourceRoot: codebaseRoot, files: new Set(files), edgeTypes: new Set() });
          return Object.fromEntries(read.filesRead.map((f) => [f, { cases: read.fileCases[f] ?? [], suites: read.fileSuites[f] ?? [] }]));
        },
        testCalls: async (files) => {
          const read = await collectJsTestCases(graph, (qn) => cardId(graph.project, qn), { sourceRoot: codebaseRoot, files: new Set(files), edgeTypes: new Set(["CALLS"]) });
          return read.calls;
        },
        paths: async (pairs) => {
          const out: Array<string[] | null> = [];
          for (const { from, to } of pairs) out.push(await findCallPath(graph, from, to));
          return out;
        },
      }, {
        lookup,
        coverage,
        ...(staleFiles.length
          ? { stale: { files: new Set(staleFiles), refresh, note: (touched: string[]) => staleIndexNote(staleFiles, { refresh, again: "call changeset_verify again", touched }) } }
          : {}),
      }),
    { codebaseRoot }
  );
  // Per location, from the files themselves: an element found at one of its locations still names the others that are dead (#2744).
  const stale = await staleLocationsOnPlan(model, planned);
  if (stale.length > 0) report.sourceReferences = { stale, next: staleOnPlanText(stale) };
  return report;
}

/**
 * What a call with no `against` compares with (#2297): the plan's only staged as-built record, with a
 * note saying so. With the as-built record active and no plan named, the record itself (runVerify then
 * reads the plan it verifies). Several records are refused, naming them; none leaves `against` unset,
 * and runVerify's refusal says how to make one.
 */
export async function defaultAgainst(args: Pick<ChangesetVerifyArgs, "changeset" | "planned" | "rootPath">): Promise<{ against: string; note?: string } | undefined> {
  const named = changesetArg(args, { alias: "planned" });
  await assertChangesetsExist(args.rootPath, [named]);
  const model = await loadModel(args.rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  const plan = await resolveChangeset(manager, named, "changeset");
  if (!named && (await manager.purposeOf(plan)).purpose === "verification") {
    // runVerify reads the plan it verifies, and its note says so.
    return { against: plan.id! };
  }
  const records = await manager.verificationsOf(plan);
  if (records.length === 0) return undefined;
  const names = (await Promise.all(records.map(async (id) => (await manager.load(id))?.name ?? id))).sort();
  if (records.length > 1) {
    throw new CLIError(
      `No against was given, and the plan '${plan.name}' has ${records.length} staged as-built records: ${names.map((n) => `'${n}'`).join(", ")}`,
      ErrorCategory.USER,
      [`Pass "against": the one to compare with (${names.map((n) => JSON.stringify(n)).join(" or ")})`, 'Use "changeset_list" to see when each was made']
    );
  }
  return {
    against: records[0],
    note: `No against was given: the plan's only staged as-built record, '${names[0]}', was used. Pass against to compare with another.`,
  };
}

/** The call's own arguments, for the next-page call an answer names: everything it was given but the offset. */
function callArgsOf(args: ChangesetVerifyArgs): Record<string, unknown> {
  const { offset: _offset, ...own } = args;
  return Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined));
}

/**
 * changeset_verify's answer against the code: the evidence in the form the call asks for (compact,
 * sections, or whole with detail: "full"), a page of each list sized to keep it near
 * {@link VERIFY_RESULT_TARGET} (#2458).
 */
export async function codeEvidenceAnswer(
  args: ChangesetVerifyArgs,
  deps: CodebaseToolDeps = defaultCodebaseToolDeps
): Promise<ReturnType<typeof fitCodeEvidence> & { notes?: string[] }> {
  const sections = sectionsFor<CodeEvidenceSection>(args.sections, CODE_EVIDENCE_SECTIONS, 'changeset_verify against the code ({"code": true})', `Against an as-built changeset or the base the sections are ${VERIFY_SECTIONS.join(", ")}`);
  const { report, milestone, note } = await readCodeEvidence(args, deps);
  const notes = await note(countsOfCodeEvidence(report));
  const answer = fitCodeEvidence(report, { detail: args.detail, sections, layers: args.layers, ids: args.ids, milestone, limit: args.limit, offset: args.offset, callArgs: callArgsOf(args) });
  return notes.length > 0 ? { ...answer, notes } : answer;
}

/**
 * `sections` as the form of answer the call reads: each name must be one that form has, or the call is
 * refused naming the valid ones (a section of the other form, `summary` or `unwired` too, is a
 * mistake the refusal says how to correct).
 */
function sectionsFor<S extends string>(sections: readonly string[] | undefined, valid: readonly S[], form: string, other: string): S[] | undefined {
  if (!sections?.length) return undefined;
  const bad = sections.filter((s) => !(valid as readonly string[]).includes(s));
  if (bad.length > 0) {
    throw new CLIError(`sections ${bad.map((s) => `'${s}'`).join(", ")} ${bad.length > 1 ? "are" : "is"} not ${bad.length > 1 ? "sections" : "a section"} of ${form}`, ErrorCategory.USER, [
      `${form} takes sections: ${valid.join(", ")}`,
      `${other}`,
    ]);
  }
  return sections as S[];
}

/** changeset_verify over `deps`: what it reads the code graph through (a test gives a fake one). */
export function createChangesetVerifyHandler(deps: CodebaseToolDeps = defaultCodebaseToolDeps) {
  return (args: ChangesetVerifyArgs): Promise<CallToolResult> => verifyCall(args, deps);
}

export const changesetVerifyHandler = createChangesetVerifyHandler();

async function verifyCall(args: ChangesetVerifyArgs, deps: CodebaseToolDeps): Promise<CallToolResult> {
  return runTool(async () => {
    if (normalizeAgainst(args.against)?.code) {
      return jsonResult(await codeEvidenceAnswer(args, deps), { compact: true });
    }
    const sections = sectionsFor<VerifySection>(args.sections, VERIFY_SECTIONS, "changeset_verify against an as-built changeset or the base", `Against the code ({"code": true}) the sections are ${CODE_EVIDENCE_SECTIONS.join(", ")}`);
    const defaulted = args.against === undefined ? await defaultAgainst(args) : undefined;
    const { report, model, planned } = await runVerify(defaulted ? { ...args, against: defaulted.against } : args, {
      codeGraph: deps,
      offerCode: true,
      note: true,
    });
    if (defaulted?.note) report.notes.unshift(defaulted.note);
    // Another changeset can be the active one here: the ready calls say they are for the plan (#2249).
    const { elements: e, relationships: r } = report;
    const offered = [...e.matched, ...e.divergent, ...e.unplanned, ...r.divergent, ...r.unplanned].filter((item) => item.takeBuilt?.length);
    for (const item of offered) item.takeBuilt = callsInto(planned, item.takeBuilt!);
    if (offered.length > 0 && planned.status !== "staged") report.notes.push(`takeBuilt: ${closedPlanNote(planned)}`);
    const milestone = await milestoneFilter(model, planned, args.milestone);
    const result = fitVerifyReport(report, {
      detail: args.detail,
      sections,
      layers: args.layers,
      ids: args.ids,
      milestone,
      limit: args.limit,
      offset: args.offset,
      callArgs: callArgsOf(args),
    });
    // The same JSON, short objects kept on one line: the full report is the largest result.
    return jsonResult(result, { compact: true });
  });
}

export const changesetVerifyTool: McpToolDefinition<typeof inputSchema> = {
  name: "changeset_verify",
  description:
    "Every answer carries `interpret`: what each list is, where each pairing or suggestion came from, that the judgement is yours, and how to start. " +
    "Evidence for the agent to judge, with a `confidence` that says how far it goes (there is no one-word verdict: you judge). Compare a planned changeset (changeset) with what was built (against; default the plan's only staged as-built record, said in the notes): the as-built changeset, made from " +
    "codebase_extract's cards (with since, the branch's base) and your own reading of the code, or the base model. Elements match by id, then by layer + type + name " +
    "ignoring case and separators, then by source file (not on the file alone where each names another symbol); relationships match through those element matches. A planned " +
    "depends-on or uses link the built side lacks is matched when the source's code calls the target (TypeScript, JavaScript); a link only your own as-built edit holds, with nothing from extraction or the code behind it, is marked unbacked. " +
    "Suggested links nobody decided on an element the build adds, neither planned nor built, are named in a note. The " +
    "summary counts matched, missing (planned, not built), unverifiable (planned, but extraction can't see it: intent, " +
    "re-exports, source files it makes no cards from, a service or operation the code may register by a name " +
    "string such as an MCP tool (text evidence: a note names it until you confirm " +
    "it), relationships no code edge maps to; counted in no other category, and never missing or drift: they are yours to check in the code; each with its reason), unplanned (built, not planned), divergent (matched but type, name or attributes differ, with both " +
    "values), planned deletions that still exist, and renamed. renames lists each planned rename of an element's id as one change, with the links it moved: its delete is not looked for, and stillInCode names old code that is still there. " +
    "A planned relationship delete the built side still has is a probable match when the range removed the call behind it and no other path of calls is left; any other, and every delete of a tests link, is listed to check (deletionsToCheck, with the files to read), " +
    "not as still existing: extraction stages no relationship deletes. A link counts as missing only on evidence that the code lacks it: an end the build doesn't have, or code that would show the link, read, that doesn't use the other end, with no calls leading there in the code index (the reason names the code). " +
    "Any other planned link the build doesn't show is unverifiable, marked notFoundInBuild and counted under that name in summary.relationships (part of unverifiable): its reason gives the line that uses the other end, or why the code could not settle it (another language, a kind of link no rule covers). " +
    "Any of them may be a gap: read each, first. A link to software the project runs that names no code is unverifiable too, against a built side from extraction. A planned tests " +
    "link the build lacks is listed to check (testsToCheck), with a reading of the test file and the code graph: refers (the case names the target), path (helpers or calls lead there, listed), no-path, or not-followed (such as a test that starts another process), and one " +
    "a sketch rename carried over is a probable match when the built side or the base model holds it under the old id and the renamed test still refers to the target. A planned add whose card a recorded rejection (or a rule that says none) stopped is unverifiable, " +
    "naming it, the changeset that recorded it and the clearRejected call. Description differences are notes on a match, not divergence: " +
    "don't edit the plan to match extracted text. By default the result is compact: the counts and confidence; missing, " +
    "divergent and probable matches one line each (confirm probable ones in the code); links marked notFoundInBuild one line each, other unverifiable items one line " +
    "per reason; unplanned changes counted per type; the warning (set when most of the as-built side was not staged " +
    "by extraction, from its own record; a new module's hand-added component, naming a file and no symbol that the range added with extracted symbols in it, is notCounted and lowers nothing); extraction's as-built share in counts; and sourceReferences. " +
    "sourceReferences.missing lists matched plan elements whose as-built match has a source file and symbol the plan " +
    "lacks (a location the plan's own update removes is not one, so it is never offered back): changeset_adopt_source_references copies them onto the plan before it lands. sourceReferences.unreferenced " +
    "lists planned adds with no source reference and no as-built match, with the build's files that may hold their code " +
    "as candidates: confirm those the build has code for and pass them to changeset_adopt_source_references in " +
    "references. sourceReferences.stale (against the code too) lists each location of the plan's elements the code does not confirm, a second location included, with the model_update call that removes it, for one you read and find dead. For more, pass sections: [...] for only some sections in full (unplanned " +
    "lists the unplanned items; matched every match with its notes), narrowed with layers or ids; detail: \"full\" with sections gives those " +
    "sections whole, unpaged, and detail: \"full\" alone every field, its lists in pages past one tool result (limit takes any size). Every list is a page (limit, offset): page.totals gives every list's " +
    `true length, page.nextOffset the next offset (absent on the last page), and more the call for it; without limit a page is smaller than the default when that keeps the answer near ${Math.round(VERIFY_RESULT_TARGET / 1024)} KB (sized says so), and fixed text gives way before its entries (notesLeftOut and more say what reads it). ` +
    "An as-built record read at another commit, or from another base, than the branch has now (a review fix committed, a rebase over a newer main) is said first in the notes, with both commits: " +
    "its cards and what it staged describe the older build. It is a note, not a refusal: whether to run codebase_extract again is yours. " +
    "A committed plan, and adds or links the base already holds unchanged, are said first in the notes: those " +
    "are not matched with themselves (alreadyInBase); an element is looked for among the as-built changeset's new elements and source " +
    "references, and is unverifiable when none names it. A plan that changes only descriptions is never a clean pass: the notes " +
    "say \"Not checked\" and descriptionOnly lists what could be checked (source files changed in the range, symbols still in their files). " +
    "With ids, layers or milestone (the elements scheduled for it and what the plan has that realizes, serves or composes them), the counts cover that subset, labelled, and wholePlan holds the whole plan's. " +
    "A missing planned element whose source symbol a built element of the same type names in another file carries movedCandidates (same symbol, same type, moved from X to Y): " +
    "evidence the code may have moved, never a match; the element still counts as missing until you read the code and decide. " +
    "The report compares two records; it is not the check. Verify means the as-built accounts for every change in the diff, settled by reading the code: " +
    "say what you checked, added or corrected, and could not settle. " +
    "With against: {code: true} there is nothing to compare with an as-built changeset: the plan is read against the code graph as it is now " +
    "(needs the code indexed; an index stale in some source files still answers: items whose symbols are in those files come back not checked, kind staleIndex, with the exact codebase_index call that refreshes it, and stale files the plan doesn't name are only named in staleIndex; only a missing index, or one stale as a whole, refuses), so a plan that already landed can be checked. The result is evidence, never a ruling: per planned element whether " +
    "its symbol is in the code (in its file, or elsewhere: it may have moved), per link whether the code calls from one end to the other " +
    "(directly, or through other symbols, with the path); you read it and decide. absent means the file was read and does not name the symbol (or is gone): a symbol the index " +
    "does not hold while its file names it (a file-level constant, say) is not checked (notIndexed), and so is a link with such an end, never absent or none. A test sketch is looked up by its test file and title among the test cases read " +
    "from the file (found, or listed as not checked: a title it can't match is for you to check, never absent), and a link with a test sketch at an end is not checked. " +
    "The way to verify a change whose code codebase_extract can't read (Ansible, GitHub workflow files, other configuration): extraction stages no cards, so there is no as-built changeset; " +
    "pass against: {code: true} alone. Every item such a file holds comes back not checked, with toRead (the files to read, each with its elements) and noSourceFile: that is what the graph can't see, never drift or missing, " +
    "and the check is your reading of each file, element by element. Against the code the default answer is compact: the counts, the elements and links the graph looked up as lines, and what it couldn't look up " +
    "counted and grouped by why in notChecked (the files to read once per group, the first ids, never missing), with sections [\"elementsNotChecked\"], [\"relationshipsNotChecked\"] and [\"toRead\"] listing every one " +
    "(sections elements, relationships too; detail: \"full\" with sections whole, alone every field, its lists in pages past one tool result); ids, layers and milestone narrow it as they do an as-built comparison. Then set the source references you confirmed with changeset_adopt_source_references and references, with no against. " +
    "against always names the as-built record and changeset the plan: with no changeset named and the as-built changeset active, the plan is the one that record verifies (a record whose plan can't be found, or one named as its own plan or as the plan, is refused with the call that fixes it). Against the base, a committed plan is compared with itself: low confidence. A small as-built record against a big plan says so and names the ids call that counts only the part built. " +
    "onChangedFiles lists model elements sourced to files the as-built range changed that neither the plan nor the as-built record touches, read against the lines the range changed (needs the code indexed): " +
    "changed (a symbol the element names holds a changed line, or it names the whole file) and unplaced (its symbol can't be placed) first, the header showing the first few, each with its reading, with counts per reading and the call for the rest, " +
    "unchanged (the file changed, the element's symbols didn't) last; sections: [\"onChangedFiles\"] lists them all, a page at a time (layers and ids narrow them). Leads to check in the code, never drift or missing. unreferencedChangedFiles lists files the range changed that no element references: leads too, each read as new (added whole), changed (edited; its changed lines are counted for source files) or unplaced (git could not say which), new first (sections: [\"unreferencedChangedFiles\"] lists them all). " +
    "A sections answer follows the first one: it keeps the counts and the calls, not the leads and the explanation again. A default answer cut under 5 entries a list counts those leads too (more says so). testsWithoutSketch counts, by file, the test cases in changed test files that no test case sketch names, the ones the range added apart from older ones (sections: [\"testsWithoutSketch\"] names each): never missing, and a landing warns of the new ones. " +
    "Sketch the ones that matter, or keep a rule that a file's tests are not modelled (codebase_extract decide, as: none, keep: true, with files and label TestCase). " +
    "Reads the model fresh from disk, so a commit made outside MCP is seen. It changes no element. It notes what a staged plan was compared with and found in the plan's folder (last-verify.yaml, commit it with the plan; written only when the result differs), which its landing reads: a plan with no verify on record lands with a warning (a read-only chat notes nothing). " +
    "An as-built record that names no plan is tied to this one when something of the plan is in it.",
  inputSchema,
  // It notes the verify in the plan's folder (core/verify-note.ts), except against a base with no landed extraction.
  writes: (args) => {
    const against = normalizeAgainst(args.against);
    return against?.code === true || against?.base !== true || against.extracted === true;
  },
  handler: changesetVerifyHandler,
};
