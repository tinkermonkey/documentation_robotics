/**
 * What an unstage takes out of a staged changeset and what it says about it: the one selection changeset_unstage,
 * dr changeset unstage and dr changeset discard of one element share (#2899), so that they can't differ.
 */

import { CLIError, ErrorCategory } from "../utils/errors.js";
import { countStagedChanges } from "./changeset-summary.js";
import { ChangesetGraph } from "./changeset-graph.js";
import { type Changeset, isLinkChange, nextSequenceNumber, type StagedChange, withSequenceNumbers } from "./changeset.js";
import { movedFrom, movedTogether, plannedMoves, takerOf } from "./landing-merge.js";
import { linkEnds } from "./link-ends.js";
import type { LinkEdit } from "./link-plan.js";
import type { Model } from "./model.js";
import { STAGED_BY_MERGE } from "./model-merge.js";
import { stagedRelationshipChangesAtEnds, stagedRelationshipTriple } from "./relationship-staging.js";
import type { StagingAreaManager } from "./staging-area.js";

/** One thing to unstage: an element, or the link changes between two elements, from one or to one. */
export interface UnstageSpec {
  elementId?: string;
  source?: string;
  target?: string;
  predicate?: string;
  keepRelationships?: boolean;
}

/** How a note names the calls that finish an unstage, in the words of whoever asked: the tool's, or the command's. */
export interface UnstageCalls {
  /** The call that unstages these elements in one write. */
  elements(changesetName: string, elementIds: string[]): string;
  /** Unstaging one element, said in passing. */
  element: string;
  /** Taking back removals one at a time. */
  links: string;
  /** Removing links that came back. */
  removeLinks: string;
}

function describeEnds(args: { source?: string; target?: string }): string {
  if (args.source && args.target) return `from ${args.source} to ${args.target}`;
  return args.source ? `from ${args.source}` : `to ${args.target}`;
}

/** Refuses a spec that names neither or both of an element and a relationship. */
export function checkUnstageSpec(spec: UnstageSpec): void {
  const byElement = spec.elementId !== undefined;
  const byRelationship = spec.source !== undefined || spec.target !== undefined;
  if (byElement === byRelationship) {
    throw new CLIError("Name either an element or a relationship to unstage", ErrorCategory.USER, [
      'Pass "elementId" to drop an element\'s staged changes',
      'Or pass "source" and/or "target" (and optionally "predicate") to drop staged relationship changes',
      "These are flat fields, at the top level or in a changes item: not a nested relationship object",
    ]);
  }
  if (byRelationship && !spec.source && !spec.target) {
    throw new CLIError('"source" or "target" must not be empty', ErrorCategory.USER);
  }
}

/** What one unstage spec takes out of the changeset, and what it should say. */
interface UnstageSelection {
  /** Every id of the element it names, if it does. */
  names?: ReadonlySet<string>;
  takes: StagedChange[];
  /** The link changes that go with an element's: nothing else holds them. */
  along: StagedChange[];
  /** What stays when an element's changes go, staged again as the plan's own: its links' (keepRelationships), and the delete of one whose id it had taken. */
  keeps: Array<Omit<StagedChange, "sequenceNumber">>;
  notes: string[];
}

/**
 * An element's own changes, or the links' the plan itself made, removed or changed (`edits`). What a delete or a rename
 * did to other links is no change of theirs: it goes with the delete or the rename (link-plan.ts).
 */
function selectUnstage(spec: UnstageSpec, graph: ChangesetGraph, changeset: Changeset, edits: LinkEdit[], calls: UnstageCalls): UnstageSelection {
  const changes = changeset.changes as StagedChange[];
  const listed = (some: StagedChange[]) => some.map((c) => c.elementId).join(", ");

  if (spec.elementId !== undefined) {
    const element = graph.getElement(spec.elementId);
    const ids = new Set([spec.elementId, ...(element ? [element.id, element.uuid ?? element.id] : [])]);
    const own = changes.filter((c) => !isLinkChange(c) && ids.has(c.elementId));
    // Moved to another's id and deleted there, it comes back whole, and what stays is the other's delete: none where the
    // two had changed places and only the one was deleted, as the other comes back too.
    const moved = changes.filter((c) => c.type === "update" && ids.has(String(takerOf(c)?.path)) && changes.some((d) => d.type === "delete" && d.elementId === c.elementId));
    const deletes = changes.filter((c) => c.type === "delete" && moved.some(({ elementId }) => elementId === c.elementId));
    const comesBack = (id: unknown) => own.some((c) => movedFrom(c)?.id === id) && !own.some((c) => c.type === "delete" && c.before?.id === id);
    const touches = (c: StagedChange, side: "source" | "target") => {
      const end = stagedRelationshipTriple(c)![side];
      return ids.has(end) || ids.has(graph.resolve(end));
    };
    const touching = (type: "relationship-add" | "relationship-delete", does: typeof touches) =>
      changes.filter((c) => c.type === type && !!stagedRelationshipTriple(c) && (does(c, "source") || does(c, "target")));
    const added = own.some((c) => c.type === "add") ? touching("relationship-add", touches) : [];
    // Removed are the links of the element taken from the id, which is not the one shown there where another took it.
    const gone = new Set(own.flatMap((c) => (c.type === "delete" || takerOf(c) ? [String(c.before?.id)] : [])));
    const removed = gone.size > 0 ? touching("relationship-delete", (c, side) => {
      const made = linkEnds(c)[side]?.id;
      return made ? gone.has(made) : touches(c, side);
    }) : [];
    const deliberate = edits.flatMap(({ rows }) => rows).filter((c) => removed.includes(c));
    const undone = removed.filter((c) => !deliberate.includes(c));
    const dependent = [...undone, ...added];
    const kept = spec.keepRelationships ? dependent : [];
    // Its elements not being known, a link staged at the id of an element that goes can't follow it: it goes too.
    const unsure = spec.keepRelationships ? [] : edits.filter((edit) => edit.unsure).flatMap(({ rows }) => rows).filter((row) => added.includes(row));
    // Where the base has an element of the same name there, the links of the plan's own are not that one's.
    const made = new Set(own.flatMap((c) => (c.type === "add" && !movedFrom(c) ? [String(c.after?.id)] : [])));
    const ofMade = spec.keepRelationships ? [] : added.filter((c) => !unsure.includes(c) && Object.values(linkEnds(c)).some((end) => made.has(String(end?.id))));
    return {
      names: ids,
      takes: [...own, ...moved, ...deletes, ...unsure, ...ofMade],
      along: spec.keepRelationships ? [] : dependent,
      keeps: [
        ...moved.filter(({ before }) => !comesBack(before?.id)).map(({ elementId, layerName, before }) => ({ type: "delete" as const, elementId, layerName, before })),
        ...kept.map(({ sequenceNumber: _sequence, timestamp: _timestamp, implied: _implied, ...change }) => change),
      ],
      notes: [
        ...(deliberate.length > 0
          ? [`${deliberate.length} relationship removal(s) on ${spec.elementId} staged apart from its delete were kept (${listed(deliberate)}); ${calls.links} if they should go too`]
          : []),
        ...(kept.length > 0
          ? [`${kept.length} staged relationship change(s) on ${spec.elementId} were kept (keepRelationships)${added.length > 0 ? "; those it makes need an element at that id: the base's, or one staged again, without which they dangle" : ""}`]
          : []),
        ...(!spec.keepRelationships && undone.length > 0 && changeset.description?.includes(STAGED_BY_MERGE)
          ? [`The ${undone.length} link(s) of ${spec.elementId} come back with it (${listed(undone)}). The other branch may have removed them on purpose before it deleted the element, which a merge can't tell: ${calls.removeLinks}`]
          : []),
      ],
    };
  }

  const matched = stagedRelationshipChangesAtEnds(graph, changeset, { source: spec.source || undefined, target: spec.target || undefined, predicate: spec.predicate });
  const isEnd = (named: string | undefined, at: string) => !named || graph.resolve(at) === graph.resolve(named);
  // The link is the one shown at these ids. Only where the plan does nothing to that is it one staged at them before a rename.
  const shown = edits.filter(({ at }) => at && isEnd(spec.source, at.source) && isEnd(spec.target, at.target) && (!spec.predicate || at.predicate === spec.predicate));
  const stagedHere = edits.filter(({ rows }) => rows.some((row) => matched.includes(row)));
  // A link given other properties is a removal and an add: one edit, wherever a rename has put either.
  // One of an element that is gone has no other name, so it goes too.
  const nameless = shown.length > 0 ? stagedHere.filter(({ at }) => !at) : [];
  const takes = (shown.length > 0 ? [...shown, ...nameless] : stagedHere).flatMap(({ rows }) => rows);
  const elsewhere = shown.length > 0 ? [] : stagedHere.filter(({ at }) => !at || !isEnd(spec.source, at.source) || !isEnd(spec.target, at.target));
  const others = stagedHere.filter(({ rows }) => !takes.includes(rows[0]));
  const followed = matched.filter((c) => !stagedHere.some(({ rows }) => rows.includes(c)));
  return {
    takes,
    along: [],
    keeps: [],
    notes: [
      ...(followed.length > 0
        ? [`Kept ${followed.length} relationship change(s) that follow from a staged delete or rename (${listed(followed)}): unstage that (${calls.element}) to take them back`]
        : []),
      ...(elsewhere.length > 0
        ? [`The plan does nothing to the link that is at these IDs now. What was taken back is the change staged here before the plan moved an element: ${elsewhere.map(({ at, rows }) => (at ? `now ${at.source} ${at.predicate} ${at.target}` : `${rows[0].elementId}, whose element is gone`)).join(", ")}`]
        : []),
      ...(nameless.length > 0
        ? [`Took back ${nameless.length} change(s) staged at these IDs on an element that is gone as well: ${nameless.map(({ rows }) => rows[0].elementId).join(", ")}`]
        : []),
      ...(others.length > 0
        ? [`Kept ${others.length} change(s) to the link of an element that had this ID before the plan moved it: name it by its ID now (${others.map(({ at, rows }) => (at ? `${at.source} ${at.predicate} ${at.target}` : rows[0].elementId)).join(", ")})`]
        : []),
    ],
  };
}

/** Makes the unstage in one write, and says what is no longer staged of the changeset. */
async function takeOut(manager: StagingAreaManager, changeset: Changeset, selections: UnstageSelection[]): Promise<{ removed: StagedChange[]; remaining: number }> {
  // Where the call names the id that was taken too, the element there before comes back as well: no delete of it stays.
  const isTakenBack = (keep: UnstageSelection["keeps"][number]) => keep.type === "delete" && selections.some(({ names }) => names?.has(keep.elementId));
  await manager.stageMany(changeset.id!, selections.flatMap((s) => s.keeps.filter((keep) => !isTakenBack(keep))), [], [...new Set(selections.flatMap((s) => s.takes))]);
  const now = (await manager.load(changeset.id!))!.changes;
  const nameOf = (change: Pick<StagedChange, "type" | "elementId">) => `${change.type} ${change.elementId}`;
  const left = new Set(now.map(nameOf));
  // One staged again at the ids its elements have now keeps its number.
  const kept = new Set(now.filter(isLinkChange).map((c) => (c as StagedChange).sequenceNumber));
  // A link's own change is unstaged also where a rename has a row of the same name in its place.
  const taken = new Set(selections.flatMap((s) => s.takes));
  return { removed: (changeset.changes as StagedChange[]).filter((c) => (isLinkChange(c) && taken.has(c)) || !(left.has(nameOf(c)) || (isLinkChange(c) && kept.has(c.sequenceNumber)))), remaining: countStagedChanges(now).total };
}

/**
 * What to say of each rename of which one item (`takes`) unstages half: what puts the element at its new id, or what
 * takes it from its old one, where nothing in the call (`all`) unstages the other.
 */
function leftBehindNotes(changeset: Changeset, takes: StagedChange[], all: ReadonlySet<StagedChange>, calls: UnstageCalls): string[] {
  const moves = plannedMoves(changeset.changes as StagedChange[]);
  const isIn = (some: Iterable<StagedChange>, change: StagedChange) => [...some].some((taken) => taken.elementId === change.elementId && taken.type === change.type);
  const rest = (left: StagedChange, taken: StagedChange) => {
    const ids = movedTogether(moves, left.elementId).filter((id) => id !== taken.elementId);
    return `To take the whole rename back, ${calls.elements(changeset.name, ids)}`;
  };
  const removed = moves.flatMap(({ change, from, leaves }) =>
    leaves && isIn(takes, change) && !isIn(all, leaves)
      ? [`The ${leaves.type === "delete" ? "delete of" : "change that gives another element the id"} ${leaves.elementId} stays, and landing it would remove "${from.name}". ${rest(leaves, change)}`]
      : []
  );
  // In a longer chain both halves of two renames are open: what would remove an element says it all.
  if (removed.length > 0) return removed;
  return moves.flatMap(({ change, from, leaves }) =>
    leaves && isIn(takes, leaves) && !isIn(all, change)
      ? [`The change that gives "${from.name}" the id ${change.elementId} stays, so it is no longer taken from ${leaves.elementId}, and landing would leave it at both or be refused. ${rest(change, leaves)}`]
      : []
  );
}

export function notStagedMessage(spec: UnstageSpec, changesetName: string): string {
  return spec.elementId !== undefined
    ? `No staged change to ${spec.elementId} in '${changesetName}'`
    : `No staged relationship change ${describeEnds(spec)}` +
        `${spec.predicate ? ` (${spec.predicate})` : ""} in '${changesetName}'`;
}

/** What one spec of an unstage took, or why it was refused. */
export type UnstageItem =
  | {
      /** The changes it selects: none when nothing of it is staged. */
      takes: StagedChange[];
      /** What of the changeset is no longer staged for it: a link change a rename made counts with its element's. */
      removed: StagedChange[];
      /** How many of its changes an earlier spec had already taken. */
      earlier: number;
      notes: string[];
    }
  | { error: unknown };

export interface UnstageOutcome {
  items: UnstageItem[];
  /** Everything the call took out, and what is left staged. */
  removed: StagedChange[];
  remaining: number;
  /** Whether anything was written. */
  wrote: boolean;
}

/**
 * Selects each spec's changes against the changeset as it stands, then removes them all in one write. A change two
 * specs select is the first's. A spec that is refused is reported, and the others go on.
 */
export async function unstageChanges(
  manager: StagingAreaManager,
  model: Model,
  changeset: Changeset,
  specs: UnstageSpec[],
  calls: UnstageCalls
): Promise<UnstageOutcome> {
  changeset.changes = withSequenceNumbers(changeset.changes, nextSequenceNumber(changeset));
  const graph = await ChangesetGraph.build(model, changeset);
  const edits = await manager.linkEdits(changeset);
  const changes = changeset.changes as StagedChange[];

  // Which spec takes each change, the first that selects it.
  const claimed = new Map<StagedChange, number>();
  const selections = specs.map((spec, index): (UnstageSelection & { earlier: number }) | { error: unknown } => {
    try {
      checkUnstageSpec(spec);
      const selection = selectUnstage(spec, graph, changeset, edits, calls);
      const selected = [...selection.takes, ...selection.along];
      const earlier = selected.filter((change) => claimed.has(change)).length;
      for (const change of selected) if (!claimed.has(change)) claimed.set(change, index);
      return { ...selection, earlier };
    } catch (error) {
      return { error };
    }
  });

  let taken: Awaited<ReturnType<typeof takeOut>> = { removed: [], remaining: countStagedChanges(changes).total };
  const wrote = claimed.size > 0;
  if (wrote) taken = await takeOut(manager, changeset, selections.flatMap((selection) => ("error" in selection ? [] : [selection])));
  // A link's change that a rename had made is reported with the first spec that took one of its ends.
  const itemOf = new Map([...claimed].filter(([change]) => !isLinkChange(change)).map(([change, index]) => [change.elementId, index]));
  const removedBy = new Map<number, StagedChange[]>();
  for (const change of taken.removed) {
    const index = claimed.get(change) ?? Math.min(...change.elementId.split("::").map((end) => itemOf.get(graph.resolve(end)) ?? itemOf.get(end) ?? Infinity));
    removedBy.set(index, [...(removedBy.get(index) ?? []), change]);
  }

  const allTaken = new Set(claimed.keys());
  const items = selections.map((selection, index): UnstageItem =>
    "error" in selection
      ? selection
      : {
          takes: selection.takes,
          removed: removedBy.get(index) ?? [],
          earlier: selection.earlier,
          notes: [...selection.notes, ...leftBehindNotes(changeset, selection.takes, allTaken, calls)],
        }
  );
  return { items, removed: taken.removed, remaining: taken.remaining, wrote };
}
