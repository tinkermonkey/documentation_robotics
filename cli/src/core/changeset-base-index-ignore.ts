/**
 * Keeping a changeset's `base-index.json` (the whole base model, tens of thousands of lines) out of git.
 * A verification or upgrade record never lands, so its index is ignored for good (#2298). An empty plan,
 * one that has staged nothing, lands nothing either: its index is ignored until the first change is
 * staged and then committed with the plan, which lands from it (#2314). Its own module so the changeset
 * storage can lift the ignore without importing the index reader.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getErrorMessage } from "../utils/errors.js";

export const BASE_INDEX_IGNORE = "base-index.json\n";

/** The ignore of an empty plan: the comment is how `releaseEmptyPlanIgnore` knows it may lift it. */
export const EMPTY_PLAN_IGNORE =
  "# Empty plan: lifted when its first change is staged (#2314).\nbase-index.json\n";

export async function ignoreEmptyPlanBaseIndex(
  rootPath: string,
  changesetId: string
): Promise<void> {
  await writeBaseIndexIgnore(rootPath, changesetId, EMPTY_PLAN_IGNORE);
}

export async function writeBaseIndexIgnore(
  rootPath: string,
  changesetId: string,
  content: string
): Promise<void> {
  const dir = path.join(
    rootPath,
    "documentation-robotics",
    "changesets",
    changesetId
  );
  try {
    await writeFile(path.join(dir, ".gitignore"), content, "utf-8");
  } catch (error) {
    // Not fatal, but said: the base index would be committed with the changeset.
    console.warn(
      `Warning: could not keep the base index of changeset '${changesetId}' out of git: ${getErrorMessage(error)}.`
    );
  }
}

/** Lift the empty-plan ignore (only that one: a record's stays) once the plan has a change. */
export async function releaseEmptyPlanIgnore(
  changesetDir: string
): Promise<void> {
  const file = path.join(changesetDir, ".gitignore");
  try {
    // Line endings may have been rewritten by git (autocrlf): compare without them.
    if (
      (await readFile(file, "utf-8")).replace(/\r\n/g, "\n") ===
      EMPTY_PLAN_IGNORE
    )
      await rm(file, { force: true });
  } catch {
    // No ignore file: nothing to lift.
  }
}
