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
 */

import type { Changeset, StagedChange } from "./changeset.js";
import { countStagedChanges } from "./changeset-summary.js";
import { sequenceOf } from "./changeset.js";
import { contentHash, overlapConsequence, type BaseIndex, type ElementOverlapReason, type RelationshipOverlapReason } from "./changeset-base-index.js";
import { elementFromRecord, relationshipKey, type GraphElement } from "./changeset-graph.js";
import { sameField } from "./field-values.js";
import { fieldsOf as recordFields, mergeStagedUpdate, plannedMoves, recordedBefore, type BaseElement, takerOf } from "./landing-merge.js";
import { stagedRelationshipTriple } from "./relationship-staging.js";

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
}

interface Footprint {
  changeset: Changeset;
  elements: Map<string, ElementTouch>;
  /** Net relationship operations by key `source::predicate::target`. */
  relationships: Map<string, "add" | "delete">;
}

/** What a changeset does to each element and relationship, in the order it staged it. */
function footprintOf(changeset: Changeset, resolve: (id: string) => string): Footprint {
  const elements = new Map<string, ElementTouch>();
  const relationships = new Map<string, "add" | "delete">();
  const ordered = (changeset.changes as StagedChange[])
    .map((change, index) => ({ change, sequence: sequenceOf(change, index) }))
    .sort((a, b) => a.sequence - b.sequence);
  for (const { change } of ordered) {
    if (change.type === "relationship-add" || change.type === "relationship-delete") {
      // One that only follows from a delete or a rename is no change to the link (link-plan.ts).
      const rel = change.implied ? null : stagedRelationshipTriple(change);
      if (rel) {
        const key = relationshipKey({ source: resolve(rel.source), predicate: rel.predicate, target: resolve(rel.target) });
        const adding = change.type === "relationship-add";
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
    if (change.type === "add") {
      // A delete then an add leaves an element the base had, replaced.
      elements.set(
        id,
        known?.op === "delete"
          ? { op: "update", before: known.before, after: record(change.after), beforeRecord: known.beforeRecord, afterRecord, replaced: true }
          : { op: "add", after: record(change.after), afterRecord }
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
      });
    } else {
      // An element the changeset added and deletes again is nothing to land.
      if (known?.op === "add") elements.delete(id);
      else elements.set(id, { op: "delete", before: known?.before ?? record(change.before), beforeRecord: known?.beforeRecord ?? recordedBefore(change) });
    }
  }
  for (const { from, change } of plannedMoves(ordered.map(({ change }) => change))) {
    const left = elements.get(resolve(String(from.path)));
    if (left?.op === "delete") left.movedTo = resolve(change.elementId);
  }
  return { changeset, elements, relationships };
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
  /** The two sides give the element's id to different elements. */
  rivals?: boolean;
}

/** What the base already has, as `captureBaseIndex` reads it. */
export type BaseHolds = Pick<BaseIndex, "elements">;

const hasSourceReference = (element: GraphElement | undefined): boolean => (element?.sourceReference?.locations?.length ?? 0) > 0;

function endpointsOf(key: string): [string, string] {
  const [source, , target] = key.split("::");
  return [source, target];
}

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
    const base = { of: "element" as const, id, a, b, opA: ta.op, opB: tb.op };
    if (ta.op === "delete" && tb.op === "delete") {
      out.push({ ...base, kind: "both-delete" });
    } else if (ta.op === "delete" || tb.op === "delete") {
      // The delete lands last: what the other stages for the element is then lost with it, or it
      // would have nothing to apply to.
      out.push({ ...base, kind: "delete-vs-change", last: ta.op === "delete" ? "a" : "b" });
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
    } else if (sameResult(ta, tb)) {
      out.push({ ...base, kind: "same-add" });
    } else {
      const taker = !!ta.taken === !!tb.taken ? undefined : ta.taken ? "a" : "b";
      const rivals = !!ta.taken && !!tb.taken && !together;
      const raw: RawOverlap = {
        ...base,
        kind: "both-full-change",
        // The two are of different elements when one takes the id: there is no one element to combine.
        ...(taker ? { taker } : rivals ? { rivals } : { combined: combine(names, ta, tb) }),
        merges: { a: !!ta.beforeRecord, b: !!tb.beforeRecord },
        ...(ta.replaced || tb.replaced ? { replaces: { a: !!ta.replaced, b: !!tb.replaced } } : {}),
      };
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
    out.push({ of: "relationship", id: tripleOf(key), a, b, opA, opB, kind });
  }

  // Links that end on an element the other changeset changes.
  const linkEnds = (holder: Footprint, other: Footprint, holderIsA: boolean): void => {
    for (const [key, op] of holder.relationships) {
      for (const end of new Set(endpointsOf(key))) {
        const touched = other.elements.get(end);
        if (!touched) continue;
        const mine = holder.elements.get(end);
        // An element both stage is already an element overlap.
        if (mine) continue;
        const raw: RawOverlap = {
          of: "relationship",
          id: tripleOf(key),
          a: holderIsA ? holder.changeset.name : other.changeset.name,
          b: holderIsA ? other.changeset.name : holder.changeset.name,
          opA: "",
          opB: "",
          endpoint: end,
          kind:
            touched.op === "delete"
              ? touched.movedTo
                ? "link-to-moved"
                : "link-to-deleted"
              : touched.op === "add"
                ? held(end)
                  ? "link-to-held"
                  : "link-to-added"
                : touched.replaced && op === "add"
                  ? "link-to-replaced"
                  : touched.taken && op === "add"
                    ? "link-to-taken"
                    : "link-to-changed",
        };
        const otherName = other.changeset.name;
        raw.opA = holderIsA ? `${op} link` : `${touched.op} ${end}`;
        raw.opB = holderIsA ? `${touched.op} ${end}` : `${op} link`;
        // Which of the two the constraint names: the adder before the holder; the delete last.
        const side = (name: string): "a" | "b" => (name === raw.a ? "a" : "b");
        // The delete of a replacement takes the element's links with it, so the link lands after it.
        if ((raw.kind === "link-to-added" && op === "add") || raw.kind === "link-to-replaced") raw.before = side(otherName);
        if (raw.kind === "link-to-deleted" && op === "add") raw.last = side(otherName);
        if (touched.movedTo) raw.movedTo = touched.movedTo;
        // Both removing the link and its end: whichever lands second has nothing to remove.
        if (touched.op === "delete" && op === "delete") continue;
        out.push(raw);
      }
    }
  };
  linkEnds(fa, fb, true);
  linkEnds(fb, fa, false);
  return out;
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
  if (raw.taker || raw.rivals) return;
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
  // Whether `x` depends on `y`, also through others: that fixes their order, whatever each stages.
  const dependsOn = (x: string, y: string, seen = new Set<string>()): boolean =>
    declared.some(([first, then]) => then === x && (first === y || (!seen.has(first) && !!seen.add(first) && dependsOn(first, y, seen))));
  for (const raw of raws) {
    if (raw.before) {
      const [first, then] = raw.before === "a" ? [raw.a, raw.b] : [raw.b, raw.a];
      // A replacement staged on top of the link saw it, and stages its removal itself.
      if (!(raw.kind === "link-to-replaced" && dependsOn(first, then))) {
        const does = raw.kind === "link-to-replaced" ? "deletes and adds again" : "adds";
        edges.push([first, then, `'${then}' stages a change to ${raw.endpoint ?? raw.id} that '${first}' ${does}`]);
      }
    }
    if (raw.last) {
      const [then, first] = raw.last === "a" ? [raw.a, raw.b] : [raw.b, raw.a];
      edges.push([first, then, `'${then}' deletes ${raw.endpoint ?? raw.id}, which '${first}' also changes or links to: the delete lands last`]);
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

/** The overlap as the later changeset meets it once the earlier one has landed. */
function describe(raw: RawOverlap, earlier: "a" | "b", names: { earlier: string; later: string }): Pick<ChangesetOverlap, "reason" | "severity" | "consequence" | "resolve"> {
  const later: "a" | "b" = earlier === "a" ? "b" : "a";
  const laterOp = earlier === "a" ? raw.opB : raw.opA;
  const prefix = `After '${names.earlier}' lands, '${names.later}' overlaps it. `;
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
          resolve: raw.sourced ? `Land '${names.later}' first, or stage one add that carries what both need.` : "Stage one add that carries what both need, and unstage it from the other.",
        };
      }
      if (raw.rivals) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}The two give this element's id to different elements: once '${names.earlier}' has landed its own, '${names.later}' is refused, or replaces it.`,
          resolve: "Decide which element the id is for, and rename the other to an id of its own (model_update with newId) in its changeset.",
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
          resolve: `Land '${names.later}' first, or unstage its edit and stage it on the element it was meant for.`,
        };
      }
      if (raw.replaces?.[later]) {
        return {
          reason: "changed-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' deletes this element and adds it again, so it lands whole and replaces what '${names.earlier}' landed, silently.`,
          resolve: `Land '${names.later}' first, or stage one change that carries both (see combined), and unstage the element from the other.`,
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
          (raw.clean && raw.clean !== earlier ? `Landing '${names.later}' first merges them. ` : "") +
          (raw.sourced && raw.sourced !== earlier ? `'${names.later}' is the one with the source reference: land it first. ` : "") +
          `If '${names.later}' is a plan and '${names.earlier}' was built from it, land it with onConflict: "keep-base". Otherwise stage one update with the values that should stand (see combined), and unstage the element from the other.`,
      };
    }
    case "delete-vs-change": {
      const deleterIsLater = laterOp === "delete";
      return deleterIsLater
        ? { reason: "changed-in-base", severity: "conflict", ...ofDrift("element", "changed-in-base", "delete") }
        : { reason: "removed-in-base", severity: "conflict", ...ofDrift("element", "removed-in-base", laterOp) };
    }
    case "both-delete":
      return { reason: "already-removed", severity: "agrees", ...ofDrift("element", "already-removed", "delete") };
    case "link-same-add":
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
      return describeLink(raw, earlier, names, prefix);
  }
}

function describeLink(
  raw: RawOverlap,
  earlier: "a" | "b",
  names: { earlier: string; later: string },
  prefix: string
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
  if (raw.kind === "link-to-replaced") {
    return earlier === raw.before
      ? {
          reason: "endpoint-changed-elsewhere",
          severity: "ordered",
          consequence: `${prefix}'${names.earlier}' deletes ${end} and adds it again, and the link lands after that, so it stays.`,
          resolve: `Land '${names.earlier}' first, or make '${names.later}' depend on it (changeset_update with dependsOn).`,
        }
      : {
          reason: "linked-in-base",
          severity: "conflict",
          consequence: `${prefix}'${names.later}' deletes ${end} and adds it again; the delete takes this link, which '${names.earlier}' lands first, without a word.`,
          resolve: `Land '${names.later}' first.`,
        };
  }
  if (raw.kind === "link-to-moved") {
    return {
      reason: "endpoint-changed-elsewhere",
      severity: "info",
      consequence: `${prefix}The link ends on ${end}, which the other changeset renames to ${raw.movedTo}. The link goes with the element, whichever lands first.`,
      resolve: "Nothing to do.",
    };
  }
  if (raw.kind === "link-to-taken") {
    const [linker, taker] = raw.opA.endsWith(" link") ? [raw.a, raw.b] : [raw.b, raw.a];
    return {
      reason: "endpoint-changed-elsewhere",
      severity: "conflict",
      consequence: `${prefix}The link ends on ${end}, whose id '${taker}' gives to another element. The link stays with the element it was made on: once '${taker}' has landed, '${linker}' lands only if that element still has a place, and is refused, naming it, if not.`,
      resolve: `If the element that takes the id should have the link instead, unstage it in '${linker}' and add it again once '${taker}' has landed.`,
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
          resolve: `Stage the link's delete in '${names.later}' too if it should go, or unstage the delete of ${end}.`,
        };
  }
  return {
    reason: "endpoint-changed-elsewhere",
    severity: "info",
    consequence: `${prefix}The link ends on ${end}, which the other changeset changes. The element keeps its id, so the link is as right as it was.`,
    resolve: "Nothing to do.",
  };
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

  const overlaps: ChangesetOverlap[] = raws.map((raw) => {
    const earlier: "a" | "b" = (position.get(raw.a) ?? 0) <= (position.get(raw.b) ?? 0) ? "a" : "b";
    const names = earlier === "a" ? { earlier: raw.a, later: raw.b } : { earlier: raw.b, later: raw.a };
    // Which of two updates is refused depends on which lands second.
    const combined = raw.combinedWhenLater?.[earlier === "a" ? "b" : "a"] ?? raw.combined;
    const described = describe({ ...raw, combined }, earlier, names);
    const ordered = dependsOnOther(names.later, names.earlier);
    if (ordered) {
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
