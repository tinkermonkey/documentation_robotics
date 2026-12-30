/**
 * Where codebase_extract keeps its "not an element" and "not a relationship" decisions: one file per
 * worktree, in that worktree's own git directory (`<git-dir>/dr/extract/decisions.json`; `.git/` for the
 * main worktree, `.git/worktrees/<name>/` for a linked one), which git never tracks and which goes
 * when the worktree is removed (#2104).
 *
 * They were one file per repository (#1431), in git's common directory, so a rejection recorded in one
 * worktree changed the cards every other worktree saw, mid-review. Each worktree now starts from a copy
 * of the main checkout's file (where earlier versions kept the one shared file) the first time it reads or writes decisions; the shared file is left
 * as it is, and nothing flows between worktrees afterwards. A checkout's own older file
 * (`.dr/analyzers/extract/decisions.json`) is merged in at the same time (a key already there wins),
 * then removed. A folder that is not in a git repository keeps the file where it was.
 */

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const FILE = "decisions.json";

/** The checkout's own decisions file, relative to the project root (where earlier dr versions kept it). */
export const LOCAL_DECISIONS_FILE = path.join(".dr", "analyzers", "extract", FILE);

interface GitDirs {
  /** This worktree's git directory. */
  gitDir: string;
  /** The repository's common git directory, where the shared file of earlier versions lives. */
  commonDir: string;
}

const gitDirs = new Map<string, Promise<GitDirs | null>>();

/** The worktree's and the repository's git directories for a folder, or null when it is not in a git repository. */
function gitDirsOf(projectRoot: string): Promise<GitDirs | null> {
  let found = gitDirs.get(projectRoot);
  if (!found) {
    found = run("git", ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir"], { cwd: projectRoot })
      .then(({ stdout }) => {
        const [gitDir, commonDir] = stdout.split("\n").map((l) => l.trim());
        return gitDir && commonDir ? { gitDir, commonDir } : null;
      })
      .catch(() => null);
    gitDirs.set(projectRoot, found);
  }
  return found;
}

/** The decisions file for a project root: this worktree's own, else the checkout's own outside git. */
export async function decisionsFilePath(projectRoot: string): Promise<string> {
  const dirs = await gitDirsOf(projectRoot);
  return dirs ? path.join(dirs.gitDir, "dr", "extract", FILE) : path.join(projectRoot, LOCAL_DECISIONS_FILE);
}

/** The repository's shared file earlier versions kept, when it is not this worktree's own file. */
async function sharedDecisionsFilePath(projectRoot: string): Promise<string | null> {
  const dirs = await gitDirsOf(projectRoot);
  return dirs ? path.join(dirs.commonDir, "dr", "extract", FILE) : null;
}

type DecisionMaps = { notElements?: Record<string, unknown>; notRelationships?: Record<string, unknown> };

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Start this worktree's file from a copy of the shared (main checkout's) one, once; the source is left as it is. */
async function seedFromShared(projectRoot: string, own: string): Promise<void> {
  const shared = await sharedDecisionsFilePath(projectRoot);
  if (!shared || shared === own) return;
  try {
    await mkdir(path.dirname(own), { recursive: true });
    await copyFile(shared, own, constants.COPYFILE_EXCL);
  } catch (error) {
    // No shared file, or this worktree already has its own: nothing to copy. Anything else is left for the read to say.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EEXIST") throw error;
  }
}

/** Fold this checkout's own older decisions file into the worktree's, once; a file that does not parse is left alone. */
async function adoptLocalDecisions(projectRoot: string, target: string): Promise<void> {
  await seedFromShared(projectRoot, target);
  const local = path.join(projectRoot, LOCAL_DECISIONS_FILE);
  if (local === target) return;
  const localText = await readText(local).catch(() => null);
  if (localText === null) return;
  let mine: DecisionMaps;
  let theirs: DecisionMaps = {};
  try {
    mine = JSON.parse(localText) as DecisionMaps;
    const targetText = await readText(target);
    if (targetText !== null) theirs = JSON.parse(targetText) as DecisionMaps;
  } catch {
    return;
  }
  const merged = {
    version: 1,
    notElements: { ...(mine.notElements ?? {}), ...(theirs.notElements ?? {}) },
    ...(Object.keys({ ...(mine.notRelationships ?? {}), ...(theirs.notRelationships ?? {}) }).length
      ? { notRelationships: { ...(mine.notRelationships ?? {}), ...(theirs.notRelationships ?? {}) } }
      : {}),
  };
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(merged, null, 2), "utf-8");
  await rm(local, { force: true });
}

/**
 * The decisions file's text; null when nothing was decided yet. Throws when the file is there and can't
 * be read. The worktree's file is started from the shared copy, and the checkout's own earlier file merged in, first.
 */
export async function readDecisionsText(projectRoot: string): Promise<{ text: string | null; file: string }> {
  const file = await decisionsFilePath(projectRoot);
  await adoptLocalDecisions(projectRoot, file);
  return { text: await readText(file), file };
}

/**
 * The changesets the recorded unstage decisions name (`how: "unstaged"`): the only ones whose status a reader
 * of the decisions needs. Empty when there is no file, or it can't be read or parsed: the reader of the
 * decisions says which.
 */
export async function changesetsOfUnstagedDecisions(projectRoot: string): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const { text } = await readDecisionsText(projectRoot);
    const stored = (text === null ? null : JSON.parse(text)) as DecisionMaps | null;
    for (const map of [stored?.notElements, stored?.notRelationships]) {
      if (!map || typeof map !== "object") continue;
      for (const decision of Object.values(map) as Array<{ how?: string; changesetId?: unknown } | null>) {
        if (decision?.how === "unstaged" && typeof decision.changesetId === "string") ids.add(decision.changesetId);
      }
    }
  } catch {
    // Said by whoever reads the decisions themselves.
  }
  return ids;
}

/** Write the decisions file's text (this worktree's own). */
export async function writeDecisionsText(projectRoot: string, text: string): Promise<void> {
  const file = await decisionsFilePath(projectRoot);
  await adoptLocalDecisions(projectRoot, file);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf-8");
}
