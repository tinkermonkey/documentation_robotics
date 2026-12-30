/**
 * detect_changes for codebase_extract's `since` runs, as a cached background job (#1976).
 *
 * The analyzer's detect_changes is the slowest read of a long-range run (45-55 s on a 455-commit
 * range) and it answers for the whole range whatever the run narrows to. So its result is:
 *
 *  - cached on disk under (merge base, head, index version), so a narrowed re-run, a retry or the
 *    next call of the same range reads it for free, and a change to any of the three misses;
 *  - run as a background job that outlives the call that started it: a call waits for it within
 *    its share of the budget, and when that runs out the answer is "resumable" (the job, and the
 *    exact next call), not an error, and the work already done is kept.
 *
 * Jobs live in this process (the MCP server); their last state and every result are also on disk
 * (`.dr/analyzers/detect/`), so a status call after a restart says what was lost and what is cached.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DetectedChanges } from "../../analyzers/types.js";
import { analyzerProcesses } from "../../analyzers/start-failure.js";
import { GIT_READ_CONFIG } from "../../core/git-read-config.js";

/** What a detect_changes result is valid for. */
export interface DetectKey {
  /** The range's merge base. */
  base: string;
  /** HEAD. */
  head: string;
  /** The index the analyzer answered from (when it was built, by which analyzer version). */
  indexVersion: string;
}

export interface DetectJob {
  id: string;
  key: string;
  since: string;
  base: string;
  state: "running" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** The call that continues the work: the one that started the job, to repeat. */
  resume: string;
}

export type DetectOutcome =
  | { kind: "detected"; detected: DetectedChanges; cached: boolean; job?: DetectJob }
  | { kind: "running"; job: DetectJob }
  | { kind: "failed"; job: DetectJob; error: string };

/** The cache key as a file name: the same range, head and index give the same key. */
export function detectCacheKey(key: DetectKey): string {
  return createHash("sha1").update(JSON.stringify([key.base, key.head, key.indexVersion])).digest("hex").slice(0, 20);
}

function detectDir(projectRoot: string): string {
  return path.join(projectRoot, ".dr", "analyzers", "detect");
}

const LAST_JOB_FILE = "job.json";

interface Live {
  job: DetectJob;
  promise: Promise<void>;
}

/** Jobs of this process by project and key, and the last one started per project. */
const live = new Map<string, Live>();
const latest = new Map<string, string>();

const liveKey = (projectRoot: string, key: string) => `${projectRoot}\0${key}`;

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as T;
  } catch {
    return undefined;
  }
}

/** Written whole then renamed, so a reader never sees half a file. */
async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(value), "utf-8");
  await rename(tmp, file);
}

async function saveJob(projectRoot: string, job: DetectJob): Promise<void> {
  await writeJson(path.join(detectDir(projectRoot), LAST_JOB_FILE), job).catch(() => undefined);
}

async function readCached(projectRoot: string, key: string): Promise<DetectedChanges | undefined> {
  const stored = await readJson<{ detected?: DetectedChanges }>(path.join(detectDir(projectRoot), `${key}.json`));
  const d = stored?.detected;
  return d && typeof d.mergeBase === "string" && Array.isArray(d.changedFiles) && Array.isArray(d.seeds) && Array.isArray(d.impacted) ? d : undefined;
}

/** Whether a result is cached for this job. */
async function isCached(projectRoot: string, key: string): Promise<boolean> {
  return (await readCached(projectRoot, key)) !== undefined;
}

/** Waits for the promise, or for the time to pass (then false). */
async function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  if (ms <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * detect_changes for a range: from the cache, else from the job that is already running for it,
 * else from a new job; waits up to `waitMs` for a job. A job still running then is `running`
 * (it carries on after this call and caches its result); one that failed is `failed` (it is
 * forgotten, so the next call tries again, and the status call still shows it until then).
 */
export async function detectChangesInBackground(o: {
  projectRoot: string;
  key: DetectKey;
  since: string;
  /** The call that continues this work, for the job record and the answer. */
  resume: string;
  /** Asks the analyzer. Not bounded by the call's budget: the job outlives the call. */
  ask: () => Promise<DetectedChanges>;
  waitMs: number;
}): Promise<DetectOutcome> {
  const key = detectCacheKey(o.key);
  const cached = await readCached(o.projectRoot, key);
  if (cached) return { kind: "detected", detected: cached, cached: true };

  const lk = liveKey(o.projectRoot, key);
  let entry = live.get(lk);
  if (!entry) {
    const job: DetectJob = {
      id: randomUUID(),
      key,
      since: o.since,
      base: o.key.base,
      state: "running",
      startedAt: new Date().toISOString(),
      resume: o.resume,
    };
    let result: DetectedChanges | undefined;
    const promise = (async () => {
      try {
        result = await o.ask();
        await writeJson(path.join(detectDir(o.projectRoot), `${key}.json`), { key: o.key, savedAt: new Date().toISOString(), detected: result }).catch(() => undefined);
        job.state = "done";
      } catch (error) {
        job.state = "failed";
        job.error = (error instanceof Error ? error.message : String(error)).split("\n")[0];
      }
      job.finishedAt = new Date().toISOString();
      await saveJob(o.projectRoot, job);
    })();
    entry = { job, promise };
    live.set(lk, entry);
    latest.set(o.projectRoot, lk);
    await saveJob(o.projectRoot, job);
  }

  if (!(await settledWithin(entry.promise, o.waitMs))) return { kind: "running", job: { ...entry.job } };
  const { job } = entry;
  if (job.state === "failed") {
    // Forgotten, so the next run asks again; the last-job record keeps the error for status.
    if (live.get(lk) === entry) live.delete(lk);
    return { kind: "failed", job: { ...job }, error: job.error ?? "detect_changes failed" };
  }
  const detected = (await readCached(o.projectRoot, key)) ?? (await entry.promise.then(() => undefined));
  // The job's own answer, when the disk could not keep it.
  if (!detected) {
    live.delete(lk);
    return detectChangesInBackground(o);
  }
  return { kind: "detected", detected, cached: false, job: { ...job } };
}

/**
 * The project's last detect_changes job, waiting up to `waitMs` for a running one. A job the disk
 * says was running that no live job in this process explains was lost with the process that ran
 * it: it reads as failed, saying so.
 */
export async function detectJobStatus(projectRoot: string, waitMs: number): Promise<{ job: DetectJob | null; cached: boolean }> {
  const lk = latest.get(projectRoot);
  const entry = lk ? live.get(lk) : undefined;
  if (entry) {
    if (entry.job.state === "running") await settledWithin(entry.promise, waitMs);
    return { job: { ...entry.job }, cached: await isCached(projectRoot, entry.job.key) };
  }
  const stored = await readJson<DetectJob>(path.join(detectDir(projectRoot), LAST_JOB_FILE));
  if (!stored) return { job: null, cached: false };
  const job: DetectJob =
    stored.state === "running" && !live.has(liveKey(projectRoot, stored.key))
      ? { ...stored, state: "failed", error: "the process that ran this job stopped before it finished; its work was lost" }
      : stored;
  return { job, cached: await isCached(projectRoot, job.key) };
}

/** For tests: forget this process's jobs. */
export function resetDetectJobs(): void {
  live.clear();
  latest.clear();
}

/** What a since run says at the top of its answer when detect_changes did not answer and git's changed lines stood in (#1991). */
export interface DetectionFallbackNotice {
  method: "git-hunks";
  /** Why detect_changes was not used, as the run found it. */
  why: string;
  /** What the cards and hints are without it. */
  effect: string;
  /** What to do about it, from the reason. */
  next: string;
}

/**
 * What to record when detect_changes still says a commit is "not a commit" after the retry (#2689). The cause
 * isn't known and the analyzer drops git's own error, so this is what a report can be read against: whether
 * git resolves both commits, what kind of checkout it is, and which daemon is running. A background job may
 * have failed before the call that reports it, so the failure carries its own time and the rest says "now".
 */
export function notACommitEvidence(codebaseRoot: string, base: string, head: string, failedAt: string | undefined): string {
  const git = (...args: string[]) => spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd: codebaseRoot, encoding: "utf-8", timeout: 10_000 });
  const resolves = (commit: string) => git("cat-file", "-e", `${commit}^{commit}`).status === 0;
  const unresolved = [["base", base], ["HEAD", head]].filter(([, commit]) => !resolves(commit)).map(([name]) => name);
  // A linked worktree's git directory is one of the main one's worktrees/ (--git-common-dir would need git 2.31).
  const linked = /[/\\]worktrees[/\\][^/\\]+$/.test((git("rev-parse", "--absolute-git-dir").stdout ?? "").trim());
  const daemon = analyzerProcesses.read().find((p) => p.kind === "daemon");
  return (
    `Asked twice${failedAt ? `, failed at ${failedAt}` : ""}. git in this ${linked ? "linked worktree" : "checkout"} now ` +
    `${unresolved.length ? `did not resolve ${unresolved.join(" or ")}` : "resolved both"} (base ${base}, HEAD ${head}); ` +
    (daemon ? `analyzer daemon now pid ${daemon.pid}, up ${daemon.age}` : "no analyzer daemon seen now")
  );
}

/**
 * The notice for a run that fell back to git's changed lines, or undefined when detect_changes answered. The cards are right
 * (git says which lines changed); what is lost is `impacted`, the existing elements whose code calls changed code. The next step
 * follows from the reason: a result cut short is a range too large or full of artifacts, a stale index is a re-index.
 */
export function detectionFallbackNotice(fallback: string | undefined, evidence?: string): DetectionFallbackNotice | undefined {
  if (!fallback) return undefined;
  const effect =
    "The cards are the symbols git's changed lines fall in, which is right for edited code; impacted (existing elements whose code calls changed code) is empty, so review the callers of what changed yourself.";
  let next: string;
  if (/cut short|can't be continued|timed out|timeout/i.test(fallback)) {
    next =
      "The range is too large for the analyzer to answer (often run artifacts, images or data files in the diff). The cards don't depend on it. For the callers of changed code, " +
      "keep such files out of the index (a .cbmignore line, then codebase_index with force: true) or use a nearer since ref, and run again.";
  } else if (/uncommitted edits|predate|index may|didn't see/i.test(fallback)) {
    next = "Run codebase_index (wait: 30, then status: true) so the index has the current code, then run again: until then the run has not read what changed since.";
  } else if (/no detect_changes/i.test(fallback)) {
    next = "This analyzer cannot list changed symbols; the cards don't depend on it.";
  } else if (/is not a commit/i.test(fallback)) {
    // dr read both commits from git in this checkout, so it is the analyzer's own git call that failed, and it
    // has answered on a later run (#2689): a re-index changes nothing.
    next =
      "dr's git resolved this range, so the analyzer's own git call failed, which a later run can pass: run the same call again. No re-index is needed, and the cards don't depend on it: " +
      "if it fails again, go on with them, and quote why in a report: the cause isn't known.";
  } else if (/diffed from/i.test(fallback)) {
    next = "Run codebase_index with force: true so the analyzer diffs from this range's merge base, then run again; the cards don't depend on it.";
  } else {
    next = "The cards don't depend on it. Run codebase_index with force: true and run again if you need the callers of changed code.";
  }
  return { method: "git-hunks", why: `detect_changes did not answer: ${fallback}${evidence ? `. ${evidence}` : ""}`, effect, next };
}
