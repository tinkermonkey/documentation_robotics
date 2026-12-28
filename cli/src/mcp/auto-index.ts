/**
 * Automatic indexing of a checkout that has a DR model but no code index (#1982, #1978).
 *
 * The code index is gitignored and per checkout, so every new git worktree starts without one and
 * extraction and verification can't run until someone calls `codebase_index`. The MCP tool
 * dispatch calls {@link autoIndexIfMissing} on each tool call; the first call in such a checkout
 * starts the background index job (an index takes about 11 s) and goes on: it never waits.
 * It is not called for a call with no `rootPath` that could mean another checkout (#2341, #2701):
 * an index is a write. So in a repository with worktrees, a call that names `rootPath` starts it.
 *
 * - One start per checkout per process (the in-process memo), and across processes the job
 *   record's lock in `startIndexJob`: a run in flight is never started twice.
 * - A checkout whose last run failed is left alone: the failure is in `project_status`
 *   (`indexing`), and re-running is the caller's call (`codebase_index`), so a broken analyzer
 *   isn't retried on every tool call.
 * - A failure to start (no analyzer installed, no git HEAD, a spawn error) is logged to stderr
 *   and recorded as a failed job, so `project_status` shows it.
 * - Opt out with `DR_AUTO_INDEX=0` (also `false`, `off`, `no`).
 */

import { readIndexJob, recordIndexJobFailure } from "../analyzers/index-job.js";
import { readSession } from "../analyzers/session-state.js";
import { currentGitHead, readIndexFreshness } from "../analyzers/active-analyzer.js";
import { getErrorMessage } from "../utils/errors.js";
import { loadModel } from "./tools/shared.js";
import { canonicalRoots, defaultCodebaseToolDeps, type CodebaseToolDeps } from "./tools/codebase-shared.js";
import { launchIndexRun, selectAnalyzer } from "./tools/codebase-index.js";

/** The environment variable that turns automatic indexing off. */
export const AUTO_INDEX_ENV = "DR_AUTO_INDEX";

const OFF_VALUES = new Set(["0", "false", "off", "no"]);

/** Whether automatic indexing is on: `DR_AUTO_INDEX` set to 0, false, off or no turns it off. */
export function autoIndexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[AUTO_INDEX_ENV]?.trim().toLowerCase();
  return !(value && OFF_VALUES.has(value));
}

export type AutoIndexOutcome =
  | "disabled"
  | "no-model"
  | "indexed"
  | "running"
  | "previous-run-failed"
  | "started"
  | "failed";

/** Roots that have been through the check in this process, so concurrent and later calls share one. */
const checked = new Map<string, Promise<AutoIndexOutcome>>();

/** Forgets what the process has checked (tests). */
export function resetAutoIndexMemo(): void {
  checked.clear();
}

/** What the dispatch's calls use in place of the defaults (tests). */
let defaultOptions: AutoIndexOptions = {};

/** Sets the options every call without its own uses; `{}` restores the defaults (tests). */
export function setAutoIndexDefaults(options: AutoIndexOptions): void {
  defaultOptions = options;
}

export interface AutoIndexOptions {
  deps?: CodebaseToolDeps;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

/**
 * Starts the background index job when the checkout (`rootPath`, else the session's) has a model
 * and no code index. Never throws and never waits for the index.
 */
export async function autoIndexIfMissing(rootPath: string | undefined, given: AutoIndexOptions = {}): Promise<AutoIndexOutcome> {
  const options = { ...defaultOptions, ...given };
  if (!autoIndexEnabled(options.env)) return "disabled";
  const log = options.log ?? ((message: string) => process.stderr.write(`[mcp] ${message}\n`));
  try {
    const model = await loadModel(rootPath);
    const { projectRoot, codebaseRoot } = await canonicalRoots(model);
    const existing = checked.get(projectRoot);
    if (existing) return await existing;
    const run = check(projectRoot, codebaseRoot, options.deps ?? defaultCodebaseToolDeps, log);
    checked.set(projectRoot, run);
    return await run;
  } catch (error) {
    // No model at the root (not a DR checkout), or it can't be read: tools report that themselves.
    return "no-model";
  }
}

async function check(
  projectRoot: string,
  codebaseRoot: string,
  deps: CodebaseToolDeps,
  log: (message: string) => void
): Promise<AutoIndexOutcome> {
  let analyzer = "unknown";
  try {
    const job = await readIndexJob(projectRoot, { isAlive: deps.isAlive });
    if (job?.state === "running") return "running";
    const session = await readSession(projectRoot);
    if (session?.active_analyzer) {
      analyzer = session.active_analyzer;
      const freshness = await readIndexFreshness(projectRoot, analyzer, codebaseRoot, deps.gitHead ?? currentGitHead);
      if (freshness.indexed) return "indexed";
    }
    // Left to the caller: the failure is in project_status, and a retry loop helps no one.
    if (job?.state === "failed") return "previous-run-failed";

    if ((deps.gitHead ?? currentGitHead)(codebaseRoot) === null) {
      throw new Error(`${codebaseRoot} has no git HEAD (not a git repository, or no commit yet), so it can't be indexed`);
    }
    analyzer = (await selectAnalyzer(projectRoot, session?.active_analyzer, deps)).analyzer;
    const { started } = await launchIndexRun(projectRoot, codebaseRoot, analyzer, deps, { unheard: true });
    if (started) log(`no code index in ${projectRoot}: started the background index job (DR_AUTO_INDEX=0 turns this off)`);
    return started ? "started" : "running";
  } catch (error) {
    const message = `Automatic indexing could not start: ${getErrorMessage(error)}`;
    log(`${message} (${projectRoot})`);
    await recordIndexJobFailure(projectRoot, analyzer, message, { isAlive: deps.isAlive }).catch((writeError: unknown) =>
      log(`could not record the failed automatic index start: ${getErrorMessage(writeError)}`)
    );
    return "failed";
  }
}
