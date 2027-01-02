/**
 * What two branches of one staged plan come to together (#2851).
 *
 * A plan's rows name elements by their dotted ids, and the plan itself can move an element to another id, or give an id
 * to another. So two branches' rows can't be put together by id, let alone by line: an edit one branch made at an id
 * can be of another element than the one the other branch left there. Here a plan is read as what it does to each
 * element and each link, known by stored id ({@link readPlan}), and the two branches' readings are merged three ways
 * against the version they both started from ({@link mergePlans}), the way diff3 merges lines.
 *
 * What one branch alone changed stands, and so does what both did alike. A rename on one and an edit on the other are
 * both done. Anything else the two did to one element or link is a {@link PlanClash}: nobody but the people who made the changes
 * can say what is meant.
 */

import { type Change, isLinkChange } from "./changeset.js";
import { stable } from "./field-values.js";
import { type Fields, fieldsOf, mergeFields, mergeStagedUpdate, movedFrom, movedTogether, movesNamed, plannedMoves, takerOf } from "./landing-merge.js";
import { ENDS, linkEnds, rowOf } from "./link-ends.js";

type Record_ = Record<string, unknown>;

/** Fields that say which element a record is and where, not what it is like. */
const PLACE_FIELDS = new Set(["id", "path", "layer_id", "spec_node_id"]);

/** One element as a plan leaves it. */
export interface PlannedElement {
  id: string;
  name: string;
  /** The dotted id the base has it at; none for one the plan makes. */
  home?: string;
  /** Where the plan leaves it: none once it is deleted, more than one only in a plan that is broken. */
  at: string[];
  /** What it is like: as the plan found it, and as it leaves it. */
  found?: Fields;
  left?: Fields;
}

/** One link as a plan leaves it, by the stored ids of its elements. */
export interface PlannedLink {
  ends: [string, string];
  predicate: string;
  /** How it is called: by the dotted ids in its last row. */
  name: { source: string; predicate: string; target: string };
  /** `undefined`: as it was. `null`: removed. Else the properties it is left with. */
  left: string | null | undefined;
}

export interface PlanReading {
  elements: Map<string, PlannedElement>;
  links: Map<string, PlannedLink>;
  /** The link each row that is someone's change belongs to. */
  linkOf: Map<Change, string>;
}

/** What one branch did to something, and what takes that back. */
export interface ClashSide {
  does: string;
  /** The changes to name in `changeset_unstage`; none where the branch itself took its change back. */
  unstage: object[];
}

/** Something the two branches did that can't both be. */
export interface PlanClash {
  /** What it is about, named. */
  about: string;
  ours: ClashSide;
  theirs: ClashSide;
  /** The dotted ids it is about. */
  ids: string[];
}

export interface MergedPlan {
  elements: Map<string, PlannedElement>;
  /** What each link is left as; links neither branch changed are not in it. */
  links: Map<string, string | null | undefined>;
  clashes: PlanClash[];
}

const contentOf = (record: Record_ | undefined): Fields | undefined => record && new Map([...fieldsOf(record)].filter(([field]) => !PLACE_FIELDS.has(field)));

/** The rows that are somebody's change to a link: what follows from a rename or a delete says nothing of its own. */
export const isLinkEdit = (change: Change): boolean => isLinkChange(change) && !change.implied && !!rowOf(change);

/** Every element that the base has at an id, as far as the versions of a plan show it: by dotted id. */
export function homesOf(versions: ReadonlyArray<ReadonlyArray<Change>>): Map<string, string> {
  const homes = new Map<string, string>();
  for (const rows of versions) {
    for (const element of readElements(rows).values()) if (element.home && !homes.has(element.home)) homes.set(element.home, element.id);
  }
  for (const rows of versions) {
    for (const change of rows.filter(isLinkEdit)) {
      for (const side of ENDS) {
        const end = linkEnds(change)[side];
        const home = end && !end.added ? (end.path ?? rowOf(change)![side]) : undefined;
        if (home && !homes.has(home)) homes.set(home, end!.id);
      }
    }
  }
  return homes;
}

function readElements(rows: ReadonlyArray<Change>): Map<string, PlannedElement> {
  const elements = new Map<string, PlannedElement>();
  const know = (id: string, record: Record_ | undefined, home: string | undefined): PlannedElement => {
    const known = elements.get(id) ?? { id, name: String(record?.name ?? id), at: [] };
    elements.set(id, known);
    if (home) known.home ??= home;
    known.found ??= home ? contentOf(record) : undefined;
    return known;
  };
  const put = (element: PlannedElement, path: string, left: Record_): void => {
    if (!element.at.includes(path)) element.at.push(path);
    element.left = contentOf(left);
  };
  // A rename first: it says where the base has its element, which a delete or an edit at the new id doesn't.
  const named = [...movesNamed(rows.filter((change) => !isLinkChange(change)))].sort((a, b) => Number(!!movedFrom(b)) - Number(!!movedFrom(a)));
  for (const change of named) {
    const path = change.elementId;
    const from = movedFrom(change);
    if (change.type === "add" && change.after) {
      const id = String(from?.id ?? change.madeOn?.id ?? change.after.id ?? path);
      put(know(id, from ?? change.after, from?.path as string | undefined), path, change.after);
      continue;
    }
    const taker = change.type === "update" ? takerOf(change) : undefined;
    if (taker && change.after) put(know(String(taker.id), taker, String(taker.path)), path, mergeStagedUpdate(taker, change.after, taker).record);
    if (taker || change.type === "delete") {
      const gone = know(String((taker ? undefined : change.madeOn?.id) ?? change.before?.id ?? path), change.before, path);
      // An edit staged there before it was deleted.
      gone.at = gone.at.filter((id) => id !== path);
      continue;
    }
    if (!change.after) continue;
    const found = change.before ?? change.after;
    put(know(String(change.madeOn?.id ?? found.id ?? path), found, path), path, mergeStagedUpdate(found, change.after, found).record);
  }
  return elements;
}

/** What a plan does to each element and link. `homes`: {@link homesOf} every version that is read beside it. */
export function readPlan(rows: ReadonlyArray<Change>, homes: ReadonlyMap<string, string>): PlanReading {
  const elements = readElements(rows);
  const placed = new Map([...elements.values()].flatMap((element) => element.at.map((path) => [path, element.id] as const)));
  const links = new Map<string, PlannedLink>();
  const first = new Map<string, string | null>();
  const linkOf = new Map<Change, string>();
  for (const change of rows.filter(isLinkEdit)) {
    const row = rowOf(change)!;
    const isAdd = change.type === "relationship-add";
    const [source, target] = ENDS.map((side) => {
      const at = row[side];
      return linkEnds(change)[side]?.id ?? (isAdd ? (placed.get(at) ?? homes.get(at)) : (homes.get(at) ?? placed.get(at))) ?? at;
    });
    const key = [source, row.predicate, target].join("\u0000");
    const state = stable(row.properties ?? {});
    linkOf.set(change, key);
    if (!first.has(key)) first.set(key, isAdd ? null : state);
    const left = isAdd ? state : null;
    links.set(key, { ends: [source, target], predicate: row.predicate, name: { source: row.source, predicate: row.predicate, target: row.target }, left: left === first.get(key) ? undefined : left });
  }
  return { elements, links, linkOf };
}

/** An element as a version of the plan has it, also where that version does nothing to it. */
function stateIn(reading: PlanReading, id: string, known: PlannedElement): PlannedElement {
  const own = reading.elements.get(id);
  if (own) return { ...known, ...own, home: known.home, found: known.found ?? own.found };
  return { id, name: known.name, home: known.home, at: known.home ? [known.home] : [], found: known.found, left: known.found };
}

const isGone = (element: PlannedElement) => element.at.length === 0;
const sameAt = (one: PlannedElement, other: PlannedElement) => stable([...one.at].sort()) === stable([...other.at].sort());
const NOTHING: Fields = new Map();

/** The fields in which two readings of an element differ. */
export function differingFields(one: Fields | undefined, other: Fields | undefined): string[] {
  return mergeFields(one ?? NOTHING, other ?? NOTHING, one ?? NOTHING).plan;
}

/** A version's fields over the base another version found: what the base changed between the two is nobody's edit. */
function onto(ancestor: Fields | undefined, { found, left }: PlannedElement): Fields {
  const fields: Fields = new Map(ancestor ?? left ?? NOTHING);
  for (const field of differingFields(found, left)) {
    if (left?.has(field)) fields.set(field, left.get(field));
    else fields.delete(field);
  }
  return fields;
}

const called = (element: PlannedElement) => `"${element.name}" (${element.home ?? element.at[0]})`;
const listed = (fields: string[]) => fields.join(", ");

/** Merges what two versions of a plan do, `ours` and `theirs`, since the one they both started from. */
export function mergePlans(rows: Record<"base" | "ours" | "theirs", ReadonlyArray<Change>>, homes: ReadonlyMap<string, string>): MergedPlan {
  const [base, ours, theirs] = [rows.base, rows.ours, rows.theirs].map((version) => readPlan(version, homes));
  const clashes: PlanClash[] = [];
  const merged: MergedPlan = { elements: new Map(), links: new Map(), clashes };
  const states = new Map<string, Record<"base" | "ours" | "theirs", PlannedElement>>();

  /** What takes back what a version does at these ids: with every id its moves join with them, or an element would be left halfway. */
  const takeBack = (version: "ours" | "theirs", ids: string[]): object[] => {
    const own = movesNamed(rows[version].filter((change) => !isLinkChange(change)));
    const staged = new Set(own.map((change) => change.elementId));
    const moves = plannedMoves(own);
    return [...new Set(ids.flatMap((id) => movedTogether(moves, id)))].filter((id) => staged.has(id)).map((elementId) => ({ elementId }));
  };
  const clash = (about: string, ids: string[], does: [string, string], unstage?: [object[], object[]]): void => {
    clashes.push({ about, ids, ours: { does: does[0], unstage: unstage?.[0] ?? takeBack("ours", ids) }, theirs: { does: does[1], unstage: unstage?.[1] ?? takeBack("theirs", ids) } });
  };

  for (const id of new Set([base, ours, theirs].flatMap((reading) => [...reading.elements.keys()]))) {
    const readings = [base, ours, theirs].flatMap((reading) => reading.elements.get(id) ?? []);
    const known: PlannedElement = { ...readings[0], home: readings.find(({ home }) => home)?.home, found: readings.find(({ found }) => found)?.found };
    const [b, o, t] = [base, ours, theirs].map((reading) => stateIn(reading, id, known));
    states.set(id, { base: b, ours: o, theirs: t });
    const isShared = base.elements.has(id);
    const ancestor = isShared ? b.left : known.found;
    const [oLeft, tLeft] = [ours, theirs].map((reading, index) => {
      const own = reading.elements.get(id);
      return !own ? known.found : isShared || !own.home ? own.left : isGone([o, t][index]) ? ancestor : onto(ancestor, own);
    });
    const [oEdits, tEdits] = [oLeft, tLeft].map((left) => differingFields(ancestor, left));
    const [oMoves, tMoves] = [!sameAt(b, o), !sameAt(b, t)];
    const does = (state: PlannedElement, isMoved: boolean, edits: string[], own: PlanReading): string => {
      if (isGone(state)) return state.home && own.elements.has(id) ? "deletes it" : "takes back adding it";
      if (!isMoved && edits.length === 0) return "leaves it";
      if (isShared && !own.elements.has(id)) return "takes back what the plan did to it";
      const moves = isMoved ? (known.home || isShared ? `moves it to ${state.at.join(" and ")}` : `adds it at ${state.at.join(" and ")}`) : "";
      return [moves, edits.length > 0 && (known.home || isShared) ? `changes its ${listed(edits)}` : ""].filter(Boolean).join(" and ") || "changes it";
    };
    const ids = [...new Set([...(known.home ? [known.home] : []), ...b.at, ...o.at, ...t.at])];
    const say: [string, string] = [does(o, oMoves, oEdits, ours), does(t, tMoves, tEdits, theirs)];
    const isChanged = [oMoves || oEdits.length > 0, tMoves || tEdits.length > 0];
    const content = mergeFields(ancestor ?? NOTHING, tLeft ?? NOTHING, oLeft ?? NOTHING);
    if (isGone(o) !== isGone(t) && isChanged[0] && isChanged[1]) clash(called(known), ids, say);
    else if (oMoves && tMoves && !sameAt(o, t)) clash(called(known), ids, say);
    else if (!isGone(o) && !isGone(t) && content.conflicts.length > 0) {
      const value = (left: Fields | undefined, field: string) => JSON.stringify(left?.get(field) ?? null)?.slice(0, 80);
      const set = (left: Fields | undefined) => `sets ${content.conflicts.map((field) => `${field} to ${value(left, field)}`).join(", ")}`;
      const isBack = (own: PlanReading) => isShared && !own.elements.has(id);
      clash(called(known), ids, [isBack(ours) ? say[0] : set(oLeft), isBack(theirs) ? say[1] : set(tLeft)]);
    }
    const left: Fields = new Map(oLeft ?? NOTHING);
    for (const field of content.plan) {
      if (tLeft?.has(field)) left.set(field, tLeft.get(field));
      else left.delete(field);
    }
    merged.elements.set(id, { ...known, at: oMoves ? o.at : t.at, left });
  }

  const at = new Map<string, PlannedElement[]>();
  for (const element of merged.elements.values()) for (const path of element.at) at.set(path, [...(at.get(path) ?? []), element]);
  for (const [path, there] of at) {
    if (there.length < 2) continue;
    const has = (version: "ours" | "theirs") => {
      const own = there.find(({ id }) => states.get(id)![version].at.includes(path));
      return own ? `has "${own.name}" there` : "has neither there";
    };
    clash(`${there.map((element) => `"${element.name}"${element.home ? ` (${element.home})` : ""}`).join(" and ")}, both at ${path}`, [path, ...there.flatMap(({ home }) => home ?? [])], [has("ours"), has("theirs")]);
  }

  for (const key of new Set([base, ours, theirs].flatMap((reading) => [...reading.links.keys()]))) {
    const [b, o, t] = [base, ours, theirs].map((reading) => reading.links.get(key)?.left);
    const left = o !== b ? o : t;
    merged.links.set(key, left);
    const [oLink, tLink] = [ours.links.get(key), theirs.links.get(key)];
    const link = (oLink ?? tLink ?? base.links.get(key))!;
    const name = `the link ${link.name.source} ${link.predicate} ${link.name.target}`;
    const does = (state: string | null | undefined, own: PlannedLink | undefined) => (state === b ? "leaves it" : state === null ? "removes it" : state === undefined || !own ? "takes back its change" : `leaves it with ${state}`);
    const unstage = (own: PlannedLink | undefined) => (own ? [own.name] : []);
    if (o !== b && t !== b && o !== t) {
      clash(name, [link.name.source, link.name.target], [does(o, oLink), does(t, tLink)], [unstage(oLink), unstage(tLink)]);
      continue;
    }
    if (!left) continue;
    for (const [side, other] of [["ours", "theirs"], ["theirs", "ours"]] as const) {
      if ((side === "ours" ? o : t) === b) continue;
      // Taken away, and not only unknown to the other branch: one that this branch added was never there for it.
      const taken = link.ends.find((id) => states.has(id) && !isGone(states.get(id)!.base) && isGone(states.get(id)![other]) && !isGone(states.get(id)![side]));
      if (!taken) continue;
      const own = (side === "ours" ? oLink : tLink)!;
      const element = states.get(taken)![side];
      const said = [does(own.left, own).replace("leaves it with {}", "makes it"), `takes ${called(element)} away`];
      const calls = [unstage(own), takeBack(other, [element.home, ...element.at].filter((id) => id !== undefined))];
      clash(name, [link.name.source, link.name.target], (side === "ours" ? said : said.reverse()) as [string, string], (side === "ours" ? calls : calls.reverse()) as [object[], object[]]);
      break;
    }
  }
  return merged;
}
