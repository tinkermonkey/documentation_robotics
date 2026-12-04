/**
 * Where codebase_extract keeps its "not an element" and "not a relationship" decisions, shared by
 * every checkout of a repository (#1431).
 *
 * They used to live in each checkout's `.dr/analyzers/extract/decisions.json`, which git ignores:
 * the decisions made in a worktree were gone when it was removed, and the next checkout started again
 * from every card. They are now one file per repository, in git's common directory
 * (`<git-common-dir>/dr/extract/decisions.json`), which every worktree of the repository shares and
 * git never tracks. A checkout's own file is merged into it the first time the checkout reads or
 * writes decisions (a key already shared wins), then removed. A folder that is not in a git repository
 * keeps the file where it was.
 */

import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const FILE = "decisions.json";

/** The checkout's own decisions file, relative to the project root (where earlier dr versions kept it). */
export const LOCAL_DECISIONS_FILE = path.join(".dr", "analyzers", "extract", FILE);

const commonDirs = new Map<string, Promise<string | null>>();

/** The repository's git common directory for a folder, or null when it is not in a git repository. */
function commonDirOf(projectRoot: string): Promise<string | null> {
  let found = commonDirs.get(projectRoot);
  if (!found) {
    found = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: projectRoot })
      .then(({ stdout }) => stdout.trim() || null)
      .catch(() => null);
    commonDirs.set(projectRoot, found);
  }
  return found;
}

/** The decisions file for a project root: the repository's shared one, else the checkout's own. */
export async function decisionsFilePath(projectRoot: string): Promise<string> {
  const common = await commonDirOf(projectRoot);
  return common ? path.join(common, "dr", "extract", FILE) : path.join(projectRoot, LOCAL_DECISIONS_FILE);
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

/** Fold this checkout's own decisions file into the shared one, once; a file that does not parse is left alone. */
async function adoptLocalDecisions(projectRoot: string, shared: string): Promise<void> {
  const local = path.join(projectRoot, LOCAL_DECISIONS_FILE);
  if (local === shared) return;
  const localText = await readText(local).catch(() => null);
  if (localText === null) return;
  let mine: DecisionMaps;
  let theirs: DecisionMaps = {};
  try {
    mine = JSON.parse(localText) as DecisionMaps;
    const sharedText = await readText(shared);
    if (sharedText !== null) theirs = JSON.parse(sharedText) as DecisionMaps;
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
  await mkdir(path.dirname(shared), { recursive: true });
  await writeFile(shared, JSON.stringify(merged, null, 2), "utf-8");
  await rm(local, { force: true });
}

/**
 * The decisions file's text; null when nothing was decided yet. Throws when the file is there and can't
 * be read. The checkout's own earlier file is adopted into the shared one first.
 */
export async function readDecisionsText(projectRoot: string): Promise<{ text: string | null; file: string }> {
  const file = await decisionsFilePath(projectRoot);
  await adoptLocalDecisions(projectRoot, file);
  return { text: await readText(file), file };
}

/** Write the decisions file's text (the shared one for a repository). */
export async function writeDecisionsText(projectRoot: string, text: string): Promise<void> {
  const file = await decisionsFilePath(projectRoot);
  await adoptLocalDecisions(projectRoot, file);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf-8");
}
