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
 * - A field both sides changed to different values is a conflict: the landing is refused, naming it,
 *   unless it is asked to keep the base's value for those (`onConflict: "keep-base"`, #2337), as a plan
 *   landing after the slices built from it is. The plan's other fields land all the same.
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
 *
 * An update that gives the element's id to another element (`takerOf`) is not an edit: it lands
 * whole, or is refused where the base has edited the element it replaces (#2775). Once that other
 * element is in the base (a slice of the plan landed it), the update is an edit of it (`elementAt`).
 *
 * Several updates of one element, as an older version stacked them, are read as the one they amount to
 * (`foldStackedUpdates`, #2765).
 *
 * The changeset's view (the projection and the changeset graph) shows the element this merge leaves,
 * so what it shows is what lands (#2732).
 */

import type { BaseIndex } from "./changeset-base-index.js";
import { deterministicUUID, namesShareAnId, sameStoredId, standInId } from "../utils/id-generator.js";
import { readStagedSourceReference, setStagedSourceReference } from "./staged-source-reference.js";
import { foldStackedUpdates } from "./staged-snapshot-fold.js";
import { isAbsent, isPlainObject, sameField, stable } from "./field-values.js";
import { isOtherModels, type LinkedModel, rowOf } from "./link-ends.js";
import { planLinks, type StagedPlan } from "./link-plan.js";
import { type Change, type Changeset, isLinkChange, type StagedChange } from "./changeset.js";
import type { Model } from "./model.js";

/** A staged change, numbered or not: the plan's order is the sequence number when it has one, else the list's. */
type Staged = Change & Partial<Pick<StagedChange, "sequenceNumber">>;

/** Keys of an element record that are not content: never compared, never merged. */
const NOT_FIELDS = new Set(["metadata", "layer", "filePath", "rawData", "semanticId", "sourceReference"]);

const ATTRIBUTE_PREFIX = "attributes.";
const SOURCE_REFERENCE = "source_reference";

/**
 * Fields a snapshot removes by leaving them out, since an element's `toJSON` omits the empty ones. A
 * snapshot that leaves out any other field, the source reference included, says nothing about it.
 */
function removedByOmission(field: string): boolean {
  return field === "description" || field === "accepted_gaps" || field.startsWith(ATTRIBUTE_PREFIX);
}

/** An element's fields by name: `attributes.<key>` for an attribute, the record's own key otherwise. */
export type Fields = Map<string, unknown>;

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

/** Sets one field of an element record, or takes it out when `value` is undefined. */
function writeField(record: Record<string, unknown>, field: string, value: unknown): void {
  if (field === SOURCE_REFERENCE) {
    delete record.sourceReference;
    if (value === undefined) delete record[field];
    else record[field] = value;
    return;
  }
  const target = field.startsWith(ATTRIBUTE_PREFIX) ? { ...(isPlainObject(record.attributes) ? record.attributes : {}) } : record;
  const key = target === record ? field : field.slice(ATTRIBUTE_PREFIX.length);
  if (value === undefined) delete target[key];
  else target[key] = value;
  if (target !== record) record.attributes = target;
}

/** A staged `before` with these fields as `from` has them. */
export function takeFields(before: Record<string, unknown>, from: Fields, fields: readonly string[]): Record<string, unknown> {
  const next = { ...before };
  for (const field of fields) {
    // A snapshot says a reference is not there with an explicit null.
    if (field === SOURCE_REFERENCE) setStagedSourceReference(next, from.get(field) as Parameters<typeof setStagedSourceReference>[1]);
    else writeField(next, field, from.get(field));
  }
  return next;
}

/** Fields that are lists of entries a call adds or takes out one at a time (gap_accept, gap_reopen). */
const ENTRY_LISTS = new Set(["accepted_gaps", "references"]);

function entryKey(field: string, entry: unknown): string {
  if (field !== "accepted_gaps" || !isPlainObject(entry)) return stable(entry);
  return stable([entry.direction, entry.predicate, entry.other_spec_node_id]);
}

/** The base's list with the entries a call added, replaced or took out, so an entry of the base's the call never saw stays. */
function withEntriesOf(field: string, seen: unknown, left: unknown, now: unknown): unknown[] {
  const [before, after, base] = [seen, left, now].map((list) => (Array.isArray(list) ? list : []));
  const had = new Set(before.map(stable));
  const added = after.filter((entry) => !had.has(stable(entry)));
  const kept = new Set(after.map((entry) => entryKey(field, entry)));
  const gone = new Set([...before.map((entry) => entryKey(field, entry)).filter((key) => !kept.has(key)), ...added.map((entry) => entryKey(field, entry))]);
  return [...base.filter((entry) => !gone.has(entryKey(field, entry))), ...added];
}

/**
 * The fields an update set to the value the plan first found (`found`) while the base has another (#2732),
 * with the value to leave: the plan would read as never having changed them. `planned` is the element as the
 * plan had it before the update, `seen` and `left` as the update found and left it, `now` as the landing will meet it.
 *
 * A list of entries is settled by any change: the plan's entries, then the update's, are put on the base's
 * list. The update saw the base's entries too, and stored as the plan's own they would land after the base
 * dropped them.
 */
export function setBackFields(found: Fields, planned: Fields, seen: Fields, left: Fields, now: Fields): Fields {
  const fields: Fields = new Map();
  for (const field of new Set([...seen.keys(), ...left.keys()])) {
    const [was, value] = [found.get(field), left.get(field)];
    if (sameField(seen.get(field), value) || sameField(now.get(field), was)) continue;
    if (ENTRY_LISTS.has(field)) {
      const withPlan = withEntriesOf(field, was, planned.get(field), now.get(field));
      fields.set(field, withEntriesOf(field, seen.get(field), value, withPlan));
    } else if (sameField(value, was)) fields.set(field, value);
  }
  return fields;
}

/** Of the fields that were set, those whose value lands over the base's (for a list, over an entry the base
 * has added or changed, or over its having taken out one the plan first found), with what the base has. */
export function landingOver(found: Fields, set: Fields, now: Fields): RebasedField[] {
  return [...set.keys()]
    .filter((field) => {
      const [base, value] = [now.get(field), set.get(field)];
      if (!ENTRY_LISTS.has(field)) return !sameField(base, value);
      const [had, has, lands] = [found.get(field), base, value].map((list) => (Array.isArray(list) ? list : []));
      const [landing, keys] = [new Set(lands.map(stable)), new Set(has.map((entry) => entryKey(field, entry)))];
      const back = new Set(lands.map((entry) => entryKey(field, entry)).filter((key) => !keys.has(key)));
      const known = new Set(had.map(stable));
      return has.some((entry) => !known.has(stable(entry)) && !landing.has(stable(entry))) || had.some((entry) => back.has(entryKey(field, entry)));
    })
    .sort()
    .map((field) => ({ field, base: now.get(field) ?? null }));
}

/** What names or places an element rather than describes it: an edit there is no value to choose between. */
const IDENTITY = new Set(["id", "path", "layer_id", "spec_node_id"]);

/** What a landing does about a field both the plan and the base changed: refuse (the default), or keep the base's value (#2337). */
export const ON_CONFLICT = ["refuse", "keep-base"] as const;
export type OnConflict = (typeof ON_CONFLICT)[number];

/** A field a landing leaves as the base has it. */
export interface KeptField {
  field: string;
  /** The base's value, which stays; shortened for display, null when the base has none. */
  base: string | null;
  /** The value the plan's staged update holds; shortened, null when none. */
  plan: string | null;
  /** The plan changed it too: it stays the base's because the landing was asked to keep the base (#2337). */
  bothChanged?: true;
}

const EXCERPT_LENGTH = 120;

function excerpt(value: unknown): string | null {
  if (isAbsent(value)) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH - 1)}…` : text;
}

/** What a three-way merge of one staged update onto the element as the base has it decided. */
export interface FieldMerge {
  /** Fields only the plan changed: the plan's value lands. */
  plan: string[];
  /** Fields only the base changed: the base's value stays. */
  base: string[];
  /** Fields both sides changed to different values: the landing is refused. */
  conflicts: string[];
  /** Each field of `base` that describes the element, with the value kept and the one the plan holds (#2732). */
  kept?: KeptField[];
  /** Each field of `conflicts` with both values: what a landing that keeps the base would keep (#2337). */
  conflicting?: KeptField[];
  /**
   * There when the landing is refused because an edit would land on another element than the one it was made to, or
   * be lost with a move, whatever `onConflict` says (#2775): which elements, in words.
   */
  unclear?: string;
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

/** Whether an update's snapshot says nothing about a field, so that it changes nothing about it. `recorded`: it recorded the element it was made on. */
function saysNothingOf(field: string, after: Record<string, unknown>, recorded: boolean): boolean {
  if (field === SOURCE_REFERENCE) return !readStagedSourceReference(after).present;
  if (field.startsWith(ATTRIBUTE_PREFIX)) return !recorded && !isPlainObject(after.attributes);
  return !fieldsOf(after).has(field) && (!recorded || !removedByOmission(field));
}

/** What `mergeStagedUpdate` decided for one staged update, and the element it leaves. */
export interface StagedUpdateMerge extends FieldMerge {
  /** The base edited the element after the plan found it. False: the snapshot lands whole. */
  edited: boolean;
  kept: KeptField[];
  /** The fields both changed that stay the base's because the landing keeps the base: in `base`, not `conflicts`. */
  settled: string[];
  /**
   * The element as the update leaves it: what the landing writes, and what the changeset's view
   * shows. A field in conflict has the plan's value; the landing refuses before it writes it.
   */
  record: Record<string, unknown>;
  /** See `LandingMerge.moves`. */
  moves?: true;
}

/**
 * Merges a staged update onto the element as the base has it now. `before` is what the update was
 * staged on (undefined when it recorded nothing), `after` what it leaves, `base` the element's
 * `toJSON()` now.
 */
export function mergeStagedUpdate(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  base: Record<string, unknown>,
  onConflict: OnConflict = "refuse"
): StagedUpdateMerge {
  const baseFields = fieldsOf(base);
  const afterFields = fieldsOf(after);
  // With no `before` the snapshot is all there is to go by, and it lands whole.
  const beforeFields = before ? fieldsOf(before) : baseFields;
  for (const field of new Set([...beforeFields.keys(), ...afterFields.keys()])) {
    if (!saysNothingOf(field, after, !!before)) continue;
    if (beforeFields.has(field)) afterFields.set(field, beforeFields.get(field));
    else afterFields.delete(field);
  }

  const merge = mergeFields(beforeFields, afterFields, baseFields);
  const settled = onConflict === "keep-base" ? merge.conflicts : [];
  const conflicts = onConflict === "keep-base" ? [] : merge.conflicts;
  const stays = new Set([...merge.base, ...settled]);
  const record: Record<string, unknown> = { ...base };
  for (const field of new Set([...baseFields.keys(), ...afterFields.keys()])) {
    if (!stays.has(field)) writeField(record, field, afterFields.get(field));
  }
  const both = new Set(settled);
  const values = (fields: string[]): KeptField[] =>
    fields
      .filter((field) => !IDENTITY.has(field))
      .map((field) => ({
        field,
        base: excerpt(baseFields.get(field)),
        plan: excerpt(afterFields.get(field)),
        ...(both.has(field) ? { bothChanged: true as const } : {}),
      }));
  return {
    ...merge,
    base: [...stays].sort(),
    conflicts,
    ...(conflicts.length > 0 ? { conflicting: values(conflicts) } : {}),
    kept: values([...stays].sort()),
    settled,
    record,
  };
}

/**
 * A change with the element it was made on written down (`madeOn`): the stored id of the one it adds, edits or deletes, or
 * all of the one it moves, which a rename gives. Every change of an element is staged so, so that nothing has to work out
 * from its name and content which element it is. Only one given with a `madeOn` of undefined stays without: a rename of an
 * element that an older version staged, of which no row says whether the plan makes it.
 *
 * The stored id alone doesn't always say which element the base has: 0.25.0 left those of a swap where they were. The name
 * the element had is in the change too, in `before` or, for an add, in `after`. One that a model file gives no id has one made
 * of its dotted id on every load, so the record has that.
 *
 * An element that an older version's row in the plan (`staged`) brought from another id is shown with the stored id of the
 * one that was there: the record has its own, or there is none where that row can't say which element it brought.
 */
export function withRecord<T extends Omit<Change, "sequenceNumber">>(change: T, staged: ReadonlyArray<Staged> = []): T {
  if (isLinkChange(change) || "madeOn" in change) return change;
  let id = (change.type === "add" ? change.after : recordedBefore(change))?.id;
  if (change.type !== "add" && staged.some((other) => other.elementId === change.elementId && other.type === "update" && !other.madeOn)) {
    const own = staged.filter((other) => !isLinkChange(other));
    if (unclearMoves(own).some((unclear) => unclear.change.elementId === change.elementId)) return change;
    id = movesNamed(own).map((other) => (other.elementId === change.elementId ? takerOf(other)?.id : undefined)).find(Boolean) ?? id;
  }
  return id ? { ...change, madeOn: { id } } : change;
}

/** The element an add or update brings from another id, as the plan found it there, where it says so. */
export function movedFrom(change: Pick<Change, "madeOn">): Record<string, unknown> | undefined {
  return change.madeOn?.path ? change.madeOn : undefined;
}

/**
 * The element an update gives the id to, as the plan found it: the one it was made on (`madeOn`), where that is
 * another than the one that was there (`before`). Undefined for an edit, whatever it carries: only the stored
 * ids say that the two differ.
 */
export function takerOf(change: Pick<Change, "before" | "madeOn">): Record<string, unknown> | undefined {
  const [there, taker] = [recordedBefore(change), movedFrom(change)];
  if (!there?.id || !taker?.id || there.id === taker.id) return undefined;
  // A swap an older version landed leaves one of the two with an id that stands in for the other's: the names differ.
  if (there.name !== taker.name) return taker;
  const same = [standInId(String(there.id), String(taker.path)), standInId(String(taker.id), String(there.path))];
  return same.includes(String(taker.id)) || same.includes(String(there.id)) ? undefined : taker;
}

/**
 * Which element the base has at an id the plan gives to another (`takerOf`): the one the plan
 * `replaced`, the one that `took` the id (a slice of the plan landed it, or the plan did before), or
 * `another`. The stored id says it: an element that takes an id lands with its own, or with the one that
 * stands in for it there (`Layer.settleStoredIds`).
 */
export function elementAt(change: Pick<Change, "before" | "after" | "madeOn">, base: Record<string, unknown>): "replaced" | "took" | "another" {
  const has = (id: unknown): boolean => !!id && sameStoredId(String(id), base.id, String(base.path));
  const was = recordedBefore(change);
  // After a swap an older version took part in, its id can also stand in for the other's: then its name says which it is.
  if (was?.id && was.id === base.id && was.name === base.name) return "replaced";
  if (has(takerOf(change)?.id)) return "took";
  const replaced = was?.id ?? change.after?.id;
  return !base.id || !replaced || has(replaced) ? "replaced" : "another";
}

/**
 * The stored id an element the plan found as `from` lands with at `path`: its own, so it is known wherever it goes.
 * One a model file leaves out is made from the path on every load, and the next element there would have it too,
 * so an element moved from there gets another.
 */
export function landedId(from: Record<string, unknown>, path: string): string {
  const id = String(from.id);
  return id === deterministicUUID(String(from.path)) && from.path !== path ? standInId(id, path) : id;
}

/** When the element in a snapshot was created. */
export function createdAt(snapshot: Record<string, unknown> | undefined): unknown {
  return (snapshot?.metadata as { created_at?: unknown } | undefined)?.created_at;
}

/**
 * Whether an update with no record of its element gives the id to another: its two sides were created at different
 * times. An older version staged it, and nothing says which of the two the base has.
 */
export function replacesUnnamed(change: Pick<Change, "before" | "after" | "madeOn">): boolean {
  const [was, is] = [createdAt(recordedBefore(change)), createdAt(change.after)];
  return !change.madeOn && !!was && !!is && was !== is;
}

/**
 * Whether the base's element at an id may be another than a delete found there, though it has the same stored id: an
 * older version that landed a swap left the stored ids where they were. The name alone says so, so a delete of an
 * element the base only renamed is asked for again.
 */
function mayBeAnother(change: Staged, found: Record<string, unknown>, now: Record<string, unknown>): boolean {
  return change.type === "delete" && now.name !== found.name && !!found.id && sameStoredId(String(found.id), now.id, change.elementId);
}

/** An element as a refusal names it. */
const called = (record: Record<string, unknown> | undefined): string => `"${record?.name}"${record?.path ? ` (${record.path})` : ""}`;

/** A refusal, whatever `onConflict` says, over these fields of the base's element (or its place): see `FieldMerge.unclear`. */
function unclearMerge(unclear: string, conflicting: KeptField[]): FieldMerge & { unclear: string } {
  return { plan: [], base: [], conflicts: conflicting.map(({ field }) => field), conflicting, unclear };
}

/**
 * Whether the base's element at the id of a staged change, under another stored id than the change found, is
 * still the one it was made to: made again there under its name since. Older than the change, it was somewhere
 * else then and took the name with the id; one that doesn't say when it was created can't be told apart. Nor can one that
 * something was done to since: an element made elsewhere and moved here keeps its time, and may be another (#2939).
 */
export function madeAgain(change: Pick<Change, "timestamp">, found: Record<string, unknown>, now: Record<string, unknown>): boolean {
  const made = createdAt(now);
  return now.name === found.name && !!made && isSince(change, made) && neverUpdated(now);
}

/** Whether an element was made (`made`) no earlier than a change was staged, as far as the two say when. */
export function isSince({ timestamp }: Pick<Change, "timestamp">, made: unknown): boolean {
  return !made || !timestamp || Date.parse(String(made)) >= Date.parse(timestamp);
}

/**
 * Whether nothing was done to an element since it was made: a rename or an edit counts `version` up and stamps `updated_at`. The two times
 * of one just made can be a moment apart, and one written by hand may have neither.
 */
export function neverUpdated(record: Record<string, unknown>): boolean {
  const { created_at: made, updated_at: updated, version } = (record.metadata ?? {}) as { created_at?: string; updated_at?: string; version?: number };
  if (version && version > 1) return false;
  return !updated || (!!made && Date.parse(updated) - Date.parse(made) < 1000);
}

/** Whether an element at `path` named `now` can be the one a plan adds there as `name`: two names that give one id are one element's. */
export function nameFitsId(path: string, name: string, now: string): boolean {
  const [layer, type] = path.split(".");
  return name === now || namesShareAnId(layer, type ?? "", name, now);
}

/**
 * The first change of each element of a folded plan, by its id: what its `before` says is what the plan found. A delete
 * goes before an edit of the same element, which another branch made: staged in one plan, the delete replaces it.
 */
export function firstChanges<T extends Staged>(folded: ReadonlyArray<T>): Map<string, T> {
  const first = new Map<string, T>();
  for (const change of folded) {
    if (change.type.startsWith("relationship-")) continue;
    const is = first.get(change.elementId);
    const isBeside = is?.type === "update" && change.type === "delete" && change.before?.id === is.before?.id && change.before?.name === is.before?.name;
    if (!is || isBeside) first.set(change.elementId, change);
  }
  return first;
}

/**
 * An element the plan moves to another id: `from` as the plan found it, `change` the add or update that puts it at
 * its new id, `leaves` the delete or replacement that takes it from the old one (none once that is unstaged).
 */
export interface PlannedMove<T extends Staged = Staged> {
  change: T;
  from: Record<string, unknown>;
  leaves?: T;
}

/**
 * The elements a plan moves to another id. What a rename stages says so (`madeOn`); an older version's rename is
 * a delete and an add, or an update where the id was another's, known by their name and creation time.
 */
export function plannedMoves<T extends Staged>(changes: ReadonlyArray<T>): Array<PlannedMove<T>> {
  const folded = foldStackedUpdates(changes);
  const first = firstChanges(folded);
  return [...first].flatMap(([path, earliest]) => {
    // Where the plan first deleted the element at the new id, and the base had by then none there, the move is an add of its own.
    // So is one to an id where the plan had edited the element that the base has moved away since (#2939).
    const added = earliest.type === "add" || takerOf(earliest) ? undefined : folded.find((other) => other.elementId === path && other.type === "add");
    const change = added ?? (earliest.type === "delete" ? undefined : earliest);
    if (!change?.after) return [];
    const from = change.type === "add" ? (movedFrom(change) ?? movedUnnamed(change, first)) : change.type === "update" ? (takerOf(change) ?? (replacesUnnamed(change) ? movedUnnamed(change, first) : undefined)) : undefined;
    if (!from?.id || !from.path || from.path === path) return [];
    // An edit staged there before it was moved is not what takes it away.
    const old = folded.find((other) => other.elementId === from.path && (other.type === "delete" || takerOf(other)));
    return [{ change, from, ...(old ? { leaves: old } : {}) }];
  });
}

/**
 * Whether the base has at a change's id what the change leaves there: it moved the elements as the plan does. The stored id
 * says so, if it is that of the element the plan puts there. 0.25.0 left the stored ids of a swap where they were, and
 * earlier versions gave such an element a new one. So one with the id of the element the plan found there can be the other,
 * if its name has changed: then its time and content say which it is. Where they don't, or its id is neither's, the
 * base can as well have given an element of its own that name, and it is `unclear`.
 */
function movedInBase(change: Pick<Change, "type" | "before" | "after" | "madeOn">, there: Record<string, unknown> | undefined): boolean | "unclear" {
  if (!there || change.type !== "update" || there.name !== change.after?.name || !sameContent(change.after!, there)) return false;
  const taker = takerOf(change);
  if (!taker || elementAt(change, there) === "took") return true;
  const was = recordedBefore(change)!;
  const isSince = (one: Record<string, unknown>) => !sameField(createdAt(one), createdAt(there));
  if (was.id !== there.id) return !(isSince(was) && isSince(taker)) && "unclear";
  if (was.name === there.name) return false;
  // Landed by an older version, an element that takes an id is given the time of the one that was there.
  const more = isSince(was) ? -1 : sharesMore(was, taker, there);
  return more === 0 ? "unclear" : more < 0;
}

export function isMovedAlready(change: Pick<Change, "type" | "before" | "after" | "madeOn">, there: Record<string, unknown> | undefined): boolean {
  return movedInBase(change, there) === true;
}

/** Whether two snapshots of an element say the same, wherever each is. */
function sameContent(one: Record<string, unknown>, other: Record<string, unknown>): boolean {
  const [a, b] = [fieldsOf(one), fieldsOf(other)];
  const { plan, base } = mergeFields(a, a, b);
  return [...plan, ...base].every((field) => IDENTITY.has(field));
}

/**
 * The refusals of a landing that would put an edit on an element it was not made to, or lose one the base made
 * to an element the plan moves (#2775). An update or a delete names its element by the id it has a place at,
 * and the base may have given that place to another, or moved the element, since. The stored id says so:
 *
 * - An edit or a delete of an element the base has moved to another id, whether or not another took its place.
 * - An edit of an element the base has no more.
 * - An edit or a delete of an element, where the base has another at its id. One the base made again there under
 *   the same name since the change was staged is the same element for an edit, as it is everywhere the dotted id is the
 *   identity. A delete of it is refused, for it would take out an element nobody meant.
 * - An element the plan moves (`plannedMoves`), which the base edited since where the plan takes it from, or moved
 *   to a third place, or whose new id the base gave to a new element.
 * - An element the plan moves, which the base has deleted: landing would bring it back (#2866). Not where the fields
 *   can't say which of the two the base has at the new id (`unclear`): it may be there, and that refusal names both.
 * - An element the plan would leave at two ids, one of them another element's (#2866).
 * - An element the plan makes, where the base has moved another to its id since: the add would be skipped (#2866).
 */
function misplacedEdits(folded: ReadonlyArray<Staged>, baseElement: BaseElement, unstaged: StagedPlan["unstaged"] = [], unclear: ReadonlySet<string> = new Set()): LandingMerge[] {
  const refused: LandingMerge[] = [];
  const first = firstChanges(folded);
  const at = (layer: string, id: unknown) => (id ? baseElement(layer, String(id)) : undefined);
  const refuse = (change: Staged, elementId: string, merge: FieldMerge & Pick<LandingMerge, "moves">) =>
    refused.push({ elementId, layer: change.layerName, ...(change.sequenceNumber !== undefined ? { sequence: change.sequenceNumber } : {}), ...merge });

  const named = movesNamed(folded);
  const moves = plannedMoves(named);
  const moved = new Set(moves.map(({ from }) => from.id));
  const takers = new Set(named.filter((change) => takerOf(change)).map((change) => change.elementId));
  // One the plan makes has no change that takes it away, and had none. One of the base's had, also once that is unstaged.
  const taken = new Set([...named, ...unstaged.map(({ change }) => change)].flatMap((change) => (change.type === "delete" || takerOf(change) ? [change.before?.id] : [])));
  const goes = new Set(named.flatMap((change) => (change.type === "delete" || takerOf(change) ? [change.before?.id] : [])));
  for (const move of unclearMoves(folded)) {
    const { change, from } = move;
    refuse(change, change.elementId, unclearMerge(unclearMove(move), [{ field: "name", base: excerpt(from.name), plan: excerpt(change.after!.name) }]));
  }
  const isDeletedAt = (path: string, after: Staged) => named.some((other) => other.elementId === path && other.type === "delete" && (other.sequenceNumber ?? 0) > (after.sequenceNumber ?? 0));
  for (const change of folded) {
    // An older version's delete of the one that took the id has the stored id of the one that was there, and its own name.
    const isAlsoDeleted = (other: Staged) => other.type === "delete" && other.elementId === change.elementId && other.before?.id === change.before?.id && other.before?.name !== change.after?.name;
    if (change.type !== "update" || change.madeOn || !replacesUnnamed(change) || !folded.some(isAlsoDeleted)) continue;
    const together = [...new Set([change.elementId, ...movedTogether(moves, change.elementId)])].join(", ");
    refuse(change, change.elementId, unclearMerge(
      `one branch of the plan deletes ${called({ ...change.before, path: change.elementId })}, and on another an older version of dr gave its id to "${change.after!.name}". changeset_unstage the changes of ${together} in one call, then stage them again`,
      [{ field: "name", base: excerpt(change.before!.name), plan: excerpt(change.after!.name) }]
    ));
  }
  // Two of the base with one stored id: nothing that is found by it, as links are, is known to be the one or the other's.
  const shared = new Set<unknown>();
  const isShared = (change: Staged, layer: string, path: string, its: Record<string, unknown> | undefined, does: string): boolean => {
    const alike = its?.id ? (baseElement.having?.(layer, "id", String(its.id)) ?? []) : [];
    if (alike.length < 2) return false;
    if (shared.has(its!.id)) return true;
    shared.add(its!.id);
    const others = alike.filter((one) => one.path !== path);
    refuse(change, change.elementId, unclearMerge(
      `the plan ${does}, and the base has ${alike.map(called).join(" and ")} with one stored id. In the model file, ${others.map((one) => `give ${called(one)} \`id: ${standInId(String(its!.id), String(one.path))}\``).join(" and ")} in place of \`id: ${its!.id}\`, then land again`,
      [{ field: "id", base: excerpt(its!.id), plan: excerpt(its!.id) }]
    ));
    return true;
  };
  for (const [path, change] of first) {
    const found = recordedBefore(change);
    const now = at(change.layerName, path);
    const its = movedFrom(change) ?? found;
    const foundAt = String(its?.path ?? path);
    if (isShared(change, change.layerName, foundAt, its, `${change.type === "delete" ? "deletes" : movedFrom(change) ? "moves" : "edits"} ${called({ ...its, path: foundAt })}`)) continue;
    if (now && change.type !== "add" && isShared(change, change.layerName, path, now, `changes ${called({ ...now, path })}`)) continue;
    if (movedInBase(change, now) === "unclear") {
      const taker = takerOf(change)!;
      refuse(change, path, unclearMerge(
        `the plan gives the id of ${called({ ...found, path })} to ${called(taker)}, and the base has "${now!.name}" there: the first under that name, or the second where an older version of dr moved it. Both were made in one write and read the same. changeset_unstage ${JSON.stringify({ changes: movedTogether(moves, path).filter((id) => first.has(id)).map((elementId) => ({ elementId })) })}, then stage again what is meant`,
        [{ field: "name", base: excerpt(now!.name), plan: excerpt(found!.name) }]
      ));
      continue;
    }
    if (change.type === "add" && !movedFrom(change) && now && change.after && now.id !== change.after.id && !nameFitsId(path, String(change.after.name), String(now.name))) {
      refuse(change, path, unclearMerge(`the plan adds ${called({ ...change.after, path })}, and the base has ${called({ name: now.name })} there`, [
        { field: "name", base: excerpt(now.name), plan: excerpt(change.after.name) },
      ]));
      continue;
    }
    if ((change.type !== "update" && change.type !== "delete") || !found) continue;
    // Deleted after the edit was another that the base had at the id by then. With the edited one back, the delete would take that.
    const later = change.type === "update" && !takers.has(path) && found.id && now?.id === found.id ? folded.find((other) => other.type === "delete" && other.elementId === path) : undefined;
    if (later?.before?.id && !sameStoredId(String(later.before.id), found.id, path)) {
      const its = at(change.layerName, later.before.id);
      const name = its?.name ?? later.before.name;
      refuse(later, path, unclearMerge(
        `the plan deletes ${called({ name, path })}, and the base now has ${called({ name: now!.name })} there${its ? `, and ${called({ name })} at ${its.path}` : ""}`,
        [{ field: "id", base: excerpt(now!.id), plan: excerpt(later.before.id) }]
      ));
      continue;
    }
    if (!now) {
      // Moved by the base to an id that was free. One the plan moves too is read with its move, below.
      const place = found.id && !takerOf(change) ? at(change.layerName, found.id)?.path : undefined;
      if (!place && change.type === "update" && !takerOf(change) && !moved.has(found.id)) {
        refuse(change, path, unclearMerge(`the plan edits ${called({ ...found, path })}, and the base no longer has it`, [{ field: "id", base: null, plan: path }]));
      }
      if (!place || place === path || moved.has(found.id)) continue;
      // The plan takes away what is at that id too: the element goes either way.
      const gone = change.type === "delete" ? first.get(String(place)) : undefined;
      if (gone && (gone.type === "delete" || takerOf(gone))) continue;
      refuse(change, path, unclearMerge(
        `the plan ${change.type === "delete" ? "deletes" : "edits"} ${called({ ...found, path })}, and the base has moved it to ${place}`,
        [{ field: "path", base: excerpt(place), plan: path }]
      ));
      continue;
    }
    if (mayBeAnother(change, found, now)) {
      refuse(change, path, unclearMerge(
        `the plan deletes ${called({ ...found, path })}, and the base now has ${called({ name: now.name })} there. changeset_unstage {"elementId":"${path}"}, and stage the delete again if it is still meant`,
        [{ field: "name", base: excerpt(now.name), plan: excerpt(found.name) }]
      ));
      continue;
    }
    // The stored id alone doesn't say that it is the one edited: 0.25.0 left those of a swap where they were. The name the plan
    // found is in `before`. Under another, it is the same element renamed, unless it was made at another time, or the base
    // has one of that name elsewhere and the one here says no less of that.
    if (change.type === "update" && change.madeOn && !takerOf(change) && now.id === found.id && now.name !== found.name) {
      const made = createdAt(found);
      const other = (baseElement.having?.(change.layerName, "name", String(found.name)) ?? []).find((one) => one.path !== path && one.type === found.type && sharesMore(found, one, now) <= 0);
      if (other || (!!made && !!createdAt(now) && !sameField(createdAt(now), made))) {
        refuse(change, path, unclearMerge(
          `the plan edits ${called({ ...found, path })}, and the base now has ${called({ name: now.name })} there${other ? `, and ${called(other)}` : ""}. changeset_unstage {"elementId":"${path}"}, and edit the one that is meant`,
          [{ field: "name", base: excerpt(now.name), plan: excerpt(found.name) }]
        ));
        continue;
      }
    }
    const lands = asItLands(change, now);
    if (takerOf(lands) || lands !== change || !found.id || !now.id || sameStoredId(String(found.id), now.id, path)) continue;
    const place = at(change.layerName, found.id)?.path;
    const elsewhere = place && place !== path;
    const renamed = now.name !== found.name;
    if (!elsewhere && change.type !== "delete" && madeAgain(change, found, now)) continue;
    // The base moved the elements as the plan does: it has what the update leaves, in an element the plan takes from another id.
    const takes = [...first].some(([id, { before }]) => id !== path && !!before?.id && [String(before.id), standInId(String(before.id), path)].includes(String(now.id)));
    if (change.type === "update" && !change.madeOn && takes && sameContent(change.after!, now)) continue;
    refuse(change, path, unclearMerge(
      `the plan ${change.type === "delete" ? "deletes" : "edits"} ${called({ ...found, path })}, and the base now has ${renamed ? called({ name: now.name }) : "another element of that name"} there${elsewhere ? `, and ${called({ name: found.name })} at ${place}` : ""}`,
      [renamed ? { field: "name", base: excerpt(now.name), plan: excerpt(found.name) } : { field: "id", base: excerpt(now.id), plan: excerpt(found.id) }]
    ));
  }

  for (const change of folded) {
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    for (const path of row ? [row.source, row.target] : []) isShared(change, path.split(".")[0], path, at(path.split(".")[0], path), `changes a link of ${path}`);
  }

  const placed = new Map<unknown, string>();
  const changeAt = firstChanges(named);
  for (const { change, from } of moves) {
    const path = change.elementId;
    // Renamed once more after the base moved it too, the view had it at two ids, and the plan moved both.
    const other = movedFrom(change) ? placed.get(from.id) : undefined;
    if (other && other !== path) {
      refuse(change, path, {
        moves: true,
        ...unclearMerge(`the plan moves ${called(from)} to ${path} and to ${other}, and it would be there twice`, [{ field: "path", base: excerpt(at(change.layerName, from.id)?.path), plan: path }]),
      });
      continue;
    }
    placed.set(from.id, path);
    const there = at(change.layerName, path);
    // Made again under its name where the plan found it, it is the same element.
    const found = at(change.layerName, from.path);
    // One that the plan deletes there, and makes its own in place of, is another.
    const again = found && changeAt.get(String(from.path))?.before?.id === found.id ? undefined : found;
    const now = at(change.layerName, from.id) ?? (again?.name === from.name ? again : undefined);
    // Moved by the base as the plan does: the add is skipped, with what the plan changed in the element before it moved it.
    if (there && change.type === "add" && (!now || now.path === path) && (there.id === from.id || there.name === change.after!.name)) {
      const [was, left, has] = [from, change.after!, there].map(fieldsOf);
      const lost = mergeFields(was, left, was).plan.filter((field) => !IDENTITY.has(field) && !sameField(left.get(field), has.get(field)));
      if (lost.length > 0) {
        refuse(change, path, {
          moves: true,
          ...unclearMerge(
            `the plan edits ${called(from)} and moves it to ${path}, and the base has moved it there too: that edit would be lost. changeset_unstage {"changes":[{"elementId":"${from.path}"},{"elementId":"${path}"}]}, and edit the element there now`,
            lost.map((field) => ({ field, base: excerpt(has.get(field)), plan: excerpt(left.get(field)) }))
          ),
        });
        continue;
      }
    }
    // Moved by the base as the plan does, and the one it replaces moved away first: the plan let that one go, and it would stay.
    const replaced = change.type === "update" && now?.path === path ? recordedBefore(change) : undefined;
    const kept = replaced?.id && replaced.id !== from.id && !moved.has(replaced.id) ? at(change.layerName, replaced.id)?.path : undefined;
    if (kept && kept !== path && first.get(String(kept))?.type !== "delete") {
      refuse(change, path, {
        moves: true,
        ...unclearMerge(
          `the plan deletes ${called({ ...replaced, path })} and gives its id to ${called(from)}, and the base has moved the first to ${kept}: changeset_unstage {"changes":[{"elementId":"${from.path}"},{"elementId":"${path}"}]}, and delete it there if that is still meant`,
          [{ field: "path", base: excerpt(kept), plan: path }]
        ),
      });
      continue;
    }
    const isThere = !!there && (change.type === "add" ? there.name === change.after!.name : elementAt(change, there) === "took" || isMovedAlready(change, there));
    // Made by the plan at an id it had freed, and the change that freed that is unstaged: the base's is back beside it (#2939).
    const isBack = !now && !isThere && !!movedFrom(change) && !taken.has(from.id) && !!found?.id && taken.has(found.id) && !goes.has(found.id);
    if (isBack) {
      // An edit of the one that is back stays.
      const isMove = (id: string) => folded.some((other) => other.elementId === id && !isLinkChange(other) && (other.type !== "update" || takerOf(other)));
      const changes = movedTogether(moves, path).filter(isMove).map((elementId) => ({ elementId }));
      refuse(change, path, {
        ...unclearMerge(
          `the plan makes ${called(from)} in place of ${called({ ...found, path: from.path })}, and moves it to ${path}. The change that took the other away is unstaged, and both would be there. changeset_unstage ${JSON.stringify({ changes })} to keep the base's, then stage again what is still meant`,
          [{ field: "id", base: excerpt(found!.id), plan: excerpt(from.id) }]
        ),
      });
      continue;
    }
    const isBases = taken.has(from.id) || (change.type === "add" && !!movedFrom(change));
    if (!now && isBases && !isThere && !isDeletedAt(path, change) && !unclear.has(path)) {
      const ids = [String(from.path), path].filter((id) => changeAt.has(id)).map((elementId) => ({ elementId }));
      refuse(change, path, {
        moves: true,
        ...unclearMerge(
          `the plan moves ${called(from)} to ${path}, and the base no longer has it: landing would bring it back. changeset_unstage ${JSON.stringify({ changes: ids })}, and add it again if it is still meant`,
          [{ field: "id", base: null, plan: excerpt(from.id) }]
        ),
      });
      continue;
    }
    // Gone from the base, or moved by it as the plan does. One the plan makes was never there, and has no change that takes it away.
    if (now ? now.path === path : there || change.type !== "update" || changeAt.get(String(from.path))) continue;
    if (isMovedAlready(change, there)) continue;
    // The base still has the one that moves elsewhere, so the one here is another, whatever its name.
    if (there && change.type === "add" && ![from.id, change.after!.id, standInId(String(from.id), path)].includes(there.id)) {
      refuse(change, path, {
        moves: true,
        ...unclearMerge(`the plan moves ${called(from)} here, and the base has ${called({ name: there.name })} here`, there.name === change.after!.name ? [{ field: "id", base: excerpt(there.id), plan: excerpt(from.id) }] : [{ field: "name", base: excerpt(there.name), plan: excerpt(change.after!.name) }]),
      });
      continue;
    }
    if (!there && change.type === "update") {
      const was = called({ ...recordedBefore(change), path });
      refuse(change, path, {
        moves: true,
        ...unclearMerge(`the plan gives the id of ${was} to ${called(from)}, and the base no longer has ${was}`, [{ field: "id", base: null, plan: excerpt(from.id) }]),
      });
      continue;
    }
    if (!now) continue;
    const old = String(now.path);
    const leaves = changeAt.get(old);
    if (!leaves || (leaves.type !== "delete" && !takerOf(asItLands(leaves, now)))) {
      // Left where the plan found it as well, once the change that took it from there is unstaged, or gives that id back.
      if (old === from.path) {
        // Deleted there afterwards, it is not there twice.
        if (movedFrom(change) && !isDeletedAt(path, change)) {
          refuse(change, path, {
            moves: true,
            ...unclearMerge(`the plan moves ${called(from)} to ${path}, and no change of it takes it from ${old}, so it would be there twice`, [{ field: "path", base: old, plan: path }]),
          });
        }
        continue;
      }
      refuse(change, path, {
        moves: true,
        ...unclearMerge(`the plan moves ${called(from)} here, and the base has moved it to ${now.path}`, [{ field: "path", base: excerpt(now.path), plan: path }]),
      });
      continue;
    }
    const [was, left, has] = [from, change.after!, now].map(fieldsOf);
    const { base, conflicts } = mergeFields(was, left, has);
    const lost = [...base, ...conflicts].filter((field) => !IDENTITY.has(field)).sort();
    if (lost.length === 0) continue;
    refuse(change, old, {
      moves: true,
      ...unclearMerge(
        `the plan moves ${called(from)} to ${path}, and the base has edited it since`,
        lost.map((field) => ({ field, base: excerpt(has.get(field)), plan: excerpt(left.get(field)) }))
      ),
    });
  }
  return refused;
}

/**
 * Why a write can't be made that would end, without a word, what the plan does to an element the base has moved since. The
 * plan's change is at an id that isn't the element's any more, and a call is on the element at the id it names. So the write
 * may not drop an edit or a delete of an element it doesn't change itself (#2866), nor move an element that the plan deletes
 * at its old id, or delete one that it moves from there: the plan would do both (#2939). `after` is what the write leaves.
 */
export function strandedChange(staged: ReadonlyArray<Staged>, after: ReadonlyArray<Staged>, baseElement: BaseElement): string | undefined {
  const takes = (change: Staged) => change.type === "delete" || !!takerOf(change);
  const moves = plannedMoves(movesNamed(staged));
  const put = after.filter((change) => !isLinkChange(change) && !staged.includes(change));
  const placeOf = (change: Staged, id: unknown) => baseElement(change.layerName, String(id))?.path;
  const clears = (id: string, then: string) => {
    const ids = movedTogether(moves, id).filter((one) => staged.some((change) => change.elementId === one));
    return `changeset_unstage ${JSON.stringify({ changes: ids.map((elementId) => ({ elementId })) })}, and ${then}`;
  };
  for (const change of staged) {
    const was = isLinkChange(change) || change.type === "add" ? undefined : recordedBefore(change);
    const now = was?.id ? placeOf(change, was.id) : undefined;
    // Moved by the plan too, it is not deleted.
    if (!was || !now || now === change.elementId || (takes(change) && moves.some(({ from }) => from.id === was.id))) continue;
    const it = called({ ...was, path: change.elementId });
    const goesTo = put.find((other) => other.type !== "delete" && (other.madeOn ?? other.before)?.id === was.id);
    const isTaken = after.some((other) => other !== change && takes(other) && other.before?.id === was.id);
    if (!takes(change)) {
      // Deleted, it needs no edit: it does where the plan only moves it.
      const isGone = isTaken && !after.some((other) => movedFrom(other)?.id === was.id);
      if (after.includes(change) || goesTo || isGone) continue;
      const by = [...put, ...staged].find((other) => other !== change && other.elementId === change.elementId && other.after);
      return `the plan edits ${it}, and the base has moved it to ${now}: this would drop that edit${by ? ` for "${by.after!.name}"` : ""}. ${clears(change.elementId, "edit it there if that is still meant")}`;
    }
    const taker = takerOf(change);
    const does = `the plan deletes ${it}${taker ? ` and gives its id to ${called(taker)}` : ""}, and the base has moved the first to ${now}`;
    if (after.includes(change)) {
      if (goesTo && movedFrom(goesTo)) return `${does}: this would move it to ${goesTo.elementId}, and the plan would do both. ${clears(change.elementId, "move it if that is meant now")}`;
      // The plan can take it away where it is now, unless the same write puts it somewhere.
    } else if (goesTo || !isTaken) {
      return `${does}: this would drop that delete. ${clears(change.elementId, "delete it there if that is still meant")}`;
    }
  }
  for (const { change, from } of moves) {
    const now = after.includes(change) ? placeOf(change, from.id) : undefined;
    if (!now || now === from.path || now === change.elementId || !put.some((other) => other.type === "delete" && other.before?.id === from.id)) continue;
    // One that the write moves again is where that leaves it.
    if (put.some((other) => movedFrom(other)?.id === from.id)) continue;
    const replaced = takerOf(change) ? ` in place of ${called(change.before)}` : "";
    return `the plan moves ${called(from)} to ${change.elementId}${replaced}, and the base has moved it to ${now}: this would delete it there, and the plan would do both. ${clears(change.elementId, "delete it if that is meant now, with what else of the plan is")}`;
  }
  return undefined;
}

/**
 * The element an add or update with no `madeOn` moves from another id of the plan's, as its delete found it: of
 * the same name, and made at the same time.
 */
function movedUnnamed(add: Staged, first: ReadonlyMap<string, Staged>): Record<string, unknown> | undefined {
  const moved = mayBeMoved(add, first);
  return moved?.isUnclear ? undefined : moved?.from;
}

/**
 * The updates that may each be an edit that gives an element the name of one the plan takes away, or the move of that one
 * to its id, with the one it may be: both were created in one write, and nothing else says which it is. This version writes
 * down on which element an edit was made (`withRecord`), and an older one drops that.
 */
export function unclearMoves<T extends Staged>(changes: ReadonlyArray<T>): Array<{ change: T; from: Record<string, unknown>; ids: string[] }> {
  const folded = movesNamed(changes);
  const first = firstChanges(folded);
  return folded.flatMap((change) => {
    const moved = change.type === "update" && change.after && !change.madeOn ? mayBeMoved(change, first) : undefined;
    if (!moved?.isUnclear) return [];
    const { from } = moved;
    // Where the plan has the other one now, if it isn't the one here.
    const elsewhere = folded.filter(({ type, elementId, after }) => type === "add" && elementId !== from.path && after?.name === from.name && sameField(createdAt(after), createdAt(from)));
    return [{ change, from, ids: [change.elementId, String(from.path), ...elsewhere.map(({ elementId }) => elementId)] }];
  });
}

/** What to say of one of the `unclearMoves`. */
export function unclearMove({ change, from, ids }: { change: Staged; from: Record<string, unknown>; ids: ReadonlyArray<string> }): string {
  return `the plan may edit ${called({ ...change.before, path: change.elementId })} and give it the name "${change.after!.name}", or move ${called(from)} to its id: both were made in one write, an older version of dr has removed the plan's record of which it is, and nothing else tells them apart. changeset_unstage ${JSON.stringify({ changes: ids.map((elementId) => ({ elementId })) })}, then stage again what is meant`;
}

function mayBeMoved(add: Staged, first: ReadonlyMap<string, Staged>): { from: Record<string, unknown>; isUnclear: boolean } | undefined {
  if (add.madeOn || !createdAt(add.after)) return undefined;
  const was = recordedBefore(add);
  // It was there already, under another stored id: an older version landed the base's move of it. This is an edit of it.
  if (was && was.name === add.after!.name && sameField(createdAt(was), createdAt(add.after))) return undefined;
  const on = was?.id;
  for (const change of first.values()) {
    const found = change.layerName === add.layerName && change.type !== "add" ? recordedBefore(change) : undefined;
    const gone = change.type === "delete" || !!takerOf(change) || (!!found && givesAway(change, add, found));
    // Made on that element itself, where the base has moved it, the update replaces none.
    if (found && gone && change !== add && !(on && on === found.id) && found.name === add.after!.name && sameField(createdAt(found), createdAt(add.after))) {
      const more = was && !replacesUnnamed(add) ? sharesMore(was, found, add.after!) : -1;
      return more > 0 ? undefined : { from: { ...found, path: change.elementId }, isUnclear: more === 0 };
    }
  }
  return undefined;
}

/**
 * Whether `after` is `was` given `other`'s name (above 0), or `other` itself (below 0): of the fields the two differ in, the
 * one it has more of. Asked where both were created in one write, so that no time tells them apart.
 */
function sharesMore(was: Record<string, unknown>, other: Record<string, unknown>, after: Record<string, unknown>): number {
  const [a, b, is] = [was, other, after].map(fieldsOf);
  const told = [...new Set([...a.keys(), ...b.keys()])].filter((field) => field !== "name" && field !== "metadata" && !IDENTITY.has(field) && !sameField(a.get(field), b.get(field)));
  const shared = (one: Fields) => told.filter((field) => sameField(one.get(field), is.get(field))).length;
  return shared(a) - shared(b);
}

/**
 * The element changes of a plan, one for each element, and each that moves an element saying which. An older version's
 * doesn't: its element is the one the plan takes from another id, by name and creation time, also where that is the
 * time of the one it replaces. Where it has a new name too, it is known by the rest: the one there moved, or was created
 * at another time, so the content is that of another the plan takes away.
 */
export function movesNamed<T extends Staged>(changes: ReadonlyArray<T>): T[] {
  // One that is named can show another: the update that takes an element's id says that element went elsewhere.
  let folded = foldStackedUpdates(changes).filter((change) => !isLinkChange(change));
  const count = (some: ReadonlyArray<T>) => some.filter((change) => change.madeOn).length;
  for (let named = nameMoves(folded); ; named = nameMoves(folded)) {
    if (count(named) === count(folded)) return folded;
    folded = named;
  }
}

function nameMoves<T extends Staged>(folded: ReadonlyArray<T>): T[] {
  const first = firstChanges(folded);
  const named = folded.map((change) => {
    const from = change.madeOn || change.type === "delete" || !change.after ? undefined : movedUnnamed(change, first);
    return !from?.id || from.path === change.elementId ? change : { ...change, madeOn: from };
  });
  const moved = new Set(named.flatMap((change) => (change.type === "add" || takerOf(change) ? [movedFrom(change)?.id] : [])));
  const gone = [...firstChanges(named).values()].filter((change) => change.before && (change.type === "delete" || takerOf(change)) && !moved.has(change.before.id));
  return named.map((change) => {
    if (change.type !== "update" || change.madeOn || !(moved.has(change.before?.id) || replacesUnnamed(change))) return change;
    const isAsLeft = ({ before }: T) => sameContent({ ...before!, name: change.after!.name }, change.after!);
    // Edited there since as well, it is known by when it was made, which is not when the one it replaces was.
    const isAsOld = ({ before }: T) => replacesUnnamed(change) && sameField(createdAt(before!), createdAt(change.after));
    const its = gone.some(isAsLeft) ? gone.filter(isAsLeft) : gone.filter(isAsOld);
    if (its.length === 1) return { ...change, madeOn: { ...its[0].before!, path: its[0].elementId } };
    // No other element's, while the one that was there is elsewhere: one the plan makes, whose own id the older version dropped.
    const isMade = its.length === 0 && replacesUnnamed(change) && moved.has(change.before?.id);
    return isMade ? { ...change, madeOn: { ...change.after!, id: standInId(String(change.after!.id), `new ${change.elementId}`), path: change.elementId } } : change;
  });
}

/**
 * Whether two updates that don't say so gave `found`'s id away and its content to `to`'s: a swap an older version
 * staged. Elements made in one write have one creation time, and then only the whole content shows it: two elements
 * that were each given the other's name are still where they were.
 */
function givesAway(change: Staged, to: Staged, found: Record<string, unknown>): boolean {
  if (change.madeOn || change.type !== "update" || to.type !== "update" || !change.after || change.after.name === found.name) return false;
  return replacesUnnamed(to) || sameContent(found, to.after!);
}

/**
 * An update as it lands on the base's element: an edit, once that is the element the plan gave the id to.
 * The edit is from that element as the plan found it (`takerOf`), not from the replaced one: against
 * that, a value the base gave it that the replaced one had would read as no change.
 */
export function asItLands<T extends Pick<Change, "before" | "after" | "madeOn">>(
  change: T,
  base: Record<string, unknown> | undefined
): T {
  const taker = takerOf(change);
  if (!taker || !change.after || !base || elementAt(change, base) !== "took") return change;
  const here = { id: base.id, path: base.path };
  const edit = { ...change, before: { ...taker, ...here }, after: { ...change.after, ...here } };
  edit.madeOn = { id: base.id };
  // A replacement's snapshot is whole: one with no source reference has none.
  if (!readStagedSourceReference(edit.after).present) setStagedSourceReference(edit.after, undefined);
  return edit;
}

/**
 * The two sides a write left of `landing`, a staged update as it lands (`asItLands`), as they are written
 * back to `staged`, that update as the plan holds it. One that gives the id to another element stays that: a
 * base without the element that took the id would otherwise read it as an edit of the one replaced (#2775).
 */
export function asStaged(
  staged: Pick<Change, "before" | "after" | "madeOn">,
  landing: Pick<Change, "before" | "madeOn">,
  { before, after }: UpdateSides
): UpdateSides & Pick<Change, "madeOn"> {
  const taker = takerOf(staged);
  if (takerOf(landing) || !taker || !staged.before || !staged.after) return { before, after, madeOn: landing.madeOn };
  const at = ({ id, path }: Record<string, unknown>) => ({ id, path });
  return {
    before: staged.before,
    after: { ...after, ...at(staged.after) },
    madeOn: { ...before, ...at(taker) },
  };
}

/** An update's two snapshots. */
interface UpdateSides {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

/**
 * What landing one staged update (a change with an `after`) leaves of the element as the base has it now.
 * An edit is merged field by field. An update that carries another element's content (`takerOf`)
 * replaces the element: its snapshot lands whole, and a field it leaves out is cleared (#2775).
 *
 * When the base already has the element that took the id, the update is an edit of it. The one rule for the
 * rest: an id is given away only as the plan found it. Where the base has edited the element replaced, or has a
 * third one there, or where an older version's update doesn't say whether it replaces the one the base edited, the
 * landing is refused whatever `onConflict` says: there is no field of one element to keep on another. `unclear`
 * names the two, and `conflicts` the base's edits, or the fields where the base's element differs from the plan's.
 */
export function mergeStagedChange(
  change: Pick<Change, "before" | "after" | "madeOn">,
  base: Record<string, unknown>,
  onConflict: OnConflict = "refuse"
): StagedUpdateMerge {
  const landing = asItLands(change, base);
  const taker = takerOf(landing);
  if (!taker) {
    const merge = mergeStagedUpdate(recordedBefore(landing), landing.after!, base, onConflict);
    if (!merge.edited || !replacesUnnamed(landing)) return merge;
  }
  const [beforeFields, afterFields, baseFields] = [recordedBefore(change) ?? base, change.after!, base].map(fieldsOf);
  const record: Record<string, unknown> = { ...base };
  for (const field of new Set([...baseFields.keys(), ...afterFields.keys()])) writeField(record, field, afterFields.get(field));
  // The element keeps its own stored id at the one it takes.
  record.id = taker ? landedId(taker, String(base.path)) : base.id;
  const differing = (from: Fields): KeptField[] =>
    mergeFields(from, from, baseFields)
      .base.filter((field) => !IDENTITY.has(field))
      .map((field) => ({ field, base: excerpt(baseFields.get(field)), plan: excerpt(afterFields.get(field)) }));
  const edits = differing(beforeFields);
  const known = !!taker && elementAt(change, base) === "replaced" && base.name === recordedBefore(change)?.name;
  // What is at stake: the edits to the one replaced, or else all that tells the base's element from the plan's.
  const stake = known ? edits : edits.length > 0 || elementAt(change, base) !== "replaced" ? differing(afterFields) : [];
  const [there, takes] = [called(change.before), called({ ...change.after, path: taker?.path })];
  const refused = known
    ? { ...unclearMerge(`the plan gives the id of ${there} to ${takes}, and the base has edited ${there} since`, stake), moves: true as const }
    : unclearMerge(`the plan replaces ${there} with ${takes}, and the base's can be either of them or a third`, stake);
  return {
    ...(stake.length > 0 ? refused : { conflicts: [] }),
    plan: mergeFields(baseFields, afterFields, baseFields).plan,
    base: [],
    kept: [],
    settled: [],
    edited: stake.length > 0,
    record,
  };
}

/** Whether a landing is refused because an edit could reach another element than its own, or be lost with one that moves. */
export const isUnclear = (merge: FieldMerge): boolean => !!merge.unclear;

/** How to settle one of those: staged again, the plan has each element as the base has it now. */
export const UNCLEAR_HINT =
  "read the elements named as the base has them now (model_show with base: true). Then changeset_unstage the plan's changes to those ids " +
  '(both elements of an exchange in one call, {"changes":[{"elementId":…},{"elementId":…}]}: one alone leaves half of it), ' +
  "and stage again what is still to do: " +
  "the delete or the rename (model_delete, model_update with newId), an edit of the element there now (model_update), or a link " +
  "(changeset_unstage takes one by source and target, and relationship_add or relationship_delete stages it). " +
  "When only a part is landing, adding the other element named to it can be enough";

/**
 * A staged update whose `before` is no element (none, or a farm sync's source file), as the update it
 * amounts to on the base as it is now: every field its snapshot holds is a change from the base's. For a
 * write that folds another update into it: with nothing to compare with, a field that one clears would
 * read as left alone (#2765).
 *
 * `later` are the updates stacked on it. A field its own snapshot says nothing about has the value the
 * first of them to say something of it recorded, not the base's of today: what the base changed since
 * stays a conflict, as it is before the fold.
 */
export function withUsableBefore<T extends Pick<Change, "before" | "after">>(
  update: T,
  base: Record<string, unknown> | undefined,
  later: ReadonlyArray<Pick<Change, "before" | "after">> = []
): T {
  const { after } = update;
  if (recordedBefore(update) || !after || !base) return update;
  const found = new Map<string, unknown>();
  const fields = new Set([base, ...later.flatMap((c) => [recordedBefore(c) ?? {}, c.after ?? {}])].flatMap((record) => [...fieldsOf(record).keys()]));
  for (const field of fields) {
    if (IDENTITY.has(field) || !saysNothingOf(field, after, false)) continue;
    const next = later.find((c) => c.after && !saysNothingOf(field, c.after, !!recordedBefore(c)));
    const seen = next && recordedBefore(next);
    if (seen) found.set(field, fieldsOf(seen).get(field));
  }
  const before = found.size > 0 ? takeFields(base, found, [...found.keys()]) : base;
  const { record } = mergeStagedUpdate(undefined, after, before);
  const left = { ...record, ...(after.metadata ? { metadata: after.metadata } : {}) };
  // A snapshot says a reference is not there with an explicit null.
  if (!readStagedSourceReference(left).value) setStagedSourceReference(left, undefined);
  return { ...update, before, after: left };
}

/**
 * Whether a staged change's `before` is an element as it was (an element's toJSON), which its
 * content can be compared with. Some writers record something else there (farm sync records the
 * source file it read), which would always read as changed.
 */
export function isElementRecord(before: unknown): before is Record<string, unknown> {
  if (!before || typeof before !== "object") return false;
  const record = before as Record<string, unknown>;
  return typeof record.type === "string" && (typeof record.name === "string" || typeof record.path === "string");
}

/** A staged change's `before` as a record to merge against, or undefined when it recorded no element. */
export function recordedBefore(change: Pick<Change, "before">): Record<string, unknown> | undefined {
  return isElementRecord(change.before) ? change.before : undefined;
}

/** A field whose staged value now lands over the base's: sent again on a conflict, set back, or a list of gaps changed. */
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
 * A staged update keeps the `before` it was first staged on, so what a later call decides against the
 * base as it is now can read wrongly at the landing. Two kinds of field take the base's present value
 * as their `before`, so the value the call leaves is a change from it and lands:
 *
 * - One named by `restated` that stood in conflict (#2711): a conflict stays one whatever value is
 *   sent for it later, so sending the field again is the answer to it.
 * - One this call changed to the value `before` has, while the base has another (#2732): the plan would
 *   read as never having changed it, and the landing would drop the value for the base's. It can't
 *   be left as a conflict to refuse, for `before` and `after` say nothing changed.
 *
 * A list of entries (accepted gaps) is settled by any change to it: see `setBackFields`.
 *
 * Every other field keeps its `before`, so the plan's other changes still land and the base's other
 * edits still stay. A different value sent for the first time for a field the base had changed is
 * left to the landing to refuse: it may have been written without seeing the base's.
 *
 * `set` holds the settled fields with the value the update should leave: the one the call left, or for a
 * list of entries (accepted gaps) the base's list with the call's own entries changed.
 *
 * `earlier` is what the staged update left before this call, `call` the element as the call found it (the
 * changeset's view) and as it leaves it, `base` the element's `toJSON()` as the landing will meet it. `rebased` lists only the fields whose value lands over the base's.
 */
export function rebaseRestated(
  before: Record<string, unknown>,
  earlier: Record<string, unknown>,
  call: { before: Record<string, unknown>; after: Record<string, unknown> },
  base: Record<string, unknown>,
  restated: (field: string) => boolean
): { before: Record<string, unknown>; set: Fields; rebased: RebasedField[] } {
  const [found, planned, seen, left, now] = [before, earlier, call.before, call.after, base].map(fieldsOf);
  const set = setBackFields(found, planned, seen, left, now);
  for (const field of mergeStagedUpdate(before, earlier, base).conflicts.filter(restated)) {
    if (!set.has(field)) set.set(field, left.get(field));
  }
  return { before: set.size > 0 ? takeFields(before, now, [...set.keys()]) : before, set, rebased: landingOver(found, set, now) };
}

/** One staged update that lands on an element the base edited. */
export interface LandingMerge extends FieldMerge {
  elementId: string;
  layer: string;
  /** The changeset's sequence number for the update. */
  sequence?: number;
  /** With `unclear`: an element the plan moves, which another rename can still move on or put back. */
  moves?: true;
}

/**
 * Reads, before anything is written, what landing the plan's updates does to the elements the base
 * edited since: for each, the fields that land from the plan, the fields that stay the base's, and
 * the fields both changed. A conflict refuses the landing. Several updates an older version stacked on
 * one element are read as the one they amount to (`foldStackedUpdates`); those it leaves alone are read
 * in order, each against the element as the one before leaves it.
 *
 * `baseElement` returns an element's `toJSON()` as the base has it now, or undefined when it has
 * none (it was removed in the base, or the plan adds it): neither is a field edit.
 */
export function landingMerges(
  changes: ReadonlyArray<Staged>,
  baseElement: BaseElement,
  onConflict: OnConflict = "refuse",
  unstaged?: StagedPlan["unstaged"]
): LandingMerge[] {
  const folded = foldStackedUpdates(changes);
  return withMisplaced(walkMerges(folded, baseElement, onConflict).merges, changes, folded, baseElement, unstaged);
}

/**
 * The refusals of a plan that edits an element at the id it moves it from. One branch of the plan did each, and git merged
 * them: a rename in one plan takes the edits before it along, and what follows is staged at the new id. And of two copies
 * of a move the last one lands: one without its record comes from a branch an older version wrote to, and has no edit the
 * other branch made to the element since.
 */
function editsBesideMoves(changes: ReadonlyArray<Staged>): LandingMerge[] {
  const moves = [...changes, ...movesNamed(changes)].filter((change) => change.type !== "delete" && !isLinkChange(change) && movedFrom(change)?.id && movedFrom(change)!.path !== change.elementId);
  if (moves.length === 0) return [];
  const refused = (change: Staged, found: Record<string, unknown>, to: string, was: Fields, left: Fields, lost: string[]) => ({
    elementId: change.elementId,
    layer: change.layerName,
    ...(change.sequenceNumber !== undefined ? { sequence: change.sequenceNumber } : {}),
    moves: true as const,
    ...unclearMerge(
      `the plan moves ${called(found)} to ${to}, and another branch of it edits it at ${change.elementId}: that edit would be lost`,
      lost.map((field) => ({ field, base: excerpt(was.get(field)), plan: excerpt(left.get(field)) }))
    ),
  });
  return changes.flatMap((change) => {
    // The last change at the id is a copy of this move where it is of the same element, not of one the plan put there since.
    const copy = change.madeOn?.path && change.madeOn.path !== change.elementId ? changes.filter(({ elementId }) => elementId === change.elementId).at(-1)! : change;
    const isCopy = copy !== change && copy.type === change.type && !copy.madeOn && copy.after?.name === change.after?.name;
    if (isCopy && change.after && copy.after && !sameContent(change.after, copy.after) && !changes.slice(changes.indexOf(change)).some(({ type, elementId }) => type === "delete" && elementId === change.elementId)) {
      const [was, left] = [fieldsOf(copy.after), fieldsOf(change.after)];
      const lost = mergeFields(was, left, was).plan.filter((field) => !IDENTITY.has(field));
      return [refused(change, change.madeOn!, change.elementId, was, left, lost)];
    }
    // An older version's own move doesn't say that it is one.
    const isMove = !!movedFrom(change) || (!change.madeOn && moves.some(({ elementId, after }) => elementId === change.elementId && sameContent(after!, change.after ?? {})));
    const found = change.type === "update" && change.after && !isMove ? recordedBefore(change) : undefined;
    const move = found && moves.find(({ madeOn, elementId }) => madeOn!.id === found.id && madeOn!.path === change.elementId && elementId !== change.elementId);
    // Where no move has its record left, an update that gives the id another name is the element that took it.
    if (!move || (!changes.includes(move) && found.name !== change.after!.name)) return [];
    const [was, left, moved] = [found, change.after!, move.after!].map(fieldsOf);
    const lost = mergeFields(was, left, was).plan.filter((field) => !IDENTITY.has(field) && !sameField(left.get(field), moved.get(field)));
    if (lost.length === 0) return [];
    return [refused(change, { ...found, path: change.elementId }, move.elementId, was, left, lost)];
  });
}

/** The merges with the refusals of `misplacedEdits` and `editsBesideMoves`, each in place of the field merge read for its element. */
function withMisplaced(merges: LandingMerge[], changes: ReadonlyArray<Staged>, folded: ReadonlyArray<Staged>, baseElement: BaseElement, unstaged?: StagedPlan["unstaged"]): LandingMerge[] {
  const beside = editsBesideMoves(changes);
  const unclear = new Set(merges.filter(isUnclear).map((merge) => merge.elementId));
  const refused = [...beside, ...misplacedEdits(folded, baseElement, unstaged, unclear).filter(({ elementId }) => !beside.some((merge) => merge.elementId === elementId))];
  const ids = new Set(refused.map((merge) => merge.elementId));
  const all = [...merges.filter((merge) => !ids.has(merge.elementId)), ...refused];
  return all.some(isUnclear) ? all.map(naming(plannedMoves(folded), new Set(folded.map((change) => change.elementId)))) : all;
}

/** The ids that a plan's moves join with this one: unstaging some of them would leave an element at two ids and another at none. */
export function movedTogether(moves: ReadonlyArray<PlannedMove>, id: string): string[] {
  const chain = new Set([id]);
  for (let size = 0; size < chain.size; ) {
    size = chain.size;
    for (const { change, from } of moves) {
      const ends = [change.elementId, String(from.path)];
      if (ends.some((end) => chain.has(end))) ends.forEach((end) => chain.add(end));
    }
  }
  return [...chain].sort();
}

/** A refusal that names every id (`staged`, with a change of the plan's) of the moves it is one of, where it doesn't yet. */
function naming(moves: ReadonlyArray<PlannedMove>, staged: ReadonlySet<string>): (merge: LandingMerge) => LandingMerge {
  const named = (text: string, id: string) => text.split(/[\s(),]+/).includes(id);
  return (merge) => {
    const chain = merge.unclear ? movedTogether(moves, merge.elementId).filter((id) => staged.has(id)) : [];
    return chain.length > 1 && chain.some((id) => !named(merge.unclear!, id)) ? { ...merge, unclear: `${merge.unclear} (the plan moves elements between ${chain.join(", ")}: unstage them all)` } : merge;
  };
}

/** An element's `toJSON()` as the base has it now, by its dotted or its stored id, or undefined when it has none. */
export type BaseElement = ((layer: string, elementId: string) => Record<string, unknown> | undefined) & {
  /** All that have this stored id, or this name: more than one has an id where a model file was copied by hand. */
  having?: (layer: string, field: "id" | "name", value: string) => Array<Record<string, unknown>>;
};

/** What a landing that keeps the base lands ({@link changesKeepingBase}). */
export interface KeptBase<T> {
  changes: T[];
  merges: LandingMerge[];
  /** The entries of `changes` with a field settled as the base's: one left with nothing to land writes nothing. */
  settled: ReadonlySet<T>;
}

/**
 * The plan's changes as a landing that keeps the base makes them (#2337): for each field both the plan
 * and the base changed, the update's `before` and `after` both take the base's value, so the landing,
 * its validation and its committed record carry only what lands, and the record shows the value that
 * stands (one that still held the plan's would read as landed and lost). `merges` names each value
 * kept beside the plan's.
 */
export function changesKeepingBase<T extends Staged>(
  changes: ReadonlyArray<T>,
  baseElement: BaseElement,
  unstaged?: StagedPlan["unstaged"]
): KeptBase<T> {
  const folded = foldStackedUpdates(changes);
  const { merges, settled } = walkMerges(folded, baseElement, "keep-base");
  const rewritten = new Set<T>();
  return {
    changes: folded.map((change) => {
      const values = settled.get(change);
      if (!values) return change;
      const kept = { ...change, ...values };
      rewritten.add(kept);
      return kept;
    }),
    merges: withMisplaced(merges, changes, folded, baseElement, unstaged),
    settled: rewritten,
  };
}

function walkMerges(
  /** With the stacked updates folded. */
  changes: ReadonlyArray<Staged>,
  baseElement: BaseElement,
  onConflict: OnConflict
): { merges: LandingMerge[]; settled: Map<Staged, UpdateSides> } {
  const merges: LandingMerge[] = [];
  const settled = new Map<Staged, UpdateSides>();
  // Per element, the fields already left as the base's: a later update that doesn't change one must not record the old value.
  const left = new Map<string, Set<string>>();
  const current = new Map<string, Record<string, unknown> | undefined>();
  const ordered = changes
    .map((change, index) => ({ change, index }))
    .sort((a, b) => (a.change.sequenceNumber ?? a.index) - (b.change.sequenceNumber ?? b.index));
  for (const { change: staged } of ordered) {
    let change = staged;
    const key = `${change.layerName}\u0000${change.elementId}`;
    // An add of an element that is there is skipped when it lands (`already-in-base`), so a later update
    // merges against the one there. After a delete, or an add of a new element, there is none to merge against.
    if (change.type === "delete") current.set(key, undefined);
    if (change.type !== "update" || !change.after) continue;
    const now = current.has(key) ? current.get(key) : baseElement(change.layerName, change.elementId);
    if (!now) {
      current.set(key, undefined);
      continue;
    }
    change = asItLands(change, now);
    const before = recordedBefore(change);
    const merge = mergeStagedChange(change, now, onConflict);
    const stale = [...(left.get(key) ?? [])].filter((field) => merge.base.includes(field));
    const fields = [...new Set([...merge.settled, ...stale])];
    if (before && fields.length > 0) {
      // Both sides of the record take the base's value: the plan reads as not having changed the field.
      const values = fieldsOf(now);
      settled.set(staged, asStaged(staged, change, { before: takeFields(before, values, fields), after: takeFields(change.after!, values, fields) }));
      left.set(key, new Set([...(left.get(key) ?? []), ...merge.settled]));
    }
    // A field an earlier update left as the base's and this one changes lands from the plan after all.
    for (const earlier of merges) {
      if (earlier.elementId !== change.elementId || earlier.layer !== change.layerName) continue;
      const lands = earlier.base.filter((field) => merge.plan.includes(field));
      if (lands.length === 0) continue;
      earlier.plan = [...earlier.plan, ...lands].sort();
      earlier.base = earlier.base.filter((field) => !lands.includes(field));
      earlier.kept = earlier.kept?.filter(({ field }) => !lands.includes(field));
    }
    if (merge.edited) {
      merges.push({
        elementId: change.elementId,
        layer: change.layerName,
        ...(change.sequenceNumber !== undefined ? { sequence: change.sequenceNumber } : {}),
        plan: merge.plan,
        base: merge.base,
        conflicts: merge.conflicts,
        ...(merge.kept.length > 0 ? { kept: merge.kept } : {}),
        ...(merge.conflicting ? { conflicting: merge.conflicting } : {}),
        ...(merge.unclear ? { unclear: merge.unclear } : {}),
        ...(merge.moves ? { moves: merge.moves } : {}),
      });
    }
    // The element as this update leaves it, for the next update of the same element to be read against.
    current.set(key, merge.record);
  }
  return { merges, settled };
}

/** The merges that conflict: what a landing refuses on. */
export function landingConflicts(merges: ReadonlyArray<LandingMerge>): LandingMerge[] {
  return merges.filter((merge) => merge.conflicts.length > 0);
}

/** Which of the element's fields conflict, as a sentence's list: `name, attributes.owner`. */
function fieldList(fields: string[]): string {
  return fields.map((field) => `'${field}'`).join(", ");
}

const quoted = (value: string | null): string => (value === null ? "none" : JSON.stringify(value));

/** One element's line of a refusal: the fields, and with their values what keeping the base would keep. */
function conflictLine(c: LandingMerge): string {
  const were = `${fieldList(c.conflicts)} ${c.conflicts.length === 1 ? "was" : "were"} changed by the plan and by the base`;
  const values = (c.conflicting ?? []).map(({ field, base, plan }) => `'${field}': the base has ${quoted(base)}, the plan ${quoted(plan)}`);
  return `  - ${c.elementId}: ${were}${values.length > 0 ? ` (${values.join("; ")})` : ""}`;
}

function unclearLine(c: LandingMerge): string {
  return `  - ${c.elementId}: ${c.unclear}. ${(c.conflicting ?? []).map(({ field, base, plan }) => `'${field}': the base has ${quoted(base)}, the plan ${quoted(plan)}`).join("; ")}`;
}

/** How to land a plan whose conflicting fields should stay as the base has them. */
export const KEEP_BASE_HINT =
  'To keep the base\'s value of each and land the rest of the plan (a plan landing after the slices built from it, say), ' +
  'land with onConflict: "keep-base" (changeset_commit, its preview first; dr changeset commit --on-conflict keep-base).';

/** What a refused landing says: each element and the fields both sides changed, and how to settle it. */
export function conflictMessage(conflicts: ReadonlyArray<LandingMerge>): string {
  const unclear = conflicts.filter(isUnclear);
  if (unclear.length > 0) {
    const others = conflicts.filter((c) => !isUnclear(c));
    return (
      `Elements were moved or replaced, and landing would put an edit or a link on one it was not made on, or lose one:\n${unclear.map(unclearLine).join("\n")}\n` +
      `Nothing was landed. For each, ${UNCLEAR_HINT}.` +
      (others.length > 0 ? `\n${conflictMessage(others)}` : "")
    );
  }
  const lines = conflicts.map(conflictLine);
  return (
    `The base edited ${conflicts.length === 1 ? "an element" : `${conflicts.length} elements`} after the plan changed ` +
    `${conflicts.length === 1 ? "it" : "them"}, and both changed the same field:\n${lines.join("\n")}\n` +
    `Nothing was landed. ${KEEP_BASE_HINT} Otherwise read each element as the base has it now (model_show with base: true), then send each named field again ` +
    "whole (model_update; dr update) with the value that should stand, the plan's own included: a field sent again is read as changed from the " +
    "base's present value. Whole means description, not descriptionPatch, and for a source reference sourceFile or clearSourceReference " +
    "(add further locations after). sourceFile keeps the symbols and repository the plan has for that file: send clearSourceReference " +
    "first to send the reference exactly. The fields only one side changed need nothing." + unsentFields(conflicts.flatMap((c) => c.conflicts))
  );
}

/** How a conflict on a field no `model_update` sets is settled, for the messages that say to send a field again. */
export function unsentFields(fields: ReadonlyArray<string>): string {
  return (
    (fields.includes("accepted_gaps")
      ? " No model_update sets accepted_gaps: gap_accept or gap_reopen does. To accept the same gap again, give another reason; " +
        "to take the same one back again, gap_accept it first, then gap_reopen. If gap_accept refuses because the plan adds that " +
        "connection, changeset_unstage the element's change and make it again, its other changes too."
      : "") +
    (fields.includes("references")
      ? " No call sets references: changeset_unstage the element's change and make it again."
      : "")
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

/** What a landing does with an element the base edited: one line per element, for the summaries. */
export function mergeSummary(merge: FieldMerge): string {
  const parts: string[] = [];
  if (merge.plan.length > 0) parts.push(`the plan's ${fieldList(merge.plan)} land`);
  if (merge.base.length > 0) parts.push(`the base's ${fieldList(merge.base)} stay`);
  if (parts.length === 0) return "the plan changes nothing the base did not already";
  const kept = (merge.kept ?? []).map(
    ({ field, base, plan, bothChanged }) => `'${field}' stays ${quoted(base)}, where the plan ${bothChanged ? "has" : "holds"} ${quoted(plan)}`
  );
  return parts.join(", ") + (kept.length > 0 ? ` (${kept.join("; ")})` : "");
}

/** A landed merge as the results report it. */
export interface MergedFields {
  element: string;
  landedFromPlan: string[];
  keptFromBase: string[];
  /** Each field of `keptFromBase`, with the base's value and the one the plan held. */
  kept?: KeptField[];
}

export function mergedFields(merge: LandingMerge): MergedFields {
  return {
    element: merge.elementId,
    landedFromPlan: merge.plan,
    keptFromBase: merge.base,
    ...(merge.kept ? { kept: merge.kept } : {}),
  };
}

/** The fields besides attributes that `model_update` and `dr update` set. */
const SENDABLE = new Set(["name", "description", "type", SOURCE_REFERENCE]);

/**
 * How to land the value the plan holds for a field that stays the base's (#2732): said with the fields a
 * landing keeps, since a value the plan set back to the one it first found can't be told from one it
 * never touched. Null when it keeps none.
 */
export function keptHint(merges: ReadonlyArray<FieldMerge>, when: "before" | "after"): string | null {
  // A field the plan changed too was kept because that was asked for: there is nothing to tell.
  const untouched = merges.flatMap((merge) => (merge.kept ?? []).filter((entry) => !entry.bothChanged));
  const fields = [...new Set(untouched.map(({ field }) => field))].sort();
  if (fields.length === 0) return null;
  const sendable = fields.filter((field) => field.startsWith(ATTRIBUTE_PREFIX) || SENDABLE.has(field));
  const ways = [
    sendable.length > 0 && "To land the plan's, send the field with that value (model_update; dr update) in this changeset before it lands.",
    fields.includes(SOURCE_REFERENCE) &&
      "Send a source reference exactly as the plan holds it, sourceSymbol and sourceProvenance included, or send it twice: a value " +
        "that is neither the plan's nor the base's is refused at the landing the first time.",
    fields.includes("accepted_gaps") && "Accepted gaps are set with gap_accept and gap_reopen.",
    fields.some((field) => !sendable.includes(field) && field !== "accepted_gaps") &&
      `No call sets ${fieldList(fields.filter((field) => !sendable.includes(field) && field !== "accepted_gaps"))} on its own.`,
  ].filter(Boolean);
  return when === "before"
    ? `The plan holds the value it first found for ${fieldList(fields)}, so the base's newer one stays. ${ways.join(" ")}`
    : `The base's newer value stayed for ${fieldList(fields)}, where the plan held the value it first found (kept gives both). ` +
        "If the plan's should stand, change the field in a new changeset.";
}

/** The base model a landing reads. */
type BaseModel = LinkedModel & Partial<Pick<Model, "getVirtualProjectionEngine" | "rootPath">>;

/** The base whose links this landing meets: with the changesets it depends on landed, where one is still staged (#1292). */
export async function linkedBase(model: BaseModel, changeset: { dependsOn?: string[] }): Promise<LinkedModel> {
  if (!changeset.dependsOn?.length || !model.getVirtualProjectionEngine) return model;
  return model.getVirtualProjectionEngine().landingBase(model as Model, changeset as Changeset);
}

/** The base's element by layer and id, for the layers the changeset changes an element or a link in, or undefined when it does none. */
export async function baseElements(model: BaseModel, changes: ReadonlyArray<Staged>): Promise<BaseElement | undefined> {
  const updated = changes.filter((change) => ((change.type === "delete" || (change.type === "update" && change.after)) && recordedBefore(change)) || (change.type === "add" && change.after));
  const rows = changes.flatMap((change) => (isLinkChange(change) ? (rowOf(change) ?? []) : []));
  const ends = rows.flatMap((row) => [row.source, row.target]).filter((end) => !isOtherModels(end) && end.includes("."));
  if (updated.length === 0 && ends.length === 0) return undefined;
  const layers = new Map<string, Awaited<ReturnType<BaseModel["getBaseLayer"]>>>();
  for (const name of new Set([...updated.map((change) => change.layerName), ...ends.map((end) => end.split(".")[0])])) layers.set(name, await model.getBaseLayer(name));
  const find = (layer: string, elementId: string) => layers.get(layer)?.getElement(elementId)?.toJSON() as Record<string, unknown> | undefined;
  const by = new Map<string, Map<string, Array<{ toJSON(): unknown }>>>();
  const having = (layer: string, field: "id" | "name", value: string) => {
    const key = `${layer} ${field}`;
    if (!by.has(key)) {
      const its = new Map<string, Array<{ toJSON(): unknown }>>();
      for (const element of layers.get(layer)?.listElements?.() ?? []) its.set(element[field], [...(its.get(element[field]) ?? []), element]);
      by.set(key, its);
    }
    return (by.get(key)!.get(value) ?? []).map((element) => element.toJSON() as Record<string, unknown>);
  };
  return Object.assign(find, { having });
}

/** The merges with the refusals of links, each where no refusal speaks of its element already. */
function withLinks(merges: LandingMerge[], links: LandingMerge[]): LandingMerge[] {
  const refused = new Set(merges.filter(isUnclear).map((merge) => merge.elementId));
  const added = links.filter((link) => !refused.has(link.elementId));
  const over = new Set(added.map((link) => link.elementId));
  return added.length > 0 ? [...merges.filter((merge) => !over.has(merge.elementId)), ...added] : merges;
}

/** A changeset as a landing reads it: its id says where its base index is. */
type LandingPlan = StagedPlan & { id?: string; dependsOn?: string[] };

/** A changeset's staged changes with a reader of its base index and of the changesets it depends on, for link-plan.ts. */
export function stagedPlan(rootPath: string | undefined, plan: LandingPlan): StagedPlan {
  const { id, changes, unstaged } = plan;
  const index = async () => (id ? (await (await import("./changeset-base-index.js")).tryReadBaseIndex(rootPath!, id)).index : undefined);
  const before = async () => {
    const [{ loadDependencyChain }, { StagedChangesetStorage }] = await Promise.all([import("./changeset-dependencies.js"), import("./staged-changeset-storage.js")]);
    const { landed, chain } = await loadDependencyChain(new StagedChangesetStorage(rootPath!), plan as Changeset);
    return [...landed, ...chain].flatMap((changeset) => changeset.changes);
  };
  return { changes, unstaged, ...(rootPath ? { index } : {}), ...(rootPath && plan.dependsOn?.length ? { before } : {}) };
}

/** The links of the plan that this base can't take, or that would be another element's. */
async function linkClashes(model: BaseModel, plan: LandingPlan): Promise<LandingMerge[]> {
  return model.getBaseRelationships ? (await planLinks(await linkedBase(model, plan), stagedPlan(model.rootPath, plan))).clashes : [];
}

/** Whether the index says what the base had before a change was staged: re-baselined after that, it says only what it has had since. */
export const isOfThePlan = (index: BaseIndex, stagedAt: string | undefined): boolean =>
  !(index.rebaselined && Date.parse(index.rebaselined.at) > Date.parse(stagedAt ?? ""));

/**
 * The adds that would be skipped for an element the base had already and has moved to the id, under the same name (#2866). One
 * the base made there since is a copy of the plan's. The plan's base index tells them apart: nothing was at the id when the
 * plan was made, the element is older than that, and an id of its type has lost its element. One that another branch made
 * before then and a merge has brought in since reads the same, so the refusal says both. An element that was at the id
 * then is there again where the change that took it away was unstaged. Re-baselined since the add was staged, the index says
 * nothing of the time before it (`isOfThePlan`): the add is skipped. The index is committed with the plan, so another
 * clone sees the same. Where it is missing, neither is seen.
 */
async function addsWhereMoved(model: BaseModel, plan: LandingPlan, base: BaseElement | undefined): Promise<LandingMerge[]> {
  const beside = plan.changes.flatMap((change) => {
    const now = change.type === "add" && !movedFrom(change) && change.after ? base?.(change.layerName, change.elementId) : undefined;
    return now && now.id !== change.after!.id ? [{ change, now }] : [];
  });
  const index = beside.length > 0 ? await stagedPlan(model.rootPath, plan).index?.() : undefined;
  if (!index) return [];
  const isOlder = (record: Record<string, unknown>) => Date.parse(String(createdAt(record))) <= Date.parse(index.captured);
  const typeOf = (id: string) => id.split(".", 2).join(".");
  // An older version's move doesn't say that it is one.
  const moved = new Set(movesNamed(plan.changes).filter((change) => movedFrom(change)).map((change) => change.elementId));
  return beside.flatMap(({ change, now }) => {
    const { elementId, layerName } = change;
    const left = Object.keys(index.elements).filter((id) => typeOf(id) === typeOf(elementId) && !base!(layerName, id));
    const isBack = !!index.elements[elementId] && !moved.has(elementId) && !plan.changes.some((other) => other.type === "delete" && other.elementId === elementId);
    if (!isOfThePlan(index, change.timestamp) || !isOlder(now) || !(isBack || (!index.elements[elementId] && left.length > 0))) return [];
    const why = `the plan adds ${called({ ...change.after, path: elementId })}, and the base has an older ${called({ name: now.name })} there${isBack ? "" : ", which was not at that id when the plan was made: moved there since, or merged in from another branch"}: the plan's would not be added. changeset_unstage {"changes":[{"elementId":"${elementId}"}]}, and add it under another name if it is still meant`;
    return [{ layer: layerName, elementId, ...unclearMerge(why, [{ field: "id", base: excerpt(now.id), plan: excerpt(change.after!.id) }]) }];
  });
}

/**
 * Reads what landing the changeset's updates does to the elements the base edited (`landingMerges`), and which
 * links it can't land on their own elements (`planLinks`), from the base model as it is now. Writes nothing.
 */
export async function readLandingMerges(
  model: BaseModel,
  changeset: LandingPlan,
  onConflict: OnConflict = "refuse"
): Promise<LandingMerge[]> {
  const base = await baseElements(model, changeset.changes);
  return withLinks(base ? landingMerges(changeset.changes, base, onConflict, changeset.unstaged) : [], [...(await addsWhereMoved(model, changeset, base)), ...(await linkClashes(model, changeset))]);
}

/** `changesKeepingBase`, against the base model as it is now. Writes nothing. */
export async function readChangesKeepingBase<T extends Staged>(
  model: BaseModel,
  changeset: LandingPlan & { changes: ReadonlyArray<T> }
): Promise<KeptBase<T>> {
  const base = await baseElements(model, changeset.changes);
  const kept: KeptBase<T> = base ? changesKeepingBase(changeset.changes, base, changeset.unstaged) : { changes: [...changeset.changes], merges: [], settled: new Set() };
  return { ...kept, merges: withLinks(kept.merges, [...(await addsWhereMoved(model, changeset, base)), ...(await linkClashes(model, changeset))]) };
}
