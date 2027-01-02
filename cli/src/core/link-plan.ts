/**
 * What a plan does to links (#2866).
 *
 * A changeset stages edits: a link made, removed or given other properties, on the elements it was made on. What a
 * delete or a rename does to the links of its element is no edit. It follows from where the plan leaves the elements,
 * and is worked out here, from the base as it is now, for the view, the validator, the landing and the file alike.
 *
 * A link is known by the stored ids of its elements and its predicate, so an element's rename is no change to it.
 * Everything is read by that: the base's links, the plan's edits, and what the two make of each link (`compareLink`).
 *
 * **What the file holds.** A link's row is one of three:
 *
 * - `implied`: it follows from a delete or a rename. It is there for an older version of dr, which lands a plan row by
 *   row, and is never read as someone's change, however many copies a git merge leaves.
 * - `madeOn` and not `implied`: someone's change, whatever its time and number.
 * - neither: an older version staged it, or has written to the plan since, which drops both fields. What it is, is read
 *   from its time and its number ({@link cameWith}), and a link removed at one id and added at another as it was is no edit.
 *
 * **Where that can't tell.** A plan that only an older version wrote, over a base that is as it was, lands row by row, as
 * that version lands it ({@link isAsOlder}). In any other plan the rows with no record are read twice: landed one by one, as
 * the version that wrote them lands them, and by the elements that had their ids. Where an id of a link has had two elements
 * and the two differ, staging, unstaging or landing is refused, with both elements named and what to do
 * ({@link readTwoWays}). So is a link at an id that the base has given to another element since, or a removal at one that
 * nothing has any more (`Edit.unshown`), and a removal that may have come with a delete or not (`Edit.unexplained`). A case
 * found later is closed the same way, not by another reading.
 *
 * That the base gave an id away is known only as far as its index shows it: it has each id's content when the plan was made,
 * and no stored ids (`given`). Not seen, so that the link lands on the element there now: one the base has edited too, whose
 * name fits the id; and a swap an older version landed in the base, which left the stored ids at the old places.
 *
 * A write leaves the rows of every link it does nothing to as they are ({@link settleLinks}).
 */

import { type Change, isLinkChange, sequenceOf, type StagedChange, type UnstagedChange } from "./changeset.js";
import type { BaseIndex } from "./changeset-base-index.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { sameStoredId, standInId } from "../utils/id-generator.js";
import { isMovedAlready, type LandingMerge, madeAgain, movedFrom, movedTogether, movesNamed, nameFitsId, neverUpdated, plannedMoves, takerOf, unclearMoves } from "./landing-merge.js";
import { compareLink, type LinkState, sameLinkState } from "./link-comparison.js";
import { asEnd, type BaseLookup, ElementsById, ENDS, isOtherModels, type LinkedModel, type LinkEnd, type LinkEnds, linkEnds, lookupFor, type Row, rowOf, sameEnd } from "./link-ends.js";
import { type SinceMade, sinceMade } from "./link-record-lost.js";
import type { StagedRewrite } from "./staged-changeset-storage.js";

type Side = (typeof ENDS)[number];
type NewChange = Omit<StagedChange, "sequenceNumber">;

/** A link by the stored ids of its elements, as the base knows them. */
type Link = Pick<Row, "source" | "predicate" | "target">;

/** What the plan does to one link: what it first found, and what it leaves. */
interface Edit {
  link: Link;
  found: LinkState;
  leaves: LinkState;
  /** The staged rows it is read from, in order. */
  rows: StagedChange[];
  /** It leaves a link of an element the plan took away afterwards, so the link is gone too. */
  gone?: true;
  /** Nothing shows that the elements it names are those it was made on, or that it was made on purpose, and that would land another link: why. */
  unshown?: string;
  /** It removes the link, and nothing shows whether that went with the delete of one of its elements: why. */
  unexplained?: string;
  /** For one that is `unshown` or `unexplained`: the ends in doubt. No row says which element they are. */
  unsure?: Side[];
  /** For one that is `unshown` because its ids are other elements' now: the rows that remove the link it changes, by stored id. */
  apart?: StagedChange[];
}

/** What a plan comes to over the base it is read against. */
export interface PlannedLinks {
  /** The plan's changes as they take effect: its element changes, then its links by the dotted ids they have here. */
  effective: StagedChange[];
  /** The links the plan and the base each changed, or that would be another element's. */
  clashes: LandingMerge[];
}

const stateOf = (row: Row | undefined): LinkState => (row ? { ...(row.properties ? { properties: row.properties } : {}) } : null);
const keyOf = (link: Link) => `${link.source}\u0000${link.predicate}\u0000${link.target}`;

function inOrder(changes: ReadonlyArray<Change>): StagedChange[] {
  // The same objects where they are numbered: a landing knows the changes it has settled by them.
  return changes.map((change, index) => (typeof (change as Partial<StagedChange>).sequenceNumber === "number" ? (change as StagedChange) : { ...change, sequenceNumber: sequenceOf(change, index) })).sort((a, b) => a.sequenceNumber - b.sequenceNumber);
}

/** A plan's staged changes, and what was unstaged of it. */
export interface StagedPlan {
  changes: ReadonlyArray<Change>;
  unstaged?: ReadonlyArray<UnstagedChange>;
  /** Reads the plan's base index, for a link that no longer says which elements it was made on. */
  index?: () => Promise<BaseIndex | undefined>;
  /** Reads the changes of the changesets it depends on, landed or staged: what those did to an id, the plan was made over. */
  before?: () => Promise<Change[]>;
}

/** The change that takes an element out of the plan: its delete, or another taking its id. */
interface Taken {
  change: StagedChange;
  /** When it was taken away, each with its number: now, and by the changes this one was staged over (`unstaged` has them). */
  times: ReadonlyMap<string | undefined, number>;
}

/** What takes each element out of the plan, by the element's stored id: more than one where two branches each did. */
function takenBy(changes: ReadonlyArray<StagedChange>, unstaged: ReadonlyArray<UnstagedChange>, base: BaseLookup): Map<string, Taken[]> {
  const moves = plannedMoves(changes);
  const idOf = (record: Record<string, unknown> | undefined, at: string) => (record?.id ? base.idOf(record, at) : undefined);
  const moved = new Set(moves.map(({ change, from }) => idOf(from, change.elementId)));
  // Moved and deleted there, it is taken by that delete. An older version's holds the stored id of the one there before: its name says so.
  const isOf = (change: Change, { change: move, from }: (typeof moves)[number]) =>
    move.elementId === change.elementId && (change.madeOn ? sameStoredId(String(from.id), change.madeOn.id, change.elementId) : move.after?.name === change.before?.name);
  const deletedAfter = (change: Change) => (change.type === "delete" ? moves.find((move) => isOf(change, move))?.from : undefined);
  // An older version drops which element an update gives the id to: the name says it is another's.
  const takes = (change: Change) => change.type === "delete" || (change.type === "update" && (change.madeOn ? !!takerOf(change) : change.before?.name !== change.after?.name));
  const before = new Map<unknown, Array<[string, number]>>();
  for (const { change, sequence } of unstaged) if (change.timestamp && takes(change)) before.set(idOf(change.before, change.elementId), [...(before.get(idOf(change.before, change.elementId)) ?? []), [change.timestamp, sequence]]);
  const taken = new Map<string, Taken[]>();
  for (const change of changes) {
    const there = deletedAfter(change);
    const id = idOf(there ?? (change.type === "delete" || takerOf(change) ? change.before : undefined), change.elementId);
    if (!id || (!there && moved.has(id)) || isMovedAlready(change, base(change.elementId))) continue;
    taken.set(id, [...(taken.get(id) ?? []), { change, times: new Map([...(before.get(id) ?? []), [change.timestamp, change.sequenceNumber]]) }]);
  }
  return taken;
}

/** A row neither `implied` nor with the elements it was made on: an older version staged it, or has written to the plan since. */
export const isUnrecorded = (change: Change) => !change.implied && !change.madeOn;

/**
 * Which of a link's removals (`rows`, in order) came with a change that took one of its elements away (`takes`), and with
 * which. Any other was made on purpose, and stays when that change is unstaged. Asked of the rows an older version has
 * left without a record, and of what a write stages beside a delete (`isAsked`). It is read from what every version keeps:
 *
 * 1. **The same time**: it came with it. One write has one time, which no other row of the plan has
 *    (`StagingAreaManager.stageMany`). A removal given ahead of the delete in one call has another, so it is on purpose.
 * 2. **Staged after the delete**, in a row with no record: it came with it. Versions before 0.26.0 stage the two so, each
 *    at a time of its own.
 * 3. **One delete explains one removal of a link**, an `implied` one of its time included: any other is on purpose. Two
 *    branches that each deleted the element explain two.
 *
 * Only equal times count, so a clock that is behind or ahead does no harm. The time is that of the delete, also of one
 * unstaged for another element to take the id (`Taken.times`).
 *
 * Not told apart, and read as the delete's: a removal another branch made before it deleted the element, in what
 * changeset_merge stages (two models don't say which was first); and, once an older version has dropped the records, one
 * made on another machine in the very millisecond of the delete, or numbered after a delete that took no such link.
 */
function cameWith(rows: ReadonlyArray<StagedChange>, takes: ReadonlyArray<Taken>, isAsked: (row: StagedChange) => boolean): Map<StagedChange, Taken> {
  const came = new Map<StagedChange, Taken>();
  const left = new Set(takes);
  const explain = (row: StagedChange, does: (taken: Taken) => boolean) => {
    const taken = came.has(row) ? undefined : [...left].find(does);
    if (taken && left.delete(taken)) came.set(row, taken);
  };
  const removals = rows.filter((row) => row.type === "relationship-delete");
  for (const row of removals) if (row.implied || isAsked(row)) explain(row, ({ times }) => !!row.timestamp && times.has(row.timestamp));
  // Merged from a branch an older version wrote to, it can be there with the mark and without it.
  for (const row of removals.filter(isUnrecorded)) {
    const marked = removals.find((other) => other.implied && other.elementId === row.elementId && other.timestamp === row.timestamp && came.has(other));
    if (marked && !came.has(row)) came.set(row, came.get(marked)!);
  }
  for (const row of removals) if (isUnrecorded(row)) explain(row, ({ change }) => row.sequenceNumber > change.sequenceNumber);
  return came;
}

/** Whether a row is someone's change among the others (`rows`) without its record: a branch an older version wrote to was merged. */
function isCopy(row: StagedChange, rows: ReadonlyArray<StagedChange>): boolean {
  return isUnrecorded(row) && rows.some((other) => !!other.madeOn && !other.implied && other.type === row.type && other.elementId === row.elementId && other.timestamp === row.timestamp && sameLinkState(stateOf(rowOf(other)), stateOf(rowOf(row))));
}

/**
 * The rows of a link (`rows`) that an older version's rename left without a record, beside someone's change to the link
 * that has one: a branch it wrote to was merged. It adds the link at another id than it was removed at, as it was there,
 * so it takes nothing back of the change, whichever of the two has the higher number.
 */
function movedBeside(rows: ReadonlyArray<StagedChange>): StagedChange[] {
  if (!rows.some((row) => row.madeOn && !row.implied)) return [];
  const unrecorded = rows.filter(isUnrecorded);
  const made = unrecorded.filter((row) => row.type === "relationship-add").at(-1);
  // Of the two branches' removals a merge may have left the other one only.
  const removed = rows.find((row) => row.type === "relationship-delete");
  return made && removed && made.elementId !== removed.elementId && sameLinkState(stateOf(rowOf(made)), stateOf(rowOf(removed))) ? unrecorded : [];
}

/**
 * What a link's rows with no record (`rows`, in order) come to one by one, as an older version lands them. In one plan
 * each removal is of the link as it was there, and one add is left at most. Not so where two branches were merged: a
 * removal can be on purpose (`isRemovedToo`), and one of two adds a change of the link the other lacks (`isMadeTwice`).
 */
function readRowByRow(rows: ReadonlyArray<StagedChange>): { isRemovedToo: boolean; isMadeTwice: boolean; leaves?: LinkState } {
  const there = new Map<string, LinkState>();
  let isMoved = false;
  let [isRemovedToo, isMadeTwice] = [false, false];
  for (const row of rows) {
    const state = stateOf(rowOf(row));
    if (row.type === "relationship-add") {
      isMadeTwice ||= there.has(row.elementId) && !sameLinkState(there.get(row.elementId)!, state);
      there.set(row.elementId, state);
      // With other properties it is the base's own, made since at ids the plan had not removed it at.
    } else if (there.has(row.elementId) && (!isMoved || sameLinkState(there.get(row.elementId)!, state))) there.delete(row.elementId);
    // The first is that of the link where the base has it, which a chain of renames can stage after the add.
    else if (isMoved) isRemovedToo = true;
    else isMoved = true;
  }
  const [one, ...others] = [...there.values()];
  isMadeTwice ||= others.some((state) => !sameLinkState(state, one));
  return { isRemovedToo: isRemovedToo && !isMadeTwice && there.size > 0, isMadeTwice, ...(there.size > 0 ? { leaves: one } : {}) };
}

/**
 * The links given other properties by this version, whose id an older one has given to another element since (`by`): it
 * dropped whose the link was, and left the add (`made`) at the id, where it would land on that one. `moves`: the plan's
 * element changes, each that moves an element saying which.
 */
function changedBeforeGiven(rows: ReadonlyArray<StagedChange>, moves: ReadonlyArray<StagedChange>): Array<{ made: StagedChange; removed: StagedChange; by: StagedChange; sides: Side[] }> {
  const removals = new Map(rows.filter((row) => row.type === "relationship-delete" && isUnrecorded(row)).map((row) => [row.elementId, row]).reverse() as Array<[string, StagedChange]>);
  const givers = moves.filter((change) => change.type === "update" && takerOf(change));
  return rows.flatMap((made) => {
    const removed = made.type === "relationship-add" && isUnrecorded(made) ? removals.get(made.elementId) : undefined;
    if (!removed || removed.sequenceNumber > made.sequenceNumber) return [];
    const givenAt = (side: Side) => givers.find((change) => change.elementId === rowOf(made)![side] && change.sequenceNumber > made.sequenceNumber);
    const sides = ENDS.filter(givenAt);
    return sides.length > 0 ? [{ made, removed, by: givenAt(sides[0])!, sides }] : [];
  });
}

/** The dotted id an element had when a staged link was made on it: the link's own end (`at`), unless the record says another. */
const placeOf = (made: LinkEnd, base: BaseLookup, at: string): string => made.shared?.[0] ?? made.path ?? (base(at)?.path as string | undefined) ?? at;

/** A plan read against a base: where its elements are, the base's links near them, and the plan's edits. */
class Reading {
  readonly edits = new Map<string, Edit>();
  /** The staged rows of each link, the plan's edits or not. */
  readonly rowsOf = new Map<string, StagedChange[]>();
  /** The rows that remove a link along with one of its elements, and the change that took that away. */
  readonly came = new Map<StagedChange, Taken>();
  /** The base's links between elements the plan touches. */
  readonly inBase = new Map<string, { link: Link; row: Row }>();
  private readonly aliases: Map<string, string>;
  /** Ends that are no element here: another model's, or one that is missing. */
  private readonly unresolved = new Set<string>();
  /** Ends recorded while another element had the stored id too, where nothing shows which of them it was: by what they are known by here. */
  private readonly either = new Map<string, LinkEnd>();

  private constructor(
    readonly own: StagedChange[],
    private readonly base: BaseLookup,
    readonly before: ElementsById,
    readonly after: ElementsById,
    /** The plan's element changes, each that moves an element saying which (`movesNamed`). */
    private readonly moves: StagedChange[],
    readonly taken: Map<string, Taken[]>
  ) {
    this.aliases = new Map(after.aliases);
  }

  /** `fresh`: from this sequence number on, the changes are being staged now, by someone who sees the base as it is. */
  static async of(model: LinkedModel, { changes, unstaged = [], index, before: dependencies }: StagedPlan, fresh = Infinity): Promise<Reading> {
    const sorted = inOrder(changes);
    const own = sorted.filter((change) => !isLinkChange(change));
    const rows = sorted.flatMap((change) => (isLinkChange(change) && rowOf(change) ? [{ change, row: rowOf(change)! }] : []));
    const near = await lookupFor(model, rows.map(({ row }) => row), sorted);
    const touched = new Set<string>();
    const touch = (id: string): void => {
      touched.add(id);
      const record = near(id);
      if (record) touched.add(String(record.id)).add(String(record.path));
    };
    for (const change of own) {
      touch(change.elementId);
      for (const record of [change.before, change.madeOn]) if (record?.id) touch(String(record.id));
    }
    for (const { change, row } of rows) {
      for (const side of ENDS) {
        touch(row[side]);
        const made = linkEnds(change)[side];
        if (!made) continue;
        touch(made.id);
        touch(standInId(made.id, placeOf(made, near, row[side])));
      }
    }
    const baseRows = (model.getBaseRelationships?.() ?? []).filter((row) => touched.has(row.source) || touched.has(row.target));
    const base = await lookupFor(model, [...rows.map(({ row }) => row), ...baseRows], sorted);
    const folded = movesNamed(own);
    const [before, after] = [new ElementsById(base), ElementsById.after(base, folded)];
    const reading = new Reading(own, base, before, after, folded, takenBy(folded, unstaged, base));
    reading.read(rows, baseRows, fresh);
    if (index) await reading.checkUnrecorded(model, index, dependencies);
    return reading;
  }

  /**
   * Where a link is given other properties and an older version has dropped which elements it was made on, finds whether
   * its ids still have those. No older version stages such a change, so only a plan this one wrote as well has any. One
   * it only makes or removes is in doubt where the base is shown to have given an id of it to another element.
   */
  private async checkUnrecorded(model: LinkedModel, index: () => Promise<BaseIndex | undefined>, dependencies?: StagedPlan["before"]): Promise<void> {
    const edits = [...this.edits.values()];
    let asked: Promise<SinceMade> | undefined;
    const ask = () =>
      (asked ??= (async () => {
        const { since, given } = await sinceMade(model, await index(), edits.flatMap(({ rows }) => rows.flatMap((change) => ENDS.map((side) => this.before.pathOf(rowOf(change)![side])))));
        // The base's change of an id is none since the plan was made where a changeset it depends on made it.
        // But what that one did after the link was staged, the link was not made over.
        const earlier = ((await dependencies?.()) ?? []).filter((change) => !isLinkChange(change));
        const isPlanned = (id: string, at = "") => {
          const last = earlier.filter((change) => change.elementId === id && Date.parse(change.timestamp ?? "") <= Date.parse(at)).at(-1);
          return !!last && last.after?.name === this.base(id)?.name;
        };
        return { since: (id, at) => (isPlanned(id, at) ? undefined : since(id, at)), given: (id, at) => (isPlanned(id, at) ? undefined : given(id, at)) } satisfies SinceMade;
      })());
    /** Links removed by the stored ids of their elements, which still say which those are. */
    const removedById = edits.filter(({ leaves, rows }) => !leaves && ENDS.some((side) => !rowOf(rows.at(-1)!)![side].includes(".")));
    for (const [key, edit] of this.edits) {
      const there = this.inBase.get(key)?.row;
      if (!edit.leaves) {
        this.checkLost(edit);
        if (there) await this.checkGiven(ask, edit);
        continue;
      }
      // No version adds a link that is there: where the base had it when the plan was made, an older one has left its removal out.
      if (there && !edit.found && edit.rows.every(isUnrecorded)) {
        const ids = ENDS.map((side) => this.before.pathOf(there[side]));
        const had = (await index())?.relationships.includes(`${ids[0]}::${there.predicate}::${ids[1]}`);
        const { since } = await ask();
        if (had && !ids.some((id) => since(id, edit.rows[0].timestamp))) edit.found = stateOf(there);
      }
      // The add names the dotted ids: once they are other elements', it is no longer read as a change of the link removed.
      const removals = edit.found ? [] : removedById.flatMap(({ link, rows }) => (link.predicate === edit.link.predicate && rows.at(-1)!.sequenceNumber < edit.rows[0].sequenceNumber ? rows : []));
      const isApart = removals.length > 0;
      const row = edit.found ? edit.rows.find((change) => change.type === "relationship-delete") : isApart ? edit.rows[0] : undefined;
      if (!row) {
        await this.checkGiven(ask, edit);
        continue;
      }
      const ids = ENDS.flatMap((side) => {
        const at = rowOf(row)![side];
        if (!at.includes(".") || isOtherModels(at) || edit.rows.some((change) => linkEnds(change)[side]?.id)) return [];
        // One of its rows was staged in one write with the change that gives the id to another element: that rename's, no edit.
        if (this.own.some((change) => change.elementId === at && !!change.timestamp && edit.rows.some(({ timestamp }) => timestamp === change.timestamp))) return [];
        // One the plan itself puts at the id is known.
        const held = this.after.at(at);
        return isApart && held && !held.record ? [] : [at];
      });
      if (ids.length === 0) continue;
      const { since: ofId } = await ask();
      const since = (id: string) => ofId(id, row.timestamp);
      const id = ids.find(since);
      if (!id) continue;
      edit.unsure = ENDS.filter((side) => ids.includes(rowOf(row)![side]) && since(rowOf(row)![side]));
      edit.unshown =
        `an older version of dr has removed the plan's record of which elements it was made on. The base has changed since the plan was made, and nothing shows whether ${id} is still the same one: ${since(id)}. ` +
        "It may not have moved. changeset_unstage the link by source and target, then relationship_delete it and relationship_add it with its properties again, on the element meant";
      if (isApart) edit.apart = removals;
    }
  }

  /**
   * Whether a link the plan removes, with no record left, names an id that nothing has any more, while the plan moves the
   * element at its other end. By its rows the link goes with that move; by its elements it is still there.
   */
  private checkLost(edit: Edit): void {
    const lost = ENDS.find((side) => this.isMissing(edit.link[side]));
    if (!lost || !edit.rows.every(isUnrecorded)) return;
    const other = edit.link[lost === "source" ? "target" : "source"];
    const isMoved = !!this.after.wherever(other) && this.moves.some((change) => change.type === "delete" && this.known(this.base.idOf(change.before ?? {}, change.elementId)) === other);
    if (!isMoved) return;
    edit.unsure = [lost];
    edit.unshown =
      `an older version of dr has removed the plan's record of which elements it was made on. Nothing has the id ${edit.link[lost]} now. ` +
      "changeset_unstage the link by source and target, then relationship_delete it again on the element meant, if that is elsewhere now";
  }

  /** Whether a link the plan only makes or only removes, with no record left, is at an id that the base gave to another element. */
  private async checkGiven(ask: () => Promise<SinceMade>, edit: Edit): Promise<void> {
    if (edit.unshown) return;
    const row = edit.rows.at(-1)!;
    const at = rowOf(row)!;
    // A plan that changes the element at the id says itself which that is, and is refused over it where it is another now.
    const isInDoubt = (side: Side) => !edit.rows.some((change) => linkEnds(change)[side]?.id) && at[side].includes(".") && !isOtherModels(at[side]) && !this.own.some((change) => change.elementId === at[side]);
    const sides = ENDS.filter(isInDoubt);
    if (sides.length === 0) return;
    const { given } = await ask();
    const unsure = sides.filter((side) => given(at[side], row.timestamp));
    if (unsure.length === 0) return;
    edit.unsure = unsure;
    edit.unshown =
      `an older version of dr has removed the plan's record of which elements it was made on. The base has given ${at[unsure[0]]} to another element since the plan was made: ${given(at[unsure[0]], row.timestamp)}. ` +
      `changeset_unstage the link by source and target, then ${edit.leaves ? "relationship_add it with its properties again" : "relationship_delete it again"}, on the element meant`;
  }

  private read(rows: Array<{ change: StagedChange; row: Row }>, baseRows: ReadonlyArray<Row>, fresh: number): void {
    // Said by any link, it is so for the element: another branch's plan may have staged one when its base had it.
    const added = new Set(rows.flatMap(({ change }) => ENDS.flatMap((side) => (linkEnds(change)[side]?.added ? [linkEnds(change)[side]!.id] : []))));
    const madeAt = new Map<string, { index: number; state: LinkState }>();
    const baseAt = new Map(baseRows.map((row) => [this.linkAt(row, this.before), stateOf(row)]));
    const links: Link[] = [];
    rows.forEach(({ change, row }, index) => {
      const link = { source: this.elementOf(change, "source", row, added), predicate: row.predicate, target: this.elementOf(change, "target", row, added) };
      // An older version lands a plan row by row: a removal it staged after an add at the same ids is of the link that made.
      // Where it has the properties of the base's link there instead, made since, both are of the element the base has there.
      const made = change.type === "relationship-delete" && isUnrecorded(change) ? madeAt.get(change.elementId) : undefined;
      const isTheBases = !!made && !sameLinkState(made.state, stateOf(row)) && sameLinkState(baseAt.get(this.linkAt(row, this.before)) ?? null, stateOf(row));
      if (made && isTheBases) links[made.index] = link;
      links.push(made && !isTheBases ? links[made.index] : link);
      if (change.type === "relationship-add") madeAt.set(change.elementId, { index, state: stateOf(row) });
    });
    for (const row of baseRows) {
      const link = { source: this.known(this.resolve(this.before.at(row.source), row.source)), predicate: row.predicate, target: this.known(this.resolve(this.before.at(row.target), row.target)) };
      this.inBase.set(keyOf(link), { link, row });
    }
    // Two elements with the same link swapped: an older version keeps no row of either, so a removal alone at one's id is of
    // the link of the one there now.
    const stagedAt = new Set(rows.map(({ row }) => this.linkAt(row, this.before)));
    rows.forEach(({ change, row }, index) => {
      if (change.type !== "relationship-delete" || !isUnrecorded(change) || rows.some((other) => other.change !== change && other.row.predicate === row.predicate && other.change.elementId === change.elementId)) return;
      const [source, target] = ENDS.map((side) => (row[side].includes(".") && !isOtherModels(row[side]) ? this.after.at(row[side])?.id : undefined) ?? links[index][side]);
      const moved = { source: this.known(source), predicate: row.predicate, target: this.known(target) };
      const there = this.inBase.get(keyOf(moved));
      if (!there || keyOf(moved) === keyOf(links[index]) || stagedAt.has(this.linkAt(there.row, this.before))) return;
      if (sameLinkState(stateOf(there.row), stateOf(this.inBase.get(keyOf(links[index]))?.row))) links[index] = moved;
    });
    const keys = links.map(keyOf);
    rows.forEach(({ change }, index) => this.rowsOf.set(keys[index], [...(this.rowsOf.get(keys[index]) ?? []), change]));
    const isAsked = (change: StagedChange) => isUnrecorded(change) || change.sequenceNumber >= fresh;
    for (const [key, staged] of this.rowsOf) {
      const link = this.linkOf(key);
      const takes = ENDS.flatMap((side) => [...this.taken].flatMap(([id, taken]) => (this.known(id) === link[side] ? taken : [])));
      if (takes.length > 0) for (const [row, taken] of cameWith(staged, takes, isAsked)) this.came.set(row, taken);
    }
    // An older version's delete leaves the add of a link the element had by then: it went with it, unless a rename staged it.
    // Where it gives the link other properties, so did the removal it makes one change with.
    rows.forEach(({ change, row }, index) => {
      if (change.type !== "relationship-add" || !isUnrecorded(change)) return;
      const removed = this.rowsOf.get(keys[index])!.filter((other) => other.type === "relationship-delete" && !this.came.has(other));
      if (removed.some((other) => this.linkAt(rowOf(other)!, this.before) !== this.linkAt(row, this.before))) return;
      const gone = ENDS.filter((side) => !this.after.at(row[side])).map((side) => this.after.pathOf(row[side]));
      const by = this.own.find((own) => own.type === "delete" && gone.includes(own.elementId) && own.sequenceNumber > change.sequenceNumber && !this.after.wherever(String(own.before?.id)));
      const before = removed.filter((other) => other.sequenceNumber < change.sequenceNumber);
      if (by) for (const gone of [...before, change]) this.came.set(gone, { change: by, times: new Map([[by.timestamp, by.sequenceNumber]]) });
    });
    const moved = new Set([...this.rowsOf.values()].flatMap(movedBeside));
    rows.forEach(({ change, row }, index) => {
      if (change.implied || moved.has(change) || this.came.has(change) || isCopy(change, this.rowsOf.get(keys[index])!)) return;
      const [link, key] = [links[index], keys[index]];
      const has = stateOf(this.inBase.get(key)?.row);
      const edit = this.edits.get(key);
      const leaves = change.type === "relationship-add" ? stateOf(row) : null;
      // Added and then removed, no row of an older version is left, unless the base had the link by then.
      const isThere = !!edit?.leaves && !leaves && isUnrecorded(change);
      let found = edit && !(isThere && !edit.found) ? edit.found : leaves ? null : stateOf(row);
      // Whoever stages it now has seen what the base has: a removal is of that, and where the base has come to what the
      // plan had, or has none any more, that is what is changed. But where the two disagree the plan's was shown.
      const isUnseen = !!edit && !!has && !!compareLink(edit, has).clash;
      if (change.sequenceNumber >= fresh && !isUnseen && (!leaves || !has || (edit && sameLinkState(edit.leaves, has)))) found = has;
      this.edits.set(key, { link, found, leaves, rows: [...(edit?.rows ?? []), change] });
    });
    this.checkGivenAfter(rows.map(({ change }) => change));
    for (const edit of this.edits.values()) {
      const side = ENDS.find((end) => this.either.has(edit.link[end]));
      if (!side) continue;
      const { name, shared } = this.either.get(edit.link[side])!;
      edit.unsure = [side];
      edit.unshown =
        `${shared!.join(" and ")} have had one stored id. Nothing shows which element "${name}" is now. ` +
        "changeset_unstage the link by source and target, and stage it again on the element meant";
    }
    for (const [key, edit] of this.edits) {
      const { isRemovedToo, isMadeTwice, leaves } = edit.rows.every(isUnrecorded) ? readRowByRow(edit.rows) : { isRemovedToo: false, isMadeTwice: false };
      if (isRemovedToo) edit.leaves = null;
      else if (leaves) edit.leaves ??= leaves;
      if (sameLinkState(edit.found, edit.leaves) && !isMadeTwice) {
        // As it was: nothing, or a link moved and moved back. Removed and made at the same ids, it is asked for anew
        // whatever the base does, unless that is the taking back of a removal.
        const [made, removed] = [edit.rows.at(-1)!, edit.rows.at(-2)];
        const isAnew = made.type === "relationship-add" && removed?.type === "relationship-delete" && removed.elementId === made.elementId;
        // Moved with an element the base has no more, and the plan makes there again: its link is made again too.
        const isAgain = edit.rows.every(isUnrecorded) && made.type === "relationship-add" && ENDS.some((side) => !this.base(edit.link[side]) && !!this.after.wherever(edit.link[side]));
        if (isAgain || (isAnew && removed.sequenceNumber >= fresh === made.sequenceNumber >= fresh)) edit.found = null;
        else this.edits.delete(key);
      }
      // Deleted, its id taken, and deleted there again: an older version's removal between the two can be the first one's.
      const isBetween = ({ change, times }: Taken) => edit.rows.some(({ sequenceNumber: at }) => at < change.sequenceNumber && [...times.values()].some((number) => number < at));
      const side = edit.leaves ? undefined : ENDS.find((end) => !edit.rows.some((row) => linkEnds(row)[end]) && this.taken.get(edit.link[end])?.some(isBetween));
      if (side) {
        edit.unsure = [side];
        edit.unexplained =
          "an older version of dr has removed the plan's record of whether it went with the element or was removed on purpose. " +
          "changeset_unstage the link by source and target first, then this, and relationship_delete the link again if it is to go";
      }
      const last = edit.rows.at(-1)!.sequenceNumber;
      if (isRemovedToo || (!edit.leaves && edit.rows.every(isUnrecorded) && this.rowsOf.get(key)!.some((row) => row.implied && row.type === "relationship-add"))) {
        edit.unsure = [...ENDS];
        edit.unshown =
          "an older version of dr has removed the plan's record of whether that was on purpose, and another branch of the plan still has the link. " +
          "changeset_unstage the link by source and target, then relationship_delete it again if it is to go";
      } else if (isMadeTwice) {
        edit.unsure = [...ENDS];
        edit.unshown =
          "another branch of the plan gives it other properties, and an older version of dr has removed the plan's record of which are meant. " +
          "changeset_unstage the link by source and target, then relationship_delete it and relationship_add it with its properties again";
      }
      if (edit.leaves && ENDS.some((side) => this.taken.get(edit.link[side])?.some(({ change }) => change.sequenceNumber > last))) edit.gone = true;
    }
  }

  /** Says of each link that {@link changedBeforeGiven} finds why it can't be landed. */
  private checkGivenAfter(rows: ReadonlyArray<StagedChange>): void {
    for (const { made, removed, by, sides } of changedBeforeGiven(rows, this.moves)) {
      const edit = [...this.edits.values()].find((one) => one.leaves && one.rows.at(-1) === made);
      if (!edit) continue;
      edit.unsure = sides;
      edit.apart = edit.rows.includes(removed) ? [] : [removed];
      edit.unshown =
        `an older version of dr has removed the plan's record of which elements it was made on. It was staged before the plan gave ${by.elementId} from "${by.before?.name}" to "${by.after?.name}". ` +
        "changeset_unstage the link by source and target, then relationship_delete it and relationship_add it with its properties again, on the element meant";
    }
  }

  /** A link by the dotted ids of its ends. */
  linkAt(row: Link, elements: ElementsById): string {
    return `${elements.pathOf(row.source)}::${row.predicate}::${elements.pathOf(row.target)}`;
  }

  private known(id: string): string {
    return this.aliases.get(id) ?? id;
  }

  private resolve(held: LinkEnd | undefined, end: string): string {
    if (held && !isOtherModels(end)) return held.id;
    // A stored id the base has no more can still be that of an element the plan makes again.
    if (!this.after.wherever(end)) this.unresolved.add(end);
    return end;
  }

  /**
   * The stored id of the element a staged link was made on at one end, as the base knows it. With no record of it, a
   * removal names what the base has at the id, and an add what the plan leaves there, or takes from there last: that is how
   * older versions land them.
   */
  private elementOf(change: Change, side: Side, row: Row, added: ReadonlySet<string>): string {
    const at = row[side];
    const made = this.madeOn(change, side, at);
    const isAdd = change.type === "relationship-add";
    const held = (isAdd ? this.after : this.before).at(at);
    if (!made) return this.known(this.resolve(isAdd ? (this.after.refusedAt.get(at) ?? this.after.lastAt(at)) : held, at));
    if (held && held.id !== made.id && !this.either.has(made.id) && !this.aliases.has(made.id) && !this.after.wherever(made.id) && !this.base(made.id)) {
      // Gone, it is the one made under its id and name instead, by the base since or by the plan. One the base had all
      // along took both from it, unless the base never had the link's own and nothing was done to the one there since it
      // was made: then another plan made it first.
      const again = held.record ? (added.has(made.id) && neverUpdated(held.record)) || madeAgain(change, { name: made.name }, held.record) : !held.path;
      if (sameEnd(made, held, at) || (again && nameFitsId(this.before.pathOf(at), made.name, held.name))) this.aliases.set(made.id, held.id);
    }
    return this.known(made.id);
  }

  /**
   * What a staged link's record says of an end, by what that element is known by now. Of elements that have had one stored
   * id, a refusal gives all but one the id that stands in for it at their place (`tellApart`), which they keep wherever they
   * go. So it is the one with that of its place, or, where each of the others has its own, the one that kept the stored id.
   * Anything else is nobody's guess: the link is refused ({@link either}).
   */
  private madeOn(change: Change, side: Side, at: string): LinkEnd | undefined {
    const made = linkEnds(change)[side];
    if (!made?.id) return undefined;
    const path = placeOf(made, this.base, at);
    const given = standInId(made.id, path);
    const now = this.base(given);
    const [sharing, holder] = [this.base.sharing(made.id), this.base(made.id)];
    if (sharing.includes(path)) return { ...made, id: path };
    if (!made.shared && sharing.length === 0) return { ...made, id: now?.name === made.name ? given : made.id };
    const without = made.shared?.filter((one) => !this.base(standInId(made.id, one))) ?? [];
    const isKnown = sharing.length === 0 && without.length === 1;
    // One copied later still, or moved while two had the id, can hold either id too: its place or its name says so.
    if (isKnown && now && (holder?.path === without[0] || now.name === made.name)) return { ...made, id: given };
    if (isKnown && !now && holder && (holder.path === path || holder.name === made.name)) return made;
    this.either.set(given, { ...made, shared: made.shared ?? sharing });
    return { ...made, id: given };
  }

  /** The link a key of `edits`, `rowsOf` or `inBase` names. */
  linkOf(key: string): Link {
    const [source, predicate, target] = key.split("\u0000");
    return { source, predicate, target };
  }

  /** Where other changes would leave the elements. */
  leftBy(changes: ReadonlyArray<Change>): ElementsById {
    return ElementsById.after(this.base, changes);
  }

  /** The ids that the plan's moves join with any of these. */
  private movedWith(ids: string[]): string[] {
    const moves = plannedMoves(this.moves);
    const own = new Set(this.own.map((change) => change.elementId));
    return [...new Set(ids.flatMap((id) => movedTogether(moves, id)))].filter((id) => own.has(id));
  }

  /** Whether the plan leaves another element at this id than it found, or had another there in between. */
  isHandedOn(id: string): boolean {
    const found = this.moves.filter((change) => change.elementId === id).flatMap((change) => [change.before, change.type === "delete" ? undefined : (takerOf(change) ?? change.madeOn ?? (change.type === "add" ? change.after : change.before))]);
    const had = found.map((record) => (record?.id ? this.base.idOf(record, id) : undefined));
    return new Set([this.before.at(id)?.id, this.after.at(id)?.id, ...had].flatMap((held) => (held ? [this.known(held)] : []))).size > 1;
  }

  /** What an element is known by here ({@link BaseLookup.idOf}). */
  idOf(element: { id?: unknown; path?: unknown }, at: string): string {
    return this.base.idOf(element, at);
  }

  /** Whether the base has the element with this stored id, wherever it is. */
  isInBase(id: string): boolean {
    return !!this.before.wherever(id);
  }

  /** Whether the base has an element at this id, or the plan changes one there. */
  isTouched(id: string): boolean {
    return !!this.base(id) || this.own.some((change) => change.elementId === id);
  }

  /** The number of the last delete at an id; -1 where there is none. */
  lastDeleteAt(id: string): number {
    return Math.max(-1, ...this.own.filter((change) => change.type === "delete" && change.elementId === id).map((change) => change.sequenceNumber));
  }

  /** The dotted id the plan leaves an element at; undefined where it is gone. */
  place(id: string, elements = this.after): string | undefined {
    return this.unresolved.has(id) ? id : elements.wherever(id)?.path;
  }

  isPlaced(link: Link, elements = this.after): boolean {
    return ENDS.every((side) => this.place(link[side], elements) !== undefined);
  }

  /** Whether a link's end names no element, of this model or another. */
  isMissing(id: string): boolean {
    return this.unresolved.has(id) && !isOtherModels(id);
  }

  /** Whether the base's row already names the ids the plan leaves the link's elements at. */
  staysPut(link: Link, row: Row): boolean {
    return ENDS.every((side) => this.before.pathOf(row[side]) === this.place(link[side]));
  }

  /** An edit's rows, each saying which elements it was made on, as far as that is known. */
  recorded(edit: Edit): StagedChange[] {
    const known = ENDS.filter((side) => !edit.unsure?.includes(side));
    if (known.length === 0) return edit.rows;
    return edit.rows.map((change) => {
      const ends = known.flatMap((side) => (this.unresolved.has(edit.link[side]) ? [] : [[side, linkEnds(change)[side] ?? this.endOf(change.type, edit.link[side])]]));
      return { ...change, madeOn: Object.fromEntries(ends) };
    });
  }

  private endOf(type: Change["type"], id: string): LinkEnd {
    const held = type === "relationship-add" ? (this.after.wherever(id) ?? this.before.wherever(id)) : (this.before.wherever(id) ?? this.after.wherever(id));
    return asEnd(held?.held) ?? { id, name: "" };
  }

  /** The elements at a link's ends, as a row of this type records them: no end nothing shows the element of. */
  endsOf(type: Change["type"], link: Link, edit?: Edit): LinkEnds | undefined {
    if (edit?.unsure?.length === ENDS.length) return undefined;
    return Object.fromEntries(
      ENDS.flatMap((side) => {
        if (this.unresolved.has(link[side]) || edit?.unsure?.includes(side)) return [];
        const now = this.endOf(type, link[side]);
        const was = edit?.rows.map((row) => linkEnds(row)[side]).find((end) => end?.id);
        return [[side, was ? { ...now, id: was.id, ...(now.name ? {} : { name: was.name }), ...(was.added ? { added: true } : {}), ...(was.shared ? { shared: was.shared } : {}) } : now]];
      })
    );
  }

  /** What the plan and the base make of each link either has, and where it is. */
  *links(): Generator<{ link: Link; edit?: Edit; row?: Row; placed: boolean; stays: boolean; clash: boolean; state: LinkState }> {
    for (const key of new Set([...this.inBase.keys(), ...this.edits.keys()])) {
      const [edit, there] = [this.edits.get(key), this.inBase.get(key)];
      const { link } = (edit ?? there)!;
      const has = stateOf(there?.row);
      const [placed, stays] = [this.isPlaced(link), !!there && this.staysPut(link, there.row)];
      // Both made it: where it stays put the base's stands, as for any link. Moved along, that would be a link nobody made.
      const bothMade = !!edit && !edit.found && !!edit.leaves && !!has && !stays && !sameLinkState(edit.leaves, has);
      const outcome = bothMade ? ({ clash: true } as const) : compareLink(edit, has);
      yield { link, edit, row: there?.row, placed, stays, clash: !!outcome.clash, state: outcome.clash ? edit!.leaves : outcome.state };
    }
  }

  /** The staged rows of the link that the plan leaves at these ids. */
  rowsAt({ source, predicate, target }: Link): StagedChange[] {
    const [from, to] = [source, target].map((id) => this.known(this.after.at(id)?.id ?? id));
    return this.rowsOf.get(keyOf({ source: from, predicate, target: to })) ?? [];
  }

  /** The ids that the plan leaves the links read from any of these rows at. */
  endsUpAt(rows: ReadonlySet<Change>): string[] {
    const placed = [...this.edits.values()].filter((edit) => this.isPlaced(edit.link) && edit.rows.some((row) => rows.has(row)));
    return placed.map(({ link }) => `${this.place(link.source)}::${link.predicate}::${this.place(link.target)}`);
  }

  /** The refusals of the links whose rows can be read two ways ({@link readTwoWays}), each with a way out of them all. */
  refusalsOf(links: ReadonlyArray<TwoWays>): LandingMerge[] {
    const ids = this.movedWith(links.filter(({ rows }) => rows.length === 0).flatMap(({ link }) => [link.source, link.target]));
    const at = (edit: Edit, side: Side) => (this.isPlaced(edit.link) ? this.place(edit.link[side])! : this.before.pathOf(rowOf(edit.rows.at(-1)!)![side]));
    const unsure = [...this.edits.values()].filter((edit) => edit.unsure).map((edit) => ({ source: at(edit, "source"), predicate: edit.link.predicate, target: at(edit, "target") }));
    const staged = [...links.filter(({ rows }) => rows.length > 0).map(({ link }) => link), ...unsure.filter((link) => ENDS.some((side) => ids.includes(link[side])))];
    const named = new Map(staged.map(({ source, predicate, target }) => [keyOf({ source, predicate, target }), { source, predicate, target }]));
    // An element can't be unstaged while a link of it is in doubt, nor the link before the element: one call takes both.
    const changes = [...ids.map((elementId) => ({ elementId })), ...named.values()];
    const together = ids.length > 0 && named.size > 0 ? `changeset_unstage ${JSON.stringify({ changes })}, then stage again what is still to do` : undefined;
    return links.map((link) => this.refusalOf(link, together));
  }

  private refusalOf({ link: { source, predicate, target }, rows, byRow, byElement }: TwoWays, together?: string): LandingMerge {
    const alone = rows.length > 0
      ? "changeset_unstage the link by source and target, then relationship_add or relationship_delete it as it is meant"
      : `changeset_unstage the changes of ${this.movedWith([source, target]).join(", ")} in one call, then stage them again`;
    const called = (id: string) => `"${this.after.at(id)?.name ?? id}" (${id})`;
    const shown = (state: LinkState) => (state ? `a link${state.properties ? ` with ${JSON.stringify(state.properties)}` : ""}` : "no link");
    return {
      elementId: source,
      layer: source.split(".")[0],
      plan: [],
      base: [],
      conflicts: ["link"],
      conflicting: [{ field: "link", base: shown(byRow), plan: shown(byElement) }],
      unclear:
        `an older version of dr has removed the plan's record of which elements its links were made on. From ${called(source)} ${predicate} to ${called(target)}, its rows leave ${shown(byRow)} landed one by one, and ${shown(byElement)} by the elements that had these ids. ` +
        (together ?? alone),
    };
  }

  /** An element by its name and the id to unstage its link by, for a refusal: where the plan leaves both ends, else where the link was staged. */
  private called(id: string, side: Side, edit: Edit): string {
    const name = this.base(id)?.name ?? this.after.wherever(id)?.held.name ?? edit.rows.map((row) => linkEnds(row)[side]?.name).find(Boolean) ?? id;
    return `"${name}" (${this.isPlaced(edit.link) ? this.place(id) : this.before.pathOf(rowOf(edit.rows.at(-1)!)![side])})`;
  }

  /** The refusal of a link, named by an end the plan or the base moved, else its source. */
  refusal(edit: Edit, row: Row | undefined, why: string): LandingMerge {
    const at = (side: Side) => this.before.pathOf(rowOf(edit.rows.at(-1)!)![side]);
    const side = ENDS.find((end) => this.place(edit.link[end]) !== (row ? this.before.pathOf(row[end]) : at(end))) ?? "source";
    const elementId = this.place(edit.link[side]) ?? at(side);
    const does = !edit.leaves ? "removes" : edit.found ? "changes" : "makes";
    const name = `${this.place(edit.link.source) ?? at("source")} ${edit.link.predicate} ${this.place(edit.link.target) ?? at("target")}`;
    const shown = (state: LinkState) => state && (state.properties ? JSON.stringify(state.properties) : row ? "no properties" : name);
    return {
      elementId,
      layer: elementId.split(".")[0],
      plan: [],
      base: [],
      conflicts: ["link"],
      conflicting: [{ field: "link", base: shown(stateOf(row)), plan: shown(edit.leaves) }],
      unclear: `the plan ${does} the link ${edit.link.predicate} from ${this.called(edit.link.source, "source", edit)} to ${this.called(edit.link.target, "target", edit)}, and ${why}`,
    };
  }
}

/** A row that removes or adds a link at these dotted ids. */
function rowFor(type: "relationship-add" | "relationship-delete", link: Link, at: { source: string; target: string }, like: Row, state: LinkState, madeOn: LinkEnds | undefined): NewChange {
  const row = {
    source: at.source,
    target: at.target,
    predicate: link.predicate,
    layer: like.layer,
    ...(like.targetLayer ? { targetLayer: like.targetLayer } : {}),
    ...(state?.properties ? { properties: state.properties } : {}),
  };
  return {
    type,
    elementId: `${at.source}::${link.predicate}::${at.target}`,
    layerName: like.layer ?? at.source.split(".")[0],
    ...(type === "relationship-add" ? { after: { ...row, category: "structural" } } : { before: row }),
    ...(madeOn ? { madeOn: { ...madeOn } } : {}),
  };
}

/**
 * The rows an older version left out of a plan, as the removal and the add they were. Giving an element's id to another, it
 * removes the links of the one that was there and adds the other's at the same ids, and where the two are the same it keeps
 * neither. Read by its rows alone, the link would go with the element replaced, and the other would lose its own.
 */
async function leftOut(model: LinkedModel, { changes, index }: StagedPlan): Promise<StagedChange[]> {
  const sorted = inOrder(changes);
  const own = sorted.filter((change) => !isLinkChange(change));
  if (!own.some((change) => change.type === "update" && !change.madeOn)) return [];
  const rows = sorted.filter((change) => isLinkChange(change) && rowOf(change));
  const recorded = new Set(own.filter((change) => change.type === "update" && change.madeOn).map((change) => change.elementId));
  const lookup = await lookupFor(model, rows.map((change) => rowOf(change)!), own);
  const named = movesNamed(own).filter((change) => !isMovedAlready(change, lookup(change.elementId)));
  const given = new Map(named.filter((change) => change.type === "update" && takerOf(change) && !recorded.has(change.elementId)).map((change) => [change.elementId, change]));
  if (given.size === 0) return [];
  const there = model.getBaseRelationships?.() ?? [];
  const elements = new ElementsById(await lookupFor(model, [...rows.map((change) => rowOf(change)!), ...there], own));
  const at = (row: Link) => `${elements.pathOf(row.source)}::${row.predicate}::${elements.pathOf(row.target)}`;
  const inBase = new Map(there.map((row) => [at(row), row]));
  const staged = new Map(rows.map((change) => [at(rowOf(change)!), change]));
  const met = (await index?.())?.relationships;
  /** Where the plan puts an element it moves. */
  const placeOf = (id: unknown) => named.find((change) => movedFrom(change)?.id === id)?.elementId;
  /** Where the link that the plan leaves at these ids is, before its elements take them. */
  const ownKey = (key: string) => key.split("::").map((id) => (given.has(id) ? String(takerOf(given.get(id)!)!.path) : id)).join("::");
  const kept = [...new Set([...(met ?? []), ...inBase.keys()])].flatMap((key) => {
    const [source, predicate, target] = key.split("::") as [string, string, string];
    const by = given.get(source) ?? given.get(target);
    // A removal there that follows from an earlier delete says nothing of the other's.
    const own = staged.get(key);
    const isImplied = !!own?.implied && own.type === "relationship-delete";
    if (!by || (own && !isImplied)) return [];
    // The other's own link moves along with it, unless a row says it is removed: that one shows it. Where the base has none
    // of it, the plan made one: nothing else leaves the link the base had here without a row. One the base has made since is
    // none the plan met.
    const from = ownKey(key);
    const removed = staged.get(from);
    // At an id that another has taken too, the removal is of the link of that one, if no row says otherwise.
    const isOthers = ownKey(from) !== from && inBase.has(ownKey(from)) && !staged.has(ownKey(from));
    const isRemoved = removed?.type === "relationship-delete" && isUnrecorded(removed) && !isOthers;
    const isMade = !isRemoved && !isImplied && !inBase.has(from) && (met ? met.includes(key) : !lookup(String(takerOf(by)!.id)));
    const row = isRemoved ? rowOf(removed) : isMade ? inBase.get(key) : undefined;
    return row ? [{ link: { source, predicate, target }, by, row }] : [];
  });
  const last = sorted.at(-1)!.sequenceNumber;
  return kept.flatMap(({ link, by, row }, count) => {
    const part = (count + 1) / (kept.length + 1);
    const rowOfType = (type: "relationship-delete" | "relationship-add", sequenceNumber: number) => ({ ...rowFor(type, link, link, row, stateOf(row), undefined), timestamp: by.timestamp, sequenceNumber }) as StagedChange;
    return [...(placeOf(by.before?.id) ? [] : [rowOfType("relationship-delete", by.sequenceNumber - part)]), rowOfType("relationship-add", last + part)];
  });
}

/** A plan as it is staged, with the rows an older version left out of it. */
async function readStaged(model: LinkedModel, staged: StagedPlan): Promise<{ plan: Reading; isStaged: (row: StagedChange) => boolean }> {
  const restored = new Set(await leftOut(model, staged));
  return { plan: await Reading.of(model, { ...staged, changes: [...staged.changes, ...restored] }), isStaged: (row) => !restored.has(row) };
}

/**
 * Whether an older version staged every link row of a plan and every move, over a base that still is as it was then: no id the plan names has
 * changed hands, and the base has made no link at one. Its rows then say all there is to say, one by one. Not so where one
 * removes a link that isn't there, or adds one that is or to no element: that is two branches of the plan, merged.
 */
async function isAsOlder(model: LinkedModel, { changes, index }: StagedPlan): Promise<boolean> {
  const links = changes.filter(isLinkChange);
  if (links.length === 0 || !index || !links.every(isUnrecorded) || changes.some((change) => movedFrom(change))) return false;
  if (changedBeforeGiven(inOrder(links), movesNamed(inOrder(changes))).length > 0) return false;
  const met = await index();
  if (!met) return false;
  const lookup = await lookupFor(model, links.flatMap((change) => rowOf(change) ?? []), changes.filter((change) => !isLinkChange(change)));
  const pathOf = (id: string) => (lookup(id)?.path as string | undefined) ?? id;
  const ids = new Set(changes.flatMap((change) => (isLinkChange(change) ? ENDS.map((side) => rowOf(change)?.[side] ?? "") : [change.elementId])).filter((id) => id && !isOtherModels(id)).map(pathOf));
  const named = [...ids].filter((id) => met.elements[id] || lookup(id));
  const { since } = await sinceMade(model, met, named);
  if (named.some((id) => since(id))) return false;
  const known = new Set(met.relationships);
  const there = new Map<string, LinkState>();
  const at = ({ source, predicate, target }: Link) => `${pathOf(source)}::${predicate}::${pathOf(target)}`;
  for (const row of model.getBaseRelationships?.() ?? []) {
    if (!known.has(at(row)) && (ids.has(pathOf(row.source)) || ids.has(pathOf(row.target)))) return false;
    there.set(at(row), stateOf(row));
  }
  const isWhole = inOrder(links).every((change) => {
    const [row, isAdd] = [rowOf(change), change.type === "relationship-add"];
    if (!row || there.has(at(row)) === isAdd || (!isAdd && !sameLinkState(there.get(at(row))!, stateOf(row)))) return false;
    return isAdd ? !!there.set(at(row), stateOf(row)) : there.delete(at(row));
  });
  const after = ElementsById.after(lookup, changes);
  return isWhole && links.every((change) => change.type === "relationship-delete" || !there.has(at(rowOf(change)!)) || ENDS.every((side) => isOtherModels(rowOf(change)![side]) || !!after.at(rowOf(change)![side])));
}

/** What a plan does to links over `model`, the base as its landing will meet it. */
export async function planLinks(model: LinkedModel, staged: StagedPlan): Promise<PlannedLinks> {
  if (await isAsOlder(model, staged)) return { effective: inOrder(staged.changes), clashes: [] };
  const { plan } = await readStaged(model, staged);
  const planned = asLanded(plan);
  if (planned.clashes.length > 0) return planned;
  return { ...planned, clashes: plan.refusalsOf(readTwoWays(model, plan, staged.changes, planned)) };
}

/** The links, by the dotted ids they end up at, once these changes are landed one by one, as versions before 0.26.0 land them. */
function landOneByOne(model: LinkedModel, plan: Reading, changes: ReadonlyArray<StagedChange>): Map<string, LinkState> {
  const links = new Map((model.getBaseRelationships?.() ?? []).map((row) => [plan.linkAt(row, plan.before), stateOf(row)]));
  const isAt = (key: string, id: string) => key.startsWith(`${id}::`) || key.endsWith(`::${id}`);
  for (const change of changes) {
    const row = isLinkChange(change) ? rowOf(change) : undefined;
    const key = row && plan.linkAt(row, plan.before);
    if (change.type === "delete") for (const other of links.keys()) isAt(other, change.elementId) && links.delete(other);
    else if (key && change.type === "relationship-delete") links.delete(key);
    else if (key && !links.has(key)) links.set(key, stateOf(row));
  }
  return links;
}

/** A link that a plan an older version wrote to leaves one way by its rows one by one, and another way by what they say of its elements. */
interface TwoWays {
  /** By the dotted ids it ends up at. */
  link: Link;
  /** The staged rows it is read from: none where the older version cancelled a removal with an add of the same link. */
  rows: StagedChange[];
  byRow: LinkState;
  byElement: LinkState;
}

/**
 * **The one rule for rows with no record**: where an id of the link has had two elements, and landing them one by one, as the version that wrote them does, and
 * reading them by their elements (`planned`) leave different links, nothing says which was meant: the plan is refused.
 * Of a plan this version has written to since, only the links that still have such rows are in question.
 */
function readTwoWays(model: LinkedModel, plan: Reading, changes: ReadonlyArray<Change>, planned?: PlannedLinks): TwoWays[] {
  const rows = changes.filter((change) => isLinkChange(change) && rowOf(change));
  const unrecorded = rows.filter(isUnrecorded);
  if (unrecorded.length === 0) return [];
  const asked = unrecorded.length < rows.length ? new Set([...unrecorded.map((change) => plan.linkAt(rowOf(change)!, plan.before)), ...plan.endsUpAt(new Set(unrecorded))]) : undefined;
  const [byRow, byElement] = [landOneByOne(model, plan, inOrder(changes)), landOneByOne(model, plan, (planned ?? asLanded(plan)).effective)];
  const partsOf = (key: string) => key.split("::") as [string, string, string];
  const isLoose = (key: string) => [partsOf(key)[0], partsOf(key)[2]].some((id) => !isOtherModels(id) && plan.isTouched(id) && !plan.after.at(id));
  const madeAt = new Set(unrecorded.filter((change) => change.type === "relationship-add").map((change) => plan.linkAt(rowOf(change)!, plan.before)));
  const loose = [...byRow.keys()].filter((key) => isLoose(key) && !madeAt.has(key)).map(partsOf);
  // An older version leaves a link the base has made since at the id its element was moved from: here it follows.
  const follows = (key: string) => {
    const [source, predicate, target] = partsOf(key);
    return byElement.has(key) && !byRow.has(key) && loose.some((other) => other[1] === predicate && (other[0] === source || other[2] === target));
  };
  return [...new Set([...byRow.keys(), ...byElement.keys()])].flatMap((key) => {
    const [one, other] = [byRow.get(key) ?? null, byElement.get(key) ?? null];
    const [source, predicate, target] = partsOf(key);
    if (sameLinkState(one, other) || isLoose(key) || follows(key) || (asked && !asked.has(key)) || !(plan.isHandedOn(source) || plan.isHandedOn(target))) return [];
    const its = new Set(plan.rowsAt({ source, predicate, target }));
    const staged = inOrder(changes).filter((change) => isLinkChange(change) && (its.has(change) || (!!rowOf(change) && plan.linkAt(rowOf(change)!, plan.before) === key)));
    return [{ link: { source, predicate, target }, rows: staged, byRow: one, byElement: other }];
  });
}

/** The plan's changes as they take effect by the elements they are on, and what of them this base can't take. */
function asLanded(plan: Reading): PlannedLinks {
  const [removals, adds]: [NewChange[], NewChange[]] = [[], []];
  const clashes: LandingMerge[] = [];
  for (const { link, edit, row, placed, stays, clash, state } of plan.links()) {
    const has = stateOf(row);
    if (edit?.gone) {
      if (row) removals.push(rowFor("relationship-delete", link, row, row, has, plan.endsOf("relationship-delete", link, edit)));
      continue;
    }
    const missing = !row && placed && edit?.leaves ? ENDS.map((end) => link[end]).find((id) => plan.isMissing(id)) : undefined;
    if (edit?.unshown) clashes.push(plan.refusal(edit, row, edit.unshown));
    else if (missing) clashes.push(plan.refusal(edit!, row, `nothing has the id ${missing} any more. changeset_unstage the link by source and target, and stage it again on the element meant, if it is elsewhere now`));
    else if (clash && placed) {
      const since = !row ? "the base has removed it since" : edit!.found ? "the base has given it other properties since" : "the base has made it with other properties";
      clashes.push(plan.refusal(edit!, row, since));
    }
    const isAsItWas = stays && sameLinkState(state, has);
    const origin = edit?.rows.at(-1)?.origin;
    if (row && !isAsItWas) removals.push({ ...rowFor("relationship-delete", link, row, row, has, plan.endsOf("relationship-delete", link, edit)), ...(origin && !state ? { origin } : {}) });
    if (!edit?.leaves && !state) continue;
    const like = row ?? rowOf(edit!.rows.at(-1)!)!;
    if (placed) {
      // One the base has made as well is still the plan's to show: a landing skips it, as it does an element's.
      if (isAsItWas && !(edit?.leaves && !edit.found)) continue;
      const at = isAsItWas ? row! : { source: plan.place(link.source)!, target: plan.place(link.target)! };
      adds.push({ ...rowFor("relationship-add", link, at, like, isAsItWas ? edit!.leaves : state, plan.endsOf("relationship-add", link, edit)), ...(origin ? { origin } : {}) });
    } else if (edit?.leaves) {
      // An end is gone: the link would be that of the element there now, or of one the plan deletes there, or of none.
      const side = ENDS.find((end) => !plan.place(link[end]) && (plan.after.at(like[end]) || plan.before.at(like[end])));
      const isMoved = ENDS.some((end) => plan.place(link[end]) && plan.place(link[end]) !== like[end]);
      const now = side && plan.after.at(like[side]);
      if (side) clashes.push(plan.refusal(edit, row, now ? `it would be that of another element: "${now.name}" has that id now` : `nothing is left at ${plan.before.pathOf(like[side])}`));
      else if (isMoved) clashes.push(plan.refusal(edit, row, `nothing has the id ${like[ENDS.find((end) => !plan.place(link[end]))!]} any more. changeset_unstage the link by source and target, and stage it again on the element meant, if it is elsewhere now`));
      else adds.push(edit.rows.at(-1)!);
    }
  }
  const last = plan.own.at(-1)?.sequenceNumber ?? -1;
  return { effective: [...plan.own, ...[...removals, ...adds].map((change, at) => ({ ...change, sequenceNumber: last + 1 + at }))], clashes };
}

/** A link of the base that goes with an element the plan takes away: its ids there, and what takes each end that goes. */
export interface UnseenLink extends Link {
  taken: Array<{ side: Side; change: StagedChange }>;
}

/** The links that a delete, or an id given to another element, takes from the base with no change of them staged: nobody who staged it saw them. */
export async function unseenLinks(model: LinkedModel, staged: StagedPlan): Promise<UnseenLink[]> {
  const { plan } = await readStaged(model, staged);
  return [...plan.links()].flatMap(({ link, row, placed }) => {
    if (!row || placed || plan.rowsOf.has(keyOf(link))) return [];
    const taken = ENDS.flatMap((side) => (plan.taken.get(link[side]) ?? []).slice(-1).map(({ change }) => ({ side, change })));
    return [{ source: plan.before.pathOf(row.source), predicate: row.predicate, target: plan.before.pathOf(row.target), taken }];
  });
}

/** A link the plan itself makes, removes or changes: the staged rows, and where the plan leaves its elements. */
export interface LinkEdit {
  rows: StagedChange[];
  /** Undefined where an element is gone and its id is another's now: only `rows` name it. */
  at?: { source: string; predicate: string; target: string };
  /** Set where nothing shows which elements it is on: an older version staged it, or wrote to the plan since. */
  unsure?: true;
}

export async function linkEdits(model: LinkedModel, staged: StagedPlan): Promise<LinkEdit[]> {
  const { plan, isStaged } = await readStaged(model, staged);
  const twoWays = readTwoWays(model, plan, staged.changes).flatMap(({ link, rows }): LinkEdit[] => (rows.length > 0 ? [{ rows, at: link, unsure: true }] : []));
  // One whose removal and add are read apart is taken back whole: a removal left alone would land.
  const halves = new Set([...plan.edits.values()].flatMap(({ apart }) => apart ?? []));
  const isRead = ({ rows }: { rows: StagedChange[] }) => twoWays.some((one) => one.rows.includes(rows[0]));
  const known = [...plan.edits.values()].filter((edit) => edit.rows.every(isStaged) && !halves.has(edit.rows[0]) && !isRead(edit)).map(({ link, rows, apart, unsure }) => {
    const [source, target] = ENDS.map((side) => {
      const stagedAt = rowOf(rows.at(-1)!)![side];
      return plan.place(link[side]) ?? (plan.after.at(stagedAt) ? undefined : stagedAt);
    });
    return { rows: [...(apart ?? []), ...rows], ...(source && target ? { at: { source, predicate: link.predicate, target } } : {}), ...(unsure ? { unsure: true as const } : {}) };
  });
  return [...known, ...twoWays];
}

/**
 * What a part of the plan can't take apart. `together`: the staged rows that land together or not at all, of each link the
 * plan moves along with an element, at its old ids and its new ones, and of each it gives other properties, removed and
 * made again. `came`: the rows that remove a link along with one of its elements, each with the change that takes that
 * away. `index` as in {@link StagedPlan}.
 */
export async function linksInParts(model: LinkedModel, staged: StagedPlan): Promise<{ together: StagedChange[][]; came: Map<StagedChange, StagedChange> }> {
  const { plan: { rowsOf, edits, came }, isStaged } = await readStaged(model, staged);
  const together = [
    ...[...rowsOf].filter(([key, rows]) => (edits.get(key)?.found && edits.get(key)?.leaves) || rows.some((row) => row.elementId !== rows[0].elementId)).map(([, rows]) => rows),
    ...[...edits.values()].flatMap(({ rows, apart }) => (apart ? [[...apart, ...rows]] : [])),
  ];
  return { together: together.map((rows) => rows.filter(isStaged)), came: new Map([...came].filter(([row]) => isStaged(row)).map(([row, { change }]) => [row, change])) };
}

/**
 * The write that stages `changes` in a plan that is `staged`, of whose changes `left` stay: the link rows to
 * take out, and the changes with the link rows to put in. The plan's edits are read before the write, and the rows of
 * the links it does something to follow from them after it: a rename or a delete taken back leaves nothing behind.
 *
 * The rows of every other link stay as they are, though the base has changed the link since. No version needs them
 * fresher: this one doesn't read them, and an older one has always landed them as the delete or the rename staged them.
 * Written anew by any write, they would differ between two branches of the plan for no change to it.
 *
 * An edit that leaves a link goes with an element this write takes out of the plan; a removal made on purpose stays. One
 * the plan had moved goes by unstaging the move's add, as half of the move would: `deleted` tells the two apart. So
 * does every edit of an element that is gone for another reason: the base has deleted it, or half of a rename was unstaged.
 * It is that element's, whatever is at its id now, and only an unstage that names the link takes it back.
 */
export async function settleLinks(
  model: LinkedModel,
  { changes: staged, unstaged, index }: Omit<StagedPlan, "changes"> & { changes: ReadonlyArray<StagedChange> },
  left: ReadonlyArray<StagedChange>,
  changes: ReadonlyArray<NewChange>,
  deleted: ReadonlyArray<string> = []
): Promise<{ changes: NewChange[]; rewrites: StagedRewrite[]; removals: StagedChange[] }> {
  const planned = staged;
  const [kept, restored] = [left.filter(isLinkChange), await leftOut(model, { changes: staged, index })];
  if (restored.length > 0) {
    const given = new Set(left.filter((change) => change.type === "update").map((change) => change.elementId));
    [staged, left] = [[...staged, ...restored], [...left, ...restored.filter((row) => row.elementId.split("::").some((end) => given.has(end)))]];
  }
  const was = await Reading.of(model, { changes: staged, unstaged, index });
  const stays = new Set(left.map((change) => change.sequenceNumber));
  // What this write leaves can't say any more that a link was read two ways: it is settled first, or by this write.
  const isTaken = (row: StagedChange) => !stays.has(row.sequenceNumber);
  const twoWays = readTwoWays(model, was, planned).filter(({ link, rows }) => !rows.some(isTaken) && !staged.some((change) => isTaken(change) && [link.source, link.target].includes(change.elementId)));
  if (twoWays.length > 0) throw new CLIError(`Nothing was staged: ${was.refusalsOf(twoWays).map(({ unclear }) => unclear).join(". And ")}`, ErrorCategory.USER);
  const next = Math.max(-1, ...staged.map((change) => change.sequenceNumber)) + 1;
  const after = was.leftBy([...left, ...changes]);
  const taken = new Set([...deleted, ...changes.flatMap((change) => (change.type === "delete" || takerOf(change) ? [was.idOf(change.before ?? {}, change.elementId)] : []))]);
  const goes = ({ link }: Edit) => ENDS.some((side) => was.place(link[side]) && !was.place(link[side], after) && (taken.has(link[side]) || !was.isInBase(link[side])));
  const edits = [...was.edits.values()].filter((edit) => !(edit.leaves && goes(edit)));
  const numbers = (edit?: Edit) => edit?.rows.map((row) => row.sequenceNumber).join();
  const unclear = (edit: Edit) => new CLIError(`Nothing was staged: ${was.refusal(edit, undefined, (edit.unshown ?? edit.unexplained)!).unclear}`, ErrorCategory.USER);
  // Moved, the element at the id would take along a link that may be another's, and no row could say so any more. Back
  // again, it would lack one that may have gone with it.
  const unsure = edits.find(({ link, rows, unsure }) => rows.every((row) => stays.has(row.sequenceNumber)) && unsure?.some((side) => was.place(link[side]) !== was.place(link[side], after)));
  if (unsure) throw unclear(unsure);
  const rows = edits.flatMap((edit) => was.recorded(edit)).filter((row) => stays.has(row.sequenceNumber));
  const own = left.filter((change) => !isLinkChange(change));
  const plan = await Reading.of(model, { changes: [...own, ...rows, ...changes.map((change, at) => ({ ...change, sequenceNumber: next + at }))], unstaged, index }, next);
  // With the removal it changes gone, or read as another edit's, an add at an id that changed hands would be a link of its own.
  for (const edit of edits) {
    if (!edit.apart || !edit.rows.every((row) => stays.has(row.sequenceNumber))) continue;
    const [removed, still] = [was, plan].map((reading) => [...reading.edits.values()].find(({ rows }) => rows.some((row) => row.sequenceNumber === edit.apart![0].sequenceNumber)));
    if (numbers(removed) !== numbers(still) || ENDS.some((side) => was.place(removed!.link[side]) !== plan.place(removed!.link[side]))) throw unclear(edit);
  }
  /** The rows of the links this write does nothing to, if they have any, those of an older version with the record they lack. */
  const untouched = new Map<string, Kept[]>();
  const recorded = ({ sequenceNumber: _, ...row }: StagedChange, link: Link, taken?: Taken): NewChange =>
    isUnrecorded(row) ? { ...row, madeOn: { ...was.endsOf(row.type, link) }, implied: true, ...(taken ? { timestamp: taken.change.timestamp } : {}) } : row;
  for (const key of new Set([...was.rowsOf.keys(), ...plan.inBase.keys()])) {
    const [link, staged, edit] = [was.linkOf(key), was.rowsOf.get(key) ?? [], was.edits.get(key)];
    // One in doubt at both ends stays in doubt, with every row that shows it, until its own link is unstaged.
    const isInDoubt = edit?.unsure?.length === ENDS.length;
    const isEdited = numbers(edit) !== numbers(plan.edits.get(key)) || (!isInDoubt && edit?.rows.some(isUnrecorded));
    const isMoved = ENDS.some((side) => was.place(link[side]) !== plan.place(link[side]));
    const isLeftOver = staged.some((row) => row.type === "relationship-add" && was.came.has(row));
    const isDeletedAfter = staged.some((row) => changes.some((change) => change.type === "delete" && change.elementId === was.came.get(row)?.change.elementId));
    if (isEdited || isMoved || isLeftOver || isDeletedAfter || !staged.every((row) => stays.has(row.sequenceNumber) && stays.has(was.came.get(row)?.change.sequenceNumber ?? row.sequenceNumber))) continue;
    untouched.set(key, staged.map((row) => ({ row: isInDoubt && edit!.rows.includes(row) ? row : recorded(row, link, was.came.get(row)), from: row.sequenceNumber })));
  }
  const wanted = rowsToKeep(plan, untouched);

  const content = (change: NewChange) => JSON.stringify([change.type, change.elementId, change.before ?? null, change.after ?? null, change.madeOn ?? null, change.origin ?? null, change.implied ?? null]);
  const isSame = (staged: StagedChange, row: NewChange) => content(staged) === content(row) && (!row.timestamp || row.timestamp === staged.timestamp);
  const links = new Map(kept.map((change) => [change.sequenceNumber, change]));
  // A row that follows from a rename is the staged one at its ids, though an older version's has no record of its elements:
  // written in its place, it is the same on every branch.
  const edited = new Set(wanted.map(({ from }) => from));
  const byRow = new Map([...links.values()].filter((change) => !edited.has(change.sequenceNumber)).flatMap((change) => [[`${change.type} ${change.elementId}`, change] as const, [content(change), change] as const]));
  const [put, rewrites]: [NewChange[], StagedRewrite[]] = [[], []];
  /** Where each link removed is, by the ids it is removed at. */
  const removedAt = new Map<string, number>();
  const puts = new Set(changes.filter((change) => change.type === "add").map((change) => change.elementId));
  for (const { row, from, after = -1 } of wanted) {
    // What was staged keeps its place: the order says what was meant (`cameWith`). But a removal stays after the delete it
    // comes with, and an add after its elements' adds and the removal at its ids: an older version lands them one by one.
    const was = from === undefined ? (byRow.get(content(row)) ?? byRow.get(`${row.type} ${row.elementId}`)) : links.get(from);
    const stays = was && links.has(was.sequenceNumber) && was.sequenceNumber > after && (row.type === "relationship-delete" || (was.sequenceNumber > (removedAt.get(row.elementId) ?? -1) && !row.elementId.split("::").some((end) => puts.has(end))));
    if (row.type === "relationship-delete") removedAt.set(row.elementId, Math.max(removedAt.get(row.elementId) ?? -1, stays ? was.sequenceNumber : Infinity));
    if (!stays) {
      put.push(row);
      continue;
    }
    links.delete(was.sequenceNumber);
    if (!isSame(was, row)) rewrites.push({ elementId: was, change: { ...row, timestamp: row.timestamp ?? was.timestamp } });
  }
  return { changes: [...changes.filter((change) => !isLinkChange(change)), ...put], rewrites, removals: [...links.values()] };
}

/**
 * The rows of a plan (`left`) that an older version left without the element they were made on, and that a write would have
 * read otherwise, each with that element: only a change the write takes out, or the content it rewrites (a new name), still
 * shows it, or one it adds seems to. Where nothing shows it before the write either, the row is left as it is.
 */
export function withMovesRecorded(staged: ReadonlyArray<StagedChange>, left: ReadonlyArray<StagedChange>, changes: ReadonlyArray<NewChange>): StagedRewrite[] {
  const unnamed = left.filter((change) => !isLinkChange(change) && change.type !== "delete" && !change.madeOn);
  if (unnamed.length === 0) return [];
  /** The element each change is of, by the id it is staged at: null where that is unclear, and none where it is the one at its id. */
  const madeOn = (some: ReadonlyArray<Change>) => {
    const own = inOrder(some).filter((change) => !isLinkChange(change));
    return new Map<string, Record<string, unknown> | null | undefined>([...movesNamed(own).map((change) => [change.elementId, movedFrom(change)] as const), ...unclearMoves(own).map(({ change }) => [change.elementId, null] as const)]);
  };
  const next = Math.max(-1, ...staged.map((change) => change.sequenceNumber)) + 1;
  const [was, is] = [madeOn(staged), madeOn([...left, ...changes.map((change, at) => ({ ...change, sequenceNumber: next + at }))])];
  return unnamed.flatMap((change) => {
    const [before, now] = [was.get(change.elementId), is.get(change.elementId)];
    if (before === null || (before ? now?.id === before.id : now === undefined || change.type !== "update" || !change.before?.id)) return [];
    return [{ elementId: change, change: { ...change, madeOn: before ?? { id: change.before!.id } } }];
  });
}

/** A link row to have staged, and the number of the staged one it comes from. */
interface Kept {
  row: NewChange;
  from?: number;
  /** The number of the last delete at its element's id: versions before 0.26.0 read a removal numbered ahead of that as made on purpose. */
  after?: number;
}

/**
 * The link rows that say a plan's edits, and what its deletes and renames do, for a version that lands them one by one.
 * Those of the links that are `untouched` are as given.
 */
function rowsToKeep(plan: Reading, untouched: ReadonlyMap<string, Kept[]>): Kept[] {
  const kept = [...untouched.values()].flat();
  const [removals, adds]: [Kept[], Kept[]] = [kept.filter(({ row }) => row.type === "relationship-delete"), kept.filter(({ row }) => row.type === "relationship-add")];
  for (const { link, edit, row, placed, stays } of plan.links()) {
    if (untouched.has(keyOf(link))) continue;
    const at = { source: plan.place(link.source)!, target: plan.place(link.target)! };
    const removed = edit?.rows.filter((change) => change.type === "relationship-delete").at(-1);
    const made = edit?.rows.filter((change) => change.type === "relationship-add").at(-1);
    const removal = (state: LinkState) => rowFor("relationship-delete", link, row ?? rowOf(removed!)!, row ?? rowOf(removed!)!, state, plan.endsOf("relationship-delete", link, edit));
    if (edit?.leaves && !placed) adds.push(...edit.rows.map(({ sequenceNumber, ...row }) => ({ row, from: sequenceNumber })));
    else if (edit) {
      const given = (from: StagedChange) => ({ timestamp: from.timestamp, ...(from.origin ? { origin: from.origin } : {}) });
      if (edit.found) removals.push({ row: { ...removal(edit.found), ...given(removed ?? edit.rows.at(-1)!) }, from: removed?.sequenceNumber });
      if (edit.leaves) adds.push({ row: { ...rowFor("relationship-add", link, at, row ?? rowOf(made!)!, edit.leaves, plan.endsOf("relationship-add", link, edit)), ...given(made!) }, from: made!.sequenceNumber });
    } else if (row && !placed) {
      const taken = (plan.taken.get(link.source) ?? plan.taken.get(link.target))?.at(-1);
      if (taken) removals.push({ row: { ...removal(stateOf(row)), timestamp: taken.change.timestamp, implied: true }, after: plan.lastDeleteAt(taken.change.elementId) });
    } else if (row && !stays) {
      removals.push({ row: { ...removal(stateOf(row)), implied: true } });
      adds.push({ row: { ...rowFor("relationship-add", link, at, row, stateOf(row), plan.endsOf("relationship-add", link)), implied: true } });
    }
  }
  return [...removals, ...adds];
}
