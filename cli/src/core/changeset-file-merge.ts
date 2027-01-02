/**
 * Three-way merge of a staged changeset's `changes.yaml` and `unstaged.yaml`, as git's merge driver (#2851).
 *
 * Git's union merge keeps both branches' lines. A row that one branch took back then returns, and a row that names an id
 * lands on whichever element the other branch left there. Here the rows are chosen by what they do:
 * plan-merge.ts says what the two branches come to together, and for each id and each link the rows of the branch that changed
 * it are taken as they are. Where both did, one's edit is written into the other's rename. The rows chosen
 * are then read again, and if they don't come to what was worked out, that is a clash too: a merge that can't be shown to be right
 * is never written.
 *
 * Rows an older version of dr wrote don't say which element they are on. Where one branch changes which element is
 * at an id, the other does anything at that id, and such a row is among them, nothing can tell, so that is a clash.
 *
 * `unstaged.yaml` is a list of what was taken back. Both branches' entries are kept, and one that either removed is not.
 */

import path from "node:path";
import { type Change, dedupeTombstones, isLinkChange, type StagedChange } from "./changeset.js";
import { readChanges, readUnstaged, rowKey, sameRows } from "./changeset-rows.js";
import { stable } from "./field-values.js";
import { takeFields } from "./landing-merge.js";
import { changesToTakeBack } from "./landing-result.js";
import { rowOf } from "./link-ends.js";
import { isUnrecorded } from "./link-plan.js";
import { differingFields, homesOf, isLinkEdit, type MergedPlan, mergePlans, type PlanClash, type PlannedLink, type PlanReading, readPlan } from "./plan-merge.js";
import { stringifyEntries } from "./staged-changeset-storage.js";

export interface ChangesetFileInput {
  base: string;
  ours: string;
  theirs: string;
  /** The file's path in the repository. */
  path: string;
  /** What to call each side: a branch, or the commit a rebase is at. */
  labels?: { ours?: string; theirs?: string };
}

export interface ChangesetFileMerge {
  /** The merged file; with clashes, both sides' rows between conflict markers. */
  text: string;
  clashes: PlanClash[];
}

/** One version of the plan. */
type Rows = StagedChange[];
type Versions = Record<"base" | "ours" | "theirs", Rows>;
const VERSIONS = ["base", "ours", "theirs"] as const;

/** The versions with the record of each row, where an older version of dr dropped it on one branch and another version still has it. */
function withRecords(versions: Versions): Versions {
  const known = new Map<string, StagedChange>();
  for (const version of VERSIONS) for (const row of versions[version]) if (!isUnrecorded(row) && !known.has(rowKey(row))) known.set(rowKey(row), row);
  const restore = (row: StagedChange): StagedChange => {
    const was = isUnrecorded(row) ? known.get(rowKey(row)) : undefined;
    return was ? { ...row, ...(was.madeOn ? { madeOn: was.madeOn } : {}), ...(was.implied ? { implied: was.implied } : {}) } : row;
  };
  return { base: versions.base.map(restore), ours: versions.ours.map(restore), theirs: versions.theirs.map(restore) };
}

/** Two branches that each add the same element give it a stored id each: theirs is given ours, in every row that names it. */
function withSharedAdds(versions: Versions): Versions {
  const homes = homesOf(VERSIONS.map((version) => versions[version]));
  const [base, ours, theirs] = VERSIONS.map((version) => readPlan(versions[version], homes));
  const made = (reading: PlanReading) => [...reading.elements.values()].filter(({ id, home, at }) => !home && at.length === 1 && !base.elements.has(id));
  const same = made(theirs).flatMap((their) => {
    const our = made(ours).find(({ at }) => at[0] === their.at[0]);
    return our && our.id !== their.id && differingFields(our.left, their.left).length === 0 ? [[their.id, our.id] as const] : [];
  });
  if (same.length === 0) return versions;
  const renamed = same.reduce((text, [from, to]) => text.replaceAll(JSON.stringify(from), JSON.stringify(to)), JSON.stringify(versions.theirs));
  return { ...versions, theirs: JSON.parse(renamed) as Rows };
}

const namesIn = (change: Change): PlannedLink["name"] | undefined => {
  const row = rowOf(change);
  return row && { source: row.source, predicate: row.predicate, target: row.target };
};

/** The ids a row is about: an element's, or those of a link's ends. */
function idsOf(change: Change): string[] {
  const row = isLinkChange(change) ? rowOf(change) : undefined;
  return row ? [row.source, row.target] : [change.elementId];
}

/** Whether a row can change which element is at its id. */
const handsOn = (change: Change) => !isLinkChange(change) && (change.type !== "update" || !!change.madeOn?.path || change.before?.name !== change.after?.name);

/** The ids where a row with no record leaves open which element is meant, and both branches did something. */
function unclearIds(versions: Versions): string[] {
  const had = new Set(versions.base.map(rowKey));
  const changedIn = (rows: Rows): Rows => {
    const has = new Set(rows.map(rowKey));
    return [...rows.filter((row) => !had.has(rowKey(row))), ...versions.base.filter((row) => !has.has(rowKey(row)))];
  };
  const [ours, theirs] = [changedIn(versions.ours), changedIn(versions.theirs)];
  const all = [...versions.base, ...ours, ...theirs];
  const open = new Set(all.filter(isUnrecorded).flatMap(idsOf));
  const unclear = new Set<string>();
  for (const [one, other] of [[ours, theirs], [theirs, ours]]) {
    const touched = new Set(other.flatMap(idsOf));
    for (const change of one.filter(handsOn)) if (touched.has(change.elementId) && open.has(change.elementId)) unclear.add(change.elementId);
  }
  // Each added the same element there, and nothing else happened at the id.
  const alone = (rows: Rows, id: string) => {
    const own = rows.filter((row) => !isLinkChange(row) && row.elementId === id);
    return own.length === 1 && own[0].type === "add" && !own[0].madeOn?.path ? own[0] : undefined;
  };
  const fieldsOf = ({ after }: StagedChange) => new Map(Object.entries({ name: after?.name, description: after?.description, attributes: after?.attributes }));
  return [...unclear].filter((id) => {
    const [our, their] = [alone(ours, id), alone(theirs, id)];
    return !our || !their || versions.base.some((row) => idsOf(row).includes(id)) || differingFields(fieldsOf(our), fieldsOf(their)).length > 0;
  });
}

function groupBy(rows: Rows, keysOf: (row: StagedChange) => string | undefined): Map<string, Rows> {
  const groups = new Map<string, Rows>();
  for (const row of rows) {
    const key = keysOf(row);
    if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

/** The rows that do what `merged` says, each as the branch that staged it wrote it. */
function chooseRows(versions: Versions, merged: MergedPlan, homes: ReadonlyMap<string, string>): { row: StagedChange; isTheirs: boolean }[] {
  const readings = VERSIONS.map((version) => readPlan(versions[version], homes));
  const [base, ours, theirs] = readings;
  const chosen: { row: StagedChange; isTheirs: boolean }[] = [];
  const take = (rows: Rows, isTheirs: boolean) => chosen.push(...rows.map((row) => ({ row, isTheirs })));
  /** Takes the rows of the one branch that changed them; `isOurs` is asked where both did. */
  const choose = (key: string, groups: Map<string, Rows>[], isOurs: () => boolean): void => {
    const [b, o, t] = groups.map((group) => group.get(key) ?? []);
    const isTheirs = !sameRows(b, t) && !sameRows(o, t) && (sameRows(b, o) || !isOurs());
    take(isTheirs ? t : o, isTheirs);
  };

  const byId = VERSIONS.map((version) => groupBy(versions[version], (row) => (isLinkChange(row) ? undefined : row.elementId)));
  const there = (elements: Iterable<{ id: string; at: string[] }>, id: string) => [...elements].filter(({ at }) => at.includes(id)).map((element) => element.id).sort().join();
  const lives = (reading: PlanReading, id: string) => there(reading.elements.values(), id) || (homes.has(id) && !reading.elements.has(homes.get(id)!) ? homes.get(id)! : "");
  for (const id of new Set(byId.flatMap((group) => [...group.keys()]))) {
    choose(id, byId, () => {
      const meant = there(merged.elements.values(), id);
      const [b, o, t] = [base, ours, theirs].map((reading) => lives(reading, id));
      return o === meant && (t !== meant || o !== b || t === b);
    });
  }

  const byLink = VERSIONS.map((version, index) => groupBy(versions[version], (row) => readings[index].linkOf.get(row)));
  for (const key of new Set(byLink.flatMap((group) => [...group.keys()]))) choose(key, byLink, () => ours.links.get(key)?.left === merged.links.get(key));

  // What follows from a rename or a delete goes with the version that has it; it is never read as an edit.
  const others = VERSIONS.map((version) => versions[version].filter((row) => isLinkChange(row) && !isLinkEdit(row)));
  const [b, o, t] = others.map((rows) => new Set(rows.map(rowKey)));
  take(others[1].filter((row) => t.has(rowKey(row)) || !b.has(rowKey(row))), false);
  take(others[2].filter((row) => !o.has(rowKey(row)) && !b.has(rowKey(row))), true);

  return settleContent(chosen, merged, versions, homes);
}

/** The chosen rows with what the other branch edited of an element written into the row that places it. */
function settleContent(chosen: { row: StagedChange; isTheirs: boolean }[], merged: MergedPlan, versions: Versions, homes: ReadonlyMap<string, string>): { row: StagedChange; isTheirs: boolean }[] {
  const reading = readPlan(chosen.map(({ row }) => row), homes);
  const result = [...chosen];
  for (const element of merged.elements.values()) {
    const [path] = element.at;
    if (!path || element.at.length > 1) continue;
    const left = reading.elements.get(element.id)?.left ?? element.found;
    const fields = differingFields(left, element.left);
    if (fields.length === 0) continue;
    const index = result.map(({ row }) => row.elementId === path && (row.type === "add" || row.type === "update") && !!row.after).lastIndexOf(true);
    if (index >= 0) {
      const { row } = result[index];
      result[index] = { ...result[index], row: { ...row, after: takeFields(row.after!, element.left!, fields) } };
      continue;
    }
    for (const version of ["ours", "theirs"] as const) {
      const row = versions[version].filter((own) => own.elementId === path && own.type === "update").at(-1);
      if (!row) continue;
      // The other branch took back part of what this row does: that part is as the plan found it again.
      const own = readPlan(versions[version], homes).elements.get(element.id)?.left;
      result.push({ row: { ...row, after: takeFields(row.after!, element.left!, differingFields(own, element.left)) }, isTheirs: version === "theirs" });
      break;
    }
  }
  return result;
}

interface Unlike {
  about: string;
  ids: string[];
  link?: PlannedLink["name"];
}

/** Whether rows come to what was worked out; else what differs. */
function unlike(rows: Rows, merged: MergedPlan, homes: ReadonlyMap<string, string>): Unlike[] {
  const reading = readPlan(rows, homes);
  const wrong: Unlike[] = [];
  for (const id of new Set([...merged.elements.keys(), ...reading.elements.keys()])) {
    const [meant, got] = [merged.elements.get(id), reading.elements.get(id)];
    const at = got?.at ?? (meant?.home ? [meant.home] : []);
    const isSame = meant && stable([...meant.at].sort()) === stable([...at].sort()) && (at.length === 0 || differingFields(got ? got.left : meant.found, meant.left).length === 0);
    if (!isSame) wrong.push({ about: `"${(meant ?? got)!.name}" (${(meant ?? got)!.home ?? (meant ?? got)!.at[0] ?? id})`, ids: [...new Set([...(meant?.home ? [meant.home] : []), ...(meant?.at ?? []), ...(got?.at ?? [])])] });
  }
  for (const key of new Set([...merged.links.keys(), ...reading.links.keys()])) {
    const got = reading.links.get(key);
    if (got?.left === merged.links.get(key)) continue;
    const [source, predicate, target] = got ? [got.name.source, got.predicate, got.name.target] : key.split("\u0000");
    wrong.push({ about: `the link ${source} ${predicate} ${target}`, ids: [source, target], ...(got ? { link: got.name } : {}) });
  }
  return wrong;
}

/**
 * The merged rows in order: ours keep their numbers, and a row that is only theirs gets one that neither side used. So does a
 * row that stands though the other branch took it back: a load drops it by its number, which that branch's tombstone names. What
 * a side staged after a row with a new number gets one too, so that it stays after.
 */
function numbered(chosen: { row: StagedChange; isTheirs: boolean }[], versions: Versions): Rows {
  const was = new Map(versions.base.map((row) => [row.sequenceNumber, row]));
  const taken = new Set(chosen.filter(({ isTheirs }) => !isTheirs).map(({ row }) => row.sequenceNumber));
  const last = lastNumber({ ...versions, theirs: [] });
  let next = lastNumber(versions) + 1;
  const isMoved = { ours: false, theirs: false };
  const inOrder = [...chosen].sort((a, b) => a.row.sequenceNumber - b.row.sequenceNumber);
  const rows = inOrder.map(({ row, isTheirs }) => {
    const [side, other] = isTheirs ? (["theirs", "ours"] as const) : (["ours", "theirs"] as const);
    const number = row.sequenceNumber;
    const isIt = (own: StagedChange | undefined) => own?.sequenceNumber === number && own.elementId === row.elementId && own.type === row.type;
    const isShared = isIt(was.get(number));
    const isTakenBack = isShared && !versions[other].some(isIt);
    // Theirs keeps its place where it rewrote a row of the version both started from, or comes after all of ours.
    const keeps = !isTheirs || (isShared && !taken.has(number)) || number > last;
    if (isMoved[side] || isTakenBack || !keeps) {
      isMoved[side] = true;
      return { ...row, sequenceNumber: next++ };
    }
    taken.add(number);
    return row;
  });
  return rows.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
}

const lastNumber = (versions: Versions) => Math.max(-1, ...VERSIONS.flatMap((version) => versions[version].map(({ sequenceNumber }) => sequenceNumber)));

/** Merges the rows of three versions of a plan. `rows` is there only where nothing clashes. */
export function mergeChanges(read: Versions): { rows?: Rows; clashes: PlanClash[] } {
  const versions = withSharedAdds(withRecords(read));
  const homes = homesOf(VERSIONS.map((version) => versions[version]));
  const merged = mergePlans(versions, homes);
  const clashes = [...merged.clashes];
  const both = "changes it, or which element is there";
  const sides = (ids: string[], link?: PlannedLink["name"]): Pick<PlanClash, "ours" | "theirs"> => {
    const isStaged = (rows: Rows) => !!link && rows.some((row) => isLinkChange(row) && stable(namesIn(row)) === stable(link));
    const staged = (rows: Rows) => changesToTakeBack(ids, rows, isStaged(rows) ? [link!] : []);
    return { ours: { does: both, unstage: staged(versions.ours) }, theirs: { does: both, unstage: staged(versions.theirs) } };
  };
  const isNamed = (ids: string[]) => clashes.some((clash) => ids.some((id) => clash.ids.includes(id)));
  const nameAt = (id: string) => versions.ours.concat(versions.theirs).find((row) => row.elementId === id && !isLinkChange(row));
  for (const id of unclearIds(versions)) {
    if (isNamed([id])) continue;
    const row = nameAt(id);
    const names = [...new Set([...versions.ours, ...versions.theirs].filter((own) => own.elementId === id && !isLinkChange(own)).flatMap((own) => [own.before?.name, own.after?.name]).filter(Boolean))];
    clashes.push({ about: `${names.map((name) => `"${name}"`).join(" and ") || (row?.elementId ?? id)}, each at ${id} on one branch or before: an older version of dr wrote part of the plan and left out which one its changes are on`, ids: [id], ...sides([id]) });
  }
  if (clashes.length > 0) return { clashes };
  const rows = numbered(chooseRows(versions, merged, homes), versions);
  const wrong = unlike(rows, merged, homes);
  if (wrong.length === 0) return { rows, clashes };
  return { clashes: wrong.map(({ about, ids, link }) => ({ about, ids, ...sides(ids, link) })) };
}

/** Both sides' rows between conflict markers, the rows the two share before them. Each has a number nothing else had: a change taken back on the other branch is dropped by its number. */
function withMarkers(versions: Versions, note: string[], labels: ChangesetFileInput["labels"]): string {
  const theirs = new Set(versions.theirs.map(rowKey));
  const ours = new Set(versions.ours.map(rowKey));
  const first = lastNumber(versions) + 1;
  const block = (rows: Rows) => stringifyEntries(rows.map((row, index) => ({ ...row, sequenceNumber: first + index })));
  const label = (side: "ours" | "theirs") => (labels?.[side] ? `${side} (${labels[side]})` : side);
  return [
    stringifyEntries(versions.ours.filter((row) => theirs.has(rowKey(row)))),
    `<<<<<<< ${label("ours")}\n`,
    ...note.map((line) => `# ${line}\n`),
    block(versions.ours.filter((row) => !theirs.has(rowKey(row)))),
    "=======\n",
    block(versions.theirs.filter((row) => !ours.has(rowKey(row)))),
    `>>>>>>> ${label("theirs")}\n`,
  ].join("");
}

/** What the two sides did and how to go on, for the terminal and for the file. */
export function describeClashes(clashes: ReadonlyArray<PlanClash>, file: string, labels: ChangesetFileInput["labels"] = {}): string[] {
  const changeset = path.basename(path.dirname(file));
  const called = (side: "ours" | "theirs") => (labels[side] ? `${side} (${labels[side]})` : side);
  const undo = (side: "ours" | "theirs") => {
    const changes = [...new Map(clashes.flatMap((clash) => clash[side].unstage).map((change) => [stable(change), change])).values()];
    const isWhole = clashes.every((clash) => clash[side].unstage.length > 0);
    return isWhole ? [`  on ${called(side)}: changeset_unstage ${JSON.stringify({ changeset, changes })}`] : [];
  };
  const calls = [...undo("ours"), ...undo("theirs")];
  return [
    ...clashes.map(({ about, ours, theirs }) => `${about}: ${called("ours")} ${ours.does}; ${called("theirs")} ${theirs.does}`),
    "To settle it, abort (git merge --abort, git rebase --abort or git cherry-pick --abort), take one branch's side back, commit and merge again:",
    ...(calls.length > 0 ? calls : ["  on either branch: changeset_unstage what is named above"]),
    "Then stage again what is still to do. Or keep one side whole: everything the other branch did to this plan is then gone.",
  ];
}

const readVersions = (input: ChangesetFileInput): Versions => ({ base: readChanges(input.base, `base ${input.path}`), ours: readChanges(input.ours, `ours ${input.path}`), theirs: readChanges(input.theirs, `theirs ${input.path}`) });

/** Merges one of a changeset's files. Throws where a version can't be read. */
export function mergeChangesetFile(input: ChangesetFileInput): ChangesetFileMerge {
  if (path.basename(input.path) === "unstaged.yaml") return { text: mergeUnstaged(input), clashes: [] };
  const versions = readVersions(input);
  const { rows, clashes } = mergeChanges(versions);
  if (rows) return { text: stringifyEntries(rows), clashes };
  return { text: withMarkers(versions, describeClashes(clashes, input.path, input.labels), input.labels), clashes };
}

function mergeUnstaged(input: ChangesetFileInput): string {
  const [base, ours, theirs] = (["base", "ours", "theirs"] as const).map((side) => readUnstaged(input[side], `${side} ${input.path}`));
  const [had, our, their] = [base, ours, theirs].map((entries) => new Set(entries.map(stable)));
  return stringifyEntries(dedupeTombstones([...ours.filter((entry) => their.has(stable(entry)) || !had.has(stable(entry))), ...theirs.filter((entry) => !our.has(stable(entry)) && !had.has(stable(entry)))]));
}
