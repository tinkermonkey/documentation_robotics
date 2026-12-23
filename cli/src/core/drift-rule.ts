/**
 * The one rule for code drift, shared by project_status (`codeDrift`) and the CI check
 * (`scripts/dr-model-check.mjs`, which is plain JavaScript with no build step and repeats
 * these few lines; `cli/tests/unit/core/drift-rule.test.ts` runs both on the same repository and
 * fails when they differ, #2352).
 *
 * - Baseline: the code an as-built landing read. The stamp names it twice: `read_commit` is the
 *   commit the extraction read when that differs from `code_commit`, the commit the branch left the
 *   base at (#2079). Count from `read_commit` when the repository has it, else from `code_commit`,
 *   which the base branch always has.
 * - Large: more than MAX_DRIFT_COMMITS commits touched the code since the baseline.
 */

/** Drift past this many commits since the baseline is large: the model needs reconciling. */
export const MAX_DRIFT_COMMITS = 25;

/** Whether `commits` commits since the baseline is large drift. */
export function isLargeCommitDrift(commits: number): boolean {
  return commits > MAX_DRIFT_COMMITS;
}

/** The commits a stamp can be counted from, best first: `read_commit`, then `code_commit`. */
export function driftBaselineCandidates(stamp: { code_commit?: string; read_commit?: string }): string[] {
  const out: string[] = [];
  for (const commit of [stamp.read_commit, stamp.code_commit]) if (commit && !out.includes(commit)) out.push(commit);
  return out;
}

/** The commit to count from: the first candidate the repository has; undefined when it has none. */
export function driftBaseline(stamp: { code_commit?: string; read_commit?: string }, has: (commit: string) => boolean): string | undefined {
  return driftBaselineCandidates(stamp).find(has);
}

/*
 * What counts (#2447, the decision "what counts as reconciled", 2026-12-14): a verified, landed plan reconciles the
 * files its as-built record covers, and the elements on files its range changed that it didn't touch are leads.
 *
 * - The plan's landing: the commit that last touched its kept verification record's metadata.yaml (status `recorded`,
 *   purpose `verification`) since the count's start, and the point where that commit joined the line being measured
 *   (landingPoint): the merge that brought it in, or the commit itself when it is on that line (a squash merge).
 * - Covered file: a changed file the record names in a source reference, or that the landing point brought in (its
 *   range: the diff against its first parent), and that has not changed since the landing point or since the code the
 *   record read (`scope.codeCommit`). Review-fix and merge commits on the plan's branch come before its landing, so they
 *   don't put a file back. Covered files are listed for the agent: `changedAfterRead` when one changed after the read,
 *   `rangeOnly` when the record names no element on it (its elements are leads to check). Never hidden.
 * - Commit count: a commit since the baseline counts when it changed at least one file drift still counts: one that
 *   changed since the baseline, is not covered, and is a file drift reads (a merge, by its diff against its first
 *   parent: what it brought into the line). A commit that changed only covered files, files drift doesn't read, or files
 *   that are back as they were at the baseline, doesn't. A plan that reached a file (named or in its range) and no longer
 *   covers it, because the file changed after it landed, still reconciled it through its landing point: a commit at or
 *   before that point doesn't count for that file (reconciledThrough), so one later edit doesn't bring back the plan's
 *   whole build.
 */

/** A commit since the baseline and the files it changed (a merge: against its first parent). */
export interface DriftCommit {
  sha: string;
  files: string[];
}

/**
 * The git log arguments that list the commits since `from` with the files each changed, as parseDriftLog reads them.
 * The commits are the ones `git rev-list --count from..head -- <paths>` counts; a merge lists its first-parent diff.
 */
export function driftLogArgs(from: string, head: string, paths: string[]): string[] {
  return ["-c", "core.quotePath=false", "log", "--format=%x1e%H", "--name-only", "--no-renames", "--diff-merges=first-parent", `${from}..${head}`, "--", ...paths];
}

/**
 * The git log arguments that list the commits since `from` that wrote a record's metadata, for lastTouched: merges are
 * left out, so a merge that carried a record in from another branch is never taken for the commit that landed it.
 */
export function landingLogArgs(from: string, head: string, paths: string[]): string[] {
  return ["-c", "core.quotePath=false", "log", "--format=%x1e%H", "--name-only", "--no-renames", "--no-merges", `${from}..${head}`, "--", ...paths];
}

/** driftLogArgs' output as commits, each with its files. */
export function parseDriftLog(stdout: string): DriftCommit[] {
  const out: DriftCommit[] = [];
  for (const chunk of stdout.split("\x1e")) {
    const lines = chunk.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    out.push({ sha: lines[0], files: lines.slice(1) });
  }
  return out;
}

/** The newest commit (of driftLogArgs' commits, newest first) that touched each file: a record's landing commit. */
export function lastTouched(commits: DriftCommit[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const commit of commits) for (const file of commit.files) if (!out.has(file)) out.set(file, commit.sha);
  return out;
}

/** The git arguments that list the first-parent line of `head` back to `landing`, newest first (landingPoint reads them). */
export function landingLineArgs(landing: string, head: string): string[] {
  // Not --first-parent: with it git keeps only commits whose first parent descends from `landing`, which drops the
  // merge that brought in a plan landed on a side branch. landingPoint walks the first-parent line itself.
  return ["rev-list", "--ancestry-path", "--parents", `${landing}..${head}`];
}

/**
 * Where `landing` joined `head`'s first-parent line, from landingLineArgs' output (the commits that descend from
 * `landing`, `head` first, each with its parents): follow first parents from `head` while they descend from `landing`.
 * The last one reached is the merge that brought the plan in, unless its first parent is `landing` itself, which is then
 * on the line (a squash merge, or the branch being measured) and is the point.
 */
export function landingPoint(landing: string, stdout: string): string {
  const rows = stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((parts) => parts[0]);
  const firstParent = new Map(rows.map((parts) => [parts[0], parts[1]]));
  let point = rows[0]?.[0];
  if (!point) return landing;
  for (let next = firstParent.get(point); next && firstParent.has(next); next = firstParent.get(point)) point = next;
  return firstParent.get(point) === landing ? landing : point;
}

/** The commits that changed at least one file drift still counts, for that commit (#2447). */
export function driftCommits(commits: DriftCommit[], counts: (file: string, sha: string) => boolean): DriftCommit[] {
  return commits.filter((commit) => commit.files.some((file) => counts(file, commit.sha)));
}

/** How many of `commits` count as drift (driftCommits). */
export function countDriftCommits(commits: DriftCommit[], counts: (file: string, sha: string) => boolean): number {
  return driftCommits(commits, counts).length;
}

/**
 * Whether a commit counts for a drifted file: not when a plan that reached the file landed at or after it (#2447).
 * `points` maps a file to the landing points of the plans that reached it but no longer cover it; `through` maps a point
 * to the commits since the baseline it contains (git rev-list from..point).
 */
export function reconciledThrough(
  points: ReadonlyMap<string, readonly string[]>,
  through: ReadonlyMap<string, ReadonlySet<string>>
): (file: string, sha: string) => boolean {
  return (file, sha) => (points.get(file) ?? []).some((point) => through.get(point)?.has(sha));
}

/** What a plan says of a file: its record names it, or its landing point brought it in, and what changed it since each. */
export interface PlanReach {
  /** Files the record names in a source reference. */
  named: ReadonlySet<string>;
  /** Files the landing point brought in; undefined when unknown. */
  range?: ReadonlySet<string>;
  /** Files changed since the code the record read; undefined when that commit is not here. */
  sinceRead?: ReadonlySet<string>;
  /** Files changed since the landing point; undefined when unknown. */
  sinceLanding?: ReadonlySet<string>;
}

/**
 * Whether a plan covers a changed file: the record names it or its landing point brought it in, and it is unchanged since
 * the landing point or since the code the record read. Undefined when not; otherwise whether it changed after the read
 * (when known) and whether only the range reaches it.
 */
export function planCovers(file: string, reach: PlanReach): { changedAfterRead: boolean; rangeOnly: boolean } | undefined {
  const named = reach.named.has(file);
  if (!named && !reach.range?.has(file)) return undefined;
  const unchangedSinceRead = !!reach.sinceRead && !reach.sinceRead.has(file);
  const unchangedSinceLanding = !!reach.sinceLanding && !reach.sinceLanding.has(file);
  if (!unchangedSinceRead && !unchangedSinceLanding) return undefined;
  return { changedAfterRead: !!reach.sinceRead?.has(file), rangeOnly: !named };
}
