/**
 * changeset_adopt_unplanned — take what the build added (and, if you say so, deleted) from the as-built
 * changeset into the plan, in one call (#2064, #2304). changeset_verify lists each unplanned item with a
 * ready `takeBuilt` call; taking dozens of them meant replaying each by hand or scripting a batch file.
 * This tool reads the same report, applies the same calls as one model_add batch, one relationship_add
 * batch and one model_delete, and leaves the judgement with the agent: without `confirm: true` it only
 * previews what it would take (the founding rule: nothing is staged until the agent decides). `files`,
 * `types`, `layers` and `ids` choose the subset.
 *
 * It is the path from extraction's cards to a landable plan for a change with no prior plan or a review
 * fix after a landing: changeset_create a plan, then this with `against` naming the as-built changeset.
 */

import { z } from "zod";
import { limitArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  TakeBuiltCall,
  UnplannedElement,
  UnplannedRelationship
} from "../../core/changeset-verify.js";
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
  type RelationshipAddArgs
} from "./relationship-tools.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";

const inputSchema = {
  ...verifyComparisonInputs,
  files: z
    .array(z.string())
    .optional()
    .describe(
      "Only elements whose source file is one of these paths or under one (a folder). Relationships follow the elements taken."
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
      "Only these built element ids (as changeset_verify lists them under unplanned)."
    ),
  deletes: z
    .boolean()
    .optional()
    .describe(
      "Also take the elements the build deleted that the plan keeps (staged as deletes in the plan). Default false: read the code to confirm they are gone, then pass true (with ids to pick)."
    ),
  confirm: z
    .boolean()
    .optional()
    .describe(
      "false (default): preview what would be taken, stage nothing. true: stage it into the plan, which becomes the active changeset."
    ),
  limit: limitArgument(
      "How many elements the preview lists (default: as many as keep the answer within 15 KB); counts cover all of them, and more names the call for the next page."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Skip this many elements in the preview's list: the previous answer's more names the call with the next offset. Paging only: confirm: true stages every element the filters pick, whatever page was read."
    )
};

export type ChangesetAdoptUnplannedArgs = z.infer<
  z.ZodObject<typeof inputSchema>
>;

/** Room the preview keeps for its counts and next line around the page of elements and deletes, within the compact budget. */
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

export interface UnplannedSelection {
  elements: Array<{
    item: UnplannedElement;
    add: TakeBuiltCall;
    more: TakeBuiltCall[];
    file?: string;
  }>;
  relationships: Array<{ source: string; predicate: string; target: string }>;
  deletes: string[];
  /** `updated`: base elements the build changed, never taken here (model_update them from the code if they should change). */
  leftOut: {
    elements: number;
    relationships: number;
    deletes: number;
    updated: number;
  };
}

/** Choose what to take from verify's unplanned items; pure, so the preview and the write agree. */
export function selectUnplanned(
  unplannedElements: UnplannedElement[],
  unplannedRelationships: UnplannedRelationship[],
  filters: Pick<
    ChangesetAdoptUnplannedArgs,
    "files" | "types" | "layers" | "ids" | "deletes"
  >
): UnplannedSelection {
  const picks = (item: UnplannedElement, file: string | undefined): boolean =>
    (!filters.ids?.length || filters.ids.includes(item.id)) &&
    (!filters.types?.length || filters.types.includes(item.type)) &&
    (!filters.layers?.length || filters.layers.includes(item.layer)) &&
    (!filters.files?.length ||
      item.change === "deleted" ||
      underAny(file, filters.files));

  const elements: UnplannedSelection["elements"] = [];
  const deletes: string[] = [];
  const left = { elements: 0, relationships: 0, deletes: 0, updated: 0 };
  const takenIds = new Map<string, string>(); // built id -> the id model_add derives
  // An element the build only updated is in the base already: a link to it needs no staging beside it.
  const unplannedIds = new Set(
    unplannedElements
      .filter((e) => e.change === "added" || e.change === "deleted")
      .map((e) => e.id)
  );
  for (const item of unplannedElements) {
    if (item.change === "deleted") {
      if (filters.deletes && picks(item, undefined)) deletes.push(item.id);
      else left.deletes++;
      continue;
    }
    const [add, ...more] =
      item.takeBuilt?.filter(
        (c) => c.tool === "model_add" || c.tool === "model_update"
      ) ?? [];
    if (item.change !== "added" || !add || add.tool !== "model_add") {
      if (item.change === "updated") left.updated++;
      continue;
    }
    const file = sourceFileOf(item.takeBuilt);
    if (!picks(item, file)) {
      left.elements++;
      continue;
    }
    const derived = deriveElementId(item.layer, item.type, item.name).id;
    // Two built elements that give one id: model_add would refuse the second, so its links must not land on the first.
    if ([...takenIds.values()].includes(derived)) {
      left.elements++;
      continue;
    }
    elements.push({ item, add, more, ...(file ? { file } : {}) });
    takenIds.set(item.id, derived);
  }

  // A link goes with the elements taken: its ends are taken ones, or already known to the plan or base.
  const known = (id: string) => takenIds.has(id) || !unplannedIds.has(id);
  const rename = (id: string) => takenIds.get(id) ?? id;
  const seen = new Set<string>();
  const relationships: UnplannedSelection["relationships"] = [];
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
      const a = call.arguments as {
        source: string;
        predicate: string;
        target: string;
      };
      consider(a.source, a.predicate, a.target);
    }
  }
  const noElementFilters =
    !filters.files?.length &&
    !filters.types?.length &&
    !filters.layers?.length &&
    !filters.ids?.length;
  for (const rel of unplannedRelationships) {
    // A link an unplanned element's takeBuilt carries is taken with that element (#2370); left when the element is.
    if (rel.takeBuiltWith !== undefined && !rel.takeBuilt?.length) {
      if (!takenIds.has(rel.takeBuiltWith)) left.relationships++;
      continue;
    }
    if (rel.change === "deleted" || !rel.takeBuilt?.length) continue;
    const a = rel.takeBuilt[0].arguments as {
      source: string;
      predicate: string;
      target: string;
    };
    // Links between elements the plan or base already has are taken only when no element filter narrows the call.
    const touchesTaken = takenIds.has(a.source) || takenIds.has(a.target);
    if (!touchesTaken && !noElementFilters) {
      left.relationships++;
      continue;
    }
    consider(a.source, a.predicate, a.target);
  }
  return { elements, relationships, deletes, leftOut: left };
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
    const { planned, report } = await runVerify({ ...args, against });
    const selection = selectUnplanned(
      report.elements.unplanned,
      report.relationships.unplanned,
      args
    );
    // The elements, then the deletes, come a page at a time, sized to the compact budget (#2589): the counts cover all of them, more names the next page.
    const listed = selection.elements.map((e) => ({
      id: e.item.id,
      layer: e.item.layer,
      type: e.item.type,
      name: e.item.name,
      ...(e.file ? { file: e.file } : {})
    }));
    const entries: Array<{ element: (typeof listed)[number] } | { delete: string }> = [
      ...listed.map((element) => ({ element })),
      ...selection.deletes.map((id) => ({ delete: id }))
    ];
    const fixedBytes = Buffer.byteLength(compactJson({ notes: defaulted?.note }), "utf-8");
    const listPage = pageWithinBytes(
      entries,
      { limit: args.limit, offset: args.offset },
      Math.max(COMPACT_ANSWER_BYTES - PREVIEW_ENVELOPE_BYTES - fixedBytes, 1),
      (e) => Buffer.byteLength(compactJson("element" in e ? e.element : e.delete), "utf-8") + 8
    );
    const pageElements = listPage.items.flatMap((e) => ("element" in e ? [e.element] : []));
    const pageDeletes = listPage.items.flatMap((e) => ("delete" in e ? [e.delete] : []));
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
        relationships: selection.relationships.length,
        deletes: selection.deletes.length,
        leftOut: selection.leftOut
      },
      elements: pageElements,
      ...(pageDeletes.length ? { deletes: pageDeletes } : {}),
      ...(listPage.page.returned < entries.length
        ? {
            page: listPage.page,
            ...(nextOffset !== undefined
              ? {
                  more: `${listPage.page.returned} of ${entries.length} listed, the elements then the deletes (from ${listPage.page.offset}); next page: ${nextPageCall("changeset_adopt_unplanned", args as Record<string, unknown>, nextOffset, ["confirm"])} (a preview: it stages nothing).`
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
      selection.relationships.length +
      selection.deletes.length;
    if (!args.confirm || total === 0) {
      return jsonResult(
        {
          ...summary,
          staged: false,
          next:
            total === 0
              ? "Nothing to take: the plan has everything the build added that these filters pick (or there are no unplanned items). Check files, types, layers and ids."
              : `Preview only: nothing is staged. Read the code behind these, then send the same call with confirm: true to stage them into "${planned.name}" (it becomes the active changeset). Narrow with files, types, layers or ids first if some don't belong. Deletes need deletes: true.`
        },
        { compact: true }
      );
    }

    const model = await reloadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const previousActive = (await manager.getActive())?.name;
    if (previousActive !== planned.name) {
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
    const refused = (value: unknown): string[] => {
      const causes =
        (
          value as
            | {
                causes?: Array<{
                  status?: string;
                  items?: Array<{ index: number }>;
                }>;
              }
            | undefined
        )?.causes ?? [];
      return causes
        .filter((c) => c.status === "invalid")
        .flatMap((c) =>
          (c.items ?? []).map((i) => selection.elements[i.index]?.item.id ?? "")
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
      const invalid = refused(added.elements).filter(Boolean);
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
        ...(previousActive && previousActive !== planned.name
          ? { previousActive }
          : {}),
        results,
        next: `Staged into "${planned.name}", now the active changeset. Run changeset_verify again to see what is still unplanned, and changeset_adopt_source_references for the references. The as-built changeset is the record: never land it.`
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
    "Take the elements and links the build added (changeset_verify's unplanned section, each with a takeBuilt call) from the as-built changeset into the plan in one call, instead of replaying them one by one. " +
    "Takes the plan (changeset) and against as changeset_verify does. Without confirm it only previews: the counts, the elements it would add (id, type, file), the links that go with them, what the filters leave out, and any description that ends in an ellipsis (shortened: write your own). " +
    "With confirm: true it stages them into the plan as one model_add batch, one relationship_add batch (a link goes with the elements taken; both ends known to the plan or base) and, with deletes: true, a model_delete for the elements the build deleted that the plan keeps. The plan becomes the active changeset. " +
    "files, types, layers and ids choose the subset. Evidence and copies only: you decide what belongs in the plan, after reading the code. " +
    "A change with no plan (a review fix after a landing, a branch built without one): changeset_create a plan, run codebase_extract (since) into an as-built changeset, then this with against naming it and confirm: true.",
  inputSchema,
  writes: (args) => args.confirm === true,
  handler: changesetAdoptUnplannedHandler
};
