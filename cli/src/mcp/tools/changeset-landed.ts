/**
 * What changeset_commit and changeset_commit_preview say about a changeset's landing beyond the
 * landing summary:
 *
 * - A changeset that is already landed is a result, not an error (#1441): when it landed, the
 *   model files it wrote and whether they are committed to git. "Only a staged changeset can be
 *   committed" read as if the wrong changeset was named, and sent the agent looking for another.
 * Evidence that something is still writing into a staged changeset is core/changeset-write-activity.ts.
 */

import { readdir } from "node:fs/promises";
import path from "node:path";
import type { Change, Changeset } from "../../core/changeset.js";
import { sameField } from "../../core/field-values.js";
import { fieldsOf } from "../../core/landing-merge.js";
import { countStagedChanges } from "../../core/changeset-summary.js";
import { readStagedSourceReference } from "../../core/staged-source-reference.js";
import { typeToSnakeStem, type Model } from "../../core/model.js";
import { CANONICAL_LAYER_NAMES } from "../../core/layers.js";
import { AnnotationStore } from "../../core/annotation-store.js";
import { landingFileNamePattern } from "../../core/landings.js";
import type { StagingAreaManager } from "../../core/staging-area.js";
import { LANDED_PLAN_NEXT_STEP } from "../../core/changeset-write-refusal.js";
import { runGit, type GitRunner } from "./codebase-shared.js";

export interface AlreadyLanded {
  id: string;
  name: string;
  status: "already-landed";
  /** When it landed: the manifest's history, else the changeset's last change. */
  landedAt?: string;
  nothingToDo: string;
  /** What to do for a fix made after the landing (#2327): a new plan, landed last. */
  next: string;
  /** Said when reland: true was passed: why it was not applied. */
  relandRefused?: string;
  /** What was compared with the base to say so (#2259): each change checked, updates by the fields they changed. */
  compared: ComparedWithBase;
  /** The model files its changes are in, and its own folder, relative to the project root. */
  files: string[];
  /** Whether those files are committed to git (#1367): the ones git shows uncommitted, or why it can't tell. */
  git: { committed: true } | { committed: false; uncommitted: string[] } | { unknown: string };
}

/** The model files a changeset's changes are written to: each layer's type file, and relationships.yaml. */
async function filesOf(rootPath: string, changeset: Changeset): Promise<string[]> {
  const modelDir = path.join("documentation-robotics", "model");
  let layerDirs: string[] = [];
  try {
    layerDirs = (await readdir(path.join(rootPath, modelDir), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    // No model folder to read: the changeset's own folder is still named.
  }
  const files = new Set<string>();
  for (const change of changeset.changes) {
    if (change.type.startsWith("relationship-")) {
      files.add(path.join(modelDir, "relationships.yaml"));
      continue;
    }
    // An element delete can purge the relationships that name it, which rewrites relationships.yaml.
    if (change.type === "delete") files.add(path.join(modelDir, "relationships.yaml"));
    // Named as Model.saveLayer names a type's file: application_function.yaml for applicationfunction.
    const type = change.elementId.split(".")[1];
    // A layer with no folder yet (the model's first element there) gets the one Model.getLayer makes.
    const canonical = CANONICAL_LAYER_NAMES.indexOf(change.layerName as (typeof CANONICAL_LAYER_NAMES)[number]);
    const layerDir =
      layerDirs.find((dir) => dir.replace(/^\d+_/, "") === change.layerName) ??
      (canonical >= 0 ? `${String(canonical + 1).padStart(2, "0")}_${change.layerName}` : undefined);
    if (layerDir && type) {
      files.add(path.join(modelDir, layerDir, `${typeToSnakeStem(`${change.layerName}.${type}`, type)}.yaml`));
    }
  }
  if (changeset.id) files.add(path.join("documentation-robotics", "changesets", changeset.id));
  return [...files].sort();
}

/** What a landing wrote beyond the changeset's own changes, known only once it has landed. */
export interface LandingWrites {
  /** The landing record's file name in model/landings/, or `true` for a preview, which names it by pattern. */
  landingFile?: string | true;
  annotationsLanded?: boolean;
  /** Kept as-built changesets the landing marked recorded. */
  recordedChangesetIds?: string[];
  /** A reland's earlier landing records it removed, relative to the project root (#2240). */
  replacedLandings?: string[];
}

/** A landing's writes, from what `StagingAreaManager.commit` reported. */
export function landingWrites(result: { landingFile?: string; annotationsLanded?: number; recordedChangesetIds?: string[] }): LandingWrites {
  return {
    ...(result.landingFile ? { landingFile: result.landingFile } : {}),
    annotationsLanded: (result.annotationsLanded ?? 0) > 0,
    ...(result.recordedChangesetIds ? { recordedChangesetIds: result.recordedChangesetIds } : {}),
  };
}

/**
 * What a landing puts in the commit (#1367, #2188), relative to the project root: the model files
 * its changes are written to (a layer file the landing creates among them), relationships.yaml,
 * the manifest, the landing record (model/landings/), the changeset's own folder (which holds its
 * landed/ part records and staged annotations; git doesn't track it yet), the annotations it
 * lands and the as-built records it marks recorded. The README and layer reports are not generated
 * by a landing (#1748). `writes` is what a landing reported; without it the preview names what it
 * can know now, the landing record as a pattern (its time is the landing's).
 */
export async function filesToCommit(rootPath: string, changeset: Changeset, writes?: LandingWrites): Promise<string[]> {
  const files = new Set(await filesOf(rootPath, changeset));
  files.add(path.join("documentation-robotics", "model", "manifest.yaml"));
  const landings = path.join("documentation-robotics", "model", "landings");
  if (writes?.landingFile) {
    files.add(path.join(landings, writes.landingFile === true ? landingFileNamePattern(changeset.name) : writes.landingFile));
  }
  for (const id of writes?.recordedChangesetIds ?? []) files.add(path.join("documentation-robotics", "changesets", id));
  for (const file of writes?.replacedLandings ?? []) files.add(file);
  if (writes?.annotationsLanded) files.add(path.join("documentation-robotics", "annotations"));
  return [...files].sort();
}

/** The files a preview names: filesToCommit, and what the landing would write that the changes alone don't show. */
export async function previewFilesToCommit(rootPath: string, changeset: Changeset, manager: StagingAreaManager): Promise<string[]> {
  const staged = changeset.id ? await AnnotationStore.forChangeset(path.join(rootPath, "documentation-robotics", "changesets", changeset.id)).list().catch(() => []) : [];
  return filesToCommit(rootPath, changeset, {
    landingFile: true,
    annotationsLanded: staged.length > 0,
    recordedChangesetIds: await manager.verificationsOf(changeset),
  });
}

/** What was compared, in a sentence: "2 change(s) - 1 added element(s) there, 1 updated element(s) holding their new values (id: description)". */
function describeCompared(compared: ComparedWithBase): string {
  const parts = [
    compared.added ? `${compared.added} added element(s) there` : "",
    compared.updated ? `${compared.updated} updated element(s) holding their new values${compared.updates.length ? ` (${compared.updates.map((u) => `${u.id}: ${u.fields.join(", ") || "no field"}`).join("; ")}${compared.updated > compared.updates.length ? "; ..." : ""})` : ""}` : "",
    compared.deleted ? `${compared.deleted} deleted element(s) gone` : "",
    compared.relationshipsAdded ? `${compared.relationshipsAdded} added link(s) there` : "",
    compared.relationshipsDeleted ? `${compared.relationshipsDeleted} deleted link(s) gone` : "",
  ].filter(Boolean);
  return `${compared.changes} change(s)${parts.length ? ` - ${parts.join(", ")}` : ""}`;
}

/** A changeset that is already landed, as a result: nothing is left to do. */
export async function alreadyLandedResult(
  model: Model,
  changeset: Changeset,
  git: GitRunner = runGit,
  reland = false
): Promise<AlreadyLanded> {
  const landedAt =
    [...(model.manifest.changeset_history ?? [])]
      .reverse()
      .find((entry) => entry.name === changeset.name && entry.action === "committed")?.committed_at ?? changeset.modified;
  const files = await filesOf(model.rootPath, changeset);
  const { compared } = compareWithBase(model, changeset);
  // Every untracked file by name, not its folder, so each file the landing wrote can be checked.
  const status = await git(["status", "--porcelain", "--untracked-files=all", "--", ...files], model.rootPath);
  const uncommitted = status.ok
    ? status.stdout
        .split("\n")
        .map((line) => line.slice(3).trim())
        .filter(Boolean)
    : [];
  return {
    id: changeset.id!,
    name: changeset.name,
    status: "already-landed",
    ...(landedAt ? { landedAt } : {}),
    nothingToDo:
      `'${changeset.name}' is already landed${landedAt ? ` (at ${landedAt})` : ""}: its changes are in the base model, so ` +
      `there is nothing to land. This is the changeset that was named, not a wrong one. Compared with the base: ${describeCompared(compared)}.`,
    next: LANDED_PLAN_NEXT_STEP,
    ...(reland
      ? {
          relandRefused:
            `reland: true was not applied: the landing of '${changeset.name}' is present in the base model, and a reland lands a plan again ` +
            `only when its changes are missing from the base. ${LANDED_PLAN_NEXT_STEP}`,
        }
      : {}),
    compared,
    files,
    git: !status.ok
      ? { unknown: `git status failed: ${status.error}` }
      : uncommitted.length > 0
        ? { committed: false, uncommitted }
        : { committed: true },
  };
}

/** What `compareWithBase` checked, for the answer that says a landing is all in the base. */
export interface ComparedWithBase {
  /** Elements and links compared with the base, each counted once (countStagedChanges, #2697). */
  changes: number;
  added: number;
  /** Elements whose updates were compared (one per element, however many updates it had). */
  updated: number;
  deleted: number;
  relationshipsAdded: number;
  relationshipsDeleted: number;
  /** The updated elements with the fields compared, the first `COMPARED_UPDATES_LISTED` of them. */
  updates: Array<{ id: string; fields: string[] }>;
}

const COMPARED_UPDATES_LISTED = 20;

/** The fields an update changed (before against after), or every field it records when it has no `before`. */
function fieldsChangedBy(change: Change): Map<string, unknown> {
  const after = fieldsOf(change.after as Record<string, unknown>);
  const before =
    change.before && typeof change.before === "object" ? fieldsOf(change.before as Record<string, unknown>) : undefined;
  if (!before) return after;
  const changed = new Map<string, unknown>();
  for (const [name, value] of after) if (!sameField(before.get(name), value)) changed.set(name, value);
  // A field the update cleared is a change too: its `after` is "nothing".
  // A source reference the snapshot does not mention is the element's own, not cleared.
  const mentionsReference = readStagedSourceReference(change.after).present;
  for (const name of before.keys()) {
    if (name === "source_reference" && !mentionsReference) continue;
    if (!after.has(name) && !sameField(before.get(name), undefined)) changed.set(name, undefined);
  }
  return changed;
}

/**
 * Compares each change of a committed changeset with the base model (#1662, #2259): an add whose
 * element is not there, an update whose changed fields do not hold their `after` values (the
 * element existing is not enough: a landing lost in a merge leaves the old element behind), a
 * delete whose element still is, a relationship add whose link is not there, a relationship delete
 * whose link still is. `missing` is empty when the landing is all in the base; `compared` says what
 * was checked. Each element and link is compared once: several updates to one element compare as
 * one (the last value each field was given stands), and a link by its last change. A change made undone by a later change reads as missing too; the answer that lists them says so.
 */
export function compareWithBase(model: Model, changeset: Changeset): { missing: string[]; compared: ComparedWithBase } {
  const ordered = changeset.changes
    .map((change, index) => ({ change, index }))
    .sort(
      (a, b) =>
        ((a.change as { sequenceNumber?: number }).sequenceNumber ?? a.index) -
        ((b.change as { sequenceNumber?: number }).sequenceNumber ?? b.index)
    )
    .map(({ change }) => change);
  // The last change that names each element or link: it is read once, there, an update with every field set so far.
  const lastIndex = new Map<string, number>();
  const expected = new Map<string, Map<string, unknown>>();
  ordered.forEach((change, index) => {
    // A link's elementId is its triple (source::predicate::target), so the two never collide.
    lastIndex.set(change.elementId, index);
    if (change.type === "relationship-add" || change.type === "relationship-delete") return;
    if (change.type === "update" && change.after) {
      const fields = expected.get(change.elementId) ?? new Map<string, unknown>();
      for (const [name, value] of fieldsChangedBy(change)) fields.set(name, value);
      expected.set(change.elementId, fields);
    } else if (change.type === "add" || change.type === "delete") {
      expected.delete(change.elementId);
    }
  });

  const missing: string[] = [];
  const { byOperation, total } = countStagedChanges(changeset.changes);
  const compared: ComparedWithBase = {
    changes: total,
    added: byOperation.add ?? 0,
    updated: byOperation.update ?? 0,
    deleted: byOperation.delete ?? 0,
    relationshipsAdded: byOperation["relationship-add"] ?? 0,
    relationshipsDeleted: byOperation["relationship-delete"] ?? 0,
    updates: [],
  };
  ordered.forEach((change, index) => {
    if (change.type === "relationship-add" || change.type === "relationship-delete") {
      if (lastIndex.get(change.elementId) !== index) return;
      const [source, predicate, target] = change.elementId.split("::");
      const there = model.relationships.find(source, target, predicate).length > 0;
      if (there !== (change.type === "relationship-add")) missing.push(`${change.type} ${change.elementId}`);
      return;
    }
    const element = model.getElementById(change.elementId);
    if (change.type === "update") {
      // Only the last change to the element reads it: earlier updates' fields are in `expected`.
      if (lastIndex.get(change.elementId) !== index) return;
      if (!element) {
        missing.push(`update ${change.elementId} (element not in the base)`);
        return;
      }
      const base = fieldsOf(element.toJSON() as unknown as Record<string, unknown>);
      const fields = [...(expected.get(change.elementId)?.keys() ?? [])];
      if (compared.updates.length < COMPARED_UPDATES_LISTED) compared.updates.push({ id: change.elementId, fields });
      const differing = fields.filter((name) => !sameField(base.get(name), expected.get(change.elementId)!.get(name)));
      if (differing.length > 0) missing.push(`update ${change.elementId} (${differing.join(", ")})`);
      return;
    }
    // Only the last change that names an element says whether it is there: a delete a later add undid, or an add
    // a later delete removed, is not missing. A later update reads the element itself.
    if (lastIndex.get(change.elementId) !== index) return;
    if ((element !== undefined) !== (change.type !== "delete")) missing.push(`${change.type} ${change.elementId}`);
  });
  return { missing, compared };
}

/** The changes of a committed changeset that the base model does not show (see `compareWithBase`). */
export function changesMissingFromBase(model: Model, changeset: Changeset): string[] {
  return compareWithBase(model, changeset).missing;
}

/** The answer for a committed changeset whose changes are not all in the base: what is missing and how to land it again. */
export function notInBaseResult(changeset: Changeset, missing: string[], listed = 10) {
  const { total } = countStagedChanges(changeset.changes);
  return {
    id: changeset.id!,
    name: changeset.name,
    status: "landed-not-in-base" as const,
    missing: { total: missing.length, of: total, changes: missing.slice(0, listed) },
    note:
      `'${changeset.name}' is marked landed, but ${missing.length} of its ${total} change(s) are not in the base model ` +
      "(a landing lost in a merge or reset of the model files, or later changes that undid them: a field of an update edited since counts). Nothing was changed.",
    next:
      `If they should be there, changeset_commit with changeset: "${changeset.name}" and reland: true sets it back to staged ` +
      "and lands it again, replacing its earlier landing record. Check the missing changes first: one a later change undid would be put back, and an update to a field the base has edited since is refused as a conflict, naming the field. " +
      "A landing lost to a merge of main is usually a merge without DR's model merge driver: project_status says how to finish one that left conflict markers. " +
      `For a fix made after the landing, not a lost landing: ${LANDED_PLAN_NEXT_STEP}`,
  };
}
