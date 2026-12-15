// The one rule for folding an update into the snapshot an earlier staged change holds: shared by
// MutationHandler (a repeat update, an update of an add) and the staged-changeset storage (#2053, #2238).

/**
 * An element snapshot staged earlier (an add, or an update), with a later update applied: the top-level keys the update
 * changed (before vs after) take their new value, and a key the update cleared is removed. Keys the
 * update did not touch keep the earlier snapshot's own value, so its shape is preserved.
 */
export function foldIntoSnapshot(
  earlierAfter: Record<string, unknown>,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined
): Record<string, unknown> {
  const folded = { ...earlierAfter };
  const b = before ?? {};
  const a = after ?? {};
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (JSON.stringify(b[key]) === JSON.stringify(a[key])) continue;
    if (a[key] === undefined) {
      delete folded[key];
    } else {
      folded[key] = a[key];
    }
  }
  // A cleared source reference is written as `source_reference: null`; drop the legacy camelCase key
  // so it cannot shadow it.
  if ("source_reference" in a && JSON.stringify(b.source_reference) !== JSON.stringify(a.source_reference)) {
    delete folded.sourceReference;
  }
  return folded;
}
