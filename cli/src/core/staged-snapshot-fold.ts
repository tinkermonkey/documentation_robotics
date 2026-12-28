// The one rule for folding an update into the snapshot an earlier staged change holds: shared by
// MutationHandler (a repeat update, an update of an add) and the staged-changeset storage (#2053, #2238).

import { fieldsOf, sameField, takeFields } from "./landing-merge.js";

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

/**
 * Folds a later update of an element into the one already staged. `before` stays the staged one's, with
 * one exception (#2732): a field the update sets to the value the plan first found, over a value that is
 * neither that one nor the plan's (so a newer one the update saw in the base), is a change from the value
 * it saw. Left as it was, the plan would read as never having changed the field and the landing would
 * keep the base's.
 */
export function foldUpdate(
  staged: { before: Snapshot; after: Snapshot },
  update: { before: Snapshot; after: Snapshot }
): { before: Snapshot; after: Snapshot } {
  const after = foldIntoSnapshot(staged.after, update.before, update.after);
  const [found, planned, seen, left] = [staged.before, staged.after, update.before, update.after].map(fieldsOf);
  const decided = [...new Set([...seen.keys(), ...left.keys()])].filter((field) => {
    const [was, value, over] = [found.get(field), left.get(field), seen.get(field)];
    return !sameField(over, value) && sameField(value, was) && !sameField(over, planned.get(field));
  });
  return { before: decided.length > 0 ? takeFields(staged.before, seen, decided) : staged.before, after };
}
