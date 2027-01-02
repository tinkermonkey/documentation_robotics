// The one rule for folding an update into the snapshot an earlier staged change holds: shared by
// MutationHandler (a repeat update, an update of an add) and the staged-changeset storage (#2053, #2238).

import type { Change } from "./changeset.js";
// landing-merge.ts imports this module too: neither may use the other while it loads, only inside functions.
import { sameField } from "./field-values.js";
import { fieldsOf, isElementRecord, landingOver, setBackFields, takeFields, withUsableBefore, type RebasedField, takerOf } from "./landing-merge.js";
import { readStagedSourceReference, setStagedSourceReference } from "./staged-source-reference.js";

type Snapshot = Record<string, unknown>;

/** Lays over `target` the keys that differ between `before` and `after`: a new value, or a removal. */
function overlay(target: Snapshot, before: Snapshot, after: Snapshot): Snapshot {
  const result = { ...target };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    if (after[key] === undefined) delete result[key];
    else result[key] = after[key];
  }
  return result;
}

/**
 * An element snapshot staged earlier (an add, or an update), with a later update applied: the fields the
 * update changed (before vs after) take their new value, each attribute on its own, and one the update
 * cleared is removed. What the update did not touch keeps the earlier snapshot's own value: a value the
 * update only saw, a newer one of the base's say, is not taken for a change of the plan's (#2732).
 */
export function foldIntoSnapshot(earlierAfter: Snapshot, before: Snapshot | undefined, after: Snapshot | undefined): Snapshot {
  const b = before ?? {};
  const a = after ?? {};
  const folded = overlay(earlierAfter, { ...b, attributes: undefined }, { ...a, attributes: undefined });
  const attributes = (snapshot: Snapshot) => (snapshot.attributes ?? {}) as Snapshot;
  const merged = overlay(attributes(earlierAfter), attributes(b), attributes(a));
  if (earlierAfter.attributes !== undefined || Object.keys(merged).length > 0) folded.attributes = merged;
  // A cleared source reference is written as `source_reference: null`; drop the legacy camelCase key
  // so it cannot shadow it.
  if ("source_reference" in a && JSON.stringify(b.source_reference) !== JSON.stringify(a.source_reference)) {
    delete folded.sourceReference;
  }
  return folded;
}

/** A staged update's two snapshots. */
export interface SnapshotUpdate {
  before: Snapshot;
  after: Snapshot;
  /** The element it was made on, where it says so (`Change.madeOn`): another than `before`'s when it replaces that one (`takerOf`). */
  madeOn?: Snapshot;
}

/**
 * Folds a later update of an element into the one already staged. `before` stays the staged one's, with
 * one exception (#2732): a field the update sets to the value the plan first found, while the base has
 * another, is a change from the base's value. Left as it was, the plan would read as never having changed
 * the field and the landing would keep the base's. So is any change to a list of entries (accepted gaps),
 * which is put on the base's list (`setBackFields`). `rebased` lists those that land over the base's.
 *
 * One that replaces the element (`takerOf`) lands whole whatever the base has, so its `before` is kept
 * as it is (#2775). Once the base has the element that took the id, the caller sends the edit it is (`asItLands`).
 *
 * `base` is the element as the landing will meet it. Without it, what the update saw stands in: a value
 * that is not the plan's own can only have come from the base.
 */
export function foldUpdate(staged: SnapshotUpdate, update: SnapshotUpdate, base?: Snapshot): SnapshotUpdate & { rebased: RebasedField[] } {
  const after = foldIntoSnapshot(staged.after, update.before, update.after);
  if (takerOf(staged)) return { before: staged.before, after, madeOn: staged.madeOn, rebased: [] };
  const madeOn = staged.madeOn ? { madeOn: staged.madeOn } : {};
  const [found, planned, seen, left] = [staged.before, staged.after, update.before, update.after].map(fieldsOf);
  const now = base ? fieldsOf(base) : new Map([...seen].map(([field, value]) => [field, sameField(value, planned.get(field)) ? found.get(field) : value]));
  const set = setBackFields(found, planned, seen, left, now);
  const fields = [...set.keys()];
  if (fields.length === 0) return { before: staged.before, after, ...madeOn, rebased: [] };
  return { before: takeFields(staged.before, now, fields), after: takeFields(after, set, fields), ...madeOn, rebased: landingOver(found, set, now) };
}

/**
 * Several updates of one element, as an older version stacked them, as the one update they amount to:
 * each folded into the ones before it, so a value a later one only saw in the base is not taken for the
 * plan's. A snapshot that says nothing about the source reference changes nothing about it (#2335). A
 * later one that recorded no element it was made on is read as made on what the ones before it leave
 * (#2765): its snapshot is the plan's last word, and against the base it could read as no change.
 */
export function foldStacked(updates: ReadonlyArray<SnapshotUpdate>): SnapshotUpdate {
  const [first, ...rest] = updates;
  return rest.reduce<SnapshotUpdate>((folded, update) => {
    const { before, after } = withUsableBefore(update, folded.after);
    const [was, is] = [readStagedSourceReference(before), readStagedSourceReference(after)];
    const [from, to] = [{ ...before }, { ...after }];
    setStagedSourceReference(from, was.value);
    setStagedSourceReference(to, is.present ? is.value : was.value);
    return foldUpdate(folded, { before: from, after: to });
  }, first);
}

/**
 * A plan's changes with the several updates of one element an older version stacked read as the one
 * they amount to ({@link foldStacked}), in the first one's place: what the next write of that element
 * makes of them in the file. The landing and the views read a plan through it, so they say the same before
 * and after that write (#2765). It leaves alone an element the plan also adds or deletes, as the write
 * does (but for a delete that says no more than an update beside it), and one whose first update has no usable `before`: that one lands whole, on the base the write
 * would give it as its `before`.
 * Returns the changes in the order given, and the same objects but for the ones it folds.
 */
export function foldStackedUpdates<T extends Change & { sequenceNumber?: number }>(changes: ReadonlyArray<T>): T[] {
  const byElement = new Map<string, T[]>();
  for (const change of changes) {
    if (change.type.startsWith("relationship-")) continue;
    const key = `${change.layerName}\u0000${change.elementId}`;
    byElement.set(key, [...(byElement.get(key) ?? []), change]);
  }
  const folded = new Map<T, T | undefined>();
  for (const own of byElement.values()) {
    // Another branch deleted or moved the element whose id an update gives away: that takes it out already (#2866).
    const taker = own.find((c) => c.type === "update" && takerOf(c));
    // Not a delete of the taker: an older version's has the stored id of the one that was there.
    const isRepeat = ({ type, before }: T) => type === "delete" && before?.id === taker?.before?.id && before?.name !== taker?.after?.name;
    for (const change of taker ? own.filter(isRepeat) : []) folded.set(change, undefined);
    if (own.length < 2 || own.some((c) => c.type !== "update" || !c.after)) continue;
    const [first, ...rest] = own
      .map((change, index) => ({ change, at: change.sequenceNumber ?? index }))
      .sort((a, b) => a.at - b.at)
      .map(({ change }) => change);
    if (!isElementRecord(first.before)) continue;
    const { before, after } = foldStacked([first, ...rest] as SnapshotUpdate[]);
    folded.set(first, { ...first, before, after, timestamp: rest[rest.length - 1].timestamp });
    for (const change of rest) folded.set(change, undefined);
  }
  if (folded.size === 0) return [...changes];
  return changes.flatMap((change) => (folded.has(change) ? (folded.get(change) ?? []) : change));
}
