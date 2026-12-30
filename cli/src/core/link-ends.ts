/**
 * The elements at the ends of a staged link (#2866).
 *
 * A link names its ends by their dotted ids, and the base can move an element to another id, or give its id to
 * another, between the staging and the landing. So a staged relationship-add or -delete records which element was
 * at each end (`Change.madeOn`, {@link LinkEnds}), and the landing compares, element by element, what the plan and
 * the base each did to the links with what applying the plan's changes would leave ({@link misplacedLinks}).
 */

import { sameStoredId } from "../utils/id-generator.js";
import { type Change, isLinkChange, type StagedChange } from "./changeset.js";
import { asItLands, landedId, type LandingMerge, madeAgain, sameField, takerOf } from "./landing-merge.js";
import { foldStackedUpdates } from "./staged-snapshot-fold.js";

/** The element at one end of a staged link, as the plan had it. */
export interface LinkEnd {
  /** Its stored id. One its model file leaves out is made from the path (`path`, else the link's own end). */
  id: string;
  name: string;
  /** The dotted id it had when it had that stored id, where that is another than the link's end: the plan moves it. */
  path?: string;
  /** The base didn't have it: this plan, or one it depends on, makes it. Another may land it first, with another stored id. */
  added?: true;
}

/** `Change.madeOn` of a link: each end that is an element of this model. */
export interface LinkEnds {
  source?: LinkEnd;
  target?: LinkEnd;
}

const ENDS = ["source", "target"] as const;

interface Row {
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
    // Named by its stored id, a link's end is that element wherever the changes put it.
    if (path !== end) return this.wherever(end)?.held;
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
        // The landing skips an add of an element that is there: links to the plan's are to that one.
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
 * stays of it, `model` the base as the landing will meet it, and `now` as it is. An end the change says already is
 * left as it is.
 */
export async function stampLinkEnds<T extends Change>(changes: ReadonlyArray<T>, staged: ReadonlyArray<Change>, left: ReadonlyArray<Change>, model: LayerSource, now: LayerSource = model): Promise<T[]> {
  const rows = changes.filter(isLinkChange).flatMap((change) => rowOf(change) ?? []);
  if (rows.length === 0) return [...changes];
  const base = await lookupFor(model, rows);
  const has = now === model ? base : await lookupFor(now, rows);
  const [before, after] = [new ElementsById(base), new ElementsById(base)];
  for (const change of staged) before.apply(change);
  for (const change of [...left, ...changes]) after.apply(change);
  return changes.map((change) => {
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    if (!row) return change;
    const held = (end: string): LinkEnd | undefined => {
      const found = asEnd(change.type === "relationship-add" ? after.at(end) : before.lastAt(end));
      return found && !has(found.id) ? { ...found, added: true } : found;
    };
    const said = linkEnds(change);
    const [source, target] = [said.source ?? held(row.source), said.target ?? held(row.target)];
    return source || target ? { ...change, madeOn: { ...(source ? { source } : {}), ...(target ? { target } : {}) } } : change;
  });
}

/** The links `changes` leave of `rows`, as a landing applies them. `pathOf` reads an end named by stored id. */
export function applyLinkChanges<T extends Row>(rows: ReadonlyArray<T>, changes: ReadonlyArray<Change>, pathOf: (end: string) => string = (end) => end): Array<T | Row> {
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
  /** Staged on an element the plan moves. */
  moved?: boolean;
}

/** A link's properties, as a refusal shows them. */
const properties = (link: Link): string => (sameField(link.row.properties, undefined) ? "no properties" : JSON.stringify(link.row.properties));
const sameProperties = (one: Link, other: Link): boolean => sameField(one.row.properties, other.row.properties);

const linkKey = (link: Pick<Link, "source" | "predicate" | "target">) => `${link.source}\u0000${link.predicate}\u0000${link.target}`;

/** The base model whose links a landing reads. */
export type LinkedModel = LayerSource & { getBaseRelationships?(): ReadonlyArray<Row> };

/**
 * The refusals of a landing that would leave a link on another element than the one it was made on (#2866), lose
 * one, or bring back one the base removed. By the elements at their ends, the links after it should be the base's,
 * with those the plan adds and without those it removes; one the plan both removes and adds is carried along with
 * an element it moves. Only links at an id the plan changes or links are read, and only between elements that are
 * there afterwards: a deleted element takes its links with it. A link's properties go by the same rule: a removal
 * or a rename staged on other ones than the base has now would drop the base's.
 *
 * A link staged before the ends were recorded, or by an older version since, is taken to be on the elements its
 * ids name now, so it lands as it did.
 */
export async function misplacedLinks(model: LinkedModel, changes: ReadonlyArray<Change & Partial<Pick<StagedChange, "sequenceNumber">>>): Promise<LandingMerge[]> {
  if (!model.getBaseRelationships || !changes.some((change) => change.madeOn)) return [];
  const plan = foldStackedUpdates([...changes].sort((a, b) => (a.sequenceNumber ?? 0) - (b.sequenceNumber ?? 0)));
  const planRows = plan.filter(isLinkChange).flatMap((change) => rowOf(change) ?? []);
  const all = model.getBaseRelationships();
  const near = await lookupFor(model, planRows, plan);
  const touched = new Set<string>();
  for (const id of [...plan.filter((change) => !isLinkChange(change)).map((change) => change.elementId), ...planRows.flatMap((row) => [row.source, row.target])]) {
    touched.add(id);
    const found = near(id);
    if (found) touched.add(String(found.id)).add(String(found.path));
  }
  const baseRows = all.filter((row) => touched.has(row.source) || touched.has(row.target));
  if (baseRows.length === 0 && planRows.length === 0) return [];

  const base = await lookupFor(model, [...planRows, ...baseRows], plan);
  const [before, after] = [new ElementsById(base), new ElementsById(base)];
  for (const change of plan) after.apply(change);
  const aliases = new Map(after.aliases);
  const known = (id: string): string => aliases.get(id) ?? id;
  const names = new Map<string, string>();

  /** The stored id of the element a plan's link was made on at an end, as the base knows it. */
  const recorded = (change: Change, end: (typeof ENDS)[number], row: Row): string => {
    const at = row[end];
    const made = linkEnds(change)[end];
    const held = (change.type === "relationship-add" ? after : before).at(at);
    if (!made?.id) return known(held?.id ?? at);
    names.set(made.id, made.name);
    if (held && !aliases.has(made.id) && held.id !== made.id && !after.wherever(made.id) && !base(made.id)) {
      // Gone, it is the one made under its id and name instead, by the base since or by the plan. One the base had all
      // along took both from it, unless the base never had the link's own: then another plan made it first.
      const again = held.record ? made.added || madeAgain(change, { name: made.name }, held.record) : !held.path;
      if (sameEnd(made, held, at) || (again && held.name === made.name)) aliases.set(made.id, held.id);
    }
    return known(made.id);
  };
  const linked = (elements: ElementsById, row: Row): Link => {
    const id = (end: string) => {
      const held = elements.at(end);
      if (held) names.set(held.id, held.name);
      return known(held?.id ?? end);
    };
    return { source: id(row.source), predicate: row.predicate, target: id(row.target), row };
  };

  const [adds, removes, again] = [new Map<string, Link>(), new Map<string, Link>(), new Map<string, Link>()];
  for (const change of plan) {
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    if (!row) continue;
    const moved = ENDS.some((end) => !!linkEnds(change)[end]?.path);
    const link: Link = { source: recorded(change, "source", row), predicate: row.predicate, target: recorded(change, "target", row), row, moved };
    if (change.type === "relationship-add") adds.set(linkKey(link), link);
    else {
      adds.delete(linkKey(link));
      // One removed where the plan itself had moved an end undoes the plan's own link. The base's goes with the move.
      if (!moved) (removes.has(linkKey(link)) ? again : removes).set(linkKey(link), link);
    }
  }
  const inBase = new Map(baseRows.map((row) => linked(before, row)).map((link) => [linkKey(link), link]));
  const lands = new Map(applyLinkChanges(baseRows, plan, (end) => before.pathOf(end)).map((row) => linked(after, row)).map((link) => [linkKey(link), link]));

  const placed = new Map<string, string>();
  for (const path of [...[...planRows, ...baseRows].flatMap((row) => [row.source, row.target]), ...after.changed()]) {
    const held = after.at(path);
    if (held) placed.set(known(held.id), before.pathOf(path));
  }
  /** The dotted id an element is at after the landing. */
  const place = (id: string): string | undefined => placed.get(id) ?? after.wherever(id)?.path;
  const takenAway = new Set(plan.filter((change) => change.type === "delete").map((change) => before.pathOf(change.elementId)));
  const stands = (link: Link) => [link.source, link.target].every((id) => !!place(id));
  // Added and removed, a link goes along with an element the plan moves, if the base has it still. One put back
  // between elements that stay where they are is added, whatever the base did.
  const carried = (key: string) => removes.has(key) && !!adds.get(key)?.moved;
  const wanted = new Map([...inBase].filter(([key]) => !removes.has(key) || adds.has(key)));
  for (const [key, link] of adds) if (!carried(key)) wanted.set(key, link);

  const called = (id: string, path?: string) => `"${names.get(id) ?? id}"${path ? ` (${path})` : ""}`;
  const said = (link: Link) => `the link ${link.predicate} from ${called(link.source, link.row.source)} to ${called(link.target, link.row.target)}`;
  const refused = new Map<string, LandingMerge>();
  const refuse = (link: Link, unclear: string, values: { base: string | null; plan: string | null }, moves: boolean): void => {
    // The end that is another element after the landing, else the one the link is known by.
    const end = ENDS.find((side) => known(after.at(link.row[side])?.id ?? "") !== link[side]) ?? "source";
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
      const there = after.at(at);
      if (there && known(there.id) === link[side]) return [];
      const now = place(link[side]);
      return [`${there ? `"${there.name}"` : "nothing"} is at ${at} then${now ? `, and ${called(link[side])} at ${now}` : `, and ${called(link[side])} is gone`}`];
    }).join("; ");
  const triple = (link: Link) => `${link.row.source} ${link.predicate} ${link.row.target}`;

  // The base's properties, which a removal (or the rename that carries the link) was not staged on.
  for (const [key, removed] of removes) {
    const now = inBase.get(key);
    if (!now || !stands(now) || sameProperties(removed, now) || (adds.has(key) && sameProperties(adds.get(key)!, now))) continue;
    const what = carried(key) ? `the plan moves ${said(adds.get(key)!)} along with an element` : `the plan removes ${said(removed)}`;
    refuse(adds.get(key) ?? removed, `${what}, and the base has given it other properties since`, { base: properties(now), plan: properties(adds.get(key) ?? removed) }, carried(key));
  }
  for (const [key, link] of wanted) {
    if (lands.has(key) || !stands(link)) continue;
    const planned = adds.get(key);
    // The removal of another element's link, which had this one's place.
    const hit = [...removes].find(([other, removed]) => other !== key && triple(removed) === triple(link))?.[1];
    if (planned) refuse(planned, `the plan makes ${said(planned)}, and ${whereabouts(planned) || "it would be lost"}`, { base: null, plan: triple(planned) }, false);
    else if (hit) refuse(hit, `the plan removes ${said(hit)}, and in the base that is ${said(link)} now`, { base: triple(link), plan: null }, false);
    else refuse(link, `the base has ${said(link)}, which the plan does not move along: ${whereabouts(link) || "it would be lost"}`, { base: triple(link), plan: null }, true);
  }
  // Made after the plan deleted an element at its end: the delete, applied first, does not take it along.
  const landing = new Set([...lands.values()].map(triple));
  for (const link of adds.values()) {
    const end = landing.has(triple(link)) && ENDS.find((side) => !after.at(link.row[side]) && takenAway.has(before.pathOf(link.row[side])));
    if (end) refuse(link, `the plan makes ${said(link)}, and deletes ${called(link[end])}`, { base: null, plan: triple(link) }, false);
  }
  // Removed where the plan first found it, and once more where the base has it now: a rename then carried it along.
  for (const key of again.keys()) {
    const link = lands.get(key);
    if (link && carried(key)) refuse(removes.get(key)!, `the plan removes ${said(removes.get(key)!)} and then moves it along with an element, and it would be left as ${triple(link)}`, { base: null, plan: triple(link) }, false);
  }
  for (const [key, link] of lands) {
    if (wanted.has(key) || !stands(link)) continue;
    const [added, removed] = [adds.get(key), removes.get(key)];
    if (removed && added) refuse(added, `the plan moves ${said(added)} along with an element, and the base has removed it since`, { base: null, plan: triple(added) }, true);
    else if (removed) refuse(removed, `the plan removes ${said(removed)}, and it would be left as ${triple(link)}: ${whereabouts(removed) || "the element is there twice"}`, { base: triple(link), plan: null }, false);
    else {
      const is = (other: Link) => triple(other) === triple(link) && linkKey(other) !== key;
      const planned = [...adds.values()].find(is);
      const was = planned ?? [...removes.values(), ...inBase.values()].find(is);
      const values = planned ? { base: null, plan: triple(planned) } : { base: triple(link), plan: null };
      refuse(was ?? link, was ? `${said(was)} would be that of another element: ${whereabouts(was)}` : `${said(link)} is one neither the plan nor the base made`, values, false);
    }
  }
  return [...refused.values()];
}
