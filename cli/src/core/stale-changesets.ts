/**
 * Which staged changesets look left behind (#2452): staged a good while ago, committed in a commit the
 * base branch holds (their branch merged, or they were staged on the base itself) or in a commit no
 * branch holds (their branch is gone), and still never landed. Everything here is read from git and
 * from the changeset's own metadata, and it is evidence for the agent to read: nothing is discarded,
 * hidden or landed because of it, and a plan that is still the work of a live branch is never flagged.
 */

import { isAncestor } from "./reconciliation.js";

/** A staged changeset this old (days) that nothing has landed is worth a look. */
export const STALE_AFTER_DAYS = 14;

/** Runs git in the changeset's repository and gives its output, or null when it failed or printed nothing. */
export type GitReader = (args: string[]) => Promise<string | null>;

export interface StaleStaged {
  ageDays: number;
  /** `merged`: the base branch holds the commit that added it; `no-branch`: no branch holds that commit. */
  held: "merged" | "no-branch";
  /** The commit that added it, short, and who made it and when (git's author and date). */
  commit: string;
  by: string;
  stagedOn: string;
  /** What was read, in words. */
  why: string;
}

const DAY = 86_400_000;

/**
 * Whether a staged changeset is stale, with who staged it. Undefined when it is young, when its
 * metadata.yaml was never committed (it is this checkout's own work in progress), when the commit
 * that added it is on a live branch that the base does not hold (someone's work in progress), or
 * when git can't say.
 *
 * @param repository a directory inside the repository, where git runs
 * @param metadataPath the changeset's metadata.yaml, absolute
 * @param created the changeset's `created` (ISO), from its metadata
 * @param base the base branch a PR merges into, or null when there is none to compare with
 */
export async function staleStagedChangeset(
  repository: string,
  git: GitReader,
  metadataPath: string,
  created: string | undefined,
  base: string | null,
  now: number = Date.now()
): Promise<StaleStaged | undefined> {
  const createdAt = created ? Date.parse(created) : NaN;
  if (Number.isNaN(createdAt) || !base) return undefined;
  const ageDays = Math.floor((now - createdAt) / DAY);
  if (ageDays < STALE_AFTER_DAYS) return undefined;
  // The commit that first added the file: the last line of the log, newest first.
  const added = await git(["log", "--diff-filter=A", "--format=%H%x09%an%x09%aI", "--", metadataPath]);
  const first = added?.split("\n").filter(Boolean).pop();
  if (!first) return undefined;
  const [hash, author = "unknown", date = ""] = first.split("\t");
  if (!hash) return undefined;
  const short = hash.slice(0, 7);
  const stagedOn = date.slice(0, 10);
  const staged = { ageDays, commit: short, by: author, stagedOn };
  if (isAncestor(repository, hash, base)) {
    return { ...staged, held: "merged", why: `staged ${ageDays} days ago, added in ${short} (${author}, ${stagedOn}), which ${base} holds, and still not landed` };
  }
  const refs = await git(["for-each-ref", "--contains", hash, "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  if (!refs) {
    return { ...staged, held: "no-branch", why: `staged ${ageDays} days ago, added in ${short} (${author}, ${stagedOn}), which no branch holds any more, and still not landed` };
  }
  return undefined;
}

/**
 * What to do with stale staged changesets, said once for the section: the moves are the agent's, and
 * the user's word decides a discard. A kept as-built record is never landed.
 */
export const STALE_NEXT_STEP =
  "A stale changeset is one read from git, not decided: staged a while ago, committed where the base holds it (or on no branch), never landed. " +
  "Read it (changeset_show) and decide. If the work it plans shipped, land it (changeset_commit_preview with its name says what landing does) so the model says so. " +
  "If the work was dropped or redone, discard it (changeset_discard) only on the user's word. Or leave it: nothing is done for you. " +
  "A verification or upgrade record is never landed: leave it kept beside its plan, or discard it on the user's word.";
