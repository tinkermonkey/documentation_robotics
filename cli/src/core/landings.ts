/**
 * The record of what landed in a model: one small file per landed (or discarded) changeset in
 * `documentation-robotics/model/landings/`.
 *
 * manifest.yaml used to hold the whole history and the per-type element counts, so every landing
 * on one branch conflicted with every landing on another (#1619). A landing now adds a file of its
 * own, named for its time and changeset, so git merges two branches' landings without a conflict
 * and DR has nothing to resolve. Counts are not stored at all: they are worked out when read.
 *
 * A landing file holds the history entry (`name`, `committed_at`, `action`) and, for a landing that
 * reconciled the model with the code, the `reconciled` stamp (see reconciliation.ts).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import type { ChangesetHistoryEntry, ReconciledStamp } from "../types/index.js";
import { readChangesetHistoryEntry } from "./manifest.js";
import { readReconciledStamp } from "./reconciliation.js";
import { stringifyDrYaml } from "./dr-yaml.js";
import { writeFile } from "../utils/file-io.js";

/** What one landing file holds. */
export interface LandingRecord {
  entry: ChangesetHistoryEntry;
  reconciled?: ReconciledStamp;
}

/** The folder of landing files, for a project root. */
export function landingsDir(rootPath: string): string {
  return path.join(rootPath, "documentation-robotics", "model", "landings");
}

/** The file name of a landing: its time first, so a listing is in landing order. */
export function landingFileName(entry: ChangesetHistoryEntry): string {
  return landingFileNameAt(entry.name, entry.action, entry.committed_at.replace(/[^0-9A-Za-z]/g, ""));
}

/** A changeset's name as a landing file's name carries it (lossy: the same slug can stand for two names). */
export function landingSlug(name: string): string {
  return name
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 80);
}

function landingFileNameAt(
  name: string,
  action: string,
  stamp: string
): string {
  return `${stamp}-${action}-${landingSlug(name)}.yaml`;
}

/** A landing file's time stamp (`20261109T220053800Z`) as an ISO time, or undefined when it isn't one. */
function stampToIso(stamp: string): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z$/.exec(
    stamp
  );
  return m
    ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7] ?? "000"}Z`
    : undefined;
}

/**
 * The changesets that landed, from the names of landing files (a `git ls-tree` listing, say): each
 * landing slug with when it landed, when the file name says. A discarded changeset never landed.
 */
export function landedFromFileNames(
  files: Iterable<string>
): Map<string, string | undefined> {
  const landed = new Map<string, string | undefined>();
  for (const file of files) {
    const m = /^([0-9A-Za-z]+)-committed-(.+)\.yaml$/.exec(path.basename(file));
    if (!m) continue;
    // The same name can land more than once (and a directory listing is in no order): keep the latest.
    const at = stampToIso(m[1]);
    const before = landed.get(m[2]);
    if (!landed.has(m[2]) || (at && (!before || at > before))) landed.set(m[2], at);
  }
  return landed;
}

/**
 * The changesets landed in the model at `rootPath`, by landing slug with when they landed: the
 * landing files' names plus the manifest's own `changeset_history` (older models keep it there). Empty
 * when neither can be read.
 */
export async function readLandedNames(
  rootPath: string
): Promise<Map<string, string | undefined>> {
  // From the file names alone: a listing of a project with hundreds of landings parses none of them.
  const landed = landedFromFileNames(await landingFileNames(rootPath));
  try {
    const manifest = parse(
      await fs.readFile(
        path.join(rootPath, "documentation-robotics", "model", "manifest.yaml"),
        "utf-8"
      )
    ) as { changeset_history?: unknown } | null;
    for (const raw of Array.isArray(manifest?.changeset_history)
      ? manifest.changeset_history
      : []) {
      const entry = readChangesetHistoryEntry(raw);
      if (entry?.action === "committed" && !landed.has(landingSlug(entry.name)))
        landed.set(landingSlug(entry.name), entry.committed_at);
    }
  } catch {
    // No manifest, or one that doesn't parse: the landing files are what there is
  }
  return landed;
}

/** The file name a landing of `name` will have, with its time not yet known: what the preview names (#2188). */
export const LANDING_TIME_PLACEHOLDER = "<landing time>";
export function landingFileNamePattern(name: string): string {
  return landingFileNameAt(name, "committed", LANDING_TIME_PLACEHOLDER);
}

/** Every landing file on disk, oldest first. A file this CLI cannot read is skipped. */
export async function readLandings(rootPath: string): Promise<LandingRecord[]> {
  const dir = landingsDir(rootPath);
  let files: string[];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith(".yaml")).sort();
  } catch {
    return [];
  }
  const records: LandingRecord[] = [];
  for (const file of files) {
    try {
      const data = parse(await fs.readFile(path.join(dir, file), "utf-8")) as Record<string, unknown> | null;
      const entry = readChangesetHistoryEntry(data);
      if (!entry) continue;
      const reconciled = readReconciledStamp(data?.reconciled);
      records.push({ entry, ...(reconciled ? { reconciled } : {}) });
    } catch {
      // A damaged file is left alone; the rest of the history still reads
    }
  }
  records.sort((a, b) => a.entry.committed_at.localeCompare(b.entry.committed_at));
  return records;
}

/** The names of the landing files on disk, to tell which entries already have one without a check each. */
export async function landingFileNames(rootPath: string): Promise<Set<string>> {
  try {
    return new Set(await fs.readdir(landingsDir(rootPath)));
  } catch {
    return new Set();
  }
}

/**
 * Write the landing file for an entry unless it has one. The path of a file written is added to
 * `created`, so a rolled-back landing removes it.
 *
 * @returns true when a file was written
 */
export async function writeLanding(
  rootPath: string,
  entry: ChangesetHistoryEntry,
  reconciled?: ReconciledStamp,
  created?: Set<string>,
  existing?: Set<string>
): Promise<boolean> {
  const dir = landingsDir(rootPath);
  const name = landingFileName(entry);
  const file = path.join(dir, name);
  if (existing?.has(name)) return false;
  try {
    await fs.access(file);
    return false;
  } catch {
    // not there yet
  }
  if (created && !(existing && existing.size > 0)) {
    try {
      await fs.access(dir);
    } catch {
      created.add(path.resolve(dir));
    }
  }
  await fs.mkdir(dir, { recursive: true });
  await writeFile(
    file,
    stringifyDrYaml({
      name: entry.name,
      committed_at: entry.committed_at,
      action: entry.action,
      ...(reconciled ? { reconciled } : {}),
    })
  );
  created?.add(path.resolve(file));
  existing?.add(name);
  return true;
}

/**
 * Removes a changeset's earlier landing records once it has landed again (#2240): its `committed`
 * files other than `keep` (the landing just written), and the `discarded` files older relands wrote
 * after its first landing (a changeset is set back to staged only once it has landed, so a discard
 * of the same name after that is the marker). A landing file holds a name and no id, so a record
 * older than the changeset (`since`, when it was created) is another one's of that name and stays;
 * while two changesets share the name the caller passes `dryRun`, which only names the records (#2738). A reland lands the plan again; leaving the earlier
 * record beside the new one said it landed twice, and a record a merge of main brought back was
 * removed by hand. A record carrying a `reconciled` stamp stays unless the new landing made one:
 * it is the drift baseline. A file this CLI cannot read is left alone.
 *
 * @returns the removed files, relative to the project root; with `dryRun`, the ones it would have
 * removed, none of them touched
 */
export async function removeLandingsOf(
  rootPath: string,
  name: string,
  options: { keep: string; restamped: boolean; since: string; dryRun?: boolean }
): Promise<string[]> {
  const dir = landingsDir(rootPath);
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter((f) => f.endsWith(".yaml") && f !== options.keep).sort();
  } catch {
    return [];
  }
  const own: Array<{ file: string | null; entry: ChangesetHistoryEntry; stamped: boolean; at?: number }> = [];
  for (const file of names) {
    try {
      const data = parse(await fs.readFile(path.join(dir, file), "utf-8")) as Record<string, unknown> | null;
      const entry = readChangesetHistoryEntry(data);
      if (entry?.name === name && entry.committed_at >= options.since) own.push({ file, entry, stamped: Boolean(readReconciledStamp(data?.reconciled)) });
    } catch {
      // A damaged file is left alone
    }
  }
  const listed = await manifestHistoryOf(rootPath, name, options.since);
  own.push(...listed.own.map((o) => ({ ...o, file: null })));
  const firstLanding = own
    .filter((o) => o.entry.action === "committed")
    .map((o) => o.entry.committed_at)
    .sort()[0];
  if (firstLanding === undefined) return [];
  const removed = own.filter(
    (o) =>
      (o.entry.action === "committed" && (!o.stamped || options.restamped)) ||
      (o.entry.action === "discarded" && o.entry.committed_at > firstLanding)
  );
  const files = removed.flatMap((o) => (o.file === null ? [] : [o.file]));
  const entries = new Set(removed.flatMap((o) => (o.file === null ? [o.at!] : [])));
  if (options.dryRun) {
    return [
      ...files.map((file) => path.relative(rootPath, path.join(dir, file))),
      ...(entries.size > 0 ? ["documentation-robotics/model/manifest.yaml (changeset_history)"] : []),
    ];
  }
  for (const file of files) await fs.rm(path.join(dir, file), { force: true });
  if (entries.size > 0) await listed.drop(entries);
  return files.map((file) => path.relative(rootPath, path.join(dir, file)));
}

/**
 * A changeset's entries in the manifest's own `changeset_history`, where an older dr kept it until
 * the upgrade moves it (#2324), by the rules of {@link removeLandingsOf}; `drop` rewrites the
 * manifest without the entries at those positions.
 */
async function manifestHistoryOf(rootPath: string, name: string, since: string) {
  const file = path.join(rootPath, "documentation-robotics", "model", "manifest.yaml");
  let manifest: Record<string, unknown> | null = null;
  try {
    manifest = parse(await fs.readFile(file, "utf-8")) as Record<string, unknown> | null;
  } catch {
    // No manifest, or one that doesn't parse: the landing files are what there is
  }
  const history = Array.isArray(manifest?.changeset_history) ? manifest.changeset_history : [];
  const stamp = readReconciledStamp(manifest?.reconciled);
  const own = history.flatMap((raw, at) => {
    const entry = readChangesetHistoryEntry(raw);
    if (entry?.name !== name || entry.committed_at < since) return [];
    const stamped = entry.action === "committed" && stamp?.changeset === name && stamp.landed_at === entry.committed_at;
    return [{ entry, stamped, at }];
  });
  const drop = async (at: ReadonlySet<number>): Promise<void> => {
    const kept = history.filter((_, i) => !at.has(i));
    const next = { ...manifest, changeset_history: kept };
    if (kept.length === 0) delete (next as Record<string, unknown>).changeset_history;
    await writeFile(file, stringifyDrYaml(next));
  };
  return { own, drop };
}
