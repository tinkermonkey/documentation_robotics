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

function landingFileNameAt(name: string, action: string, stamp: string): string {
  const slug = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 80);
  return `${stamp}-${action}-${slug}.yaml`;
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
  await fs.writeFile(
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
