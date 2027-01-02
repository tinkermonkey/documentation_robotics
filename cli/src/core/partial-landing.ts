/**
 * Landing part of a plan (#1388). A plan describes a whole roadmap; the code built so far matches
 * only some of it, so the part that is built lands and the rest stays staged as the plan.
 *
 * This module chooses the part and reports what crosses its boundary, with no writes:
 * - the part is chosen by element ids, by milestone (the milestone's scope, core/milestone-scope.ts,
 *   with the milestone elements themselves), by "everything with a source reference", or by any mix;
 * - a staged link between a chosen element and a staged-added element that is not chosen *crosses
 *   the boundary*: landing it would leave a link to an element that is not in the model. The
 *   caller refuses, brings the far end along (`include`, one level), or leaves such links in the
 *   plan (`leave`);
 * - a link whose ends will both be in the model once the part lands (or already are) lands with the
 *   part when it touches a chosen element, unless `leaveStaged` names it (#2290): what such a link
 *   describes may not be built yet, so the part lists the ones it takes to elements it does not
 *   land (`linksToBase`) for the caller to check;
 * - an element the plan moves to another id lands with both halves of the move, what puts it at the new id and
 *   what takes it from the old one, or not at all: `include` brings the other half, and any other policy
 *   refuses. With one half landed, nothing says that the other is a move, and it would lose what the base
 *   gives the element in between (#2775).
 *
 * The landing itself (changeset_commit) writes the chosen changes into a new changeset, lands that
 * through the ordinary commit, and takes them out of the plan. See mcp/tools/changeset-commit.ts.
 */

import type { Change, Changeset, StagedChange } from "./changeset.js";
import { withSequenceNumbers } from "./changeset.js";
import { countStagedChanges } from "./changeset-summary.js";
import { ChangesetGraph } from "./changeset-graph.js";
import type { Model } from "./model.js";
import { milestoneScope, scopeViewOfGraph } from "./milestone-scope.js";
import { asItLands, linkedBase, movesNamed, plannedMoves, stagedPlan, takerOf, unclearMove, unclearMoves } from "./landing-merge.js";
import { ENDS, linkEnds } from "./link-ends.js";
import { linksInParts } from "./link-plan.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";

/** What to do with links that cross the boundary of the part. */
export type CrossingPolicy = "refuse" | "include" | "leave";

export interface PartSelection {
  /** Element ids whose staged changes land. An id only staged links name takes those links. */
  ids?: string[];
  /** A milestone (or several): its scope's changed elements, and the milestone elements the plan adds. */
  milestone?: string[];
  /** Every element the plan adds or updates that carries a source reference. */
  withSourceReference?: boolean;
  crossing?: CrossingPolicy;
  /** Staged links the part does not take (#2290): they stay in the plan. */
  leaveStaged?: LinkName[];
}

/** A staged link as `leaveStaged` names it: without `predicate` every one between the two ends, without `op` adds and removals both. */
export interface LinkName {
  source: string;
  predicate?: string;
  target: string;
  op?: "add" | "delete";
}

/** A staged link, as the part reports it: the form `leaveStaged` takes back. */
export interface PartLink {
  op: "add" | "delete";
  source: string;
  predicate: string;
  target: string;
}

/** A staged link between a chosen element and one the part does not take. */
export interface CrossingLink {
  op: "relationship-add" | "relationship-delete";
  source: string;
  predicate: string;
  target: string;
  /** The end that is in the part. */
  inside: string;
  /** The end that is not: a staged-added element. */
  outside: string;
}

/** An element the plan moves, of which the part takes one half: `outside` is the id of the other. */
export interface SplitMove {
  from: string;
  to: string;
  outside: string;
}

export interface PartPlan {
  /** How the part was chosen, in words. */
  selection: string;
  /** Elements whose changes land, including the ones `include` brought along. */
  elements: string[];
  /** The elements `include` brought along: a chosen element's link reaches them, or they are the other half of its move. */
  included: string[];
  /** The links that brought each of `included` along (the far end is `outside`). */
  includedVia: CrossingLink[];
  /** The moves that brought each of `included` along. */
  includedMoves: SplitMove[];
  /** Sequence numbers of the staged changes that land (elements' and links'). */
  sequences: number[];
  /** Links that land (adds and removals), each counted once. */
  relationships: number;
  /** Elements and links that land, each counted once. */
  changes: number;
  /** The links that land with an end the part does not land: that end is in the model already. */
  linksToBase: PartLink[];
  /** The staged links `leaveStaged` kept out of the part. */
  leftStaged: PartLink[];
  /** Links that cross the boundary (with include: the ones left after the far ends came along). */
  crossing: CrossingLink[];
  /** What stays staged in the plan, each element and link counted once. */
  remaining: { changes: number; elements: number; relationships: number };
  /** Ids given that the plan neither changes nor links: not part of it. */
  unknownIds: string[];
  /** The policy that was applied. */
  policy: CrossingPolicy;
}

const isRelationship = (c: StagedChange) => c.type === "relationship-add" || c.type === "relationship-delete";

interface LinkChange {
  change: StagedChange;
  op: CrossingLink["op"];
  source: string;
  predicate: string;
  target: string;
}

/**
 * The part of `changeset` the selection names, and what crosses its boundary. Reads the plan as the
 * model projects it; writes nothing. Refuses a selection that names nothing the plan changes.
 */
export async function planPartialLanding(model: Model, changeset: Changeset, selection: PartSelection): Promise<PartPlan> {
  const policy = selection.crossing ?? "refuse";
  const graph = await ChangesetGraph.build(model, changeset);
  const changes = withSequenceNumbers(changeset.changes);

  const links: LinkChange[] = [];
  const changedElements = new Set<string>();
  const added = new Set<string>();
  const deleted = new Set<string>();
  for (const change of changes) {
    if (isRelationship(change)) {
      const rel = (change.type === "relationship-add" ? change.after : change.before) as
        | { source?: string; target?: string; predicate?: string }
        | undefined;
      if (rel?.source && rel.target && rel.predicate) {
        links.push({
          change,
          op: change.type as CrossingLink["op"],
          source: graph.resolve(rel.source),
          predicate: rel.predicate,
          target: graph.resolve(rel.target),
        });
      }
    } else {
      const id = graph.resolve(change.elementId);
      changedElements.add(id);
      if (change.type === "delete") deleted.add(id);
      // An add the base already has lands as the base's element (commit skips it): not pending.
      if (change.type === "add" && !graph.getElement(id)?.alreadyInBase) added.add(id);
    }
  }

  const held = heldLinks(links, selection.leaveStaged ?? [], (id) => graph.resolve(id), changeset.name);
  const open = links.filter((link) => !held.has(link));

  const chosen = new Set<string>();
  // Ids the plan only links: the part takes their links, and no element change.
  const linkedOnly = new Set<string>();
  const unknownIds: string[] = [];
  const how: string[] = [];
  if (selection.ids?.length) {
    how.push(`${selection.ids.length} element id${selection.ids.length === 1 ? "" : "s"}`);
    for (const given of selection.ids) {
      const id = graph.resolve(given);
      if (changedElements.has(id)) chosen.add(id);
      else if (links.some((link) => link.source === id || link.target === id)) linkedOnly.add(id);
      else unknownIds.push(given);
    }
  }
  if (selection.milestone?.length) {
    const scope = milestoneScope(scopeViewOfGraph(graph), selection.milestone);
    how.push(`${scope.milestones.map((m) => `milestone ${m.id}`).join(", ")} (${scope.elements.length} elements in its scope)`);
    for (const id of scope.elements) if (changedElements.has(id)) chosen.add(id);
    // The milestone elements themselves go with the features scheduled for them, when the plan adds them.
    for (const milestone of scope.milestones) if (added.has(milestone.id)) chosen.add(milestone.id);
  }
  if (selection.withSourceReference) {
    how.push("elements with a source reference");
    for (const id of changedElements) {
      const element = graph.getElement(id);
      if (element && element.status !== "deleted" && element.sourceReference?.locations?.length) chosen.add(id);
    }
  }
  if (how.length === 0) {
    throw new CLIError("Choose the part to land: ids, milestone or withSourceReference (the part given is empty)", ErrorCategory.USER, [
      "ids: the elements to land; milestone: a milestone's elements; withSourceReference: every element the plan ties to code",
    ]);
  }
  if (chosen.size === 0 && linkedOnly.size === 0) {
    throw new CLIError(
      `Nothing in the plan matches the part chosen (${how.join(", ")})`,
      ErrorCategory.USER,
      [
        unknownIds.length > 0
          ? `The plan changes none of: ${unknownIds.join(", ")} (changeset_brief with sections ["changes"] lists what it changes)`
          : "model_search with milestone lists a milestone's set; changeset_brief lists what the plan changes",
      ]
    );
  }

  // Elements the plan gives an id that another has in the base: a link made on one needs that change, like one to an
  // element it adds (#2866). Where the base has given it that id itself, the link needs nothing of the plan's.
  const takers = new Map<string, unknown>();
  for (const change of changes) {
    if (change.type !== "update" || !takerOf(change)) continue;
    const id = graph.resolve(change.elementId);
    const there = (await model.getBaseLayer(change.layerName))?.getElement(id)?.toJSON() as Record<string, unknown> | undefined;
    const taker = takerOf(there ? asItLands(change, there) : change);
    if (taker) takers.set(id, taker.id);
  }

  // The links that cross the boundary: one end chosen, the other a staged add that is not.
  const inPart = (part: Set<string>, id: string) => part.has(id) || linkedOnly.has(id);
  const crossingOf = (part: Set<string>): CrossingLink[] => {
    const crossing: CrossingLink[] = [];
    for (const link of open) {
      const sourceIn = inPart(part, link.source);
      const targetIn = inPart(part, link.target);
      if (sourceIn === targetIn) continue;
      const inside = sourceIn ? link.source : link.target;
      const outside = sourceIn ? link.target : link.source;
      const taker = link.op === "relationship-add" ? linkEnds(link.change)[sourceIn ? "target" : "source"]?.id : undefined;
      if (added.has(outside) || (taker && taker === takers.get(outside))) crossing.push({ op: link.op, source: link.source, predicate: link.predicate, target: link.target, inside, outside });
    }
    return crossing;
  };

  const unclear = unclearMoves(changes).find(({ change, from }) => chosen.has(graph.resolve(change.elementId)) || chosen.has(graph.resolve(String(from.path))));
  if (unclear) throw new CLIError(`Nothing was landed: ${unclearMove(unclear)}`, ErrorCategory.USER);
  const moves = plannedMoves(movesNamed(changes));
  // Moves that the part takes one half of, while the base still has the element where the plan takes it from.
  const splitMoves = async (part: Set<string>) => {
    const split: SplitMove[] = [];
    for (const { change, from: found, leaves } of moves) {
      const [from, to] = [String(found.path), change.elementId].map((id) => graph.resolve(id));
      // Where the base has moved the element since, a delete the plan made of it there leaves its old id too (#2866).
      for (const other of changes) {
        const at = graph.resolve(other.elementId);
        if (other.type === "delete" && at !== from && other.before?.id === found.id && part.has(at) && !part.has(to)) split.push({ from: at, to, outside: to });
      }
      if (!leaves || part.has(from) === part.has(to)) continue;
      const now = (await model.getBaseLayer(change.layerName))?.getElement(from);
      if (now && (now.id === found.id || now.name === found.name)) split.push({ from, to, outside: part.has(from) ? to : from });
    }
    return split;
  };

  // Where the base has nothing any more at the id a move leaves, the delete there is done: left staged, it would read
  // as one of the element the part lands at its new id.
  for (const { change, from: found, leaves } of moves) {
    const [from, to] = [String(found.path), change.elementId].map((id) => graph.resolve(id));
    if (leaves && chosen.has(to) && deleted.has(from) && !(await model.getBaseLayer(change.layerName))?.getElement(from)) chosen.add(from);
  }

  let crossing = crossingOf(chosen);
  const included: string[] = [];
  const includedVia: CrossingLink[] = [];
  if (policy === "include") {
    // One level: the far ends of the links come along; links from them to others stay in the plan.
    const first = crossing;
    for (const link of first) {
      if (!chosen.has(link.outside)) {
        chosen.add(link.outside);
        included.push(link.outside);
      }
    }
    includedVia.push(...first.filter((link) => included.includes(link.outside)));
  }
  let split = await splitMoves(chosen);
  if (split.length > 0 && policy !== "include") {
    const outside = [...new Set(split.map((move) => move.outside))].sort();
    throw new CLIError(
      `The part chosen (${how.join(", ")}) takes one half of ${split.length} move(s): ${split.map((move) => `the plan moves ${move.from} to ${move.to}, and ${move.outside} is not in the part`).join("; ")}. Nothing was landed.`,
      ErrorCategory.USER,
      [`Add to ids: ${outside.join(", ")}`, 'Or crossing: "include" lands the other half with the part']
    );
  }
  const includedMoves: SplitMove[] = [];
  // A swap's halves are halves of each other's moves, so what comes along can bring more.
  for (; split.length > 0; split = await splitMoves(chosen)) {
    for (const move of split) {
      if (chosen.has(move.outside)) continue;
      chosen.add(move.outside);
      included.push(move.outside);
      includedMoves.push(move);
    }
  }
  if (included.length > 0) crossing = crossingOf(chosen);

  // What lands: every change to a chosen element, and each link that touches a chosen element and
  // whose other end is chosen, or in the base, or not staged-added (a link left on the boundary stays).
  const sequences: number[] = [];
  for (const change of changes) {
    if (isRelationship(change)) continue;
    if (chosen.has(graph.resolve(change.elementId))) sequences.push(change.sequenceNumber);
  }
  // A link removal that belongs to the deletion of an element the part does not take stays with it.
  const withDeletion = (id: string) => deleted.has(id) && !chosen.has(id);
  // A link staged in one write with an update of its element is of a rename onto that one's id, and stays with it: an edit
  // stages none. Where a version has dropped which elements those were (`madeOn`), only the time says so (#2866).
  const renames = changes.filter((change) => change.type === "update" && !!change.timestamp && !chosen.has(graph.resolve(change.elementId)));
  const withRename = ({ madeOn, timestamp, before, after }: Change) =>
    !madeOn && renames.some((rename) => rename.timestamp === timestamp && ENDS.some((end) => [rename.elementId, rename.before?.id].includes((after ?? before)?.[end])));
  const taken = new Set<LinkChange>();
  for (const link of open) {
    const touches = inPart(chosen, link.source) || inPart(chosen, link.target);
    if (!touches) continue;
    const pending = (id: string) => added.has(id) && !chosen.has(id);
    if (pending(link.source) || pending(link.target)) continue;
    // One made on an element the plan puts at an id only outside the part would be made on the element there now.
    const given = (end: "source" | "target") => !chosen.has(link[end]) && takers.has(link[end]) && takers.get(link[end]) === linkEnds(link.change)[end]?.id;
    if (link.op === "relationship-add" && (given("source") || given("target"))) continue;
    if (link.op === "relationship-delete" && (withDeletion(link.source) || withDeletion(link.target))) continue;
    if (withRename(link.change)) continue;
    taken.add(link);
  }
  const { together, came } = await linksInParts(await linkedBase(model, changeset), stagedPlan(model.rootPath, { ...changeset, changes }));
  // The removal that came with a change the part leaves out stays with it, also where another element takes the id.
  const byNumber = new Map(links.map((link) => [link.change.sequenceNumber, link]));
  const gone = new Set<string>();
  for (const [row, change] of came) if (!chosen.has(graph.resolve(change.elementId)) && taken.delete(byNumber.get(row.sequenceNumber)!)) gone.add(change.elementId);
  // A link the plan moves along with an element lands whole or not at all (#2866): without its removal the landing
  // couldn't tell that the base has changed it since, and without its add it would be lost.
  for (const rows of together) {
    const moved = rows.flatMap((row) => byNumber.get(row.sequenceNumber) ?? []);
    if (moved.every((link) => taken.has(link)) || !moved.some((link) => taken.has(link))) continue;
    const kept = moved.find((link) => held.has(link));
    const isWithPart = ENDS.some((end) => new Set(moved.map((link) => link[end])).size > 1 && moved.some((link) => chosen.has(link[end])));
    if (kept && isWithPart) {
      throw new CLIError(
        `leaveStaged names ${linkName(kept)}, and the plan moves that link along with an element of the part: its removal at the old id and its add at the new one land together`,
        ErrorCategory.USER,
        ["Take it out of leaveStaged, or take the element it moves with out of the part"]
      );
    }
    // Its add is the half that needs what the part leaves out.
    const lands = !kept && moved.some((link) => link.op === "relationship-add" && taken.has(link));
    for (const link of moved) lands ? taken.add(link) : taken.delete(link);
  }
  sequences.push(...[...taken].map((link) => link.change.sequenceNumber));
  sequences.sort((a, b) => a - b);

  // The removal of a link to an element the part deletes can't be left behind: the link would name nothing.
  for (const link of held) {
    const gone = [link.source, link.target].find((id) => deleted.has(id) && chosen.has(id));
    if (link.op === "relationship-delete" && gone) {
      throw new CLIError(
        `leaveStaged names the removal of ${linkName(link)}, and the part deletes ${gone}: the link goes with the element`,
        ErrorCategory.USER,
        ["Take it out of leaveStaged, or take the deleted element out of the part"]
      );
    }
  }
  // With crossing links under "refuse", the caller's refusal lists them: they say more than this would.
  if (sequences.length === 0 && !(policy === "refuse" && crossing.length > 0)) {
    const [why, ...remedies] =
      crossing.length > 0
        ? [
            "every staged link the part would take reaches an element the plan adds that it doesn't",
            'crossing: "include" lands the far ends with the part, or add them to ids',
          ]
        : held.size > 0
          ? ["leaveStaged keeps every staged change it names", "Take a link out of leaveStaged, or choose more of the plan"]
          : [
              "the staged links of the ids given go with an element the plan deletes and the part doesn't take",
              `Add the deleted element to ids${gone.size > 0 ? `: ${[...gone].sort().join(", ")}` : ""}`,
            ];
    throw new CLIError(`The part chosen (${how.join(", ")}) takes nothing: ${why}`, ErrorCategory.USER, remedies);
  }

  const landing = new Set(sequences);
  const rest = changes.filter((c) => !landing.has(c.sequenceNumber));
  const counted = (some: StagedChange[]) => countStagedChanges(some).total;
  return {
    selection: how.join(" and "),
    elements: [...chosen].sort(),
    included,
    includedVia,
    includedMoves,
    sequences,
    relationships: counted([...taken].map((link) => link.change)),
    changes: counted(changes.filter((c) => landing.has(c.sequenceNumber))),
    linksToBase: partLinks([...taken].filter((link) => !chosen.has(link.source) || !chosen.has(link.target))),
    leftStaged: partLinks([...held]),
    crossing,
    remaining: {
      changes: counted(rest),
      elements: counted(rest.filter((c) => !isRelationship(c))),
      relationships: counted(rest.filter(isRelationship)),
    },
    unknownIds,
    policy,
  };
}

const linkName = (l: Pick<PartLink, "source" | "predicate" | "target">) => `${l.source} --${l.predicate}--> ${l.target}`;

const linkOp = (link: LinkChange): PartLink["op"] => (link.op === "relationship-add" ? "add" : "delete");

/** The links as the part reports them, each once. */
function partLinks(links: LinkChange[]): PartLink[] {
  const byName = new Map<string, PartLink>();
  for (const link of links) {
    const named = { op: linkOp(link), source: link.source, predicate: link.predicate, target: link.target };
    byName.set(`${named.op} ${linkName(named)}`, named);
  }
  return [...byName.values()];
}

/**
 * The staged links `names` keeps out of the part. A name that matches none is refused: a misspelled
 * one would land the link it was meant to keep.
 */
function heldLinks(links: LinkChange[], names: LinkName[], resolve: (id: string) => string, plan: string): Set<LinkChange> {
  const held = new Set<LinkChange>();
  const unmatched: string[] = [];
  for (const name of names) {
    const source = resolve(name.source);
    const target = resolve(name.target);
    const named = (from: string, to: string) =>
      links.filter(
        (link) =>
          link.source === from &&
          link.target === to &&
          (!name.predicate || link.predicate === name.predicate) &&
          (!name.op || linkOp(link) === name.op)
      );
    const matched = named(source, target);
    for (const link of matched) held.add(link);
    if (matched.length > 0) continue;
    const reversed = named(target, source);
    unmatched.push(
      `${name.source} --${name.predicate ?? "*"}--> ${name.target}${name.op ? ` (${name.op})` : ""}` +
        (reversed.length > 0 ? ` (the plan stages it the other way round: ${linkName(reversed[0])})` : "")
    );
  }
  if (unmatched.length > 0) {
    throw new CLIError(
      `leaveStaged names no staged link of "${plan}": ${unmatched.join("; ")}. Nothing was landed.`,
      ErrorCategory.USER,
      ['changeset_brief with sections ["relationshipChanges"] lists the links the plan stages']
    );
  }
  return held;
}

/** The changes a plan's part takes, as they are staged (sequence numbers kept), for the changeset that lands them. */
export function changesOfPart(changeset: Changeset, plan: Pick<PartPlan, "sequences">): StagedChange[] {
  const wanted = new Set(plan.sequences);
  return withSequenceNumbers(changeset.changes).filter((c) => wanted.has(c.sequenceNumber));
}
