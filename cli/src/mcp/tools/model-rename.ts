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
 *
 * Renaming to an id the changeset has deleted, which is what undoing a rename does (#2563), restores
 * that element instead: its delete and the deletes of its relationships are unstaged, and it keeps
 * its stored id. Only what really differs from the model stays staged, as an update. When another
 * element takes the id, the update replaces the one there (`takerOf`, #2775).
 */

import { ChangesetGraph } from "../../core/changeset-graph.js";
import { changedFields } from "../../core/changeset-summary.js";
import type { Changeset, StagedChange } from "../../core/changeset.js";
import { Element } from "../../core/element.js";
import { endReader, hasEndsAt, type LinkEnds, linkEnds, rowsOfLink } from "../../core/link-ends.js";
import type { StagedKey } from "../../core/staged-changeset-storage.js";
import { asItLands, landedId, createdAt, fieldsOf, isElementRecord, landingConflicts, mergeStagedChange, takeFields, readLandingMerges, unsentFields, isUnclear, UNCLEAR_HINT, takerOf } from "../../core/landing-merge.js";
import { Layer } from "../../core/layer.js";
import type { Model } from "../../core/model.js";
import { MutationHandler } from "../../core/mutation-handler.js";
import { elementIdentifiers, type Relationship } from "../../core/relationships.js";
import { madeInBase, stableJson, stagedRelationshipKeys, withoutOutdated } from "../../core/relationship-staging.js";
import { readStagedSourceReference, setStagedSourceReference } from "../../core/staged-source-reference.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { generateUUID } from "../../utils/id-generator.js";
import { SchemaValidator } from "../../validators/schema-validator.js";
import { previewChangeset } from "./relationship-tools.js";

/** What a rename did. */
export interface RenameOutcome {
  from: string;
  to: string;
  /** The changeset the rename was staged into; null when it was written to the model. */
  changeset: Changeset | null;
  /** Relationships the element had, each moved to the new id. */
  relationships: number;
  /** The new id was one the changeset deleted: that element is restored, not deleted and added. */
  restored?: true;
  /** Fields of a restored element that take the base's value, which isn't the one the changeset deleted (#2771). */
  keptFromBase: string[];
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
 * The update that turns the model's element into `renamed`, or nothing when they say the same (a
 * rename undone with nothing else changed). `renamed` takes the model element's stored id. `before`
 * is the element as the changeset found it, so what the base changed since stays (#2732). When another
 * element takes the id, `madeOn` is that one as the plan found it, and the update is staged even when the
 * two read alike: it says the element is replaced, so none of the base's edits land on it (#2771, #2775).
 */
function restoringUpdate(base: Element, before: Record<string, unknown>, renamed: Element, layerName: string, madeOn?: Record<string, unknown>): Array<Omit<StagedChange, "sequenceNumber">> {
  const after = {
    ...(renamed.toJSON() as unknown as Record<string, unknown>),
    id: base.id,
  };
  // The rename's own timestamp is not a change.
  if (!madeOn && changedFields(before, after).every((field) => field === "metadata.updated_at")) return [];
  // A snapshot that says nothing about the source reference keeps the model's at landing.
  if (readStagedSourceReference(before).value && !("source_reference" in after)) setStagedSourceReference(after, undefined);
  return [{ type: "update", elementId: base.path || base.id, layerName, before, after, ...(madeOn ? { madeOn } : {}) }];
}

/**
 * The element whose content the changeset holds under an id, as the plan found it: what a rename recorded
 * (`madeOn`), else the model's own element there (`base`, which `held` edits), with the values the base
 * gave it since: the view the rename copies has them, and they are no change of the plan's. Undefined when the
 * changeset can't say: an add with none is an element the plan makes, or one an older version renamed, and
 * an update whose two sides were created at different times is an older version's, of an element that took the id.
 */
function sourceOf(held: StagedChange | undefined, base: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!held) return base;
  const landing = asItLands(held, base);
  if (landing.type !== "update") return landing.madeOn;
  if (takerOf(landing)) return takerOf(landing);
  const found = isElementRecord(landing.before) ? landing.before : base;
  const made = createdAt(landing.after);
  if (made !== undefined && made !== createdAt(found)) return undefined;
  if (!found || !base || found === base) return found;
  return takeFields(found, fieldsOf(base), mergeStagedChange(landing, base).base);
}

/**
 * Refuses to rename an element with a field both the changeset and the base changed: the rename stages
 * a new element, which has no base to conflict with, so the changeset's value would land unsaid (#2732). A move the
 * base is in the way of is settled by moving on, unless the element shown at the id is the base's (`showsBase`): the
 * rename would give the plan's element the content of that one (#2866).
 */
async function assertNoConflict(base: Parameters<typeof readLandingMerges>[0], active: Changeset, ids: ReadonlySet<string>, id: string, newId: string, showsBase: boolean): Promise<void> {
  const conflicts = landingConflicts(await readLandingMerges(base, active)).filter((c) => ids.has(c.elementId) && (!c.moves || showsBase));
  if (conflicts.length === 0) return;
  const fields = [...new Set(conflicts.flatMap((c) => c.conflicts))];
  throw new CLIError(
    `${id} was not renamed: ${conflicts.find(isUnclear)?.unclear ?? `the changeset and the base both changed ${fields.map((f) => `'${f}'`).join(", ")}`}. ` +
      "Anything else this call set is staged.",
    ErrorCategory.USER,
    conflicts.every(isUnclear) ? [`First ${UNCLEAR_HINT}.`] : [
      `Read the base's value (model_show with base: true; changeset_show, when a changeset this one depends on changed it), send the value that should stand again whole (model_update), then send newId: "${newId}".${unsentFields(fields)}`,
    ]
  );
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
  // A link the base has made since to an element the plan deletes goes with that one, and one it has made at this id to the
  // element the plan replaced is not this element's to take along (#2866).
  const deleted = (id: string) => graph.getElement(id)?.status === "deleted";
  const atOldId = graph.relationships().filter((rel) => rel.status !== "deleted" && !graph.isOfAnother(rel) && (rel.source === oldId || rel.target === oldId) && !deleted(rel.source === oldId ? rel.target : rel.source));
  const inBaseToo = madeInBase(graph, active ?? previewChangeset());
  const touching = active ? withoutOutdated(graph, active, atOldId, inBaseToo) : atOldId;
  const moved = (end: string) => (end === oldId ? newId : end);
  const mentions = await mentionsOf(model, oldId, element);

  const ids = new Set(elementIdentifiers(element, oldId));
  const own = ((active?.changes ?? []) as StagedChange[]).filter((c) => !c.type.startsWith("relationship-") && ids.has(c.elementId));
  // The element as the changeset holds it. On an id it took, only this has its own metadata: the view
  // shows that of the element whose id it was (#2771).
  const held = own.filter((c) => c.after).at(-1);
  const renamed = new Element({
    ...element.toJSON(),
    // One the plan makes keeps its stored id: a plan that depends on this one edits it by that (#2775).
    id: held?.type === "add" && !held.madeOn ? String(held.after!.id) : generateUUID(),
    path: newId,
    metadata: { ...((held?.after?.metadata as Element["metadata"]) ?? element.metadata ?? {}), updated_at: new Date().toISOString() } as Element["metadata"],
  });
  const row = (rel: (typeof touching)[number], source: string, target: string) => ({
    source,
    target,
    predicate: rel.predicate,
    layer: rel.layer,
    ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
    ...(rel.properties ? { properties: rel.properties } : {}),
  });

  let restored = false;
  let keptFromBase: string[] = [];
  if (active) {
    // The model as the landing will meet it: with the changesets this one depends on landed (#2732).
    const base = await model.getVirtualProjectionEngine().landingBase(model, active);
    await assertNoConflict(base, active, ids, oldId, newId, !!graph.getElement(oldId)?.alreadyInBase);
    const staged = active.changes as StagedChange[];
    const removals: StagedKey[] = own.map((c) => c.elementId);
    const baseLayer = await base.getBaseLayer(layerName);
    const baseElement = baseLayer?.getElement(oldId);
    // The id being taken is one this changeset deleted, by any of its ids: take the delete back.
    const target = baseLayer?.getElement(newId);
    const targetIds = new Set(target ? elementIdentifiers(target, newId) : []);
    const deletion = staged.find((c) => c.type === "delete" && targetIds.has(c.elementId));
    const deletedTarget = deletion ? target : undefined;
    restored = !!deletedTarget;
    if (deletion) removals.push(deletion.elementId);
    const changes: Array<Omit<StagedChange, "sequenceNumber">> = [];
    const baseRecord = baseElement?.toJSON() as unknown as Record<string, unknown> | undefined;
    if (baseRecord) {
      // On an id another element took, the element to delete is the one it replaced, as the plan found it:
      // the view never showed the base's edits to it (#2775).
      // Once the base has the one that took it, that is the element there (#2775).
      const replacing = own.find((c) => takerOf(asItLands(c, baseRecord)) && isElementRecord(c.before));
      changes.push({
        type: "delete",
        elementId: oldId,
        layerName,
        before: replacing?.before ?? baseRecord,
      });
    }
    const source = sourceOf(held, baseRecord);
    const adds: typeof changes = [];
    if (deletedTarget) {
      const now = deletedTarget.toJSON() as unknown as Record<string, unknown>;
      // The element as the plan first found it: an update staged before the delete has it.
      const first = staged.find((c) => (c.type === "update" || c === deletion) && targetIds.has(c.elementId) && isElementRecord(c.before));
      const found = (first && asItLands(first, now).before) ?? now;
      const isAnother = source ? source.id !== found.id && source.id !== deletedTarget.id : createdAt(held?.after) !== createdAt(found);
      if (isAnother) {
        // An element the plan makes is known by the stored id its add gives it; an older version's update has
        // that of the element it replaced, so the one it holds gets its own.
        const from = source ?? (held!.type === "add" ? held!.after! : { ...held!.after!, id: renamed.id });
        adds.push(...restoringUpdate(deletedTarget, found, renamed, layerName, from));
      } else {
        // Back at its id: what the plan found is what it had when the plan moved it, whatever the base did before the delete.
        const left = isElementRecord(source) ? { ...source, path: newId } : found;
        const changed = new Set(changedFields(left, renamed.toJSON() as unknown as Record<string, unknown>));
        keptFromBase = changedFields(left, now).filter((field) => !changed.has(field) && !field.startsWith("metadata"));
        adds.push(...restoringUpdate(deletedTarget, left, renamed, layerName));
      }
    } else {
      adds.push({
        type: "add",
        elementId: newId,
        layerName,
        after: renamed.toJSON() as unknown as Record<string, unknown>,
        ...(source ? { madeOn: source } : {}),
      });
    }
    const baseLinks = base.getBaseRelationships?.() ?? [];
    const pathOf = await endReader(base, baseLinks);
    for (const rel of touching) {
      // Who staged the link goes with it under its new ids: an accepted suggestion doesn't become the agent's own edit.
      let origin: (typeof staged)[number]["origin"];
      // The element at its other end stays the one the link was made on, whatever the base has there by now (#2866).
      let madeOn: LinkEnds | undefined;
      // The plan's own properties go along where the base has the link as the plan found it, only moved (#2866).
      let [found, properties] = [rel.properties, rel.properties];
      if (rel.status === "added" && !rel.alreadyInBase) {
        const own = stagedRelationshipKeys(graph, active, "relationship-add", rel);
        removals.push(...own);
        origin = own[0]?.origin;
        const { source, target } = own[0] ? linkEnds(own[0]) : {};
        madeOn = { ...(source && rel.source !== oldId ? { source } : {}), ...(target && rel.target !== oldId ? { target } : {}) };
      } else {
        const source = rel.raw?.source ?? rel.source;
        const target = rel.raw?.target ?? rel.target;
        const made = inBaseToo(rel);
        removals.push(...made.staged);
        if (made.properties) [found, properties] = [made.properties.found, made.properties.given];
        changes.push({
          type: "relationship-delete",
          elementId: `${source}::${rel.predicate}::${target}`,
          layerName: rel.layer,
          before: row({ ...rel, properties: found }, source, target),
        });
      }
      const after = row({ ...rel, properties }, moved(rel.source), moved(rel.target));
      // A relationship the changeset removes and this puts back as it was: unstage the removal.
      // One of the element that had the id before is that element's, and stays (#2866).
      const ends = graph.linkEnds(rel);
      const removed = stagedRelationshipKeys(graph, active, "relationship-delete", after, ends).filter(
        (c) => stableJson((c.before as { properties?: unknown } | undefined)?.properties ?? null) === stableJson(properties ?? null)
      );
      if (removed.length > 0) {
        removals.push(...removed);
        // The base may have moved the link away since, with its element: then there is none there to come back. One the base
        // has removed from the elements it still has there stays removed.
        if (rowsOfLink(baseLinks, after, pathOf).length > 0 || (await hasEndsAt(base, ends, after))) continue;
      }
      adds.push({
        type: "relationship-add",
        elementId: `${after.source}::${after.predicate}::${after.target}`,
        layerName: rel.layer,
        after: { ...after, category: "structural" },
        ...(origin ? { origin } : {}),
        ...(madeOn ? { madeOn: { ...madeOn } } : {}),
      });
    }
    await manager.stageMany(active.id!, [...changes, ...adds], [], removals);
  } else {
    const layer = (await model.getLayer(layerName))!;
    await new MutationHandler(model, newId, layerName).executeAdd(renamed, (e) => {
      layer.addElement(e);
    });
    const own = landedId(element.toJSON() as unknown as Record<string, unknown>, newId);
    await new MutationHandler(model, oldId, layerName).executeDelete(element);
    // As a landed rename does: the element keeps its own stored id (#2775).
    (await model.getLayer(layerName))!.settleStoredIds(new Map([[newId, [own]]]));
    await model.saveLayer(layerName);
    for (const rel of touching) {
      model.relationships.add({ ...row(rel, moved(rel.source), moved(rel.target)), category: "structural" } as unknown as Relationship);
    }
    if (touching.length > 0) {
      await model.saveRelationships();
      await model.saveManifest();
    }
  }
  return { from: oldId, to: newId, changeset: active, relationships: touching.length, ...(restored ? { restored: true as const } : {}), keptFromBase, mentions };
}
