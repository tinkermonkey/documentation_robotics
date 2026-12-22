/**
 * changeset_verify — compare a planned changeset with what was built. Read-only: copying the source
 * references it lists onto the plan is changeset_adopt_source_references. Returns the compact report
 * by default (`compactVerifyReport`); `detail: "full"` returns the whole report.
 * See `cli/src/core/changeset-verify.ts` and docs/CHANGE_MODELING.md.
 */

import { z } from "zod";
import { changesetArgument, limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import { itemOrOther, strictItem } from "../strict-schema.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Changeset } from "../../core/changeset.js";
import {
  type CallPathFinder,
  compactVerifyReport,
  fromGraphElement,
  planFromModel,
  verifyChangesetInModel,
  VERIFY_LIST_LIMIT,
  VERIFY_SECTION_PAGE_SIZE,
  VERIFY_SECTIONS,
} from "../../core/changeset-verify.js";
import type { Model } from "../../core/model.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { canonicalRoots, defaultCodebaseToolDeps, requireFreshIndex, type CodebaseToolDeps } from "./codebase-shared.js";
import { findCallPath, findSymbol } from "../../analyzers/call-path.js";
import { cardId } from "../../analyzers/cards/build.js";
import { collectJsTestCases } from "../../analyzers/cards/test-cases.js";
import { verifyAgainstCode } from "../../core/code-evidence.js";
import { loadExtractionCoverage } from "../../core/extraction-observability.js";
import { routerPrefixReader } from "../../core/code-matcher.js";
import { readFileSync } from "node:fs";
import * as nodePath from "node:path";
import { detailField, compactJson, jsonResult, loadModel, reloadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { assertChangesetsExist, CHANGESET_ALIAS_DESCRIPTION, changesetArg, milestoneArgs, milestoneField, resolveChangeset } from "./changeset-shared.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { milestoneScope, scopeViewOfGraph } from "../../core/milestone-scope.js";

/** The size a compact or sections answer aims at without a limit (#1350): about one tool result. */
export const VERIFY_RESULT_TARGET = 40_000;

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
        "the whole report (every match with its notes and unverifiable fields, every unplanned item)."
    ),
  sections: sectionsArgument(VERIFY_SECTIONS, "Return only these sections, each in full (elements and relationships), under the counts. " +
        '["unplanned"] lists the unplanned items the compact report counts; ["matched"] every match with its notes; ' +
        '["probable"] the probable matches with their reasons; ["sourceReferences"] each gap with the reference to adopt. ' +
        '["divergent"] carries takeBuilt on each item: ready model_update, relationship_delete and relationship_add calls ' +
        'that take the built value; ["unplanned"] carries takeBuilt on each item the build added: a ready model_add (and a ' +
        "relationship_add per link to the plan or the model), a ready relationship_add, or a ready model_delete for an element the build deleted that the plan keeps. They are offered, never applied: " +
        "judge each first, activate the plan, then make the call.", VERIFY_SECTIONS_NOT_TAKEN),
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
        `(default ${VERIFY_SECTION_PAGE_SIZE}), fewer when the default would make the answer larger than about ${VERIFY_RESULT_TARGET / 1000} KB (page.limit says what was used); ` +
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
    callPaths?: CallPathFinder;
    /** The caller is changeset_verify, which can read the plan against the code, so its refusal offers that (#1965). */
    offerCode?: boolean;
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
  await assertChangesetsExist(args.rootPath, [plannedName, asBuiltName]);
  // Always read the model fresh: the build is often committed outside MCP (`dr changeset commit` is
  // not exposed here), and a cached model would compare against the base as it was when the server
  // started. Verify is infrequent, so the reload is cheap insurance.
  const model = await reloadModel(args.rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  let planned = await resolveChangeset(manager, plannedName, "changeset");
  const asBuilt = asBuiltName ? await resolveChangeset(manager, asBuiltName) : undefined;
  // After codebase_extract the as-built changeset is the active one, and no plan named defaults to it: that compares it with itself (#2174).
  // The plan is the one the extraction record says it verifies, else the call is refused.
  let defaultedPlan: string | undefined;
  if (asBuilt && !plannedName && planned.id === asBuilt.id) {
    if (!asBuilt.verifies) {
      throw new CLIError(`"${asBuilt.name}" is the active changeset and the as-built one: with no changeset named it would be compared with itself`, ErrorCategory.USER, [
        'Pass "changeset": "<the plan>" to name the plan, or changeset_activate the plan first',
      ]);
    }
    planned = await resolveChangeset(manager, asBuilt.verifies, "changeset");
    defaultedPlan = `No changeset was named and the active one is the as-built record, so the plan it verifies, '${planned.name}', was used. Pass changeset to name another.`;
  }
  const report = await verifyChangesetInModel(model, {
    planned,
    against: asBuilt ? { changeset: asBuilt } : { base: true, extracted: against!.extracted === true },
    matchBySource: args.matchBySource,
    ...(extra.callPaths ? { callPaths: extra.callPaths } : {}),
  });
  if (defaultedPlan) report.notes.unshift(defaultedPlan);
  return { model, manager, planned, ...(plannedName ? { plannedName } : {}), ...(asBuilt ? { asBuilt } : {}), report };
}

/**
 * changeset_verify's answer: the compact report or the sections asked for, each list a page. Without
 * a limit the page holds the default number of entries per list, or fewer when that would make the
 * answer larger than {@link VERIFY_RESULT_TARGET} bytes: the most that fit (at least one), with
 * `sized` saying so. page.nextOffset follows the size used, so the pages stay contiguous whatever
 * size each call picks. An explicit limit, and detail: "full", are taken as given.
 */
export function fitVerifyReport(
  report: Parameters<typeof compactVerifyReport>[0],
  options: Parameters<typeof compactVerifyReport>[1] & {}
): ReturnType<typeof compactVerifyReport> | (ReturnType<typeof compactVerifyReport> & { sized: string }) {
  const at = (limit?: number) => compactVerifyReport(report, { ...options, ...(limit !== undefined ? { limit } : {}) });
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
      `Lists are pages of ${limit} entries here, not the default ${defaultLimit}, to keep this answer near ${VERIFY_RESULT_TARGET / 1000} KB` +
      (over ? " (even so it is larger: its fixed parts alone are)" : "") +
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

/**
 * Finds call paths in the project's code graph (#1464), when an analyzer is installed and has
 * indexed the code; the finder throws otherwise, and verify says so in its notes, since the paths
 * are evidence and optional.
 */
async function codeGraphCallPaths(rootPath: string | undefined, deps: CodebaseToolDeps = defaultCodebaseToolDeps): Promise<CallPathFinder> {
  return async (pairs) => {
    const model = await loadModel(rootPath);
    const { projectRoot, codebaseRoot } = await canonicalRoots(model);
    const { selected } = await deps.discover();
    const backend = selected ? await deps.getAnalyzer(selected) : undefined;
    if (!backend?.callPaths) throw new Error("no code analyzer that reads call paths is installed");
    return backend.callPaths(projectRoot, pairs, { codebaseRoot });
  };
}

/** changeset_verify against the code graph (#1465): evidence per planned element and link, no verdict. */
export async function verifyAgainstCodeGraph(args: ChangesetVerifyArgs, deps: CodebaseToolDeps = defaultCodebaseToolDeps) {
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
  const plan = await planFromModel(model, planned);
  const { projectRoot, codebaseRoot } = await canonicalRoots(model);
  const { analyzer } = await requireFreshIndex(projectRoot, codebaseRoot, deps, "changeset_verify", { uncommittedEdits: true });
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
  return backend.withCodeGraph(
    projectRoot,
    (graph) =>
      verifyAgainstCode(plan, {
        symbols: async (sites) => Promise.all(sites.map((site) => findSymbol(graph, site, { prefixesOf }))),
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
      }, { lookup, coverage }),
    { codebaseRoot }
  );
}

/**
 * What a call with no `against` compares with (#2297): the plan's only staged as-built record, with a
 * note saying so. With the as-built record active and no plan named, the record itself (runVerify then
 * reads the plan it verifies). Several records are refused, naming them; none leaves `against` unset,
 * and runVerify's refusal says how to make one.
 */
export async function defaultAgainst(args: Pick<ChangesetVerifyArgs, "changeset" | "planned" | "rootPath">): Promise<{ against: string; note: string } | undefined> {
  const named = changesetArg(args, { alias: "planned" });
  await assertChangesetsExist(args.rootPath, [named]);
  const model = await loadModel(args.rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  const plan = await resolveChangeset(manager, named, "changeset");
  if (!named && (await manager.purposeOf(plan)).purpose === "verification") {
    return {
      against: plan.id!,
      note: `No against was given and the active changeset, '${plan.name}', is an as-built record: it was compared with the plan it verifies. Pass against to compare with another.`,
    };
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

export async function changesetVerifyHandler(args: ChangesetVerifyArgs): Promise<CallToolResult> {
  return runTool(async () => {
    if (normalizeAgainst(args.against)?.code) return jsonResult(await verifyAgainstCodeGraph(args), { compact: true });
    const defaulted = args.against === undefined ? await defaultAgainst(args) : undefined;
    const { report, model, planned } = await runVerify(defaulted ? { ...args, against: defaulted.against } : args, {
      callPaths: await codeGraphCallPaths(args.rootPath),
      offerCode: true,
    });
    if (defaulted) report.notes.unshift(defaulted.note);
    const milestone = await milestoneFilter(model, planned, args.milestone);
    const result = fitVerifyReport(report, {
      detail: args.detail,
      sections: args.sections,
      layers: args.layers,
      ids: args.ids,
      milestone,
      limit: args.limit,
      offset: args.offset,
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
    "ignoring case and separators, then by source file; relationships match through those element matches. The " +
    "summary counts matched, missing (planned, not built), unverifiable (planned, but extraction can't see it: intent, " +
    "re-exports, a service or operation the code may register by a name " +
    "string such as an MCP tool (text evidence: a note names it until you confirm " +
    "it), relationships no code edge maps to; counted in no other category, and never missing or drift: they are yours to check in the code; each with its reason), unplanned (built, not planned), divergent (matched but type, name or attributes differ, with both " +
    "values), and planned deletions that still exist. Description differences are notes on a match, not divergence: " +
    "don't edit the plan to match extracted text. By default the result is compact: the counts and confidence; missing, " +
    "divergent and probable matches one line each (confirm probable ones in the code); unverifiable items one line " +
    "per reason; unplanned changes counted per type; the warning (set when most of the as-built side was not staged " +
    "by extraction, from its own record); extraction's as-built share in counts; and sourceReferences. " +
    "sourceReferences.missing lists matched plan elements whose as-built match has a source file and symbol the plan " +
    "lacks: changeset_adopt_source_references copies them onto the plan before it lands. sourceReferences.unreferenced " +
    "lists planned adds with no source reference and no as-built match, with the build's files that may hold their code " +
    "as candidates: confirm those the build has code for and pass them to changeset_adopt_source_references in " +
    "references. For more, pass sections: [...] for only some sections in full (unplanned " +
    "lists the unplanned items; matched every match with its notes), narrowed with layers or ids; or detail: \"full\" " +
    "for the whole report (large for a big build). Every list is a page (limit, offset): page.totals gives every list's " +
    `true length, page.nextOffset the next offset (absent on the last page), and more the call for it; without limit a page is smaller than the default when that keeps the answer near ${VERIFY_RESULT_TARGET / 1000} KB (sized says so). ` +
    "An as-built record read at another commit, or from another base, than the branch has now (a review fix committed, a rebase over a newer main) is said first in the notes, with both commits: " +
    "its cards and what it staged describe the older build. It is a note, not a refusal: whether to run codebase_extract again is yours. " +
    "A plan applied before its build (committed, or its adds already in the base unchanged) is said first in the notes: those " +
    "elements are not matched with themselves (alreadyInBase) but looked for among the as-built changeset's new elements and source " +
    "references, and are unverifiable when none names them. A plan that changes only descriptions is never a clean pass: the notes " +
    "say \"Not checked\" and descriptionOnly lists what could be checked (source files changed in the range, symbols still in their files). " +
    "With ids, layers or milestone (the elements scheduled for it and what the plan has that realizes, serves or composes them), the counts cover that subset, labelled, and wholePlan holds the whole plan's. " +
    "A missing planned element whose source symbol a built element of the same type names in another file carries movedCandidates (same symbol, same type, moved from X to Y): " +
    "evidence the code may have moved, never a match; the element still counts as missing until you read the code and decide. " +
    "The report compares two records; it is not the check. Verify means the as-built accounts for every change in the diff, settled by reading the code: " +
    "say what you checked, added or corrected, and could not settle. " +
    "With against: {code: true} there is nothing to compare with an as-built changeset: the plan is read against the code graph as it is now " +
    "(needs the code indexed), so a plan that already landed can be checked. The result is evidence, never a ruling: per planned element whether " +
    "its symbol is in the code (in its file, or elsewhere: it may have moved), per link whether the code calls from one end to the other " +
    "(directly, or through other symbols, with the path); you read it and decide. A test sketch is looked up by its test file and title among the test cases read " +
    "from the file (found, or listed as not checked: a title it can't match is for you to check, never absent), and a link with a test sketch at an end is not checked. " +
    "The way to verify a change whose code codebase_extract can't read (Ansible, GitHub workflow files, other configuration): extraction stages no cards, so there is no as-built changeset; " +
    "pass against: {code: true} alone. Every item such a file holds comes back not checked, with toRead (the files to read, each with its elements) and noSourceFile: that is what the graph can't see, never drift or missing, " +
    "and the check is your reading of each file, element by element. Then set the source references you confirmed with changeset_adopt_source_references and references, with no against. " +
    "With no changeset named and the as-built changeset active, the plan is the one that record verifies. Against the base, a committed plan is compared with itself: low confidence. A small as-built record against a big plan says so and names the ids call that counts only the part built. " +
    "onChangedFiles lists model elements sourced to files the as-built range changed that neither the plan nor the as-built record touches: leads to check in the code, never drift or missing. unreferencedChangedFiles lists files the range changed that no element references: leads too. " +
    "Reads the model fresh from disk, so a commit made outside MCP is seen. Read-only.",
  inputSchema,
  handler: changesetVerifyHandler,
};
