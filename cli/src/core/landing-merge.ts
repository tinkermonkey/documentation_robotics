/**
 * Landing a staged update on an element the base edited after the plan was staged (#2072).
 *
 * A staged update records the element as the plan found it (`before`) and as the plan leaves it
 * (`after`). When the base has edited the element since, copying `after` over it would silently
 * delete the other edit. The landing merges instead, three-way and field by field: `before` is the
 * common ancestor, `after` the plan's side, the base element now the other side.
 *
 * - A field only the plan changed takes the plan's value.
 * - A field only the base changed keeps the base's value.
 * - A field both sides changed to different values is a conflict: the landing is refused, naming it.
 *
 * What counts as a field: each top-level key of the element (name, description, type, source
 * reference, accepted gaps, references, relationships, ...), and each key of `attributes` on its
 * own, so two edits to different attributes both land. A value below that (an attribute's nested
 * object, the list of source locations, an array) is one field: compared whole, replaced whole.
 * Two edits to different locations of one source reference conflict, though they could merge:
 * merging inside values would need a rule for every shape, and a wrong merge is worse than a
 * refusal that names the field.
 *
 * `metadata` is never a field: the landing stamps it (`updated_at`, `version`) from the base's own.
 * A staged update that records no `before` has nothing to merge against and lands whole, as it
 * always did; so does one the base did not edit.
 */

import { canonicalStagedSnapshot, readStagedSourceReference, setStagedSourceReference } from "./staged-source-reference.js";
import type { Change, StagedChange } from "./changeset.js";

/** A staged change, numbered or not: the plan's order is the sequence number when it has one, else the list's. */
type Staged = Change & Partial<Pick<StagedChange, "sequenceNumber">>;

/** Keys of an element record that are not content: never compared, never merged. */
const NOT_FIELDS = new Set(["metadata", "layer", "filePath", "rawData", "semanticId", "sourceReference"]);

const ATTRIBUTE_PREFIX = "attributes.";
const SOURCE_REFERENCE = "source_reference";

/** An element's fields by name: `attributes.<key>` for an attribute, the record's own key otherwise. */
export type Fields = Map<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stable(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

/** A field with nothing in it: how a serialized element writes "not set" (toJSON leaves these out). */
function isAbsent(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}

export function sameField(a: unknown, b: unknown): boolean {
  if (isAbsent(a) || isAbsent(b)) return isAbsent(a) && isAbsent(b);
  return stable(a) === stable(b);
}

/** The fields of an element record (an element's `toJSON`, or a staged change's `before` or `after`). */
export function fieldsOf(record: Record<string, unknown>): Fields {
  const fields: Fields = new Map();
  const reference = readStagedSourceReference(record);
  if (reference.value) fields.set(SOURCE_REFERENCE, reference.value);
  for (const [key, value] of Object.entries(record)) {
    if (NOT_FIELDS.has(key) || key === SOURCE_REFERENCE) continue;
    if (key === "attributes" && isPlainObject(value)) {
      for (const [attribute, attributeValue] of Object.entries(value)) fields.set(ATTRIBUTE_PREFIX + attribute, attributeValue);
      continue;
    }
    fields.set(key, value);
  }
  return fields;
}

/** What a three-way merge of one staged update onto the element as the base has it decided. */
export interface FieldMerge {
  /** Fields only the plan changed: the plan's value lands. */
  plan: string[];
  /** Fields only the base changed: the base's value stays. */
  base: string[];
  /** Fields both sides changed to different values: the landing is refused. */
  conflicts: string[];
}

/** Three-way merge, by field. `edited` is whether the base differs from `before` in any field at all. */
export function mergeFields(before: Fields, after: Fields, base: Fields): FieldMerge & { edited: boolean } {
  const merge: FieldMerge & { edited: boolean } = { plan: [], base: [], conflicts: [], edited: false };
  const names = new Set([...before.keys(), ...after.keys(), ...base.keys()]);
  for (const name of [...names].sort()) {
    const planChanged = !sameField(before.get(name), after.get(name));
    const baseChanged = !sameField(before.get(name), base.get(name));
    if (baseChanged) merge.edited = true;
    if (!baseChanged) {
      if (planChanged) merge.plan.push(name);
    } else if (!planChanged) {
      merge.base.push(name);
    } else if (!sameField(base.get(name), after.get(name))) {
      merge.conflicts.push(name);
    }
    // Both changed it to the same value: nothing to land, nothing to refuse.
  }
  return merge;
}

/** What `mergeStagedUpdate` decided for one staged update, and how to land it. */
export interface StagedUpdateMerge extends FieldMerge {
  /** The base edited the element after the plan found it. False: land the snapshot whole, as always. */
  edited: boolean;
  /**
   * For an edited element with no conflict: the snapshot to assign over the element, with the base's
   * fields left out (so they stay) and `attributes` merged. Absent when nothing was edited or a
   * field conflicts.
   */
  data?: Record<string, unknown>;
  /** The source reference is the base's to keep: do not set it from the plan. */
  keepSourceReference: boolean;
}

/**
 * Merges a staged update onto the element as the base has it now. `before` is what the update was
 * staged on, `after` what it leaves, `base` the element's `toJSON()` now; `data` is `after` in the
 * canonical shape the landing assigns (see `canonicalStagedSnapshot`).
 */
export function mergeStagedUpdate(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  data: Record<string, unknown>,
  base: Record<string, unknown>
): StagedUpdateMerge {
  const beforeFields = fieldsOf(before);
  const afterFields = fieldsOf(after);
  // A snapshot that says nothing about the source reference leaves the element's own.
  if (!readStagedSourceReference(after).present) {
    if (beforeFields.has(SOURCE_REFERENCE)) afterFields.set(SOURCE_REFERENCE, beforeFields.get(SOURCE_REFERENCE));
    else afterFields.delete(SOURCE_REFERENCE);
  }
  const baseFields = fieldsOf(base);
  const merge = mergeFields(beforeFields, afterFields, baseFields);
  const result: StagedUpdateMerge = {
    plan: merge.plan,
    base: merge.base,
    conflicts: merge.conflicts,
    edited: merge.edited,
    keepSourceReference: merge.base.includes(SOURCE_REFERENCE),
  };
  if (!merge.edited || merge.conflicts.length > 0) return result;

  const merged: Record<string, unknown> = { ...data };
  for (const name of merge.base) {
    if (!name.startsWith(ATTRIBUTE_PREFIX) && name !== SOURCE_REFERENCE) delete merged[name];
  }
  // The base's source reference stays: leave it out of what is assigned (the caller skips setting it).
  delete merged[SOURCE_REFERENCE];
  const attributes: Record<string, unknown> = isPlainObject(base.attributes) ? { ...base.attributes } : {};
  for (const name of merge.plan) {
    if (!name.startsWith(ATTRIBUTE_PREFIX)) continue;
    const key = name.slice(ATTRIBUTE_PREFIX.length);
    const value = afterFields.get(name);
    if (isAbsent(value)) delete attributes[key];
    else attributes[key] = value;
  }
  merged.attributes = attributes;
  result.data = merged;
  return result;
}

/** A field sent again on a staged update that conflicted with the base: now read as changed from the base's value. */
export interface RebasedField {
  field: string;
  /** What the base has, which the value sent lands over. */
  base: unknown;
}

/** The fields an update sends, as `rebaseRestated` asks about them. `attributes` sent whole restates every attribute. */
export function restatedFields(sent: {
  name?: boolean;
  description?: boolean;
  type?: boolean;
  attributes?: "all" | readonly string[];
  sourceReference?: boolean;
}): (field: string) => boolean {
  const own: Record<string, boolean | undefined> = {
    name: sent.name,
    description: sent.description,
    type: sent.type,
    spec_node_id: sent.type,
    [SOURCE_REFERENCE]: sent.sourceReference,
  };
  return (field) =>
    field.startsWith(ATTRIBUTE_PREFIX)
      ? sent.attributes === "all" || (sent.attributes?.includes(field.slice(ATTRIBUTE_PREFIX.length)) ?? false)
      : own[field] === true;
}

/** What an update that settled a conflict says, so the base's value it lands over is not replaced unread. */
export function resolvedWarning(resolved: ReadonlyArray<RebasedField>): string {
  return (
    `The base had also changed ${resolved.map(({ field }) => `'${field}'`).join(", ")}: the value sent now lands over the base's ` +
    "(resolvedConflicts has what the base holds)"
  );
}

/**
 * A staged update keeps the `before` it was first staged on, so a field both the plan and the base
 * changed stays a conflict whatever value is sent for it later (#2711). Sending the field again is the
 * answer to that conflict: the fields named by `restated` that stood in conflict take the base's
 * present value as their `before`, so the value sent is the only change to them, even when it is the
 * one `before` had. Every other field keeps its `before`, so the plan's other changes still land and
 * the base's other edits still stay. A field that wasn't in conflict yet is left to the landing to
 * refuse: its value may have been written without seeing the base's.
 *
 * `earlier` is what the staged update left before this call, `after` what it leaves now, `base` the
 * element's `toJSON()` in the base now. A conflicting field sent as the base has it takes the new
 * `before` too, so a later value for it is read against that; `rebased` lists only the fields whose
 * value lands over the base's.
 */
export function rebaseRestated(
  before: Record<string, unknown>,
  earlier: Record<string, unknown>,
  after: Record<string, unknown>,
  base: Record<string, unknown>,
  restated: (field: string) => boolean
): { before: Record<string, unknown>; rebased: RebasedField[] } {
  const { conflicts } = mergeStagedUpdate(before, earlier, canonicalStagedSnapshot(earlier).data, base);
  const baseFields = fieldsOf(base);
  const sent = fieldsOf(after);
  const settled = conflicts.filter(restated);
  const rebased = settled
    .filter((field) => !sameField(baseFields.get(field), sent.get(field)))
    .map((field) => ({ field, base: baseFields.get(field) ?? null }));
  if (settled.length === 0) return { before, rebased };

  const next: Record<string, unknown> = { ...before };
  const attributes: Record<string, unknown> = isPlainObject(before.attributes) ? { ...before.attributes } : {};
  for (const field of settled) {
    if (field.startsWith(ATTRIBUTE_PREFIX)) {
      const key = field.slice(ATTRIBUTE_PREFIX.length);
      if (baseFields.has(field)) attributes[key] = baseFields.get(field);
      else delete attributes[key];
      next.attributes = attributes;
    } else if (field === SOURCE_REFERENCE) {
      setStagedSourceReference(next, readStagedSourceReference(base).value);
    } else if (baseFields.has(field)) {
      next[field] = baseFields.get(field);
    } else {
      delete next[field];
    }
  }
  return { before: next, rebased };
}

/** One staged update that lands on an element the base edited. */
export interface LandingMerge extends FieldMerge {
  elementId: string;
  layer: string;
  /** The changeset's sequence number for the update. */
  sequence?: number;
}

/**
 * Reads, before anything is written, what landing the plan's updates does to the elements the base
 * edited since: for each, the fields that land from the plan, the fields that stay the base's, and
 * the fields both changed. A conflict refuses the landing. Several updates to one element are read
 * in order, each against the element as the one before leaves it.
 *
 * `baseElement` returns an element's `toJSON()` as the base has it now, or undefined when it has
 * none (it was removed in the base, or the plan adds it): neither is a field edit.
 */
export function landingMerges(
  changes: ReadonlyArray<Staged>,
  baseElement: (layer: string, elementId: string) => Record<string, unknown> | undefined
): LandingMerge[] {
  const merges: LandingMerge[] = [];
  const current = new Map<string, Record<string, unknown> | undefined>();
  const ordered = changes
    .map((change, index) => ({ change, index }))
    .sort((a, b) => (a.change.sequenceNumber ?? a.index) - (b.change.sequenceNumber ?? b.index));
  for (const { change } of ordered) {
    if (change.type === "add" || change.type === "delete") {
      if (change.type === "add") {
        // An add the base already has is skipped when it lands (`already-in-base`), so a later update
        // merges against the base's element; an add of a new element has nothing to merge against.
        const key = `${change.layerName}\u0000${change.elementId}`;
        if (baseElement(change.layerName, change.elementId)) current.delete(key);
        else current.set(key, undefined);
      }
      continue;
    }
    if (change.type !== "update" || !change.after) continue;
    const key = `${change.layerName}\u0000${change.elementId}`;
    const stagedBefore = isPlainObject(change.before) ? change.before : undefined;
    const now = current.has(key) ? current.get(key) : baseElement(change.layerName, change.elementId);
    if (!stagedBefore || !now) {
      current.set(key, undefined);
      continue;
    }
    const after = change.after as Record<string, unknown>;
    const merge = mergeStagedUpdate(stagedBefore, after, canonicalStagedSnapshot(after).data, now);
    if (merge.edited) {
      merges.push({
        elementId: change.elementId,
        layer: change.layerName,
        ...(change.sequenceNumber !== undefined ? { sequence: change.sequenceNumber } : {}),
        plan: merge.plan,
        base: merge.base,
        conflicts: merge.conflicts,
      });
    }
    // The element as this update leaves it, for the next update of the same element to be read against.
    const left: Record<string, unknown> = { ...now, ...(merge.data ?? after) };
    if (merge.keepSourceReference) {
      if (now[SOURCE_REFERENCE] !== undefined) left[SOURCE_REFERENCE] = now[SOURCE_REFERENCE];
    } else if (readStagedSourceReference(after).present) {
      const reference = readStagedSourceReference(after).value;
      if (reference) left[SOURCE_REFERENCE] = reference;
      else delete left[SOURCE_REFERENCE];
    }
    current.set(key, left);
  }
  return merges;
}

/** The merges that conflict: what a landing refuses on. */
export function landingConflicts(merges: ReadonlyArray<LandingMerge>): LandingMerge[] {
  return merges.filter((merge) => merge.conflicts.length > 0);
}

/** Which of the element's fields conflict, as a sentence's list: `name, attributes.owner`. */
function fieldList(fields: string[]): string {
  return fields.map((field) => `'${field}'`).join(", ");
}

/** What a refused landing says: each element and the fields both sides changed, and how to settle it. */
export function conflictMessage(conflicts: ReadonlyArray<LandingMerge>): string {
  const lines = conflicts.map(
    (c) => `  - ${c.elementId}: ${fieldList(c.conflicts)} ${c.conflicts.length === 1 ? "was" : "were"} changed by the plan and by the base`
  );
  return (
    `The base edited ${conflicts.length === 1 ? "an element" : `${conflicts.length} elements`} after the plan changed ` +
    `${conflicts.length === 1 ? "it" : "them"}, and both changed the same field:\n${lines.join("\n")}\n` +
    "Nothing was landed. Read each element as the base has it now (model_show with base: true), then send each named field again " +
    "whole (model_update; dr update) with the value that should stand, the plan's own included: a field sent again is read as changed from the " +
    "base's present value. Whole means description, not descriptionPatch, and for a source reference sourceFile or clearSourceReference " +
    "(add further locations after). sourceFile keeps the symbols and repository the plan has for that file: send clearSourceReference " +
    "first to send the reference exactly. The fields only one side changed need nothing. A field those calls can't set (accepted_gaps, references) " +
    "needs changeset_unstage of the element's change, and the change made again."
  );
}

/** Refused: a landing whose staged updates and the base's edits conflict. Nothing has been written. */
export class LandingConflictError extends Error {
  constructor(readonly conflicts: ReadonlyArray<LandingMerge>) {
    super(conflictMessage(conflicts));
    this.name = "LandingConflictError";
  }
}

/** The overlapping elements of a drift description that conflict, as the merges a refusal names. */
export function conflictsOfOverlaps(
  elements: ReadonlyArray<{ id: string; merge?: FieldMerge }>
): LandingMerge[] {
  return elements
    .filter((entry) => entry.merge && entry.merge.conflicts.length > 0)
    .map((entry) => ({ elementId: entry.id, layer: entry.id.split(".")[0], ...entry.merge! }));
}

/** What a landing keeps from the base when it merges: one line per element, for the summaries. */
export function mergeSummary(merge: LandingMerge): string {
  const parts: string[] = [];
  if (merge.plan.length > 0) parts.push(`the plan's ${fieldList(merge.plan)} land`);
  if (merge.base.length > 0) parts.push(`the base's ${fieldList(merge.base)} stay`);
  return parts.length > 0 ? parts.join(", ") : "the plan changes nothing the base did not already";
}

/**
 * Reads what landing the changeset's updates does to the elements the base edited (`landingMerges`),
 * from the base model as it is now. Writes nothing.
 */
export async function readLandingMerges(
  model: { getBaseLayer(name: string): Promise<{ getElement(id: string): { toJSON(): unknown } | undefined } | undefined> },
  changeset: { changes: ReadonlyArray<Staged> }
): Promise<LandingMerge[]> {
  const updated = changeset.changes.filter((change) => change.type === "update" && change.after && isPlainObject(change.before));
  if (updated.length === 0) return [];
  const layers = new Map<string, Awaited<ReturnType<typeof model.getBaseLayer>>>();
  for (const name of new Set(updated.map((change) => change.layerName))) layers.set(name, await model.getBaseLayer(name));
  return landingMerges(changeset.changes, (layer, elementId) => {
    const element = layers.get(layer)?.getElement(elementId);
    return element ? (element.toJSON() as Record<string, unknown>) : undefined;
  });
}
