// The one rule for folding an update into the snapshot an earlier staged change holds: shared by
// MutationHandler (a repeat update, an update of an add) and the staged-changeset storage (#2053, #2238).

import { fieldsOf, landingOver, sameField, setBackFields, takeFields, type RebasedField } from "./landing-merge.js";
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
interface Update {
  before: Snapshot;
  after: Snapshot;
}

/**
 * Folds a later update of an element into the one already staged. `before` stays the staged one's, with
 * one exception (#2732): a field the update sets to the value the plan first found, while the base has
 * another, is a change from the base's value. Left as it was, the plan would read as never having changed
 * the field and the landing would keep the base's. So is any change to a list of entries (accepted gaps),
 * which is put on the base's list (`setBackFields`). `rebased` lists those that land over the base's.
 *
 * `base` is the element as the landing will meet it. Without it, what the update saw stands in: a value
 * that is not the plan's own can only have come from the base.
 */
export function foldUpdate(staged: Update, update: Update, base?: Snapshot): Update & { rebased: RebasedField[] } {
  const after = foldIntoSnapshot(staged.after, update.before, update.after);
  const [found, planned, seen, left] = [staged.before, staged.after, update.before, update.after].map(fieldsOf);
  const now = base ? fieldsOf(base) : new Map([...seen].map(([field, value]) => [field, sameField(value, planned.get(field)) ? found.get(field) : value]));
  const set = setBackFields(found, planned, seen, left, now);
  const fields = [...set.keys()];
  if (fields.length === 0) return { before: staged.before, after, rebased: [] };
  return { before: takeFields(staged.before, now, fields), after: takeFields(after, set, fields), rebased: landingOver(found, set, now) };
}

/**
 * Several updates of one element, as an older version stacked them, as the one update they amount to:
 * each folded into the ones before it, so a value a later one only saw in the base is not taken for the
 * plan's. A snapshot that says nothing about the source reference changes nothing about it (#2335).
 */
export function foldStacked(updates: ReadonlyArray<Update>): Update {
  const [first, ...rest] = updates;
  return rest.reduce<Update>((folded, { before, after }) => {
    const [was, is] = [readStagedSourceReference(before), readStagedSourceReference(after)];
    const [from, to] = [{ ...before }, { ...after }];
    setStagedSourceReference(from, was.value);
    setStagedSourceReference(to, is.present ? is.value : was.value);
    return foldUpdate(folded, { before: from, after: to });
  }, { before: first.before, after: first.after });
}
