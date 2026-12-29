/**
 * What the model's history around a branch says about a plan, read from git:
 *
 * - {@link planConflictsWithBase} (#2349): the base branch changed, since this branch left it, what a
 *   staged plan changes, so landing here leaves a conflict for the day the two meet.
 * - {@link mergedAfterLanding} (#2634): a merge brought model changes in after a plan landed, and some
 *   of the text it brought names an element the plan deleted.
 *
 * Both are evidence for the agent, never drift and never a refusal, and both are empty when git can't
 * say. Each reads only the model files it needs, and of those parses only the entries it has to
 * (parsing a large layer file takes most of a second), so project_status stays about as fast.
 */

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml from "yaml";
import type { Change, Changeset } from "./changeset.js";
import { fieldsOf, mergeStagedUpdate, sameField } from "./landing-merge.js";
import { layerEntryTexts } from "./layer-file-text.js";
import { typeToSnakeStem } from "./model.js";
import { relationshipKey } from "./model-merge.js";
import { baseRef, gitOut } from "./reconciliation.js";
import { canonicalStagedSnapshot } from "./staged-source-reference.js";

const MODEL_DIR = "documentation-robotics/model";
const RELATIONSHIPS_FILE = `${MODEL_DIR}/relationships.yaml`;

type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** git's output, or null when it failed; paths it prints and `<rev>:./<path>` are relative to `dir`. */
function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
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

/** A file's text at a commit, empty when it has none there. */
const textAt = (rootPath: string, ref: string, file: string): string => git(rootPath, ["show", `${ref}:./${file}`]) ?? "";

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
}

/** What the base branch did to one of the plan's changes, or undefined when the two merge. */
function conflictOf(change: Change, was: Entry | undefined, now: Entry | undefined): string | undefined {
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
  // What the landing's own field merge would refuse against their element, of the fields they changed
  const { conflicts } = mergeStagedUpdate(change.before, change.after, canonicalStagedSnapshot(change.after).data, now);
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
  if (!mergeBase) return undefined;
  const changed = changedModelFiles(rootPath, mergeBase, base);
  if (changed.length === 0) return undefined;

  const linkSources = new Set(
    changeset.changes.filter((change) => change.type.startsWith("relationship-")).map((change) => change.elementId.split("::")[0])
  );
  const read = new Map<string, { was: Map<string, string>; now: Map<string, string> }>();
  const sides = (file: string) => {
    let both = read.get(file);
    if (!both) {
      const texts = (ref: string) => {
        const text = textAt(rootPath, ref, file);
        return file === RELATIONSHIPS_FILE ? rowTexts(text, linkSources) : layerEntryTexts(text);
      };
      both = { was: texts(mergeBase), now: texts(base) };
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
  for (const change of changeset.changes) {
    const file = fileOf(change);
    if (!file) continue;
    const { was, now } = sides(file);
    const [old, theirs] = [was.get(change.elementId), now.get(change.elementId)];
    if (old === theirs) continue; // the base left it as it was
    const why = conflictOf(change, entryOf(old), entryOf(theirs));
    if (why) conflicts.set(change.elementId, why);
  }
  return conflicts.size > 0 ? { base, conflicts: [...conflicts].map(([id, why]) => ({ id, why })) } : undefined;
}

/** The warning changeset_commit_preview and project_status give for {@link planConflictsWithBase}. */
export function baseConflictsWarning({ base, conflicts }: BaseConflicts): string {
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
  /** What their text names that a plan deleted, and still does. */
  mentions: DeletedMention[];
}

/** The commit on this branch that landed the changeset, or null when it isn't committed. */
function landingCommit(rootPath: string, mergeBase: string, id: string): string | null {
  const metadata = `documentation-robotics/changesets/${id}/metadata.yaml`;
  return lines(git(rootPath, ["log", "-1", "--format=%H", "-G", "^status: committed", `${mergeBase}..HEAD`, "--", metadata]))[0] ?? null;
}

/** Lower case, with `-`, `_` and runs of space read as one space, as model_search matches names. */
const plain = (text: string): string => text.toLowerCase().replace(/[\s_-]+/g, " ");

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a text names a deleted element: its id as written, or its name as whole words. */
function namer(id: string, name: string | undefined): (text: string) => boolean {
  const byId = new RegExp(`(?<![a-z0-9.-])${escaped(id)}(?![a-z0-9-])`, "i");
  const byName = name && name.length >= 3 ? new RegExp(`(?<![a-z0-9])${escaped(plain(name))}(?![a-z0-9])`) : undefined;
  return (text) => byId.test(text) || (byName?.test(plain(text)) ?? false);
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

/** The elements a plan deleted and did not add again, with how a text names each. */
function deletedBy(changeset: Pick<Changeset, "changes">): Array<{ id: string; name?: string; names: (text: string) => boolean }> {
  const added = changeset.changes.filter((change) => change.type === "add");
  const addedIds = new Set(added.map((change) => change.elementId));
  // A name the plan adds again (a new type, a new layer) names the new element
  const addedNames = new Set(added.map((change) => plain(String((change.after as Entry | undefined)?.name ?? ""))));
  return changeset.changes
    .filter((change) => change.type === "delete" && !addedIds.has(change.elementId))
    .map((change) => {
      const was = (change.before as Entry | undefined)?.name;
      const name = typeof was === "string" && !addedNames.has(plain(was)) ? was : undefined;
      return { id: change.elementId, name, names: namer(change.elementId, name) };
    });
}

/**
 * For the plans this branch landed: the merges after each landing that brought model changes in, and
 * the text they brought that names an element the plan deleted and is still in the model. Undefined
 * when no merge changed the model after a landing.
 */
export async function mergedAfterLanding(
  rootPath: string,
  mergeBase: string,
  plans: ReadonlyArray<Pick<Changeset, "id" | "name" | "changes">>
): Promise<MergedAfterLanding | undefined> {
  const merged: string[] = [];
  const merges = new Set<string>();
  const mentions = new Map<string, DeletedMention>();
  for (const plan of plans) {
    const landed = plan.id ? landingCommit(rootPath, mergeBase, plan.id) : null;
    if (!landed) continue;
    const later = lines(git(rootPath, ["rev-list", "--merges", "--first-parent", `${landed}..HEAD`]))
      .map((commit) => ({ commit, files: changedModelFiles(rootPath, `${commit}^1`, commit) }))
      .filter(({ files }) => files.length > 0);
    if (later.length === 0) continue;
    merged.push(plan.name);
    const deleted = deletedBy(plan);
    for (const { commit, files } of later) {
      merges.add(commit.slice(0, 7));
      if (deleted.length === 0) continue;
      for (const file of files.filter((f) => f !== RELATIONSHIPS_FILE)) {
        const before = layerEntryTexts(textAt(rootPath, `${commit}^1`, file));
        let today: Map<string, string> | undefined;
        for (const [id, block] of layerEntryTexts(textAt(rootPath, commit, file))) {
          // Parsed only when the merge changed it and its text names one of them somewhere
          if (block === before.get(id)) continue;
          const candidates = deleted.filter((gone) => gone.id !== id && gone.names(block));
          if (candidates.length === 0) continue;
          today ??= layerEntryTexts(await readFile(path.join(rootPath, file), "utf-8").catch(() => ""));
          const old = textsOf(entryOf(before.get(id)));
          const current = textsOf(entryOf(today.get(id)));
          for (const [field, text] of textsOf(entryOf(block))) {
            for (const gone of candidates) {
              if (!gone.names(text) || gone.names(old.get(field) ?? "") || !gone.names(current.get(field) ?? "")) continue;
              mentions.set(`${id} ${field} ${gone.id}`, { id, field, deleted: gone.id });
            }
          }
        }
      }
    }
  }
  return merged.length > 0 ? { plans: merged, merges: [...merges], mentions: [...mentions.values()] } : undefined;
}

/** What project_status says for {@link mergedAfterLanding}: a sentence or two. */
export function mergedAfterLandingNote({ plans, merges, mentions }: MergedAfterLanding): string {
  const names = plans.map((name) => `"${name}"`).join(", ");
  const landing = `A merge (${merges.slice(0, 3).join(", ")}${merges.length > 3 ? ", …" : ""}) brought model changes in after ${names} landed, so the landing is not the last model change.`;
  if (mentions.length === 0) return `${landing} Nothing it brought names an element the landing deleted.`;
  const named = mentions.slice(0, 3).map((m) => `${m.id} (${m.field}) names ${m.deleted}`).join("; ");
  const rest = mentions.length > 3 ? ` and ${mentions.length - 3} more (changesets.landedOnBranch.mergedAfter)` : "";
  return `${landing} To check, text it brought that names an element the landing deleted: ${named}${rest}.`;
}
