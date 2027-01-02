/**
 * What a landing would leave that no plan means, whatever its rows are: a link with nothing at one of its ends, and an
 * element that is there twice (#2866). It is read from the model the changeset comes to, so it needs no account of how
 * the rows came about (two branches merged by git, say). What the base already has is no fault of the changeset.
 */

import { type Change, isLinkChange } from "./changeset.js";
import type { Element } from "./element.js";
import { stable } from "./field-values.js";
import { movedFrom, movedTogether, movesNamed, plannedMoves, replacesUnnamed } from "./landing-merge.js";
import type { Layer } from "./layer.js";
import { isUnrecorded } from "./link-plan.js";
import type { Relationship } from "./relationships.js";
import { sameStoredId } from "../utils/id-generator.js";

/** Every element the plan gives another id, and the change that does. */
function movesOf(own: ReadonlyArray<Change>) {
  return [...plannedMoves(own), ...own.flatMap((change) => (movedFrom(change) ? [{ change, from: movedFrom(change)! }] : []))];
}

const namesOf = (change: Change) => {
  const { source, predicate, target } = (change.after ?? change.before) as Record<"source" | "predicate" | "target", string>;
  return { source, predicate, target };
};

const unstage = (changes: object[]) => `changeset_unstage ${JSON.stringify({ changes })}, then read what the plan still does with changeset_show (a delete left there can be half of a rename) and stage again what is still to do`;

/**
 * What to unstage to take back what the plan does at these ids, if it does anything: with every id its moves join with them, or an
 * element would be left halfway. Two branches can each have moved one, so every row counts and not only the first of an id.
 * `links`: changes of links to take back with them.
 */
export function changesToTakeBack(ids: string[], changes: ReadonlyArray<Change>, links: ReadonlyArray<object> = []): object[] {
  const own = movesNamed(changes.filter((change) => !isLinkChange(change)));
  const moves = movesOf(own);
  const staged = new Set(own.map((change) => change.elementId));
  const together = [...new Set(ids.flatMap((id) => movedTogether(moves, id)))].filter((id) => staged.has(id));
  if (together.length === 0 && links.length === 0) return [];
  // An older version's rows of the links a move takes along don't say so, and would stay behind.
  const along = changes.filter((change) => isLinkChange(change) && isUnrecorded(change)).map(namesOf).filter(({ source, target }) => [...ids, ...together].some((id) => id === source || id === target));
  return [...together.map((elementId) => ({ elementId })), ...new Map([...along, ...links].map((link) => [stable(link), link])).values()];
}

/** {@link changesToTakeBack} as the call to make, and what to do after it. */
export function takeBack(ids: string[], changes: ReadonlyArray<Change>, links: ReadonlyArray<object> = []): string | undefined {
  const own = changesToTakeBack(ids, changes, links);
  return own.length > 0 ? unstage(own) : undefined;
}

/** An error of a relationship with no element at one end, with the links it is about and what to do. Any other error as it is. */
export function withoutEnd(message: string, links: ReadonlyArray<Relationship>, changes: ReadonlyArray<Change>): string {
  const [, side, id] = /Relationship (source|target) element '(.+)' not found$/.exec(message) ?? [];
  if (!id) return message;
  const its = links.filter((link) => link[side as "source" | "target"] === id);
  if (its.length === 0) return message;
  const way = takeBack([id], changes) ?? unstage(its.map(({ source, predicate, target }) => ({ source, predicate, target })));
  return `${message}: nothing would be at that end of ${its.map((link) => `${link.source} ${link.predicate} ${link.target}`).join(", ")}. ${way}`;
}

/**
 * The elements that are at two ids after the changes, and were not in the base: with one name and the same content, and
 * moved to one of the ids by the plan. Without a move they are two elements that read alike.
 */
export function elementsTwice(base: Layer | undefined, left: Layer | undefined, changes: ReadonlyArray<Change>): string[] {
  const placesOf = (layer: Layer | undefined) => {
    const places = new Map<string, Element[]>();
    for (const element of layer?.listElements() ?? []) {
      const key = stable([element.type, element.name, element.description, element.attributes]);
      places.set(key, [...(places.get(key) ?? []), element]);
    }
    return places;
  };
  const before = placesOf(base);
  const own = movesNamed(changes.filter((change) => !isLinkChange(change)));
  // Two branches can each have moved another element to one id: every row says which, and not only what they come to.
  const moves = [...movesOf(own), ...changes.flatMap((change) => (!isLinkChange(change) && movedFrom(change) ? [{ change, from: movedFrom(change)! }] : []))];
  return [...placesOf(left)].flatMap(([key, its]) => {
    if (its.length < 2 || its.length <= (before.get(key)?.length ?? 0)) return [];
    const ids = its.map((element) => element.path);
    // An older version's row doesn't say whose content it brings: that it was created at another time does.
    const brought = own.some((change) => change.type === "update" && ids.includes(change.elementId) && replacesUnnamed(change));
    // Where the plan says which element it moved, another that reads the same is no copy of it.
    const isCopied = ({ change, from }: (typeof moves)[number]) => !change.madeOn || its.some((element) => element.path !== change.elementId && sameStoredId(String(from.id), element.id, element.path));
    if (!brought && !moves.some((move) => ids.includes(move.change.elementId) && move.from.name === its[0].name && isCopied(move))) return [];
    const way = takeBack(ids, changes);
    return [`"${its[0].name}" would be there ${its.length === 2 ? "twice" : `${its.length} times`}, at ${ids.join(" and ")}${way ? `. ${way}` : ""}`];
  });
}
