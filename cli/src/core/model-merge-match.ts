/**
 * Which element of a merge's base, of the other branch and of this one is which (#2935). A dotted id changes with a
 * rename, and another element can take it, so the three are matched by what stays with an element:
 *
 * 1. Its stored id, where no other element of that side has the same. Its type can have changed.
 * 2. Without one of its own, the id that landing its move gave it (`standInId`).
 * 3. Its dotted id, where the stored ids say nothing: one of them is missing, or two elements share it.
 * 4. Its dotted id and its name, where the stored id is new: it was deleted and made again.
 *
 * What none of these tells is not guessed. Its name or creation time at another id only suggests a match: the element has
 * the ones it `maybe` is, for the merge to list.
 */

import { deterministicUUID, namesShareAnId, standInId } from "../utils/id-generator.js";
import type { MergeElement, ModelSide } from "./model-merge.js";

/** One element, as each of the three has it. */
export interface MatchedElement {
  base?: MergeElement;
  theirs?: MergeElement;
  ours?: MergeElement;
  /** Deleted and made again there under its id and name. */
  isRemadeThere?: boolean;
  isRemadeHere?: boolean;
  /** The elements of a side that has it under no id that tells, one of which it may be. */
  maybeTheirs?: MergeElement[];
  maybeOurs?: MergeElement[];
}

const isOneType = (a: MergeElement, b: MergeElement) => a.layer === b.layer && a.type === b.type;
const isOneName = (a: MergeElement, b: MergeElement) => namesShareAnId(a.layer, a.type, String(a.record.name), String(b.record.name));
/** An element without a stored id is given this one when its file is read. */
const hasNoId = (el: MergeElement) => !el.record.id || el.record.id === deterministicUUID(el.path);
const madeAt = (el: MergeElement) => (el.record.metadata as { created_at?: string } | undefined)?.created_at;

/** The stored ids that more than one element has, as an entry copied by hand does: they don't say which is which. */
export function sharedStoredIds(elements: Iterable<MergeElement>): Set<unknown> {
  const [seen, shared] = [new Set<unknown>(), new Set<unknown>()];
  for (const { record } of elements) (seen.has(record.id) ? shared : seen).add(record.id);
  return shared;
}

/** By stored id, without the shared ones. */
function byStoredId(elements: Set<MergeElement>): Map<unknown, MergeElement> {
  const shared = sharedStoredIds(elements);
  return new Map([...elements].filter((el) => !shared.has(el.record.id)).map((el) => [el.record.id, el]));
}

interface SideMatch {
  found: Map<MergeElement, MergeElement>;
  remade: Set<MergeElement>;
  maybe: Map<MergeElement, MergeElement[]>;
  /** The elements of the side that are none of the base's, as far as can be told. */
  left: Set<MergeElement>;
}

/** Finds the base's elements in one side. `places` are the ids that elements have in any of the three. */
function matchSide(base: ModelSide, side: ModelSide, places: ReadonlySet<string>): SideMatch {
  const found: SideMatch["found"] = new Map();
  const remade: SideMatch["remade"] = new Set();
  const gone = new Set(base.elements.values());
  const left = new Set(side.elements.values());
  const pair = (was: MergeElement, is: MergeElement) => {
    found.set(was, is);
    gone.delete(was);
    left.delete(is);
  };
  const pairByStoredId = () => {
    const there = byStoredId(left);
    for (const [id, was] of byStoredId(gone)) {
      const is = there.get(id);
      if (is && was.layer === is.layer) pair(was, is);
    }
  };
  pairByStoredId();

  const moved = byStoredId(new Set([...left].filter((el) => !hasNoId(el))));
  for (const was of moved.size > 0 ? [...gone].filter(hasNoId) : []) {
    const prefix = `${was.layer}.`;
    for (const place of places) {
      const is = place.startsWith(prefix) ? moved.get(standInId(String(was.record.id), place)) : undefined;
      if (!is || !left.has(is)) continue;
      pair(was, is);
      break;
    }
  }

  const sharedInBase = sharedStoredIds(base.elements.values());
  const idsInBase = new Set([...base.elements.values()].map((el) => el.record.id));
  const at = (was: MergeElement) => {
    const is = side.elements.get(was.path);
    return is && left.has(is) && isOneType(was, is) ? is : undefined;
  };
  for (const was of [...gone]) {
    const is = at(was);
    if (is && (hasNoId(is) || is.record.id === was.record.id || (sharedInBase.has(was.record.id) && !idsInBase.has(is.record.id)))) pair(was, is);
  }

  const isUntold = (was: MergeElement) => hasNoId(was) || sharedInBase.has(was.record.id);
  const isMadeWith = (was: MergeElement, is: MergeElement) => !!madeAt(was) && madeAt(was) === madeAt(is);
  // Twice: what is found in between can be what a stored id was copied onto.
  for (const _ of [1, 2]) {
    for (const was of [...gone]) {
      const is = at(was);
      if (!is || !isOneName(was, is)) continue;
      // Another has its stored id, or was made when it was, and the one at its id does not: that one can be it, moved.
      if ([...left].some((el) => el !== is && isOneType(was, el) && (isUntold(was) ? isMadeWith(was, el) && !isMadeWith(was, is) : el.record.id === was.record.id))) continue;
      pair(was, is);
      remade.add(was);
    }
    pairByStoredId();
  }

  const maybe: SideMatch["maybe"] = new Map();
  const idsLeft = new Set([...left].map((el) => el.record.id));
  const sharedThere = sharedStoredIds(side.elements.values());
  const copied = [...left].filter((el) => sharedThere.has(el.record.id));
  for (const was of gone) {
    if (!isUntold(was) && !idsLeft.has(was.record.id) && copied.length === 0) continue;
    const open = [...(isUntold(was) || idsLeft.has(was.record.id) ? left : copied)].filter((el) => el.record.id === was.record.id || isUntold(was) || sharedThere.has(el.record.id));
    let like = open.filter((el) => isOneType(was, el) && (el.record.id === was.record.id || isMadeWith(was, el) || isOneName(was, el)));
    // Given another type too, it has only its creation time.
    if (like.length === 0) like = open.filter((el) => was.layer === el.layer && isMadeWith(was, el));
    // One of its name that was made at another time is not it where one made with it is there.
    const made = like.filter((el) => el.record.id === was.record.id || isMadeWith(was, el));
    if (like.length > 0) maybe.set(was, made.length > 0 ? made : like);
  }
  return { found, remade, maybe, left };
}

/** Every element of the three, once: the other branch's first, in its order. */
export function matchElements(base: ModelSide, theirs: ModelSide, ours: ModelSide): MatchedElement[] {
  const places = new Set([...base.elements.keys(), ...theirs.elements.keys(), ...ours.elements.keys()]);
  const [there, here] = [matchSide(base, theirs, places), matchSide(base, ours, places)];

  // What neither branch has from the base, and both have: made in one and brought to the other, or made in both.
  const added = new Map<MergeElement, MergeElement>();
  const oursById = byStoredId(here.left);
  for (const [id, el] of byStoredId(there.left)) {
    const mine = oursById.get(id);
    if (mine && el.layer === mine.layer) added.set(el, mine);
  }
  const taken = new Set(added.values());
  for (const el of there.left) {
    const mine = ours.elements.get(el.path);
    if (!added.has(el) && mine && here.left.has(mine) && !taken.has(mine) && isOneType(el, mine)) added.set(el, mine);
  }

  const elements: MatchedElement[] = [];
  const isMatched = new Set<MergeElement>();
  for (const was of base.elements.values()) {
    let [theirOne, mine] = [there.found.get(was), here.found.get(was)];
    let [maybeTheirs, maybeOurs] = [there.maybe.get(was), here.maybe.get(was)];
    // The two branches put what it may be at one id: it is that.
    const both = maybeTheirs?.find((el) => (mine ? mine.path === el.path : maybeOurs?.includes(added.get(el)!)) && !isMatched.has(el));
    const mineAt = theirOne && maybeOurs?.find((el) => el.path === theirOne!.path && !isMatched.has(el));
    if (both) {
      theirOne = both;
      mine ??= added.get(both);
    } else if (mineAt) mine = mineAt;
    if (theirOne) maybeTheirs = undefined;
    if (mine) maybeOurs = undefined;
    for (const el of [theirOne, mine]) if (el) isMatched.add(el);
    elements.push({
      base: was,
      theirs: theirOne,
      ours: mine,
      isRemadeThere: there.remade.has(was),
      isRemadeHere: here.remade.has(was),
      maybeTheirs,
      maybeOurs,
    });
  }
  // What one may be is no longer in question where it is another.
  const placed = new Set(isMatched);
  for (const element of elements) {
    for (const key of ["maybeTheirs", "maybeOurs"] as const) {
      const open = element[key]?.filter((el) => !placed.has(el)) ?? [];
      element[key] = open.length > 0 ? open : undefined;
    }
  }
  for (const el of there.left) {
    if (isMatched.has(el)) continue;
    const mine = added.get(el);
    const isFree = mine && !isMatched.has(mine);
    if (isFree) isMatched.add(mine);
    elements.push({ theirs: el, ...(isFree ? { ours: mine } : {}) });
  }
  for (const el of here.left) if (!isMatched.has(el)) elements.push({ ours: el });

  const order = new Map([...theirs.elements.values()].map((el, index) => [el, index]));
  return elements.sort((a, b) => (order.get(a.theirs!) ?? order.size) - (order.get(b.theirs!) ?? order.size));
}
