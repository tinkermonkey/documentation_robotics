/**
 * What a merge by line did to a plan (#2851).
 *
 * Where git runs `dr merge-changeset`, two branches of one plan are merged by element, and the merge stops where they clash. A
 * host's merge button, or a clone without the driver, merges the files by line instead (git-attributes.ts) and says
 * nothing. The rows are then all there, and nothing in them says that two branches wrote them. Git's history does: it has the
 * version both started from and what each made of it. So a landing merges the plan again the way the driver would, and refuses
 * where that would have stopped, or where the lines come to something else.
 *
 * Git is read only for merge commits that touched this plan's file with a version of their own on each side, and a merge under way. Where
 * git can't answer (no git, a shallow clone, a commit that is gone), nothing is refused for it.
 *
 * Only while it is so: once what one of the two branches did at the ids a message names is unstaged, it is taken as settled. Not seen is a merge that left no
 * merge commit (a squash, a rebase), and one in history the clone doesn't have.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { mergeChanges } from "./changeset-file-merge.js";
import { readChanges, readLines, readNumbers, readUnstaged, rowKey, sameRows } from "./changeset-rows.js";
import { type Change, type Changeset, dropUnstagedChanges, isLinkChange, nextSequenceNumber, renumberDuplicateSequences, type StagedChange, tombstoneKey, type UnstagedChange } from "./changeset.js";
import { stable } from "./field-values.js";
import { gitBytes, readBlobsAtCommit } from "./git-batch.js";
import { getErrorMessage } from "../utils/errors.js";
import { logDebug } from "../utils/globals.js";
import { takeBack } from "./landing-result.js";
import { rowOf } from "./link-ends.js";

interface Merge {
  /** The merge commit; none for a merge that isn't committed yet. */
  commit?: string;
  parents: string[];
}

/** What a plan comes to: each element by its dotted id and each link by its key, with what it is like. */
export type Outcome = Map<string, { ids: string[]; link?: object; about: string; is: string }>;

/** Something a merge by line got wrong. */
interface Fault {
  what: string;
  ids: string[];
  links: object[];
}

const asked = (root: string, args: string[]): string | undefined => gitBytes(root, args)?.toString("utf-8").trim();

/** The merges of two branches that each had a version of a file of their own, and the one under way. */
function mergesOf(top: string, file: string): Merge[] {
  const merges = (asked(top, ["log", "--merges", "--full-history", "--format=%H %P", "HEAD", "--", file]) ?? "").split("\n").filter(Boolean).map((line) => line.split(" "));
  const underWay = asked(top, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  const both = [...(underWay ? [{ parents: ["HEAD", underWay] }] : []), ...merges.filter((ids) => ids.length === 3).map(([commit, ...parents]) => ({ commit, parents }))];
  if (both.length === 0) return [];
  // One call for them all: a plan made on one branch is merged many times over, and only one side has it.
  const held = gitBytes(top, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], both.flatMap(({ parents }) => parents.map((parent) => `${parent}:${file}\n`)).join(""));
  const versions = (held?.toString("utf-8") ?? "").split("\n");
  return both.filter((_, index) => {
    const [ours, theirs] = versions.slice(index * 2, index * 2 + 2);
    return !!ours?.endsWith(" blob") && !!theirs?.endsWith(" blob") && ours !== theirs;
  });
}

/** One of a changeset's files at a commit: empty where the commit has none. Throws where git can't say, so that it isn't read as empty. */
function textAt(top: string, commit: string, file: string): string {
  const text = readBlobsAtCommit(top, commit, [file]).get(file);
  if (text === undefined) throw new Error(`git can't read ${file} at ${commit}`);
  return text ?? "";
}

/** The version two branches started from. Throws where git knows none (a shallow clone), or several that differ. */
function startOf(top: string, parents: string[], file: string): string {
  const starts = (asked(top, ["merge-base", "--all", ...parents]) ?? "").split("\n").filter(Boolean);
  const texts = new Set(starts.map((start) => textAt(top, start, file)));
  if (texts.size !== 1) throw new Error(`no one version of ${file} both branches started from`);
  return [...texts][0];
}

/** What a branch did to the plan's rows: those it added or wrote anew, and those of the version it started from that it hasn't any more. */
interface Side {
  added: StagedChange[];
  removed: StagedChange[];
}

function sideOf(rows: StagedChange[], before: StagedChange[]): Side {
  const [has, had] = [rows, before].map((own) => new Set(own.map(rowKey)));
  return { added: rows.filter((row) => !had.has(rowKey(row))), removed: before.filter((row) => !has.has(rowKey(row))) };
}

function isAbout(change: Change, { ids, links }: Fault): boolean {
  if (!isLinkChange(change)) return ids.includes(change.elementId);
  const row = rowOf(change);
  return !!row && links.some((link) => Object.entries(link).every(([key, value]) => row[key as "source"] === value));
}

/** Whether a change is at an id a fault names, a link's change at either end included. */
function touches(change: Change, fault: Fault): boolean {
  const row = isLinkChange(change) ? rowOf(change) : undefined;
  return isAbout(change, fault) || (!!row && (fault.ids.includes(row.source) || fault.ids.includes(row.target)));
}

/** A plan after a merge by line: the rows the merge made of it, its changes now, and what was unstaged or rewritten since. */
interface Merged {
  lines: StagedChange[];
  changes: ReadonlyArray<Change>;
  since: UnstagedChange[];
}

const isUnstagedSince = ({ since }: Merged, fault: Fault) => since.some(({ rewritten, change }) => !rewritten && touches(change, fault));

/**
 * What is left of what one branch did where a fault is. `none`: it only took back what was staged before. `lost`: a load drops
 * every change it made there, for the other branch took back the one of that number; that is settled once it is staged again, or
 * something there unstaged. `stands`: one of its changes is staged. A change keeps its number when a later one is folded into it, and
 * the others folded with it are tombstones of that revision. Unstaged and staged again, it has a new number: `settled`.
 */
function leftOf(side: Side, other: Side, merged: Merged, fault: Fault): "none" | "lost" | "stands" | "settled" {
  const others = other.added.filter((row) => touches(row, fault));
  // What only follows from a move is worked out again by every write: that it is gone says nothing.
  const its = side.added.filter((row) => !row.implied && touches(row, fault));
  if (its.length === 0) return "none";
  // The other branch only moved the element at a link's other end: what clashes with that is what this one did to the link.
  const followed = others.every(({ implied }) => implied) ? its.filter(({ elementId }) => others.some((row) => row.elementId === elementId)) : [];
  const meant = followed.length > 0 ? followed : its;
  const keys = new Set(meant.map(rowKey));
  const numbers = new Set(merged.lines.filter((row) => keys.has(rowKey(row))).map(({ sequenceNumber }) => sequenceNumber));
  if (numbers.size === 0) {
    const staged = new Set(merged.changes.map(sameChange));
    return isUnstagedSince(merged, fault) || meant.every((row) => staged.has(sameChange(row))) ? "settled" : "lost";
  }
  const folds = new Map(merged.since.filter(({ rewritten }) => rewritten).map(({ removedAt, sequence }) => [removedAt, sequence]));
  for (const { sequence, removedAt } of merged.since) {
    const into = folds.get(removedAt);
    if (numbers.has(sequence) && into !== undefined) numbers.add(into);
  }
  return merged.changes.some((change) => numbers.has((change as StagedChange).sequenceNumber)) ? "stands" : "settled";
}

/** Whether a fault of the merge is still one: neither branch's side of it was settled since. */
function isOpen(fault: Fault, [ours, theirs]: Side[], merged: Merged): boolean {
  const left = [leftOf(ours, theirs, merged, fault), leftOf(theirs, ours, merged, fault)];
  if (left.includes("settled")) return false;
  if (left.includes("lost")) return true;
  if (!merged.changes.some((change) => isAbout(change, fault))) return false;
  // Nothing either made is there: what one took back is, and no branch had a hand in anything else.
  return left.includes("stands") || ([ours, theirs].some(({ removed }) => removed.some((row) => touches(row, fault))) && !isUnstagedSince(merged, fault));
}

/** Where two outcomes differ. */
function differences(meant: Outcome, got: Outcome): (Fault & { key: string })[] {
  return [...new Set([...meant.keys(), ...got.keys()])].flatMap((key) => {
    const [is, comes] = [meant.get(key), got.get(key)];
    if (is?.is === comes?.is) return [];
    const { about, ids, link } = (is ?? comes)!;
    return [{ key, what: `${about} ${!comes ? "is gone" : !is ? "is there, and neither branch leaves it so" : "is not as the two branches leave it"}`, ids, links: link ? [link] : [] }];
  });
}

const inCommit = (commit: string | undefined) => (commit ? ` in commit ${commit.slice(0, 9)}` : "");

/** What a change does, whoever staged it and whatever stored id they gave what it adds. */
const sameChange = ({ type, elementId, after: left }: Change) => stable([type, elementId, left?.name, left?.description, left?.attributes, left?.properties]);

/** What the plan comes to only because a change both branches made is there twice, and a later write changed one of the two. */
async function halfTaken([ours, theirs]: Side[], changes: ReadonlyArray<Change>, outcomeOf: (rows: StagedChange[]) => Promise<Outcome>): Promise<Fault[]> {
  // A link's row that follows from its element's delete is no second removal of it: it goes with the delete.
  const [our, their] = [ours, theirs].map(({ added }) => added.filter(({ implied }) => !implied));
  const staged = new Set(changes.map(rowKey));
  const twins = new Map(their.map((row) => [sameChange(row), rowKey(row)]));
  const left = our.flatMap((row) => {
    const pair = [rowKey(row), twins.get(sameChange(row))];
    const there = pair.filter((key) => key !== undefined && staged.has(key));
    return pair[1] !== undefined && pair[0] !== pair[1] && there.length === 1 ? there : [];
  });
  if (left.length === 0) return [];
  const without = changes.filter((row) => !left.includes(rowKey(row))) as StagedChange[];
  return differences(await outcomeOf(without), await outcomeOf([...changes] as StagedChange[]));
}

/** What to do about faults: the call that takes out what is staged there, and how to settle what the merge left nothing of. */
function wayOut(faults: Fault[], changes: ReadonlyArray<Change>): string {
  const isStaged = (fault: Fault) => changes.some((change) => isAbout(change, fault));
  const links = [...new Map(faults.flatMap((fault) => fault.links).map((link) => [stable(link), link])).values()].filter((link) => isStaged({ what: "", ids: [], links: [link] }));
  const call = takeBack(faults.flatMap(({ ids }) => ids), changes, links);
  const lost = faults.every(isStaged) ? "" : " Nothing of it is staged now: stage it again as it should be; to leave it out, stage it and then take it back with changeset_unstage.";
  return `${call ? ` ${call}.` : ""}${lost}`;
}

/**
 * Why the plan can't land: what merges by line made of two branches, and the call that takes it out. `outcomeOf` says what rows
 * come to over the base.
 */
export async function lineMergeFaults(projectRoot: string, plan: Pick<Changeset, "changes" | "unstaged"> & { id: string }, outcomeOf: (rows: StagedChange[]) => Promise<Outcome>): Promise<string[]> {
  const { changes, unstaged = [] } = plan;
  const top = asked(projectRoot, ["rev-parse", "--show-toplevel"]);
  const prefix = asked(projectRoot, ["rev-parse", "--show-prefix"]);
  if (!top || prefix === undefined) return [];
  const [file, unstagedFile, metadataFile] = ["changes.yaml", "unstaged.yaml", "metadata.yaml"].map((name) => `${prefix}documentation-robotics/changesets/${plan.id}/${name}`);
  const read = (commit: string | undefined, name: string): string => {
    if (commit) return textAt(top, commit, name);
    const there = path.join(top, name);
    return existsSync(there) ? readFileSync(there, "utf-8") : "";
  };
  /** What the lines have wrong, and the plan as it is now too: what was staged since can have put it right. */
  const wrongNow = async (rows: StagedChange[], lines: StagedChange[]): Promise<Fault[]> => {
    const meant = await outcomeOf(rows);
    const wrong = differences(meant, await outcomeOf(lines));
    if (wrong.length === 0) return [];
    const now = new Set(differences(meant, await outcomeOf([...changes] as StagedChange[])).map(({ key }) => key));
    return wrong.filter(({ key }) => now.has(key));
  };
  const found: string[] = [];
  for (const { commit, parents } of mergesOf(top, file)) {
    try {
      const [ours, theirs] = parents.map((parent) => readChanges(read(parent, file), file));
      const versions = { base: readChanges(startOf(top, parents, file), file), ours, theirs };
      if (sameRows(versions.base, ours) || sameRows(versions.base, theirs)) continue;
      const result = readLines(read(commit, file), file);
      const taken = parents.flatMap((parent) => readUnstaged(read(parent, unstagedFile), unstagedFile));
      const had = new Set(taken.map(tombstoneKey));
      const since = unstaged.filter((tombstone) => !had.has(tombstoneKey(tombstone)));
      // The rows the two versions make together. What was staged before the merge was committed is no part of it, and what that took out is.
      const [known, there] = [Object.values(versions).flat(), result].map((rows) => new Set(rows.map(rowKey)));
      const replaced = since.filter(({ change }) => known.has(rowKey(change)) && !there.has(rowKey(change))).map(({ change, sequence }) => ({ ...change, sequenceNumber: sequence }));
      const joined = [...result.filter((row) => known.has(rowKey(row))), ...replaced];
      const own = [sideOf(ours, versions.base), sideOf(theirs, versions.base)];
      // A line merge keeps every line of both. Where the driver stopped and one side was kept whole, the other's are missing.
      const has = new Set(joined.map(rowKey));
      if (!own.every(({ added }) => added.every((row) => has.has(rowKey(row))))) continue;
      // As a load reads them: a row an older version of dr rewrote is a line of its own, beside the one it was.
      const kept = dropUnstagedChanges(joined, taken);
      const { lastSequence, unstagedPrunedThrough } = readNumbers(read(commit, metadataFile), metadataFile);
      const lines = renumberDuplicateSequences(kept, nextSequenceNumber({ changes: kept, unstaged: taken, lastSequence, unstagedPrunedThrough }));
      const halves = (await halfTaken(own, changes, outcomeOf)).filter((fault) => changes.some((change) => isAbout(change, fault)));
      if (halves.length > 0) {
        found.push(`two branches of this plan were merged by line${inCommit(commit)}, and each made the same change, which is there twice: only one of the two was changed since. ${halves.map(({ what }) => what).join("; ")}.${wayOut(halves, changes)}`);
        continue;
      }
      const { rows, clashes } = mergeChanges(versions);
      if (rows && sameRows(rows, lines)) continue;
      const faults: Fault[] = rows
        ? await wrongNow(rows, lines)
        : clashes.map(({ about, ids, ours, theirs }) => ({ what: `${about}: one branch ${ours.does}, the other ${theirs.does}`, ids, links: [...ours.unstage, ...theirs.unstage].filter((named) => "source" in named) }));
      const still = faults.filter((fault) => isOpen(fault, own, { lines, changes, since }));
      if (still.length === 0) continue;
      found.push(
        `two branches of this plan were merged by line${inCommit(commit)}, which ${rows ? "came to something else than the two did" : "can't be right where they clash"}. ${still.map(({ what }) => what).join("; ")}.${wayOut(still, changes)}`
      );
    } catch (error) {
      // Git can't say, or a version is not a plan's file: no reason to refuse a plan. The landing reads the file that counts itself.
      logDebug(`The merge ${commit ?? "under way"} of ${file} was not checked: ${getErrorMessage(error)}`);
    }
  }
  return [...new Set(found)];
}
