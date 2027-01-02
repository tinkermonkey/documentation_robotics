/**
 * changeset_impact, changeset_brief — pressure-test a planned change against the model.
 * See `cli/src/core/changeset-analysis.ts` and docs/CHANGE_MODELING.md.
 */

import { z } from "zod";
import { getAllLayerIds, isValidLayer } from "../../generated/layer-registry.js";
import { limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AnnotationStore } from "../../core/annotation-store.js";
import {
  buildBrief,
  computeImpact,
  computeUnwired,
  DEFAULT_HUB_THRESHOLD,
  INTENT_TRACE_DEPTH,
  type BriefDrift,
} from "../../core/changeset-analysis.js";
import { briefDelta } from "../../core/changeset-brief-delta.js";
import {
  BRIEF_SECTIONS,
  briefSections,
  compactBrief,
  CONNECTIONS_PER_GROUP,
  LIST_LIMIT,
  SECTIONS_COMPACT_TARGET_BYTES,
  SECTIONS_TARGET_BYTES,
  WHOLE_BRIEF_SECTIONS,
} from "../../core/changeset-brief-compact.js";
import { fitCompactBrief } from "../../core/changeset-brief-budget.js";
import { captureBaseIndex, describeDrift, DRIFT_LIST_LIMIT } from "../../core/changeset-base-index.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { milestoneLabel, milestoneScope, scopeViewOfGraph } from "../../core/milestone-scope.js";
import { baseElements } from "../../core/landing-merge.js";
import { computeChangesetOverlaps, plansInOverlaps, type ChangesetOverlap } from "../../core/changeset-overlaps.js";
import { withDistinctNames } from "../../core/changeset-lookup.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import type { SiblingPlan } from "../../core/checkout-types.js";
import { RECORD_PURPOSES } from "../../core/sibling-plans.js";
import { collectSiblingChangesets, findSiblingPlan, type SiblingChangesets } from "./sibling-plans.js";
import type { Changeset } from "../../core/changeset.js";
import { reviewForAgent } from "../../core/changeset-review.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES, largestFitting, nextPageCall, pageOf, pageWithinBytes } from "../../core/paging.js";
import { emptyPlanFields } from "../../core/empty-plan.js";
import { FILTER_IDS_ECHOED } from "../../core/changeset-brief-cuts.js";
import { detailField, compactJson, jsonResult, loadModel, rootPathSchema, runTool, writeLockRoot, type McpToolContext, type McpToolDefinition } from "./shared.js";
import { elementCard, graphConnections } from "./element-card.js";
import { assertChangesetsExist, changesetArg, changesetArgFields, changesetNotFound, loadChangesetGraph, milestoneArgs, milestoneField, missingChangesets } from "./changeset-shared.js";

const changesetFields = changesetArgFields("Changeset ID or name. Defaults to the active changeset.");

// ---------------------------------------------------------------------------
// changeset_impact
// ---------------------------------------------------------------------------

/** Reached elements listed per page by default: ids alone (compact), or each with how it was reached (full). */
export const IMPACT_LIMITS = { compact: 200, full: 50 } as const;

/** A changeset_impact page sized by bytes holds at least this many reached elements. */
const FEWEST_REACHED = 25;

/** Reached test sketches a compact changeset_impact lists; the rest are counted (#2494). */
export const IMPACT_TEST_SKETCHES = 5;

const impactInputSchema = {
  ...changesetFields,
  depth: z.number().int().min(1).max(6).optional().describe("Hops to walk out from the changed elements (default 2)."),
  detail: detailField()
    .describe(
      `"compact" (default): byLayer lists the reached elements' ids, nearest first, ${IMPACT_LIMITS.compact} a page ` +
        `(an id the changeset itself changes is marked). "full": each with its name, type, hop, the relationship ` +
        `that reached it and its source files, ${IMPACT_LIMITS.full} a page. Fewer where the answer would pass 15 KB compact, 40 KB full.`
    ),
  limit: limitArgument(
      `How many reached elements to list, nearest first (default ${IMPACT_LIMITS.compact} compact, ${IMPACT_LIMITS.full} full). ` +
        "A page size: reached, reachedByLayer and perHop always count everything the walk reaches, and page has " +
        "total, returned, offset and, when more are left, nextOffset. maxElements is the older name."
    ),
  maxElements: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Older name for limit; limit wins when both are given."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Skip this many reached elements: pass a result's page.nextOffset to read the next page."),
  layers: z
    .array(z.string())
    .optional()
    .describe(
      "List only the reached elements in these layers (canonical names): layers: [\"testing\"] lists every reached test " +
        "sketch, which the compact answer otherwise counts and lists " +
        `${IMPACT_TEST_SKETCHES} of. reached, reachedByLayer and perHop still count everything.`
    ),
  from: z
    .array(z.string())
    .optional()
    .describe(
      "Element ids or paths to walk from instead of every changed element. Ids the projected model does not have " +
        "are listed in unknownFrom."
    ),
  hubThreshold: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `An element with more relationships than this is a hub: listed in hubs with its degree and not walked ` +
        `through (default ${DEFAULT_HUB_THRESHOLD}).`
    ),
  expandHubs: z.boolean().optional().describe("Walk through hubs too (default false)."),
  list: z
    .enum(["hubs", "unknownFrom"])
    .optional()
    .describe("Read this list alone, a page at a time (limit, offset): a long one is cut in the answer."),
  rootPath: rootPathSchema,
};

export type ChangesetImpactArgs = z.infer<z.ZodObject<typeof impactInputSchema>>;

export async function changesetImpactHandler(args: ChangesetImpactArgs): Promise<CallToolResult> {
  return runTool(async () => {
    await assertChangesetsExist(args.rootPath, [changesetArg(args)]);
    const model = await loadModel(args.rootPath);
    const { changeset, graph } = await loadChangesetGraph(model, changesetArg(args));
    const detail = args.detail ?? "compact";
    for (const layer of args.layers ?? []) {
      if (!isValidLayer(layer)) {
        throw new CLIError(`Unknown layer "${layer}"`, ErrorCategory.USER, [`Use a valid layer name: ${getAllLayerIds().join(", ")}`]);
      }
    }
    const walk = (maxElements: number, offset = args.offset) => computeImpact(graph, {
      depth: args.depth,
      maxElements,
      offset,
      from: args.from,
      hubThreshold: args.hubThreshold,
      expandHubs: args.expandHubs,
      layers: args.layers,
      ...(detail === "compact" ? { testSketchExamples: IMPACT_TEST_SKETCHES } : {}),
    });
    // A plan that stages nothing has nothing to walk from: say what the check is instead (#2516). A walk from chosen elements is about those.
    const empty = args.from?.length ? {} : await emptyPlanFields(model.rootPath, changeset, { rootPath: args.rootPath });
    const head = { changeset: { id: changeset.id, name: changeset.name }, ...empty };
    const budget = detail === "compact" ? COMPACT_ANSWER_BYTES : DEFAULT_ANSWER_BYTES;
    const size = (result: CallToolResult) => Buffer.byteLength((result.content[0] as { text: string }).text, "utf-8");
    /** A call as the answer names it: a long `from`, which an answer can name three times, is not repeated (#2699). */
    const named = (call: Record<string, unknown>): string => {
      const text = `changeset_impact ${JSON.stringify(call)}`;
      const from = call.from as string[] | undefined;
      if (!from || (from.length <= FILTER_IDS_ECHOED && text.length <= budget / 4)) return text;
      const { from: _from, ...rest } = call;
      return `changeset_impact ${JSON.stringify(rest)} with the same from`;
    };
    // The arguments that shape the walk: what a call for one of its lists repeats.
    const { offset: _offset, limit: _limit, maxElements: _maxElements, list: _list, ...own } = args;
    const explicit = args.limit ?? args.maxElements;
    // One list of the walk, read alone.
    if (args.list) {
      const name = args.list;
      const walked = walk(1, 0);
      const all: unknown[] = walked[name] ?? [];
      const listed = (limit: number): CallToolResult => {
        const { items, page } = pageOf(all, { limit, offset: args.offset }, limit);
        const next = page.nextOffset === undefined ? {} : { more: `Next page: ${named({ ...args, offset: page.nextOffset })}.` };
        return jsonResult(
          { ...head, detail, list: name, hubThreshold: walked.hubThreshold, items, page, ...next },
          { compact: detail === "compact" }
        );
      };
      const left = Math.max(1, all.length - (args.offset ?? 0));
      return listed(explicit ?? largestFitting(1, left, (n) => size(listed(n)) <= budget));
    }
    const hubsThatFit = (all: unknown[]) =>
      largestFitting(0, all.length, (n) => size(jsonResult(all.slice(0, n), { compact: detail === "compact" })) <= budget / 4);
    // The answer with a page of `maxElements`; `sized` says the budget set it, not the caller or the default.
    // With `fewerHubs`, hubs are held to a quarter of the answer, nearest first: on a large walk they outweigh the elements (#2699).
    const answer = (maxElements: number, sized = false, fewerHubs = sized): CallToolResult => {
      const walked = walk(maxElements);
      const hubs = fewerHubs ? walked.hubs.slice(0, hubsThatFit(walked.hubs)) : walked.hubs;
      const hubsCut = hubs.length < walked.hubs.length;
      // The caller's own start ids are not read back whole; the unknown ones are a list to read.
      const { from, unknownFrom } = walked;
      const report = {
        ...walked,
        hubs,
        ...(hubsCut ? { hubTotal: walked.hubs.length } : {}),
        ...(from && from.length > FILTER_IDS_ECHOED
          ? { from: from.slice(0, FILTER_IDS_ECHOED), fromTotal: from.length }
          : {}),
        ...(unknownFrom && unknownFrom.length > FILTER_IDS_ECHOED
          ? { unknownFrom: unknownFrom.slice(0, FILTER_IDS_ECHOED), unknownFromTotal: unknownFrom.length }
          : {}),
      };
      // When the page is not the whole list, say so and name the call that continues it.
      const { page } = report;
      const notes: string[] = [];
      if (page.nextOffset !== undefined) {
        notes.push(
          `byLayer lists ${page.returned} of the ${page.total} elements ${page.total === report.reached ? "reached" : "it can list"}` +
            `${page.offset ? ` (from ${page.offset})` : ""}; reached, reachedByLayer and perHop count them all. ` +
            `Next page: ${named({ ...args, offset: page.nextOffset })}.` +
            (sized ? ` The page is sized to keep the answer near ${Math.round(budget / 1024)} KB: pass limit for more at once.` : "")
        );
      }
      if (hubsCut) {
        notes.push(
          `hubs lists ${hubs.length} of the ${walked.hubs.length} hubs, nearest first` +
            `${args.expandHubs ? ". " : "; the walk did not go through the others either. "}` +
            `The rest: ${named({ ...own, list: "hubs", offset: hubs.length })}.`
        );
      }
      if (report.unknownFromTotal) {
        notes.push(`Every unknown id: ${named({ ...own, list: "unknownFrom" })}.`);
      }
      if (detail === "full") {
        return jsonResult({ ...head, ...report, ...(notes.length > 0 ? { more: notes.join(" ") } : {}) });
      }
      // Compact: the ids alone, an element the changeset itself changes marked (only a walk from chosen elements reaches one).
      const byLayer = Object.fromEntries(
        Object.entries(report.byLayer).map(([layer, list]) => [layer, list.map((e) => (e.status ? `${e.id} (${e.status})` : e.id))])
      );
      if (report.testSketches) {
        notes.push(
          `${report.testSketches.total} test sketches are reached and ${report.testSketches.listed} are listed (reachedByLayer.testing counts them): ` +
            'layers: ["testing"] lists every one.'
        );
      }
      notes.push(
        'byLayer lists ids, nearest first; detail: "full" gives each with its name, the relationship that reached it ' +
          "and its source files. from: [...] walks from chosen elements only."
      );
      return jsonResult({ ...head, detail, ...report, byLayer, more: notes.join(" ") }, { compact: true });
    };
    if (explicit !== undefined) {
      const asked = answer(explicit);
      return size(asked) <= budget ? asked : answer(explicit, false, true);
    }
    const whole = answer(IMPACT_LIMITS[detail]);
    if (size(whole) <= budget) return whole;
    // Fewer elements at once, but never so few that a page is mostly the counts around them.
    const fewest = Math.min(FEWEST_REACHED, IMPACT_LIMITS[detail]);
    return answer(largestFitting(fewest, IMPACT_LIMITS[detail], (n) => size(answer(n, true)) <= budget), true);
  });
}

export const changesetImpactTool: McpToolDefinition<typeof impactInputSchema> = {
  name: "changeset_impact",
  description:
    "Walk the model outward from everything a changeset adds, changes or removes (relationships included), or " +
    "from the elements named in `from`, and list the existing elements it reaches, by layer, plus how many each " +
    "hop reached (perHop). These are what the change can break " +
    "or must update. Compact by default: byLayer lists the reached elements' ids, nearest first; detail: \"full\" " +
    "lists each with how it was reached and its source files. The walk is never cut short: reached, reachedByLayer " +
    "(per layer and type) and perHop count everything, hubs is cut when long (hubTotal; list: \"hubs\"), byLayer lists a page (limit: default " +
    `${IMPACT_LIMITS.compact} ids, ${IMPACT_LIMITS.full} in full), page says where that list sits (total, returned, offset, nextOffset when ` +
    "more are left), and more names the call for the next page. Hubs (elements with more than hubThreshold relationships) are listed with their degree and " +
    "not walked through unless expandHubs is set. A plan that stages no change has nothing to walk: the answer says so " +
    "(emptyPlan) and names the check, codebase_extract with since=<the PR's base>.",
  inputSchema: impactInputSchema,
  writes: () => false,
  handler: changesetImpactHandler,
};

// ---------------------------------------------------------------------------
// changeset_brief
// ---------------------------------------------------------------------------

const briefInputSchema = {
  ...changesetFields,
  unwired: z
    .enum(["summary", "full", "none"])
    .optional()
    .describe(
      "Unwired connections (catalog connections an added or updated element has no relationship for). Only the links an " +
        "element of that type is expected to have count (required, high-strength, or carried by existing elements of the type); other catalog triples " +
        "are an `optional` count, listed only with full, and an updated element whose type and relationships the " +
        "change leaves alone is counted apart as `preexisting`. The compact " +
        "brief counts them per layer unless this is set. summary (the full brief's default) counts them per element " +
        "and layer and lists the ones in layers the change already reaches whose other type the model has (existing " +
        "or added), counting the rest as typesNotInModel; full lists them all; none omits them."
    ),
  unwiredLayers: z
    .array(z.string())
    .optional()
    .describe("Only show unwired connections whose other end is in these layers (and list them)."),
  detail: detailField()
    .describe(
      "compact (default): counts by layer, reach, gaps one line each, intent as counts and the untraced ids, drift, " +
        "unwired counts per layer, and each changed element with its connections as `predicate → id` lines. full: " +
        "the whole brief (attributes, connection names and layers, unwired listing, code per element); with sections, " +
        "only those sections, in full. Past 40 KB (targetBytes) it comes a page at a time."
    ),
  sections: sectionsArgument(BRIEF_SECTIONS, "Return only these sections, with a small header (revision, the changeset's id, name and status, summary " +
        "counts), each in a compact form. Every list in the answer is the same page (limit items from offset): page " +
        "has each list's true total (totals) and how many items the answer holds (returned), and nextOffset while " +
        "any list has more, so the same call with that offset continues them all. Nothing is dropped, and counts " +
        `and summaries are over the whole lists. Without limit, the page is as long as keeps the answer near ${SECTIONS_COMPACT_TARGET_BYTES / 1024} KB, the compact budget ` +
        "(targetBytes changes that), each page naming the exact call for the next; a section returned in part also gets a summary of all of it. " +
        "[\"changes\"] is the build view: each changed element with its name, description, attributes, changed fields " +
        "(before and after), files and connections as `predicate → id` lines; a big plan comes a page at a time (follow the next-page calls), " +
        "or one layer at a time (layers: [\"<layer>\"], the answer names them with their counts). [\"intent\"]: counts, the untraced ids " +
        "(every untraced element counted per type beside a page of them), the unanchored, the noCatalogRoute ids, " +
        "the walk's maxHops and hubThreshold with how many elements the hub rule stopped (notWalked lists them, apart from untraced), and with traced: " +
        "true the traced, each with what it traces to. [\"gaps\"]: one line per gap. [\"summary\"] or [\"byLayer\"]: " +
        "the counts alone. [\"drift\"]: the drift, its base-change lists paged with the answer's other lists (named " +
        "once: the changeset section then leaves it out). " +
        "[\"layers\"]: each changed element with the connections the change adds or deletes as lines " +
        "(maxConnections per predicate and layer) and the rest counted. [\"unwired\"]: per element. " +
        "[\"codeTouched\"]: files with their changed ids. [\"unreferenced\"]: added and updated code elements (outside motivation, business, product, testing) with no source reference, paged with a true total, no as-built changeset needed. Others: reach, changesByType, neighborFiles, alreadyInBase, " +
        "acceptedGaps, relationshipChanges, feedback, changeset. With since, the delta comes too, its lists paged with the others " +
        "when delta is named. detail: \"full\" returns the named sections as the full brief has them, a page at " +
        "a time past 40 KB."),
  layers: z
    .array(z.string())
    .optional()
    .describe(
      "With sections: only the elements in these layers (canonical layer names), in changes, layers, gaps, " +
        "acceptedGaps, unwired, intent, codeTouched, feedback, byLayer and changesByType. With types, both apply; " +
        "ids keep an element by themselves."
    ),
  types: z
    .array(z.string())
    .optional()
    .describe(
      'With sections: only the elements of these types, as "applicationservice" or "application.applicationservice", ' +
        "in the same sections as layers. With layers, both apply (one layer's services); ids keep an element by themselves."
    ),
  otherLayers: z
    .array(z.string())
    .optional()
    .describe(
      "With sections layers: list only the connections whose other end is in these layers and count the rest (e.g. " +
        "leave out testing, so 40 test cases on a service are one count)."
    ),
  ids: z
    .array(z.string())
    .optional()
    .describe(
      "With sections: only these changed elements (ids), in changes, layers, gaps, acceptedGaps, unwired, intent, " +
        "codeTouched and feedback, each with its incoming staged relationships too. Ids the changeset does not " +
        "change come back in unchanged, a card each (name, description, connections as the plan leaves them)."
    ),
  milestone: milestoneField,
  driftLimit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "The most entries of each of the drift's base-change lists (elements added, removed and changed, " +
        "relationships added and removed) in one answer (default 50, fewer in a large detail full answer). baseChanges.counts always has the true totals."
    ),
  driftOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Skip this many entries of each drift base-change list: pass the previous answer's " +
        "drift.baseChanges.page.nextOffset. The overlapping list pages with offset."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "With sections or detail full: skip this many items of every list in the answer (elements, gaps, untraced ids, files). " +
        "Repeat the call with the same arguments and the previous answer's page.nextOffset for the next page."
    ),
  limit: limitArgument(
      "With sections: the most items of each list in one answer (default: as many as keep the answer near " +
        "targetBytes); the page holds fewer when that many would take the answer past targetBytes, and says so. " +
        `Without sections: the entries each id list of the compact brief holds (default ${LIST_LIMIT}: ` +
        "intent, the delta, gaps before they are grouped). A page size, not a cut-off: totals are always given."
    ),
  idsPerType: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Without sections: ids shown per type in the compact brief's summaries (changesByType and grouped gaps; " +
        "default 5). The counts beside them are of every element."
    ),
  traced: z
    .boolean()
    .optional()
    .describe(
      "With sections intent: also list the traced elements, each with the intent element it traces to, paged like " +
        "the other lists. Default: the traced are counted, not listed."
    ),
  hubThreshold: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `The intent trace does not walk through an element with more relationships than this (default ${DEFAULT_HUB_THRESHOLD}). ` +
        "intent.walk names the value used and how many elements it stops that a larger one would trace (listed apart as notWalked, not as untraced)."
    ),
  maxHops: z
    .number()
    .int()
    .min(1)
    .max(8)
    .optional()
    .describe(`How many hops the intent trace walks from a changed element (default ${INTENT_TRACE_DEPTH}).`),
  targetBytes: z
    .number()
    .int()
    .min(2000)
    .optional()
    .describe(
      `The size the answer keeps to (default ${SECTIONS_COMPACT_TARGET_BYTES}, about ${SECTIONS_COMPACT_TARGET_BYTES / 1024} KB; with detail full, ` +
        `${SECTIONS_TARGET_BYTES}, what one tool result holds). Past it, lists come a page at a time, at least one item each. Pass a larger one for more at once.`
    ),
  connectionOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("With sections changes or layers: skip this many connections of each element (connectionPage.nextOffset)."),
  maxConnections: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `With sections layers: connections listed per element for one direction, predicate and other layer (default ${CONNECTIONS_PER_GROUP}); ` +
        "the rest are counted in connectionCounts."
    ),
  since: z
    .union([z.number().int().min(-1), z.string().regex(/^(-1|\d+):[0-9a-f]+$/, "a revisionToken from a brief")])
    .optional()
    .describe(
      "A revision (or, better, the revisionToken) an earlier brief returned. Adds a delta: elements added, removed " +
        "or updated (with the fields), relationships added or removed, changes unstaged, gaps opened and closed, " +
        "unwired connections wired, layers newly reached or no longer reached, intent newly traced since then. " +
        "Unstaging does not invalidate it. With the token, the delta warns when a change up to that revision was " +
        "rewritten in place since."
    ),
  rootPath: rootPathSchema,
};

export type ChangesetBriefArgs = z.infer<z.ZodObject<typeof briefInputSchema>>;

/** What only a caller in this process may ask: `dr changeset brief --detail full`, which has no result limit. */
export interface BriefHandlerOptions {
  /** With detail full: the whole answer, whatever its size. */
  unbounded?: boolean;
}

export async function changesetBriefHandler(
  args: ChangesetBriefArgs,
  _context?: McpToolContext,
  options: BriefHandlerOptions = {}
): Promise<CallToolResult> {
  return runTool(async () => {
    await assertChangesetsExist(args.rootPath, [changesetArg(args)]);
    const model = await loadModel(args.rootPath);
    const { manager, changeset, graph } = await loadChangesetGraph(model, changesetArg(args));
    // A milestone narrows the element sections to the changed elements in its scope (#1389).
    const milestone = milestoneArgs(args.milestone);
    const scope = milestone.length > 0 ? milestoneScope(scopeViewOfGraph(graph), milestone) : undefined;
    const scoped = scope?.elements.filter((id) => (graph.getElement(id)?.status ?? "unchanged") !== "unchanged");
    if (scope && scoped!.length === 0) {
      throw new CLIError(
        `${milestoneLabel(scope)} has ${scope.elements.length} element(s) in its scope and this changeset changes none of them`,
        ErrorCategory.USER,
        [
          scope.elements.length === 0
            ? "Nothing is scheduled-for it (or realizes, serves or composes what is) in the plan as it leaves the model: model_search with milestone lists the set"
            : "They are all in the base unchanged: model_search with milestone lists them",
        ]
      );
    }
    const ids = [...new Set([...(args.ids ?? []), ...(scoped ?? [])])];

    // The base's annotations, and the ones staged in this changeset (they land with it).
    const stagedAnnotations = await AnnotationStore.forChangeset(manager.changesetPath(changeset.id!))
      .list()
      .catch((error) => {
        process.stderr.write(`Warning: the changeset's staged annotations could not be read: ${getErrorMessage(error)}\n`);
        return [];
      });
    const annotations = [
      ...(await new AnnotationStore(model.rootPath).list()),
      ...stagedAnnotations.map((a) => ({ ...a, staged: true })),
    ];
    // The reviewer's verdicts from the viewer (keep / drop / ask, with notes), when there are any.
    const review = reviewForAgent(changeset, changeset.review);
    // A plan that stages nothing says what the check is, whichever form the brief takes (#2516).
    const empty = await emptyPlanFields(model.rootPath, changeset, { rootPath: args.rootPath });
    const measure = (value: unknown) => Buffer.byteLength(compactJson(value), "utf-8");
    // The caller's own arguments, repeated in the calls the answer names.
    const { sections: _sections, offset: _offset, ...own } = args;
    const callArgs: Record<string, unknown> = Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined));

    const sections = args.sections ?? [];
    // With the drift section in the compact form, its base-change lists come whole and page with the
    // answer's other lists, unless the caller pages them apart with driftLimit or driftOffset (#1373).
    const full = args.detail === "full";
    const driftWhole = sections.includes("drift") && !full && args.driftLimit === undefined && args.driftOffset === undefined;
    let drift: BriefDrift | undefined;
    if (changeset.status === "staged") {
      // Each part is reported on failure and the brief goes on: the hash check, then the structured view.
      let hash: { isDrifted: boolean; warnings: string[]; baseSnapshotId?: string; currentSnapshotId?: string };
      try {
        hash = await manager.detectDrift(changeset.id);
      } catch (error) {
        hash = { isDrifted: false, warnings: [`Drift check failed: ${getErrorMessage(error)}`] };
      }
      try {
        // The drift's base-change lists page with driftLimit and driftOffset, which describeDrift takes
        // as limit and offset.
        const driftPage: Parameters<typeof describeDrift>[3] & { limit?: number; offset?: number } = {
          ...(args.driftLimit !== undefined ? { limit: args.driftLimit } : {}),
          ...(args.driftOffset !== undefined ? { offset: args.driftOffset } : {}),
          ...(driftWhole ? { limit: Number.MAX_SAFE_INTEGER } : {}),
        };
        drift = await describeDrift(model, graph, hash, driftPage);
        // A full answer held to its budget lists fewer of each when they would take over an eighth of it (#2699); driftOffset reads on.
        const room = (args.targetBytes ?? DEFAULT_ANSWER_BYTES) / 8;
        const weight = drift.baseChanges ? measure(drift.baseChanges) : 0;
        if (full && !options.unbounded && args.driftLimit === undefined && weight > room) {
          const limit = Math.max(1, Math.floor((DRIFT_LIST_LIMIT * room) / weight));
          drift = await describeDrift(model, graph, hash, { ...driftPage, limit } as typeof driftPage);
        }
      } catch (error) {
        drift = {
          isDrifted: hash.isDrifted,
          warnings: [...hash.warnings, `Could not name what drifted: ${getErrorMessage(error)}`],
        };
      }
    }

    // The two numbers that bound the intent trace: the caller's, or the defaults.
    const walk = {
      ...(args.hubThreshold !== undefined ? { hubThreshold: args.hubThreshold } : {}),
      ...(args.maxHops !== undefined ? { maxHops: args.maxHops } : {}),
    };
    if (full && sections.length === 0) {
      const brief = buildBrief({ graph, annotations, drift, unwired: args.unwired, unwiredLayers: args.unwiredLayers, ...walk });
      const delta = args.since === undefined ? undefined : await briefDelta(model, { graph, brief }, args.since, walk);
      const whole = { ...brief, ...(delta ? { delta } : {}), ...empty, ...(review ? { review } : {}) };
      // The full brief is the largest result: same JSON, short objects kept on one line.
      const paged = args.offset || args.limit !== undefined || args.connectionOffset;
      if (options.unbounded || (!paged && measure(whole) <= (args.targetBytes ?? DEFAULT_ANSWER_BYTES))) {
        return jsonResult(whole, { compact: true });
      }
      const result = briefSections(brief, delta ? [...WHOLE_BRIEF_SECTIONS, "delta"] : WHOLE_BRIEF_SECTIONS, {
        delta,
        full: true,
        wholeBrief: true,
        driftWhole,
        offset: args.offset,
        limit: args.limit,
        targetBytes: args.targetBytes,
        connectionOffset: args.connectionOffset,
        review,
        extra: empty,
        measure,
        callArgs,
      });
      return jsonResult(result, { compact: true });
    }

    // The unwired listing only when asked for; otherwise (compact) counted per layer.
    const listUnwired = args.unwired !== undefined || args.unwiredLayers !== undefined || sections.includes("unwired");
    const brief = buildBrief({
      graph,
      annotations,
      drift,
      unwired: listUnwired ? (args.unwired ?? "summary") : "none",
      unwiredLayers: args.unwiredLayers,
      ...walk,
    });
    const delta = args.since === undefined ? undefined : await briefDelta(model, { graph, brief }, args.since, walk);
    if (sections.length > 0) {
      // Only what was asked for; an unwired listing asked for by its own arguments counts as asked.
      const named = listUnwired && !sections.includes("unwired") && args.unwired !== "none" ? [...sections, "unwired" as const] : sections;
      const result = briefSections(brief, named, {
        delta,
        filter: { layers: args.layers, types: args.types, ids: ids.length > 0 ? ids : args.ids, otherLayers: args.otherLayers },
        full,
        unbounded: options.unbounded,
        offset: args.offset,
        limit: args.limit,
        targetBytes: args.targetBytes,
        connectionOffset: args.connectionOffset,
        review,
        extra: {
          ...empty,
          ...(scope
            ? {
                milestone: {
                  milestones: scope.milestones.map((m) => m.id),
                  inScope: scope.elements.length,
                  changedInScope: scoped!.length,
                  note: "The sections cover the changed elements in the milestone's scope (scheduled-for it, and what the plan has that realizes, serves or composes them); model_search with milestone lists the whole set.",
                },
              }
            : {}),
        },
        maxConnections: args.maxConnections,
        traced: args.traced,
        driftWhole,
        measure,
        callArgs,
        cardsFor: (ids) => {
          const cards: unknown[] = [];
          const missing: string[] = [];
          for (const id of ids) {
            const element = graph.getElement(id);
            if (!element) {
              missing.push(id);
              continue;
            }
            cards.push(elementCard(element, graphConnections(graph, element.id), { status: element.status }));
          }
          return { cards, missing };
        },
      });
      return jsonResult(result, { compact: true });
    }
    const compactOptions = {
      unwired: listUnwired ? undefined : computeUnwired(graph),
      delta,
      limit: args.limit,
      idsPerType: args.idsPerType,
    };
    const compact = compactBrief(brief, compactOptions);
    const sectionOnly = [args.otherLayers?.length, args.offset, args.maxConnections, args.traced, args.connectionOffset];
    const narrows = args.layers?.length || args.types?.length || args.ids?.length || scope;
    const note =
      narrows || sectionOnly.some((value) => value !== undefined && value !== 0 && value !== false)
        ? "layers, types, ids, milestone, otherLayers, offset, maxConnections, traced and connectionOffset shape sections output only, so the whole compact brief is returned. Pass sections too, " +
          'e.g. sections: ["changes"] with them for those elements\' build view.'
        : undefined;
    const fitted = fitCompactBrief(compact, {
      budget: args.targetBytes ?? COMPACT_ANSWER_BYTES,
      measure,
      callArgs: {
        ...(args.changeset !== undefined ? { changeset: args.changeset } : {}),
        ...(args.changesetId !== undefined ? { changesetId: args.changesetId } : {}),
        ...(args.targetBytes !== undefined ? { targetBytes: args.targetBytes } : {}),
        ...(args.since !== undefined ? { since: args.since } : {}),
        ...(args.unwired !== undefined ? { unwired: args.unwired } : {}),
        ...(args.unwiredLayers !== undefined ? { unwiredLayers: args.unwiredLayers } : {}),
        ...walk,
        ...(args.rootPath !== undefined ? { rootPath: args.rootPath } : {}),
      },
      summarised: () => compactBrief(brief, { ...compactOptions, summarise: true }),
      brief,
      delta,
      review,
      extra: { ...empty, ...(note ? { note } : {}) },
    });
    return jsonResult(fitted, { compact: true });
  });
}

export const changesetBriefTool: McpToolDefinition<typeof briefInputSchema> = {
  name: "changeset_brief",
  description:
    "Render a changeset as the spec for its change. By default a compact summary: counts by layer and operation; " +
    "which layers the change reaches and which it does not; gaps, one line each (unconnected additions, except ones whose every expected connection is an accepted gap, " +
    "which say they answer it under acceptedGaps; missing " +
    "required relationships, connections its peers (elements of its type wired like it, or from its source file) have, except " +
    "for external elements and ones the type's own accepted gaps cover, " +
    "and accepted gaps the plan contradicts, each with its gap_reopen call); accepted gaps (connections an element decided against with " +
    "gap_accept, with the reason: not open, and contradicted when the plan wires one anyway); descriptionMentions, the " +
    "element ids the description names that the plan changes nothing for (context is expected there), with notInModel ones " +
    "apart; intent, which covers the " +
    "added and updated elements outside motivation, business and product (those layers are what the others trace to, " +
    "so a plan made only of them has nothing to trace and says so): counts of traced, untraced and unanchored (changes " +
    "that reach no goal, requirement or feature, or only an added one that itself traces to nothing; an added " +
    "requirement, feature or capability that realizes, satisfies or supports a goal or outcome, added or not, is " +
    "anchored there) with the " +
    "untraced ids, where a part traces through the whole that composes it, an element through what it realizes (hubs " +
    "included), and an element whose type the catalog gives " +
    "no relationship to those layers is counted apart (noCatalogRoute), not as untraced. The trace walks maxHops " +
    `hops (default ${INTENT_TRACE_DEPTH}) and not through an element with more than hubThreshold relationships (default ${DEFAULT_HUB_THRESHOLD}): ` +
    "intent.walk names both, and the elements that rule stopped (they would trace if hubs were walked through) are listed apart as notWalked, " +
    "not as untraced, in the compact and sections answers (detail full keeps them in its one untraced list, and walk.blockedByHub says which): they are for you to check, or to trace with a larger hubThreshold; netZero, when the plan stages an add and a delete of one " +
    "element (the two cancel, so it is in no count; changeset_unstage takes the pair out); drift since " +
    "the changeset was created; unwired connections (catalog connections an added or updated element has no " +
    "relationship for) counted per layer, only the links an element of its type is expected to have (required, high-strength, or carried by existing elements of the type), with the optional catalog triples and the pre-existing ones of updated elements counted apart; the files of the changed elements; open review annotations; and each " +
    "changed element with its type, operation and connections as `predicate → id` lines (for a plan of more " +
    "than 60 elements, or one too large to list, counts per type with the first ids of each, and long id lists counted per type). " +
    "The answer keeps to 15 KB (targetBytes changes it): page gives each cut list's true total, and more names the call that reads it. " +
    "sections: [...] returns only the sections named, with a small header, in compact forms. Long lists come a " +
    "page at a time, sized the same way: page gives each list's true total and how many items the " +
    "answer holds, with nextOffset while any has more, and more names the exact next call (offset, limit), so no " +
    "answer reads as complete when it is not. Narrow with layers, types or ids (ids the plan does not change " +
    'come back in unchanged, a card each). detail: "full" returns the whole brief (attributes, connection names, ' +
    "the unwired listing, code per " +
    "element), or with sections those sections in full, a page at a time past 40 KB. It returns a revision and a revisionToken: pass the token back as since on the " +
    "next pass to get what changed. Use it to pressure-test a plan and, at the start of a build, as its spec. When the " +
    "reviewer has given verdicts in the viewer, review lists them (keep / drop / ask per change sequence, with notes; " +
    'cut when long, sections: ["review"] pages them all). ' +
    "A plan that stages no change has nothing to show: the answer says so (emptyPlan) and names the check, codebase_extract with since=<the PR's base>, " +
    "where 0 cards means the change adds nothing to the model that extraction can read (the files scope.notRead names are yours to read in the diff). " +
    "milestone (one or several) narrows the sections to the changed elements scheduled for it and what the plan has that realizes, serves or composes them (not descriptionMentions).",
  inputSchema: briefInputSchema,
  writes: () => false,
  handler: changesetBriefHandler,
};

// ---------------------------------------------------------------------------
// changeset_overlaps
// ---------------------------------------------------------------------------

/**
 * Its own tool, not a `with` on changeset_impact (#1209): impact walks outward from one changeset
 * through the model, while this compares any number of changesets with each other and answers a
 * different question (which changes meet, in what order they can land), and the landing summary of
 * several changesets uses the same comparison.
 */
const overlapsInputSchema = {
  changesets: z
    .array(z.string().min(1))
    .min(2)
    .optional()
    .describe("Staged changesets (IDs or names) to compare with each other, in the order to consider them: this checkout's, or plans staged in the project's other checkouts (worktrees). Default: every staged plan in this checkout and the other checkouts."),
  detail: detailField().describe(
    "compact (default): the overlaps and the plans they involve (those that overlap another or depend on one), a page of at most 15 KB; " +
      "the plans that overlap nothing are counted, with the calls that list them. full: every compared plan listed " +
      "(changesets, suggestedOrder, inOtherCheckouts, leftOut) and every overlap, all on one page unless limit says otherwise (large with many plans)."
  ),
  limit: limitArgument(
    "How many overlaps to list, conflicts first (default: as many as keep a compact answer within 15 KB, all of them with detail full). " +
      "A page size: counts are whole."
  ),
  offset: z.number().int().min(0).optional().describe("Where in the list to start; pass page.nextOffset to go on."),
  rootPath: rootPathSchema,
};

/** What an overlap weighs in the answer as it is written: its lines, indented under `overlaps`, and the comma. */
function listedOverlapBytes(overlap: ChangesetOverlap): number {
  const lines = compactJson(overlap).split("\n");
  return lines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf-8") + 5, 0) + 1;
}

/** Plans already landed in other checkouts that a compact answer names; the rest are counted (detail full lists all). */
const LEFT_OUT_LISTED = 10;
/** The least a page of overlaps is given, however much the plan lists around it take. */
const MIN_OVERLAPS_PAGE_BYTES = 3 * 1024;
/** The most plan pairs the compact answer lists, the ones with most conflicts first; the rest are counted. */
const PAIRS_LISTED = 25;

export type ChangesetOverlapsArgs = z.infer<z.ZodObject<typeof overlapsInputSchema>>;

export async function changesetOverlapsHandler(args: ChangesetOverlapsArgs): Promise<CallToolResult> {
  return runTool(async () => {
    // One plan set with changeset_create's siblingPlans (#2409): this checkout's staged plans and the
    // project's other worktrees', each plan once. A name this checkout lacks is looked for there.
    const named = args.changesets?.length ? [...new Set(args.changesets)] : [];
    const missing = await missingChangesets(args.rootPath, named);
    let siblings: SiblingChangesets | undefined;
    const siblingSet = async () =>
      (siblings ??= await collectSiblingChangesets(
        await writeLockRoot(args.rootPath)
      ));
    const found = new Map<
      string,
      { plan: SiblingPlan; changeset: Changeset }
    >();
    for (const ref of missing) {
      const set = await siblingSet();
      const hit = set.status === "ok" ? findSiblingPlan(set.plans, ref) : null;
      if (hit && "ambiguous" in hit) {
        throw new CLIError(
          `'${ref}' names more than one plan in the other checkouts: ${[...new Map(hit.ambiguous.map((p) => [p.id, p])).values()].map((p) => `${p.id} (checkout ${p.checkout})`).join(", ")}`,
          ErrorCategory.USER,
          ["Name the plan by its id"]
        );
      }
      const changeset =
        hit && set.status === "ok" ? await set.load(hit.plan) : null;
      if (!hit || !changeset) {
        const manager = new StagingAreaManager(
          await writeLockRoot(args.rootPath)
        );
        const error = await changesetNotFound(manager, ref);
        throw new CLIError(
          error.message +
            (set.status === "ok"
              ? ", here or in the project's other checkouts"
              : `. The other checkouts were not searched: ${set.reason}`),
          ErrorCategory.NOT_FOUND,
          error.suggestions
        );
      }
      found.set(ref, { plan: hit.plan, changeset });
    }
    const model = await loadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const loaded: Changeset[] = [];
    const elsewhere: Array<{
      id: string;
      name: string;
      checkout: string;
      branch: string | null;
      path: string;
      landed?: string;
    }> = [];
    const leftOut: Array<{
      id: string;
      name: string;
      checkout: string;
      why: string;
    }> = [];
    const notes: string[] = [];
    const add = (changeset: Changeset, plan?: SiblingPlan) => {
      if (loaded.some((c) => c.id === changeset.id)) return;
      if (plan) {
        // The report names plans by name: a sibling plan sharing a local plan's name is told apart by its checkout.
        if (loaded.some((c) => c.name === changeset.name))
          changeset.name = `${changeset.name} (checkout ${plan.checkout})`;
        elsewhere.push({
          id: changeset.id,
          name: changeset.name,
          checkout: plan.checkout,
          branch: plan.branch,
          path: plan.path,
          ...(plan.landed ? { landed: plan.landed } : {})
        });
      }
      loaded.push(changeset);
    };
    if (named.length > 0) {
      for (const ref of named) {
        const sibling = found.get(ref);
        const changeset = sibling?.changeset ?? (await manager.resolve(ref));
        if (!changeset)
          throw new CLIError(
            `Changeset ${ref} not found`,
            ErrorCategory.NOT_FOUND,
            ['Use "changeset_list" to see the staged changesets']
          );
        if (changeset.status !== "staged")
          throw new CLIError(
            `Changeset '${changeset.name}' is ${changeset.status}: only staged changesets can overlap`,
            ErrorCategory.USER
          );
        add(changeset, sibling?.plan);
      }
    } else {
      for (const cs of await manager.list()) {
        if (cs.status !== "staged") continue;
        // Plans only: a verification record or an upgrade record never lands.
        if ((await manager.landingRefusal(cs)) === null) add(cs);
      }
      const set = await siblingSet();
      if (set.status === "unavailable") {
        notes.push(
          `Plans in the project's other checkouts were not compared: ${set.reason}`
        );
      } else {
        notes.push(...set.notes);
        const seen = new Set(loaded.map((c) => c.id));
        for (const plan of set.plans) {
          if (
            seen.has(plan.id) ||
            (plan.purpose && RECORD_PURPOSES.has(plan.purpose))
          )
            continue;
          if (plan.landed) {
            if (!leftOut.some((l) => l.id === plan.id))
              leftOut.push({
                id: plan.id,
                name: plan.name,
                checkout: plan.checkout,
                why: `already landed: ${plan.landed}`
              });
            continue;
          }
          let changeset: Changeset | null = null;
          try {
            changeset = await set.load(plan);
          } catch (error) {
            notes.push(`Plan ${plan.name} (checkout ${plan.checkout}) could not be read, so it was not compared: ${getErrorMessage(error)}`);
            continue;
          }
          if (!changeset) {
            notes.push(`Plan ${plan.name} (checkout ${plan.checkout}) is no longer there, so it was not compared.`);
            continue;
          }
          seen.add(plan.id);
          add(changeset, plan);
        }
      }
    }
    // The compact answer is about the plans that meet something: the others are counted (#2540). Plans the
    // caller named are all listed (it chose them), and so is everything with detail full.
    const full = args.detail === "full" || named.length > 0;
    // Two plans of this checkout can share a name (#2738): the report tells plans apart by name.
    const compared = withDistinctNames(loaded);
    for (const entry of elsewhere) entry.name = compared.find((c) => c.id === entry.id)?.name ?? entry.name;
    const report = computeChangesetOverlaps(compared, {
      baseHolds: await captureBaseIndex(model),
      baseElement: await baseElements(model, compared.flatMap((c) => c.changes)),
    });
    const involved = full ? undefined : plansInOverlaps(report);
    const listed = (name: string) => !involved || involved.has(name);
    const unlisted = full ? 0 : report.changesets.filter((c) => !listed(c.name)).length;
    const landedNotListed = full ? 0 : Math.max(0, leftOut.length - LEFT_OUT_LISTED);
    const siblingFields = {
      ...(elsewhere.some((p) => listed(p.name)) ? { inOtherCheckouts: elsewhere.filter((p) => listed(p.name)) } : {}),
      ...(leftOut.length > 0 ? { leftOut: full ? leftOut : leftOut.slice(0, LEFT_OUT_LISTED) } : {}),
      ...(notes.length > 0 ? { siblingPlansNotRead: notes } : {})
    };
    const unlistedPlans =
      unlisted > 0 || landedNotListed > 0
        ? {
            plansNotListed: {
              compared: report.changesets.length,
              notListed: unlisted,
              ...(landedNotListed > 0 ? { leftOutNotListed: landedNotListed } : {}),
              more:
                `${unlisted} of the ${report.changesets.length} compared plans overlap nothing and depend on nothing, so they are counted here, not listed` +
                `${landedNotListed > 0 ? `; ${landedNotListed} more already-landed plans in other checkouts were left out (leftOut names ${LEFT_OUT_LISTED})` : ""}. ` +
                `changeset_overlaps ${JSON.stringify({ ...(args.rootPath ? { rootPath: args.rootPath } : {}), detail: "full" })} lists every one of them; ` +
                `project_status ${JSON.stringify({ ...(args.rootPath ? { rootPath: args.rootPath } : {}), list: "siblingPlans" })} pages the plans in the other checkouts and changeset_list the ones here.`
            }
          }
        : {};
    if (loaded.length < 2) {
      return jsonResult({
        changesets: compared.map((c) => ({ id: c.id, name: c.name })),
        message:
          loaded.length === 1
            ? `Only '${compared[0].name}' is staged: nothing to compare it with.`
            : "No changesets are staged.",
        ...siblingFields,
        ...unlistedPlans
      });
    }
    const overlaps = report.overlaps;
    const shown = {
      ...report,
      changesets: report.changesets.filter((c) => listed(c.name)),
      // Plans that all overlap one another are n² pairs: the compact answer lists the ones with most conflicts and counts the rest.
      pairs: full ? report.pairs : [...report.pairs].sort((a, b) => b.conflicts - a.conflicts || b.total - a.total).slice(0, PAIRS_LISTED),
      suggestedOrder: report.suggestedOrder.filter(listed),
      ...(unlisted > 0 && report.suggestedOrder.some(listed) ? { suggestedOrderNote: `suggestedOrder holds the ${report.suggestedOrder.filter(listed).length} plans listed, the ones with an order to keep: the other ${unlisted} land in any order.` } : {})
    };
    const next =
      report.counts.bySeverity.conflict > 0
        ? "Conflicts are changes that cannot both land as they are. Decide each: resolve says how (combined shows what each changed), and nothing is restaged for you. Then land in suggestedOrder."
        : shown.suggestedOrder.length > 0
          ? "Land them with changeset_commit and changesets: [...] in suggestedOrder."
          : "No plan overlaps or depends on another: land them with changeset_commit in any order (changesets: [...] lands several in the order you give).";
    // A label of a shared name is not a name a tool takes: say to pass the id (#2738).
    const sharedName = compared.some((c, i) => c.name !== loaded[i].name);
    const nextStep = sharedName ? `${next} Pass the id, not the label, for a plan listed as "name (id)": its name is shared.` : next;
    // The overlaps on the page: all of them with detail full (or a limit), else as many as keep the answer within the
    // compact budget once what is around them is counted.
    const around = Buffer.byteLength(compactJson({ ...shown, overlaps: [], ...siblingFields, ...unlistedPlans, next: nextStep, page: {}, more: "x".repeat(400) }), "utf-8");
    const { items, page } = full
      ? pageOf(overlaps, { limit: args.limit, offset: args.offset }, Math.max(1, overlaps.length))
      : pageWithinBytes(overlaps, { limit: args.limit, offset: args.offset }, Math.max(COMPACT_ANSWER_BYTES - around, MIN_OVERLAPS_PAGE_BYTES), (o: ChangesetOverlap) => listedOverlapBytes(o));
    // With very many plans involved, the plan lists around the overlaps are themselves most of the budget: say so,
    // and keep a page of overlaps worth reading, rather than a page of one.
    const aroundOverBudget = around > COMPACT_ANSWER_BYTES - MIN_OVERLAPS_PAGE_BYTES;
    const callArgs = { ...(args.changesets ? { changesets: args.changesets } : {}), ...(args.detail ? { detail: args.detail } : {}), ...(args.limit ? { limit: args.limit } : {}), ...(args.rootPath ? { rootPath: args.rootPath } : {}) };
    return jsonResult(
      {
        ...shown,
        overlaps: items,
        ...siblingFields,
        ...unlistedPlans,
        ...(shown.pairs.length < report.pairs.length
          ? {
              pairsNotListed: {
                listed: shown.pairs.length,
                total: report.pairs.length,
                more: `Pairs of plans with overlaps: the ${shown.pairs.length} with most conflicts are listed of ${report.pairs.length}. changeset_overlaps ${JSON.stringify({ ...(args.changesets ? { changesets: args.changesets } : {}), detail: "full", ...(args.rootPath ? { rootPath: args.rootPath } : {}) })} lists them all.`
              }
            }
          : {}),
        page,
        ...(page.nextOffset !== undefined || aroundOverBudget
          ? {
              more:
                (page.nextOffset !== undefined
                  ? `${page.returned} of ${page.total} overlaps listed: ${nextPageCall("changeset_overlaps", callArgs, page.nextOffset)} lists the next page. `
                  : "") +
                (aroundOverBudget
                  ? `The ${shown.changesets.length} plans listed take ${Math.round(around / 1024)} KB of this answer before any overlap: name fewer in changesets to list fewer.`
                  : "")
            }
          : {}),
        next: nextStep,
      },
      { compact: true }
    );
  });
}

export const changesetOverlapsTool: McpToolDefinition<typeof overlapsInputSchema> = {
  name: "changeset_overlaps",
  description:
    "Compare staged changesets with each other before landing any of them. Lists each element or link that two of " +
    "them both change, with the reasons the drift report uses (already-in-base, changed-in-base, removed-in-base, " +
    "linked-in-base, endpoint-removed-in-base ...) read as: the later one landing over the earlier. It includes links " +
    "that end on an element another changeset changes. Two updates of one element merge field by field at landing: a " +
    "conflict only where both change a field to different values (the later landing is refused unless it asks for " +
    "onConflict: \"keep-base\"), with a combined entry saying which fields each changed. Each overlap has a severity " +
    "(conflict: cannot both land as they are; ordered; agrees; info). It suggests a landing order (dependsOn, an element's " +
    "adder before what links to it, a delete last but before a plan that adds that element again; then one that lands an element whole, then the one that alone sets a " +
    "source reference where both add one element or both updates would be refused, then the order two updates merge in); " +
    "an element or link the base already holds is no reason to put its changeset first, since its add is skipped. " +
    "It never merges anything: the agent decides. The counts are whole; limit and offset page the list, conflicts first, " +
    "and by default a page is as many overlaps as keep the answer within 15 KB, each page naming the call for the next. " +
    "The answer lists the plans that overlap another or depend on one; the others are counted (plansNotListed) with the calls that list them, " +
    "and detail: \"full\" lists every compared plan. " +
    "Default: every staged plan here and in the project's other checkouts (the plans changeset_create counts as siblingPlans and project_status lists with list: \"siblingPlans\", landed ones left out and listed); changesets names some, by id or name, from any checkout (inOtherCheckouts says where each lives).",
  inputSchema: overlapsInputSchema,
  writes: () => false,
  handler: changesetOverlapsHandler,
};
