/**
 * StagedChangesetStorage - Handles YAML-based storage for staged changesets
 *
 * Manages the new storage structure:
 * documentation-robotics/changesets/{changeset-id}/
 * ├── metadata.yaml       # Name, description, dates, status, base snapshot, origin, purpose
 * ├── changes.yaml        # Delta-only change records, one entry per line (merged by git's union rule)
 * ├── unstaged.yaml       # Optional: tombstones of unstaged changes (also union-merged)
 * └── review.yaml         # Optional: the reviewer's per-change verdicts (see changeset-review.ts)
 *
 * A folder appears and goes in one step (#2791): a new one is written as a hidden
 * `.new-…` folder beside the others and renamed into place, and a deleted one is renamed to
 * `.removed-…` first. So a folder that holds a changeset's files without its two required ones is
 * damaged, not one another call is writing; one that holds no file of a changeset's own is what a
 * checkout left behind, and no changeset (#2773).
 */

import { createHash } from "crypto";
import { readFile, readdir, rename, rm, stat, writeFile } from "fs/promises";
import { atomicWrite, fileExists, ensureDir } from "../utils/file-io.js";
import { FileLock } from "../utils/file-lock.js";
import { ChangesetClosedToWritesError, changesetNotStagedError, refuseDeleteWhileLanding, refuseWhileLanding } from "./changeset-write-refusal.js";
import { recordChangesetWrite } from "./changeset-write-activity.js";
import path from "path";
import yaml from "yaml";
import ansis from "ansis";
import type { Change, StagedChangesetData, StagedChange, UnstagedChange, LandedPart } from "./changeset.js";
import {
  Changeset,
  compactChange,
  dedupeTombstones,
  dropUnstagedChanges,
  nextSequenceNumber,
  renumberDuplicateSequences,
  withSequenceNumbers,
} from "./changeset.js";
import { getErrorMessage } from "../utils/errors.js";
import type { ChangesetOrigin, ChangesetReview, ReviewDecision } from "./changeset-review.js";
import { REVIEW_FILE, readOrigin, readReview, withLastReviewed } from "./changeset-review.js";
import { trackModelWrite } from "./model-write-tracker.js";
import { stringifyDrYaml } from "./dr-yaml.js";
import { foldStacked, foldUpdate, type SnapshotUpdate } from "./staged-snapshot-fold.js";
import { asItLands, asStaged, withUsableBefore, type RebasedField } from "./landing-merge.js";
import type { PurposeDeclaration } from "./changeset-purpose.js";
import { purposeFields, readPurpose } from "./changeset-purpose.js";
import { releaseEmptyPlanIgnore } from "./changeset-base-index-ignore.js";
import { ensureMergeRulesForWrite } from "./git-attributes.js";
import { dropLandedChanges, hasRecordFile, landedChangeHash, landedRevision, readLandedRecords, writeLandedRecord, changeContent } from "./landed-part-records.js";

/**
 * Whether a directory under changesets/ is a changeset's folder: not a FileLock's `<id>.lock`, nor
 * a hidden one a changeset is being written in or removed from. A changeset id has no dot, so no
 * changeset is left out (#2791).
 */
export function isChangesetFolder(name: string): boolean {
  return !name.startsWith(".") && !name.endsWith(".lock");
}

/** Tells apart the hidden folders one process makes for one changeset. */
let hiddenSequence = 0;

/** A file's text, or undefined when it is not there (a revert removes side files while others read). */
async function readIfThere(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * How many unstaged changes a changeset keeps as tombstones. Older ones are dropped (and
 * `unstagedPrunedThrough` records how far), so a delta reaching back past them says it is
 * approximate.
 */
export const MAX_UNSTAGED_TOMBSTONES = 200;

/**
 * A changeset file's YAML, in dr's layout (see dr-yaml.ts), with the string values a YAML 1.1
 * reader would take for booleans written quoted: an enum value such as `off` or `on` stays a string
 * for every reader, not only for this one (YAML 1.2, where they are strings unquoted). Keys are
 * left as they are.
 */
export function stringifyStaged(value: unknown): string {
  return stringifyDrYaml(value, { quoteYaml11Booleans: true });
}

/**
 * A list of entries as the text of changes.yaml or unstaged.yaml: one entry per line, each a YAML
 * flow mapping (`- {"type":"add",...}`, the JSON of the entry), and nothing for an empty list (not
 * `[]`). Git merges these files by lines (see git-attributes.ts), so an entry that is one line is
 * never half-merged: a branch that removes an entry removes a whole line, a branch that appends adds
 * whole lines, and whatever the merge keeps or brings back is still a list of complete entries.
 * Block style put an entry on twenty lines, and a deletion beside another branch's edit could keep
 * some of them (a mapping with duplicate keys, #1929). The text is the same YAML list a reader of
 * block style gets: older files, written in block style, still load.
 *
 * A lone `#` comment line follows every entry. It keeps two branches' edits of neighbouring entries
 * (adopting source references into adjacent elements, #1382) from touching adjacent lines, which git
 * would call a conflict. It is a comment, not a blank line: a blank last line is trimmed by the
 * end-of-file-fixer hook, so the first commit of a landing would fail and rewrite the file (#1816).
 */
export function stringifyEntries(entries: readonly unknown[]): string {
  return entries.map((entry) => `- ${JSON.stringify(entry)}\n#\n`).join("");
}

/**
 * Parses one of a changeset's YAML files. A failure names the file (and the position the parser
 * gives), because the folder's other files are fine: the one that is not is what has to be fixed. A
 * duplicate key is the mark of a git merge that mixed two branches' edits of one entry.
 */
export function parseChangesetFile(file: string, text: string): unknown {
  try {
    return yaml.parse(text);
  } catch (error) {
    const message = getErrorMessage(error);
    const merged = /unique/i.test(message)
      ? ` Duplicate keys are what a git merge leaves when two branches edit the same entry of a changeset; ` +
        `keep one copy of each entry, or restore the file from either branch.`
      : "";
    throw new Error(`${path.basename(file)} is not valid YAML (${file}): ${message}.${merged}`);
  }
}

/**
 * Reads the tombstone list from metadata.yaml, keeping the well-formed entries. Malformed entries
 * are reported, not silently dropped: the changeset still loads, and its changes are untouched.
 */
function readTombstones(value: unknown, id: string): UnstagedChange[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    console.warn(ansis.yellow(`⚠ Changeset '${id}': 'unstaged' in metadata.yaml is not a list; ignoring it`));
    return undefined;
  }
  const valid = value.filter(
    (t): t is UnstagedChange =>
      !!t &&
      typeof t === "object" &&
      typeof t.sequence === "number" &&
      typeof t.removedAt === "number" &&
      !!t.change &&
      typeof t.change === "object" &&
      typeof t.change.type === "string" &&
      typeof t.change.elementId === "string"
  );
  if (valid.length < value.length) {
    console.warn(
      ansis.yellow(
        `⚠ Changeset '${id}': ignoring ${value.length - valid.length} malformed 'unstaged' entr(ies) in metadata.yaml`
      )
    );
  }
  return valid;
}

/** Appends tombstones, keeping the newest MAX_UNSTAGED_TOMBSTONES and recording how far it trimmed. */
function addTombstones(changeset: Changeset, tombstones: UnstagedChange[]): void {
  changeset.unstaged = [...changeset.unstaged, ...tombstones];
  if (changeset.unstaged.length > MAX_UNSTAGED_TOMBSTONES) {
    const dropped = changeset.unstaged.slice(0, changeset.unstaged.length - MAX_UNSTAGED_TOMBSTONES);
    changeset.unstaged = changeset.unstaged.slice(-MAX_UNSTAGED_TOMBSTONES);
    changeset.unstagedPrunedThrough = Math.max(changeset.unstagedPrunedThrough ?? -1, ...dropped.map((t) => t.removedAt));
  }
}

/** The base a landing will meet, for a write to fold repeat updates by (#2732). */
export interface LandingBase {
  /** The element a staged change is of (its `toJSON`); undefined when the base has none. */
  element(change: Pick<StagedChange, "elementId" | "layerName">): Record<string, unknown> | undefined;
  /** Filled by the write: the fields whose value now lands over a newer one of the base's. */
  rebased: ElementRebase[];
}

/** A field of an element whose staged value lands over a newer one of the base's. */
export type ElementRebase = RebasedField & { id: string };

/**
 * When `change` is an update of an element the changeset already updates (and does nothing else to),
 * rewrites that update in place instead of letting a second one stack: its `before` stays the first
 * one's (the base element's; {@link foldUpdate} has the one exception, #2732), its `after` takes the fields this update changed, and the version it had
 * is kept as a tombstone, as {@link StagedChangesetStorage.updateChange} does. One element is one
 * staged update whichever caller staged it (#2053, #2238); several an older version stacked are folded
 * into one first ({@link collapseStackedUpdates}, #2319).
 * The fold takes what the new update changed (its `before` against its `after`) and leaves the rest of
 * the staged snapshot as it is, so it holds for a `before` that is the base element's or the projected
 * one; a snapshot whose `before` already says what the update sets has changed nothing to fold.
 * `unsaved` are sequence numbers staged in the write now under way: an update folded into one of those
 * was never on disk, so it leaves no tombstone and no revision.
 * An update that recorded no usable `before` gets the base's element first ({@link withUsableBefore}).
 * One that gave the id to another element is folded as the edit it is once the base has that one, and
 * stays the replacement it was staged as ({@link asItLands}, {@link asStaged}).
 * Returns the folded change's sequence number, or null when nothing was folded (not an update, no update
 * to fold into, an add or delete, or a snapshot missing its before or after).
 */
function foldIntoStagedUpdate(
  changeset: Changeset,
  change: Omit<StagedChange, "sequenceNumber">,
  base: LandingBase | undefined,
  unsaved: ReadonlySet<number> = new Set()
): number | null {
  if (change.type !== "update" || !change.before || !change.after) return null;
  const own = (changeset.changes as StagedChange[]).filter(
    (c) => !c.type.startsWith("relationship-") && c.elementId === change.elementId
  );
  if (own.length === 0 || own.some((c) => c.type !== "update" || !c.after)) return null;
  // One that recorded no element it was made on gets the base's as it is now (#2765).
  const landsOn = base?.element(change);
  const [first, ...rest] = [...own].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  const usable = withUsableBefore(first, landsOn, rest);
  if (!usable.before) return null;
  const existing = rest.length === 0 ? first : collapseStackedUpdates(changeset, first, usable, rest);
  if (!unsaved.has(existing.sequenceNumber)) {
    const rewrittenAt = nextSequenceNumber(changeset);
    changeset.lastSequence = rewrittenAt;
    addTombstones(changeset, [
      { sequence: existing.sequenceNumber, removedAt: rewrittenAt, change: compactChange(existing), rewritten: true },
    ]);
  }
  const staged = existing === first ? usable : existing;
  const landing = asItLands(staged, landsOn);
  const folded = foldUpdate(landing as SnapshotUpdate, { before: change.before, after: change.after }, landsOn);
  const { rebased } = folded;
  base?.rebased.push(...rebased.map((field) => ({ id: change.elementId, ...field })));
  changeset.changes[changeset.changes.indexOf(existing)] = {
    ...existing,
    ...change,
    ...asStaged(staged, landing, folded),
    sequenceNumber: existing.sequenceNumber,
  } as StagedChange;
  return existing.sequenceNumber;
}

/**
 * Makes the several updates of one element an older version stacked into one, the plan reading as it
 * did ({@link foldStacked}), in the first one's place. `usable` is the first with a usable `before`.
 * The others are removed in one revision, each kept as a tombstone.
 */
function collapseStackedUpdates(changeset: Changeset, first: StagedChange, usable: StagedChange, rest: StagedChange[]): StagedChange {
  const { before, after } = foldStacked([usable, ...rest] as SnapshotUpdate[]);
  const collapsed = { ...usable, before, after, timestamp: rest[rest.length - 1].timestamp };
  const removedAt = nextSequenceNumber(changeset);
  changeset.lastSequence = removedAt;
  addTombstones(changeset, [
    { sequence: first.sequenceNumber, removedAt, change: compactChange(first), rewritten: true },
    ...rest.map((c) => ({ sequence: c.sequenceNumber, removedAt, change: compactChange(c) })),
  ]);
  changeset.changes[changeset.changes.indexOf(first)] = collapsed;
  changeset.changes = changeset.changes.filter((c) => !rest.includes(c as StagedChange));
  return collapsed;
}

/** The file holding a changeset's tombstones, beside metadata.yaml (#1705). */
export const UNSTAGED_FILE = "unstaged.yaml";

/**
 * How far `modified` may trail the newest change's timestamp and still be taken from it. A plan
 * that stages changes updates `modified` with every write, which two branches would conflict on in
 * metadata.yaml; within this window it is not stored and is read back as the newest change's time.
 */
const MODIFIED_FOLLOWS_CHANGES_MS = 5000;

function timeOf(value: unknown): number {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? -Infinity : ms;
}

/** The newest timestamp among the changes (and the creation time), or undefined when none parses. */
function newestChangeTime(created: unknown, changes: Array<{ timestamp?: string }>): number | undefined {
  const newest = Math.max(timeOf(created), ...changes.map((c) => timeOf(c.timestamp)));
  return Number.isFinite(newest) ? newest : undefined;
}

/** A changeset folder's id and the status its metadata.yaml gives (null when it can't be read). */
export interface ChangesetStatusEntry {
  id: string;
  status: string | null;
}

/** A top-level `status:` line of metadata.yaml: plain, double- or single-quoted value. */
const STATUS_LINE = /^status:[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s#'"][^\s#]*))[ \t]*(?:#.*)?$/gm;

/**
 * The `status` of a changeset's metadata.yaml text, as loading it reads it: a top-level `status:`
 * line is read directly; with no single such line (an unusual layout) the whole file is parsed.
 * Metadata without a status is `staged`, as Changeset.fromJSON takes it. Null, a changeset not
 * counted, where load() skips it too: text that is not YAML, or not a mapping (an empty file, say,
 * read mid-write).
 */
/** A staged changeset as its metadata.yaml names it. */
export interface StagedSummary {
  id: string;
  name: string;
  description?: string;
  purpose?: string;
  /** When it was created (ISO), when its metadata says (#1908: how old a sibling plan is). */
  created?: string;
  /** The ids of the staged changesets it depends on (#1292). */
  dependsOn?: string[];
}

export function readMetadataStatus(text: string): string | null {
  const matches = [...text.matchAll(STATUS_LINE)];
  if (matches.length === 1) {
    const [, double, single, plain] = matches[0];
    return double ?? single ?? plain;
  }
  try {
    const parsed = yaml.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const status = (parsed as { status?: unknown }).status;
    return typeof status === "string" && status ? status : "staged";
  } catch {
    return null;
  }
}

/** Statuses already read, by metadata.yaml path, kept while the file's mtime and size are unchanged. */
const statusCache = new Map<string, { mtimeMs: number; size: number; status: string | null }>();
/** The cache is cleared past this many entries (folders removed since are never looked up again). */
const STATUS_CACHE_MAX = 20_000;

/** Counts of status lookups answered from the cache and of metadata.yaml files read, for one caller's scan (#1436). */
export interface StatusCounts {
  hits: number;
  reads: number;
}

async function cachedMetadataStatus(metadataPath: string, counts?: StatusCounts): Promise<string | null> {
  let stamp: { mtimeMs: number; size: number };
  try {
    stamp = await stat(metadataPath);
  } catch {
    statusCache.delete(metadataPath);
    return null;
  }
  const cached = statusCache.get(metadataPath);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    if (counts) counts.hits++;
    return cached.status;
  }
  if (counts) counts.reads++;
  let status: string | null;
  try {
    status = readMetadataStatus(await readFile(metadataPath, "utf-8"));
  } catch {
    status = null;
  }
  if (statusCache.size >= STATUS_CACHE_MAX) statusCache.clear();
  statusCache.set(metadataPath, { mtimeMs: stamp.mtimeMs, size: stamp.size, status });
  return status;
}

/**
 * What `derive` makes of a metadata.yaml, kept (process-wide) while the file is the same one, so a
 * listing reads only what changed since the last one (#2549): creating a plan lists every plan of
 * every checkout, and the shared DR process does that again and again. Each look costs a stat. A
 * write replaces the file (a new inode), and one that rewrites it in place moves its times, so a
 * changed plan is read again. Throws as reading it would, and a failure is not kept.
 */
function metadataCache<T>(derive: (text: string, file: string) => T): (file: string) => Promise<T> {
  const cache = new Map<string, { stamp: string; value: T }>();
  return async (file) => {
    // Taken before the read: a write between the two leaves an old stamp, so the next look reads again.
    const s = await stat(file).catch((error) => {
      cache.delete(file);
      throw error;
    });
    const stamp = `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    const cached = cache.get(file);
    if (cached?.stamp === stamp) return cached.value;
    const value = derive(await readFile(file, "utf-8"), file);
    if (cache.size >= METADATA_CACHE_MAX) cache.clear();
    cache.set(file, { stamp, value });
    return value;
  };
}

/** Above the changesets of a large farm (every checkout carries its repository's history): past it the cache is cleared. */
const METADATA_CACHE_MAX = 50_000;

/** A metadata.yaml parsed. The value is shared by later reads: copy before handing it on. */
const readMetadata = metadataCache((text, file) => parseChangesetFile(file, text) as any);

/** What a listing of staged plans needs of one metadata.yaml: its summary, that it is not staged, or that it is no mapping. */
const readSummary = metadataCache((text): { summary: Omit<StagedSummary, "id" | "name"> & { id?: string; name?: string } } | "not-staged" | "not-a-mapping" => {
  const parsed = yaml.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "not-a-mapping";
  const meta = parsed as Record<string, unknown>;
  if ((typeof meta.status === "string" ? meta.status : "staged") !== "staged") return "not-staged";
  return {
    summary: {
      ...(typeof meta.id === "string" ? { id: meta.id } : {}),
      ...(typeof meta.name === "string" ? { name: meta.name } : {}),
      ...(typeof meta.description === "string" && meta.description.trim() ? { description: meta.description } : {}),
      ...(typeof meta.purpose === "string" ? { purpose: meta.purpose } : {}),
      ...(typeof meta.created === "string" && !Number.isNaN(Date.parse(meta.created)) ? { created: meta.created } : {}),
      ...(Array.isArray(meta.dependsOn) && meta.dependsOn.some((d) => typeof d === "string")
        ? { dependsOn: meta.dependsOn.filter((d): d is string => typeof d === "string") }
        : {}),
    },
  };
});

/** What may lie in a changeset folder without any of its staged work: what DR derives (the base index, the run's summary, the verify note), the folder's ignore rule, and what a file manager leaves. */
const NO_STAGED_WORK = new Set(["base-index.json", "extraction.json", "last-verify.yaml", ".gitignore", ".DS_Store", "Thumbs.db"]);

/**
 * Whether a folder under changesets/ is only what was left behind (#2773): empty, or holding no
 * file of a changeset's own at any depth (an empty annotations/ or landed/ holds none). Checking
 * out a commit from before a changeset removes its tracked files and leaves its ignored
 * base-index.json. Such a folder is no changeset in this checkout; it is never deleted here.
 */
async function isLeftoverFolder(changesetPath: string): Promise<boolean> {
  try {
    const entries = await readdir(changesetPath, { recursive: true, withFileTypes: true });
    return entries.every((entry) => entry.isDirectory() || NO_STAGED_WORK.has(entry.name));
  } catch {
    return false;
  }
}

/** Why a folder that holds staged work but lacks a required file is refused, and what to do about it: names the folder. */
function damagedChangeset(id: string, changesetPath: string, missing: string): string {
  return (
    `Changeset '${id}' is corrupted (missing ${missing}): its folder ${changesetPath} holds a changeset's files but no ${missing}. ` +
    `A checkout that removed part of it, a disk failure or an interrupted write can leave it like this.\n` +
    `Restore the file from git or a backup or, if what the folder holds is not wanted, move the folder away.`
  );
}

/**
 * A changeset folder's files, as a stamp that changes when any of them is rewritten: a hash of
 * metadata.yaml and the review file (small, and rewritten in place at the same size, say a status
 * flip within one timestamp tick), and the mtime and size of changes.yaml (megabytes, and never
 * rewritten without its metadata.yaml).
 */
export async function changesetFilesStamp(changesetPath: string): Promise<string> {
  const parts: string[] = [];
  for (const file of ["metadata.yaml", UNSTAGED_FILE, REVIEW_FILE]) {
    try {
      parts.push(createHash("sha1").update(await readFile(path.join(changesetPath, file))).digest("hex"));
    } catch {
      parts.push("-");
    }
  }
  try {
    const s = await stat(path.join(changesetPath, "changes.yaml"));
    parts.push(`${s.mtimeMs}:${s.size}`);
  } catch {
    parts.push("-");
  }
  return parts.join("|");
}

/**
 * Which staged changes a removal takes: every one with this `elementId`, or one change. A link can have several under
 * one key: the removal of one element's, then the add of the same link for the element that took its id (#2866).
 */
export type StagedKey = string | (Pick<Change, "elementId" | "type"> & Partial<Pick<StagedChange, "sequenceNumber">>);

/** What stays staged of `changes` once a write has made these removals and rewrites. */
export function stagedAfter(changes: ReadonlyArray<Change>, rewrites: ReadonlyArray<{ elementId: string; change: Change }>, removals: ReadonlyArray<StagedKey>): Change[] {
  const goes = matchesKeys(removals);
  const left = changes.filter((change) => !goes(change));
  for (const { elementId, change } of rewrites) {
    const at = left.findIndex((c) => c.elementId === elementId);
    if (at >= 0) left[at] = { ...left[at], ...change };
  }
  return left;
}

function matchesKeys(keys: ReadonlyArray<StagedKey>): (change: Change) => boolean {
  const whole = new Set(keys.filter((key) => typeof key === "string"));
  const single = keys.flatMap((key) => (typeof key === "string" ? [] : [key]));
  return (change) =>
    whole.has(change.elementId) ||
    single.some(
      (key) =>
        key.elementId === change.elementId &&
        key.type === change.type &&
        (key.sequenceNumber === undefined || key.sequenceNumber === (change as Partial<StagedChange>).sequenceNumber)
    );
}

/**
 * Storage manager for staged changesets using YAML format
 */
export class StagedChangesetStorage {
  private changesetsDir: string;
  private rootPath: string;

  constructor(rootPath: string) {
    this.rootPath = rootPath;
    // Store changesets in documentation-robotics/changesets/ directory
    this.changesetsDir = path.join(rootPath, "documentation-robotics", "changesets");
  }

  /** Runs a write to changeset files as a tracked model write (see model-write-tracker.ts). */
  private tracked<T>(write: () => Promise<T>): Promise<T> {
    return trackModelWrite(this.rootPath, undefined, write);
  }

  /**
   * Create a new staged changeset directory structure
   */
  async create(
    id: string,
    name: string,
    description: string | undefined,
    baseSnapshot: string,
    origin?: ChangesetOrigin,
    purpose?: PurposeDeclaration
  ): Promise<Changeset> {
    return this.tracked(() => this.writeNew(id, name, description, baseSnapshot, origin, purpose));
  }

  private async writeNew(
    id: string,
    name: string,
    description: string | undefined,
    baseSnapshot: string,
    origin?: ChangesetOrigin,
    purpose?: PurposeDeclaration
  ): Promise<Changeset> {
    const now = new Date().toISOString();
    const sanitizedId = this.sanitizeId(id);
    const changesetPath = path.join(this.changesetsDir, sanitizedId);

    // Create metadata
    const metadata: Omit<StagedChangesetData, "changes"> = {
      id: sanitizedId,
      name,
      description,
      created: now,
      modified: now,
      status: "staged",
      baseSnapshot,
      ...(origin ? { origin } : {}),
      ...purposeFields(purpose),
    };

    await this.writeFolder(changesetPath, async (dir) => {
      await atomicWrite(path.join(dir, "metadata.yaml"), stringifyStaged(metadata));
      // An empty file, not `[]`, so entries that two branches append (merged by git's union
      // rule, see git-attributes.ts) join into one list
      await atomicWrite(path.join(dir, "changes.yaml"), "");
    });
    // The first write in a clone also registers the model merge driver there (#2287)
    await ensureMergeRulesForWrite(this.rootPath);

    // Return constructed changeset object
    return new Changeset({
      id: sanitizedId,
      name,
      description,
      created: now,
      modified: now,
      status: "staged",
      baseSnapshot,
      changes: [],
      ...(origin ? { origin } : {}),
      ...purposeFields(purpose),
    });
  }

  /**
   * Writes a changeset's files so a reader finds a new changeset whole or not at all (#2791): a
   * folder that is not there yet is written under a hidden name and renamed into place. One that
   * is there is written where it is: each file is replaced atomically, and none goes missing.
   */
  private async writeFolder(changesetPath: string, write: (dir: string) => Promise<void>): Promise<void> {
    if (await fileExists(changesetPath)) return write(changesetPath);
    const pending = this.hiddenPath("new", changesetPath);
    try {
      await ensureDir(pending);
      // Left by a killed process, it keeps itself out of git
      await writeFile(path.join(pending, ".gitignore"), "*\n");
      await write(pending);
      await rm(path.join(pending, ".gitignore"));
      try {
        await rename(pending, changesetPath);
      } catch (error) {
        // Another call published this id first: write over it, the last one winning. A rename the
        // platform refused for another reason is said, and the folder is written where it goes.
        if (!(await fileExists(changesetPath))) {
          console.warn(
            ansis.yellow(`⚠ Could not rename ${pending} into place (${getErrorMessage(error)}); writing ${changesetPath} directly`)
          );
        }
        await write(changesetPath);
      }
    } finally {
      await rm(pending, { recursive: true, force: true });
    }
  }

  /** A hidden folder beside the changesets, on the same filesystem, so a rename moves one in one step. */
  private hiddenPath(kind: "new" | "removed", changesetPath: string): string {
    return path.join(this.changesetsDir, `.${kind}-${path.basename(changesetPath)}-${process.pid}-${++hiddenSequence}`);
  }

  /**
   * Load a staged changeset from YAML files. Null when there is none, including one removed while
   * it was being read.
   */
  async load(id: string): Promise<Changeset | null> {
    const sanitizedId = this.sanitizeId(id);
    const changesetPath = path.join(this.changesetsDir, sanitizedId);
    const metadataPath = path.join(changesetPath, "metadata.yaml");
    const changesPath = path.join(changesetPath, "changes.yaml");

    // Check if changeset directory exists
    if (!(await fileExists(changesetPath))) {
      return null; // Changeset doesn't exist - this is OK
    }

    // Changeset directory exists - files SHOULD be present
    const metadataExists = await fileExists(metadataPath);
    const changesExists = await fileExists(changesPath);

    if (!metadataExists || !changesExists) {
      // Removed between the two looks: not there, which is not damaged
      if (!(await fileExists(changesetPath))) return null;
      // Only derived files are left of it (#2773): there is no changeset here
      if (!metadataExists && !changesExists && (await isLeftoverFolder(changesetPath))) return null;
      // Changeset directory exists but required files are missing - this is corruption
      throw new Error(damagedChangeset(id, changesetPath, !metadataExists ? "metadata.yaml" : "changes.yaml"));
    }

    try {
      // Load metadata
      const metadataContent = await readFile(metadataPath, "utf-8");
      const metadata = parseChangesetFile(metadataPath, metadataContent) as any;
      // An empty file (one read mid-write, say) is no changeset yet: skipped, as listStatuses skips it.
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        throw new Error("metadata.yaml is empty or not a mapping");
      }

      // Load changes
      const changesContent = await readFile(changesPath, "utf-8");
      const parsedChanges = (parseChangesetFile(changesPath, changesContent) || []) as StagedChange[];

      // Tombstones: their own file; an older changeset kept them in metadata.yaml. Two branches that
      // unstage the same change each write its tombstone: one is kept.
      const unstagedPath = path.join(changesetPath, UNSTAGED_FILE);
      const unstagedContent = await readIfThere(unstagedPath);
      const unstaged = readTombstones(
        unstagedContent !== undefined ? parseChangesetFile(unstagedPath, unstagedContent) : metadata.unstaged,
        id
      );
      if (unstaged) unstaged.splice(0, unstaged.length, ...dedupeTombstones(unstaged));

      // A change git's union merge brought back (one branch unstaged it, the other left its line) is
      // unstaged still: its tombstone says so (#1929). One that landed as a part is in the base: its
      // part's record says so (#2167).
      const records = await readLandedRecords(changesetPath);
      const changes = dropLandedChanges(dropUnstagedChanges(parsedChanges, unstaged ?? []), records);
      const prunedThrough = typeof metadata.unstagedPrunedThrough === "number" ? metadata.unstagedPrunedThrough : undefined;
      // The number a part's removal took is in its record, not in metadata.yaml (#2167).
      const storedLast = typeof metadata.lastSequence === "number" ? metadata.lastSequence : -1;
      const stored = Math.max(storedLast, landedRevision(records)) >= 0 ? Math.max(storedLast, landedRevision(records)) : undefined;
      const bookkeeping = {
        lastSequence: stored,
        unstaged,
        unstagedPrunedThrough: prunedThrough,
      };

      // Two branches that staged into one changeset number their changes from the same point: a
      // later change repeating a number takes a new one (deterministic by file order, #1705)
      const numbered = renumberDuplicateSequences(changes, nextSequenceNumber({ changes, ...bookkeeping }));

      // lastSequence is computed, not stored: one below the next number (a stored value, from an
      // older changeset or one that landed a part, is kept when it is higher)
      const lastSequence = nextSequenceNumber({ changes: numbered, ...bookkeeping }) - 1;

      // modified follows the newest change unless a later write (a status flip, an unstage) set it
      const newest = newestChangeTime(metadata.created, numbered);
      const storedModified = typeof metadata.modified === "string" ? metadata.modified : undefined;
      const modified =
        storedModified !== undefined && (newest === undefined || timeOf(storedModified) >= newest)
          ? storedModified
          : newest !== undefined
            ? new Date(newest).toISOString()
            : metadata.created;

      // Construct changeset object
      const data: StagedChangesetData = {
        id: metadata.id,
        name: metadata.name,
        description: metadata.description,
        created: metadata.created,
        modified,
        status: metadata.status,
        baseSnapshot: metadata.baseSnapshot,
        changes: numbered,
        stats: metadata.stats || { additions: 0, modifications: 0, deletions: 0 },
        ...(lastSequence >= 0 ? { lastSequence } : {}),
        ...(prunedThrough !== undefined ? { unstagedPrunedThrough: prunedThrough } : {}),
      };
      if (unstaged) data.unstaged = unstaged;
      const origin = readOrigin(metadata.origin);
      if (origin) data.origin = origin;
      // Parts recorded in metadata.yaml before #2167, then the ones with a file of their own.
      const landed = [...(Array.isArray(metadata.landed) ? (metadata.landed as LandedPart[]) : []), ...records];
      if (landed.length > 0) data.landed = landed;
      Object.assign(data, purposeFields(readPurpose(metadata)));
      if (Array.isArray(metadata.dependsOn)) {
        const dependsOn = metadata.dependsOn.filter((d: unknown): d is string => typeof d === "string" && d.length > 0);
        if (dependsOn.length > 0) data.dependsOn = dependsOn;
      }
      data.review = await this.readReviewFile(changesetPath);

      // Removed while it was read: what was read may lack its tombstones or landed records
      if (!(await fileExists(changesetPath))) return null;
      return Changeset.fromJSON(data);
    } catch (error) {
      if (!(await fileExists(changesetPath))) return null;
      // YAML parsing or file read error - provide detailed guidance
      // The error names the file that failed (see parseChangesetFile): not always metadata.yaml
      throw new Error(
        `Failed to load changeset '${id}': ${getErrorMessage(error)}\n` +
          `Location: ${changesetPath}\n` +
          `This indicates file corruption. Try:\n` +
          `  1. Restore the named file from git (git checkout <branch> -- <file>) or a backup\n` +
          `  2. Or fix its syntax by hand`
      );
    }
  }

  /**
   * Save a staged changeset to YAML files
   */
  async save(changeset: Changeset): Promise<void> {
    return this.tracked(() => this.writeChangeset(changeset));
  }

  private async writeChangeset(changeset: Changeset): Promise<void> {
    if (!changeset.id) {
      throw new Error("Changeset must have an id to be saved in YAML format");
    }

    const sanitizedId = this.sanitizeId(changeset.id);
    const changesetPath = path.join(this.changesetsDir, sanitizedId);
    if (changeset.changes.length > 0) await releaseEmptyPlanIgnore(changesetPath);

    // A change staged in memory without a number gets the next unused one (never one an unstaged
    // change or unstage event took).
    const numbered = withSequenceNumbers(changeset.changes, nextSequenceNumber(changeset));

    // What is computed on load is not stored, so two branches that each stage into one changeset
    // do not conflict in metadata.yaml (#1705): `lastSequence` is kept only when a number was used
    // that the changes and tombstones do not show (a part landed, an unstage was undone), and
    // `modified` only when a later write than the newest change set it. `stats` is never stored.
    // A part's removal took a number its record keeps (#2167): not stored here either.
    const recordRevision = landedRevision((changeset.landed ?? []).filter(hasRecordFile));
    const derivedLast = nextSequenceNumber({
      changes: numbered,
      unstaged: changeset.unstaged,
      unstagedPrunedThrough: changeset.unstagedPrunedThrough,
      ...(recordRevision >= 0 ? { lastSequence: recordRevision } : {}),
    }) - 1;
    const lastSequence =
      changeset.lastSequence !== undefined && changeset.lastSequence > derivedLast ? changeset.lastSequence : undefined;
    const newest = newestChangeTime(changeset.created, numbered);
    const keepModified = newest === undefined || timeOf(changeset.modified) - newest > MODIFIED_FOLLOWS_CHANGES_MS;

    const legacyLanded = (changeset.landed ?? []).filter((part) => !hasRecordFile(part));

    // Prepare metadata (all fields except changes)
    const metadata = {
      id: changeset.id,
      name: changeset.name,
      description: changeset.description,
      created: changeset.created,
      ...(keepModified ? { modified: changeset.modified } : {}),
      status: changeset.status,
      baseSnapshot: changeset.baseSnapshot,
      ...(changeset.origin ? { origin: changeset.origin } : {}),
      ...(changeset.purpose
        ? purposeFields({ purpose: changeset.purpose, verifies: changeset.verifies, scope: changeset.scope })
        : {}),
      // Only parts that landed before #2167: a newer part's record is a file of its own (landed/).
      ...(legacyLanded.length ? { landed: legacyLanded } : {}),
      ...(changeset.dependsOn?.length ? { dependsOn: changeset.dependsOn } : {}),
      ...(lastSequence !== undefined ? { lastSequence } : {}),
      ...(changeset.unstagedPrunedThrough !== undefined
        ? { unstagedPrunedThrough: changeset.unstagedPrunedThrough }
        : {}),
    };

    await this.writeFolder(changesetPath, async (dir) => {
      await atomicWrite(path.join(dir, "metadata.yaml"), stringifyStaged(metadata));

      // The tombstones carry staged values too; their own file, which git merges by union. Once a
      // changeset has had the file it keeps it, empty when nothing is unstaged.
      const unstagedPath = path.join(dir, UNSTAGED_FILE);
      if (changeset.unstaged.length > 0) {
        await atomicWrite(unstagedPath, stringifyEntries(changeset.unstaged));
      } else if (await fileExists(unstagedPath)) {
        await atomicWrite(unstagedPath, "");
      }

      // changes.yaml: an empty plan is an empty file, so appended entries from two branches join
      await atomicWrite(path.join(dir, "changes.yaml"), stringifyEntries(numbered));
    });
    // The first write in a clone also registers the model merge driver there (#2287)
    await ensureMergeRulesForWrite(this.rootPath);
  }

  /**
   * Each changeset folder's id and status, read from its metadata.yaml alone: never changes.yaml,
   * which can run to megabytes. A status is kept (process-wide) until the file's mtime or size
   * changes. What a farm listing counts staged changesets with (#1436).
   */
  async listStatuses(counts?: StatusCounts): Promise<ChangesetStatusEntry[]> {
    let entries;
    try {
      entries = await readdir(this.changesetsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const statuses: ChangesetStatusEntry[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isChangesetFolder(entry.name)) continue;
      statuses.push({
        id: entry.name,
        status: await cachedMetadataStatus(path.join(this.changesetsDir, entry.name, "metadata.yaml"), counts),
      });
    }
    return statuses;
  }

  /**
   * The status of each changeset among `ids`, as {@link list} gives it: only a folder whose metadata names
   * one of them is loaded whole, so changes.yaml is read for those alone (#2893). One that can't be loaded
   * is left out, as the full listing leaves it out.
   */
  async statusesOf(ids: ReadonlySet<string>): Promise<Array<{ id: string; status: string }>> {
    const statuses: Array<{ id: string; status: string }> = [];
    if (ids.size === 0) return statuses;
    let entries;
    try {
      entries = await readdir(this.changesetsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return statuses;
      throw new Error(`Failed to list changesets: ${getErrorMessage(error)}`);
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isChangesetFolder(entry.name)) continue;
      try {
        const metadata = (await readMetadata(path.join(this.changesetsDir, entry.name, "metadata.yaml"))) as { id?: unknown } | null;
        if (typeof metadata?.id !== "string" || !ids.has(metadata.id)) continue;
        const changeset = await this.load(entry.name);
        if (changeset?.id) statuses.push({ id: changeset.id, status: changeset.status });
      } catch {
        // A folder that can't be read is no changeset to the full listing either.
      }
    }
    return statuses;
  }

  /**
   * Every staged changeset's id, name, description and purpose, from metadata.yaml alone (never
   * changes.yaml, which runs to megabytes). A folder whose metadata can't be read is not dropped
   * silently: it is counted in `unreadable`, with why, so a caller can say it could not look. A folder
   * with no changeset file is `absent` (not a plan, and not a read that failed); one holding staged
   * work without metadata.yaml is `unreadable`.
   */
  async listStagedSummaries(): Promise<{ summaries: StagedSummary[]; unreadable: string[]; absent: string[]; notStaged: number }> {
    const summaries: StagedSummary[] = [];
    const unreadable: string[] = [];
    // Folders with no metadata.yaml at all (#2026): not a plan whose file failed to read, a folder that is not one.
    const absent: string[] = [];
    // Folders whose metadata read fine and say they are not staged (landed, discarded, recorded): not plans to list, but proof the folder is in use.
    let notStaged = 0;
    let folders: string[];
    try {
      folders = (await readdir(this.changesetsDir, { withFileTypes: true })).filter((e) => e.isDirectory() && isChangesetFolder(e.name)).map((e) => e.name);
    } catch (error) {
      // No changesets folder is no plans; anything else is a folder that couldn't be read.
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { summaries, unreadable, absent, notStaged };
      return { summaries, unreadable: [`${this.changesetsDir}: ${getErrorMessage(error)}`], absent, notStaged };
    }
    for (const id of folders) {
      const folder = path.join(this.changesetsDir, id);
      try {
        const read = await readSummary(path.join(folder, "metadata.yaml"));
        if (read === "not-a-mapping") unreadable.push(`${id}: metadata.yaml is empty or not a mapping`);
        else if (read === "not-staged") notStaged += 1;
        else {
          const { id: ownId = id, name = id, dependsOn, ...rest } = read.summary;
          summaries.push({ id: ownId, name, ...rest, ...(dependsOn ? { dependsOn: [...dependsOn] } : {}) });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable.push(`${id}: ${getErrorMessage(error)}`);
        // Removed since it was listed: not a folder without metadata, no folder at all
        else if (await fileExists(folder)) {
          if (await isLeftoverFolder(folder)) absent.push(id);
          // Staged work that lost its metadata (#2773): a plan may be missing from this listing
          else unreadable.push(`${id}: ${folder} holds staged work but no metadata.yaml`);
        }
      }
    }
    return { summaries, unreadable, absent, notStaged };
  }

  /**
   * Every changeset that loads, with its metadata alone: `changes` is empty and nothing of changes.yaml (which
   * can run to megabytes) is read or parsed. For a caller that needs who and what a changeset is (id, name,
   * status, purpose, origin), not what it stages (#2194). A folder whose metadata can't be read is skipped.
   */
  async listMetadata(): Promise<Changeset[]> {
    const out: Changeset[] = [];
    let entries;
    try {
      entries = await readdir(this.changesetsDir, { withFileTypes: true });
    } catch (error) {
      // No folder is no changesets; any other failure is not an empty list (callers prune records by it).
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return out;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isChangesetFolder(entry.name)) continue;
      try {
        const metadata = structuredClone(await readMetadata(path.join(this.changesetsDir, entry.name, "metadata.yaml")));
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
        const data: StagedChangesetData = {
          id: metadata.id,
          name: metadata.name,
          description: metadata.description,
          created: metadata.created,
          modified: typeof metadata.modified === "string" ? metadata.modified : metadata.created,
          status: metadata.status,
          baseSnapshot: metadata.baseSnapshot,
          changes: [],
          stats: metadata.stats || { additions: 0, modifications: 0, deletions: 0 },
        };
        const origin = readOrigin(metadata.origin);
        if (origin) data.origin = origin;
        Object.assign(data, purposeFields(readPurpose(metadata)));
        out.push(Changeset.fromJSON(data));
      } catch {
        // A folder whose metadata can't be read is left out; the full listing reports it.
      }
    }
    return out;
  }

  /** The changeset folder names on disk (no file is read). */
  async listIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.changesetsDir, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory() && isChangesetFolder(entry.name)).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  /**
   * List all staged changesets. One that can't be loaded is skipped with a warning; see
   * {@link listWithProblems} for the ones skipped, with why.
   */
  async list(): Promise<Changeset[]> {
    const { changesets, unreadable } = await this.listWithProblems();
    if (unreadable.length > 0) {
      for (const u of unreadable) {
        console.warn(ansis.yellow(`⚠ Warning: Failed to load changeset '${u.id}': ${u.error}`));
      }
      console.warn(
        ansis.yellow(`\n⚠ ${unreadable.length} changeset(s) could not be loaded and were skipped.`) +
          ansis.dim(`\nRun 'dr changeset validate' to check for corruption and repair options.`)
      );
    }
    return changesets;
  }

  /**
   * Every changeset that loads, and each folder that doesn't with the error that says which file
   * failed: a caller that reports to someone who can't see a console (a tool answer) says so.
   */
  async listWithProblems(): Promise<{ changesets: Changeset[]; unreadable: { id: string; error: string }[] }> {
    const changesets: Changeset[] = [];
    const unreadable: { id: string; error: string }[] = [];
    if (!(await fileExists(this.changesetsDir))) {
      return { changesets, unreadable };
    }

    let entries;
    try {
      entries = await readdir(this.changesetsDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Failed to list changesets: ${getErrorMessage(error)}`);
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !isChangesetFolder(entry.name)) continue;
      try {
        const changeset = await this.load(entry.name);
        if (changeset) changesets.push(changeset);
        // Still there: a folder no id names. Gone: removed since it was listed. A leftover (#2773) is neither.
        else if ((await fileExists(path.join(this.changesetsDir, entry.name))) && !(await isLeftoverFolder(path.join(this.changesetsDir, entry.name)))) {
          unreadable.push({ id: entry.name, error: "the folder exists but holds no changeset (may be corrupted)" });
        }
      } catch (loadError) {
        unreadable.push({ id: entry.name, error: getErrorMessage(loadError) });
      }
    }
    return { changesets, unreadable };
  }

  /**
   * Delete a staged changeset. `beforeRemoval` runs once the delete is going ahead, before the
   * folder goes: what must not name a folder that is gone (the active marker).
   */
  async delete(id: string, beforeRemoval?: () => Promise<void>): Promise<void> {
    return this.tracked(() => this.removeChangeset(id, beforeRemoval));
  }

  private async removeChangeset(id: string, beforeRemoval?: () => Promise<void>): Promise<void> {
    const sanitizedId = this.sanitizeId(id);
    const changesetPath = path.join(this.changesetsDir, sanitizedId);

    if (!(await fileExists(changesetPath))) {
      // List available changesets to help user
      const available = await this.list();
      const availableIds = available.map((cs) => cs.id).join(", ");

      throw new Error(
        `Changeset '${id}' not found.\n` +
          `Available changesets: ${availableIds || "(none)"}\n` +
          `Run 'dr changeset list' to see all changesets.`
      );
    }

    // Under the changeset's lock: a write under way would make the folder again with only the files
    // it had still to write, which would then read as damaged (#2791). A landing is refused at once.
    await new FileLock(changesetPath).withLock(
      async () => {
        await beforeRemoval?.();
        // Out of every reader's sight in one step, then removed: a reader never finds it half deleted
        let doomed = this.hiddenPath("removed", changesetPath);
        try {
          await rename(changesetPath, doomed);
          // Left by a killed process, it keeps itself out of git
          await writeFile(path.join(doomed, ".gitignore"), "*\n").catch(() => undefined);
        } catch (error) {
          // Already gone, or a platform that won't rename a folder with a file open: remove it where it is
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            console.warn(ansis.yellow(`⚠ Could not move ${changesetPath} out of sight (${getErrorMessage(error)}); removing it where it is`));
          }
          doomed = changesetPath;
        }

        try {
          await rm(doomed, { recursive: true, force: true });
        } catch (error) {
          throw new Error(
            `Failed to delete changeset '${id}': ${getErrorMessage(error)}. What is left of it is in ${doomed}`
          );
        }
      },
      { refuseWhenHeldBy: refuseDeleteWhileLanding(id) }
    );
  }

  /**
   * Add or update a change in the changeset's changes.yaml
   *
   * Uses file locking to prevent concurrent modification race conditions
   * Assigns sequence number atomically inside the lock to prevent duplicates
   *
   * @returns The assigned sequence number for the change
   * @throws {Error} If lock acquisition, changeset load, save, or lock release fails
   */
  async addChange(id: string, change: Omit<StagedChange, "sequenceNumber">, base?: LandingBase): Promise<number> {
    const changesetPath = this.getChangesetPath(id);
    const lock = new FileLock(changesetPath);

    try {
      return await lock.withLock(async () => {
        const changeset = await this.loadStaged(id);

        // Assign sequence number atomically inside the lock
        // This prevents race conditions when multiple concurrent operations
        // try to add changes at the same time. One past every number used so far (unstaged
        // changes and unstage events included), so a number is never reused and a revision
        // always names the same prefix of the plan.
        const sequenceNumber = nextSequenceNumber(changeset);
        const stagedChange: StagedChange = {
          ...change,
          sequenceNumber,
        };

        changeset.changes = withSequenceNumbers(changeset.changes);
        // A repeat update of one element rewrites its staged update instead of stacking (#2238)
        const folded = foldIntoStagedUpdate(changeset, change, base);
        if (folded !== null) {
          changeset.updateModified();
          await this.save(changeset);
          await recordChangesetWrite(this.rootPath, id);
          return folded;
        }

        changeset.changes.push(stagedChange);
        changeset.lastSequence = sequenceNumber;
        changeset.updateModified();

        await this.save(changeset);
        await recordChangesetWrite(this.rootPath, id);

        return sequenceNumber;
      }, { refuseWhenHeldBy: refuseWhileLanding(id) });
    } catch (error) {
      if (error instanceof ChangesetClosedToWritesError) throw error;
      const errorMessage = getErrorMessage(error);

      // Detect lock-specific errors
      if (errorMessage.includes("lock") || errorMessage.includes("timeout")) {
        const lockFilePath = path.join(changesetPath, ".lock");

        throw new Error(
          `Failed to add change to changeset '${id}': Lock acquisition failed.\n` +
            `Error: ${errorMessage}\n\n` +
            `This usually means another dr process is modifying this changeset.\n` +
            `If no other processes are running, a stale lock file may exist.\n\n` +
            `To resolve:\n` +
            `  1. Wait for other operations to complete\n` +
            `  2. Check for running dr processes: ps aux | grep dr\n` +
            `  3. If no processes found, remove stale lock: rm "${lockFilePath}"\n` +
            `  4. Retry the operation`
        );
      }

      // Generic error with context
      throw new Error(
        `Failed to add change to changeset '${id}': ${errorMessage}\n` +
          `Changeset path: ${changesetPath}`
      );
    }
  }

  /**
   * Add several changes, rewrite some staged ones in place, and unstage others, in one write: one
   * load and one save instead of one per change. `removals` (element ids, as {@link removeChanges}
   * takes them) go first, as one revision that keeps each removed change as a tombstone; a rewrite
   * keeps its change's number and leaves a tombstone, as {@link updateChange} does; additions take
   * the next sequence numbers in order.
   *
   * @returns The sequence numbers assigned to the additions, in order (an update folded into another is not one)
   */
  async addChanges(
    id: string,
    changes: Array<Omit<StagedChange, "sequenceNumber">>,
    rewrites: Array<{ elementId: string; change: Omit<StagedChange, "sequenceNumber"> }> = [],
    removals: StagedKey[] = [],
    base?: LandingBase
  ): Promise<number[]> {
    if (changes.length === 0 && rewrites.length === 0 && removals.length === 0) return [];
    const changesetPath = this.getChangesetPath(id);
    const lock = new FileLock(changesetPath);
    try {
      return await lock.withLock(async () => {
        const changeset = await this.loadStaged(id);
        changeset.changes = withSequenceNumbers(changeset.changes, nextSequenceNumber(changeset));
        if (removals.length > 0) {
          const goes = matchesKeys(removals);
          const removed = (changeset.changes as StagedChange[]).filter(goes);
          if (removed.length > 0) {
            const revision = nextSequenceNumber(changeset);
            changeset.lastSequence = revision;
            changeset.changes = changeset.changes.filter((c) => !goes(c));
            addTombstones(
              changeset,
              removed.map((c) => ({ sequence: c.sequenceNumber, removedAt: revision, change: compactChange(c) }))
            );
          }
        }
        for (const { elementId, change } of rewrites) {
          const index = changeset.changes.findIndex((c) => c.elementId === elementId);
          if (index === -1) {
            throw new Error(`No change for element '${elementId}' in changeset '${id}'`);
          }
          const existing = changeset.changes[index] as StagedChange;
          const rewrittenAt = nextSequenceNumber(changeset);
          changeset.lastSequence = rewrittenAt;
          addTombstones(changeset, [
            { sequence: existing.sequenceNumber, removedAt: rewrittenAt, change: compactChange(existing), rewritten: true },
          ]);
          changeset.changes[index] = { ...existing, ...change, sequenceNumber: existing.sequenceNumber } as StagedChange;
        }
        const numbers: number[] = [];
        for (const change of changes) {
          // A repeat update of one element (staged earlier, or earlier in this batch) rewrites its
          // staged update instead of stacking (#2238)
          const folded = foldIntoStagedUpdate(changeset, change, base, new Set(numbers));
          if (folded !== null) continue;
          const sequenceNumber = nextSequenceNumber(changeset);
          const staged: StagedChange = { ...change, sequenceNumber };
          changeset.changes.push(staged);
          changeset.lastSequence = sequenceNumber;
          numbers.push(sequenceNumber);
        }
        changeset.updateModified();
        await this.save(changeset);
        await recordChangesetWrite(this.rootPath, id);
        return numbers;
      }, { refuseWhenHeldBy: refuseWhileLanding(id) });
    } catch (error) {
      if (error instanceof ChangesetClosedToWritesError) throw error;
      const errorMessage = getErrorMessage(error);
      if (errorMessage.includes("lock") || errorMessage.includes("timeout")) {
        const lockFilePath = path.join(changesetPath, ".lock");
        throw new Error(
          `Failed to add changes to changeset '${id}': Lock acquisition failed.\n` +
            `Error: ${errorMessage}\n\n` +
            `This usually means another dr process is modifying this changeset.\n` +
            `If no other processes are running, a stale lock file may exist.\n\n` +
            `To resolve:\n` +
            `  1. Wait for other operations to complete\n` +
            `  2. Check for running dr processes: ps aux | grep dr\n` +
            `  3. If no processes found, remove stale lock: rm "${lockFilePath}"\n` +
            `  4. Retry the operation`
        );
      }
      throw new Error(`Failed to add changes to changeset '${id}': ${errorMessage}\n` + `Changeset path: ${changesetPath}`);
    }
  }

  /**
   * Replace the `after` of staged changes in place, matched by position (a plan from before sequence numbers has none): no new change, no
   * tombstone, no `lastSequence` bump and no `modified` update. The plan's bookkeeping is left as it
   * is, so two branches that amend different changes of one staged plan merge in git without a
   * conflict (#1382). For edits that add nothing to the plan's history, such as copying a source
   * reference onto an element; a change to what the plan says goes through {@link addChanges}.
   *
   * @returns The indexes whose change (same element) was found and amended
   */
  async amendChangesInPlace(
    id: string,
    amendments: Array<{ index: number; elementId: string; after: Record<string, unknown>; before?: Record<string, unknown>; madeOn?: Record<string, unknown> }>
  ): Promise<number[]> {
    if (amendments.length === 0) return [];
    const changesetPath = this.getChangesetPath(id);
    const lock = new FileLock(changesetPath);
    return await lock.withLock(async () => {
      const changeset = await this.loadStaged(id);
      changeset.changes = withSequenceNumbers(changeset.changes, nextSequenceNumber(changeset));
      const amended: number[] = [];
      for (const { index, elementId, after, before, madeOn } of amendments) {
        const existing = changeset.changes[index] as StagedChange | undefined;
        if (!existing || existing.elementId !== elementId) continue;
        changeset.changes[index] = { ...existing, after, ...(before ? { before } : {}), ...(madeOn ? { madeOn } : {}) } as StagedChange;
        amended.push(index);
      }
      if (amended.length > 0) {
        await this.save(changeset);
        await recordChangesetWrite(this.rootPath, id);
      }
      return amended;
    }, { refuseWhenHeldBy: refuseWhileLanding(id) });
  }

  /**
   * Remove a change by element ID
   *
   * Uses file locking to prevent concurrent modification race conditions
   *
   * @throws {Error} If lock acquisition, changeset load, save, or lock release fails
   */
  async removeChange(id: string, elementId: StagedKey): Promise<void> {
    await this.removeChanges(id, [elementId]);
  }

  /**
   * Remove every change to any of `elementIds` in one write. The removal is one revision: it takes
   * one sequence number, and each removed change is kept as a tombstone.
   *
   * Uses file locking to prevent concurrent modification race conditions
   *
   * @throws {Error} If lock acquisition, changeset load, save, or lock release fails
   */
  async removeChanges(id: string, elementIds: StagedKey[]): Promise<void> {
    await this.removeMatching(id, matchesKeys(elementIds));
  }

  /**
   * Remove the changes with these sequence numbers in one write (one revision), keeping each as a
   * tombstone, as {@link removeChanges} does. Unlike it, other changes to the same element stay.
   */
  async removeChangesBySequence(id: string, sequences: number[]): Promise<number | undefined> {
    const wanted = new Set(sequences);
    return this.removeMatching(id, (change) => wanted.has(change.sequenceNumber));
  }

  /**
   * Undo {@link removeChangesBySequence}, under the changeset's file lock: re-stage the changes
   * with these sequence numbers from their tombstones (the ones that unstage at `removedAt` left)
   * and remove those tombstones. Anything staged since stays as it is; the revision is not lowered
   * (the unstage's number stays used). Tombstones that are no longer there are skipped.
   *
   * @returns The sequence numbers put back
   */
  async restoreUnstaged(id: string, sequences: number[], removedAt: number): Promise<number[]> {
    const wanted = new Set(sequences);
    return new FileLock(this.getChangesetPath(id)).withLock(async () => {
      const changeset = await this.load(id);
      if (!changeset) {
        throw new Error(`Changeset '${id}' not found`);
      }
      const isOurs = (t: UnstagedChange) => wanted.has(t.sequence) && t.removedAt === removedAt && !t.rewritten;
      const restored = changeset.unstaged.filter(isOurs);
      if (restored.length === 0) return [];
      const staged = withSequenceNumbers(changeset.changes, nextSequenceNumber(changeset));
      const taken = new Set(staged.map((c) => c.sequenceNumber));
      const back = restored
        .filter((t) => !taken.has(t.sequence))
        .map((t) => ({ ...t.change, sequenceNumber: t.sequence }) as StagedChange);
      changeset.changes = [...staged, ...back].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
      changeset.unstaged = changeset.unstaged.filter((t) => !isOurs(t));
      changeset.updateModified();
      await this.save(changeset);
      return back.map((c) => c.sequenceNumber);
    });
  }

  /**
   * Take the changes with these sequence numbers out of a plan because they landed as a part of it
   * (#1388), and record the part. Under the plan's file lock, on a fresh read: what was staged since
   * stays. The part's record is a file of its own (`landed/<part id>.yaml`, #2167), which also keeps
   * the sequence number the removal took and each change that left: metadata.yaml is not written
   * for it, so two branches that each land a part of the plan don't edit the same file. The removal
   * leaves no tombstones: these changes were not unstaged, they are in the base.
   *
   * @returns the sequence numbers of changes edited since they were copied, which stay staged
   */
  async removeLanded(id: string, landed: StagedChange[], part: LandedPart): Promise<number[]> {
    const landedBy = new Map(landed.map((c) => [c.sequenceNumber, changeContent(c)]));
    return new FileLock(this.getChangesetPath(id)).withLock(async () => {
      const changeset = await this.loadStaged(id);
      const numbered = withSequenceNumbers(changeset.changes);
      // A change edited since it was copied (a model_update folded into it keeps its number) is not
      // what landed: it stays, so the edit is not lost.
      const gone: StagedChange[] = [];
      const kept: number[] = [];
      for (const c of numbered) {
        const was = landedBy.get(c.sequenceNumber);
        if (was === undefined) continue;
        if (was === changeContent(c)) gone.push(c);
        else kept.push(c.sequenceNumber);
      }
      // Nothing left to take out (a retry after the trim already ran): no record, so no phantom part.
      if (gone.length === 0) return kept;
      const goneSequences = new Set(gone.map((c) => c.sequenceNumber));
      const record: LandedPart = {
        ...part,
        revision: nextSequenceNumber({ ...changeset, changes: numbered }),
        changes: gone.map((c) => ({ sequence: c.sequenceNumber, hash: landedChangeHash(c) })),
      };
      // The record first: if the plan's write fails after it, the load drops what the record names.
      await writeLandedRecord(this.getChangesetPath(id), record);
      changeset.lastSequence = record.revision;
      changeset.changes = numbered.filter((c) => !goneSequences.has(c.sequenceNumber));
      changeset.landed = [...(changeset.landed ?? []), record];
      await this.save(changeset);
      await recordChangesetWrite(this.rootPath, id);
      return kept;
    });
  }

  private async removeMatching(id: string, matches: (change: StagedChange) => boolean): Promise<number | undefined> {
    const changesetPath = this.getChangesetPath(id);
    const lock = new FileLock(changesetPath);

    try {
      return await lock.withLock(async () => {
        const changeset = await this.loadStaged(id);

        // Number any change that carries none by its position first, so the ones that stay keep
        // the numbers they had. Remaining changes are not renumbered.
        const numbered = withSequenceNumbers(changeset.changes);
        const removed = numbered.filter((c) => matches(c));
        changeset.changes = numbered.filter((c) => !matches(c));

        let removedAt: number | undefined;
        if (removed.length > 0) {
          // The unstage is a revision of its own: it takes the next sequence number, and each
          // removed change is kept as a tombstone so the plan before it can be rebuilt.
          const revision = nextSequenceNumber({ ...changeset, changes: numbered });
          removedAt = revision;
          changeset.lastSequence = revision;
          addTombstones(
            changeset,
            removed.map((c) => ({
              sequence: c.sequenceNumber,
              removedAt: revision,
              change: compactChange(c),
            }))
          );
        }

        changeset.updateModified();

        await this.save(changeset);
        await recordChangesetWrite(this.rootPath, id);
        return removedAt;
      }, { refuseWhenHeldBy: refuseWhileLanding(id) });
    } catch (error) {
      if (error instanceof ChangesetClosedToWritesError) throw error;
      const errorMessage = getErrorMessage(error);

      // Detect lock-specific errors
      if (errorMessage.includes("lock") || errorMessage.includes("timeout")) {
        const lockFilePath = path.join(changesetPath, ".lock");

        throw new Error(
          `Failed to remove change from changeset '${id}': Lock acquisition failed.\n` +
            `Error: ${errorMessage}\n\n` +
            `This usually means another dr process is modifying this changeset.\n` +
            `If no other processes are running, a stale lock file may exist.\n\n` +
            `To resolve:\n` +
            `  1. Wait for other operations to complete\n` +
            `  2. Check for running dr processes: ps aux | grep dr\n` +
            `  3. If no processes found, remove stale lock: rm "${lockFilePath}"\n` +
            `  4. Retry the operation`
        );
      }

      // Generic error with context
      throw new Error(
        `Failed to remove change from changeset '${id}': ${errorMessage}\n` +
          `Changeset path: ${changesetPath}`
      );
    }
  }

  /**
   * Update an existing change in-place within the changeset's changes.yaml
   *
   * Atomically replaces the change for the given elementId under a single file lock,
   * preventing data loss if the process is interrupted between a remove and add.
   * The original sequence number is preserved so commit-ordering is unaffected.
   *
   * @throws {Error} If changeset not found, elementId not found in changes, or I/O error
   */
  async updateChange(
    id: string,
    elementId: string,
    updated: Omit<StagedChange, "sequenceNumber">
  ): Promise<void> {
    const changesetPath = this.getChangesetPath(id);
    const lock = new FileLock(changesetPath);

    try {
      await lock.withLock(async () => {
        const changeset = await this.loadStaged(id);

        const index = changeset.changes.findIndex((c) => c.elementId === elementId);
        if (index === -1) {
          throw new Error(`No change for element '${elementId}' in changeset '${id}'`);
        }

        // Number every change first (an older changes.yaml may carry none), so the list is never
        // left half numbered. Spread the existing entry so runtime fields like sequenceNumber and
        // timestamp are preserved; `updated` omits sequenceNumber and cannot overwrite it.
        changeset.changes = withSequenceNumbers(changeset.changes, nextSequenceNumber(changeset));
        const existing = changeset.changes[index] as StagedChange;
        // The rewrite is a revision of its own, like an unstage: it takes the next sequence number,
        // and the version the change had is kept as a tombstone so the plan before it can be rebuilt.
        const rewrittenAt = nextSequenceNumber(changeset);
        changeset.lastSequence = rewrittenAt;
        addTombstones(changeset, [
          { sequence: existing.sequenceNumber, removedAt: rewrittenAt, change: compactChange(existing), rewritten: true },
        ]);
        changeset.changes[index] = {
          ...existing,
          ...updated,
          sequenceNumber: existing.sequenceNumber,
        } as StagedChange;

        changeset.updateModified();
        await this.save(changeset);
        await recordChangesetWrite(this.rootPath, id);
      }, { refuseWhenHeldBy: refuseWhileLanding(id) });
    } catch (error) {
      if (error instanceof ChangesetClosedToWritesError) throw error;
      const errorMessage = getErrorMessage(error);
      throw new Error(
        `Failed to update change in changeset '${id}': ${errorMessage}\n` +
          `Changeset path: ${changesetPath}`
      );
    }
  }

  /**
   * Change a changeset's name and/or description in place, under the changeset's file lock so a
   * concurrent stage cannot be lost. Staged changes are untouched.
   *
   * @returns The updated changeset
   * @throws {Error} If the changeset is not found, or on lock or I/O failure
   */
  async updateMetadata(
    id: string,
    patch: { name?: string; description?: string }
  ): Promise<Changeset> {
    const lock = new FileLock(this.getChangesetPath(id));
    return lock.withLock(async () => {
      const changeset = await this.load(id);
      if (!changeset) {
        throw new Error(`Changeset '${id}' not found`);
      }
      if (patch.name !== undefined) changeset.name = patch.name;
      if (patch.description !== undefined) changeset.description = patch.description || undefined;
      changeset.updateModified();
      await this.save(changeset);
      return changeset;
    });
  }

  /**
   * Declare the changeset's purpose (and, for a verification record, its plan and scope), replacing
   * any declared before, under the changeset's file lock.
   */
  async declarePurpose(id: string, declaration: PurposeDeclaration): Promise<Changeset> {
    const lock = new FileLock(this.getChangesetPath(id));
    return lock.withLock(async () => {
      const changeset = await this.load(id);
      if (!changeset) {
        throw new Error(`Changeset '${id}' not found`);
      }
      changeset.purpose = declaration.purpose;
      changeset.verifies = declaration.verifies;
      changeset.scope = declaration.scope;
      await this.save(changeset);
      return changeset;
    });
  }

  /**
   * Set the ids of the staged changesets this one depends on (#1292), replacing any set before,
   * under the changeset's file lock. An empty list clears it.
   */
  async setDependsOn(id: string, dependsOn: string[]): Promise<Changeset> {
    const lock = new FileLock(this.getChangesetPath(id));
    return lock.withLock(async () => {
      const changeset = await this.load(id);
      if (!changeset) {
        throw new Error(`Changeset '${id}' not found`);
      }
      if (dependsOn.length > 0) changeset.dependsOn = [...dependsOn];
      else delete changeset.dependsOn;
      changeset.updateModified();
      await this.save(changeset);
      return changeset;
    });
  }

  /**
   * Change the reviewer's verdicts under the changeset's file lock, so a concurrent stage or review
   * cannot be lost. `update` receives the freshly loaded changeset and its current decisions and
   * returns the new decisions (it may throw to refuse; nothing is written then). review.yaml is
   * removed when no decision is left.
   *
   * @returns The stored review, with `lastReviewedRevision`
   */
  async updateReview(
    id: string,
    update: (changeset: Changeset, decisions: Record<string, ReviewDecision>) => Record<string, ReviewDecision>
  ): Promise<ChangesetReview> {
    const changesetPath = this.getChangesetPath(id);
    const lock = new FileLock(changesetPath);
    return lock.withLock(async () => {
      const changeset = await this.load(id);
      if (!changeset) {
        throw new Error(`Changeset '${id}' not found`);
      }
      const decisions = update(changeset, { ...changeset.review.decisions });
      // A decision stamped now (atRevision = nextSequenceNumber) takes that sequence number, as an
      // unstage or rewrite does: the revision rises past it, so any later rewrite or unstage gets
      // removedAt > atRevision and the decision reads as made before it (see decisionIsCurrent).
      const revision = nextSequenceNumber(changeset);
      if (Object.values(decisions).some((d) => d.atRevision >= revision)) {
        changeset.lastSequence = revision;
        await this.save(changeset);
      }
      const reviewPath = path.join(changesetPath, REVIEW_FILE);
      await this.tracked(async () => {
        if (Object.keys(decisions).length === 0) {
          await rm(reviewPath, { force: true });
        } else {
          const sorted = Object.fromEntries(Object.entries(decisions).sort(([a], [b]) => Number(a) - Number(b)));
          await atomicWrite(reviewPath, stringifyStaged({ decisions: sorted }));
        }
      });
      return withLastReviewed(decisions);
    });
  }

  /** Reads review.yaml; a missing or unreadable file reads as no decisions (reported, not fatal). */
  private async readReviewFile(changesetPath: string): Promise<ChangesetReview> {
    const reviewPath = path.join(changesetPath, REVIEW_FILE);
    try {
      const content = await readIfThere(reviewPath);
      return content === undefined ? { decisions: {} } : readReview(yaml.parse(content));
    } catch (error) {
      console.warn(ansis.yellow(`⚠ Could not read ${reviewPath}: ${getErrorMessage(error)}; ignoring the review`));
      return { decisions: {} };
    }
  }

  /**
   * Remove every file in the changeset's directory except metadata.yaml and changes.yaml (and
   * dotfiles such as a lock): e.g. the base index, once a committed changeset is reverted and
   * nothing reads it again.
   *
   * @returns The names of the files removed
   */
  async removeSideFiles(id: string): Promise<string[]> {
    const changesetPath = this.getChangesetPath(id);
    if (!(await fileExists(changesetPath))) return [];
    const keep = new Set(["metadata.yaml", "changes.yaml"]);
    const removed: string[] = [];
    for (const entry of await readdir(changesetPath, { withFileTypes: true })) {
      if (keep.has(entry.name) || entry.name.startsWith(".") || !entry.isFile()) continue;
      await rm(path.join(changesetPath, entry.name), { force: true });
      removed.push(entry.name);
    }
    return removed;
  }

  /**
   * The changeset, read under its lock by a write that changes its staged changes: refused when it
   * is not staged, since a landing (or a discard) may have closed it while the write waited for the
   * lock (#1437). A write that reports success is in a staged changeset on disk.
   */
  private async loadStaged(id: string): Promise<Changeset> {
    const changeset = await this.load(id);
    if (!changeset) {
      throw new Error(`Changeset '${id}' not found`);
    }
    if (changeset.status !== "staged") {
      throw changesetNotStagedError({ ...changeset, id: changeset.id ?? id, name: changeset.name });
    }
    return changeset;
  }

  getChangesetPath(id: string): string {
    const sanitizedId = this.sanitizeId(id);
    return path.join(this.changesetsDir, sanitizedId);
  }

  /**
   * Get the root changesets directory
   */
  getChangesetsDir(): string {
    return this.changesetsDir;
  }

  /**
   * Sanitize changeset ID for safe use in file paths
   * Prevents path traversal by removing special characters and path separators
   */
  private sanitizeId(id: string): string {
    const sanitized = id
      .replace(/\.\./g, "") // Remove .. (parent directory)
      .replace(/^\/+/, "") // Remove leading slashes
      .replace(/^[A-Z]:\\/g, "") // Remove Windows drive letters
      .toLowerCase()
      .replace(/\s+/g, "-") // Replace spaces with hyphens
      .replace(/[^a-z0-9-]/g, ""); // Keep only alphanumeric and hyphens

    if (!sanitized) {
      throw new Error(
        `Invalid changeset ID '${id}': results in empty string after sanitization. ` +
          `ID must contain at least one alphanumeric character.`
      );
    }

    return sanitized;
  }
}
