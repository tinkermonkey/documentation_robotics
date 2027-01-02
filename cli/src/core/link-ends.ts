/**
 * The elements at the ends of a staged link (#2866).
 *
 * A link names its ends by their dotted ids, and the base can move an element to another id, or give its id to
 * another, between the staging and the landing. So a staged relationship-add or -delete records which element was
 * at each end (`Change.madeOn`, {@link LinkEnds}). What a plan does to links is worked out from it in link-plan.ts.
 */

import { sameStoredId } from "../utils/id-generator.js";
import { type Change, isLinkChange } from "./changeset.js";
import { asItLands, createdAt, isMovedAlready, landedId, movedFrom, movesNamed, nameFitsId, plannedMoves, takerOf } from "./landing-merge.js";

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
  /**
   * Where other elements of the base had its stored id too: the dotted id it had there, then theirs. All but one are given
   * another stored id before the plan lands, and it tells which of them this is (`Reading.madeOn`, #2948).
   */
  shared?: string[];
}

/** `Change.madeOn` of a link: each end that is an element of this model. */
export interface LinkEnds {
  source?: LinkEnd;
  target?: LinkEnd;
}

export const ENDS = ["source", "target"] as const;

export interface Row {
  source: string;
  predicate: string;
  target: string;
  layer?: string;
  targetLayer?: string;
  properties?: Record<string, unknown>;
}

/** The link a staged change adds or deletes, as it names it. */
export function rowOf(change: Change): Row | undefined {
  const data = (change.type === "relationship-delete" ? (change.before ?? change.after) : change.after) as Partial<Row> | undefined;
  return data?.source && data.predicate && data.target ? (data as Row) : undefined;
}

/** The elements a staged link was made on. */
export const linkEnds = (change: Pick<Change, "madeOn">): LinkEnds => (change.madeOn ?? {}) as LinkEnds;

/** Whether two records of a link's end are of one element. An end with no record can't be told from another. */
export function sameEnd(one: LinkEnd | undefined, other: LinkEnd | undefined, at: string): boolean {
  return !one?.id || !other?.id || sameStoredId(one.id, other.id, at) || sameStoredId(other.id, one.id, at);
}

/** Whether a link's end is an element of another model (`@model/id`): no plan or base of this one moves it. */
export const isOtherModels = (end: string): boolean => end.startsWith("@");

type ElementRecord = Record<string, unknown>;

/** An element where it is, known by its own stored id (`BaseLookup.idOf`), whatever id it lands with there. */
interface Held extends LinkEnd {
  /** The stored id of one that is known by its dotted id, as another has the stored one too. */
  sharedId?: string;
  /** The base's record, for one the plan didn't put there. */
  record?: ElementRecord;
}

/** The base's element by its dotted or its stored id. */
export interface BaseLookup {
  (id: string): ElementRecord | undefined;
  /**
   * What an element is known by: its stored id. Where a model file was copied by hand, two elements of the base have one,
   * and each is known by the dotted id it has there (`path`, else `at`): found by the stored id, one would have the other's links (#2948).
   */
  idOf(element: { id?: unknown; path?: unknown }, at: string): string;
  /** The dotted ids of the elements with this stored id, where two or more have it. */
  sharing(id: string): string[];
}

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
  /** The elements the plan moves to an id where the base has another by now, which the landing refuses: the plan's links there are theirs. */
  readonly refusedAt = new Map<string, Held>();

  constructor(private readonly base: BaseLookup) {}

  /** Where a plan's changes leave the elements. */
  static after(base: BaseLookup, changes: ReadonlyArray<Change>): ElementsById {
    const elements = new ElementsById(base);
    for (const change of movesNamed(changes)) elements.apply(change);
    return elements;
  }

  /** The dotted id a link's end names, which it may do by stored id. */
  pathOf(end: string): string {
    return (this.base(end)?.path as string | undefined) ?? end;
  }

  at(end: string): Held | undefined {
    const path = this.pathOf(end);
    // Named by its stored id, a link's end is that element wherever the changes put it. The landing names one that
    // is nowhere any more by the path it had (`Layer.settleStoredIds`). One that two have is the first's, as the layer reads it.
    if (path !== end && this.base.idOf({ id: end }, path) === end) return this.wherever(end)?.held ?? this.held.get(path) ?? undefined;
    const held = this.held.get(path);
    return held === undefined ? this.inBase(path) : (held ?? undefined);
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
    return path && this.base.idOf(record!, path) === id && !this.held.has(path) ? { path, held: this.inBase(path)! } : undefined;
  }

  private put(path: string, held: Held | null): void {
    const was = this.held.get(path);
    if (was) this.places.get(was.id)?.delete(path);
    this.held.set(path, held);
    if (held) (this.places.get(held.id) ?? this.places.set(held.id, new Set()).get(held.id)!).add(path);
  }

  private apply(change: Change): void {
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
      const from = movedFrom(change);
      if (now) {
        // The landing skips an add of an element that is there: links to the plan's are to that one, if it is the same.
        if (!from?.id && !nameFitsId(path, name, now.name)) return;
        if (!from?.id) this.aliases.set(String(change.after.id), now.id);
        else if (now.id === landedId(from, path) || (now.name === name && !this.base(String(from.id)) && createdAt(now.record) === createdAt(from))) this.aliases.set(String(from.id), now.id);
        else this.refusedAt.set(path, this.moved(from, path, name));
        return;
      }
      this.put(path, from?.id ? this.moved(from, path, name) : { id: String(change.after.id ?? path), name });
      return;
    }
    const taker = isMovedAlready(change, now?.record) ? undefined : takerOf(now?.record ? asItLands(change, now.record) : change);
    if (taker) this.put(path, this.moved(taker, path, name));
    else if (now) {
      const landed = takerOf(change);
      if (landed && !this.base(String(landed.id))) this.aliases.set(String(landed.id), now.id);
      this.put(path, now);
    }
  }

  private inBase(path: string): Held | undefined {
    const record = this.base(path);
    return record ? { ...this.known(record, path), name: String(record.name ?? ""), record } : undefined;
  }

  /** An element the plan moves to `path`. */
  private moved(from: ElementRecord, path: string, name: string): Held {
    return { ...this.known(from, path), name, ...(from.path && from.path !== path ? { path: String(from.path) } : {}) };
  }

  private known(element: ElementRecord, path: string): Pick<Held, "id" | "sharedId" | "shared"> {
    const [id, sharedId] = [this.base.idOf(element, path), String(element.id)];
    return id === sharedId ? { id } : { id, sharedId, shared: [id, ...this.base.sharing(sharedId).filter((other) => other !== id)] };
  }
}

/** A model's layers, as the base or as the changesets a plan depends on leave them. */
export interface LayerSource {
  getLayerNames?(): string[];
  getBaseLayer(name: string): Promise<BaseLayer | undefined>;
}

interface BaseLayer {
  getElement(id: string): { toJSON(): unknown } | undefined;
  listElements?(): Array<{ id: string; path: string; name: string; semanticId?: string; toJSON(): unknown }>;
}

/**
 * A layer's elements by each of their ids. The layer itself looks through all of them for one named by stored id. `paths`
 * gets the dotted ids of each stored id.
 */
function elementsOf(layer: BaseLayer, paths: Map<string, string[]>): BaseLayer["getElement"] {
  if (!layer.listElements) return (id) => layer.getElement(id);
  const byId = new Map<string, { toJSON(): unknown }>();
  for (const element of layer.listElements()) {
    for (const id of [element.path, element.id, element.semanticId]) if (id && !byId.has(id)) byId.set(id, element);
    (paths.get(element.id) ?? paths.set(element.id, []).get(element.id)!).push(element.path);
  }
  return (id) => byId.get(id);
}

/** Looks up the base's elements at these links' ends, reading only the layers they can be in. */
export async function lookupFor(model: LayerSource, rows: Iterable<Row>, changes: ReadonlyArray<Change> = []): Promise<BaseLookup> {
  const names = new Set(changes.filter((change) => !isLinkChange(change)).map((change) => change.layerName));
  for (const row of rows) {
    for (const [end, layer] of [[row.source, row.layer], [row.target, row.targetLayer ?? row.layer]] as const) {
      const dotted = end.includes(".") && !end.startsWith("@") ? end.slice(0, end.indexOf(".")) : layer;
      if (dotted) names.add(dotted);
    }
  }
  for (const change of changes) if (isLinkChange(change)) for (const side of ENDS) for (const path of linkEnds(change)[side]?.shared ?? []) names.add(path.slice(0, path.indexOf(".")));
  const known = model.getLayerNames ? new Set(model.getLayerNames()) : undefined;
  const layers = new Map<string, BaseLayer["getElement"]>();
  const paths = new Map<string, string[]>();
  for (const name of names) {
    const layer = !known || known.has(name) ? await model.getBaseLayer(name) : undefined;
    if (layer) layers.set(name, elementsOf(layer, paths));
  }
  const found = new Map<string, ElementRecord | undefined>();
  const find = (id: string) => {
    if (!found.has(id)) {
      const own = layers.get(id.slice(0, Math.max(0, id.indexOf("."))));
      const element = own ? own(id) : [...layers.values()].map((elementIn) => elementIn(id)).find(Boolean);
      found.set(id, element ? (element.toJSON() as ElementRecord) : undefined);
    }
    return found.get(id);
  };
  const sharing = (id: string) => paths.get(id)?.filter((_path, _at, { length }) => length > 1) ?? [];
  return Object.assign(find, { sharing, idOf: ({ id, path }: { id?: unknown; path?: unknown }, at: string) => (sharing(String(id)).length > 0 ? String(path ?? at) : String(id)) });
}

export const asEnd = (held: Held | undefined): LinkEnd | undefined => (held ? { id: held.sharedId ?? held.id, name: held.name, ...(held.path ? { path: held.path } : {}), ...(held.shared ? { shared: held.shared } : {}) } : undefined);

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
  const [before, after] = [ElementsById.after(base, staged), ElementsById.after(base, [...left, ...changes])];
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
  return changes.flatMap((change) => (change.type === "add" && !movedFrom(change) && !moved.has(change) && change.after?.id ? [String(change.after.id)] : []));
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

/** The base model whose links a landing reads. */
export type LinkedModel = LayerSource & { getBaseRelationships?(): ReadonlyArray<Row> };
