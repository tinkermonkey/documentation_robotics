/**
 * How staged changesets overlap each other (#1209), before any of them lands.
 *
 * Drift (changeset-base-index.ts) says what the base changed under one changeset. Several staged
 * changesets are in the same position towards each other: whichever lands first becomes the base
 * for the next. So an overlap here is what the drift report would say about the later changeset
 * once the earlier one has landed, with the same reasons and the same consequences, plus the two
 * things a drift report cannot see before a landing: how two updates of one element merge, and a
 * link that ends on an element another changeset changes.
 *
 * It compares staged changes, asks the base only which elements it already holds (`baseHolds`,
 * #2338: an add of one is skipped at landing, so it is no reason to land first), and
 * decides nothing: nothing is merged. Where two changes cannot both land as they are it says so, and
 * lists what one combined change would carry (the agent writes it). A landing order is a suggestion
 * that satisfies the constraints it can see; where two changesets add or change the same field of one
 * element and only one has a source reference for it, that one is preferred first: what lands first stands.
 *
 * What is said is what the landings then do (#2855, #2783). So each side is read for what it makes of
 * the element at an id (`fateOf`), and a `dependsOn` settles an overlap only where the later changeset
 * was staged on what the earlier stages (`sawElement`): declared afterwards, it shows the later changeset nothing.
 */

import type { Changeset, StagedChange } from "./changeset.js";
import { countStagedChanges } from "./changeset-summary.js";
import { sequenceOf } from "./changeset.js";
import { contentHash, overlapConsequence, type BaseIndex, type ElementOverlapReason, type RelationshipOverlapReason } from "./changeset-base-index.js";
import { elementFromRecord, relationshipKey, type GraphElement } from "./changeset-graph.js";
import { sameField } from "./field-values.js";
import { fieldsOf as recordFields, madeAgain, mergeStagedUpdate, plannedMoves, recordedBefore, type BaseElement, takerOf } from "./landing-merge.js";
import { linkEnds as linkedElements } from "./link-ends.js";
import { stableJson, stagedRelationshipTriple } from "./relationship-staging.js";

export type OverlapReason = ElementOverlapReason | RelationshipOverlapReason | "endpoint-changed-elsewhere" | "endpoint-added-elsewhere";

/**
 * How much the overlap matters:
 * - `conflict`: the two cannot both land as they are; something would be replaced, removed or left dangling.
 * - `ordered`: both can land, in one order only.
 * - `agrees`: both stage the same thing; the later one is skipped or repeats the earlier.
 * - `info`: worth knowing, nothing to do (a link to an element another changeset edits).
 */
export type OverlapSeverity = "conflict" | "ordered" | "agrees" | "info";

/** The fields of an element that differ, for a combined change. */
export interface FieldChange {
  field: string;
  /** The element's value when both changesets staged their change on it (absent when unknown). */
  base?: unknown;
  /** Each changeset's value, by name. */
  values: Record<string, unknown>;
}

export interface CombinedChange {
  /** What each changeset changed, by name. Fields only one of them changed carry no conflict. */
  changedBy: Record<string, string[]>;
  /** Fields both changed to different values: someone has to decide. */
  conflicts: FieldChange[];
  /** Fields only one changed, and who: both are kept in a combined change. */
  keeps: FieldChange[];
  /** What to do, as a sentence. */
  needs: string;
}

export interface ChangesetOverlap {
  of: "element" | "relationship";
  /** An element's id, or a relationship as `source --predicate--> target`. */
  id: string;
  /** The two changesets, as `[earlier, later]` in the suggested landing order. */
  changesets: [string, string];
  /** What each stages: add, update or delete for elements; add or delete for relationships. */
  operations: Record<string, string>;
  reason: OverlapReason;
  severity: OverlapSeverity;
  /** What landing the later one after the earlier one does, in the drift report's words. */
  consequence: string;
  resolve: string;
  /** For a link that ends on an element the other changeset changes: that element. */
  endpoint?: string;
  /** For two full-element changes that differ: what a combined change would carry. */
  combined?: CombinedChange;
}

export interface OverlapChangeset {
  id: string;
  name: string;
  changes: number;
  dependsOn?: string[];
}

export interface OverlapReport {
  changesets: OverlapChangeset[];
  /** Counts over every overlap, whatever page is returned. */
  counts: { total: number; bySeverity: Record<OverlapSeverity, number>; pairs: number };
  /** Pairs with overlaps, with how many of each severity; the pairs without are not listed. */
  pairs: Array<{ changesets: [string, string]; total: number; conflicts: number; ordered: number }>;
  overlaps: ChangesetOverlap[];
  /** A landing order that satisfies the ordering constraints, as names. A suggestion. */
  suggestedOrder: string[];
  /** Why the order is what it is, and what it could not settle. */
  orderNotes: string[];
  /** What this comparison could not see, so an empty list is never read as "no overlap". */
  notChecked: string[];
}

interface ElementTouch {
  /** Net effect: what landing the changeset does to the element. */
  op: "add" | "update" | "delete";
  /** The element as the changeset leaves it (absent for a delete). */
  after?: GraphElement;
  /** The element as the changeset's first change found it (absent for an add). */
  before?: GraphElement;
  /** `before` and `after` as the changes record them, which is what landing merges. */
  beforeRecord?: Record<string, unknown>;
  afterRecord?: Record<string, unknown>;
  /** The changeset deletes the element and adds it again: it lands whole, merged with nothing. */
  replaced?: boolean;
  /** The element the changeset gives this one's id to, as it found that one (`takerOf`): it lands whole. */
  taken?: Record<string, unknown>;
  /** For a delete that is half of a rename: the element's new id. */
  movedTo?: string;
  /** For an element added again: the one the plan moves here, as it found it (a rename onto a freed id). */
  from?: Record<string, unknown>;
  /** For an id with another element on it now: where the plan moves the one it had. */
  leftFor?: string;
  /** What the changeset changed of the element before it deleted it, which a landing still checks. */
  early?: Record<string, unknown>;
  /** When the changeset first staged a change to it. */
  at?: string;
}

interface Footprint {
  changeset: Changeset;
  elements: Map<string, ElementTouch>;
  /** Net relationship operations by key `source::predicate::target`. */
  relationships: Map<string, "add" | "delete">;
  /** Every link the changeset has a row for, implied ones included: a landing reads it as having seen these. */
  linkRows: Set<string>;
  /** The change that adds each link. */
  linkAdds: Map<string, StagedChange>;
  /** The links the changeset removes itself: one it also adds is rewritten, with the properties of that add. */
  linkRemovals: Set<string>;
  /** The properties each link had where the changeset took it off, by itself or with an element: what it saw of it. */
  linkTaken: Map<string, Array<Record<string, unknown> | undefined>>;
}

/** What landing a changeset makes of the element at an id. `again` and `given`: another element is there. */
type Fate = "add" | "edit" | "delete" | "move" | "again" | "given";

function fateOf(touch: ElementTouch): Fate {
  if (touch.op === "delete") return touch.movedTo ? "move" : "delete";
  if (touch.taken || touch.from) return "given";
  if (touch.replaced) return "again";
  return touch.op === "add" ? "add" : "edit";
}

const leaves = (fate: Fate): boolean => fate === "delete" || fate === "move";
const remade = (fate: Fate): boolean => fate === "again" || fate === "given";

/** The element a side that gives the id away gives it to, as it found that one. */
const taker = (touch: ElementTouch): Record<string, unknown> | undefined => touch.taken ?? touch.from;

/** What a changeset does to each element and relationship, in the order it staged it. */
function footprintOf(changeset: Changeset, resolve: (id: string) => string): Footprint {
  const elements = new Map<string, ElementTouch>();
  const relationships = new Map<string, "add" | "delete">();
  const linkRows = new Set<string>();
  const linkAdds = new Map<string, StagedChange>();
  const linkRemovals = new Set<string>();
  const linkTaken: Footprint["linkTaken"] = new Map();
  const ordered = (changeset.changes as StagedChange[])
    .map((change, index) => ({ change, sequence: sequenceOf(change, index) }))
    .sort((a, b) => a.sequence - b.sequence);
  for (const { change } of ordered) {
    if (change.type === "relationship-add" || change.type === "relationship-delete") {
      const rel = stagedRelationshipTriple(change);
      const key = rel && relationshipKey({ source: resolve(rel.source), predicate: rel.predicate, target: resolve(rel.target) });
      if (key) linkRows.add(key);
      if (key && change.type === "relationship-delete") linkTaken.set(key, [...(linkTaken.get(key) ?? []), (change.before as { properties?: Record<string, unknown> } | undefined)?.properties]);
      // One that only follows from a delete or a rename is no change to the link (link-plan.ts).
      if (key && !change.implied) {
        if (change.type === "relationship-add") linkAdds.set(key, change);
        const adding = change.type === "relationship-add";
        if (!adding) linkRemovals.add(key);
        // A link added and deleted again here is nothing to land.
        if (!adding && relationships.get(key) === "add") relationships.delete(key);
        else relationships.set(key, adding ? "add" : "delete");
      }
      continue;
    }
    const id = resolve(change.elementId ?? "");
    if (!id) continue;
    const known = elements.get(id);
    const record = (value: unknown) =>
      value && typeof value === "object" ? elementFromRecord(value as Record<string, unknown>, change.layerName, id) : undefined;
    const afterRecord = change.after as Record<string, unknown> | undefined;
    const at = known?.at ?? change.timestamp;
    if (change.type === "add") {
      // A delete then an add leaves an element the base had, replaced.
      elements.set(
        id,
        known?.op === "delete"
          ? { op: "update", before: known.before, after: record(change.after), beforeRecord: known.beforeRecord, afterRecord, replaced: true, early: known.early, at }
          : { op: "add", after: record(change.after), afterRecord, at }
      );
    } else if (change.type === "update") {
      elements.set(id, {
        op: known?.op === "add" ? "add" : "update",
        before: known?.before ?? record(change.before),
        after: record(change.after) ?? known?.after,
        beforeRecord: known?.beforeRecord ?? recordedBefore(change),
        afterRecord: afterRecord ?? known?.afterRecord,
        ...(known?.replaced ? { replaced: true } : {}),
        ...(known?.taken || takerOf(change) ? { taken: known?.taken ?? takerOf(change) } : {}),
        at,
      });
    } else {
      // An element the changeset added and deletes again is nothing to land.
      if (known?.op === "add") elements.delete(id);
      else {
        const early = known?.op === "update" && !known.replaced ? known.afterRecord : known?.early;
        elements.set(id, { op: "delete", before: known?.before ?? record(change.before), beforeRecord: known?.beforeRecord ?? recordedBefore(change), early, at });
      }
    }
  }
  for (const { from, change } of plannedMoves(ordered.map(({ change }) => change))) {
    const [old, next] = [resolve(String(from.path)), resolve(change.elementId)];
    const left = elements.get(old);
    if (left?.op === "delete") left.movedTo = next;
    else if (left && (left.replaced || left.taken)) left.leftFor = next;
    const arrived = elements.get(next);
    if (arrived?.replaced) arrived.from = from;
  }
  return { changeset, elements, relationships, linkRows, linkAdds, linkRemovals, linkTaken };
}

const CONTENT_FIELDS = ["type", "name", "description", "sourceReference"] as const;

/** The content of an element as `field → value`, attributes one field each. */
function fieldsOf(element: GraphElement | undefined): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  if (!element) return fields;
  for (const field of CONTENT_FIELDS) fields.set(field, element[field] ?? null);
  for (const [key, value] of Object.entries(element.attributes ?? {})) fields.set(`attributes.${key}`, value);
  return fields;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The fields where `a` and `b` differ, any of the fields either has. */
function differing(a: Map<string, unknown>, b: Map<string, unknown>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter((field) => !same(a.get(field), b.get(field))).sort();
}

/** Two updates that each record the element they were staged on, which landing merges field by field. */
type Recorded = ElementTouch & { beforeRecord: Record<string, unknown>; afterRecord: Record<string, unknown> };

const isRecorded = (touch: ElementTouch): touch is Recorded => touch.op === "update" && !!touch.beforeRecord && !!touch.afterRecord;

/**
 * The fields landing `later` after `earlier` would refuse, read with the landing's own merge (accepted
 * gaps, references and the other fields a graph element leaves out included) against the element as
 * the base has it now. Only fields `earlier` writes are the pair's: the rest is the base's drift. The
 * fields carry the names a refusal gives them.
 */
function refusedAfter(earlier: Recorded, later: Recorded, now: Record<string, unknown> | undefined): string[] {
  const base = now ?? later.beforeRecord;
  const whole = earlier.replaced || earlier.taken;
  const landed = whole ? earlier.afterRecord : mergeStagedUpdate(earlier.beforeRecord, earlier.afterRecord, base).record;
  const { conflicts } = mergeStagedUpdate(later.beforeRecord, later.afterRecord, landed);
  // A replacement writes every field, so each refusal after it is the pair's.
  if (whole) return conflicts;
  const changed = changedFields(earlier);
  return conflicts.filter((field) => changed.includes(field));
}

/** The fields an update changes, as landing names them. */
const changedFields = (touch: Recorded): string[] => mergeStagedUpdate(touch.beforeRecord, touch.afterRecord, touch.beforeRecord).plan;

/** Whether a change writes a source reference the element didn't have so: an add with one, or an update that sets one. */
function setsSourceReference(touch: ElementTouch): boolean {
  if (touch.op === "add") return hasSourceReference(touch.after);
  if (!touch.afterRecord) return false;
  const after = recordFields(touch.afterRecord).get("source_reference");
  return after !== undefined && after !== null && !sameField(recordFields(touch.beforeRecord ?? {}).get("source_reference"), after);
}

/**
 * What each of two changesets changed of one element, field by field, compared with the element as
 * they found it: what landing merges, and the fields it refuses (both changed them differently).
 */
function combine(
  name: Record<"a" | "b", string>,
  a: ElementTouch,
  b: ElementTouch,
  refused?: string[]
): CombinedChange {
  const recorded = isRecorded(a) && isRecorded(b) ? { a, b } : undefined;
  const baseElement = a.before ?? b.before;
  const base = recorded ? recordFields(recorded.a.beforeRecord) : fieldsOf(baseElement);
  const fa = recorded ? recordFields(recorded.a.afterRecord) : fieldsOf(a.after);
  const fb = recorded ? recordFields(recorded.b.afterRecord) : fieldsOf(b.after);
  const changedByA = recorded ? changedFields(recorded.a) : baseElement ? differing(base, fa) : [...fa.keys()];
  const changedByB = recorded ? changedFields(recorded.b) : baseElement ? differing(base, fb) : [...fb.keys()];
  const both = changedByA.filter((f) => changedByB.includes(f));
  const conflicts: FieldChange[] = (refused ?? both.filter((f) => !same(fa.get(f), fb.get(f))))
    .map((field) => ({ field, ...(base.has(field) ? { base: base.get(field) } : {}), values: { [name.a]: fa.get(field), [name.b]: fb.get(field) } }));
  const keeps: FieldChange[] = [
    ...changedByA.filter((f) => !changedByB.includes(f)).map((field) => ({ field, ...(base.has(field) ? { base: base.get(field) } : {}), values: { [name.a]: fa.get(field) } })),
    ...changedByB.filter((f) => !changedByA.includes(f)).map((field) => ({ field, ...(base.has(field) ? { base: base.get(field) } : {}), values: { [name.b]: fb.get(field) } })),
  ];
  // Without the element a side's change was staged on, nothing can be merged field by field.
  const unmergeable =
    (a.op === "add" && b.op === "add") || (a.op === "update" && !a.before) || (b.op === "update" && !b.before);
  const needs =
    conflicts.length > 0
      ? `Both change ${conflicts.map((c) => c.field).join(", ")} to different values: decide each, and stage one update carrying them` +
        (keeps.length > 0 ? ` along with the fields only one changes (${keeps.map((k) => k.field).join(", ")})` : "") +
        ". Then unstage the element from the other."
      : unmergeable
        ? "They can't be merged field by field: stage one change carrying both, and unstage the element from the other."
        : `They change different fields (${keeps.map((k) => k.field).join(", ") || "none that differ"}): landing merges them field by field.`;
  return { changedBy: { [name.a]: changedByA, [name.b]: changedByB }, conflicts, keeps, needs };
}

/** Whether two elements' content is the same, as drift compares it. */
function sameContent(a?: GraphElement, b?: GraphElement): boolean {
  return !!a && !!b && contentHash(a) === contentHash(b);
}

/** Whether two changes leave one element the same, what the content hash leaves out (accepted gaps) included. */
function sameResult(a: ElementTouch, b: ElementTouch): boolean {
  if (!sameContent(a.after, b.after)) return false;
  if (!a.afterRecord || !b.afterRecord) return true;
  const [fa, fb] = [recordFields(a.afterRecord), recordFields(b.afterRecord)];
  return ["accepted_gaps", "references"].every((field) => sameField(fa.get(field), fb.get(field)));
}

interface RawOverlap {
  of: "element" | "relationship";
  id: string;
  a: string;
  b: string;
  opA: string;
  opB: string;
  /** Severity once the order is known may differ: updates and deletes are decided by the order. */
  endpoint?: string;
  kind:
    | "same-add"
    | "both-add-held"
    | "add-held"
    | "both-full-change"
    | "delete-vs-change"
    | "delete-again"
    | "one-or-other"
    | "both-delete"
    | "link-same-add"
    | "link-same-delete"
    | "link-add-delete"
    | "link-to-deleted"
    | "link-to-moved"
    | "link-to-added"
    | "link-to-held"
    | "link-to-changed"
    | "link-to-replaced"
    | "link-to-taken";
  /** The id the other changeset renames `endpoint` to. */
  movedTo?: string;
  /** The changeset that must land before the other, when the pair has such a constraint. */
  before?: "a" | "b";
  /** The changeset that must land last (a delete), when it is not an ordering of necessity. */
  last?: "a" | "b";
  combined?: CombinedChange;
  /** For two updates, what `combined` is when `a`, or `b`, lands second: landing refuses by direction. */
  combinedWhenLater?: Record<"a" | "b", CombinedChange>;
  /** Of two updates, the one that lands whole (replacing the element, or recording none): it should land first. */
  whole?: "a" | "b";
  /** Of two updates that merge in one order and are refused in the other, the one to land first. */
  clean?: "a" | "b";
  /** Of two differing adds or updates, the one that alone writes a source reference: it should land first. */
  sourced?: "a" | "b";
  /** Each side's update records the element it was staged on, so landing it later merges field by field. */
  merges?: { a: boolean; b: boolean };
  /** Each side deletes the element and adds it again, so landing it later replaces what the other landed. */
  replaces?: { a: boolean; b: boolean };
  /** The side that gives the element's id to another element, while the other edits the one it replaces: it should land last. */
  taker?: "a" | "b";
  /** What each side does to the element at `id`, or for a link, what the other side does to `endpoint`. */
  sides?: Partial<Record<"a" | "b", ElementTouch>>;
  /** For a delete after an edit: the fields of the delete's own earlier change that its landing then refuses. */
  early?: string[];
  /** The name an edit gives the element, where the other side deletes it: a delete is refused for another name. */
  renamed?: string;
  /** Set where one side adds the element again and the other edits it. */
  again?: AddedAgain;
  /** Set for a link added to an element that the other side's landing takes away. */
  link?: LinkFate;
  /** Set where the side that edits an element added again also links it. */
  linked?: boolean;
  /** For a link both add with other properties: whether each rewrites one it found, and which found the other's. */
  differ?: { rewrites: boolean; saw: Record<"a" | "b", boolean> };
  /** For a delete and a change or link of its element: the third changeset that adds it again between the two. */
  readded?: string;
}

/** What one side's adding an element again does to the other side's edit of it. */
interface AddedAgain {
  side: "a" | "b";
  /** The edit, landed second, follows to the new element: it has its name and was made after the edit was staged. */
  follows: boolean;
  /** The fields the edit is then refused for. */
  refusedEdit: string[];
  /** The fields the adding side is refused for when it lands second: what it changed before it deleted. */
  refusedAgain: string[];
}

interface LinkFate {
  /** The side that adds the link. */
  holder: "a" | "b";
  /** Landed second, the link follows to the element the other side leaves at the id. */
  follows: boolean;
  /** The other side stages the link too. */
  restaged: boolean;
  /**
   * Both stage it with other properties: whether the holder rewrites it, whether that rewrite finds what the
   * other leaves, whether the other rewrites it too, and which of the two found the other's.
   */
  differ?: { rewrites: boolean; lands: boolean; other: boolean; saw: { holder: boolean; other: boolean } };
  /** The other side has a row for the link, so it was staged knowing of it. */
  seen: boolean;
  /** The link as `relationship_add` takes it. */
  triple: LinkTriple;
  /** The properties the holder gives it. */
  properties?: Record<string, unknown>;
  /**
   * Where it can be staged again to keep it: in the other changeset; only in the holder, once the other has
   * landed (its other end is the holder's own element); or nowhere, the other takes that end away too.
   */
  keep: "there" | "again" | "nowhere";
}

type LinkTriple = { source: string; predicate: string; target: string };

const linkTriple = (key: string): LinkTriple => {
  const [source, predicate, target] = key.split("::");
  return { source, predicate, target };
};

/** The properties the changeset's add of a link gives it. */
const linkProperties = (footprint: Footprint, key: string): Record<string, unknown> | undefined =>
  (footprint.linkAdds.get(key)?.after as { properties?: Record<string, unknown> } | undefined)?.properties;

const sameProperties = (a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean =>
  stableJson(a ?? {}) === stableJson(b ?? {});

/** Whether the changeset took the link off as the other adds it: it was staged on the other's, and replaces it knowingly. */
const sawLink = (footprint: Footprint, other: Footprint, key: string): boolean =>
  (footprint.linkTaken.get(key) ?? []).some((had) => sameProperties(had, linkProperties(other, key)));

/** What the base already has, as `captureBaseIndex` reads it. */
export type BaseHolds = Pick<BaseIndex, "elements">;

const hasSourceReference = (element: GraphElement | undefined): boolean => (element?.sourceReference?.locations?.length ?? 0) > 0;

function endpointsOf(key: string): [string, string] {
  const [source, , target] = key.split("::");
  return [source, target];
}

/** A link named as `tripleOf` names it, as a call takes it. */
const linkTripleOf = (named: string): LinkTriple => {
  const [, source, predicate, target] = /^(.*) --(.*)--> (.*)$/.exec(named)!;
  return { source, predicate, target };
};

const tripleOf = (key: string): string => {
  const [source, predicate, target] = key.split("::");
  return `${source} --${predicate}--> ${target}`;
};

/**
 * A change that gives the id to another element, as the edit of that element it is once the base has it: what
 * landing it makes of it after another plan that gives the id to the same one.
 */
function asEditOfTaker(id: string, touch: ElementTouch): ElementTouch {
  if (!touch.taken || !touch.afterRecord) return touch;
  const beforeRecord: Record<string, unknown> = { ...touch.taken, id: touch.afterRecord.id, path: touch.afterRecord.path };
  return { ...touch, beforeRecord, before: elementFromRecord(beforeRecord, id.split(".")[0], id) };
}

/** The name `edit` leaves the element with, where it is another than the one `gone` found it under. */
function renamedFrom(edit: ElementTouch, gone: ElementTouch): string | undefined {
  const [is, was] = [edit.after?.name, gone.beforeRecord?.name ?? gone.before?.name];
  return is && was && is !== was ? String(is) : undefined;
}

/** The fields a delete changed before deleting, which its landing refuses after `edit`: landing still checks them. */
function earlyRefused(edit: ElementTouch, gone: ElementTouch, now: Record<string, unknown> | undefined): string[] {
  if (!isRecorded(edit) || !gone.early || !gone.beforeRecord) return [];
  return refusedAfter(edit, { op: "update", beforeRecord: gone.beforeRecord, afterRecord: gone.early }, now);
}

function addedAgain(side: "a" | "b", again: ElementTouch, edit: ElementTouch, now: Record<string, unknown> | undefined): AddedAgain | undefined {
  if (!again.afterRecord || !isRecorded(edit)) return undefined;
  // As the landing reads it (`madeAgain`): the edit was staged on the new element, or before it was made.
  const follows =
    edit.beforeRecord.id === again.afterRecord.id || madeAgain({ timestamp: edit.at! }, edit.beforeRecord, again.afterRecord);
  return {
    side,
    follows,
    refusedEdit: mergeStagedUpdate(edit.beforeRecord, edit.afterRecord, again.afterRecord).conflicts,
    refusedAgain: earlyRefused(edit, again, now),
  };
}

function linkFate(
  key: string,
  end: string,
  holderSide: "a" | "b",
  holder: Footprint,
  other: Footprint,
  touched: ElementTouch,
  kind: RawOverlap["kind"],
  held: (id: string) => boolean
): LinkFate {
  const change = holder.linkAdds.get(key)!;
  const triple = linkTriple(key);
  const { source, target } = triple;
  const made = linkedElements(change)[source === end ? "source" : "target"];
  const now = touched.afterRecord;
  const found = made ?? { id: touched.beforeRecord?.id, name: touched.beforeRecord?.name };
  const restaged = other.relationships.get(key) === "add";
  const properties = linkProperties(holder, key);
  const rewrites = holder.linkRemovals.has(key);
  const differ = restaged && (rewrites || !!properties) && !sameProperties(properties, linkProperties(other, key));
  const otherEnd = source === end ? target : source;
  const [mine, theirs] = [holder.elements.get(otherEnd), other.elements.get(otherEnd)];
  const gone = !!theirs && (leaves(fateOf(theirs)) || !!theirs.leftFor);
  return {
    holder: holderSide,
    follows: kind === "link-to-replaced" && !!now && (found.id === now.id || madeAgain(change, { name: found.name }, now)),
    restaged,
    seen: other.linkRows.has(key),
    ...(differ
      ? { differ: { rewrites, lands: rewrites && sawLink(holder, other, key), other: other.linkRemovals.has(key), saw: { holder: sawLink(holder, other, key), other: sawLink(other, holder, key) } } }
      : {}),
    triple,
    properties,
    // The link would be on another element, or the call would name one the other changeset doesn't have.
    keep: gone ? "nowhere" : !theirs && (mine ? fateOf(mine) !== "edit" : !held(otherEnd)) ? "again" : "there",
  };
}

function comparePair(fa: Footprint, fb: Footprint, held: (id: string) => boolean, now: (id: string) => Record<string, unknown> | undefined): RawOverlap[] {
  const out: RawOverlap[] = [];
  const a = fa.changeset.name;
  const b = fb.changeset.name;
  const names = { a, b };

  for (const [id, onA] of fa.elements) {
    const onB = fb.elements.get(id);
    if (!onB) continue;
    const together = !!onA.taken && onA.taken.id === onB.taken?.id;
    const [ta, tb] = together ? [asEditOfTaker(id, onA), asEditOfTaker(id, onB)] : [onA, onB];
    const base = { of: "element" as const, id, a, b, opA: ta.op, opB: tb.op, sides: { a: ta, b: tb } };
    // One that renames the element and adds another at its id takes it away from a delete or an edit of it.
    const against = (touch: ElementTouch, other: ElementTouch): Fate =>
      touch.leftFor && fateOf(touch) === "again" && (fateOf(other) === "delete" || fateOf(other) === "edit") ? "move" : fateOf(touch);
    const [was, is]: [Fate, Fate] = together ? ["edit", "edit"] : [against(ta, tb), against(tb, ta)];
    const sameTaking = was === "given" && is === "given" && taker(ta)?.id === taker(tb)?.id && sameResult(ta, tb);
    if ((was === "delete" && is === "delete") || (was === "move" && is === "move" && ta.movedTo === tb.movedTo)) {
      out.push({ ...base, kind: "both-delete" });
    } else if ((was === "delete" && is === "again") || (was === "again" && is === "delete")) {
      // The delete finds its element only before the other has put a new one there.
      out.push({ ...base, kind: "delete-again", before: was === "delete" ? "a" : "b" });
    } else if (leaves(was) || leaves(is)) {
      const deleter = was === "delete" ? "a" : is === "delete" ? "b" : undefined;
      const other = deleter === "a" ? is : was;
      if (deleter && (other === "edit" || other === "add")) {
        // The delete lands last: what the other stages for the element is then lost with it, or it
        // would have nothing to apply to.
        const [edit, gone] = deleter === "a" ? [tb, ta] : [ta, tb];
        out.push({ ...base, kind: "delete-vs-change", last: deleter, early: earlyRefused(edit, gone, now(id)), renamed: renamedFrom(edit, gone) });
      } else {
        // A rename goes before an edit of the element, which is then staged again on the new id.
        const mover = other === "move" ? undefined : was === "move" && is === "edit" ? "a" : is === "move" && was === "edit" ? "b" : undefined;
        out.push({ ...base, kind: "one-or-other", ...(deleter ? { last: deleter } : {}), ...(mover ? { before: mover } : {}) });
      }
    } else if (remade(was) && remade(is) && !sameTaking) {
      out.push({ ...base, kind: "one-or-other" });
    } else if (ta.op === "add" && tb.op === "add") {
      if (held(id)) out.push({ ...base, kind: "both-add-held" });
      else if (sameResult(ta, tb)) out.push({ ...base, kind: "same-add" });
      else {
        const [sa, sb] = [hasSourceReference(ta.after), hasSourceReference(tb.after)];
        out.push({ ...base, kind: "both-full-change", combined: combine(names, ta, tb), ...(sa !== sb ? { sourced: sa ? "a" : "b" } : {}) });
      }
    } else if ((ta.op === "add" || tb.op === "add") && held(id)) {
      // The add is skipped wherever it lands: only the update touches the base's element.
      out.push({ ...base, kind: "add-held" });
    } else if (sameTaking || (!remade(was) && !remade(is) && sameResult(ta, tb))) {
      out.push({ ...base, kind: "same-add" });
    } else {
      const takes = was === "given" ? "a" : is === "given" ? "b" : undefined;
      const raw: RawOverlap = {
        ...base,
        kind: "both-full-change",
        // The two are of different elements when one takes the id: there is no one element to combine.
        ...(takes ? { taker: takes } : { combined: combine(names, ta, tb) }),
        merges: { a: !!ta.beforeRecord, b: !!tb.beforeRecord },
        ...(ta.replaced || tb.replaced ? { replaces: { a: !!ta.replaced, b: !!tb.replaced } } : {}),
      };
      const adds = was === "again" && is === "edit" ? "a" : is === "again" && was === "edit" ? "b" : undefined;
      if (adds) {
        const [added, edit] = adds === "a" ? [ta, tb] : [tb, ta];
        raw.again = addedAgain(adds, added, edit, now(id));
        raw.renamed = renamedFrom(edit, added);
        const editor = adds === "a" ? fb : fa;
        raw.linked = [...editor.relationships].some(([key, op]) => op === "add" && endpointsOf(key).includes(id));
      }
      if (ta.op === "update" && tb.op === "update") orderUpdates(raw, names, ta, tb, now(id));
      // An update of an element the other adds can only land after that add.
      if (ta.op === "add" && tb.op === "update") raw.before = "a";
      if (ta.op === "update" && tb.op === "add") raw.before = "b";
      out.push(raw);
    }
  }

  for (const [key, opA] of fa.relationships) {
    const opB = fb.relationships.get(key);
    if (!opB) continue;
    const kind = opA === opB ? (opA === "add" ? "link-same-add" : "link-same-delete") : "link-add-delete";
    const differ = kind === "link-same-add" && !sameProperties(linkProperties(fa, key), linkProperties(fb, key));
    out.push({
      of: "relationship",
      id: tripleOf(key),
      a,
      b,
      opA,
      opB,
      kind,
      ...(differ ? { differ: { rewrites: fa.linkRemovals.has(key) && fb.linkRemovals.has(key), saw: { a: sawLink(fa, fb, key), b: sawLink(fb, fa, key) } } } : {}),
    });
  }

  // Links that end on an element the other changeset changes.
  const linkEnds = (holder: Footprint, other: Footprint, holderIsA: boolean): void => {
    for (const [key, op] of holder.relationships) {
      for (const end of new Set(endpointsOf(key))) {
        const touched = other.elements.get(end);
        if (!touched) continue;
        const fate = fateOf(touched);
        const adds = op === "add";
        // An element both stage is an element overlap. It says nothing of a link that an edit of it adds, where
        // the other takes the element away.
        const own = holder.elements.get(end);
        if (own && !(adds && fateOf(own) === "edit" && !touched.leftFor && (remade(fate) || fate === "delete"))) continue;
        // Removed and added by the other too: the two are said of the link itself.
        if (!adds && other.relationships.get(key) === "add") continue;
        // Where the element the link is on goes to another id, the link goes with it.
        const goes = touched.movedTo ?? touched.leftFor;
        // Both removing the link and its end: whichever lands second has nothing to remove.
        if (touched.op === "delete" && !adds) continue;
        const raw: RawOverlap = {
          of: "relationship",
          id: tripleOf(key),
          a: holderIsA ? holder.changeset.name : other.changeset.name,
          b: holderIsA ? other.changeset.name : holder.changeset.name,
          opA: "",
          opB: "",
          endpoint: end,
          kind: goes && adds
            ? "link-to-moved"
            : fate === "delete"
              ? "link-to-deleted"
              : fate === "add"
                ? held(end)
                  ? "link-to-held"
                  : "link-to-added"
                : adds && fate === "again"
                  ? "link-to-replaced"
                  : adds && fate === "given"
                    ? "link-to-taken"
                    : "link-to-changed",
        };
        const otherName = other.changeset.name;
        raw.opA = holderIsA ? `${op} link` : `${touched.op} ${end}`;
        raw.opB = holderIsA ? `${touched.op} ${end}` : `${op} link`;
        raw.sides = holderIsA ? { b: touched } : { a: touched };
        // Which of the two the constraint names: the adder before the holder; the delete last.
        const side = (name: string): "a" | "b" => (name === raw.a ? "a" : "b");
        if (adds && (raw.kind === "link-to-replaced" || raw.kind === "link-to-taken" || raw.kind === "link-to-deleted")) {
          raw.link = linkFate(key, end, side(holder.changeset.name), holder, other, touched, raw.kind, held);
        }
        if (raw.kind === "link-to-added" && adds) raw.before = side(otherName);
        // The delete takes the element's links with it, without a word; landed after, the link follows to
        // the new element or is refused, which is said. One the other stages too lands first.
        // One that rewrites a link the other also stages lands after it, so its properties stand.
        if (raw.kind === "link-to-replaced" || raw.kind === "link-to-taken") {
          const { restaged, follows, differ } = raw.link!;
          if (!restaged || (follows && differ?.rewrites && !differ.other)) raw.before = side(otherName);
          else if (!follows) raw.before = side(holder.changeset.name);
        }
        if (raw.kind === "link-to-deleted" && adds) raw.last = side(otherName);
        if (goes) raw.movedTo = goes;
        out.push(raw);
      }
    }
  };
  linkEnds(fa, fb, true);
  linkEnds(fb, fa, false);
  const taken = (kinds: Array<RawOverlap["kind"]>) => new Set(out.filter((raw) => kinds.includes(raw.kind) && raw.link).map((raw) => raw.id));
  const dropped = taken(["link-to-replaced", "link-to-taken", "link-to-deleted"]);
  const otherwise = new Set(out.filter((raw) => raw.link?.differ).map((raw) => raw.id));
  // A link with one end taken doesn't "go with" its other end, and one that is kept with other properties isn't "skipped".
  return out.filter((raw) => !(raw.kind === "link-to-moved" && dropped.has(raw.id)) && !(raw.kind === "link-same-add" && otherwise.has(raw.id)));
}

/**
 * Which of two updates of one element should land first, and what each order refuses. One that lands
 * whole goes first: landing it second drops what the other landed, silently. Else the order that
 * merges, if only one does. Else, both refusing, the one with a source reference, which then stands.
 */
function orderUpdates(
  raw: RawOverlap,
  name: Record<"a" | "b", string>,
  a: ElementTouch,
  b: ElementTouch,
  now: Record<string, unknown> | undefined
): void {
  // The order is decided by whose edit it is: the field merges say nothing about it.
  if (raw.taker) return;
  const [wa, wb] = [!!a.replaced || !a.beforeRecord, !!b.replaced || !b.beforeRecord];
  if (wa !== wb) raw.whole = wa ? "a" : "b";
  if (!isRecorded(a) || !isRecorded(b)) return;
  // A replacement's add lands whole on whatever is there, so that side is read as never refused.
  const [whenA, whenB] = [a.replaced ? [] : refusedAfter(b, a, now), b.replaced ? [] : refusedAfter(a, b, now)];
  raw.combinedWhenLater = { a: combine(name, a, b, whenA), b: combine(name, a, b, whenB) };
  if (wa || wb || (whenA.length === 0 && whenB.length === 0)) return;
  // Refused only when `a` lands second: `a` goes first.
  if (whenA.length === 0 || whenB.length === 0) raw.clean = whenA.length > 0 ? "a" : "b";
  else if (setsSourceReference(a) !== setsSourceReference(b)) raw.sourced = setsSourceReference(a) ? "a" : "b";
}

/**
 * Which of two changesets should land first where either order lands: preferences, as
 * `[first, then, why]`, the strongest first. A silent loss (a change that lands whole, a skipped add
 * with a source reference) outranks a refusal, which says what it refused.
 */
function preferredFirst(raws: RawOverlap[]): Array<[string, string, string]> {
  const kinds: Array<{ side: (raw: RawOverlap) => "a" | "b" | undefined; why: (first: string, what: string) => string }> = [
    {
      side: (raw) => (raw.taker ? (raw.taker === "a" ? "b" : "a") : undefined),
      why: (first, what) => `'${first}' edits ${what}, whose id the other gives to another element: landed second, the edit is refused with its element gone`,
    },
    {
      side: (raw) => raw.whole,
      why: (first, what) => `'${first}' lands ${what} whole, so landing it second would drop what the other landed`,
    },
    {
      side: (raw) => (raw.opA === "add" ? raw.sourced : undefined),
      why: (first, what) => `only '${first}' sets a source reference for ${what}, and what lands first stands`,
    },
    {
      side: (raw) => (raw.opA === "add" ? undefined : raw.sourced),
      why: (first, what) => `only '${first}' sets a source reference for ${what}, and what lands first stands`,
    },
    {
      side: (raw) => raw.clean,
      why: (first, what) => `${what} then merges, and the other way round '${first}' is refused`,
    },
  ];
  const preferred: Array<[string, string, string]> = [];
  for (const { side, why } of kinds) {
    const pairs = new Map<string, { a: string; b: string; a_ids: string[]; b_ids: string[] }>();
    for (const raw of raws) {
      const first = side(raw);
      if (!first) continue;
      const key = `${raw.a}\u0000${raw.b}`;
      const pair = pairs.get(key) ?? { a: raw.a, b: raw.b, a_ids: [], b_ids: [] };
      (first === "a" ? pair.a_ids : pair.b_ids).push(raw.id);
      pairs.set(key, pair);
    }
    for (const { a, b, a_ids, b_ids } of pairs.values()) {
      if (a_ids.length === b_ids.length) continue;
      const [first, then, ids] = a_ids.length > b_ids.length ? [a, b, a_ids] : [b, a, b_ids];
      const what = ids.length === 1 ? ids[0] : `${ids.length} elements (${ids[0]}, ...)`;
      preferred.push([first, then, why(first, what)]);
    }
  }
  return preferred;
}

/** The changesets that add `id` again after `deleter` deletes it. */
const readdersOf = (raws: RawOverlap[], deleter: string, id: string): string[] =>
  raws.flatMap((raw) => (raw.kind === "delete-again" && raw.id === id && (raw.before === "a" ? raw.a : raw.b) === deleter ? [raw.before === "a" ? raw.b : raw.a] : []));

/** Why `first` lands before `then`, where the pair has such a constraint. */
function whyBefore(raw: RawOverlap, first: string, then: string): string {
  const what = raw.endpoint ?? raw.id;
  if (raw.kind === "delete-again") return `'${first}' deletes ${what}, which '${then}' adds again: its delete finds the element only before that`;
  if (raw.kind === "one-or-other") return `'${first}' renames ${what}, so the change of '${then}' is staged again on the new id`;
  if (raw.link?.differ?.rewrites && raw.link.holder === (then === raw.a ? "a" : "b")) {
    return `'${then}' rewrites the link with its own properties, which landing '${first}' after it would drop`;
  }
  if (raw.link?.restaged) return `'${then}' takes the element that the link of '${first}' is on, and stages the link itself`;
  const does = raw.kind === "link-to-replaced" ? "deletes and adds again" : raw.kind === "link-to-taken" ? "gives to another element" : "adds";
  return `'${then}' stages a change to ${what} that '${first}' ${does}`;
}

/**
 * The order the constraints allow: dependencies first, an adder before what links to its element,
 * a delete last, then the preferences (`preferredFirst`) where they break none of those,
 * otherwise the given order. Names the constraints it could not satisfy.
 */
function orderChangesets(
  footprints: Footprint[],
  raws: RawOverlap[]
): { order: string[]; notes: string[] } {
  const names = footprints.map((f) => f.changeset.name);
  const idToName = new Map(footprints.map((f) => [f.changeset.id, f.changeset.name]));
  const edges: Array<[string, string, string]> = []; // [first, then, why]
  for (const f of footprints) {
    for (const dep of f.changeset.dependsOn ?? []) {
      const depName = idToName.get(dep);
      if (depName) edges.push([depName, f.changeset.name, `'${f.changeset.name}' depends on '${depName}'`]);
    }
  }
  const declared = edges.slice();
  // Kept where they make no cycle: a delete that another changeset's add follows need not be last.
  const soft: Array<[string, string, string]> = [];
  // Whether `x` depends on `y`, also through others: that fixes their order, whatever each stages.
  const dependsOn = (x: string, y: string, seen = new Set<string>()): boolean =>
    declared.some(([first, then]) => then === x && (first === y || (!seen.has(first) && !!seen.add(first) && dependsOn(first, y, seen))));
  for (const raw of raws) {
    if (raw.before) {
      const [first, then] = raw.before === "a" ? [raw.a, raw.b] : [raw.b, raw.a];
      // A replacement staged on top of the link saw it, and stages its removal itself.
      const moot = raw.kind === "link-to-replaced" || raw.kind === "link-to-taken" || raw.kind === "one-or-other";
      if (!(moot && dependsOn(first, then))) {
        edges.push([first, then, whyBefore(raw, first, then)]);
      }
    }
    if (raw.last) {
      const [then, first] = raw.last === "a" ? [raw.a, raw.b] : [raw.b, raw.a];
      // Refused in both orders, so the dependency's order is as good, and it has to be kept.
      if (raw.kind === "one-or-other" && dependsOn(first, then)) continue;
      const addedAgain = (raw.kind === "link-to-deleted" || raw.kind === "delete-vs-change") && readdersOf(raws, then, raw.endpoint ?? raw.id).length > 0;
      (addedAgain ? soft : edges).push([first, then, `'${then}' deletes ${raw.endpoint ?? raw.id}, which '${first}' also changes or links to: the delete lands last`]);
    }
  }
  const notes: string[] = [];
  const placed: string[] = [];
  const remaining = [...names];
  const unique = new Map<string, [string, string, string]>();
  for (const e of edges) if (!unique.has(`${e[0]}\u0000${e[1]}`)) unique.set(`${e[0]}\u0000${e[1]}`, e);
  const constraints = [...unique.values()].filter(([x, y]) => x !== y);
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    from === to || (!seen.has(from) && !!seen.add(from) && constraints.some(([x, y]) => x === from && reaches(y, to, seen)));
  for (const [first, then, why] of soft) {
    if (!reaches(then, first) && !constraints.some(([x, y]) => x === first && y === then)) constraints.push([first, then, why]);
  }
  for (const [first, then, why] of preferredFirst(raws)) {
    if (dependsOn(first, then) || dependsOn(then, first)) continue;
    if (!reaches(then, first)) constraints.push([first, then, why]);
    else if (!reaches(first, then)) {
      notes.push(
        `'${first}' would go before '${then}' (${why}), but the order already puts '${then}' first ` +
          "(a dependency, an added element, a delete, or another such preference)."
      );
    }
  }
  while (remaining.length > 0) {
    const ready = remaining.find((n) => !constraints.some(([first, then]) => then === n && remaining.includes(first)));
    if (ready === undefined) {
      const stuck = constraints.filter(([first, then]) => remaining.includes(first) && remaining.includes(then));
      notes.push(
        `These must each land before the other, so no order satisfies them: ${stuck.map(([, , why]) => why).join("; ")}. ` +
          "One of the changesets has to change (a combined changeset, or a dependsOn)."
      );
      placed.push(...remaining);
      break;
    }
    placed.push(ready);
    remaining.splice(remaining.indexOf(ready), 1);
  }
  for (const [first, then, why] of constraints) {
    if (placed.indexOf(first) < placed.indexOf(then)) notes.push(`'${first}' before '${then}': ${why}.`);
  }
  return { order: placed, notes };
}

/** An element as the texts name it: `"name" (id)`. */
const named = (name: unknown, id: unknown): string => (name ? `"${String(name)}" (${String(id)})` : String(id));

/** The element that was at the id, as the side found it. */
const nameBefore = (touch: ElementTouch | undefined): unknown => touch?.beforeRecord?.name ?? touch?.before?.name;

const takerName = (touch: ElementTouch): string => named(taker(touch)?.name, taker(touch)?.path);

/** What one side does to the element at `id`, which the texts name `what`. */
function does(touch: ElementTouch, what: string): string {
  switch (fateOf(touch)) {
    case "delete":
      return `deletes ${what}`;
    case "move":
      return `renames ${what} to ${touch.movedTo}`;
    case "again":
      return touch.leftFor ? `renames ${what} to ${touch.leftFor} and adds another at its id` : `deletes ${what} and adds another at its id`;
    case "given":
      return `gives the id of ${what} to ${takerName(touch)}`;
    case "add":
      return `adds ${what}`;
    case "edit":
      return `changes ${what}`;
  }
}

/** What a call takes for a changeset: one that shares its name is listed as `name (id)`, which no call resolves. */
const callName = (changeset: string): string => /\((changeset-[\w-]+)\)$/.exec(changeset)?.[1] ?? changeset;

/** The call that takes a changeset's changes to the element off it, with those of the ids its rename joins with it. */
function unstage(changeset: string, id: string, touch: ElementTouch): string {
  const joined = [id, taker(touch)?.path as string | undefined, touch.movedTo, touch.leftFor];
  const ids = [...new Set(joined.filter((x): x is string => !!x))];
  const name = callName(changeset);
  const args = ids.length === 1 ? { changeset: name, elementId: id } : { changeset: name, changes: ids.map((elementId) => ({ elementId })) };
  return `changeset_unstage ${JSON.stringify(args)}`;
}

/** The calls that stage the link in a changeset. */
const stageLink = (changeset: string, link: LinkFate): string =>
  `changeset_activate ${JSON.stringify({ changeset: callName(changeset) })}, then relationship_add ${JSON.stringify({ ...link.triple, properties: link.properties })}`;

/** The call that takes a link off a changeset. */
const unstageLink = (changeset: string, link: LinkFate): string =>
  `changeset_unstage ${JSON.stringify({ changeset: callName(changeset), ...link.triple })}`;

/** The overlap as the later changeset meets it once the earlier one has landed. */
function describe(
  raw: RawOverlap,
  earlier: "a" | "b",
  names: { earlier: string; later: string },
  /** The later one depends on the earlier, so no text may say to land them the other way round. */
  fixed: boolean
): Pick<ChangesetOverlap, "reason" | "severity" | "consequence" | "resolve"> {
  const later: "a" | "b" = earlier === "a" ? "b" : "a";
  const laterOp = earlier === "a" ? raw.opB : raw.opA;
  const prefix = `After '${names.earlier}' lands, '${names.later}' overlaps it. `;
  const [first, then] = [raw.sides?.[earlier], raw.sides?.[later]];
  const what = named(nameBefore(raw.sides?.a) ?? nameBefore(raw.sides?.b), raw.id);
  const ofDrift = (kind: "element" | "relationship", reason: ElementOverlapReason | RelationshipOverlapReason, op?: string) => {
    const { consequence, resolve } = overlapConsequence(kind, reason, op);
    return { consequence: prefix + consequence.replace(/\bThe base\b/g, `'${names.earlier}'`).replace(/\bthe base's\b/g, `'${names.earlier}'s`).replace(/\bthe base\b/g, `'${names.earlier}'`), resolve: resolve.replace(/\bthe base's\b/g, `'${names.earlier}'s`).replace(/\bthe base\b/g, `'${names.earlier}'`) };
  };
  switch (raw.kind) {
    case "same-add":
      if (raw.opA !== "add" || raw.opB !== "add") {
        return {
          reason: "changed-in-base",
          severity: "agrees",
          consequence: `${prefix}Both stage the same content for this element: '${names.later}' rewrites it unchanged.`,
          resolve: "Nothing to do; unstage one if the repeat is not wanted.",
        };
      }
      return { reason: "already-in-base", severity: "agrees", ...ofDrift("element", "already-in-base", "add") };
    case "both-add-held":
      return {
        reason: "already-in-base",
        severity: "agrees",
        consequence: `The base already holds this element: both adds are skipped, whichever lands first, and the base's version stands.`,
        resolve: "Nothing to order. For text of either to land, stage it as an update (model_update).",
      };
    case "add-held": {
      const [adder, updater] = raw.opA === "add" ? [raw.a, raw.b] : [raw.b, raw.a];
      return {
        reason: "already-in-base",
        severity: "info",
        consequence: `The base already holds this element: '${adder}''s add is skipped, and '${updater}''s update lands on the base's version, whichever lands first.`,
        resolve: "Nothing to order.",
      };
    }
    case "both-full-change": {
      if (raw.opA === "add" && raw.opB === "add") {
        const skipped = `${prefix}Both add this element with different content: '${names.later}''s add is skipped, so '${names.earlier}''s version stands and '${names.later}''s text is lost.`;
        if (raw.sourced === earlier) {
          return {
            reason: "already-in-base",
            severity: "ordered",
            consequence: `${skipped} '${names.earlier}''s is the version with a source reference.`,
            resolve: `Land them in this order. For text of '${names.later}' to stand too, stage it as an update (model_update).`,
          };
        }
        return {
          reason: "already-in-base",
          severity: "conflict",
          consequence: `${skipped}${raw.sourced ? ` The version with a source reference is '${names.later}''s, so it is lost.` : ""}`,
          resolve: raw.sourced && !fixed ? `Land '${names.later}' first, or stage one add that carries what both need.` : "Stage one add that carries what both need, and unstage it from the other.",
        };
      }
      if (raw.taker === later) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' gives this element's id to another element, and '${names.earlier}' edits the one it replaces: once the edit has landed, '${names.later}' is refused, naming it.`,
          resolve:
            `Unstage '${names.earlier}''s edit if the element should go, or stage it on the element that takes the id. ` +
            `Or land '${names.earlier}', then stage '${names.later}''s delete and rename again, on the element as it is then.`,
        };
      }
      if (raw.taker === earlier) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.earlier}' gives this element's id to another element, and '${names.later}' edits the one it replaces: once the id is given away, '${names.later}' is refused.`,
          resolve: fixed
            ? `Unstage the edit of '${names.later}', and stage it on the element it was meant for.`
            : `Land '${names.later}' first, or unstage its edit and stage it on the element it was meant for.`,
        };
      }
      const again = raw.again;
      if (again?.side === later && raw.renamed) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.earlier}' renames it to "${raw.renamed}", so '${names.later}', which deletes ${what} and adds it again, is refused.`,
          resolve:
            !fixed && again.follows
              ? `Land '${names.later}' first: the rename then follows to the new element.`
              : `Once '${names.earlier}' has landed, ${unstage(names.later, raw.id, then!)}, and stage again what is still wanted.`,
        };
      }
      if (again?.side === later && again.refusedAgain.length > 0) {
        const fields = again.refusedAgain.join(", ");
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' changes ${fields} before it deletes ${what} and adds it again, and '${names.earlier}' changed it differently: landing '${names.later}' is refused, unless it keeps the base's (onConflict: "keep-base"), which lands the new element without '${names.earlier}''s change.`,
          resolve: fixed
            ? `Land '${names.later}' with onConflict: "keep-base" if '${names.earlier}''s change can go, or unstage the earlier change of '${names.later}' and stage the replacement again.`
            : `Land '${names.later}' first and stage '${names.earlier}''s change again on the new element, or land '${names.later}' with onConflict: "keep-base" if that change can go.`,
        };
      }
      if (again?.side === earlier) {
        if (!again.follows) {
          return {
            reason: "changed-in-base",
            severity: "conflict",
            consequence: `${prefix}'${names.earlier}' deletes ${what} and adds another at its id, and '${names.later}' changed ${again.refusedEdit.length ? `${again.refusedEdit.join(", ")} of ` : ""}the one it deletes: landing '${names.later}' is refused.`,
            resolve: fixed || again.refusedAgain.length || raw.renamed || raw.linked
              ? `Once '${names.earlier}' has landed, ${unstage(names.later, raw.id, then!)}, and change the new element (model_update).`
              : `Land '${names.later}' first (the replacement then drops its change), or once '${names.earlier}' has landed, ${unstage(names.later, raw.id, then!)}, and change the new element (model_update).`,
          };
        }
        if (again.refusedEdit.length === 0) {
          return {
            reason: "changed-in-base",
            severity: "ordered",
            consequence: `${prefix}'${names.earlier}' adds the element again, and '${names.later}''s change, staged before that, follows to it: landing merges field by field. Landed the other way round, the replacement drops the change.`,
            resolve: `Land '${names.earlier}' first.`,
          };
        }
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}Both change ${again.refusedEdit.join(", ")} to different values: landing '${names.later}' is refused, unless it keeps the base's (onConflict: "keep-base"), which leaves '${names.earlier}''s and lands the rest of '${names.later}'.`,
          resolve: `Stage one update with the values that should stand (see combined), and unstage the element from the other.`,
        };
      }
      if (raw.replaces?.[later]) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' deletes this element and adds it again, so it lands whole and replaces what '${names.earlier}' landed, silently.`,
          resolve: `${fixed ? "Stage" : `Land '${names.later}' first, or stage`} one change that carries both (see combined), and unstage the element from the other.`,
        };
      }
      if (!raw.merges?.[later]) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' records no element its change was staged on, so it lands whole and replaces what '${names.earlier}' landed, silently.`,
          resolve: "Stage one update that carries both changes (see combined), and unstage the element from the other.",
        };
      }
      const fields = raw.combined?.conflicts.map((c) => c.field) ?? [];
      if (fields.length === 0) {
        return {
          reason: "changed-in-base",
          severity: raw.clean ? "ordered" : "info",
          consequence: `${prefix}Landing merges them field by field: '${names.later}' lands what it changed on '${names.earlier}''s version, and neither loses a field.`,
          resolve: raw.clean ? `Land them in this order: the other way round '${names.earlier}' is refused.` : "Nothing to do.",
        };
      }
      return {
        reason: "changed-in-base",
        severity: "conflict",
        consequence: `${prefix}Both change ${fields.join(", ")} to different values: landing '${names.later}' is refused, unless it keeps the base's (onConflict: "keep-base"), which leaves '${names.earlier}''s and lands the rest of '${names.later}'.`,
        resolve:
          (!fixed && raw.clean && raw.clean !== earlier ? `Landing '${names.later}' first merges them. ` : "") +
          (!fixed && raw.sourced && raw.sourced !== earlier ? `'${names.later}' is the one with the source reference: land it first. ` : "") +
          `If '${names.later}' is a plan and '${names.earlier}' was built from it, land it with onConflict: "keep-base". Otherwise stage one update with the values that should stand (see combined), and unstage the element from the other.`,
      };
    }
    case "delete-again": {
      return fateOf(first!) === "delete"
        ? {
            reason: "removed-in-base",
            severity: "ordered",
            consequence: `${prefix}'${names.earlier}' deletes ${what}, and '${names.later}' then adds another at its id: both land, in this order only.`,
            resolve: `Land '${names.earlier}' first.`,
          }
        : {
            reason: "changed-in-base",
            severity: "conflict",
            consequence: `${prefix}'${names.earlier}' deletes ${what} and adds another at its id, so '${names.later}''s delete is refused: the base has another element there.`,
            resolve: `${fixed ? "" : `Land '${names.later}' first. `}If '${names.earlier}' has landed, ${unstage(names.later, raw.id, then!)}, and delete the new element if it should go too.`,
          };
    }
    case "one-or-other": {
      const [was, is] = [fateOf(first!), fateOf(then!)];
      const rivals = was === "given" && is === "given" && taker(first!)?.id !== taker(then!)?.id;
      const consequence = rivals
        ? `'${names.earlier}' and '${names.later}' give the id of ${what} to different elements, ${takerName(first!)} and ${takerName(then!)}`
        : `'${names.earlier}' ${does(first!, what)}, and '${names.later}' ${does(then!, what)}`;
      return {
        reason: leaves(was) ? "removed-in-base" : "changed-in-base",
        severity: "conflict",
        consequence: `${prefix}${consequence}: whichever lands second is refused.`,
        // A delete is cleared with one call and no work lost, so it is the side to land second.
        resolve:
          was === "delete" && remade(is) && !fixed
            ? `Land '${names.later}' first, then clear the delete: ${unstage(names.earlier, raw.id, first!)}.`
            : `Once '${names.earlier}' has landed, ${unstage(names.later, raw.id, then!)}, and stage again what is still wanted, on the model as it is then.`,
      };
    }
    case "delete-vs-change": {
      const deleterIsLater = laterOp === "delete";
      if (raw.readded) return saidElsewhere(raw, names.earlier, raw.id, prefix);
      if (deleterIsLater && raw.renamed) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.earlier}' renames it to "${raw.renamed}", so '${names.later}''s delete of ${what} is refused, and landed the other way round the rename is.`,
          resolve: `Once '${names.earlier}' has landed, ${unstage(names.later, raw.id, then!)}, and delete it again if it is still meant.`,
        };
      }
      if (deleterIsLater && raw.early?.length) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' changes ${raw.early.join(", ")} before it deletes ${what}, and '${names.earlier}' changed it differently: landing '${names.later}' is refused, unless it keeps the base's (onConflict: "keep-base"), which deletes the element all the same.`,
          resolve: `Land '${names.later}' with onConflict: "keep-base" if the element should still go, or ${unstage(names.later, raw.id, then!)}.`,
        };
      }
      return deleterIsLater
        ? { reason: "changed-in-base", severity: "conflict", ...ofDrift("element", "changed-in-base", "delete") }
        : { reason: "removed-in-base", severity: "conflict", ...ofDrift("element", "removed-in-base", laterOp) };
    }
    case "both-delete":
      return { reason: "already-removed", severity: "agrees", ...ofDrift("element", "already-removed", "delete") };
    case "link-same-add":
      if (raw.differ) {
        const call = JSON.stringify({ changeset: callName(names.later), ...linkTripleOf(raw.id) });
        return {
          reason: "already-in-base",
          severity: "conflict",
          consequence: `${prefix}Both stage this link, with different properties: ${raw.differ.rewrites ? `landing '${names.later}' is refused` : `the add of '${names.later}' is skipped, so its properties are lost`}.`,
          resolve: `Unstage it from the changeset whose properties should not stand. For '${names.later}': changeset_unstage ${call}.`,
        };
      }
      return { reason: "already-in-base", severity: "agrees", ...ofDrift("relationship", "already-in-base", "add") };
    case "link-same-delete":
      return { reason: "already-removed", severity: "agrees", ...ofDrift("relationship", "already-removed", "delete") };
    case "link-add-delete":
      return laterOp.startsWith("delete")
        ? {
            reason: "already-in-base",
            severity: "conflict",
            consequence: `${prefix}'${names.earlier}' adds this link and '${names.later}' deletes it: landing '${names.later}' removes what '${names.earlier}' added.`,
            resolve: "Unstage one of the two, whichever the link's fate should not follow.",
          }
        : { reason: "already-removed", severity: "conflict", ...ofDrift("relationship", "already-removed", "add") };
    case "link-to-deleted":
    case "link-to-moved":
    case "link-to-added":
    case "link-to-held":
    case "link-to-changed":
    case "link-to-replaced":
    case "link-to-taken":
      return describeLink(raw, earlier, names, prefix, fixed);
  }
}

function describeLink(
  raw: RawOverlap,
  earlier: "a" | "b",
  names: { earlier: string; later: string },
  prefix: string,
  fixed: boolean
): Pick<ChangesetOverlap, "reason" | "severity" | "consequence" | "resolve"> {
  const end = raw.endpoint!;
  if (raw.kind === "link-to-held") {
    return {
      reason: "endpoint-added-elsewhere",
      severity: "info",
      consequence: `The link ends on ${end}, which the other changeset adds and the base already holds: the add is skipped, and the link ends on the base's element whichever lands first.`,
      resolve: "Nothing to order.",
    };
  }
  if (raw.kind === "link-to-replaced" || raw.kind === "link-to-taken") return describeDroppedLink(raw, names, prefix, fixed);
  if (raw.kind === "link-to-moved") {
    return {
      reason: "endpoint-changed-elsewhere",
      severity: "info",
      consequence: `${prefix}The link ends on ${end}, which the other changeset renames to ${raw.movedTo}. The link goes with the element, whichever lands first.`,
      resolve: "Nothing to do.",
    };
  }
  if (raw.kind === "link-to-added") {
    return earlier === (raw.before ?? earlier)
      ? {
          reason: "endpoint-added-elsewhere",
          severity: "ordered",
          consequence: `${prefix}The link ends on ${end}, which '${names.earlier}' adds, so it lands after it.`,
          resolve: `Land '${names.earlier}' first, or make '${names.later}' depend on it (changeset_update with dependsOn).`,
        }
      : {
          reason: "endpoint-added-elsewhere",
          severity: "conflict",
          consequence: `${prefix}The link ends on ${end}, which '${names.later}' adds and '${names.earlier}' lands first: the link has nothing to end on.`,
          resolve: `Land '${names.later}' first.`,
        };
  }
  if (raw.kind === "link-to-deleted") {
    if (raw.readded) return saidElsewhere(raw, raw.opA.startsWith("delete") ? raw.a : raw.b, end, prefix);
    const deleterIsEarlier = (earlier === "a" ? raw.opA : raw.opB).startsWith("delete");
    return deleterIsEarlier
      ? {
          reason: "endpoint-removed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.earlier}' deletes ${end}, which is an end of this link: landing writes a link to an element that no longer exists, which validation may refuse.`,
          resolve: `Point the link at the element that replaces ${end}, or unstage it.`,
        }
      : {
          reason: "linked-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.earlier}' links ${end}, which '${names.later}' deletes; landing the delete takes that link with it, without a word.`,
          resolve: `Unstage the delete of ${end} from '${names.later}' if the link should stay, or the link from '${names.earlier}' if it should go.`,
        };
  }
  const other = raw.sides?.a ?? raw.sides?.b;
  return {
    reason: "endpoint-changed-elsewhere",
    severity: "info",
    consequence:
      other && remade(fateOf(other))
        ? `${prefix}The other changeset takes the element at ${end} away, and its links with it: the link this one removes goes in either order.`
        : `${prefix}The link ends on ${end}, which the other changeset changes. The element keeps its id, so the link is as right as it was.`,
    resolve: "Nothing to do.",
  };
}

/** A delete that a third changeset's add follows before the other lands: that pair says what becomes of it. */
const saidElsewhere = (raw: RawOverlap, deleter: string, id: string, prefix: string): Pick<ChangesetOverlap, "reason" | "severity" | "consequence" | "resolve"> => ({
  reason: raw.of === "element" ? "removed-in-base" : "endpoint-changed-elsewhere",
  severity: "info",
  consequence: `${prefix}'${deleter}' deletes ${id}, which '${raw.readded}' adds again before the other lands: what becomes of it there is said in the overlap with '${raw.readded}'.`,
  resolve: "Land them in the suggested order.",
});

/** A link added to an element that the other changeset takes away: deleted and added again, or its id given away. */
function describeDroppedLink(
  raw: RawOverlap,
  names: { earlier: string; later: string },
  prefix: string,
  fixed: boolean
): Pick<ChangesetOverlap, "reason" | "severity" | "consequence" | "resolve"> {
  const end = raw.endpoint!;
  const link = raw.link!;
  const [linker, other] = link.holder === "a" ? [raw.a, raw.b] : [raw.b, raw.a];
  const linkerFirst = names.earlier === linker;
  const touched = raw.sides![link.holder === "a" ? "b" : "a"]!;
  const what = named(nameBefore(touched), end);
  const becomes =
    raw.kind === "link-to-taken" ? `gives the id of ${what} to ${takerName(touched)}` : `deletes ${what} and adds it again`;
  const made = raw.kind === "link-to-taken" ? "the link stays with the element it was made on" : "the link was made on the element that was there";
  if (link.restaged) {
    if (link.differ) {
      const { rewrites, lands, other: rewritten } = link.differ;
      if (link.follows && lands && !rewritten) {
        return linkerFirst
          ? {
              reason: "endpoint-changed-elsewhere",
              severity: "conflict",
              consequence: `${prefix}'${other}' ${becomes} and stages this link with other properties, which replace those of '${linker}'.`,
              resolve: `Land '${other}' first.`,
            }
          : {
              reason: "endpoint-changed-elsewhere",
              severity: "ordered",
              consequence: `${prefix}'${other}' ${becomes} and stages this link too; '${linker}' then rewrites it with its own properties, which the other order drops.`,
              resolve: `Land '${other}' first.`,
            };
      }
      return {
        reason: "endpoint-changed-elsewhere",
        severity: "conflict",
        consequence: `${prefix}'${other}' ${becomes} and stages this link too, with other properties than '${linker}' gives it: ${
          rewritten
            ? "only one of the two can stand"
            : rewrites
              ? `those of '${linker}' don't stand: landed first they are replaced, and landed second '${linker}' is refused`
              : `those of '${linker}' are lost${link.follows ? "" : `, and landed second '${linker}' is refused`}`
        }.`,
        resolve:
          `Stage the properties that should stand in '${other}': ${unstageLink(other, link)}, then ${stageLink(other, link)}. ` +
          `Then ${unstageLink(linker, link)}.`,
      };
    }
    if (link.follows) {
      return {
        reason: "endpoint-changed-elsewhere",
        severity: "info",
        consequence: `${prefix}'${other}' ${becomes} and stages this link too, so it stays in either order.`,
        resolve: "Nothing to order.",
      };
    }
    return linkerFirst
      ? {
          reason: "endpoint-changed-elsewhere",
          severity: "ordered",
          consequence: `${prefix}'${other}' ${becomes} and stages this link too, so it stays, in this order only: the other way round '${linker}' is refused.`,
          resolve: `Land '${linker}' first.`,
        }
      : {
          reason: "endpoint-changed-elsewhere",
          severity: "conflict",
          consequence: `${prefix}'${other}' ${becomes}. The link of '${linker}' stays with the element it was made on, which goes: landing '${linker}' is refused.`,
          resolve: `Land '${linker}' first: '${other}' stages the link itself.`,
        };
  }
  // Where nothing else keeps it, the other changeset can stage it on what it leaves at the id.
  const lead = raw.kind === "link-to-taken" ? "If the element that takes the id should have the link" : "To keep the link";
  // A dependency fixes which lands first: the other, depending on the linking plan, sees what that adds; the linking
  // plan, depending on the other, can only stage it again itself.
  const how = link.keep === "nowhere" || !fixed ? link.keep : linkerFirst ? "there" : "again";
  const keep =
    how === "there"
      ? `${lead}: ${stageLink(other, link)}, and land '${linker}' first.`
      : how === "again"
        ? `${lead}: land '${other}' first, then ${unstageLink(linker, link)}, then ${stageLink(linker, link)}.`
        : `'${other}' takes the element at the other end too: once it has landed, ${unstageLink(linker, link)}, and link what is there then, if that is still meant.`;
  if (linkerFirst) {
    return {
      reason: "linked-in-base",
      severity: "conflict",
      consequence: `${prefix}'${other}' ${becomes}: landing it takes this link, which '${linker}' lands first, without a word.`,
      resolve: link.follows && !fixed ? `Land '${other}' first: the link then lands on the new element.` : keep,
    };
  }
  if (link.follows) {
    return {
      reason: "endpoint-changed-elsewhere",
      severity: "ordered",
      consequence: `${prefix}'${other}' ${becomes}, and the link lands on the new element, so it stays. Landed the other way round it is lost.`,
      resolve: `Land '${other}' first, or make '${linker}' depend on it (changeset_update with dependsOn).`,
    };
  }
  return {
    reason: "endpoint-changed-elsewhere",
    severity: "conflict",
    consequence: `${prefix}'${other}' ${becomes}. ${made[0].toUpperCase()}${made.slice(1)}: landing '${linker}' is refused. Landed the other way round, the link is taken without a word.`,
    resolve: `Neither order keeps it as staged. ${keep}`,
  };
}

/**
 * Whether the later changeset was staged on what the earlier one stages, so that landing it second builds on that.
 * A `dependsOn` declared after a change was staged shows that change nothing (#2783).
 */
function builtOn(raw: RawOverlap, earlier: "a" | "b", refused: boolean): boolean {
  const later = earlier === "a" ? "b" : "a";
  // Other properties on one link: only one that took the earlier's off replaces them knowingly.
  if (raw.differ) return raw.differ.saw[later];
  if (raw.link?.differ) return raw.link.differ.saw[raw.link.holder === later ? "holder" : "other"];
  if (raw.link) return raw.link.holder === later ? raw.link.follows : raw.link.restaged;
  if (raw.of !== "element" || !raw.sides) return true;
  return !refused && stagedOn(raw.sides[earlier]!, raw.sides[later]!);
}

/** Whether `then` was staged on what `first` stages of the element. */
function stagedOn(first: ElementTouch, then: ElementTouch): boolean {
  // One staged on a deletion or a rename finds nothing at the id: it can only have added.
  return leaves(fateOf(first)) ? fateOf(then) === "add" : sawElement(first, then);
}

/** Whether `then` found the element as `first` leaves it: staged before `first`, or without it, it did not. */
function sawElement(first: ElementTouch, then: ElementTouch): boolean {
  const [left, found] = [first.afterRecord, then.beforeRecord];
  // Without the records of an older changeset there is nothing to tell by.
  if (!left || !found) return !remade(fateOf(first));
  if (first.op === "add" || remade(fateOf(first))) {
    if (found.id !== left.id) return false;
    const [a, b] = [recordFields(left), recordFields(found)];
    return [...a.keys()].every((field) => sameField(a.get(field), b.get(field)));
  }
  const [a, b] = [recordFields(left), recordFields(found)];
  return changedFields(first as Recorded).every((field) => sameField(a.get(field), b.get(field)));
}

/**
 * The plans an overlaps answer is about: those in an overlap with another, and those that depend on
 * another or are depended on (an ordering a landing has to keep). The rest are compared and found to
 * touch nothing in common, so a compact answer counts them (#2540) instead of listing each.
 */
export function plansInOverlaps(report: OverlapReport): Set<string> {
  const involved = new Set<string>();
  for (const pair of report.pairs) for (const name of pair.changesets) involved.add(name);
  const nameById = new Map(report.changesets.map((c) => [c.id, c.name]));
  for (const c of report.changesets) {
    if (!c.dependsOn?.length) continue;
    involved.add(c.name);
    for (const id of c.dependsOn) {
      const name = nameById.get(id);
      if (name) involved.add(name);
    }
  }
  return involved;
}

export interface OverlapOptions {
  /** The most overlaps listed (default: all). A page size: counts are always whole. */
  limit?: number;
  offset?: number;
  /**
   * Read every overlap in this order (changeset names) instead of the suggested one: the order a
   * landing will actually use, so what is said about each overlap is what that landing does.
   */
  landOrder?: string[];
  /** What the base already holds: adds of those are skipped at landing (#2338). Without it, none is. */
  baseHolds?: BaseHolds;
  /**
   * The base's element as it is now, which two updates are merged against. Without it, the second is
   * read as staged on what the base has.
   */
  baseElement?: BaseElement;
}

/**
 * Compares the changesets pairwise. `changesets` are staged plans in the order the caller wants them
 * considered (the suggested order starts from it).
 */
export function computeChangesetOverlaps(changesets: Changeset[], options: OverlapOptions = {}): OverlapReport {
  // Staged links may spell an end by UUID or by dotted path: both map to the path.
  const uuidToPath = new Map<string, string>();
  for (const cs of changesets) {
    for (const change of cs.changes as StagedChange[]) {
      for (const record of [change.before, change.after]) {
        const r = record as { id?: unknown; path?: unknown } | undefined;
        if (r && typeof r.id === "string" && typeof r.path === "string" && r.id !== r.path) uuidToPath.set(r.id, r.path);
      }
    }
  }
  const resolve = (id: string): string => uuidToPath.get(id) ?? id;
  const footprints = changesets.map((c) => footprintOf(c, resolve));
  const names = changesets.map((c) => c.name);
  const holds = options.baseHolds?.elements ?? {};
  const held = (id: string): boolean => Object.prototype.hasOwnProperty.call(holds, id);
  const now = (id: string): Record<string, unknown> | undefined => options.baseElement?.(id.slice(0, id.indexOf(".")), id);
  const raws: RawOverlap[] = [];
  for (let i = 0; i < footprints.length; i++) {
    for (let j = i + 1; j < footprints.length; j++) raws.push(...comparePair(footprints[i], footprints[j], held, now));
  }
  const { order: suggested, notes } = orderChangesets(footprints, raws);
  const landing = options.landOrder?.length ? options.landOrder : suggested;
  const order = suggested;
  const position = new Map(landing.map((n, i) => [n, i]));

  // A changeset that depends on the other builds on it, so the two are ordered, not in conflict.
  const idByName = new Map(changesets.map((c) => [c.name, c.id]));
  const byId = new Map(changesets.map((c) => [c.id, c]));
  const closure = (c: Changeset): Set<string> => {
    const seen = new Set<string>();
    const walk = (cs: Changeset): void => {
      for (const id of cs.dependsOn ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const next = byId.get(id);
        if (next) walk(next);
      }
    };
    walk(c);
    return seen;
  };
  const dependsOnOther = (x: string, y: string): boolean => {
    const cx = changesets.find((c) => c.name === x);
    return !!cx && closure(cx).has(idByName.get(y) ?? "");
  };

  // Through a third, each staged on the one before: what the last found differs from the first's by the middle one's change.
  const elementsOf = new Map(footprints.map((f) => [f.changeset.name, f.elements]));
  const stagedThrough = (first: string, then: string, id: string, seen = new Set<string>()): boolean =>
    names.some((middle) => {
      if (seen.has(middle) || middle === first || middle === then || !dependsOnOther(middle, first) || !dependsOnOther(then, middle)) return false;
      seen.add(middle);
      const on = (x: string, y: string): boolean => {
        const [under, over] = [elementsOf.get(x)!.get(id), elementsOf.get(y)!.get(id)];
        return !!under && !!over && (stagedOn(under, over) || stagedThrough(x, y, id, new Set(seen)));
      };
      return on(first, middle) && on(middle, then);
    });

  const overlaps: ChangesetOverlap[] = raws.map((raw) => {
    const earlier: "a" | "b" = (position.get(raw.a) ?? 0) <= (position.get(raw.b) ?? 0) ? "a" : "b";
    const names = earlier === "a" ? { earlier: raw.a, later: raw.b } : { earlier: raw.b, later: raw.a };
    // Which of two updates is refused depends on which lands second.
    const combined = raw.combinedWhenLater?.[earlier === "a" ? "b" : "a"] ?? raw.combined;
    const ordered = dependsOnOther(names.later, names.earlier);
    const deleter = raw.kind === "link-to-deleted" ? (raw.opA.startsWith("delete") ? raw.a : raw.b) : raw.kind === "delete-vs-change" ? (raw.opA === "delete" ? raw.a : raw.b) : undefined;
    const readded =
      deleter === names.earlier
        ? readdersOf(raws, deleter, raw.endpoint ?? raw.id).find((name) => position.get(name)! > position.get(deleter)! && position.get(name)! < position.get(names.later)!)
        : undefined;
    const described = describe({ ...raw, combined, ...(readded ? { readded } : {}) }, earlier, names, ordered);
    // Staged knowing of a link that it then takes with its element: a staged removal, not a loss behind anyone's back.
    const removes = !!raw.link && raw.link.holder === earlier && !raw.link.restaged && raw.link.seen;
    const again = raw.again?.side === (earlier === "a" ? "b" : "a") ? raw.again.refusedAgain : raw.again?.refusedEdit;
    const refused = !!(combined?.conflicts.length || raw.early?.length || raw.renamed || again?.length);
    if (ordered && removes) {
      const end = raw.endpoint!;
      return {
        of: raw.of,
        id: raw.id,
        changesets: [names.earlier, names.later],
        operations: { [raw.a]: raw.opA, [raw.b]: raw.opB },
        reason: described.reason,
        severity: "ordered" as const,
        consequence: `'${names.later}' depends on '${names.earlier}' and stages the removal of this link with ${end}: landing '${names.later}' takes it.`,
        resolve:
          raw.kind === "link-to-deleted"
            ? `Unstage the delete of ${end} from '${names.later}' if the link should stay.`
            : `${raw.kind === "link-to-taken" ? "If the element that takes the id should have the link" : "To keep the link"}: ${stageLink(names.later, raw.link!)}.`,
        endpoint: end,
      };
    }
    if (ordered && (builtOn(raw, earlier, refused) || (raw.of === "element" && stagedThrough(names.earlier, names.later, raw.id)))) {
      // Staged on top of the earlier one (dependsOn, also through others): it saw what the earlier
      // stages, so nothing is replaced behind its back.
      return {
        of: raw.of,
        id: raw.id,
        changesets: [names.earlier, names.later],
        operations: { [raw.a]: raw.opA, [raw.b]: raw.opB },
        reason: described.reason,
        severity: "ordered" as const,
        consequence: `'${names.later}' depends on '${names.earlier}': it was staged on what '${names.earlier}' stages, so it lands after it and builds on it.`,
        resolve: "Nothing to do; land them in this order.",
        ...(raw.endpoint ? { endpoint: raw.endpoint } : {}),
      };
    }
    return {
      of: raw.of,
      id: raw.id,
      changesets: [names.earlier, names.later],
      operations: { [raw.a]: raw.opA, [raw.b]: raw.opB },
      ...described,
      ...(raw.endpoint ? { endpoint: raw.endpoint } : {}),
      ...(combined ? { combined } : {}),
    };
  });

  const bySeverity: Record<OverlapSeverity, number> = { conflict: 0, ordered: 0, agrees: 0, info: 0 };
  for (const o of overlaps) bySeverity[o.severity]++;
  const pairMap = new Map<string, { changesets: [string, string]; total: number; conflicts: number; ordered: number }>();
  for (const o of overlaps) {
    const key = [...o.changesets].sort().join("\u0000");
    const pair = pairMap.get(key) ?? { changesets: o.changesets, total: 0, conflicts: 0, ordered: 0 };
    pair.total++;
    if (o.severity === "conflict") pair.conflicts++;
    if (o.severity === "ordered") pair.ordered++;
    pairMap.set(key, pair);
  }

  // Conflicts first, then what is ordered, so the first page is what needs a decision.
  const rank: Record<OverlapSeverity, number> = { conflict: 0, ordered: 1, agrees: 2, info: 3 };
  const sorted = [...overlaps].sort((x, y) => rank[x.severity] - rank[y.severity]);
  const offset = Math.max(0, options.offset ?? 0);
  const page = options.limit === undefined ? sorted.slice(offset) : sorted.slice(offset, offset + Math.max(1, options.limit));

  return {
    changesets: changesets.map((c) => ({
      id: c.id,
      name: c.name,
      changes: countStagedChanges(c.changes).total,
      ...(c.dependsOn?.length ? { dependsOn: c.dependsOn } : {}),
    })),
    counts: { total: overlaps.length, bySeverity, pairs: pairMap.size },
    pairs: [...pairMap.values()],
    overlaps: page,
    suggestedOrder: order,
    orderNotes: notes,
    notChecked: [
      "The staged changes are compared with each other; of the base, only which elements it already holds is read. What each changeset would do to the base is the drift report's (changeset_brief with sections: [\"drift\"]).",
      "Elements are matched by id: two changesets that stage the same thing under different names are not seen as overlapping.",
    ],
  };
}
