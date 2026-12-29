/**
 * What a branch changes: the files that differ between where it left its base branch and the working
 * tree, untracked ones included. A landing reads it to tell which changesets the branch brings
 * (#2625) and whether it changes any code at all (#2432).
 */

import { spawnSync } from "node:child_process";
import { DR_OWN_DIRS } from "../analyzers/code-changes.js";
import { baseRef, gitOut } from "./reconciliation.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";

/** git's output lines, or null when it failed. */
function lines(dir: string, args: string[]): string[] | null {
  try {
    const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], {
      cwd: dir,
      stdio: "pipe",
      encoding: "utf-8",
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null;
  } catch {
    return null;
  }
}

/**
 * The paths under `dir` (relative to it) that the branch changes, within `pathspecs`. Null when git
 * can't say: not a repository, or no base branch to compare with.
 */
export function branchChanges(dir: string, pathspecs: readonly string[], only: "changed" | "added" = "changed"): string[] | null {
  const base = baseRef(dir);
  if (!base) return null;
  const start = lines(dir, ["merge-base", base, "HEAD"])?.[0];
  if (!start) return null;
  const filter = only === "added" ? ["--diff-filter=A"] : [];
  const changed = lines(dir, ["diff", "--name-only", "--no-renames", ...filter, "--relative", start, "--", ...pathspecs]);
  const untracked = lines(dir, ["ls-files", "--others", "--exclude-standard", "--", ...pathspecs]);
  return changed && untracked ? [...changed, ...untracked] : null;
}

/**
 * False only when git says a branch of its own changes nothing but DR's folders (wherever the model
 * sits under the code) and documents. On the base branch itself, committed work can't be told from
 * the base, so it may.
 */
export function branchMayChangeCode(codebaseRoot: string): boolean {
  const changed = branchChanges(codebaseRoot, [".", ...DR_OWN_DIRS.map((d) => `:(exclude,glob)**/${d}/**`), ":(exclude,glob)**/*.md"]);
  if (changed === null || changed.length > 0) return true;
  const current = gitOut(codebaseRoot, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const base = baseRef(codebaseRoot);
  return current !== null && (base === current || base === `origin/${current}`);
}

/**
 * The changeset folders the branch brings: `changed` has those it adds or changes, `added` those the
 * base branch did not have where it left it. Null when git can't say.
 */
export function branchChangesets(rootPath: string): { changed: Set<string>; added: Set<string> } | null {
  const folder = ["documentation-robotics/changesets"];
  const changed = branchChanges(rootPath, folder);
  const added = branchChanges(rootPath, folder, "added");
  if (!changed || !added) return null;
  const ids = (files: string[]) => new Set(files.map((file) => file.split("/")[2]).filter(Boolean));
  // A folder is new when its metadata.yaml is: a file added to an older one does not make it the branch's.
  return { changed: ids(changed), added: ids(added.filter((file) => file.endsWith("/metadata.yaml"))) };
}
