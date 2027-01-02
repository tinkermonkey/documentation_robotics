/**
 * The records of a plan's landed parts (#1388, #2167), one file per part.
 *
 * Landing a part of a plan writes a new changeset (`<plan>-landed-<hash>`) and takes the part's
 * changes out of the plan. Two branches that each land a part of the same plan used to collide:
 * both named their part `<plan>-landed-N` with the same N, and both appended to the plan's
 * `landed:` list (and bumped its `lastSequence`) in `metadata.yaml`, so the merge conflicted.
 *
 * Now a part is named by a short hash of its changes (and a nonce, so identical parts differ), and its record is a file of its own,
 * `landed/<part id>.yaml` in the plan's folder: two branches never write the same file. The record
 * lists each change that left the plan (its sequence and a hash of its content), so a change that
 * git's union merge of `changes.yaml` brings back (one branch removed its line, the other edited a
 * neighbouring one) is dropped on load instead of being staged again (see dropLandedChanges). Its
 * `revision` is the number the removal took, so the plan's next sequence number is computed from the
 * records rather than stored in `metadata.yaml`.
 *
 * Plans whose parts landed before this keep their `landed:` list in `metadata.yaml`; it is read
 * beside the files and never rewritten into them, and their `-landed-N` names keep working.
 */

import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { hasConflictMarkers } from "./model-merge-conflicts.js";
import yaml from "yaml";
import { atomicWrite, ensureDir } from "../utils/file-io.js";
import { isLinkChange, type LandedPart, type StagedChange } from "./changeset.js";
import { movedFrom } from "./landing-merge.js";

/** The folder of a plan's landed-part records, inside the plan's changeset folder. */
export const LANDED_DIR = "landed";

/** JSON with sorted keys, so two copies of one change hash the same. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v
  );
}

/**
 * What a staged change does, without its bookkeeping (number, time): two copies compare equal. The element a
 * change was made on (`madeOn`) counts only where the change moves it here: an older version drops it from a plan it
 * writes, and an edit or a link is the same without.
 */
export function changeContent(change: StagedChange): string {
  return stableJson({ type: change.type, elementId: change.elementId, layerName: change.layerName, before: change.before, after: change.after, madeOn: isLinkChange(change) ? undefined : movedFrom(change) });
}

/** A short hash of a change's content, as a landed-part record keeps it. */
export function landedChangeHash(change: StagedChange): string {
  return createHash("sha256").update(changeContent(change)).digest("hex").slice(0, 16);
}

/** Whether a landed part has a record file of its own (a part that landed before #2167 is in metadata.yaml). */
export function hasRecordFile(part: LandedPart): boolean {
  return Array.isArray(part.changes);
}

/**
 * The plan's name when `name` reads as a landed part of it (landedPartName, and the older `-landed-N`),
 * else null. A plan may be given such a name, so a caller also checks that the named plan is there.
 */
export function partParentName(name: string): string | null {
  return /^(.+)-landed-(?:[0-9a-f]{8,16}(?:-\d+)?|\d+)$/.exec(name)?.[1] ?? null;
}

/**
 * The name of the changeset that lands a part of `planName`: `<plan>-landed-<hash>`, the hash of the
 * plan's id, the part's changes and a nonce. Different parts never pick the same name, and neither
 * do two branches that land exactly the same part: the nonce is the part's own, so after a merge the
 * plan lists two parts under two names (#2302). Nothing reads the hash back; the name is only a
 * label that does not collide. When the name is taken, a longer hash, then a counter.
 */
export function landedPartName(
  planName: string,
  planId: string,
  changes: StagedChange[],
  taken: ReadonlySet<string>,
  nonce: string = randomBytes(8).toString("hex")
): string {
  const hash = createHash("sha256")
    .update(planId)
    .update(nonce)
    .update(stableJson([...changes].sort((a, b) => a.sequenceNumber - b.sequenceNumber).map((c) => [c.sequenceNumber, changeContent(c)])))
    .digest("hex");
  for (const length of [8, 12, 16]) {
    const name = `${planName}-landed-${hash.slice(0, length)}`;
    if (!taken.has(name)) return name;
  }
  const base = `${planName}-landed-${hash.slice(0, 16)}`;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function recordFile(changesetPath: string, partId: string): string {
  // A changeset id is `changeset-<time>-<random>`: safe as a file name, but never trusted as a path.
  return path.join(changesetPath, LANDED_DIR, `${partId.replace(/[^A-Za-z0-9._-]/g, "_")}.yaml`);
}

/** Writes a landed part's record to its own file in the plan's folder. */
export async function writeLandedRecord(changesetPath: string, part: LandedPart): Promise<void> {
  await ensureDir(path.join(changesetPath, LANDED_DIR));
  await atomicWrite(recordFile(changesetPath, part.id), yaml.stringify(part));
}

/**
 * A plan's landed-part records, oldest first. A record that can't be read or isn't a record throws,
 * naming the file and what to do: a record dropped from the read would bring the changes it names
 * back into the plan, where they land twice. The plan then fails to load, so a changeset list
 * reports it as unreadable (listWithProblems) and landing it is refused until the record is fixed.
 */
export async function readLandedRecords(changesetPath: string): Promise<LandedPart[]> {
  let names: string[];
  try {
    names = (await readdir(path.join(changesetPath, LANDED_DIR))).filter((n) => n.endsWith(".yaml"));
  } catch {
    return [];
  }
  const records: LandedPart[] = [];
  for (const name of names) {
    const file = path.join(changesetPath, LANDED_DIR, name);
    const next =
      `Fix it, keeping one copy of the record (git checkout <branch> -- ${file}), ` +
      `so the changes it names stay out of the plan; the plan can't be read or landed until then.`;
    let text: string;
    try {
      text = await readFile(file, "utf-8");
    } catch (error) {
      throw new Error(`the landed-part record ${name} could not be read (${file}): ${error instanceof Error ? error.message : String(error)}. ${next}`);
    }
    if (hasConflictMarkers(text)) {
      throw new Error(`the landed-part record ${name} has git conflict markers (${file}). ${next}`);
    }
    let parsed: LandedPart | null;
    try {
      parsed = yaml.parse(text) as LandedPart | null;
    } catch (error) {
      throw new Error(`the landed-part record ${name} is not valid YAML (${file}): ${error instanceof Error ? error.message : String(error)}. ${next}`);
    }
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || !Array.isArray(parsed.changes)) {
      throw new Error(`the landed-part record ${name} is not a record: it needs an id and a list of changes (${file}). ${next}`);
    }
    records.push(parsed);
  }
  return records.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id.localeCompare(b.id));
}

/** The highest revision the records took, or -1. */
export function landedRevision(records: LandedPart[]): number {
  return Math.max(-1, ...records.map((r) => (typeof r.revision === "number" ? r.revision : -1)));
}

/**
 * The staged changes without the ones a record says landed (same sequence number and content). A
 * change edited since it was copied into the part (a model_update folded into it keeps its number)
 * is not what landed, so it stays.
 */
export function dropLandedChanges<T extends StagedChange>(changes: T[], records: LandedPart[]): T[] {
  const landed = new Map<number, Set<string>>();
  for (const record of records) {
    for (const entry of record.changes ?? []) {
      if (typeof entry?.sequence !== "number" || typeof entry.hash !== "string") continue;
      const hashes = landed.get(entry.sequence) ?? new Set<string>();
      hashes.add(entry.hash);
      landed.set(entry.sequence, hashes);
    }
  }
  if (landed.size === 0) return changes;
  return changes.filter((c) => {
    if (typeof c.sequenceNumber !== "number") return true;
    const hashes = landed.get(c.sequenceNumber);
    return !hashes || !hashes.has(landedChangeHash(c));
  });
}
