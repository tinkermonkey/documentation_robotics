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
