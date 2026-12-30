/**
 * Whether an as-built record (codebase_extract's record of a changeset) was read at another commit,
 * or from another base, than the branch has now (#2090).
 *
 * A branch moves after an extraction: the agent commits a review fix, rebases over a newer main,
 * merges. The record still names the code as it was, and a verify, a landing or a list that reads it
 * as the final build is reading an older one. This says so; it never refuses, hides or decides
 * anything: whether to run codebase_extract again is the agent's call.
 */

import { spawnSync } from "node:child_process";
import { currentGitHead } from "../analyzers/active-analyzer.js";
import { DR_OWN_DIRS } from "../analyzers/code-changes.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";

/** What an extraction run read: the commit, the `since` it was given and the merge base it resolved. */
export interface RecordRead {
  gitHead: string;
  since: string | null;
  /** The merge base of `since` and HEAD the run read from; absent in a record made before it was recorded. */
  base?: string | null;
}

/** How the branch stands against a record that is behind it. */
export interface RecordBehind {
  read: RecordRead;
  /** The branch's HEAD now. */
  head: string;
  /** The merge base of `since` and HEAD now, when the record has a `since` that still resolves. */
  base: string | null;
  headMoved: boolean;
  baseMoved: boolean;
}

/** The merge base of `since` and HEAD, resolved as codeChangesSince resolves it; null when `since` is not a commit here. */
export function currentBase(
  codebaseRoot: string,
  since: string
): string | null {
  if (since.startsWith("-")) return null;
  const git = (args: string[]) => {
    try {
      const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], {
        cwd: codebaseRoot,
        stdio: "pipe",
        encoding: "utf-8",
        timeout: 10_000
      });
      return r.status === 0 ? r.stdout.trim() : "";
    } catch {
      return "";
    }
  };
  const commit = git(["rev-parse", "--verify", "--quiet", `${since}^{commit}`]);
  if (!commit) return null;
  return git(["merge-base", commit, "HEAD"]) || commit;
}

/**
 * Whether the code differs between two commits: a commit that touches only DR's own folders (the
 * model, a changeset folder: what landing a plan commits) is not a change to the code the record
 * read. A commit git can't compare (one rewritten away) counts as a difference.
 */
function codeDiffers(codebaseRoot: string, from: string, to: string): boolean {
  try {
    const r = spawnSync(
      "git",
      [...GIT_READ_CONFIG, "diff", "--quiet", from, to, "--", ".", ...DR_OWN_DIRS.map((d) => `:(exclude)${d}`)],
      { cwd: codebaseRoot, stdio: "pipe", timeout: 10_000 }
    );
    return r.status !== 0;
  } catch {
    return true;
  }
}

/**
 * Which of `files` (relative to the codebase root) differ between `commit` and the working tree: the
 * code an as-built record read at `commit` has since moved under them. A commit git can't compare
 * (one rewritten away) says nothing about any file, so an empty set means "can't tell", never "unchanged".
 */
export function filesChangedSince(
  codebaseRoot: string,
  commit: string,
  files: readonly string[]
): Set<string> {
  const unique = [...new Set(files)].filter((f) => f && !f.startsWith("-"));
  if (!commit || commit.startsWith("-") || unique.length === 0) return new Set();
  try {
    const r = spawnSync("git", [...GIT_READ_CONFIG, "diff", "--name-only", "--relative", commit, "--", ...unique], {
      cwd: codebaseRoot,
      stdio: "pipe",
      encoding: "utf-8",
      timeout: 10_000
    });
    if (r.status !== 0) return new Set();
    return new Set(r.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * The record's standing against the branch now, or null when it is not behind (or the checkout's
 * HEAD can't be read, so nothing can be said). A record without a recorded base is compared on its
 * commit alone.
 */
export function recordBehind(
  read: RecordRead | undefined,
  codebaseRoot: string
): RecordBehind | null {
  if (!read?.gitHead) return null;
  const head = currentGitHead(codebaseRoot);
  if (!head) return null;
  const base = read.since ? currentBase(codebaseRoot, read.since) : null;
  const headMoved = head !== read.gitHead && codeDiffers(codebaseRoot, read.gitHead, head);
  const baseMoved = !!read.base && !!base && base !== read.base;
  return headMoved || baseMoved
    ? { read, head, base, headMoved, baseMoved }
    : null;
}

const short = (sha: string) => sha.slice(0, 7);

/**
 * The note or warning for a record that is behind: both commits, the one call that brings it up to date (`rerun`: the as-built
 * changeset it stages into and the plan it is compared with), and that the choice is the agent's.
 */
export function recordBehindText(
  behind: RecordBehind,
  subject = "This as-built record",
  rerun: { changeset?: string; plan?: string } = {}
): string {
  const { read, head, base } = behind;
  const then = `${short(read.gitHead)}${read.since ? ` since ${read.since}${read.base ? ` (base ${short(read.base)})` : ""}` : ""}`;
  const now = `${short(head)}${read.since && base ? ` (base ${short(base)})` : ""}`;
  const args = [
    ...(rerun.changeset ? [`changeset: "${rerun.changeset}"`] : []),
    ...(read.since ? [`since: "${read.since}"`] : []),
    ...(rerun.plan && read.since ? [`plan: "${rerun.plan}"`] : [])
  ].join(", ");
  return (
    `${subject} was read at ${then}; the branch is now at ${now}. What it staged and the cards it lists describe the code as it was then: ` +
    `run codebase_extract again${args ? ` with ${args}` : ""} to read the branch as it is (its decisions stand; a card whose code changed since asks again), or check the code behind it yourself. ` +
    "Nothing here is held or changed for that."
  );
}
