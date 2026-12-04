/**
 * What changeset_commit and changeset_commit_preview say about a changeset's landing beyond the
 * landing summary:
 *
 * - A changeset that is already landed is a result, not an error (#1441): when it landed, the
 *   model files it wrote and whether they are committed to git. "Only a staged changeset can be
 *   committed" read as if the wrong changeset was named, and sent the agent looking for another.
 * Evidence that something is still writing into a staged changeset is core/changeset-write-activity.ts.
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { Changeset } from "../../core/changeset.js";
import { typeToSnakeStem, type Model } from "../../core/model.js";
import { runGit, type GitRunner } from "./codebase-shared.js";

export interface AlreadyLanded {
  id: string;
  name: string;
  status: "already-landed";
  /** When it landed: the manifest's history, else the changeset's last change. */
  landedAt?: string;
  nothingToDo: string;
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
    const layerDir = layerDirs.find((dir) => dir.replace(/^\d+_/, "") === change.layerName);
    if (layerDir && type) {
      files.add(path.join(modelDir, layerDir, `${typeToSnakeStem(`${change.layerName}.${type}`, type)}.yaml`));
    }
  }
  if (changeset.id) files.add(path.join("documentation-robotics", "changesets", changeset.id));
  return [...files].sort();
}

/**
 * What a landing puts in the commit (#1367): the model files its changes were written to, the
 * manifest (the landing records it in the history and counts), the changeset's own folder, which
 * git doesn't track yet, and the README and layer reports the landing regenerates (#1649) when the
 * project keeps them in git. Relative to the project root.
 */
export async function filesToCommit(rootPath: string, changeset: Changeset, git: GitRunner = runGit): Promise<string[]> {
  const files = new Set(await filesOf(rootPath, changeset));
  files.add(path.join("documentation-robotics", "model", "manifest.yaml"));
  for (const generated of await generatedFiles(rootPath, git)) files.add(generated);
  return [...files].sort();
}

/** The generated README and reports folder that exist and that git doesn't ignore (all of them outside git). */
async function generatedFiles(rootPath: string, git: GitRunner): Promise<string[]> {
  const readme = path.join("documentation-robotics", "README.md");
  const reports = path.join("documentation-robotics", "reports");
  const kept: string[] = [];
  for (const file of [readme, reports]) {
    if (!existsSync(path.join(rootPath, file))) continue;
    // check-ignore -q succeeds only for an ignored path; any failure (not ignored, no git) keeps it.
    const probe = file === reports ? path.join(file, "layer-report.md") : file;
    const ignored = await git(["check-ignore", "-q", "--", probe], rootPath);
    if (!ignored.ok) kept.push(file);
  }
  return kept;
}

/** A changeset that is already landed, as a result: nothing is left to do. */
export async function alreadyLandedResult(
  model: Model,
  changeset: Changeset,
  git: GitRunner = runGit
): Promise<AlreadyLanded> {
  const landedAt =
    [...(model.manifest.changeset_history ?? [])]
      .reverse()
      .find((entry) => entry.name === changeset.name && entry.action === "committed")?.committed_at ?? changeset.modified;
  const files = await filesOf(model.rootPath, changeset);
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
      "there is nothing to land. This is the changeset that was named, not a wrong one.",
    files,
    git: !status.ok
      ? { unknown: `git status failed: ${status.error}` }
      : uncommitted.length > 0
        ? { committed: false, uncommitted }
        : { committed: true },
  };
}

/**
 * The changes of a committed changeset that the base model does not show (#1662): an add or update
 * whose element is not there, a delete whose element still is, a relationship add whose link is
 * not there, a relationship delete whose link still is. Empty when the landing is all in the base.
 * A change made undone by a later change reads as missing too; the answer that lists them says so.
 */
export function changesMissingFromBase(model: Model, changeset: Changeset): string[] {
  const missing: string[] = [];
  for (const change of changeset.changes) {
    if (change.type === "relationship-add" || change.type === "relationship-delete") {
      const [source, predicate, target] = change.elementId.split("::");
      const there = model.relationships.find(source, target, predicate).length > 0;
      if (there !== (change.type === "relationship-add")) missing.push(`${change.type} ${change.elementId}`);
      continue;
    }
    const there = model.getElementById(change.elementId) !== undefined;
    if (there !== (change.type !== "delete")) missing.push(`${change.type} ${change.elementId}`);
  }
  return missing;
}

/** The answer for a committed changeset whose changes are not all in the base: what is missing and how to land it again. */
export function notInBaseResult(changeset: Changeset, missing: string[], listed = 10) {
  return {
    id: changeset.id!,
    name: changeset.name,
    status: "landed-not-in-base" as const,
    missing: { total: missing.length, of: changeset.changes.length, changes: missing.slice(0, listed) },
    note:
      `'${changeset.name}' is marked landed, but ${missing.length} of its ${changeset.changes.length} change(s) are not in the base model ` +
      "(a landing lost in a merge or reset of the model files, or later changes that undid them). Nothing was changed.",
    next:
      `If they should be there, changeset_commit with changeset: "${changeset.name}" and reland: true sets it back to staged, ` +
      "recording that in the history, and lands it again. Check the missing changes first: one a later change undid would be put back.",
  };
}
