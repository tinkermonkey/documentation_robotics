/**
 * A codebase_extract run limited to some of its range's files (`files` with `since`, #2444): which files the entries name, what
 * they leave out, and keeping a limited run from being gone on with, or read, as a run of the whole range. The limit is applied to
 * git's account of the range before anything reads it, so cards, deletions, suggestions and the record cover only those files.
 */

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { DR_OWN_DIRS, inDirs, type CodeChangesResult } from "../../analyzers/code-changes.js";
import { fileMatches } from "../../analyzers/suggestions.js";
import type { ImpactedSymbol } from "../../analyzers/types.js";
import type { StagingAreaManager } from "../../core/staging-area.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { LAST_RUN_FILE, PENDING_FILE, cardsPath, extractDir, readJson, runCallArgs, type LimitedTo, type StoredCards } from "./codebase-extract-records.js";

/** How many left-out files the answer names; `list: "leftOut"` has them all. */
const LEFT_OUT_SHOWN = 10;

export const LIMITED_NOTE =
  "This run was limited by files: cards, counts, candidate deletes, suggestions and the record cover only the range files listed as in it, " +
  "so it is not the whole change (nor its DR model check), and says nothing of the files left out. A symbol moved into a left-out file reads as removed.";

/** A run's limit as applied to the range it read now. */
export interface RangeLimit {
  limitedTo: LimitedTo;
  leftOut: string[];
  /** Entries that name no file the range changed, each with why. */
  notMatched: Array<{ file: string; why: string }>;
}

/** The real path of a file or of its nearest folder that exists, so a root reached through a symlink (macOS /var) compares. */
function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realPath(parent), path.basename(file));
  }
}

/** The `files` entries of a call, relative to the codebase root, sorted, each once; undefined when the call names none. */
export function askedEntries(files: readonly string[] | undefined, codebaseRoot: string): string[] | undefined {
  if (!files) return undefined;
  // The schema refuses it too; a run that took it for "no files" would read the whole range.
  if (files.length === 0) {
    throw new CLIError("codebase_extract: files is an empty list: leave it out to read every file", ErrorCategory.USER, ["Name files, folders or globs, or leave files out"]);
  }
  const root = realPath(codebaseRoot);
  const entries = files.map((file) => {
    let entry = file.replace(/\\/g, "/");
    if (path.isAbsolute(entry)) {
      const inside = path.relative(root, realPath(entry)).split(path.sep).join("/");
      if (inside && inside !== ".." && !inside.startsWith("../") && !path.isAbsolute(inside)) entry = inside;
    }
    return entry.replace(/^(\.\/)+/, "");
  });
  return [...new Set(entries)].sort();
}

/** Whether two runs are limited to the same entries: two runs of the whole range are. */
export function sameLimit(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** The limit a changeset's record holds: its run's here, else what its metadata says it was limited to. */
export async function limitHeld(
  projectRoot: string,
  changeset: { id?: string; scope?: { limitedTo?: string[] } } | null,
  stored: StoredCards | null
): Promise<string[] | undefined> {
  const record = stored ?? (changeset?.id ? await readJson<StoredCards>(cardsPath(projectRoot, changeset.id)) : null);
  return record ? record.limitedTo?.asked : changeset?.scope?.limitedTo;
}

/** Why an entry names no file the range changed. */
function notMatchedWhy(entry: string, ofRange: readonly string[], codebaseRoot: string): string {
  if (path.isAbsolute(entry) || entry === ".." || entry.startsWith("../")) return "outside the codebase";
  if (inDirs(entry.replace(/\/+$/, ""), DR_OWN_DIRS)) return "in DR's own folder, which no run reads";
  // git names files from the repository's top; a codebase in a folder of it names them from that folder.
  const under = ofRange.find((file) => entry.endsWith(`/${file}`));
  if (under) return `paths are from the codebase root: did you mean "${under}"?`;
  if (/[*?[\]{}]/.test(entry) || entry.endsWith("/")) return "no file it matches changed in the range";
  return existsSync(path.join(codebaseRoot, entry)) ? "the range did not change it" : "no such file, here or among the files the range changed";
}

/**
 * The range's files a run's entries name, and the ones they leave out. An entry names a file, a folder or a glob; a deleted file
 * is named like any other, and a rename comes with both its paths.
 *
 * @throws CLIError when no entry names a file the range changed: an empty run would read as a clean one
 */
export function limitRange(changes: Pick<CodeChangesResult, "changed" | "deleted">, asked: string[], since: string, codebaseRoot: string): RangeLimit {
  const ofRange = [...new Set([...changes.changed, ...changes.deleted.keys()])].sort();
  const inLimit = new Set<string>();
  const notMatched: RangeLimit["notMatched"] = [];
  for (const entry of asked) {
    const named = ofRange.filter((file) => fileMatches(file, [entry]));
    if (named.length === 0) notMatched.push({ file: entry, why: notMatchedWhy(entry, ofRange, codebaseRoot) });
    for (const file of named) inLimit.add(file);
  }
  for (const [from, to] of changes.deleted) {
    if (to === null || (!inLimit.has(from) && !inLimit.has(to))) continue;
    inLimit.add(from);
    inLimit.add(to);
  }
  const files = ofRange.filter((file) => inLimit.has(file));
  if (files.length === 0) {
    throw new CLIError(
      `codebase_extract: files names no file the range since ${since} changed (${ofRange.length} changed or deleted). Nothing was staged or created`,
      ErrorCategory.USER,
      [
        ...notMatched.map((n) => `${n.file}: ${n.why}`),
        `Name files the range changed, from the codebase root (git diff --name-only --no-renames --relative <base> <head>), or leave files out to read the whole range`,
      ]
    );
  }
  const leftOut = ofRange.filter((file) => !inLimit.has(file));
  return { limitedTo: { asked, files, leftOut: leftOut.length }, leftOut, notMatched };
}

/** `scope.limitedTo` of an answer: of a run (with its files) or of a read of its record. */
export function limitBlock(limit: RangeLimit | LimitedTo): Record<string, unknown> {
  const run = "limitedTo" in limit ? limit : null;
  const held = run ? run.limitedTo : (limit as LimitedTo);
  return {
    note: LIMITED_NOTE,
    inRange: held.files.length,
    leftOut: {
      total: held.leftOut,
      ...(run ? { files: run.leftOut.slice(0, LEFT_OUT_SHOWN) } : {}),
      ...(held.leftOut > (run ? LEFT_OUT_SHOWN : 0) ? { more: 'Call codebase_extract with list: "leftOut" for every file left out.' } : {}),
    },
    ...(run?.notMatched.length ? { notMatched: run.notMatched } : {}),
  };
}

/** The sentence a limited run's message opens with. */
export function limitSentence(limit: LimitedTo): string {
  return (
    `Limited by files to ${limit.files.length} of the ${limit.files.length + limit.leftOut} file(s) the range changed: ` +
    `this is not the whole change (scope.limitedTo). `
  );
}

/**
 * The analyzer's changed symbols and callers of a limited run: the symbols in its files, and the callers reached from them that are
 * not themselves in a changed file it leaves out.
 */
export function limitDetection<T extends { seeds?: Set<string>; seedFiles?: Map<string, string>; impacted: ImpactedSymbol[] }>(
  detection: T,
  files: ReadonlySet<string>,
  rangeChanged: ReadonlySet<string>
): T {
  if (!detection.seeds) return detection;
  const seedFiles = new Map([...(detection.seedFiles ?? [])].filter(([, file]) => files.has(file)));
  const seeds = new Set([...detection.seeds].filter((name) => seedFiles.has(name)));
  const reached = new Set(seeds);
  const impacted: ImpactedSymbol[] = [];
  for (const caller of [...detection.impacted].sort((a, b) => a.hop - b.hop)) {
    if (caller.viaQualifiedName && !reached.has(caller.viaQualifiedName)) continue;
    if (caller.file && rangeChanged.has(caller.file) && !files.has(caller.file)) continue;
    reached.add(caller.qualifiedName);
    impacted.push(caller);
  }
  return { ...detection, seeds, seedFiles, impacted };
}

/**
 * For a decision that names neither files nor a changeset, when the last run here was limited: the active changeset when that run
 * is its own (the decision goes on in it), else a refusal, since without them the decision would cover the whole range. Null when
 * the last run was of the whole range, which the decision then goes on as before. The twin of rangeLeftOut (#2675), for files.
 */
export async function limitLeftOut(call: {
  projectRoot: string;
  manager: StagingAreaManager;
  head: string;
  /** The staged as-built records with a run at this commit. */
  runs: Array<{ id?: string }>;
}): Promise<{ changeset: string } | null> {
  const { projectRoot, manager, head } = call;
  const dir = extractDir(projectRoot);
  const records: StoredCards[] = [];
  for (const file of [PENDING_FILE, LAST_RUN_FILE]) {
    const record = await readJson<StoredCards>(path.join(dir, file));
    if (record) records.push(record);
  }
  for (const run of call.runs) {
    const record = await readJson<StoredCards>(cardsPath(projectRoot, run.id!));
    if (record) records.push(record);
  }
  const [last] = records.filter((r) => r.gitHead === head).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!last?.limitedTo) return null;
  if (last.changesetId && last.changesetId === (await manager.getActiveId())) return { changeset: last.changesetName };
  throw new CLIError(
    `The last run here was limited by files ('${last.changesetName}', limited to ${last.limitedTo.files.length} file(s) of its range): a decision that names neither files nor changeset would cover the whole range instead. Nothing was read, staged or recorded`,
    ErrorCategory.USER,
    [
      `To decide in that run, repeat the call with ${runCallArgs({ changeset: last.changesetName, since: last.since })}`,
      "For the whole range, run codebase_extract with since and no files or decisions first, then decide on its cards",
    ]
  );
}
