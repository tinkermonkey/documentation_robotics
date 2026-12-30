/**
 * model_update — update an existing element. Mirrors `dr update`, operating
 * through the shared MutationHandler.
 *
 * It also takes a list (`updates`, or a `file` holding one): each item is an update in the single
 * form's own fields, applied in order. An invalid item is skipped and reported; the rest are
 * still applied.
 */

import { z } from "zod";
import { elementIdArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BATCH_FILE_DESCRIPTION, readBatchFile } from "../batch-file.js";
import { strictItem } from "../strict-schema.js";
import type { Model } from "../../core/model.js";
import { Element } from "../../core/element.js";
import { Layer } from "../../core/layer.js";
import { MutationHandler } from "../../core/mutation-handler.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import type { Changeset } from "../../core/changeset.js";
import { resolvedWarning, restatedFields, type RebasedField } from "../../core/landing-merge.js";
import { setStagedSourceReference } from "../../core/staged-source-reference.js";
import { getNodeTypesForLayer, isValidNodeType, normalizeNodeType } from "../../generated/node-types.js";
import { specAheadNote, typeNotInDeclaredSpec } from "../../core/declared-spec.js";
import { findElementLayer } from "../../utils/element-utils.js";
import {
  buildSourceReference,
  precheckUpdateSourceReferenceOptions,
  resolveSourceReferenceOptions,
  settleSourceBlock,
  settleSourceLocationChange,
  type SourceReferenceOptions,
} from "../../utils/source-reference.js";
import { sourceBlockSchema } from "./source-block.js";
import { applyDescriptionPatch } from "../../utils/description-patch.js";
import { stableJson } from "../../core/relationship-staging.js";
import type { SourceReference } from "../../types/index.js";
import { schemaLookupHint, undefinedTypeWarning } from "../../utils/error-hints.js";
import { SchemaValidator, suggestNodeTypes } from "../../validators/schema-validator.js";
import { CLIError, ErrorCategory, findSimilar, formatValidOptions, getErrorMessage } from "../../utils/errors.js";
import { requiredAttributesLine } from "../../utils/required-attributes.js";
import { effectiveAttributePatch, resolveAttributeUpdate } from "../../utils/attribute-patch.js";
import { deriveElementId, idTypeSegment } from "../../utils/id-generator.js";
import { checkNewId, renameElementId, type RenameOutcome } from "./model-rename.js";
import { loadModelFor, withNamedChangeset, writeChangesetSchema } from "./changeset-shared.js";
import { jsonResult, reloadModel, rootPathSchema, runTool, withProjectWriteLock, type McpToolDefinition } from "./shared.js";
import {
  BATCH_RESULT_DESCRIPTION,
  BATCH_RESULT_LINE_WIDTH,
  batchReport,
  limitSchema,
  batchDetailSchema,
  batchReportOptions,
  type BatchItemResult,
} from "./batch-result.js";

/** A source location (file, and optionally a symbol) to add or remove: a key it doesn't take is refused naming the keys it does (#2586). */
const sourceLocationSchema = (what: string) =>
  strictItem(what, {
    file: z.string().min(1).describe("Source file path relative to the repository root."),
    symbol: z.string().min(1).optional(),
  }).optional();

const descriptionEditSchema = strictItem("A descriptionPatch[] edit", {
  oldText: z.string().min(1).optional().describe("A passage that occurs exactly once in the description, as written."),
  newText: z.string().optional().describe("What replaces oldText; an empty string removes it."),
  append: z.string().min(1).optional().describe("Text added at the end exactly as given (include the space or newline before it)."),
});

/** What an update may change: the single form's fields, and each `updates[]` item's beside its id. */
const updateFields = {
  name: z.string().optional(),
  description: z.string().optional().describe("Replaces the whole description. To change part of it, use descriptionPatch."),
  descriptionPatch: z
    .array(descriptionEditSchema)
    .min(1)
    .optional()
    .describe(
      "Changes part of the description (as the active changeset leaves it) without sending the rest: edits applied " +
        "in order, each {oldText, newText} (oldText must occur exactly once) or {append}. An edit already applied " +
        "(an append the text ends with, or a newText holding its oldText that is there) is skipped; any other edit " +
        "that cannot apply refuses the whole update. Cannot be combined with description."
    ),
  type: z.string().optional().describe("New element type within the current layer."),
  newId: z
    .string()
    .optional()
    .describe(
      "Renames the element's id, e.g. after a name change: layer.type.kebab-name, keeping the element's layer and " +
        "type. The element is added under the new id with all it has (attributes, description, source reference), " +
        "its relationships move to it, and the old id goes; in a changeset that is staged as a delete and an add " +
        "(the old add is unstaged when the changeset itself adds the element). Other elements' attributes that " +
        "mention the old id are not rewritten: they are listed in the result. Renaming back to an id the changeset " +
        "deleted (undoing a rename) restores that element (restored: true): no delete and add is left, only an update " +
        "where it really differs; what the base changed since stays, and a warning names it. Another element that takes " +
        "such an id replaces the one there and lands as the plan has it: the base's edits to the one replaced are reported, not merged."
    ),
  renameId: z
    .boolean()
    .optional()
    .describe(
      "With name: renames the id to the one the new name derives (layer.type.kebab-name, the same id model_add " +
        "gives that name; a long name's id ends in a hash), in this call, with the element's relationships, as " +
        "newId does. Refused without name or beside newId. Nothing to rename when the id already matches."
    ),
  attributes: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Replaces ALL the element's attributes: any it has that this omits are dropped (the result lists them as " +
        "attributesDropped). Validated against its spec schema, so required ones must be repeated. To change only " +
        "some and keep the rest, use attributePatch."
    ),
  attributePatch: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Merged into the element's current attributes (as the active changeset leaves them), so required attributes " +
        "need not be repeated; a null value removes that key. The merged result is validated against the spec " +
        "schema. Cannot be combined with attributes."
    ),
  sourceFile: z
    .string()
    .optional()
    .describe(
      "Replaces the element's source locations with this one file (and sourceSymbol with it). A file the element " +
        "already references, sent without sourceSymbol, keeps that file's symbols; a new file has none unless " +
        "sourceSymbol comes with it. To drop a symbol, send removeSourceLocation with addSourceLocation {file}. To add a location " +
        "beside the ones the element has, use addSourceLocation; to remove one, removeSourceLocation. Sent with " +
        "them, this sets the primary location first and they then remove and add beside it, in one call. Sent without " +
        "sourceProvenance, a file the element doesn't reference yet is set by hand, so it gets 'manual'; a file it " +
        "already references keeps the element's provenance."
    ),
  sourceSymbol: z
    .string()
    .optional()
    .describe(
      "Sent without sourceFile, goes on the element's source file and keeps its provenance: on its one location " +
        "when that has no symbol, else added beside the symbols the file already has (never twice). An element " +
        "with no source file, or several that don't already hold the symbol, needs sourceFile with it, or " +
        "addSourceLocation."
    ),
  sourceProvenance: z
    .enum(["extracted", "manual", "inferred", "generated"])
    .optional()
    .describe(
      "Sent alone, changes the provenance and keeps the element's file. A sourceFile sent alone keeps the current " +
        "provenance when the element already references that file, else gets 'manual'. 'extracted' and 'manual' " +
        "need a file (on the element or sent): without one they are ignored with a warning. With addSourceLocation or " +
        "removeSourceLocation, sets the reference's provenance."
    ),
  sourceRepoRemote: z.string().optional(),
  sourceRepoCommit: z.string().optional().describe("Full 40-character Git commit SHA."),
  clearSourceReference: z.boolean().optional().describe("Remove the element's source reference. Cannot be combined with other source options."),
  source_reference: sourceBlockSchema.describe(
    "The block model_show and changeset_show return: its locations replace the element's, all of them. A source* " +
      "field beside it that says otherwise is refused, and so are addSourceLocation and removeSourceLocation."
  ),
  addSourceLocation: sourceLocationSchema("addSourceLocation").describe(
    "Add one source location beside the element's others: {file, symbol?}. It goes on a location of that file " +
      "with no symbol, else it is appended (never twice). Keeps the reference's provenance and repository unless " +
      "sourceProvenance or the repository fields are sent; an element with no reference gets 'manual'."
  ),
  removeSourceLocation: sourceLocationSchema("removeSourceLocation").describe(
    "Remove source locations: {file} every location in that file, {file, symbol} that one. Refused when none " +
      "matches. Removing the last location of an 'extracted' or 'manual' reference removes the reference. Applied " +
      "before addSourceLocation, so the two move a location. With sourceFile, they change the locations it sets."
  ),
};

const updateItemSchema = strictItem("An updates[] item", {
  id: elementIdArgument("Element ID or path to update.", { required: true }),
  ...updateFields,
});

const updatesSchema = z.array(updateItemSchema);

const inputSchema = {
  id: elementIdArgument("Element ID or path to update. Single form."),
  ...updateFields,
  updates: updatesSchema
    .optional()
    .describe(
      "Batch form, instead of id and its fields: a list of updates ({id, name?, description?, descriptionPatch?, " +
        "type?, attributes?, attributePatch?, source fields?}), applied in order. Each is validated on its own; an invalid one is " +
        "skipped and reported, the rest are still applied."
    ),
  file: z.string().optional().describe(`${BATCH_FILE_DESCRIPTION} The file is one JSON object: {"updates": [...]}.`),
  detail: batchDetailSchema,
  limit: limitSchema,
  changeset: writeChangesetSchema,
  rootPath: rootPathSchema,
};

export type ModelUpdateArgs = z.infer<z.ZodObject<typeof inputSchema>>;
type UpdateSpec = z.infer<typeof updateItemSchema>;

/** The single form's fields: refused beside `updates` or `file`, where they would otherwise be dropped. */
const SINGLE_FORM_FIELDS = ["id", ...(Object.keys(updateFields) as Array<keyof typeof updateFields>)] as const;

function validateUpdateSourceReferenceOptions(args: UpdateSpec): void {
  const hasSourceOptions =
    args.source_reference ||
    args.sourceFile || args.sourceSymbol || args.sourceProvenance || args.sourceRepoRemote || args.sourceRepoCommit;

  if (args.clearSourceReference && hasSourceOptions) {
    throw new CLIError("Cannot use clearSourceReference with other source reference options", ErrorCategory.USER, [
      "Specify either clearSourceReference or other source options, not both",
    ]);
  }

  if (args.source_reference && (args.addSourceLocation || args.removeSourceLocation)) {
    throw new CLIError(
      "source_reference can't be sent with addSourceLocation or removeSourceLocation",
      ErrorCategory.USER,
      ["Put the location in source_reference.locations (or take it out), or send the location fields without the block"]
    );
  }

  if (args.addSourceLocation || args.removeSourceLocation) {
    // sourceFile and sourceSymbol set the primary location first (#1939), the location fields then
    // remove and add beside it. Only clearSourceReference has no meaning with them: it leaves no
    // reference for a location to go on.
    if (args.clearSourceReference) {
      throw new CLIError(
        "clearSourceReference removes the source reference, so addSourceLocation and removeSourceLocation have nothing to change",
        ErrorCategory.USER,
        [
          "Send clearSourceReference alone to remove the reference, or the location fields (with sourceFile and " +
            "sourceSymbol if you also set the primary location) to change it",
        ]
      );
    }
    // The primary location's own options are checked when it is settled against the element.
    if (args.sourceFile || args.sourceSymbol) precheckUpdateSourceReferenceOptions(args, "mcp");
    return;
  }

  if (hasSourceOptions) {
    // Refuse what cannot be settled before touching the model; the partial forms are settled
    // against the element's current reference once it is loaded.
    precheckUpdateSourceReferenceOptions(settleSourceBlock(args), "mcp");
  }
}

export async function modelUpdateHandler(args: ModelUpdateArgs): Promise<CallToolResult> {
  return runTool(() => withProjectWriteLock(args.rootPath, async () => {
    if (args.updates !== undefined || args.file !== undefined) {
      const singleFields = SINGLE_FORM_FIELDS.filter((field) => args[field] !== undefined);
      if (singleFields.length > 0) {
        const list = args.updates !== undefined ? "updates" : "file";
        throw new CLIError(
          `Send either a single update or ${list}, not both (got ${singleFields.join(", ")} beside ${list})`,
          ErrorCategory.USER,
          ["Put those fields on the items of the updates list"]
        );
      }
      if (args.updates !== undefined && args.file !== undefined) {
        throw new CLIError("Send either file or updates, not both", ErrorCategory.USER, [
          "Put every update in the file, or send them all inline",
        ]);
      }
      const model = await loadModelFor(args);
      const updates =
        args.updates ?? (await readBatchFile("model_update", args.file!, model.rootPath, { updates: updatesSchema }, args.changeset)).updates ?? [];
      return jsonResult(await updateElementBatch(model, updates, args), { compact: true, lineWidth: BATCH_RESULT_LINE_WIDTH });
    }
    if (!args.id) {
      throw new CLIError("model_update needs id, or an updates list", ErrorCategory.USER, [
        'Single: {id: "api.operation.create-order", description: "..."}',
        "Batch: {updates: [{id, description?, attributePatch?, ...}, ...]}",
      ]);
    }
    const model = await loadModelFor(args);
    const outcome = await updateElement(model, { ...args, id: args.id });
    // The update mutated the cached (projected) element in place; reread so the next call projects
    // from what is on disk, staged or written.
    if (outcome.status !== "no-op" && outcome.status !== "unchanged") await reloadModel(args.rootPath);
    return jsonResult(withNamedChangeset(model, outcome));
  }));
}

/** What one update did, as the single form returns it. */
export interface UpdateOutcome {
  /** unchanged: the element is already as sent (a list sent again, #1296); nothing written. */
  status: "staged" | "updated" | "no-op" | "unchanged";
  changeset?: string;
  id: string;
  layer?: string;
  message?: string;
  changedFields?: string[];
  /** Set when newId renamed the element: the id it had, and how many relationships moved with it. */
  renamedFrom?: string;
  relationshipsMoved?: number;
  /** Set when the rename went back to an id the changeset had deleted: that element is restored, not deleted and added. */
  restored?: true;
  foldedIntoAdd?: true;
  /** Set when the changeset already updated this base element: this update was folded into that one (#2053). */
  foldedIntoUpdate?: true;
  /**
   * Set when the plan and the base had both changed a field this update sends (#2711): the value sent
   * now lands over the base's, shown here, and the landing no longer refuses it.
   */
  resolvedConflicts?: RebasedField[];
  warnings?: string[];
  /** Attributes the element had that an `attributes` update left out (it replaces them all), and what to use instead (#1808). */
  attributesDropped?: string[];
  note?: string;
}

type UpdateBatchResult = BatchItemResult & {
  id: string;
  changedFields?: string[];
  renamedFrom?: string;
  restored?: true;
  foldedIntoAdd?: true;
  foldedIntoUpdate?: true;
  resolvedConflicts?: RebasedField[];
  attributesDropped?: string[];
  note?: string;
};

/**
 * model_update's batch form: apply each update in order, skipping the ones that are refused. The
 * cached model is reread once, after the last one, when any of them wrote or was refused.
 */
async function updateElementBatch(model: Model, updates: UpdateSpec[], args: ModelUpdateArgs) {
  const results: UpdateBatchResult[] = [];
  let changeset = model.getNamedChangeset()?.name;
  let wrote = false;
  // A refused update may have changed the cached model and stored nothing, so it is reread then too.
  let refused = false;
  // Reading the plan per update sent again as it is would read it once for each of hundreds (#1296).
  let target: Promise<Changeset | null> | undefined;
  const writeTarget = () => (target ??= new StagingAreaManager(model.rootPath, model).getWriteTarget());
  for (const [index, spec] of updates.entries()) {
    try {
      const outcome = await updateElement(model, spec, { writeTarget });
      changeset ??= outcome.changeset;
      if (outcome.status !== "no-op" && outcome.status !== "unchanged") {
        wrote = true;
        target = undefined;
      }
      results.push({
        index,
        id: outcome.id,
        status: outcome.status,
        ...(outcome.message ? { reason: outcome.message } : {}),
        ...(outcome.changedFields ? { changedFields: outcome.changedFields } : {}),
        ...(outcome.renamedFrom ? { renamedFrom: outcome.renamedFrom } : {}),
        ...(outcome.restored ? { restored: true as const } : {}),
        ...(outcome.foldedIntoAdd ? { foldedIntoAdd: true as const } : {}),
        ...(outcome.foldedIntoUpdate ? { foldedIntoUpdate: true as const } : {}),
        ...(outcome.resolvedConflicts ? { resolvedConflicts: outcome.resolvedConflicts } : {}),
        ...(outcome.attributesDropped ? { attributesDropped: outcome.attributesDropped, note: outcome.note } : {}),
        ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}),
      });
    } catch (error) {
      target = undefined;
      refused = true;
      results.push({
        index,
        id: spec.id,
        status: "invalid",
        reason: getErrorMessage(error),
        ...(error instanceof CLIError && error.suggestions?.length ? { suggestions: error.suggestions } : {}),
      });
    }
  }
  if (wrote || refused) await reloadModel(args.rootPath);
  // A plan on top of others: the committed model may not hold what the base had, so nothing is left out.
  const settled = results.some((result) => result.resolvedConflicts);
  const readBase = settled && !(await writeTarget())?.dependsOn?.length ? { rootPath: args.rootPath } : undefined;
  return {
    ...(changeset ? { changeset } : {}),
    ...batchReport(results, {
      ...batchReportOptions(args),
      written: ["staged", "updated"],
      settled: ["unchanged"],
      byCause: true,
      readBase,
    }),
  };
}

/** Whether an update would leave the element as it is: every field it sends already has that value. */
function alreadyAsSent(
  element: Element,
  args: UpdateSpec,
  attributePatch: Record<string, unknown> | undefined,
  currentSource: SourceReference | undefined,
  locationChange: { reference: SourceReference | undefined } | undefined,
  sourceOptions: SourceReferenceOptions,
  layerName: string
): boolean {
  if (args.name && args.name !== element.name) return false;
  if (args.description !== undefined && (args.description || undefined) !== (element.description || undefined)) return false;
  if (args.type && (!isValidNodeType(layerName, args.type) || normalizeNodeType(layerName, args.type) !== element.type)) {
    return false;
  }
  const newAttributes = resolveAttributeUpdate(element.attributes, { attributes: args.attributes, attributePatch });
  if (newAttributes && stableJson(newAttributes) !== stableJson(element.attributes ?? {})) return false;
  const same = (reference: SourceReference | undefined) => stableJson(reference ?? null) === stableJson(currentSource ?? null);
  if (args.clearSourceReference && currentSource) return false;
  if (locationChange && !same(locationChange.reference)) return false;
  if (!locationChange && sourceOptions.sourceProvenance && !same(buildSourceReference(sourceOptions, currentSource))) return false;
  return true;
}

/**
 * The refusal for an id the model and the active changeset don't have. An element whose model_add was
 * refused (a batch stages the valid items and reports the rest as invalid) was never staged, so an
 * update of it lands here: say so, and that model_add with the attributes its type requires is the
 * call (#1935).
 */
function elementNotFound(id: string): CLIError {
  const [layer, type] = id.split(".");
  // Only a type with required attributes can have been refused for them; others get the plain refusal.
  const required = layer && type ? requiredAttributesLine(`${layer}.${type}`) : undefined;
  return new CLIError(`Element ${id} not found`, ErrorCategory.NOT_FOUND, [
    'Use "model_search" to find similar elements',
    ...(required
      ? [
          "If its model_add was refused for missing attributes it was never staged, and an update can't change it: " +
            `send model_add again with the attributes (${required})`,
        ]
      : []),
  ]);
}

/** Validates and applies one update to the loaded model; throws a CLIError saying what is wrong. */
export async function updateElement(
  model: Model,
  args: UpdateSpec,
  /** `writeTarget`: the batch's one read of the active changeset, for an update that may write nothing. */
  options: { writeTarget?: () => Promise<Changeset | null> } = {}
): Promise<UpdateOutcome> {
  validateUpdateSourceReferenceOptions(args);
  if (args.descriptionPatch && args.description !== undefined) {
    throw new CLIError("description replaces the whole text and descriptionPatch changes part of it", ErrorCategory.USER, [
      "Send one of them, not both",
    ]);
  }
  if (args.renameId && !args.name) {
    throw new CLIError("renameId renames the element to the id its new name derives, so it needs a name", ErrorCategory.USER, [
      "Send name with renameId: true, or newId to name the id yourself",
    ]);
  }
  if (args.renameId && args.newId) {
    throw new CLIError("renameId and newId both say what the id becomes", ErrorCategory.USER, [
      "Send renameId: true to take the id the name derives, or newId to name it yourself, not both",
    ]);
  }
  // Refuse attributes + attributePatch before touching the model.
  resolveAttributeUpdate(undefined, { attributes: args.attributes, attributePatch: args.attributePatch });
  // An empty patch names no key: it is not an update.
  const attributePatch = effectiveAttributePatch(args.attributePatch);

  const layerName = await findElementLayer(model, args.id);
  if (!layerName) throw elementNotFound(args.id);

  const layer = await model.getLayer(layerName);
  const element = layer?.getElement(args.id);
  if (!layer || !element) throw elementNotFound(args.id);

  // From here on a patch is the description it makes.
  if (args.descriptionPatch) {
    args = { ...args, description: applyDescriptionPatch(element.description ?? "", args.descriptionPatch) };
  }

  // Settle partial source fields first: one that is ignored (with a warning) is not an update.
  const currentSource = element.getSourceReference();
  // A source_reference block is read as the flat fields from here on (#2630).
  args = settleSourceBlock(args, currentSource);
  // A location added or removed (#1260) settles against the element's reference on its own.
  // With sourceFile or sourceSymbol too, those set the primary location first and the change goes on
  // that reference: replace, then remove, then add (#1939).
  const primary =
    (args.addSourceLocation || args.removeSourceLocation) && (args.sourceFile || args.sourceSymbol)
      ? resolveSourceReferenceOptions(args, "mcp", currentSource)
      : undefined;
  const locationChange =
    args.addSourceLocation || args.removeSourceLocation
      ? settleSourceLocationChange(
          { add: args.addSourceLocation, remove: args.removeSourceLocation },
          (primary && buildSourceReference(primary.options, currentSource)) || currentSource,
          args,
          "mcp"
        )
      : undefined;
  const source = locationChange
    ? { options: {}, warnings: [...(primary?.warnings ?? []), ...locationChange.warnings] }
    : resolveSourceReferenceOptions(args, "mcp", currentSource);
  const warnings: string[] = [...source.warnings];

  // A type change moves the id with it (#1663): `layer.<old type>.name` becomes `layer.<new type>.name`,
  // with the relationships, as a rename does, unless newId says another id.
  const currentId = element.path || element.id;
  const changedType =
    args.type && isValidNodeType(layerName, args.type) && normalizeNodeType(layerName, args.type) !== element.type
      ? normalizeNodeType(layerName, args.type)
      : undefined;
  const retypedId =
    changedType && !args.newId && currentId.startsWith(`${layerName}.${element.type}.`)
      ? `${layerName}.${changedType}.${currentId.slice(`${layerName}.${element.type}.`.length)}`
      : undefined;
  // renameId: the id the new name derives (for the new type, when the type changes too), so a long
  // name's hashed id needs no copying from a warning (#2052).
  // With no type change, a stored short type must not reach the id.
  const ownType = idTypeSegment(layerName, currentId, element.type);
  const derivedId = args.renameId && args.name ? deriveElementId(layerName, changedType ?? ownType, args.name) : undefined;
  if (derivedId && !derivedId.slug) {
    throw new CLIError(`The name "${args.name}" derives no id`, ErrorCategory.USER, [
      "A name needs letters or digits to make an id; send newId to name the id yourself",
    ]);
  }
  const wantedId = args.newId ?? derivedId?.id ?? retypedId;
  const rename = wantedId && wantedId !== currentId ? wantedId : undefined;
  const hasUpdates =
    rename ||
    args.name ||
    args.description !== undefined ||
    args.type ||
    args.attributes ||
    attributePatch ||
    source.options.sourceProvenance ||
    locationChange ||
    args.clearSourceReference;

  if (!hasUpdates) {
    return {
      status: "no-op",
      id: args.id,
      message: warnings.length > 0 ? "Nothing left to update" : "No fields specified for update",
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // Already as sent: nothing to write (#1296), so a list sent again stages nothing twice.
  const restUnchanged = alreadyAsSent(element, args, attributePatch, currentSource, locationChange, source.options, layerName);
  const mutationHandler = new MutationHandler(model, args.id, layerName);
  // A field sent again whole answers a conflict on it (#2711), even at the value the plan already has. A
  // patch, a location added or removed, or a symbol or provenance alone is made on the plan's value, so
  // settling on it would drop the base's edit unread: the conflict stays.
  const restated = restatedFields({
    name: !!args.name,
    description: args.description !== undefined && !args.descriptionPatch,
    type: !!args.type,
    attributes: args.attributes ? "all" : Object.keys(attributePatch ?? {}),
    // A reference with no file (inferred, generated) is its provenance, so that alone is the whole of it.
    sourceReference: !!(
      args.sourceFile ||
      args.clearSourceReference ||
      (source.options.sourceProvenance && !currentSource?.locations?.length)
    ),
  });
  const settles = restUnchanged && (await mutationHandler.restatedConflicts(element, restated, options.writeTarget)).length > 0;
  if (restUnchanged && !rename && !settles) {
    return {
      status: "unchanged",
      id: args.id,
      layer: layerName,
      message: "Already as sent",
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // Refused before anything is staged: the rest of the update would otherwise land and the rename not.
  // A newId may spell a short stored type as it is stored, or in the long form the id has.
  const keptType = changedType ?? (rename?.startsWith(`${layerName}.${element.type}.`) ? element.type : ownType);
  if (rename) await checkNewId(model, layerName, element, rename, keptType);

  let attributesDropped: string[] = [];

  if (!restUnchanged || settles) await mutationHandler.executeUpdate(element, async (elem, after) => {
    let resolvedNewType: string | undefined;
    if (args.type) {
      if (!isValidNodeType(layerName, args.type)) {
        const validNodeTypes = getNodeTypesForLayer(layerName);
        const typeNames = validNodeTypes.map((t) => t.type).sort();
        const similar = findSimilar(args.type!, typeNames, 3);
        const suggestions: string[] = [`Valid types for ${layerName}: ${formatValidOptions(typeNames)}`];
        if (similar.length > 0) suggestions.unshift(`Did you mean: ${similar.join(" or ")}?`);
        // A model on a newer spec may use a type this dr doesn't know yet
        const ahead = specAheadNote(model.manifest);
        if (ahead) suggestions.unshift(ahead);
        throw new CLIError(`Invalid element type "${args.type}" for layer "${layerName}"`, ErrorCategory.USER, suggestions);
      }
      resolvedNewType = normalizeNodeType(layerName, args.type);
      const notDeclared = typeNotInDeclaredSpec(model.manifest, `${layerName}.${resolvedNewType}`);
      if (notDeclared?.assumed) warnings.push(notDeclared.message);
      else if (notDeclared) {
        throw new CLIError(notDeclared.message, ErrorCategory.USER, [
          `project_upgrade (dr upgrade) moves the model from spec ${notDeclared.modelVersion} to ${notDeclared.bundled}; ` +
            "preview it, then change the type again",
        ]);
      }
    }

    // The element is the projected one, so a patch merges over attributes the changeset already staged.
    const newAttributes = resolveAttributeUpdate(elem.attributes, {
      attributes: args.attributes,
      attributePatch,
    });

    if (resolvedNewType || newAttributes) {
      const candidateType = resolvedNewType ?? elem.type;
      const tempElem = new Element({
        ...elem.toJSON(),
        type: candidateType,
        spec_node_id: `${layerName}.${candidateType}`,
        attributes: newAttributes ?? elem.attributes,
      });
      const schemaValidator = new SchemaValidator();
      const tempLayer = new Layer(layerName);
      tempLayer.addElement(tempElem);
      const attrValidation = await schemaValidator.validateLayer(tempLayer);
      // An element already of a type the spec no longer defines (no type change requested):
      // its attributes have no type schema to fail, so let the update through and say how to
      // retype it, rather than refusing with a spec_type hint that cannot work.
      const undefinedType = !isValidNodeType(layerName, candidateType);
      const blocking = undefinedType
        ? attrValidation.errors.filter((e) => e.location !== "/type")
        : attrValidation.errors;
      if (undefinedType) {
        const { message, hint } = undefinedTypeWarning(
          "mcp",
          layerName,
          args.id,
          candidateType,
          suggestNodeTypes(layerName, candidateType)
        );
        warnings.push(`${message}. ${hint}`);
      }
      if (blocking.length > 0) {
        const errorMessages = blocking.map((e) => `  ${e.message}`).join("\n");
        // attributes replaces them all: say which the element has that this one drops, and the merge that keeps them (#1589)
        const dropped = args.attributes ? Object.keys(elem.attributes ?? {}).filter((key) => !(key in args.attributes!)) : [];
        throw new CLIError(`Updated attributes fail schema validation:\n${errorMessages}`, ErrorCategory.USER, [
          ...(dropped.length > 0
            ? [
                `attributes replaces all of the element's attributes, so ${dropped.join(", ")} would be dropped: ` +
                  "use attributePatch to change only the keys you name (null removes one)",
              ]
            : []),
          ...(undefinedType ? warnings : [schemaLookupHint("mcp", layerName, candidateType)]),
        ]);
      }
    }

    if (resolvedNewType) {
      elem.type = resolvedNewType;
      after.type = resolvedNewType;
      elem.spec_node_id = `${layerName}.${resolvedNewType}`;
      after.spec_node_id = `${layerName}.${resolvedNewType}`;
    }

    if (args.name) {
      elem.name = args.name;
      after.name = args.name;
    }

    if (args.description !== undefined) {
      elem.description = args.description || undefined;
      after.description = args.description || undefined;
    }

    if (newAttributes) {
      // attributes replaces them all: name the ones the element had that this left out (#1808)
      if (args.attributes) attributesDropped = Object.keys(elem.attributes ?? {}).filter((key) => !(key in newAttributes));
      elem.attributes = newAttributes;
      after.attributes = newAttributes;
    }

    if (args.clearSourceReference) {
      elem.setSourceReference(undefined);
      setStagedSourceReference(after, undefined);
    } else if (locationChange) {
      elem.setSourceReference(locationChange.reference);
      setStagedSourceReference(after, locationChange.reference);
    } else if (source.options.sourceProvenance) {
      const newRef = buildSourceReference(source.options, currentSource);
      if (newRef) {
        elem.setSourceReference(newRef);
        setStagedSourceReference(after, newRef);
      }
    }

    layer.updateElement(elem);
  }, { restated });

  let renamed: RenameOutcome | undefined;
  if (rename) {
    renamed = await renameElementId(model, layerName, element, rename);
    if (renamed.keptFromBase.length > 0) {
      warnings.push(
        `${renamed.to} takes the base's value of ${renamed.keptFromBase.join(", ")}, which is not the one this changeset deleted: ` +
          "right for a rename undone; to land another value, send it in a call after this one (model_update)"
      );
    }
    if (renamed.mentions.length > 0) {
      warnings.push(
        `${renamed.mentions.join(", ")}${renamed.mentions.length >= 10 ? " and maybe more" : ""} mention${renamed.mentions.length === 1 ? "s" : ""} ` +
          `${renamed.from} in their attributes: check them, they were not rewritten`
      );
    }
  }

  // A name changed and the id left as it was: it no longer matches (#1594).
  if (!rename && args.name && !restUnchanged) {
    const derived = deriveElementId(layerName, idTypeSegment(layerName, element.path || element.id, element.type), args.name);
    if (derived.slug && derived.id !== (element.path || element.id)) {
      warnings.push(`The id ${element.path || element.id} no longer matches the name: renameId: true (or newId: ${derived.id}) renames it, with its relationships`);
    }
  }

  const resolved = mutationHandler.getRebasedFields();
  if (resolved.length > 0) warnings.push(resolvedWarning(resolved));

  // A rename with nothing else to change runs no mutation of its own.
  const changeset = renamed ? renamed.changeset : mutationHandler.stagedInto();

  return {
    status: changeset ? "staged" : "updated",
    changeset: changeset?.name,
    id: renamed ? renamed.to : args.id,
    ...(renamed ? { renamedFrom: renamed.from, relationshipsMoved: renamed.relationships } : {}),
    ...(renamed?.restored ? { restored: true as const } : {}),
    layer: layerName,
    changedFields: [...(renamed ? ["id"] : []), ...mutationHandler.getChangedFields()],
    // The changeset adds this element: the update was folded into that add (no separate change).
    ...(mutationHandler.wasFoldedIntoAdd() && !renamed?.restored ? { foldedIntoAdd: true as const } : {}),
    // The changeset already updates this element: the update was folded into that one (#2053).
    ...(mutationHandler.wasFoldedIntoUpdate() ? { foldedIntoUpdate: true as const } : {}),
    ...(resolved.length > 0 ? { resolvedConflicts: resolved } : {}),
    ...(attributesDropped.length > 0
      ? {
          attributesDropped,
          note: "attributes replaces all of an element's attributes; use attributePatch to change some and keep the rest",
        }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export const modelUpdateTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_update",
  description:
    "Update an existing element's name, description, type, attributes, or source reference. descriptionPatch changes " +
    "part of a description ({oldText, newText} or {append}) without resending it. attributes replaces " +
    "all attributes; attributePatch changes only the keys it names (null removes one). newId renames the id " +
    "(after a name change), moving the element's relationships with it; renameId: true with name does that to the " +
    "id the new name derives, in one call. sourceFile replaces the " +
    "element's source locations (a file it already has keeps its symbols); addSourceLocation and removeSourceLocation add or remove one, beside it when sent with " +
    "sourceFile. Sending a field again whole (not descriptionPatch or a location added or removed) that a staged update " +
    "and the base both changed settles that landing conflict: the value sent lands over the base's (resolvedConflicts), as does a value set back to the one the plan first found. Send one (id and its " +
    "fields) or many (updates: [{id, ...}, ...], or file for a large list). An update the element already matches " +
    "is unchanged, and nothing is written. The items that need attention are invalid (with the reason), no-op, or " +
    "applied with a warning. " +
    BATCH_RESULT_DESCRIPTION +
    " With detail: \"full\" each item has its changedFields. Invalid items are skipped; the rest are still applied.",
  inputSchema,
  writes: () => true,
  handler: modelUpdateHandler,
};
