/**
 * The view of the model a read tool validates and measures: the base model, or the base with the
 * active changeset projected onto it.
 *
 * `loadModel()` returns a Model whose `relationships` already include the active changeset's
 * staged adds and deletes, while its `layers` map holds the base elements (the projected ones come
 * from `getLayer()`). Code that reads `layers` and `relationships` together, as the validators do,
 * sees staged relationships between elements that are not there yet and reports each as an error
 * (#1214). Every tool that validates goes through {@link modelView} and {@link validateView}, so
 * they agree on what is valid and say which view they looked at.
 */

import type { Model } from "../../core/model.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { addModelWarnings } from "../../validators/model-warnings.js";
import type { ValidationResult } from "../../validators/types.js";
import { ValidationFormatter } from "../../validators/validation-formatter.js";
import { Validator } from "../../validators/validator.js";

/** Which model a result describes. */
export type ModelViewName =
  | { model: "base"; note?: string }
  | { model: "changeset"; changeset: { id: string; name: string }; note: string };

export interface ModelView {
  /** Layers and relationships as the view has them. Read-only: a projection is saved nowhere. */
  model: Model;
  view: ModelViewName;
}

/**
 * The model as the active changeset leaves it, or the base model when none is active. With
 * `changesetId` it is the model as that staged changeset leaves it, active or not (a changeset that
 * already landed is in the base, so the base model is the view).
 *
 * `Validator` is typed to accept `Model`, but a projected changeset is a `ProjectedModel`
 * (manifest, layers and relationships only). The pipeline reads `rootPath` for telemetry alone, so
 * it is carried over explicitly, as `dr validate` does (commands/validate.ts).
 */
export async function modelView(model: Model, changesetId?: string, options: { base?: boolean } = {}): Promise<ModelView> {
  if (options.base) {
    if (changesetId) throw new CLIError('Pass either "base" or "changeset", not both', ErrorCategory.USER);
    const read = baseRead(model, true);
    return { model: read.model, view: read.view! };
  }
  const staging = new StagingAreaManager(model.rootPath, model);
  const named = changesetId ? await staging.resolve(changesetId) : undefined;
  if (changesetId && !named) throw new Error(`Changeset ${changesetId} not found`);
  const target = named ?? undefined;
  const id = target ? (target.status === "staged" ? target.id : undefined) : model.getActiveChangesetId();
  if (!id) return { model, view: { model: "base" } };
  const projected = await model.getVirtualProjectionEngine().projectModel(model, id);
  const changeset = target ?? (await staging.load(id));
  return {
    model: { ...projected, rootPath: model.rootPath } as unknown as Model,
    view: {
      model: "changeset",
      changeset: { id, name: changeset?.name ?? id },
      note: `The base model with ${target && id !== model.getActiveChangesetId() ? "the named" : "the active"} changeset's staged changes applied.`,
    },
  };
}

/**
 * The model a read answers from. With `base: true`, the committed model, whatever changeset is active
 * (#2069, #2164), and `view` says so, naming the active changeset it leaves out; without it, the model
 * as loaded and no `view` (the read describes its own, as it always did).
 */
export function baseRead(model: Model, base: boolean | undefined): { model: Model; view?: Extract<ModelViewName, { model: "base" }> } {
  if (!base) return { model };
  const active = model.getActiveChangesetId();
  return {
    model: model.asBase(),
    view: {
      model: "base",
      ...(active ? { note: `The committed model only: the active changeset (${active}) is not applied. Leave out base to read the model as it leaves it.` } : {}),
    },
  };
}

/**
 * The validation pipeline over a view, plus the warnings the pipeline does not raise: orphaned
 * elements and, outside the intent layers, elements with no source reference (#1215).
 */
export async function validateView(view: Model, options: { strict?: boolean } = {}): Promise<ValidationResult> {
  const result = await new Validator().validateModel(view);
  addModelWarnings(result, view, { exemptIntentLayers: true, strict: options.strict });
  return result;
}

/** Elements with no relationship and no cross-layer reference, in either direction. */
export function orphanIds(view: Model): string[] {
  return ValidationFormatter.calculateStats(view).orphanedElements;
}

/** Counts of ids (`layer.type.name`) by layer and type. */
export interface LayerTypeCounts {
  layer: string;
  count: number;
  types: Record<string, number>;
}

/** Ids counted by layer and then type, layers in the order first seen, types most common first. */
export function countByLayerAndType(ids: Iterable<string>): LayerTypeCounts[] {
  const layers = new Map<string, Map<string, number>>();
  for (const id of ids) {
    const [layer = "", type = ""] = id.split(".");
    const types = layers.get(layer) ?? new Map<string, number>();
    types.set(type, (types.get(type) ?? 0) + 1);
    layers.set(layer, types);
  }
  return [...layers].map(([layer, types]) => ({
    layer,
    count: [...types.values()].reduce((sum, n) => sum + n, 0),
    types: Object.fromEntries([...types].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
  }));
}
