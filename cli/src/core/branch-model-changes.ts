/**
 * What the model's history around a branch says about a plan, read from git:
 *
 * - {@link planConflictsWithBase} (#2349): the base branch changed, since this branch left it, what a
 *   staged plan changes, so landing here leaves a conflict for the day the two meet.
 * - {@link mergedAfterLanding} (#2634): a merge brought model changes in after a plan landed, and some
 *   of the text it brought names an element the plan deleted.
 *
 * Both are evidence for the agent, never drift and never a refusal. A base branch with no merge base
 * to compare from is said, so silence there doesn't read as "no conflict". Each reads only the model
 * files it needs, and of those parses only the entries it has to (parsing a large layer file takes
 * most of a second), so project_status stays about as fast.
 */

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml from "yaml";
import type { Change, Changeset } from "./changeset.js";
import { asItLands, fieldsOf, mergeStagedUpdate, recordedBefore, sameField } from "./landing-merge.js";
import { landingFileNames } from "./landings.js";
import { layerEntryTexts } from "./layer-file-text.js";
import { CANONICAL_LAYER_NAMES } from "./layers.js";
import { typeToSnakeStem } from "./model.js";
import { relationshipKey } from "./model-merge.js";
import { baseRef, gitOut } from "./reconciliation.js";
import { foldStackedUpdates } from "./staged-snapshot-fold.js";

const MODEL_DIR = "documentation-robotics/model";
const RELATIONSHIPS_FILE = `${MODEL_DIR}/relationships.yaml`;

type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** git's output, or null when it failed; paths it prints and `<rev>:./<path>` are relative to `dir`. */
function git(dir: string, args: string[]): string | null {
  // showSignature would print the signature check among what is read
  const r = spawnSync("git", ["-c", "core.quotePath=false", "-c", "log.showSignature=false", ...args], {
    cwd: dir,
    stdio: "pipe",
    encoding: "utf-8",
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout : null;
}

const lines = (text: string | null): string[] => (text ?? "").split("\n").filter(Boolean);

/** A layer file or relationships.yaml: the files that hold elements and links, not the manifest or a landing record. */
function isModelContent(file: string): boolean {
  return file === RELATIONSHIPS_FILE || /\/\d{2}_[^/]+\/[^/]+\.ya?ml$/.test(file);
}

function changedModelFiles(rootPath: string, from: string, to: string): string[] {
  return lines(git(rootPath, ["diff", "--name-only", "--no-renames", "--relative", from, to, "--", MODEL_DIR])).filter(isModelContent);
}

function parsed(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return yaml.parse(text);
  } catch {
    return undefined;
  }
}

/** A file's text at a commit: empty when it has none there, null when git couldn't say. */
function textAt(rootPath: string, ref: string, file: string): string | null {
  const text = git(rootPath, ["show", `${ref}:./${file}`]);
  if (text !== null) return text;
  return git(rootPath, ["ls-tree", "--name-only", ref, "--", file]) === "" ? "" : null;
}

/** The element a layer file's entry holds, or the row a block of relationships.yaml holds. */
function entryOf(block: string | undefined): Entry | undefined {
  const value = block === undefined ? undefined : parsed(block);
  const entry = Array.isArray(value) ? value[0] : isEntry(value) ? Object.values(value)[0] : undefined;
  return isEntry(entry) ? entry : undefined;
}

/** relationships.yaml's rows from one of `sources`, each one's text by `source::predicate::target`. */
function rowTexts(text: string, sources: ReadonlySet<string>): Map<string, string> {
  const rows = new Map<string, string>();
  for (const block of text.split(/^(?=- )/m)) {
    const source = /^(?:- | {2})source: *(.+?) *$/m.exec(block)?.[1];
    if (!source || !sources.has(source)) continue;
    const row = entryOf(block);
    if (row) rows.set(relationshipKey(row as { source: string; predicate: string; target: string }), block.trimEnd());
  }
  return rows;
}

/** Whether two records of an element differ in any field a landing merges. */
function differs(a: Entry, b: Entry): boolean {
  const before = fieldsOf(a);
  const after = fieldsOf(b);
  return [...new Set([...before.keys(), ...after.keys()])].some((name) => !sameField(before.get(name), after.get(name)));
}

// ---------------------------------------------------------------------------
// The base branch against a staged plan
// ---------------------------------------------------------------------------

export interface BaseConflicts {
  /** The base branch the plan was read against. */
  base: string;
  /** Each element or link both changed, with what happened to it. */
  conflicts: Array<{ id: string; why: string }>;
  /** git found no commit the branch and the base share (a shallow clone), so nothing was compared. */
  noMergeBase?: true;
}

/** What the base branch did to one of the plan's changes, or undefined when the two merge. */
function conflictOf(change: Change, was: Entry | undefined, now: Entry | undefined, plan: ReadonlyArray<Change>): string | undefined {
  const link = change.type.startsWith("relationship-");
  if (change.type === "add" || change.type === "relationship-add") {
    if (was || !now || !isEntry(change.after)) return undefined;
    // Two adds of one element differ in their ids even when they read alike; two adds of one link merge when its properties match
    if (link && isDeepStrictEqual(now.properties ?? {}, change.after.properties ?? {})) return undefined;
    return "added there too, differently";
  }
  if (!was) return undefined;
  if (change.type === "delete" || change.type === "relationship-delete") {
    const edited = now && (link ? !isDeepStrictEqual(was, now) : differs(was, now));
    return edited ? "edited there, and the plan deletes it" : undefined;
  }
  if (!now) return "removed there";
  if (!isEntry(change.before) || !isEntry(change.after)) return undefined;
  // git's merge knows nothing of the replacement: where the values differ it conflicts, and where they
  // don't it puts their edit on the element that took the id (#2775)
  const lands = asItLands(change, now, plan);
  if (lands.renamedFrom) {
    return differs(was, now) ? "edited there, and the plan gives its id to another element" : undefined;
  }
  // What the landing's own field merge would refuse against their element, of the fields they changed
  const { conflicts } = mergeStagedUpdate(recordedBefore(lands), lands.after!, now);
  const theirs = fieldsOf(now);
  const old = fieldsOf(was);
  const both = conflicts.filter((field) => !sameField(old.get(field), theirs.get(field)));
  return both.length > 0 ? `both changed ${both.map((field) => `'${field}'`).join(", ")}` : undefined;
}

/**
 * What the base branch changed, since this branch left it, that the staged plan changes too, in a way
 * git will conflict on (the model merge driver merges everything else by element, a relayout
 * included). Undefined when there is none.
 */
export function planConflictsWithBase(rootPath: string, changeset: Pick<Changeset, "changes">): BaseConflicts | undefined {
  if (changeset.changes.length === 0) return undefined;
  const base = baseRef(rootPath);
  if (!base) return undefined;
  const mergeBase = gitOut(rootPath, ["merge-base", "HEAD", base]);
  if (!mergeBase) return { base, conflicts: [], noMergeBase: true };
  const changed = changedModelFiles(rootPath, mergeBase, base);
  if (changed.length === 0) return undefined;

  const linkSources = new Set(
    changeset.changes.filter((change) => change.type.startsWith("relationship-")).map((change) => change.elementId.split("::")[0])
  );
  type Sides = { was: Map<string, string>; now: Map<string, string> } | null;
  const read = new Map<string, Sides>();
  const sides = (file: string): Sides => {
    let both = read.get(file);
    if (both === undefined) {
      const texts = (ref: string) => {
        const text = textAt(rootPath, ref, file);
        if (text === null) return null;
        return file === RELATIONSHIPS_FILE ? rowTexts(text, linkSources) : layerEntryTexts(text);
      };
      const [was, now] = [texts(mergeBase), texts(base)];
      // A side git couldn't read is not an empty one: nothing is said about the file
      both = was && now ? { was, now } : null;
      read.set(file, both);
    }
    return both;
  };
  const fileOf = (change: Change): string | undefined => {
    if (change.type.startsWith("relationship-")) return changed.find((file) => file === RELATIONSHIPS_FILE);
    const type = change.elementId.split(".")[1];
    if (!type) return undefined;
    const tail = `_${change.layerName}/${typeToSnakeStem(`${change.layerName}.${type}`, type)}.yaml`;
    return changed.find((file) => file.endsWith(tail));
  };

  const conflicts = new Map<string, string>();
  for (const change of foldStackedUpdates(changeset.changes)) {
    const file = fileOf(change);
    const both = file ? sides(file) : null;
    if (!both) continue;
    const [old, theirs] = [both.was.get(change.elementId), both.now.get(change.elementId)];
    if (old === theirs) continue; // the base left it as it was
    const why = conflictOf(change, entryOf(old), entryOf(theirs), changeset.changes);
    if (why) conflicts.set(change.elementId, why);
  }
  return conflicts.size > 0 ? { base, conflicts: [...conflicts].map(([id, why]) => ({ id, why })) } : undefined;
}

/** The warning changeset_commit_preview and project_status give for {@link planConflictsWithBase}. */
export function baseConflictsWarning({ base, conflicts, noMergeBase }: BaseConflicts): string {
  if (noMergeBase) {
    return `Can't tell whether ${base} changed what this plan changes: git finds no commit this branch shares with it (a shallow clone?).`;
  }
  const named = conflicts.slice(0, 3).map(({ id, why }) => `${id} (${why})`).join("; ");
  const rest = conflicts.length > 3 ? ` and ${conflicts.length - 3} more` : "";
  return (
    `${base} changed what this plan changes since this branch left it, so they will conflict: ${named}${rest}. ` +
    `Merge ${base} into the branch before landing, and bring the plan's changes to those up to date.`
  );
}

// ---------------------------------------------------------------------------
// Merges after a landing
// ---------------------------------------------------------------------------

export interface DeletedMention {
  /** The element a merge brought the text in on. */
  id: string;
  /** Where in it: name, description or attributes.<name>. */
  field: string;
  /** The element the text names, which the plan deleted. */
  deleted: string;
}

export interface MergedAfterLanding {
  /** The plans a merge brought model changes in after, by name. */
  plans: string[];
  /** Those merge commits, short. */
  merges: string[];
  /** Whether one of those merges has no later landing on the branch: then a landing isn't the last model change. */
  lastChange: boolean;
  /** How many elements those plans deleted and the model still lacks: what the text was read for. */
  deleted: number;
  /** What their text names that a plan deleted, and still does. */
  mentions: DeletedMention[];
}

/** The commit on this branch that landed each changeset, by changeset id: one walk for them all. */
function landingCommits(rootPath: string, mergeBase: string): Map<string, string> {
  const commits = new Map<string, string>();
  const log = git(rootPath, [
    "log", "--format=%x00%H", "-G", "^status: committed", "--name-only", "--relative", `${mergeBase}..HEAD`,
    "--", "documentation-robotics/changesets/*/metadata.yaml",
  ]);
  // Newest first: the first commit seen for a changeset is the one that last landed it
  for (const record of (log ?? "").split("\0")) {
    const [commit, ...files] = lines(record);
    for (const file of files) {
      const id = file.split("/")[2];
      if (!commits.has(id)) commits.set(id, commit);
    }
  }
  return commits;
}

/**
 * The branch's commits since its base, read once so that what came before what is asked without
 * running git again: its merges along the first-parent line, oldest first, and each commit's parents,
 * parents before children.
 */
function branchHistory(rootPath: string, mergeBase: string) {
  const parents = new Map<string, string[]>();
  for (const line of lines(git(rootPath, ["rev-list", "--parents", "--topo-order", "--reverse", `${mergeBase}..HEAD`]))) {
    const [commit, ...of] = line.split(" ");
    parents.set(commit, of);
  }
  const merges: string[] = [];
  for (let at = git(rootPath, ["rev-parse", "HEAD"])?.trim(); at && parents.has(at); at = parents.get(at)![0]) {
    if (parents.get(at)!.length > 1) merges.unshift(at);
  }
  return { parents, merges };
}

/**
 * The first-parent merges after a landing: those whose first parent already held it, oldest first.
 * The merge that brought the landing itself into this branch is not one.
 */
function mergesSince({ parents, merges }: ReturnType<typeof branchHistory>, landed: string): string[] {
  const holds = new Set([landed]);
  for (const [commit, of] of parents) if (of.some((parent) => holds.has(parent))) holds.add(commit);
  return merges.filter((merge) => holds.has(parents.get(merge)![0]));
}

/**
 * Whether a plan was landed on top of this merge: a landing record the merge doesn't hold, stamped no
 * earlier than it. Read from the records, committed or not, since a reland leaves the changeset's own
 * status as it was. The merge's author time is the one a rebase keeps.
 */
function landedOnTop(rootPath: string, records: ReadonlySet<string>, merge: string): boolean {
  const at = Number(git(rootPath, ["show", "-s", "--format=%at", merge]));
  const stamp = new Date(at * 1000).toISOString().replace(/[^0-9A-Za-z]/g, "");
  const held = new Set(lines(git(rootPath, ["ls-tree", "-r", "--name-only", merge, "--", `${MODEL_DIR}/landings`])).map((file) => path.basename(file)));
  return [...records].some((record) => record >= stamp && !held.has(record));
}

/** Lower case, with `-`, `_` and runs of space read as one space, as model_search matches names. */
const plain = (text: string): string => text.toLowerCase().replace(/[\s_-]+/g, " ");

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A text as the matching reads it, made once however many names it is read for. */
interface Read {
  lower: string;
  plain: string;
}

const readAs = (text: string): Read => ({ lower: text.toLowerCase(), plain: plain(text) });

/** Whether a text names a deleted element: its id, or its name as whole words. */
function namer(id: string, name: string | undefined): (text: Read) => boolean {
  const lowerId = id.toLowerCase();
  const byId = new RegExp(`(?<![a-z0-9.-])${escaped(lowerId)}(?![a-z0-9-])`);
  const plainName = name && name.length >= 3 ? plain(name) : undefined;
  const byName = plainName ? new RegExp(`(?<![a-z0-9])${escaped(plainName)}(?![a-z0-9])`) : undefined;
  // A substring test first: it rules out nearly every pair, and costs far less than the pattern
  return (text) =>
    (text.lower.includes(lowerId) && byId.test(text.lower)) ||
    (byName !== undefined && text.plain.includes(plainName!) && byName.test(text.plain));
}

/** An element's text by field: its name, description and attribute values. */
function textsOf(entry: Entry | undefined): Map<string, string> {
  const texts = new Map<string, string>();
  if (!entry) return texts;
  const add = (field: string, value: unknown) => {
    if (value !== undefined && value !== null) texts.set(field, typeof value === "string" ? value : JSON.stringify(value));
  };
  add("name", entry.name);
  add("description", entry.description);
  for (const [name, value] of Object.entries(isEntry(entry.attributes) ? entry.attributes : {})) add(`attributes.${name}`, value);
  return texts;
}

interface Deleted {
  id: string;
  names: (text: Read) => boolean;
}

/** The elements a plan deleted and did not add again, with how a text names each. */
function deletedBy(changeset: Pick<Changeset, "changes">): Deleted[] {
  const added = changeset.changes.filter((change) => change.type === "add");
  const addedIds = new Set(added.map((change) => change.elementId));
  // A name the plan adds again (a new type, a new layer) names the new element
  const addedNames = new Set(added.map((change) => plain(String((change.after as Entry | undefined)?.name ?? ""))));
  return changeset.changes
    .filter((change) => change.type === "delete" && !addedIds.has(change.elementId))
    .map((change) => {
      const was = (change.before as Entry | undefined)?.name;
      const name = typeof was === "string" && !addedNames.has(plain(was)) ? was : undefined;
      return { id: change.elementId, names: namer(change.elementId, name) };
    });
}

/** An element's entry in the working tree's layer file, read once per file. */
function workingEntries(rootPath: string) {
  const read = new Map<string, Promise<Map<string, string>>>();
  return (file: string): Promise<Map<string, string>> => {
    let entries = read.get(file);
    if (!entries) {
      entries = readFile(path.join(rootPath, file), "utf-8").then(layerEntryTexts, () => new Map<string, string>());
      read.set(file, entries);
    }
    return entries;
  };
}

/** The layer file that would hold an element of this id, or undefined for an id that names no layer and type. */
function layerFileOf(id: string): string | undefined {
  const [layer, type] = id.split(".");
  const order = CANONICAL_LAYER_NAMES.indexOf(layer as (typeof CANONICAL_LAYER_NAMES)[number]);
  if (order < 0 || !type) return undefined;
  return `${MODEL_DIR}/${String(order + 1).padStart(2, "0")}_${layer}/${typeToSnakeStem(`${layer}.${type}`, type)}.yaml`;
}

/**
 * The text the merges brought that names a deleted element and is still in the model, with how many
 * deleted elements it was read for. The model as it is now is read first: only for an entry that
 * names one of them is a merge's own text read.
 */
async function mentionsBrought(
  rootPath: string,
  deleted: ReadonlyArray<Deleted & { after: ReadonlySet<string> }>,
  changedBy: ReadonlyMap<string, string[]>
): Promise<{ deleted: number; found: Array<DeletedMention & { merge: string }> }> {
  const today = workingEntries(rootPath);
  // An element the model holds again (a later plan added it back) is not a deleted one
  const gone: Array<Deleted & { after: ReadonlySet<string> }> = [];
  for (const one of deleted) {
    const file = layerFileOf(one.id);
    if (!file || !(await today(file)).has(one.id)) gone.push(one);
  }
  const count = new Set(gone.map((one) => one.id)).size;
  if (count === 0) return { deleted: 0, found: [] };

  const found: Array<DeletedMention & { merge: string }> = [];
  const files = new Set([...changedBy.values()].flat().filter((file) => file !== RELATIONSHIPS_FILE));
  for (const file of files) {
    const naming: Array<{ id: string; block: string; named: typeof gone }> = [];
    for (const [id, block] of await today(file)) {
      const read = readAs(block);
      const named = gone.filter((one) => one.id !== id && one.names(read));
      if (named.length > 0) naming.push({ id, block, named });
    }
    if (naming.length === 0) continue;
    for (const [merge, changed] of changedBy) {
      // Only a merge that came after the landing of something one of these entries names
      if (!changed.includes(file) || !naming.some(({ named }) => named.some((one) => one.after.has(merge)))) continue;
      const [was, is] = [textAt(rootPath, `${merge}^1`, file), textAt(rootPath, merge, file)];
      // A side git couldn't read would make everything in the other look new
      if (was === null || is === null) continue;
      const [before, brought] = [layerEntryTexts(was), layerEntryTexts(is)];
      for (const { id, block, named } of naming) {
        if (brought.get(id) === before.get(id)) continue;
        const old = textsOf(entryOf(before.get(id)));
        const current = textsOf(entryOf(block));
        for (const [field, text] of textsOf(entryOf(brought.get(id)))) {
          const [came, had, now] = [readAs(text), readAs(old.get(field) ?? ""), readAs(current.get(field) ?? "")];
          for (const one of named) {
            if (!one.after.has(merge) || !one.names(came) || one.names(had) || !one.names(now)) continue;
            found.push({ id, field, deleted: one.id, merge });
          }
        }
      }
    }
  }
  return { deleted: count, found };
}

/**
 * For the plans this branch landed: the merges after each landing that brought model changes in, and
 * the text they brought that names an element the plan deleted and is still in the model. A merge a
 * later landing follows is named only for such text. Undefined when there is nothing to say.
 */
export async function mergedAfterLanding(
  rootPath: string,
  mergeBase: string,
  plans: ReadonlyArray<Pick<Changeset, "id" | "name" | "changes">>
): Promise<MergedAfterLanding | undefined> {
  const commits = landingCommits(rootPath, mergeBase);
  if (commits.size === 0) return undefined;
  const history = branchHistory(rootPath, mergeBase);
  if (history.merges.length === 0) return undefined;
  const landings = plans.flatMap((plan) => {
    const commit = plan.id ? commits.get(plan.id) : undefined;
    return commit ? [{ plan, after: mergesSince(history, commit) }] : [];
  });
  /** Each merge after a landing that changed the model, with the files it changed, oldest first. */
  const changedBy = new Map<string, string[]>();
  for (const merge of new Set(landings.flatMap((landing) => landing.after))) {
    const files = changedModelFiles(rootPath, `${merge}^1`, merge);
    if (files.length > 0) changedBy.set(merge, files);
  }
  if (changedBy.size === 0) return undefined;

  const deleted = landings.flatMap((landing) => {
    const after = new Set(landing.after.filter((merge) => changedBy.has(merge)));
    return after.size > 0 ? deletedBy(landing.plan).map((one) => ({ ...one, after })) : [];
  });
  const read = await mentionsBrought(rootPath, deleted, changedBy);
  const found = read.found;
  // A landing made on top of a merge is the later model change
  const records = await landingFileNames(rootPath);
  const followed = new Set([...changedBy.keys()].filter((merge) => landedOnTop(rootPath, records, merge)));
  const reported = [...changedBy.keys()].filter((merge) => !followed.has(merge) || found.some((mention) => mention.merge === merge));
  if (reported.length === 0) return undefined;

  const mentions = new Map(found.map(({ id, field, deleted }) => [`${id} ${field} ${deleted}`, { id, field, deleted }]));
  return {
    plans: landings.filter((landing) => landing.after.some((merge) => reported.includes(merge))).map((landing) => landing.plan.name),
    merges: reported.map((merge) => merge.slice(0, 7)),
    lastChange: reported.some((merge) => !followed.has(merge)),
    deleted: read.deleted,
    mentions: [...mentions.values()],
  };
}

/** What project_status says for {@link mergedAfterLanding}: a sentence or two. */
export function mergedAfterLandingNote({ plans, merges, lastChange, deleted, mentions }: MergedAfterLanding): string {
  const names = plans.map((name) => `"${name}"`).join(", ");
  const landing =
    `A merge (${merges.slice(0, 3).join(", ")}${merges.length > 3 ? ", …" : ""}) brought model changes in after ${names} landed` +
    `${lastChange ? ", so the landing is not the last model change" : ""}.`;
  if (mentions.length === 0) {
    // Only the id and the name are matched: saying "nothing names it" would be more than was read
    return deleted === 0
      ? landing
      : `${landing} None of the text it brought still holds the id or name of an element the landing deleted; text that means one in other words is not matched.`;
  }
  const named = mentions.slice(0, 3).map((m) => `${m.id} (${m.field}) names ${m.deleted}`).join("; ");
  const rest = mentions.length > 3 ? ` and ${mentions.length - 3} more (changesets.landedOnBranch.mergedAfter)` : "";
  return `${landing} To check, text it brought that names an element the landing deleted: ${named}${rest}.`;
}
