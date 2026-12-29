/**
 * changeset_adopt_unplanned — take what the build added and changed (and, if you say so, deleted) from
 * the as-built changeset into the plan, in one call (#2064, #2304, #2704). changeset_verify lists each
 * unplanned item with a ready `takeBuilt` call; taking dozens of them meant replaying each by hand or
 * scripting a batch file. This tool reads the same report, applies the same calls as one model_add,
 * model_update, relationship_add, relationship_delete and model_delete batch each, and leaves the
 * judgement with the agent: without `confirm: true` it only previews what it would take (the founding
 * rule: nothing is staged until the agent decides). `files`, `types`, `layers` and `ids` choose the
 * subset. What it won't take on its own (a delete without `deletes`, an update over the plan's own
 * value, a field no call sets) is named in `notTaken`, with the call that does.
 *
 * It is the path from extraction's cards to a landable plan for a change with no prior plan or a review
 * fix after a landing: changeset_create a plan, then this with `against` naming the as-built changeset.
 */

import { z } from "zod";
import { limitArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  planFromModel,
  type Plan,
  type TakeBuiltCall,
  type UnplannedElement,
  type UnplannedRelationship
} from "../../core/changeset-verify.js";
import { namesDifferentSymbols } from "../../core/changeset-matching.js";
import { cleanFile, elementLocations } from "../../core/code-matcher.js";
import { isSketch } from "../../core/tests-without-sketch.js";
import { COMPACT_ANSWER_BYTES, nextPageCall, pageWithinBytes } from "../../core/paging.js";
import {
  compactJson,
  jsonResult,
  reloadModel,
  runTool,
  type McpToolDefinition
} from "./shared.js";
import { defaultAgainst, runVerify, verifyComparisonInputs } from "./changeset-verify.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { deriveElementId } from "../../utils/id-generator.js";
import { modelAddHandler, type ModelAddArgs } from "./model-add.js";
import { modelUpdateHandler, type ModelUpdateArgs } from "./model-update.js";
import { modelDeleteHandler, type ModelDeleteArgs } from "./model-delete.js";
import {
  relationshipAddHandler,
  relationshipDeleteHandler,
  type RelationshipAddArgs,
  type RelationshipDeleteArgs
} from "./relationship-tools.js";
import { recordUpdates, type NotTaken } from "../../core/record-updates.js";
import { callsInto, closedPlanNote } from "./changeset-shared.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { withSequenceNumbers } from "../../core/changeset.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";

const inputSchema = {
  ...verifyComparisonInputs,
  files: z
    .array(z.string())
    .optional()
    .describe(
      "Only elements whose source file is one of these paths or under one (a folder). Relationships follow the elements taken. An element the build deleted has no file to match and is kept."
    ),
  types: z
    .array(z.string())
    .optional()
    .describe(
      "Only elements of these types (the type segment of the id, e.g. testcase, function)."
    ),
  layers: z
    .array(z.string())
    .optional()
    .describe("Only elements in these layers (canonical layer names)."),
  ids: z
    .array(z.string())
    .optional()
    .describe(
      "Only these built element ids (as changeset_verify lists them under unplanned, or as this preview lists updates)."
    ),
  deletes: z
    .boolean()
    .optional()
    .describe(
      "Also take the elements and links the build deleted that the plan keeps (staged as deletes in the plan). Default false, and notTaken names each: read the code to confirm they are gone, then pass true (with ids to pick)."
    ),
  confirm: z
    .boolean()
    .optional()
    .describe(
      "false (default): preview what would be taken, stage nothing. true: stage it into the plan, which becomes the active changeset."
    ),
  limit: limitArgument(
      "How many entries the preview lists (default: as many as keep the answer within 15 KB); counts cover all of them, and more names the call for the next page."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Skip this many entries in the preview's lists: the previous answer's more names the call with the next offset. Paging only: confirm: true stages everything the filters pick, whatever page was read."
    )
};

export type ChangesetAdoptUnplannedArgs = z.infer<
  z.ZodObject<typeof inputSchema>
>;

/** Room the preview keeps for its counts and next line around the page of entries, within the compact budget. */
const PREVIEW_ENVELOPE_BYTES = 2 * 1024;

function sourceFileOf(calls: TakeBuiltCall[] | undefined): string | undefined {
  const add = calls?.find((c) => c.tool === "model_add");
  const file = add?.arguments.sourceFile;
  return typeof file === "string" ? file : undefined;
}

function underAny(file: string | undefined, paths: string[]): boolean {
  if (!file) return false;
  return paths.some((p) => {
    const bare = p.replace(/^\.\//, "").replace(/\/+$/, "");
    return file === bare || file.startsWith(`${bare}/`);
  });
}

/** Whether a description reads as cut off ("..." at the end): the agent writes its own before taking it (#2330). */
function looksCut(description: unknown): boolean {
  return typeof description === "string" && /(\.\.\.|…)\s*$/.test(description);
}

function parsedText(result: CallToolResult): string {
  return result.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n");
}

function parsed(result: CallToolResult): unknown {
  const text = result.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The positions a batch write refused, from its causes. */
function invalidIndexes(answer: unknown): number[] {
  const causes =
    (answer as { causes?: Array<{ status?: string; items?: Array<{ index: number }> }> } | undefined)?.causes ?? [];
  return causes.filter((c) => c.status === "invalid").flatMap((c) => (c.items ?? []).map((i) => i.index));
}

interface Link {
  source: string;
  predicate: string;
  target: string;
}

export interface UnplannedSelection {
  elements: Array<{
    item: UnplannedElement;
    add: TakeBuiltCall;
    more: TakeBuiltCall[];
    file?: string;
  }>;
  relationships: Link[];
  /** Elements and links the build deleted, to delete in the plan: only with `deletes`. */
  deletes: string[];
  relationshipDeletes: Link[];
  /** The same without `deletes`: named in the answer. A deleted element's links go with it and aren't listed. */
  keptDeletes: string[];
  keptRelationshipDeletes: Link[];
  /** Built elements whose names derive the id of one already taken: model_add would refuse them. */
  collisions: Array<{ item: UnplannedElement; add: TakeBuiltCall }>;
  /** Built elements that may be a planned one under another name: taken only when `ids` names them. */
  held: Array<{ item: UnplannedElement; planned: string[] }>;
  /** What the filters leave out. */
  leftOut: {
    elements: number;
    relationships: number;
    deletes: number;
  };
}

type Filters = Pick<ChangesetAdoptUnplannedArgs, "files" | "types" | "layers" | "ids" | "deletes">;

const hasElementFilters = (filters: Filters) =>
  !!(filters.files?.length || filters.types?.length || filters.layers?.length || filters.ids?.length);

/** Whether the filters pick an element. A deleted element has no file to match, so `files` leaves it to the others. */
function picks(filters: Filters, element: { id: string; type: string; layer: string }, file: string | undefined, deleted = false): boolean {
  return (
    (!filters.ids?.length || filters.ids.includes(element.id)) &&
    (!filters.types?.length || filters.types.includes(element.type)) &&
    (!filters.layers?.length || filters.layers.includes(element.layer)) &&
    (!filters.files?.length || deleted || underAny(file, filters.files))
  );
}

/**
 * Choose what to take from verify's unplanned items; pure, so the preview and the write agree.
 * `updated` are the elements whose updates are being taken: a link deletion that touches one goes
 * with it when an element filter narrows the call.
 */
export function selectUnplanned(
  unplannedElements: UnplannedElement[],
  unplannedRelationships: UnplannedRelationship[],
  filters: Filters,
  updated: ReadonlySet<string> = new Set(),
  mayBe: ReadonlyMap<string, string[]> = new Map()
): UnplannedSelection {
  const elements: UnplannedSelection["elements"] = [];
  const deletes: string[] = [];
  const keptDeletes: string[] = [];
  const collisions: UnplannedSelection["collisions"] = [];
  const held: UnplannedSelection["held"] = [];
  const left = { elements: 0, relationships: 0, deletes: 0 };
  const takenIds = new Map<string, string>(); // built id -> the id model_add derives
  // An element the build only updated is in the base already: a link to it needs no staging beside it.
  const unplannedIds = new Set(
    unplannedElements
      .filter((e) => e.change === "added" || e.change === "deleted")
      .map((e) => e.id)
  );
  for (const item of unplannedElements) {
    if (item.change === "deleted") {
      if (!picks(filters, item, undefined, true)) left.deletes++;
      else if (filters.deletes) deletes.push(item.id);
      else keptDeletes.push(item.id);
      continue;
    }
    const [add, ...more] =
      item.takeBuilt?.filter(
        (c) => c.tool === "model_add" || c.tool === "model_update"
      ) ?? [];
    // An update is read from the record itself (recordUpdates).
    if (item.change !== "added" || !add || add.tool !== "model_add") continue;
    const file = sourceFileOf(item.takeBuilt);
    if (!picks(filters, item, file)) {
      left.elements++;
      continue;
    }
    const planned = mayBe.get(item.id);
    if (planned && !filters.ids?.includes(item.id)) {
      held.push({ item, planned });
      continue;
    }
    const derived = deriveElementId(item.layer, item.type, item.name).id;
    // Two built elements that give one id: model_add would refuse the second, so its links must not land on the first.
    if ([...takenIds.values()].includes(derived)) {
      collisions.push({ item, add });
      continue;
    }
    elements.push({ item, add, more, ...(file ? { file } : {}) });
    takenIds.set(item.id, derived);
  }

  // A link goes with the elements taken: its ends are taken ones, or already known to the plan or base.
  const known = (id: string) => takenIds.has(id) || !unplannedIds.has(id);
  const rename = (id: string) => takenIds.get(id) ?? id;
  const seen = new Set<string>();
  const relationships: Link[] = [];
  const consider = (source: string, predicate: string, target: string) => {
    if (!known(source) || !known(target)) {
      left.relationships++;
      return;
    }
    const link = { source: rename(source), predicate, target: rename(target) };
    const key = `${link.source}|${link.predicate}|${link.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    relationships.push(link);
  };
  for (const e of elements) {
    for (const call of e.item.takeBuilt ?? []) {
      if (call.tool !== "relationship_add") continue;
      const a = call.arguments as unknown as Link;
      consider(a.source, a.predicate, a.target);
    }
  }
  const relationshipDeletes: Link[] = [];
  const keptRelationshipDeletes: Link[] = [];
  for (const rel of unplannedRelationships) {
    // A link an unplanned element's takeBuilt carries is taken with that element (#2370); left when the element is.
    if (rel.takeBuiltWith !== undefined && !rel.takeBuilt?.length) {
      if (!takenIds.has(rel.takeBuiltWith)) left.relationships++;
      continue;
    }
    if (rel.change === "deleted") {
      const ends = [rel.source, rel.target];
      // A deleted element's links are deleted with it (model_delete stages them), or kept with it.
      if (ends.some((id) => deletes.includes(id) || keptDeletes.includes(id))) continue;
      const touches = ends.some((id) => takenIds.has(id) || updated.has(id) || filters.ids?.includes(id));
      const link = { source: rename(rel.source), predicate: rel.predicate, target: rename(rel.target) };
      if (!touches && hasElementFilters(filters)) left.relationships++;
      else if (filters.deletes) relationshipDeletes.push(link);
      else keptRelationshipDeletes.push(link);
      continue;
    }
    if (!rel.takeBuilt?.length) continue;
    const a = rel.takeBuilt[0].arguments as unknown as Link;
    // Links between elements the plan or base already has are taken only when no element filter narrows the call.
    const touchesTaken = takenIds.has(a.source) || takenIds.has(a.target);
    if (!touchesTaken && hasElementFilters(filters)) {
      left.relationships++;
      continue;
    }
    consider(a.source, a.predicate, a.target);
  }
  return { elements, relationships, deletes, relationshipDeletes, keptDeletes, keptRelationshipDeletes, collisions, held, leftOut: left };
}

/**
 * The built elements each of which may be a planned add under another name: verify left the planned
 * one unverifiable with it as a candidate, and it names, in a file the two share, a symbol the plan
 * doesn't (#2693). Staging it beside the planned one would land both, so the agent says which it is.
 */
export function renameCandidates(
  plan: Plan,
  unverifiable: ReadonlyArray<{ planned: string; candidates?: string[]; declaredSymbol?: { file: string; symbol: string } }>,
  unplanned: readonly UnplannedElement[]
): Map<string, string[]> {
  const planned = new Map(plan.elements.map((e) => [e.id, e]));
  const built = new Map(unplanned.map((u) => [u.id, u]));
  const out = new Map<string, string[]>();
  for (const entry of unverifiable) {
    const mine = planned.get(entry.planned);
    if (!mine || mine.op !== "add" || isSketch(mine)) continue;
    // Verify names no candidates once it finds a symbol declared, so every built element is then asked about.
    const declared = entry.declaredSymbol;
    for (const id of entry.candidates ?? (declared ? unplanned.map((u) => u.id) : [])) {
      const other = built.get(id);
      if (!other || other.layer !== mine.layer || other.type !== mine.type) continue;
      const locations = (other.takeBuilt ?? []).flatMap((c) => {
        const { sourceFile, sourceSymbol } = c.arguments;
        return typeof sourceFile === "string" && typeof sourceSymbol === "string" ? [{ file: sourceFile, symbol: sourceSymbol }] : [];
      });
      const theirs = { id, layer: other.layer, type: other.type, name: other.name, attributes: {}, sourceReference: { provenance: "extracted" as const, locations } };
      // The element's own symbol in the shared file, still declared: it wasn't renamed. A companion's (a type beside a function) says nothing of it.
      if (!entry.candidates && declared) {
        const own = elementLocations(mine).find((l) => l.symbol && locations.some((t) => cleanFile(t.file) === l.file));
        if (own?.file === declared.file && own.symbol === declared.symbol) continue;
      }
      if (namesDifferentSymbols(mine, theirs)) out.set(id, [...(out.get(id) ?? []), mine.id]);
    }
  }
  return out;
}

export async function changesetAdoptUnplannedHandler(
  args: ChangesetAdoptUnplannedArgs
): Promise<CallToolResult> {
  return runTool(async () => {
    // No against: the plan's only staged as-built record, as for changeset_verify (#2297).
    const defaulted = args.against === undefined ? await defaultAgainst(args) : undefined;
    const against = args.against ?? defaulted?.against;
    if (!against) {
      throw new CLIError(
        "changeset_adopt_unplanned needs against: the as-built changeset to take from, and the plan has no staged as-built record",
        ErrorCategory.USER,
        [
          "Run codebase_extract with since (the branch's base) to read the build into an as-built record of the plan",
          'Pass "against": {"changeset": "<as-built changeset>"} (the one codebase_extract made)'
        ]
      );
    }
    const { model: verified, planned, asBuilt, report } = await runVerify({ ...args, against });
    // The record's updates, field by field against the plan (#2704); a base comparison records none.
    const recorded = asBuilt
      ? recordUpdates(withSequenceNumbers(asBuilt.changes), await ChangesetGraph.build(verified, planned), asBuilt.name)
      : { updates: [], notTaken: [] };
    const updates = recorded.updates.filter((u) => picks(args, u, u.file));
    const selection = selectUnplanned(
      report.elements.unplanned,
      report.relationships.unplanned,
      args,
      new Set(updates.map((u) => u.id)),
      renameCandidates(await planFromModel(verified, planned), report.elements.unverifiable, report.elements.unplanned)
    );
    // What is not taken and not left out by a filter, each with the call that does.
    const takeDelete = (id: string): NotTaken => ({
      what: id,
      why: "the build deleted it, and deletes is not set: check it is gone from the code (its links go with it)",
      calls: [{ tool: "changeset_adopt_unplanned", arguments: { changeset: planned.id, against, deletes: true, ids: [id], confirm: true } }]
    });
    const notTaken: NotTaken[] = [
      ...recorded.notTaken.filter((n) => picks(args, n, n.file)).map(({ what, why, calls }) => ({ what, why, calls: callsInto(planned, calls) })),
      ...selection.collisions.map(({ item, add }) => ({
        what: item.id,
        why: "its name derives the same id as another element taken: send it under a name of its own",
        calls: callsInto(planned, [{ tool: "model_add", arguments: add.arguments }])
      })),
      ...selection.held.map(({ item, planned: mayBe }) => ({
        what: item.id,
        why:
          `it may be the planned ${mayBe.join(", ")} under another name (same file, a symbol the plan doesn't name): read the code. ` +
          `If it is, point the planned one at its code (model_update with changeset "${planned.name}", sourceFile and sourceSymbol; addSourceLocation keeps its other files), so the two pair; if it is a separate element, take it by its id`,
        calls: [{ tool: "changeset_adopt_unplanned", arguments: { changeset: planned.id, against, ids: [item.id], confirm: true } }]
      })),
      ...selection.keptRelationshipDeletes.map((link) => ({
        what: `${link.source} --${link.predicate}--> ${link.target}`,
        why: "the build removed the link, and deletes is not set",
        calls: callsInto(planned, [{ tool: "relationship_delete", arguments: { ...link } }])
      })),
      ...selection.keptDeletes.map(takeDelete)
    ];
    const leftOut = { ...selection.leftOut, updated: recorded.updates.length - updates.length };
    // Everything listed comes a page at a time, sized to the compact budget (#2589): the counts cover all of it, more names the next page.
    const listed = selection.elements.map((e) => ({
      id: e.item.id,
      layer: e.item.layer,
      type: e.item.type,
      name: e.item.name,
      ...(e.file ? { file: e.file } : {})
    }));
    const lists = {
      elements: listed,
      updates: updates.map((u) => ({ id: u.id, fields: u.fields })),
      relationshipDeletes: selection.relationshipDeletes,
      deletes: selection.deletes,
      notTaken
    };
    const entries = (Object.keys(lists) as Array<keyof typeof lists>).flatMap((list) =>
      lists[list].map((value) => ({ list, value: value as unknown }))
    );
    const fixedBytes = Buffer.byteLength(compactJson({ notes: defaulted?.note }), "utf-8");
    const listPage = pageWithinBytes(
      entries,
      { limit: args.limit, offset: args.offset },
      Math.max(COMPACT_ANSWER_BYTES - PREVIEW_ENVELOPE_BYTES - fixedBytes, 1),
      (e) => Buffer.byteLength(compactJson(e.value), "utf-8") + 8
    );
    const onThisPage = <K extends keyof typeof lists>(list: K) =>
      listPage.items.filter((e) => e.list === list).map((e) => e.value) as (typeof lists)[K];
    const pageElements = onThisPage("elements");
    const nextOffset = listPage.page.nextOffset;
    // The page's own elements whose descriptions look cut, so the note stays within the page's budget; total counts all of them.
    const cutAll = selection.elements.filter((e) => looksCut(e.add.arguments.description)).map((e) => e.item.id);
    const onPage = new Set(pageElements.map((e) => e.id));
    const cut = cutAll.filter((id) => onPage.has(id));
    const summary = {
      plannedChangeset: { id: planned.id, name: planned.name },
      ...(defaulted?.note ? { notes: [defaulted.note] } : {}),
      counts: {
        elements: selection.elements.length,
        updates: updates.length,
        relationships: selection.relationships.length,
        relationshipDeletes: selection.relationshipDeletes.length,
        deletes: selection.deletes.length,
        notTaken: notTaken.length,
        leftOut
      },
      elements: pageElements,
      ...(["updates", "relationshipDeletes", "deletes", "notTaken"] as const).reduce(
        (shown, list) => {
          const items = onThisPage(list);
          return items.length ? { ...shown, [list]: items } : shown;
        },
        {} as Record<string, unknown>
      ),
      ...(listPage.page.returned < entries.length
        ? {
            page: listPage.page,
            ...(nextOffset !== undefined
              ? {
                  more: `${listPage.page.returned} of ${entries.length} listed, in the order elements, updates, relationshipDeletes, deletes, notTaken (from ${listPage.page.offset}); next page: ${nextPageCall("changeset_adopt_unplanned", args as Record<string, unknown>, nextOffset, ["confirm"])} (a preview: it stages nothing).`
                }
              : {})
          }
        : {}),
      ...(cutAll.length
        ? {
            checkDescriptions: {
              ids: cut,
              ...(cut.length < cutAll.length ? { total: cutAll.length } : {}),
              note:
                "These descriptions end in an ellipsis: the code's comment was shortened. Write your own with model_update after taking them." +
                (cut.length < cutAll.length
                  ? ` ids lists this page's ${cut.length} of ${cutAll.length}; the preview's other pages (offset) list the rest.`
                  : "")
            }
          }
        : {})
    };
    const total =
      selection.elements.length +
      updates.length +
      selection.relationships.length +
      selection.relationshipDeletes.length +
      selection.deletes.length;
    const closed = planned.status !== "staged";
    const notTakenNext = notTaken.length
      ? ` notTaken lists ${notTaken.length} more, each with the calls that take it${closed ? "" : ` into "${planned.name}"`}.`
      : "";
    if (!args.confirm || total === 0) {
      return jsonResult(
        {
          ...summary,
          staged: false,
          next:
            (total === 0
              ? notTaken.length
                ? "Nothing to take by this call."
                : "Nothing to take: the plan has everything the build added and changed that these filters pick (or there are no unplanned items). Check files, types, layers and ids."
              : closed
                ? "Preview only: nothing is staged. Read the code behind these."
                : `Preview only: nothing is staged. Read the code behind these, then send the same call with confirm: true to stage them into "${planned.name}" (it becomes the active changeset). Narrow with files, types, layers or ids first if some don't belong. Deletes of elements and links need deletes: true.`) +
            notTakenNext +
            (closed && (total > 0 || notTaken.length > 0) ? ` ${closedPlanNote(planned)}` : "")
        },
        { compact: true }
      );
    }

    const model = await reloadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const previousActive = await manager.getActive();
    if (previousActive?.id !== planned.id) {
      await manager.setActive(planned.id);
      await reloadModel(args.rootPath);
    }

    const results: Record<string, unknown> = {};
    // A refused or failed step stops the call and says what was staged before it (a call sent again is safe: staged items come back unchanged).
    const stop = (step: string, result: CallToolResult): never => {
      throw new CLIError(
        `${step} failed after staging ${Object.keys(results).join(", ") || "nothing"}: ${parsedText(result)}`,
        ErrorCategory.USER,
        [
          "Send the same call again once it is fixed: what is staged already comes back unchanged"
        ]
      );
    };
    if (selection.elements.length > 0) {
      // The links go in the same call, so model_add's guard for a refused element's id applies to them.
      const result = await modelAddHandler({
        elements: selection.elements.map((e) => e.add.arguments),
        relationships: selection.relationships,
        rootPath: args.rootPath
      } as unknown as ModelAddArgs);
      if (result.isError) stop("model_add", result);
      const added = parsed(result) as {
        elements?: unknown;
        relationships?: unknown;
      };
      results.elements = added.elements ?? added;
      if (added.relationships) results.relationships = added.relationships;
      const invalid = invalidIndexes(added.elements).map((index) => selection.elements[index]?.item.id).filter(Boolean);
      if (invalid.length > 0) results.refusedElements = invalid;
      const extra = selection.elements
        .filter((e) => !invalid.includes(e.item.id))
        .flatMap((e) => e.more);
      if (extra.length > 0) {
        const more = await modelUpdateHandler({
          updates: extra.map((c) => ({
            ...c.arguments,
            id: String(c.arguments.id)
          })),
          rootPath: args.rootPath
        } as unknown as ModelUpdateArgs);
        if (more.isError)
          stop("model_update of the extra source locations", more);
        results.extraLocations = parsed(more);
      }
    } else if (selection.relationships.length > 0) {
      const result = await relationshipAddHandler({
        relationships: selection.relationships,
        rootPath: args.rootPath
      } as unknown as RelationshipAddArgs);
      if (result.isError) stop("relationship_add", result);
      results.relationships = parsed(result);
    }
    if (updates.length > 0) {
      const items = updates.flatMap((u) => u.items);
      const result = await modelUpdateHandler({ updates: items, rootPath: args.rootPath } as unknown as ModelUpdateArgs);
      if (result.isError) stop("model_update", result);
      results.updates = parsed(result);
      const invalid = [...new Set(invalidIndexes(results.updates).map((index) => items[index]?.id))].filter(Boolean);
      if (invalid.length > 0) results.refusedUpdates = invalid;
    }
    if (selection.relationshipDeletes.length > 0) {
      const result = await relationshipDeleteHandler({
        relationships: selection.relationshipDeletes,
        rootPath: args.rootPath
      } as unknown as RelationshipDeleteArgs);
      if (result.isError) stop("relationship_delete", result);
      results.relationshipDeletes = parsed(result);
    }
    if (selection.deletes.length > 0) {
      const result = await modelDeleteHandler({
        ids: selection.deletes,
        rootPath: args.rootPath
      } as unknown as ModelDeleteArgs);
      if (result.isError) stop("model_delete", result);
      results.deletes = parsed(result);
    }
    await reloadModel(args.rootPath);
    return jsonResult(
      {
        ...summary,
        staged: true,
        activeChangeset: planned.name,
        ...(previousActive && previousActive.id !== planned.id
          ? // The id when the name would find the plan instead.
            { previousActive: previousActive.name === planned.name ? previousActive.id : previousActive.name }
          : {}),
        results,
        next: `Staged into "${planned.name}", now the active changeset.${notTaken.length ? ` notTaken lists ${notTaken.length} this call did not take, each with the calls that do.` : ""} Run changeset_verify again to see what is still unplanned, and changeset_adopt_source_references for the references. The as-built changeset is the record: never land it.`
      },
      { compact: true }
    );
  });
}

export const changesetAdoptUnplannedTool: McpToolDefinition<
  typeof inputSchema
> = {
  name: "changeset_adopt_unplanned",
  description:
    "Take what the build did and the plan lacks from the as-built changeset into the plan in one call: the elements and links it added (changeset_verify's unplanned section) and the fields it updated, instead of replaying them one by one. " +
    "Takes the plan (changeset) and against as changeset_verify does. Without confirm it only previews: the counts, the elements it would add (id, type, file), the updates (id, fields), the links that go with them, what the filters leave out, and any description that ends in an ellipsis (shortened: write your own). " +
    "With confirm: true it stages them into the plan as batches; with deletes: true also the elements and links the build deleted that the plan keeps. The plan becomes the active changeset. " +
    "notTaken names what it did not take, each with the calls that do: a delete without deletes, a field the plan gave its own value, a gap, a field no call sets. " +
    "files, types, layers and ids choose the subset. Evidence and copies only: you decide what belongs in the plan, after reading the code. " +
    "A change with no plan (a review fix after a landing, a branch built without one): changeset_create a plan, run codebase_extract (since) into an as-built changeset, then this with against naming it and confirm: true.",
  inputSchema,
  writes: (args) => args.confirm === true,
  handler: changesetAdoptUnplannedHandler
};
