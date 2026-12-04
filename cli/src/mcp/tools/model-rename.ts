/**
 * Renaming an element's id (`model_update` with `newId`, #1594).
 *
 * An id is `layer.type.kebab-name` and the changeset format keys every change and relationship row
 * by it, so a rename is not an in-place edit. It is done as the manual recipe was: the element is
 * added under the new id with everything it had (attributes, description, source reference,
 * accepted gaps), each relationship it has is moved to the new id, and the old element goes. In a
 * changeset that is staged as a delete and an add plus a delete and an add for each relationship, so
 * the review shows exactly that; an element the changeset itself adds is staged as an add under the
 * new id, with the old add unstaged, and nothing of the old id is left behind.
 */

import { ChangesetGraph } from "../../core/changeset-graph.js";
import type { StagedChange } from "../../core/changeset.js";
import { Element } from "../../core/element.js";
import { Layer } from "../../core/layer.js";
import type { Model } from "../../core/model.js";
import { MutationHandler } from "../../core/mutation-handler.js";
import { elementIdentifiers, type Relationship } from "../../core/relationships.js";
import { stagedRelationshipKeys } from "../../core/relationship-staging.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { generateUUID } from "../../utils/id-generator.js";
import { SchemaValidator } from "../../validators/schema-validator.js";
import { previewChangeset } from "./relationship-tools.js";

/** What a rename did. */
export interface RenameOutcome {
  from: string;
  to: string;
  /** Relationships the element had, each moved to the new id. */
  relationships: number;
  /** Other elements whose attributes mention the old id: not rewritten, for the caller to check. */
  mentions: string[];
}

/** The most elements named in {@link RenameOutcome.mentions}. */
const MENTION_LIMIT = 10;

/** Checks `newId` is a valid id for this element in its layer and type, and not taken; throws a CLIError saying why not. */
export async function checkNewId(model: Model, layerName: string, element: Element, newId: string, type: string = element.type): Promise<void> {
  const prefix = `${layerName}.${type}.`;
  if (!newId.startsWith(prefix) || newId.length === prefix.length) {
    throw new CLIError(`newId must keep the element's layer and type: ${prefix}<new-name>`, ErrorCategory.USER, [
      `Rename ${element.path} to ${prefix}kebab-case-name; a different type is a type change (type), a different layer is a new element`,
    ]);
  }
  const taken = await model.getLayer(layerName).then((layer) => layer?.getElement(newId));
  if (taken) {
    throw new CLIError(`${newId} is already an element`, ErrorCategory.USER, [
      `Pick another id, or delete ${newId} first if ${element.path} is meant to replace it`,
    ]);
  }
  const probe = new Layer(layerName);
  probe.addElement(new Element({ ...element.toJSON(), id: generateUUID(), path: newId }));
  const invalid = (await new SchemaValidator().validateLayer(probe)).errors.filter((e) => e.location === "/path");
  if (invalid.length > 0) {
    throw new CLIError(`${newId} is not a valid element id:\n${invalid.map((e) => `  ${e.message}`).join("\n")}`, ErrorCategory.USER, [
      "An id is lowercase letters, digits and hyphens, and each part starts with a letter",
    ]);
  }
}

/** Other elements whose attributes mention `oldId`, to say they were not rewritten. */
async function mentionsOf(model: Model, oldId: string, own: Element): Promise<string[]> {
  const found: string[] = [];
  for (const layer of model.layers.values()) {
    for (const other of layer.listElements()) {
      if (other === own || other.path === oldId) continue;
      if (JSON.stringify(other.attributes ?? {}).includes(oldId)) found.push(other.path || other.id);
      if (found.length >= MENTION_LIMIT) return found;
    }
  }
  return found;
}

/**
 * Renames `element` to `newId` (already checked with {@link checkNewId}) in the active changeset, or
 * in the model when none is active. `element` is as the caller left it: any other edit of the same
 * call is in it, and goes to the new id with the rest.
 */
export async function renameElementId(model: Model, layerName: string, element: Element, newId: string): Promise<RenameOutcome> {
  const oldId = element.path || element.id;
  const manager = new StagingAreaManager(model.rootPath, model);
  const active = await manager.getWriteTarget();
  const graph = await ChangesetGraph.build(model, active ?? previewChangeset());
  const touching = graph.relationships().filter((rel) => rel.status !== "deleted" && (rel.source === oldId || rel.target === oldId));
  const moved = (end: string) => (end === oldId ? newId : end);
  const mentions = await mentionsOf(model, oldId, element);

  const renamed = new Element({
    ...element.toJSON(),
    id: generateUUID(),
    path: newId,
    metadata: { ...(element.metadata ?? {}), updated_at: new Date().toISOString() } as Element["metadata"],
  });
  const row = (rel: (typeof touching)[number], source: string, target: string) => ({
    source,
    target,
    predicate: rel.predicate,
    layer: rel.layer,
    ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
    ...(rel.properties ? { properties: rel.properties } : {}),
  });

  if (active) {
    const ids = new Set(elementIdentifiers(element, oldId));
    const removals: string[] = (active.changes as StagedChange[])
      .filter((c) => !c.type.startsWith("relationship-") && ids.has(c.elementId))
      .map((c) => c.elementId);
    const baseElement = (await model.getBaseLayer(layerName))?.getElement(oldId);
    const changes: Array<Omit<StagedChange, "sequenceNumber">> = [];
    if (baseElement) {
      changes.push({ type: "delete", elementId: oldId, layerName, before: baseElement.toJSON() as unknown as Record<string, unknown> });
    }
    const adds: typeof changes = [{ type: "add", elementId: newId, layerName, after: renamed.toJSON() as unknown as Record<string, unknown> }];
    for (const rel of touching) {
      if (rel.status === "added" && !rel.alreadyInBase) {
        removals.push(...stagedRelationshipKeys(graph, active, "relationship-add", rel));
      } else {
        const source = rel.raw?.source ?? rel.source;
        const target = rel.raw?.target ?? rel.target;
        changes.push({
          type: "relationship-delete",
          elementId: `${source}::${rel.predicate}::${target}`,
          layerName: rel.layer,
          before: row(rel, source, target),
        });
      }
      const after = row(rel, moved(rel.source), moved(rel.target));
      adds.push({
        type: "relationship-add",
        elementId: `${after.source}::${after.predicate}::${after.target}`,
        layerName: rel.layer,
        after: { ...after, category: "structural" },
      });
    }
    await manager.stageMany(active.id!, [...changes, ...adds], [], removals);
  } else {
    const layer = (await model.getLayer(layerName))!;
    await new MutationHandler(model, newId, layerName).executeAdd(renamed, (e) => {
      layer.addElement(e);
    });
    await new MutationHandler(model, oldId, layerName).executeDelete(element);
    for (const rel of touching) {
      model.relationships.add({ ...row(rel, moved(rel.source), moved(rel.target)), category: "structural" } as unknown as Relationship);
    }
    if (touching.length > 0) {
      await model.saveRelationships();
      await model.saveManifest();
    }
  }
  return { from: oldId, to: newId, relationships: touching.length, mentions };
}
