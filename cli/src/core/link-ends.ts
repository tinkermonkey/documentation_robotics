/**
 * The elements at the ends of a staged link (#2866).
 *
 * A link names its ends by their dotted ids, and the base can move an element to another id, or give its id to
 * another, between the staging and the landing. So a staged relationship-add or -delete records which element was
 * at each end (`Change.madeOn`, {@link LinkEnds}), and the landing compares, element by element, what the plan and
 * the base each did to the links with what applying the plan's changes would leave ({@link misplacedLinks}).
 */

import { sameStoredId, standInId } from "../utils/id-generator.js";
import { type Change, isLinkChange, type StagedChange } from "./changeset.js";
import { sameField } from "./field-values.js";
import { asItLands, landedId, type LandingMerge, madeAgain, nameFitsId, neverUpdated, plannedMoves, takerOf } from "./landing-merge.js";
import { compareLink, type LinkEdit, type LinkState, sameLinkState } from "./link-comparison.js";
import { foldStackedUpdates } from "./staged-snapshot-fold.js";

/** The element at one end of a staged link, as the plan had it. */
export interface LinkEnd {
  /** Its stored id. One its model file leaves out is made from the path (`path`, else the link's own end). */
  id: string;
  name: string;
  /** The dotted id it had when it had that stored id, where that is another than the link's end: the plan moves it. */
  path?: string;
  /**
   * When this was staged the base had no such element, and this plan, or one it depends on, adds it. Another plan may
   * land it first, with another stored id. Not refreshed: it says what was so then.
   */
  added?: true;
}

/** `Change.madeOn` of a link: each end that is an element of this model. */
export interface LinkEnds {
  source?: LinkEnd;
  target?: LinkEnd;
}

const ENDS = ["source", "target"] as const;

export interface Row {
  source: string;
  predicate: string;
  target: string;
  layer?: string;
  targetLayer?: string;
  properties?: Record<string, unknown>;
}

/** The link a staged change adds or deletes, as it names it. */
function rowOf(change: Change): Row | undefined {
  const data = (change.type === "relationship-delete" ? (change.before ?? change.after) : change.after) as Partial<Row> | undefined;
  return data?.source && data.predicate && data.target ? (data as Row) : undefined;
}

/** The elements a staged link was made on. */
export const linkEnds = (change: Pick<Change, "madeOn">): LinkEnds => (change.madeOn ?? {}) as LinkEnds;

/** Whether two records of a link's end are of one element. An end with no record can't be told from another. */
function sameEnd(one: LinkEnd | undefined, other: LinkEnd | undefined, at: string): boolean {
  return !one?.id || !other?.id || sameStoredId(one.id, other.id, at) || sameStoredId(other.id, one.id, at);
}

/** Whether `ends` are the elements a staged link was made on, for a link named `row`. */
export function madeOnEnds(change: Pick<Change, "madeOn">, ends: LinkEnds, row: { source: string; target: string }): boolean {
  return ENDS.every((end) => sameEnd(linkEnds(change)[end], ends[end], row[end]));
}

/**
 * For each removal among a plan's changes, in order, the add that puts the link where the plan moved an end of it,
 * unless the plan removes it there again. The two are one move: the removal alone loses the link, and the add alone
 * doesn't say the base had it.
 */
export function carriedLinks<T extends Change>(changes: ReadonlyArray<T>): Map<T, T> {
  const adds = new Map<string, number[]>();
  const lastRemoved = new Map<string, number>();
  changes.forEach((change, at) => {
    if (change.type === "relationship-delete") lastRemoved.set(change.elementId, at);
    else if (change.type === "relationship-add") for (const key of linkKeys(change)) adds.set(key, [...(adds.get(key) ?? []), at]);
  });
  const carried = new Map<T, T>();
  if (adds.size === 0) return carried;
  changes.forEach((removal, at) => {
    if (removal.type !== "relationship-delete") return;
    const to = [...new Set(linkKeys(removal).flatMap((key) => adds.get(key) ?? []))]
      .sort((one, other) => one - other)
      .find((add) => add > at && carriesLink(changes[add], removal) && (lastRemoved.get(changes[add].elementId) ?? -1) < add);
    if (to !== undefined) carried.set(removal, changes[to]);
  });
  return carried;
}

/** Finds a plan's adds or removals of the link between these elements, in order, whatever ids they had then. */
export function changesByLink<T extends Change>(changes: ReadonlyArray<T>, type: "relationship-add" | "relationship-delete"): (row: Row, ends: LinkEnds) => T[] {
  // Read once, and only when asked: a call can add or move thousands of links.
  let byKey: Map<string, T[]> | undefined;
  return (row, ends) => {
    if (!byKey) {
      byKey = new Map();
      for (const change of changes) if (change.type === type) for (const key of linkKeys(change)) byKey.set(key, [...(byKey.get(key) ?? []), change]);
    }
    const found = byKey;
    return [...new Set(linkKeys({ type, elementId: "", layerName: "", after: { ...row }, madeOn: { ...ends } }).flatMap((key) => found.get(key) ?? []))];
  };
}

/** What a staged link is looked up by: its elements, each by its stored id and by the one a landing may give it in its place. */
export function linkKeys(change: Change): string[] {
  const [row, ends] = [rowOf(change), linkEnds(change)];
  if (!row) return [];
  const ids = (end: (typeof ENDS)[number]): string[] => {
    const made = ends[end];
    return made?.id ? [...new Set([made.id, standInId(made.id, row[end]), ...(made.path ? [standInId(made.id, made.path)] : [])])] : isOtherModels(row[end]) ? [row[end]] : [];
  };
  return ids("source").flatMap((source) => ids("target").map((target) => `${source}\u0000${row.predicate}\u0000${target}`));
}

/** Whether a link's end is an element of another model (`@model/id`): no plan or base of this one moves it. */
const isOtherModels = (end: string): boolean => end.startsWith("@");

/** Whether `add` puts the link `removal` took from where the plan found it where the plan moved an end of it. */
function carriesLink(add: Change, removal: Change): boolean {
  const [to, from] = [add, removal].map((change) => ({ row: rowOf(change), ends: linkEnds(change) }));
  return (
    add.type === "relationship-add" && removal.type === "relationship-delete" && !!to.row && to.row.predicate === from.row?.predicate &&
    ENDS.some((end) => !!to.ends[end]?.path) &&
    ENDS.every((end) => (isOtherModels(to.row![end]) ? to.row![end] === from.row![end] : !!to.ends[end]?.id && !!from.ends[end]?.id && sameEnd(from.ends[end], to.ends[end], from.row![end])))
  );
}

type ElementRecord = Record<string, unknown>;

/** An element where it is, known by its own stored id, whatever id it lands with there. */
interface Held extends LinkEnd {
  /** The base's record, for one the plan didn't put there. */
  record?: ElementRecord;
}

/** The base's element by its dotted or its stored id. */
type BaseLookup = (id: string) => ElementRecord | undefined;

/** Which element is at each dotted id: in the base, and as staged changes applied to it leave it. */
export class ElementsById {
  /** What the applied changes left at an id: null where they took the element away. */
  private readonly held = new Map<string, Held | null>();
  /** The dotted ids an applied change left an element at, by its stored id. */
  private readonly places = new Map<string, Set<string>>();
  /** The last element a change took from an id. */
  private readonly left = new Map<string, Held>();
  /** Stored ids of the plan's that stand for an element the base has already, under the base's. */
  readonly aliases = new Map<string, string>();

  constructor(private readonly base: BaseLookup) {}

  /** The dotted id a link's end names, which it may do by stored id. */
  pathOf(end: string): string {
    return (this.base(end)?.path as string | undefined) ?? end;
  }

  at(end: string): Held | undefined {
    const path = this.pathOf(end);
    // Named by its stored id, a link's end is that element wherever the changes put it. The landing names one that
    // is nowhere any more by the path it had (`Layer.settleStoredIds`).
    if (path !== end) return this.wherever(end)?.held ?? this.held.get(path) ?? undefined;
    const held = this.held.get(path);
    return held === undefined ? this.inBase(path) : (held ?? undefined);
  }

  /** The element at an id, as a staged link records it. */
  endAt(end: string): LinkEnd | undefined {
    return asEnd(this.at(end));
  }

  /** The element last taken from an id where there is none now. */
  lastAt(end: string): Held | undefined {
    return this.at(end) ?? this.left.get(this.pathOf(end));
  }

  /** Where the element with this stored id is. */
  wherever(id: string): { path: string; held: Held } | undefined {
    for (const path of this.places.get(id) ?? []) return { path, held: this.held.get(path)! };
    const record = this.base(id);
    const path = record?.path as string | undefined;
    return record?.id === id && path && !this.held.has(path) ? { path, held: this.inBase(path)! } : undefined;
  }

  /** Every dotted id an applied change named. */
  changed(): string[] {
    return [...this.held.keys()];
  }

  private put(path: string, held: Held | null): void {
    const was = this.held.get(path);
    if (was) this.places.get(was.id)?.delete(path);
    this.held.set(path, held);
    if (held) (this.places.get(held.id) ?? this.places.set(held.id, new Set()).get(held.id)!).add(path);
  }

  apply(change: Change): void {
    if (isLinkChange(change)) return;
    const path = this.pathOf(change.elementId);
    const now = this.at(path);
    if (change.type === "delete") {
      if (now) this.left.set(path, now);
      this.put(path, null);
      return;
    }
    if (!change.after) return;
    const name = String(change.after.name ?? "");
    if (change.type === "add") {
      const from = change.madeOn;
      if (now) {
        // The landing skips an add of an element that is there: links to the plan's are to that one, if it is the same.
        if (!from?.id && !nameFitsId(path, name, now.name)) return;
        if (!from?.id) this.aliases.set(String(change.after.id), now.id);
        else if (now.id === landedId(from, path)) this.aliases.set(String(from.id), now.id);
        return;
      }
      this.put(path, from?.id ? movedFrom(from, path, name) : { id: String(change.after.id ?? path), name });
      return;
    }
    const taker = takerOf(now?.record ? asItLands(change, now.record) : change);
    if (taker) this.put(path, movedFrom(taker, path, name));
    else if (now) {
      const landed = takerOf(change);
      if (landed) this.aliases.set(String(landed.id), now.id);
      this.put(path, now);
    }
  }

  private inBase(path: string): Held | undefined {
    const record = this.base(path);
    return record ? { id: String(record.id), name: String(record.name ?? ""), record } : undefined;
  }
}

function movedFrom(from: ElementRecord, path: string, name: string): Held {
  return { id: String(from.id), name, ...(from.path && from.path !== path ? { path: String(from.path) } : {}) };
}

/** A model's layers, as the base or as the changesets a plan depends on leave them. */
export interface LayerSource {
  getLayerNames?(): string[];
  getBaseLayer(name: string): Promise<{ getElement(id: string): { toJSON(): unknown } | undefined } | undefined>;
}

/** Looks up the base's elements at these links' ends, reading only the layers they can be in. */
async function lookupFor(model: LayerSource, rows: Iterable<Row>, changes: ReadonlyArray<Change> = []): Promise<BaseLookup> {
  const names = new Set(changes.filter((change) => !isLinkChange(change)).map((change) => change.layerName));
  for (const row of rows) {
    for (const [end, layer] of [[row.source, row.layer], [row.target, row.targetLayer ?? row.layer]] as const) {
      const dotted = end.includes(".") && !end.startsWith("@") ? end.slice(0, end.indexOf(".")) : layer;
      if (dotted) names.add(dotted);
    }
  }
  const known = model.getLayerNames ? new Set(model.getLayerNames()) : undefined;
  const layers = new Map<string, Awaited<ReturnType<LayerSource["getBaseLayer"]>>>();
  for (const name of names) if (!known || known.has(name)) layers.set(name, await model.getBaseLayer(name));
  const found = new Map<string, ElementRecord | undefined>();
  return (id) => {
    if (!found.has(id)) {
      const own = layers.get(id.slice(0, Math.max(0, id.indexOf("."))));
      const element = own?.getElement(id) ?? (own ? undefined : [...layers.values()].map((layer) => layer?.getElement(id)).find(Boolean));
      found.set(id, element ? (element.toJSON() as ElementRecord) : undefined);
    }
    return found.get(id);
  };
}

const asEnd = (held: Held | undefined): LinkEnd | undefined => (held ? { id: held.id, name: held.name, ...(held.path ? { path: held.path } : {}) } : undefined);

/**
 * The changes with the elements at each link's ends recorded: for a link added, those the plan has there once the
 * changes are staged; for one deleted, those it had before (or, where a delete staged first took one away, that
 * one). An end that is no element of this model is left out. `staged` is the plan before the changes, `left` what
 * stays of it, `model` the base as the landing will meet it, with what the changesets it depends on do (`plannedBefore`),
 * and `now` as it is. An end the change says already is left as it is.
 */
export async function stampLinkEnds<T extends Change>(changes: ReadonlyArray<T>, staged: ReadonlyArray<Change>, left: ReadonlyArray<Change>, model: LayerSource & { plannedBefore?: ReadonlyArray<ReadonlyArray<Change>> }, now: LayerSource = model): Promise<T[]> {
  const rows = changes.filter(isLinkChange).flatMap((change) => rowOf(change) ?? []);
  if (rows.length === 0) return [...changes];
  const base = await lookupFor(model, rows);
  const has = now === model ? base : await lookupFor(now, rows);
  const [before, after] = [new ElementsById(base), new ElementsById(base)];
  for (const change of staged) before.apply(change);
  for (const change of [...left, ...changes]) after.apply(change);
  const makes = new Set([...(model.plannedBefore ?? []), [...left, ...changes]].flatMap(madeBy));
  return changes.map((change) => {
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    if (!row) return change;
    const held = (end: string): LinkEnd | undefined => {
      const found = asEnd(change.type === "relationship-add" ? after.at(end) : before.lastAt(end));
      return found && makes.has(found.id) && !has(found.id) ? { ...found, added: true } : found;
    };
    const said = linkEnds(change);
    const [source, target] = [said.source ?? held(row.source), said.target ?? held(row.target)];
    return source || target ? { ...change, madeOn: { ...(source ? { source } : {}), ...(target ? { target } : {}) } } : change;
  });
}

/** The stored ids of the elements these changes make, not those they move from another id. */
function madeBy(changes: ReadonlyArray<Change>): string[] {
  const moved = new Set<Change>(plannedMoves(changes).map(({ change }) => change));
  return changes.flatMap((change) => (change.type === "add" && !change.madeOn && !moved.has(change) && change.after?.id ? [String(change.after.id)] : []));
}

/** What reads a link's end as a dotted id. */
export type EndReader = (end: string) => string;

/** Reads the ends of these links that are stored ids as the dotted ids the model has those elements at now. */
export async function endReader(model: LayerSource, rows: ReadonlyArray<Row>): Promise<EndReader> {
  const byId = rows.filter((row) => ENDS.some((end) => !row[end].includes(".")));
  if (byId.length === 0) return (end) => end;
  const base = await lookupFor(model, byId);
  const paths = new Map(byId.flatMap((row) => ENDS.map((end) => [row[end], (base(row[end])?.path as string | undefined) ?? row[end]] as const)));
  return (end) => paths.get(end) ?? end;
}

/** Whether the model has these elements at the ends of the link `row` names. */
export async function hasEndsAt(model: LayerSource, ends: LinkEnds, row: Row): Promise<boolean> {
  const base = await lookupFor(model, [row]);
  return ENDS.every((end) => {
    const there = base(row[end]);
    return !ends[end] || (!!there && sameEnd(ends[end], { id: String(there.id), name: String(there.name ?? "") }, row[end]));
  });
}

/** The rows of these that are the link `row` names, however either spells its ends. */
export function rowsOfLink<T extends Row>(rows: ReadonlyArray<T>, row: Pick<Row, "source" | "target"> & { predicate?: string }, pathOf: EndReader): T[] {
  const [source, target] = [pathOf(row.source), pathOf(row.target)];
  return rows.filter((other) => (!row.predicate || other.predicate === row.predicate) && pathOf(other.source) === source && pathOf(other.target) === target);
}

/** The links `changes` leave of `rows`, as a landing applies them. `pathOf` reads an end named by stored id. */
export function applyLinkChanges<T extends Row>(rows: ReadonlyArray<T>, changes: ReadonlyArray<Change>, pathOf: EndReader = (end) => end): Array<T | Row> {
  const key = (row: Row) => `${pathOf(row.source)}\u0000${row.predicate}\u0000${pathOf(row.target)}`;
  const left = new Map<string, T | Row>();
  /** The links that have been at each id, some gone since. */
  const byEnd = new Map<string, Set<string>>();
  const put = (row: T | Row) => {
    left.set(key(row), row);
    for (const end of [pathOf(row.source), pathOf(row.target)]) (byEnd.get(end) ?? byEnd.set(end, new Set()).get(end)!).add(key(row));
  };
  rows.forEach(put);
  for (const change of changes) {
    if (change.type === "delete") {
      const path = pathOf(change.elementId);
      for (const at of byEnd.get(path) ?? []) left.delete(at);
      byEnd.delete(path);
      continue;
    }
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    if (!row) continue;
    if (change.type === "relationship-delete") left.delete(key(row));
    else if (!left.has(key(row))) put(row);
  }
  return [...left.values()];
}

/** A link by the elements at its ends, and the row that names it. */
interface Link {
  source: string;
  predicate: string;
  target: string;
  row: Row;
  /** The elements the plan recorded at its ends. */
  ends?: LinkEnds;
}

/** What the plan does to a link: the removal and the add it stages, and what they come to. */
interface PlannedLink extends LinkEdit {
  removed?: Link;
  added?: Link;
  /** Every add of it: the base may have moved an element between two. */
  adds: Link[];
  /** Removed and added where the plan moves an end: it goes along with the element. */
  carried?: boolean;
  /** Removed, and in the end made again as it was found. */
  putBack?: boolean;
  /** Removed at one id, and once more at another the base has moved it to since: a rename then carried it along. */
  removedTwice?: boolean;
}

const stateOf = (link: Link | undefined): LinkState => (link ? { ...(link.row.properties ? { properties: link.row.properties } : {}) } : null);
/** A link's properties, as a refusal shows them. */
const properties = (state: LinkState): string => (sameField(state?.properties, undefined) ? "no properties" : JSON.stringify(state!.properties));
const linkKey = (link: Pick<Link, "source" | "predicate" | "target">) => `${link.source}\u0000${link.predicate}\u0000${link.target}`;
const triple = (link: Link) => `${link.row.source} ${link.predicate} ${link.row.target}`;

/** The base model whose links a landing reads. */
export type LinkedModel = LayerSource & { getBaseRelationships?(): ReadonlyArray<Row> };

/**
 * What the plan does to each link, by the elements it was staged on. A removal says what the plan found, or what
 * the base had by then; an add with no removal before it, that it found none.
 */
function plannedLinks(plan: ReadonlyArray<Change>, madeOn: (change: Change, end: (typeof ENDS)[number], row: Row) => string): Map<string, PlannedLink> {
  const links = new Map<string, PlannedLink>();
  for (const change of plan) {
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    if (!row) continue;
    const link: Link = { source: madeOn(change, "source", row), predicate: row.predicate, target: madeOn(change, "target", row), row, ends: linkEnds(change) };
    const key = linkKey(link);
    const did = links.get(key);
    if (change.type === "relationship-delete") {
      // A part that takes neither the element's delete nor the link's: brought along and removed there, nothing is done to it.
      if (did?.added && !did.removed && ENDS.some((end) => !!did.added!.ends?.[end]?.path)) {
        links.delete(key);
        continue;
      }
      const twice = !!did?.removed && !did.added && triple(did.removed) !== triple(link);
      links.set(key, { found: [...(did?.found ?? []), stateOf(link)], leaves: null, removed: did?.removed ?? link, adds: did?.adds ?? [], ...(twice || did?.removedTwice ? { removedTwice: true } : {}) });
      continue;
    }
    const moved = ENDS.some((end) => !!linkEnds(change)[end]?.path);
    // What the plan removed before the base moved it stays removed, though its rename carried what it found there.
    const leaves = did?.removedTwice && moved ? null : stateOf(link);
    // Put back as it was where nothing moves it, and left so, it is there whatever the base did: the plan had none itself.
    const putBack = !!did?.removed && !moved && sameLinkState(did.found[0], leaves);
    links.set(key, { ...did, found: did?.found ?? [null], leaves, putBack, added: link, adds: [...(did?.adds ?? []), link], ...(did?.removed && moved ? { carried: true } : {}) });
  }
  for (const link of links.values()) if (link.putBack) link.found = [...link.found, null];
  return links;
}

/**
 * The refusals of a landing that would leave a link on another element than the one it was made on (#2866), lose
 * one, or bring back one the base removed. Each link, by the elements at its ends, should be after the landing what
 * the plan and the base make of it together (`compareLink`), its properties included; where applying the plan's
 * changes by their dotted ids leaves something else, or the two disagree, the landing is refused. Only links at an id
 * the plan changes or links are read, and only between elements that are there afterwards: a deleted element takes
 * its links with it.
 *
 * A link staged before the ends were recorded, or by an older version since, is taken to be on the elements its
 * ids name now, so it lands as it did.
 */
export async function misplacedLinks(model: LinkedModel, changes: ReadonlyArray<Change & Partial<Pick<StagedChange, "sequenceNumber">>>): Promise<LandingMerge[]> {
  if (!model.getBaseRelationships || !changes.some((change) => change.madeOn)) return [];
  const plan = foldStackedUpdates([...changes].sort((a, b) => (a.sequenceNumber ?? 0) - (b.sequenceNumber ?? 0)));
  const planRows = plan.filter(isLinkChange).flatMap((change) => rowOf(change) ?? []);
  const near = await lookupFor(model, planRows, plan);
  const touched = new Set<string>();
  for (const id of [...plan.filter((change) => !isLinkChange(change)).map((change) => change.elementId), ...planRows.flatMap((row) => [row.source, row.target])]) {
    touched.add(id);
    const found = near(id);
    if (found) touched.add(String(found.id)).add(String(found.path));
  }
  const baseRows = model.getBaseRelationships().filter((row) => touched.has(row.source) || touched.has(row.target));
  if (baseRows.length === 0 && planRows.length === 0) return [];

  const base = await lookupFor(model, [...planRows, ...baseRows], plan);
  const [before, after] = [new ElementsById(base), new ElementsById(base)];
  for (const change of plan) after.apply(change);
  const aliases = new Map(after.aliases);
  const known = (id: string): string => aliases.get(id) ?? id;
  const names = new Map<string, string>();
  // Said by any link, it is so for the element: another branch's plan may have staged one when its base had it.
  const added = new Set(plan.filter(isLinkChange).flatMap((change) => ENDS.flatMap((end) => (linkEnds(change)[end]?.added ? [linkEnds(change)[end]!.id] : []))));

  /** The stored id of the element a plan's link was made on at an end, as the base knows it. */
  const madeOn = (change: Change, end: (typeof ENDS)[number], row: Row): string => {
    const at = row[end];
    const made = linkEnds(change)[end];
    const held = (change.type === "relationship-add" ? after : before).at(at);
    if (!made?.id) return known(held?.id ?? at);
    names.set(made.id, made.name);
    if (held && !aliases.has(made.id) && held.id !== made.id && !after.wherever(made.id) && !base(made.id)) {
      // Gone, it is the one made under its id and name (or, where a plan adds it, a name that gives the id) instead, by the base since or by the plan. One the base had all
      // along took both from it, unless the base never had the link's own and nothing was done to the one there since
      // it was made: then another plan made it first.
      const again = held.record ? (added.has(made.id) && neverUpdated(held.record)) || madeAgain(change, { name: made.name }, held.record) : !held.path;
      if (sameEnd(made, held, at) || (again && nameFitsId(before.pathOf(at), made.name, held.name))) aliases.set(made.id, held.id);
    }
    return known(made.id);
  };
  const linked = (elements: ElementsById, rows: ReadonlyArray<Row>): Map<string, Link> => {
    const id = (end: string) => {
      const held = elements.at(end);
      if (held) names.set(held.id, held.name);
      return known(held?.id ?? end);
    };
    return new Map(rows.map((row) => ({ source: id(row.source), predicate: row.predicate, target: id(row.target), row })).map((link) => [linkKey(link), link]));
  };

  const planned = plannedLinks(plan, madeOn);
  const inBase = linked(before, baseRows);
  const lands = linked(after, applyLinkChanges(baseRows, plan, (end) => before.pathOf(end)));

  const placed = new Map<string, string>();
  for (const path of [...[...planRows, ...baseRows].flatMap((row) => [row.source, row.target]), ...after.changed()]) {
    const held = after.at(path);
    if (held) placed.set(known(held.id), before.pathOf(path));
  }
  /** The dotted id an element is at after the landing. */
  const place = (id: string): string | undefined => placed.get(id) ?? after.wherever(id)?.path;
  const stands = (link: Link) => [link.source, link.target].every((id) => isOtherModels(id) || !!place(id));
  /** Whether a link's row names, at an end, the element it is known by. */
  const isAt = (link: Link, side: (typeof ENDS)[number]) => isOtherModels(link.row[side]) || known(after.at(link.row[side])?.id ?? "") === link[side];

  // By the name the base has for it: the plan may give one element another's.
  const called = (id: string, path?: string, from?: string) => `"${(base(id)?.name as string | undefined) ?? names.get(id) ?? id}"${path ? ` (${path}${from ? `, moved from ${from}` : ""})` : ""}`;
  const said = (link: Link) => `the link ${link.predicate} from ${called(link.source, link.row.source, link.ends?.source?.path)} to ${called(link.target, link.row.target, link.ends?.target?.path)}`;
  const refused = new Map<string, LandingMerge>();
  const refuse = (link: Link, unclear: string, values: { base: string | null; plan: string | null }, moves = false): void => {
    // The end that is another element after the landing, else the one the plan moves, else the one the link is known by.
    const end = ENDS.find((side) => !isAt(link, side)) ?? ENDS.find((side) => !!link.ends?.[side]?.path) ?? "source";
    const elementId = before.pathOf(link.row[end]);
    if (refused.has(elementId)) return;
    refused.set(elementId, {
      elementId,
      layer: elementId.split(".")[0],
      plan: [],
      base: [],
      conflicts: ["link"],
      conflicting: [{ field: "link", ...values }],
      unclear,
      ...(moves ? { moves: true as const } : {}),
    });
  };
  /** Where the elements of a link are after the landing, where that is not at the ends its row names. */
  const whereabouts = (link: Link): string =>
    ENDS.flatMap((side) => {
      const at = link.row[side];
      if (isAt(link, side)) return [];
      const there = after.at(at);
      const now = place(link[side]);
      return [`${there ? `"${there.name}"` : "nothing"} is at ${at} then${now ? `, and ${called(link[side])} at ${now}` : `, and ${called(link[side])} is gone`}`];
    }).join("; ");

  // Elements the plan takes from an id and puts nowhere from there. A link's removal went along with one, so it is no
  // change to the link where the element is still somewhere: the base moved it, and the plan may have moved it from there.
  const at = (id: unknown, path: unknown) => `${known(String(id))} ${before.pathOf(String(path))}`;
  const moves = new Set(plannedMoves(plan).map(({ from }) => at(from.id, from.path)));
  const letGo = new Set(
    plan
      .filter((change) => !isLinkChange(change) && change.before?.id && (change.type === "delete" || takerOf(change)) && !moves.has(at(change.before.id, change.elementId)))
      .map((change) => known(String(change.before!.id)))
  );

  const sameRow = (one: Row, other: Row): boolean => ENDS.every((side) => before.pathOf(one[side]) === before.pathOf(other[side]));

  /** What the plan does to a link, in words. */
  const does = ({ added, removed, carried }: PlannedLink): string =>
    carried ? `the plan moves ${said(added!)} along with an element` : added ? `the plan ${removed ? "changes" : "makes"} ${said(added)}` : `the plan removes ${said(removed!)}`;

  for (const key of new Set([...planned.keys(), ...inBase.keys(), ...lands.keys()])) {
    const [plans, now, link] = [planned.get(key), inBase.get(key), lands.get(key)];
    if (!stands((now ?? link ?? plans?.added ?? plans?.removed)!)) continue;
    const [has, left] = [stateOf(now), stateOf(link)];
    const along = plans?.removed && !plans.added && now ? ENDS.find((end) => letGo.has(now[end])) : undefined;
    if (along) {
      // The element stays where the base moved it, and its link with it.
      if (link && sameLinkState(has, left)) continue;
      refuse(plans!.removed!, `the plan removes ${said(plans!.removed!)} with ${called(now![along])}, which the base has moved: it is at ${place(now![along])} after the landing`, { base: triple(now!), plan: null });
      continue;
    }
    const wanted = compareLink(plans, has);
    // Gone as the plan wants it, but only through the removal of another element's link: the plan's own is at the id the
    // base has moved this one from, so it may be what is left of a move the base has made since.
    const byAnother = !!now && !link && !!plans?.removed && !plans.added && !plans.removedTwice && !sameRow(plans.removed.row, now.row);
    if (!wanted.clash && sameLinkState(wanted.state, left) && !byAnother) continue;
    const own = plans?.added ?? plans?.removed;

    if (plans?.removedTwice && plans.added && link) {
      refuse(plans.removed!, `the plan removes ${said(plans.removed!)} and then moves it along with an element, and it would be left as ${triple(link)}`, { base: null, plan: triple(link) });
    } else if (plans?.added && !plans.removed && !now && link) {
      const theirs = [...inBase.values()].find((other) => triple(other) === triple(link));
      refuse(plans.added, `the plan makes ${said(plans.added)}, and ${theirs ? `the base has ${said(theirs)} there` : "it would land with other properties"}`, { base: properties(left), plan: properties(stateOf(plans.added)) });
    } else if (plans?.added && link && now && !wanted.clash && !sameRow(link.row, now.row) && plans.found.some((state) => sameLinkState(state, has))) {
      // Nothing is wrong with the link: the base has another's where the plan puts it.
      const theirs = [...inBase].find(([other, row]) => other !== key && sameRow(row.row, link.row))?.[1];
      refuse(theirs ?? plans.added, `${does(plans)}, and ${theirs ? `the base has ${said(theirs)} there, which the plan does not move along` : "it would land with other properties"}`, { base: properties(left), plan: properties(stateOf(plans.added)) }, true);
    } else if (plans && own && (wanted.clash || (wanted.state && left) || (!now && link && plans.removed && plans.added))) {
      // Both changed it, or the plan leaves the one it found where the base has another, or none.
      const since = now ? (plans.found[0] ? "the base has given it other properties since" : "the base has made it with other properties") : "the base has removed it since";
      refuse(own, `${does(plans)}, and ${since}`, now ? { base: properties(has), plan: plans.added ? properties(stateOf(plans.added)) : null } : { base: null, plan: triple(own) }, !!plans.carried);
    } else if (!link) {
      // The removal of another element's link, which had this one's place.
      const hit = now && [...planned].find(([other, { removed }]) => other !== key && removed && removed.predicate === now.predicate && sameRow(removed.row, now.row))?.[1].removed;
      if (plans?.added) refuse(plans.added, `the plan makes ${said(plans.added)}, and ${whereabouts(plans.added) || "it would be lost"}`, { base: null, plan: triple(plans.added) });
      else if (hit) refuse(hit, `the plan removes ${said(hit)}, and in the base that is ${said(now)} now`, { base: triple(now), plan: null });
      else if (now) refuse(now, `the base has ${said(now)}, which the plan does not move along: ${whereabouts(now) || "it would be lost"}`, { base: triple(now), plan: null }, true);
    } else if (plans?.removed) {
      const other = [...planned].filter(([made]) => made !== key).flatMap(([, { adds }]) => adds).find((add) => triple(add) === triple(link));
      const why = whereabouts(plans.removed) || (other ? `the plan makes ${said(other)}, which is not that element's` : "the element is there twice");
      refuse(plans.removed, `the plan removes ${said(plans.removed)}, and it would be left as ${triple(link)}: ${why}`, { base: triple(link), plan: null });
    } else {
      const is = (other: Link | undefined): other is Link => !!other && triple(other) === triple(link) && linkKey(other) !== key;
      const added = [...planned.values()].flatMap((other) => other.adds).find(is);
      const was = added ?? [...[...planned.values()].map((other) => other.removed), ...inBase.values()].find(is);
      const values = added ? { base: null, plan: triple(added) } : { base: triple(link), plan: null };
      refuse(was ?? link, was ? `${said(was)} would be that of another element: ${whereabouts(was)}` : `${said(link)} is one neither the plan nor the base made`, values);
    }
  }

  // Not a difference between the two: a link made on an element the plan deletes. The delete, applied first, does
  // not take it along, so it would name nothing.
  const takenAway = new Set(plan.filter((change) => change.type === "delete").map((change) => before.pathOf(change.elementId)));
  const landing = new Set([...lands.values()].map(triple));
  for (const { added: link } of planned.values()) {
    const end = link && landing.has(triple(link)) && ENDS.find((side) => !after.at(link.row[side]) && takenAway.has(before.pathOf(link.row[side])));
    if (end) refuse(link, `the plan makes ${said(link)}, and deletes ${called(link[end])}`, { base: null, plan: triple(link) });
  }
  return [...refused.values()];
}
