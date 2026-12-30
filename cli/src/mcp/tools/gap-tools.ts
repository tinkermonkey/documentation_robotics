/**
 * gap_accept, gap_reopen — record that a connection the catalog allows for an element's type is
 * deliberately absent (an accepted gap, the element's `accepted_gaps`), or take that decision back.
 *
 * Any agent may accept a gap, but only as a staged change in the active changeset: the human
 * approves it when the changeset lands, so both tools refuse when no changeset is active (whatever
 * the changeset-only mode). gap_accept refuses a triple the catalog doesn't define, one it marks
 * required, and one the element already has a relationship for. See `cli/src/core/accepted-gaps.ts`
 * and "Accepted gaps" in docs/CHANGE_MODELING.md (#1026).
 *
 * Both also take a list (`gaps`), answered like the other batch writes (#2533): each item is checked on
 * its own, a refused one doesn't hold the rest, and each element's items are one staged update.
 */

import { z } from "zod";
import { elementIdArgument } from "../argument-vocabulary.js";
import { strictItem } from "../strict-schema.js";
import {
  BATCH_RESULT_LINE_WIDTH,
  batchDetailSchema,
  batchReport,
  batchReportOptions,
  limitSchema,
  type BatchItemResult,
} from "./batch-result.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  acceptedGapKey,
  acceptedGapProblem,
  readAcceptedGaps,
  acceptedGapView,
  describeTriple,
  gapCatalogProblem,
  gapTripleKey,
  type AcceptedGap,
  type GapDirection,
} from "../../core/accepted-gaps.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import type { Changeset } from "../../core/changeset.js";
import type { Element } from "../../core/element.js";
import type { Layer } from "../../core/layer.js";
import type { Model } from "../../core/model.js";
import { MutationHandler } from "../../core/mutation-handler.js";
import { resolvedWarning, type RebasedField } from "../../core/landing-merge.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { normalizeNodeType } from "../../generated/node-types.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { findElementLayer } from "../../utils/element-utils.js";
import { loadModelFor, writeChangesetSchema, type WriteTarget } from "./changeset-shared.js";
import { jsonResult, reloadModel, rootPathSchema, runTool, withProjectWriteLock, type McpToolDefinition } from "./shared.js";

/** The single form's triple. All optional in the schema: the list form takes them on its items. */
const tripleSchema = {
  element: elementIdArgument("Element ID or path the gap is on (e.g. 'api.operation.export-layout'). Single form."),
  direction: z
    .enum(["outgoing", "incoming"])
    .optional()
    .describe("'outgoing' when the element would be the relationship's source, 'incoming' when it would be the target."),
  predicate: z.string().optional().describe("The relationship predicate, e.g. 'accesses'."),
  otherType: z
    .string()
    .optional()
    .describe("Spec node type of the other end, 'layer.type' (e.g. 'data-store.collection'), as spec_type and the brief's unwired entries name it."),
};

const tripleItemFields = {
  element: elementIdArgument("Element ID or path the gap is on.", { required: true }),
  direction: z.enum(["outgoing", "incoming"]),
  predicate: z.string(),
  otherType: z.string(),
};

const dispositionSchema = z.enum(["not-applicable", "flagged"]).optional();

const acceptItemSchema = strictItem("A gaps[] item", {
  ...tripleItemFields,
  reason: z.string().min(1),
  disposition: dispositionSchema,
  decidedBy: z.string().optional(),
});

const reopenItemSchema = strictItem("A gaps[] item", tripleItemFields);

const acceptInputSchema = {
  ...tripleSchema,
  reason: z.string().min(1).optional().describe("Why the connection doesn't apply to this element. Shown wherever the gap is reported."),
  disposition: dispositionSchema.describe(
    "'not-applicable' (default): the connection doesn't apply to this element. 'flagged': it applies and is missing, a known open gap shown as a red flag in changeset_brief, model_validate, project_status and the viewer until the link appears."
  ),
  decidedBy: z
    .string()
    .optional()
    .describe("Who decided: the person who asked for it, or the agent (default \"agent\"). The human approves it when the changeset lands."),
  gaps: z
    .array(acceptItemSchema)
    .optional()
    .describe("Batch form, instead of the single fields: {element, direction, predicate, otherType, reason, disposition?, decidedBy?} per gap."),
  detail: batchDetailSchema,
  limit: limitSchema,
  changeset: writeChangesetSchema,
  rootPath: rootPathSchema,
};

const reopenInputSchema = {
  ...tripleSchema,
  gaps: z
    .array(reopenItemSchema)
    .optional()
    .describe("Batch form, instead of the single fields: {element, direction, predicate, otherType} per gap."),
  detail: batchDetailSchema,
  limit: limitSchema,
  changeset: writeChangesetSchema,
  rootPath: rootPathSchema,
};

export type GapAcceptArgs = z.infer<z.ZodObject<typeof acceptInputSchema>>;
export type GapReopenArgs = z.infer<z.ZodObject<typeof reopenInputSchema>>;
type AcceptItem = z.infer<typeof acceptItemSchema>;
type ReopenItem = z.infer<typeof reopenItemSchema>;

interface Target {
  model: Model;
  changeset: Changeset;
  layerName: string;
  layer: Layer;
  element: Element;
  elementId: string;
  /** The element's spec node type, `layer.type`. */
  specNodeId: string;
  /** The element's accepted gaps as stored: a malformed hand-edited entry is kept, never dropped. */
  gaps: AcceptedGap[];
}

/** Index of the well-formed stored gap with this triple key, or -1. */
function indexOfGap(gaps: AcceptedGap[], key: string): number {
  return gaps.findIndex((g) => acceptedGapProblem(g) === null && acceptedGapKey(g) === key);
}

/** The changeset the call names, else the active one; refuses without either. */
async function openPlan(where: WriteTarget, toolName: string): Promise<{ model: Model; changeset: Changeset }> {
  const model = await loadModelFor(where);
  const changeset = await new StagingAreaManager(model.rootPath, model).getWriteTarget();
  if (!changeset) {
    throw new CLIError(
      `${toolName} stages into a changeset: this call names none and none is active. An accepted gap is a decision the human approves when the changeset lands.`,
      ErrorCategory.USER,
      ['Pass "changeset" (changeset_list shows the staged ones), or call "changeset_create", then call it again']
    );
  }
  return { model, changeset };
}

/** The element as the changeset leaves it. */
async function findTarget({ model, changeset }: { model: Model; changeset: Changeset }, elementRef: string): Promise<Target> {
  const layerName = await findElementLayer(model, elementRef);
  const layer = layerName ? await model.getLayer(layerName) : undefined;
  const element = layer?.getElement(elementRef);
  if (!layerName || !layer || !element) {
    throw new CLIError(`Element ${elementRef} not found`, ErrorCategory.NOT_FOUND, ['Use "model_search" to find it']);
  }
  return {
    model,
    changeset,
    layerName,
    layer,
    element,
    elementId: element.path || element.id,
    specNodeId: `${layerName}.${normalizeNodeType(layerName, element.type)}`,
    gaps: element.accepted_gaps ?? [],
  };
}

/** Stages the element's new list of accepted gaps (an empty list clears them). The caller rereads the model. */
async function stageGaps(target: Target, next: AcceptedGap[]): Promise<{ foldedIntoAdd: boolean; resolved: RebasedField[] }> {
  const handler = new MutationHandler(target.model, target.elementId, target.layerName);
  await handler.executeUpdate(target.element, async (elem, after) => {
    elem.accepted_gaps = next.length > 0 ? next : undefined;
    after.accepted_gaps = next;
    target.layer.updateElement(elem);
  });
  return { foldedIntoAdd: handler.wasFoldedIntoAdd(), resolved: handler.getRebasedFields() };
}

/** Refuses what no element could accept: an empty reason, or an otherType that is no node type. */
function checkAcceptText(args: { reason: string; otherType: string }): void {
  if (!args.reason.trim()) throw new CLIError("reason is empty: say why the connection doesn't apply", ErrorCategory.USER);
  if (!/^[a-z-]+\.[a-z][a-z0-9-]*$/.test(args.otherType)) {
    throw new CLIError(`otherType "${args.otherType}" is not a spec node type ('layer.type')`, ErrorCategory.USER, [
      'Use "spec_type" for the types the element may connect to',
    ]);
  }
}

/** The gap to store for one acceptance, once the catalog and the element's connections allow it. */
function gapToAccept(target: Target, args: AcceptItem, graph: ChangesetGraph): { key: string; described: string; gap: AcceptedGap } {
  const triple = { direction: args.direction as GapDirection, predicate: args.predicate, other_spec_node_id: args.otherType };

  const problem = gapCatalogProblem(target.specNodeId, triple);
  if (problem) {
    throw new CLIError(problem.detail, ErrorCategory.USER, [
      problem.kind === "required"
        ? "Wire the relationship instead: a required relationship is expected on every element of the type"
        : `Use "spec_type" with layer "${target.layerName}" and type "${target.element.type}" for the connections the catalog defines`,
    ]);
  }

  // A connection the element has is not a gap.
  const key = gapTripleKey(triple.direction, triple.predicate, triple.other_spec_node_id);
  const wired = graph.neighbors(target.elementId).find((n) => {
    const other = graph.getElement(n.other);
    if (!other || other.status === "deleted") return false;
    const otherType = `${other.layer}.${normalizeNodeType(other.layer, other.type)}`;
    return gapTripleKey(n.direction, n.relationship.predicate, otherType) === key;
  });
  if (wired) {
    const rel = wired.relationship;
    throw new CLIError(
      `${target.elementId} has this connection (${rel.source} --${rel.predicate}--> ${rel.target}), so it is not a gap`,
      ErrorCategory.USER,
      ['Remove the relationship with "relationship_delete" first if the connection really doesn\'t apply']
    );
  }

  return {
    key,
    described: describeTriple(target.specNodeId, triple),
    gap: {
      ...triple,
      reason: args.reason.trim(),
      decided_by: args.decidedBy?.trim() || "agent",
      decided_at: new Date().toISOString(),
      changeset: target.changeset.id!,
      ...(args.disposition === "flagged" ? { disposition: "flagged" as const } : {}),
    },
  };
}

/** Whether two acceptances of a triple say the same. */
const saysTheSame = (a: AcceptedGap, b: AcceptedGap) =>
  a.reason === b.reason && a.decided_by === b.decided_by && a.disposition === b.disposition;

/** The refusal for a gap to reopen that the element doesn't have. */
function noSuchGap(target: Target, gaps: AcceptedGap[], args: ReopenItem): CLIError {
  const have = readAcceptedGaps(gaps).map((g) => describeTriple(target.specNodeId, g));
  return new CLIError(
    `${target.elementId} has no accepted gap ${describeTriple(target.specNodeId, {
      direction: args.direction as GapDirection,
      predicate: args.predicate,
      other_spec_node_id: args.otherType,
    })}`,
    ErrorCategory.NOT_FOUND,
    [have.length > 0 ? `Its accepted gaps: ${have.join("; ")}` : "It has no accepted gaps (model_show lists them)"]
  );
}

/** One item of a gaps list. */
type GapBatchResult = BatchItemResult & {
  id: string;
  triple?: string;
  /** staged; unchanged: already as sent; duplicate: an earlier item of the list; invalid: refused. */
  status: "staged" | "unchanged" | "duplicate" | "invalid";
  foldedIntoAdd?: true;
  resolvedConflicts?: RebasedField[];
};

/** One element's items in a list: the gaps it ends with, and the results that stage them. */
interface ElementGaps {
  target: Target;
  next: AcceptedGap[];
  staged: GapBatchResult[];
  /** Duplicates of a staged item: they are refused with it if its write fails. */
  repeats: GapBatchResult[];
}

function refusedItem(index: number, id: string, error: unknown): GapBatchResult {
  return {
    index,
    id,
    status: "invalid",
    reason: getErrorMessage(error),
    ...(error instanceof CLIError && error.suggestions?.length ? { suggestions: error.suggestions } : {}),
  };
}

/** Stages each element's items as one update, rereads the model once, and reports the list. */
async function stageBatch(
  changeset: Changeset,
  results: GapBatchResult[],
  elements: Iterable<ElementGaps>,
  args: { rootPath?: string; detail?: string; limit?: number }
): Promise<CallToolResult> {
  let wrote = false;
  for (const { target, next, staged, repeats } of elements) {
    if (staged.length === 0) continue;
    // Reread also after a failed write: it may have changed the cached element before it failed.
    wrote = true;
    try {
      const { foldedIntoAdd, resolved } = await stageGaps(target, next);
      if (foldedIntoAdd) for (const result of staged) result.foldedIntoAdd = true;
      if (resolved.length > 0) {
        staged[0].resolvedConflicts = resolved;
        staged[0].warnings = [resolvedWarning(resolved)];
      }
    } catch (error) {
      // The write failed, so none of this element's items is staged; the other elements' go on.
      for (const result of [...staged, ...repeats]) {
        delete result.notes;
        Object.assign(result, refusedItem(result.index, result.id, error));
      }
    }
  }
  if (wrote) await reloadModel(args.rootPath);
  return jsonResult(
    {
      changeset: changeset.name,
      ...batchReport(results, {
        ...batchReportOptions(args),
        written: ["staged"],
        settled: ["unchanged"],
        byCause: true,
        readBase: changeset.dependsOn?.length ? undefined : { rootPath: args.rootPath },
      }),
    },
    { compact: true, lineWidth: BATCH_RESULT_LINE_WIDTH }
  );
}

async function acceptBatch(items: AcceptItem[], args: GapAcceptArgs): Promise<CallToolResult> {
  const plan = await openPlan(args, "gap_accept");
  const graph = await ChangesetGraph.build(plan.model, plan.changeset);
  const results: GapBatchResult[] = [];
  const elements = new Map<string, ElementGaps>();
  const listed = new Map<string, { gap: AcceptedGap; staged?: true }>();
  for (const [index, item] of items.entries()) {
    try {
      checkAcceptText(item);
      const target = await findTarget(plan, item.element);
      const { key, described, gap } = gapToAccept(target, item, graph);
      const result = { index, id: target.elementId, triple: described };

      const earlier = listed.get(`${target.elementId} ${key}`);
      if (earlier) {
        if (!saysTheSame(earlier.gap, gap)) {
          throw new CLIError(`An earlier item of this list accepts ${described} on ${target.elementId} and says otherwise`, ErrorCategory.USER, [
            "Send one item for each gap",
          ]);
        }
        const repeat: GapBatchResult = { ...result, status: "duplicate", reason: "Accepted by an earlier item of this list" };
        if (earlier.staged) elements.get(target.elementId)!.repeats.push(repeat);
        results.push(repeat);
        continue;
      }
      const first: { gap: AcceptedGap; staged?: true } = { gap };
      listed.set(`${target.elementId} ${key}`, first);

      const group = elements.get(target.elementId) ?? { target, next: target.gaps, staged: [], repeats: [] };
      elements.set(target.elementId, group);
      const existing = group.next[indexOfGap(group.next, key)] as AcceptedGap | undefined;
      if (existing && saysTheSame(existing, gap)) {
        results.push({ ...result, status: "unchanged", reason: "Already accepted" });
        continue;
      }
      group.next = existing ? group.next.map((g) => (g === existing ? gap : g)) : [...group.next, gap];
      const staged: GapBatchResult = {
        ...result,
        status: "staged",
        ...(existing ? { notes: [`Replaced the acceptance it had: "${existing.reason}"`] } : {}),
      };
      first.staged = true;
      group.staged.push(staged);
      results.push(staged);
    } catch (error) {
      results.push(refusedItem(index, item.element, error));
    }
  }
  return stageBatch(plan.changeset, results, elements.values(), args);
}

async function reopenBatch(items: ReopenItem[], args: GapReopenArgs): Promise<CallToolResult> {
  const plan = await openPlan(args, "gap_reopen");
  const results: GapBatchResult[] = [];
  const elements = new Map<string, ElementGaps>();
  const listed = new Set<string>();
  for (const [index, item] of items.entries()) {
    try {
      const target = await findTarget(plan, item.element);
      const key = gapTripleKey(item.direction as GapDirection, item.predicate, item.otherType);
      const result = { index, id: target.elementId };
      if (listed.has(`${target.elementId} ${key}`)) {
        const repeat: GapBatchResult = { ...result, status: "duplicate", reason: "Reopened by an earlier item of this list" };
        elements.get(target.elementId)!.repeats.push(repeat);
        results.push(repeat);
        continue;
      }
      const group = elements.get(target.elementId) ?? { target, next: target.gaps, staged: [], repeats: [] };
      elements.set(target.elementId, group);
      const existing = group.next[indexOfGap(group.next, key)] as AcceptedGap | undefined;
      if (!existing) {
        // Sent again after this changeset already took it back: nothing to do (#1296).
        // The change must hold the gap before and not after: another field's change holds it in both.
        // A change carried in by changeset_merge leaves an emptied list off `after`.
        const holds = (side: Record<string, unknown>) =>
          indexOfGap((side.accepted_gaps as AcceptedGap[] | undefined) ?? [], key) !== -1;
        const reopened = plan.changeset.changes?.some(
          (change) =>
            change.elementId === target.elementId && !!change.before && holds(change.before) && !!change.after && !holds(change.after)
        );
        if (!reopened) throw noSuchGap(target, group.next, item);
        results.push({ ...result, status: "unchanged", reason: "This changeset already reopens it" });
        continue;
      }
      listed.add(`${target.elementId} ${key}`);
      group.next = group.next.filter((g) => g !== existing);
      const staged: GapBatchResult = { ...result, triple: describeTriple(target.specNodeId, existing), status: "staged" };
      group.staged.push(staged);
      results.push(staged);
    } catch (error) {
      results.push(refusedItem(index, item.element, error));
    }
  }
  return stageBatch(plan.changeset, results, elements.values(), args);
}

/**
 * The single form's fields, all of them there: the schema can't require them, since the list form
 * takes them on its items. Given a list, refuses any of them beside it.
 */
function singleForm<T extends object>(
  toolName: string,
  args: { gaps?: unknown[] } & Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): T | undefined {
  if (args.gaps !== undefined) {
    const beside = [...required, ...optional].filter((field) => args[field] !== undefined);
    if (beside.length > 0) {
      throw new CLIError(`Send either a single gap or gaps, not both (got ${beside.join(", ")} beside gaps)`, ErrorCategory.USER, [
        "Put those fields on the items of the gaps list",
      ]);
    }
    return undefined;
  }
  const missing = required.filter((field) => args[field] === undefined);
  if (missing.length > 0) {
    throw new CLIError(`${toolName} needs ${required.join(", ")} (missing: ${missing.join(", ")}), or a gaps list`, ErrorCategory.USER, [
      `Single: {${required.join(", ")}}`,
      `Batch: {gaps: [{${required.join(", ")}}, ...]}`,
    ]);
  }
  return args as unknown as T;
}

export async function gapAcceptHandler(args: GapAcceptArgs): Promise<CallToolResult> {
  return runTool(() => withProjectWriteLock(args.rootPath, async () => {
    const single = singleForm<AcceptItem>(
      "gap_accept",
      args,
      ["element", "direction", "predicate", "otherType", "reason"],
      ["disposition", "decidedBy"]
    );
    if (!single) return acceptBatch(args.gaps!, args);
    checkAcceptText(single);
    const target = await findTarget(await openPlan(args, "gap_accept"), single.element);
    const { key, described, gap } = gapToAccept(target, single, await ChangesetGraph.build(target.model, target.changeset));
    const existing = target.gaps[indexOfGap(target.gaps, key)] as AcceptedGap | undefined;
    if (existing && saysTheSame(existing, gap)) {
      return jsonResult({
        status: "already-accepted",
        changeset: { id: target.changeset.id, name: target.changeset.name },
        element: target.elementId,
        triple: described,
        gap: acceptedGapView(existing),
      });
    }
    const next = existing ? target.gaps.map((g) => (g === existing ? gap : g)) : [...target.gaps, gap];
    const { foldedIntoAdd, resolved } = await stageGaps(target, next);
    await reloadModel(args.rootPath);
    return jsonResult({
      status: "staged",
      changeset: { id: target.changeset.id, name: target.changeset.name },
      element: target.elementId,
      triple: described,
      gap: acceptedGapView(gap),
      ...(existing ? { replaced: acceptedGapView(existing) } : {}),
      ...(foldedIntoAdd ? { foldedIntoAdd: true } : {}),
      ...(resolved.length > 0 ? { resolvedConflicts: resolved } : {}),
      note:
        "Staged in the changeset: the human approves it when the changeset lands. changeset_brief now lists this " +
        "connection as accepted, not unwired; gap_reopen takes it back.",
    });
  }));
}

export async function gapReopenHandler(args: GapReopenArgs): Promise<CallToolResult> {
  return runTool(() => withProjectWriteLock(args.rootPath, async () => {
    const single = singleForm<ReopenItem>("gap_reopen", args, ["element", "direction", "predicate", "otherType"]);
    if (!single) return reopenBatch(args.gaps!, args);
    const plan = await openPlan(args, "gap_reopen");
    const target = await findTarget(plan, single.element);
    const wanted = gapTripleKey(single.direction as GapDirection, single.predicate, single.otherType);
    const existing = target.gaps[indexOfGap(target.gaps, wanted)] as AcceptedGap | undefined;
    if (!existing) throw noSuchGap(target, target.gaps, single);
    const next = target.gaps.filter((g) => g !== existing);
    const { foldedIntoAdd, resolved } = await stageGaps(target, next);
    await reloadModel(args.rootPath);
    return jsonResult({
      status: "staged",
      changeset: { id: target.changeset.id, name: target.changeset.name },
      element: target.elementId,
      reopened: acceptedGapView(existing),
      // Read after the write: other gaps the base accepted show once the plan's own is gone.
      remaining: (await findTarget(await openPlan(args, "gap_reopen"), single.element)).gaps.length,
      ...(foldedIntoAdd ? { foldedIntoAdd: true } : {}),
      ...(resolved.length > 0 ? { resolvedConflicts: resolved } : {}),
      note: "Staged in the changeset: the connection counts as unwired again once it lands (in this changeset's brief now).",
    });
  }));
}

export const gapAcceptTool: McpToolDefinition<typeof acceptInputSchema> = {
  name: "gap_accept",
  description:
    "Accept a gap: record on an element that a connection the catalog allows for its type is deliberately absent, " +
    "with the reason (one triple: direction, predicate, other type). Staged in the active changeset, or the one changeset names (refused without " +
    "either); the human approves it when the changeset lands. changeset_brief then lists the connection as accepted, " +
    "not unwired, and extraction and verification report it as contradicted if the code shows it. Refused for a " +
    "triple the catalog doesn't define, one it marks required, or one the element already has. Several gaps go in " +
    "one call as gaps: [...]; each is checked on its own, so a refused one doesn't hold the rest.",
  inputSchema: acceptInputSchema,
  writes: () => true,
  handler: gapAcceptHandler,
};

export const gapReopenTool: McpToolDefinition<typeof reopenInputSchema> = {
  name: "gap_reopen",
  description:
    "Reopen an accepted gap: remove the decision that a connection doesn't apply to an element, so it counts as " +
    "unwired again. Staged in the active changeset, or the one changeset names (refused without either). Several go " +
    "in one call as gaps: [...]; a refused one doesn't hold the rest.",
  inputSchema: reopenInputSchema,
  writes: () => true,
  handler: gapReopenHandler,
};
