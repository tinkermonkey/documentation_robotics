/**
 * Shared pieces of the codebase tools (codebase_index, codebase_verify, codebase_extract): the
 * analyzer access they need, injectable so tests run without codebase-memory-mcp, the errors that
 * tell the agent what to do next, and the one rule for whether the code index is fresh (also used
 * by project_status).
 */

import type { ModelSide } from "../../core/model-merge.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { AnalyzerRegistry } from "../../analyzers/registry.js";
import { analyzerInstallGuide } from "../../analyzers/install-guide.js";
import {
  analyzerHomepage,
  currentGitHead,
  installedAnalyzerBinary,
  readIndexFreshness,
  type IndexFreshness,
  type InstalledAnalyzerBinary,
} from "../../analyzers/active-analyzer.js";
import { cbmIgnored } from "../../analyzers/range-coverage.js";
import { compareSpecVersions } from "../../utils/spec-version.js";
import { INDEXED_EXT, SOURCE_EXT, VENDOR_EXCLUDE } from "../../analyzers/cards/build.js";
import { readIndexJob } from "../../analyzers/index-job.js";
import { analyzerChanged } from "../../analyzers/version.js";
import { indexUntrusted, readSession } from "../../analyzers/session-state.js";
import type { CodeChangesResult } from "../../analyzers/code-changes.js";
import type { AnalyzerBackend } from "../../analyzers/base-analyzer.js";
import type { AvailableAnalyzer } from "../../analyzers/types.js";
import type { SpawnFn } from "../../analyzers/index-job.js";
import type { RangeSize } from "../../analyzers/range-size.js";
import type { GitReader } from "../../analyzers/cross-model.js";
import type { DrCommand } from "../../coding-agents/drbot-mcp.js";
import type { OpenTier1Options } from "../../analyzers/classifier/session.js";
import type { SpecCriteria } from "../../analyzers/classifier/criteria.js";
import { performDiscover } from "../../commands/discover-logic.js";
import type { StoreSources } from "../../analyzers/cards/store-candidates.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";

export interface CodebaseToolDeps {
  /** The registered backend for an analyzer name. */
  getAnalyzer(name: string): Promise<AnalyzerBackend | undefined>;
  /** Non-interactive discovery: the analyzers found, and the first installed one. */
  discover(): Promise<{ found: AvailableAnalyzer[]; selected?: string }>;
  /** Spawns the background `dr analyzer index` (defaults to node's spawn). */
  spawn?: SpawnFn;
  /** How to run this dr installation (defaults to the running one). */
  drCommand?: DrCommand;
  /** Whether a job's process is still the job (defaults to the pid's liveness and command line). */
  isAlive?: (pid: number) => boolean;
  /** Sends signals, to stop a run that `force` replaces (defaults to `process.kill`). */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** The code's git HEAD (defaults to `git rev-parse HEAD`). */
  gitHead?: (dir: string) => string | null;
  /** Git reads of the cross-repo targets' repositories, to tell a stale target (defaults to git). */
  targetGit?: GitReader;
  /**
   * The installed analyzer's version, or null when it can't be read (defaults to the binary's
   * `--version`). An index another version built is stale.
   */
  analyzerVersion?: (analyzer: string) => Promise<string | null>;
  /**
   * The installed analyzer binary: its version and where this process's PATH finds it (defaults to
   * `which` and `--version`). Used before `analyzerVersion` when both are given; a mismatch with
   * the index's version names the path, so an old second install is visible (#2396).
   */
  analyzerBinary?: (analyzer: string) => Promise<InstalledAnalyzerBinary | null>;
  /** Which of `files` the codebase's `.cbmignore` leaves out of the index (defaults to git's ignore matching). */
  indexIgnored?: (codebaseRoot: string, files: readonly string[]) => ReadonlySet<string> | Promise<ReadonlySet<string>>;
  /** Files a git range changed, for codebase_extract's `since` (defaults to git). */
  codeChanges?: (codebaseRoot: string, since: string) => Promise<CodeChangesResult>;
  /** The model as a commit holds it, for what codebase_verify's `since` says was there at the base (defaults to git). */
  modelAtBase?: (projectRoot: string, ref: string) => Promise<ModelSide>;
  /** The codebase's files and their text, for the store-candidate reader (defaults to git's file list and `fs`). */
  codebaseFiles?: (codebaseRoot: string) => StoreSources & { error?: string };
  /** The commit a ref names, to tell whether `since` is the model's reconciled commit (defaults to git). */
  resolveCommit?: (codebaseRoot: string, ref: string) => string | undefined;
  /** extendsReconcileRun's test seam (#2525): the commit a since resolves to when it is inside a reconcile run's range. */
  extendsRun?: (codebaseRoot: string, run: { purpose?: string; base?: string; gitHead: string }, since: string) => string | undefined;
  /** filesChangedBetween's test seam: the files changed between two commits, from the codebase root. */
  filesChanged?: (codebaseRoot: string, from: string, to: string) => string[] | undefined;
  /** isAncestorCommit's test seam: whether one commit is an ancestor of (or is) another (#2565). */
  isAncestor?: (codebaseRoot: string, ancestor: string, commit: string) => boolean;
  /**
   * How many commits a `since` range covers, and shorter ranges inside it (defaults to git), for
   * codebase_extract's long-range notice and `preview`. Null when git can't say. The shorter
   * ranges are needed only when `wantSteps` (given the commit count) is true.
   */
  rangeSize?: (codebaseRoot: string, base: string, wantSteps?: (commits: number) => boolean) => RangeSize | null;
  /** Source files with uncommitted edits newer than a time (defaults to git status and mtimes). */
  sourceEdits?: (codebaseRoot: string, sinceMs: number, isSource: (file: string) => boolean) => Promise<string[]>;
  /** Every source file with uncommitted changes now (defaults to git status), for the files an index read that no commit holds. */
  sourceDirty?: (codebaseRoot: string, isSource: (file: string) => boolean) => Promise<string[]>;
  /**
   * Files changed between two commits, relative to the codebase root; null when git can't say
   * (defaults to git diff). Index freshness reads it when HEAD has moved since the index.
   */
  committedChanges?: (codebaseRoot: string, from: string, to: string) => Promise<string[] | null>;
  /** How long codebase_index's `wait` sleeps between reads of the job (default 1 s). */
  pollIntervalMs?: number;
  /** codebase_extract's time budget in milliseconds (default 100 s). */
  budgetMs?: number;
  /** How long codebase_extract waits for another call to finish, in milliseconds (default 30 s for a decision, 2 s for a run). */
  waitMs?: number;
  /**
   * How Tier 1 is opened for codebase_extract and tier1_status (default: `tier1.json` and
   * `process.env`, the registry's adapter over `fetch`). Tests pass a fake model (`createModel`),
   * their own environment and clock, so no request leaves the process.
   */
  tier1?: OpenTier1Options;
  /** The criteria Tier 1 asks with (default: the bundled spec's). */
  tier1Spec?: SpecCriteria;
  /**
   * While the index job fills Tier 1's cache: how many uncached cards codebase_extract may ask
   * itself rather than return `warming` (default: what its time allows, `askCapacity`). Tests.
   */
  warmingCapacity?: number;
}

export const defaultCodebaseToolDeps: CodebaseToolDeps = {
  async getAnalyzer(name) {
    const registry = AnalyzerRegistry.getInstance();
    await registry.initialize();
    return registry.getAnalyzer(name);
  },
  async discover() {
    const registry = AnalyzerRegistry.getInstance();
    await registry.initialize();
    const { discoveryResult } = await performDiscover(registry, { json: true, isTTY: false });
    return { found: discoveryResult.found, selected: discoveryResult.selected ?? undefined };
  },
  gitHead: currentGitHead,
  analyzerBinary: installedAnalyzerBinary,
};

/**
 * The analyzer this dr process runs, for judging an index by its version: `analyzerBinary` when
 * given, else `analyzerVersion` (a version without a path), else the installed binary.
 */
export async function installedAnalyzer(
  analyzer: string,
  deps: Pick<CodebaseToolDeps, "analyzerBinary" | "analyzerVersion">
): Promise<InstalledAnalyzerBinary | string | null> {
  if (deps.analyzerBinary) return deps.analyzerBinary(analyzer);
  if (deps.analyzerVersion) return deps.analyzerVersion(analyzer);
  return installedAnalyzerBinary(analyzer);
}

/**
 * The project and codebase roots, spelled canonically (symlinks resolved). The background child
 * finds its project from its working directory, which the OS reports resolved, and the analyzer
 * matches projects by the exact root string, so both sides must use these spellings.
 */
export async function canonicalRoots(model: { rootPath: string; codebaseRoot: string }): Promise<{
  projectRoot: string;
  codebaseRoot: string;
}> {
  const resolve = async (dir: string) => {
    try {
      return await realpath(dir);
    } catch {
      return dir;
    }
  };
  return { projectRoot: await resolve(model.rootPath), codebaseRoot: await resolve(model.codebaseRoot) };
}

/**
 * What to do after the install command (the error's message carries the command itself,
 * analyzerInstallGuide), for an agent to relay.
 */
export async function installSuggestions(name: string): Promise<string[]> {
  const homepage = await analyzerHomepage(name);
  return [
    `About it: ${homepage}`,
    "Make sure the binary is on the PATH the dr MCP server runs with (restart the client after installing)",
    "Then call codebase_index again",
  ];
}

/**
 * The error for an analyzer that detection could not use. With `detail` (a binary was
 * found but failed, e.g. its initialize handshake timed out) the message says why, so an
 * agent is not told to reinstall something that is installed.
 */
export async function notInstalledError(name: string, detail?: string): Promise<CLIError> {
  if (detail) {
    return new CLIError(`The code analyzer ${name} could not be started: ${detail}`, ErrorCategory.USER, [
      "If it timed out on a slow or busy machine, raise DR_CBM_INIT_TIMEOUT_MS (milliseconds) in the dr MCP server's environment and restart the client",
      "Otherwise check that the binary runs, e.g. codebase-memory-mcp --version",
      "Then call codebase_index again",
    ]);
  }
  return new CLIError(`The code analyzer is not installed: ${name}. ${analyzerInstallGuide()}`, ErrorCategory.USER, await installSuggestions(name));
}

export function analyzerNotFoundError(name: string): CLIError {
  return new CLIError(`Analyzer not found: ${name}`, ErrorCategory.NOT_FOUND, [
    "Run `dr analyzer discover --reselect` in the project to select an installed analyzer",
  ]);
}

// ---------------------------------------------------------------------------------------------
// git

export type GitResult = { ok: true; stdout: string } | { ok: false; error: string; missing?: boolean };
export type GitRunner = (args: string[], cwd: string) => Promise<GitResult>;

/** Runs git read-only: no shell, no optional locks (so it never contends for index.lock), a timeout. */
export const runGit: GitRunner = (args, cwd) =>
  new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, stdout: String(stdout) });
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        resolve({ ok: false, missing, error: String(stderr).trim() || error.message });
      }
    );
  });

// ---------------------------------------------------------------------------------------------
// index freshness: the one rule

/** DR's own folders. Changes under them never make the code index stale. */
const DR_FOLDERS = new Set(["documentation-robotics", ".dr"]);

// What codebase-memory-mcp makes nodes from besides the source code of SOURCE_EXT and INDEXED_EXT, measured on 0.13.0
// by indexing a file of each kind (#2815). Plain text and documentation that isn't a decision record are left out on
// purpose, though the graph holds Markdown headings: a documentation edit doesn't make the index stale.
/** YAML (keys, Ansible tasks, Kubernetes resources), other declarative and configuration files, and languages DR makes no cards from. */
const INDEXED_OTHER_EXT = /\.(ya?ml|json|toml|sql|tf|tfvars|hcl|proto|graphql|gql|prisma|xml|ini|properties|scss|cmake|mk|sh|bash|erl|ex|exs|hs|ml|fs|ps1|psm1|sol|sv|zig|clj|m|astro)$/i;
const INDEXED_OTHER_NAME = /(^|\/)((Dockerfile|Containerfile)[^/]*|Makefile|justfile|CMakeLists\.txt|requirements\.txt)$/i;
/** Decision records: the graph holds them as `ADR` nodes, which extraction reads. */
const DECISION_RECORD = /(^|\/)((adr|adrs|decisions|rfcs)\/.*|adr-\d+[^/]*)\.(md|mdx|rst)$/i;
/** Files and folders of those kinds the analyzer skips by name. */
const ANALYZER_SKIPS =
  /(^|\/)(\.claude|\.idea|\.vscode|\.devcontainer|coverage|target)\/|(^|\/)(package|tsconfig|jsconfig|composer|angular|deno|lerna|renovate|turbo|\.eslintrc)\.json$/;

/**
 * What tools write rather than people: test snapshots, changelog fragments and lockfiles (#2448). A path
 * is one by where it sits or what it is called, never by reading it.
 */
const GENERATED_FILES: ReadonlyArray<{ kind: string; test: RegExp }> = [
  {
    kind: "lockfile",
    test: /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|Podfile\.lock|Pipfile\.lock|poetry\.lock|uv\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|flake\.lock|gradle\.lockfile)$/,
  },
  { kind: "changelog-fragment", test: /(^|\/)(changelog\.d|changes\.d|newsfragments|\.changeset)\/[^/]+$/ },
  { kind: "snapshot", test: /(^|\/)(__[a-z_]*snapshots__|[^/]+-snapshots)\/|\.snap$/ },
];

/** The kind of generated file a changed path is (snapshot, changelog-fragment, lockfile), or undefined. */
export function generatedFileKind(file: string): string | undefined {
  const posix = file.replace(/\\/g, "/");
  return GENERATED_FILES.find((entry) => entry.test.test(posix))?.kind;
}

/** `file` with forward slashes, or null when it is in DR's own folders or in vendored or built code. */
function projectFile(file: string): string | null {
  const posix = file.replace(/\\/g, "/");
  return posix.split("/").some((segment) => DR_FOLDERS.has(segment)) || VENDOR_EXCLUDE.test(posix) ? null : posix;
}

/**
 * Whether `file` (relative to the codebase root) is source code, outside DR's own folders and vendored
 * or built code: what the model's drift counts as code to model.
 */
export function isCodeSource(file: string): boolean {
  const posix = projectFile(file);
  return posix !== null && (SOURCE_EXT.test(posix) || INDEXED_EXT.test(posix));
}

/**
 * Whether a change to `file` (relative to the codebase root) can change what the index holds: source
 * code, or another file the analyzer makes nodes from (declarative files, decision records) that no
 * tool wrote.
 */
export function isIndexedSource(file: string): boolean {
  if (isCodeSource(file)) return true;
  const posix = projectFile(file);
  if (posix === null || ANALYZER_SKIPS.test(posix) || generatedFileKind(posix)) return false;
  return INDEXED_OTHER_EXT.test(posix) || INDEXED_OTHER_NAME.test(posix) || DECISION_RECORD.test(posix);
}

/** An uncommitted change to a source file: `gone` when it was deleted or renamed away. */
interface WorkingChange {
  file: string;
  gone: boolean;
}

/**
 * The files with uncommitted changes (staged, unstaged or untracked), relative to the codebase
 * root: the source files, or the ones `wanted` names. A delete, and the old path of a rename, come
 * back `gone`. Null when git can't say.
 */
async function workingChanges(git: GitRunner, codebaseRoot: string, wanted: (file: string) => boolean = isIndexedSource): Promise<WorkingChange[] | null> {
  const prefix = await git(["rev-parse", "--show-prefix"], codebaseRoot);
  if (!prefix.ok) return null;
  const status = await git(["status", "--porcelain", "-z", "--untracked-files=all", "--", "."], codebaseRoot);
  if (!status.ok) return null;
  const top = prefix.stdout.trim();
  const local = (file: string): string | null => (!top ? file : file.startsWith(top) ? file.slice(top.length) : null);
  const changes: WorkingChange[] = [];
  const add = (file: string | undefined, gone: boolean) => {
    const l = file ? local(file) : null;
    if (l && wanted(l)) changes.push({ file: l, gone });
  };
  const parts = status.stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code[0] === "R" || code[0] === "C") {
      const from = parts[++i];
      add(file, false);
      if (code[0] === "R") add(from, true);
      continue;
    }
    add(file, code.includes("D"));
  }
  return changes;
}

/** A hash of each changed file's content; null for a file that is gone. */
async function hashWorkingChanges(codebaseRoot: string, changes: WorkingChange[]): Promise<Record<string, string | null>> {
  const files: Record<string, string | null> = {};
  for (const change of changes) {
    if (change.gone) {
      files[change.file] = null;
      continue;
    }
    try {
      files[change.file] = createHash("sha1").update(await readFile(path.join(codebaseRoot, change.file))).digest("hex");
    } catch {
      files[change.file] = null;
    }
  }
  return files;
}

/** The files `wanted` names that have uncommitted changes now, each with a hash of its content (null when it is gone); null when git can't say. */
export async function uncommittedFileHashes(codebaseRoot: string, wanted: (file: string) => boolean): Promise<Record<string, string | null> | null> {
  const changes = await workingChanges(runGit, codebaseRoot, wanted);
  return changes ? hashWorkingChanges(codebaseRoot, changes) : null;
}

/**
 * The uncommitted source files as an index run starts, so a later check can tell any change to
 * them, including a revert (`git stash`, `git checkout -- file`) that no mtime shows. Written by
 * codebase_index next to the index; used only when it belongs to the run that wrote the index.
 */
export interface WorktreeSnapshot {
  version: 1;
  jobId: string;
  takenAt: string;
  files: Record<string, string | null>;
}

const snapshotPath = (projectRoot: string, analyzer: string) =>
  path.join(projectRoot, ".dr", "analyzers", analyzer, "index-worktree.json");

/** The working tree's uncommitted source files now, with their content hashes. */
export async function takeWorktreeSnapshot(codebaseRoot: string, git: GitRunner = runGit): Promise<Omit<WorktreeSnapshot, "jobId"> | null> {
  const takenAt = new Date().toISOString();
  const changes = await workingChanges(git, codebaseRoot);
  if (!changes) return null;
  return { version: 1, takenAt, files: await hashWorkingChanges(codebaseRoot, changes) };
}

export async function writeWorktreeSnapshot(projectRoot: string, analyzer: string, snapshot: WorktreeSnapshot): Promise<void> {
  await mkdir(path.dirname(snapshotPath(projectRoot, analyzer)), { recursive: true });
  await writeFile(snapshotPath(projectRoot, analyzer), JSON.stringify(snapshot, null, 2));
}

/**
 * The snapshot of the run that wrote the current index, or null. It must belong to the last job,
 * that job must have finished, and the index must have been taken between the snapshot and the
 * job's end; an index from another run (a failed one, or `dr analyzer index` outside MCP) has none.
 */
export async function readWorktreeSnapshot(
  projectRoot: string,
  analyzer: string,
  indexedAt: string,
  isAlive?: (pid: number) => boolean
): Promise<WorktreeSnapshot | null> {
  let snapshot: WorktreeSnapshot;
  try {
    snapshot = JSON.parse(await readFile(snapshotPath(projectRoot, analyzer), "utf-8")) as WorktreeSnapshot;
  } catch {
    return null;
  }
  const job = await readIndexJob(projectRoot, { isAlive });
  const at = Date.parse(indexedAt);
  if (!job || job.jobId !== snapshot.jobId || job.state !== "done" || snapshot.version !== 1) return null;
  if (!(Date.parse(snapshot.takenAt) <= at) || (job.finishedAt && Date.parse(job.finishedAt) < at)) return null;
  return snapshot;
}

/** A clock a little ahead of this one still counts as now; beyond that an mtime is skew. */
const CLOCK_SKEW_MS = 1000;

/**
 * - `fresh`: no source file changed since the index was taken. HEAD may have moved, by commits
 *   that touched only the model, DR's folders or non-source files.
 * - `fresh-with-uncommitted-edits`: no commit changed a source file, but uncommitted source edits
 *   were written after the index was taken. The tools still run, with a warning.
 * - `stale`: commits since the index changed source files, or git can't tell. Source here is what
 *   isIndexedSource takes: code, and the other files the index holds.
 */
export type IndexState = "fresh" | "fresh-with-uncommitted-edits" | "stale";

export interface IndexJudgement {
  state: IndexState;
  /** Why the index is not plainly fresh, or why it is fresh though HEAD moved. */
  reason?: string;
  /** Source files changed by commits since the indexed commit. */
  committedSince: string[];
  /** Source files with uncommitted edits written after the index was taken. */
  editedSince: string[];
  /**
   * Source files the index read with uncommitted changes that have none now, and whose content is
   * no longer what the index read (reverted, or committed with other content). The index describes
   * code that is in no file now, so it is stale; they are not uncommitted edits (#2196).
   */
  changedSinceRead?: string[];
  /**
   * Changed source files (by commits since the index, or uncommitted) that the codebase's
   * `.cbmignore` leaves out of the index: they can't change what it holds, so they don't make it
   * stale (#2239). Listed so nothing is hidden.
   */
  ignoredChanges?: string[];
  /**
   * When the analyzer this dr runs is not the version that built the index: both versions, where
   * this process's PATH finds the binary, and whether the one it runs is the older (then
   * re-indexing would rebuild the index with it, #2396).
   */
  analyzerMismatch?: { indexedWith: string; installed: string; binary?: string; installedIsOlder: boolean };
  /**
   * Source files with uncommitted changes the index did read (they were already there when it was
   * taken, and have not changed since). The index describes them, but no commit does: an
   * extraction from this index is recorded against a HEAD that lacks that code (#1330). Does not
   * change `state`; `editedSince` (changes the index has not seen) does.
   */
  uncommittedRead?: string[];
  /** Set when the calling tool indexed the code before judging it (codebase-index.ts indexFirst). */
  indexedFirst?: IndexedFirst;
}

/** What indexFirst did before a tool judged the index, for the result's index.indexedFirst (#1347). */
export interface IndexedFirst {
  /** Why: the code was not indexed, the index was stale (and why), or a run was in flight. */
  why: string;
  jobId: string;
  /** True when this call started the run; false when it waited for one already in flight. */
  started: boolean;
  /** How long the call spent on the index, in whole seconds. */
  seconds: number;
  /** The .cbmignore check, when it has something to say (codebase_index's ignoreFile). */
  ignoreFile?: Record<string, unknown>;
}

/** What the rule asks git: commits between two points, and uncommitted edits after a time. */
export interface IndexProbe {
  /** Files changed between two commits, relative to the codebase root; null when git can't say. */
  changedBetween(from: string, to: string): Promise<string[] | null>;
  /** Source files with uncommitted edits written after `sinceMs`, relative to the codebase root. */
  editedSince(sinceMs: number): Promise<string[]>;
  /** Every source file with uncommitted changes now, seen by the index or not; absent when not asked. */
  dirtyFiles?(): Promise<string[]>;
  /**
   * Of the files the index read with uncommitted changes (the index run's snapshot), those that
   * have none now: `same` when their content is what the index read (they were committed as read),
   * `changed` otherwise. Absent without a snapshot.
   */
  readThenCommitted?(): Promise<{ same: string[]; changed: string[] }>;
  /** Which of `files` the codebase's `.cbmignore` leaves out of the index; absent: none. */
  ignored?(files: readonly string[]): Promise<ReadonlySet<string>>;
  /**
   * Whether `.cbmignore` was written after `sinceMs` (an uncommitted edit, or one git hides: DR
   * excludes its own `.cbmignore` through `.git/info/exclude`); absent: never.
   */
  ignoreFileWrittenSince?(sinceMs: number): Promise<boolean>;
}

/**
 * The probe the rule uses: git from the codebase root (async), or the injected deps.
 *
 * Uncommitted changes: with the snapshot of the run that wrote the index, any source file whose
 * uncommitted state differs from the snapshot (edited, deleted, renamed, reverted). Without one,
 * every delete and renamed-away path, and the files written after the index was taken; an mtime
 * in the future is clock skew and is ignored, so it can't ask for a re-index on every call.
 */
export function indexProbe(
  codebaseRoot: string,
  options: { git?: GitRunner; snapshot?: WorktreeSnapshot | null } & Pick<
    CodebaseToolDeps,
    "committedChanges" | "sourceEdits" | "sourceDirty" | "indexIgnored"
  > = {}
): IndexProbe {
  const git = options.git ?? runGit;
  const snapshot = options.snapshot;
  return {
    async ignored(files) {
      if (files.length === 0) return new Set();
      return (options.indexIgnored ?? cbmIgnored)(codebaseRoot, files);
    },
    async ignoreFileWrittenSince(sinceMs) {
      try {
        const mtime = (await stat(path.join(codebaseRoot, CBM_IGNORE))).mtimeMs;
        return mtime > sinceMs && mtime <= Date.now() + CLOCK_SKEW_MS;
      } catch {
        return false; // no .cbmignore: nothing it could leave out
      }
    },
    ...(snapshot
      ? {
          async readThenCommitted() {
            const changes = await workingChanges(git, codebaseRoot);
            if (!changes) return { same: [], changed: [] };
            const dirtyNow = new Set(changes.map((c) => c.file));
            const clean = Object.keys(snapshot.files).filter((file) => !dirtyNow.has(file));
            const same: string[] = [];
            const changed: string[] = [];
            for (const file of clean) {
              const now = await hashWorkingChanges(codebaseRoot, [{ file, gone: false }]);
              // Equal hashes, or gone both then and now (a delete committed as read).
              (now[file] === snapshot.files[file] ? same : changed).push(file);
            }
            return { same: same.sort(), changed: changed.sort() };
          },
        }
      : {}),
    async changedBetween(from, to) {
      if (options.committedChanges) return options.committedChanges(codebaseRoot, from, to);
      const result = await git(["diff", "--name-only", "--no-renames", "-z", "--relative", from, to, "--"], codebaseRoot);
      return result.ok ? result.stdout.split("\0").filter((file) => file.length > 0) : null;
    },
    async dirtyFiles() {
      if (options.sourceDirty) return options.sourceDirty(codebaseRoot, isIndexedSource);
      return [...new Set((await workingChanges(git, codebaseRoot))?.map((c) => c.file) ?? [])].sort();
    },
    async editedSince(sinceMs) {
      if (options.sourceEdits) return options.sourceEdits(codebaseRoot, sinceMs, isIndexedSource);
      const changes = await workingChanges(git, codebaseRoot);
      if (!changes) return [];
      if (snapshot) {
        // Only files with uncommitted changes now: one the index read uncommitted that has none now
        // is readThenCommitted's, never an uncommitted edit (#2196).
        const now = await hashWorkingChanges(codebaseRoot, changes);
        const then = snapshot.files;
        return Object.keys(now).filter((file) => !(file in then) || now[file] !== then[file]);
      }
      const limit = Date.now() + CLOCK_SKEW_MS;
      const edited: string[] = [];
      for (const change of changes) {
        if (change.gone) {
          edited.push(change.file);
          continue;
        }
        try {
          const mtime = (await stat(path.join(codebaseRoot, change.file))).mtimeMs;
          if (mtime > sinceMs && mtime <= limit) edited.push(change.file);
        } catch {
          edited.push(change.file); // listed by git, gone now
        }
      }
      return [...new Set(edited)];
    },
  };
}

const short = (sha: string): string => sha.slice(0, 7);

function listed(files: string[]): string {
  return files.length > 5 ? `${files.slice(0, 5).join(", ")} and ${files.length - 5} more` : files.join(", ");
}

/** The `.cbmignore` at the codebase root, as git names it from there. */
const CBM_IGNORE = ".cbmignore";

/**
 * The analyzer mismatch's reason: which version built the index, which one this dr runs and where
 * its PATH finds it, and, when the one it runs is older, that re-indexing would rebuild the index
 * with it (#2396): the PATH, not the index, is then what to look at.
 */
function analyzerMismatchReason(m: NonNullable<IndexJudgement["analyzerMismatch"]>): string {
  const where = m.binary ? ` (${m.binary})` : "";
  const base = `it was built by analyzer version ${m.indexedWith}, and this dr runs ${m.installed}${where}`;
  if (!m.installedIsOlder) return base;
  return (
    `${base}, an older version: re-indexing would rebuild it with ${m.installed}. If ${m.indexedWith} is installed ` +
    "elsewhere (first on your shell's PATH, say), the dr MCP server's PATH finds the older copy first: remove that copy " +
    "or put the newer one first on the server's PATH and restart the client; re-index only to use the older version"
  );
}

/**
 * Whether an index taken at `indexedCommit` and `indexedAt` still describes the code at `head`.
 * The one freshness rule for project_status, codebase_index, codebase_verify, codebase_query and
 * codebase_extract: each reads the index's state from here, never by a rule of its own.
 *
 * An index built by another analyzer version than `installed` is stale whatever the code did: an
 * analyzer upgrade can change the graph's format and qualified names (codebase-memory-mcp 0.11,
 * 0.12.0 and 0.12.1 each did). A version unknown on either side does not count. With the binary's
 * path, the reason names it, and says when re-indexing would downgrade (#2396).
 *
 * An index that holds no code (`nodeCount` 0), or that was joined from another process's run
 * (`joined`: its commit and start are unknown), is stale whatever its commit (#1345): a tool that
 * read it as fresh could find nothing, or miss code, and say nothing changed.
 *
 * Changes the index can't hold don't count: files the codebase's `.cbmignore` leaves out
 * (`ignoredChanges`, #2239; unless commits since the index changed `.cbmignore` itself), and files
 * the index read with uncommitted changes that were then committed as read (#2196). A file the
 * index read uncommitted whose content has changed since, with no uncommitted change now
 * (reverted, or committed differently), makes it stale, and is never called an uncommitted edit.
 */
export async function judgeIndex(
  index: { indexedCommit: string; indexedAt: string; analyzerVersion?: string; nodeCount?: number; joined?: boolean },
  head: string | null,
  probe: IndexProbe,
  installed?: InstalledAnalyzerBinary | string | null
): Promise<IndexJudgement> {
  if (head === null) {
    return { state: "stale", reason: "the code's git HEAD can't be read", committedSince: [], editedSince: [] };
  }
  const untrusted = indexUntrusted({ node_count: index.nodeCount ?? 1, joined: index.joined });
  if (untrusted) return { state: "stale", reason: untrusted, committedSince: [], editedSince: [] };
  const installedVersion = typeof installed === "string" ? installed : (installed?.version ?? null);
  if (analyzerChanged({ analyzer_version: index.analyzerVersion }, installedVersion)) {
    const analyzerMismatch = {
      indexedWith: index.analyzerVersion!,
      installed: installedVersion!,
      ...(installed && typeof installed !== "string" && installed.path ? { binary: installed.path } : {}),
      installedIsOlder: compareSpecVersions(installedVersion!, index.analyzerVersion!) < 0,
    };
    return { state: "stale", reason: analyzerMismatchReason(analyzerMismatch), committedSince: [], editedSince: [], analyzerMismatch };
  }
  const readThen = probe.readThenCommitted ? await probe.readThenCommitted() : { same: [], changed: [] };
  const readAsCommitted = new Set(readThen.same);
  let committedSince: string[] = [];
  let ignoreFileChanged = false;
  let moved: string | undefined;
  if (head !== index.indexedCommit) {
    const changed = await probe.changedBetween(index.indexedCommit, head);
    if (changed === null) {
      return {
        state: "stale",
        reason: `it was taken at git HEAD ${index.indexedCommit}, and the code is now at ${head}`,
        committedSince: [],
        editedSince: [],
      };
    }
    ignoreFileChanged = changed.includes(CBM_IGNORE);
    // A file the index read uncommitted and that was committed as read: the index has that content.
    committedSince = changed.filter((file) => isIndexedSource(file) && !readAsCommitted.has(file)).sort();
  }
  // What .cbmignore leaves out can't change the index, unless .cbmignore itself changed since: in
  // commits, or written after the index was taken (an uncommitted edit git may not even show).
  const takenAt = Date.parse(index.indexedAt);
  if (!ignoreFileChanged && probe.ignoreFileWrittenSince && !Number.isNaN(takenAt)) {
    ignoreFileChanged = await probe.ignoreFileWrittenSince(takenAt);
  }
  const ignore = async (files: string[]): Promise<ReadonlySet<string>> =>
    ignoreFileChanged || !probe.ignored || files.length === 0 ? new Set() : probe.ignored(files);
  const ignoredCommitted = await ignore(committedSince);
  committedSince = committedSince.filter((file) => !ignoredCommitted.has(file));
  const ignoredChanges = new Set(ignoredCommitted);
  const ignoredNote = () => (ignoredChanges.size ? { ignoredChanges: [...ignoredChanges].sort() } : {});
  // Uncommitted edits the index hasn't seen. A stale index answers per file (#2597, #2603), so the files
  // edited since it was taken are read here too, whichever way it is stale: a caller that holds the stale
  // files out must hold these out as well, never compare them against the graph as it was.
  const readEdits = async () => {
    const at = Date.parse(index.indexedAt);
    let edited = Number.isNaN(at) ? [] : [...(await probe.editedSince(at))].sort();
    let dirty = probe.dirtyFiles ? (await probe.dirtyFiles()).filter((f) => !edited.includes(f)) : [];
    const ignoredNow = await ignore([...edited, ...dirty]);
    for (const file of ignoredNow) ignoredChanges.add(file);
    edited = edited.filter((file) => !ignoredNow.has(file) && !committedSince.includes(file));
    dirty = dirty.filter((file) => !ignoredNow.has(file));
    return { edited, dirty };
  };
  if (committedSince.length > 0) {
    const { edited } = await readEdits();
    const n = committedSince.length;
    return {
      state: "stale",
      reason:
        `${n} source file${n === 1 ? "" : "s"} changed in commits since it was taken at ` +
        `${short(index.indexedCommit)} (the code is now at ${short(head)}): ${listed(committedSince)}`,
      committedSince,
      editedSince: edited,
      ...ignoredNote(),
    };
  }
  const ignoredRead = await ignore(readThen.changed);
  for (const file of ignoredRead) ignoredChanges.add(file);
  const changedSinceRead = readThen.changed.filter((file) => !ignoredRead.has(file));
  if (changedSinceRead.length > 0) {
    const { edited } = await readEdits();
    const n = changedSinceRead.length;
    return {
      state: "stale",
      reason:
        `${n} source file${n === 1 ? "" : "s"} the index read with uncommitted changes ${n === 1 ? "has" : "have"} none now, ` +
        `and ${n === 1 ? "its" : "their"} content is no longer what it read (reverted, or committed differently): ${listed(changedSinceRead)}`,
      committedSince,
      editedSince: edited,
      changedSinceRead,
      ...ignoredNote(),
    };
  }
  if (head !== index.indexedCommit) {
    moved = `the code moved from ${short(index.indexedCommit)} to ${short(head)}, but no commit since changed a source file the index holds`;
    if (ignoredChanges.size) moved += ` (.cbmignore leaves out the ones that changed: ${listed([...ignoredChanges].sort())})`;
    if (readAsCommitted.size) moved += "; the index read the committed changes before they were committed";
  }
  const { edited: editedSince, dirty } = await readEdits();
  const uncommittedRead = dirty.length ? { uncommittedRead: dirty } : {};
  if (editedSince.length > 0) {
    const n = editedSince.length;
    return {
      state: "fresh-with-uncommitted-edits",
      reason: `${n} source file${n === 1 ? " has" : "s have"} uncommitted changes (edits, deletes or renames) the index hasn't seen: ${listed(editedSince)}`,
      committedSince,
      editedSince,
      ...uncommittedRead,
      ...ignoredNote(),
    };
  }
  return { state: "fresh", ...(moved ? { reason: moved } : {}), committedSince, editedSince, ...uncommittedRead, ...ignoredNote() };
}

/**
 * The index's freshness by the rule, read the way the codebase tools read it. With
 * `uncommittedEdits: false` it skips the uncommitted-edits check (which never makes an index
 * stale), so `fresh-with-uncommitted-edits` reads as `fresh`.
 */
export async function assessIndex(
  projectRoot: string,
  analyzer: string,
  codebaseRoot: string,
  deps: CodebaseToolDeps,
  options: { uncommittedEdits?: boolean } = {}
): Promise<{ freshness: IndexFreshness; judgement: IndexJudgement | null }> {
  const freshness = await readIndexFreshness(projectRoot, analyzer, codebaseRoot, deps.gitHead);
  if (!freshness.indexed) return { freshness, judgement: null };
  // Only an index that recorded its analyzer version can be judged by it; don't run the binary otherwise.
  const installed = freshness.meta.analyzer_version ? await installedAnalyzer(analyzer, deps) : null;
  // Always read: a file committed as the index read it is part of the rule (#2196); only the
  // uncommitted-edits check below is optional.
  const snapshot = await readWorktreeSnapshot(projectRoot, analyzer, freshness.meta.timestamp, deps.isAlive);
  const probe = indexProbe(codebaseRoot, { ...deps, snapshot });
  const judgement = await judgeIndex(
    {
      indexedCommit: freshness.meta.git_head,
      indexedAt: freshness.meta.timestamp,
      analyzerVersion: freshness.meta.analyzer_version,
      nodeCount: freshness.meta.node_count,
      joined: freshness.meta.joined,
    },
    freshness.currentGitHead,
    options.uncommittedEdits === false ? { ...probe, editedSince: async () => [], dirtyFiles: undefined } : probe,
    installed
  );
  return { freshness, judgement };
}

/** The selected analyzer and its index, judged by the rule (assessSelectedIndex). */
export interface IndexAssessment {
  analyzer: string | null;
  freshness: IndexFreshness;
  judgement: IndexJudgement | null;
}

/** assessIndex for the analyzer the session selected; not indexed when none is selected. */
export async function assessSelectedIndex(
  projectRoot: string,
  codebaseRoot: string,
  deps: CodebaseToolDeps,
  options: { uncommittedEdits?: boolean } = {}
): Promise<IndexAssessment> {
  const analyzer = (await readSession(projectRoot))?.active_analyzer ?? null;
  if (!analyzer) return { analyzer: null, freshness: { indexed: false, fresh: false }, judgement: null };
  return { analyzer, ...(await assessIndex(projectRoot, analyzer, codebaseRoot, deps, options)) };
}

/** What to say when the index read source files that no commit holds yet (#1330). */
export function uncommittedReadNote(files: readonly string[]): string {
  const n = files.length;
  return (
    `${n} source file${n === 1 ? " has" : "s have"} uncommitted changes the index read (${listed([...files])}). Code extracted from it ` +
    "exists in no commit: commit it before landing what you model, or the landing is recorded against a HEAD that lacks that code."
  );
}

/**
 * The index part of a codebase tool result. `fresh` is true only for the `fresh` state. Without a
 * judgement it never judges by HEAD equality: it reports the freshness it was given, which
 * requireFreshIndex sets by the rule, and otherwise says the state is unknown.
 *
 * Pass the judgement whenever there is one, so the state matches project_status: a caller of
 * requireFreshIndex passes its `index` (`describeIndex(result.freshness, result.index)`), and
 * then uncommitted edits read `fresh-with-uncommitted-edits` (with `fresh: false`, the reason and
 * `uncommittedEdits`) instead of a plain `fresh` beside a warning about those edits.
 */
export function describeIndex(freshness: IndexFreshness, judgement?: IndexJudgement | null): Record<string, unknown> {
  if (!freshness.indexed) return { indexed: false, fresh: false };
  const state: IndexState | "unknown" = judgement?.state ?? (freshness.fresh ? "fresh" : "unknown");
  return {
    indexed: true,
    fresh: state === "fresh",
    state,
    ...(judgement?.reason ? { reason: judgement.reason } : {}),
    ...(judgement?.editedSince.length ? { uncommittedEdits: judgement.editedSince } : {}),
    ...(judgement?.changedSinceRead?.length ? { changedSinceRead: judgement.changedSinceRead } : {}),
    ...(judgement?.ignoredChanges?.length ? { ignoredChanges: judgement.ignoredChanges } : {}),
    ...(judgement?.analyzerMismatch ? { analyzerMismatch: judgement.analyzerMismatch } : {}),
    ...(judgement?.uncommittedRead?.length ? { uncommittedInIndex: judgement.uncommittedRead, uncommittedNote: uncommittedReadNote(judgement.uncommittedRead) } : {}),
    lastIndexed: freshness.meta.timestamp,
    gitHead: freshness.meta.git_head,
    currentGitHead: freshness.currentGitHead,
    nodeCount: freshness.meta.node_count,
    edgeCount: freshness.meta.edge_count,
    ...(freshness.meta.analyzer_version ? { analyzerVersion: freshness.meta.analyzer_version } : {}),
    ...(freshness.meta.joined ? { joined: true } : {}),
    ...(judgement?.indexedFirst ? { indexedFirst: judgement.indexedFirst } : {}),
  };
}

/**
 * What to do about a stale index: re-index, except when this dr runs an older analyzer than the
 * one that built it (#2396), where the PATH is the thing to fix and re-indexing would downgrade.
 */
export function staleSuggestions(judgement: Pick<IndexJudgement, "analyzerMismatch">, reindex: string): string[] {
  const m = judgement.analyzerMismatch;
  if (!m?.installedIsOlder) return [reindex];
  return [
    `Check which codebase-memory-mcp the dr MCP server runs${m.binary ? ` (${m.binary}, ${m.installed})` : ""} against the one you meant to install (${m.indexedWith}); fix the server's PATH or remove the old copy, then restart the client`,
    `Or, to use ${m.installed}: ${reindex}`,
  ];
}

/**
 * The source files the index does not hold as they are now, by the rule (judgeIndex): changed in commits since it was
 * taken, read uncommitted and since changed, or edited uncommitted since. A tool that answers by file leaves these out
 * and names them (#2597). Empty for an index that is stale as a whole (no HEAD, no code, another analyzer): that
 * names no files, and the tools refuse it.
 */
export function indexStaleFiles(judgement: Pick<IndexJudgement, "committedSince" | "editedSince" | "changedSinceRead">): string[] {
  return [...new Set([...judgement.committedSince, ...(judgement.changedSinceRead ?? []), ...judgement.editedSince])].sort();
}

/** The call that brings a stale index up to date: codebase_index re-indexes a stale index without force. */
export function refreshIndexCall(rootPath?: string): string {
  return `codebase_index ${JSON.stringify({ wait: 30, ...(rootPath ? { rootPath } : {}) })}`;
}

/**
 * What a stale index leaves unconfirmed, for a tool that answered anyway: how many source files it holds out of date
 * (the first few named), what that means for the answer, and the exact call that refreshes it, then `again`.
 * `touched` are the stale files the question itself names: the answer says nothing sure of those; `unnamed` is said instead when
 * the question names none (a question that names no files, like a graph query, says what it may miss).
 */
export function staleIndexNote(files: readonly string[], options: { refresh: string; again: string; touched?: readonly string[]; unnamed?: string }): string {
  const n = files.length;
  const touched = options.touched ?? [];
  return (
    `The index is stale in ${n} source file${n === 1 ? "" : "s"} (changed since it was taken): ${listed([...files])}. ` +
    (touched.length
      ? `${touched.length} of them ${touched.length === 1 ? "is" : "are"} named by this question (${listed([...touched])}): what the index says of ${touched.length === 1 ? "it" : "them"} is not confirmed, so ${touched.length === 1 ? "it is" : "they are"} listed to check, not counted as missing. `
      : (options.unnamed ?? "None of them is named by this question, so the answer holds for the files it names. ")) +
    `Call ${options.refresh} to re-index, then ${options.again}.`
  );
}

/** Stale files named in an answer's `staleIndex` before the rest are counted. */
export const STALE_FILES_SHOWN = 10;

/**
 * The `staleIndex` block of an answer given on an index stale in only some files (#2597, #2603): how many
 * source files, the first few, what the answer held out because of them (`held`, the tool's own counts),
 * the exact call that refreshes the index, and what to do after. Undefined when no file is stale.
 */
export function staleIndexSection<H extends object>(
  files: readonly string[],
  options: { refresh: string; again: string; held?: H; touched?: readonly string[]; unnamed?: string }
): { refresh: string; total: number; first: string[]; held?: H; note: string } | undefined {
  if (files.length === 0) return undefined;
  const { held, ...noteOptions } = options;
  return {
    refresh: options.refresh,
    total: files.length,
    first: [...files].slice(0, STALE_FILES_SHOWN),
    ...(held ? { held } : {}),
    note: staleIndexNote(files, noteOptions),
  };
}

/** How an agent waits for an index run: a blocking call, not a tight polling loop. */
export const WAIT_FOR_INDEX = "Call codebase_index with status: true and wait: 30 until job.state is done";

/**
 * The analyzer and its index, when the index is usable: not stale by the rule (judgeIndex), with
 * no index run in flight. Otherwise a CLIError that points at codebase_index, then `tool` again.
 *
 * With `indexedFirst` (what indexFirst did just before), the returned judgement carries it, so the
 * tool's describeIndex says the call indexed first and how long it took. With `assessment` (the one
 * indexFirst made, with the same `uncommittedEdits`), the index isn't judged a second time.
 *
 * Uncommitted edits never block. With `uncommittedEdits: true`, `index.state` is
 * `fresh-with-uncommitted-edits` when uncommitted source edits are newer than the index, and
 * `index.editedSince` lists them for the caller's warning; without it that check is skipped.
 */
export async function requireFreshIndex(
  projectRoot: string,
  codebaseRoot: string,
  deps: CodebaseToolDeps,
  tool: string,
  options: {
    uncommittedEdits?: boolean;
    indexedFirst?: IndexedFirst | null;
    assessment?: IndexAssessment;
    whenRefused?: string;
    /**
     * The call only reads a record a run wrote (codebase_extract's list or later page, #2538): a stale index doesn't refuse it, since it
     * reads no graph. The returned judgement keeps state "stale", for the caller to say so with the call that reads the code as it is now.
     */
    readsRecord?: boolean;
    /**
     * The call answers by file (#2597): an index stale only in named source files (commits since it changed them, or they changed after it
     * read them) doesn't refuse it. The stale files come back in `staleFiles` for the caller to leave out and name, and the judgement keeps
     * state "stale". An index stale as a whole (no HEAD, no code, another analyzer's, git can't compare) names no files and still refuses.
     */
    perFile?: boolean;
  } = {}
): Promise<{
  analyzer: string;
  freshness: Extract<IndexFreshness, { indexed: true }> & { currentGitHead: string };
  index: IndexJudgement;
  /** The source files the index doesn't hold as they are now (see indexStaleFiles); empty when the index is fresh. */
  staleFiles: string[];
}> {
  const reindex = `Call codebase_index with wait: 30 (then with status: true and wait: 30 until job.state is done), then call ${tool} again`;
  // Why this call didn't index first, when the tool says (a view, page or list reads a record; autoIndex: false).
  const refusedBecause = options.whenRefused ? [options.whenRefused] : [];
  const job = await readIndexJob(projectRoot, { isAlive: deps.isAlive });
  if (job?.state === "running") {
    throw new CLIError(`An index run is in progress (started ${job.startedAt})`, ErrorCategory.USER, [
      `${WAIT_FOR_INDEX}, then call ${tool} again`,
    ]);
  }
  const { analyzer, freshness, judgement } =
    options.assessment ?? (await assessSelectedIndex(projectRoot, codebaseRoot, deps, { uncommittedEdits: options.uncommittedEdits === true }));
  if (!analyzer || !freshness.indexed || !judgement) {
    throw new CLIError("The code is not indexed", ErrorCategory.USER, [reindex, ...refusedBecause]);
  }
  const staleInFiles = judgement.committedSince.length > 0 || (judgement.changedSinceRead?.length ?? 0) > 0;
  const readsStale =
    judgement.state === "stale" && freshness.currentGitHead !== null && (options.readsRecord === true || (options.perFile === true && staleInFiles));
  if (!readsStale && (judgement.state === "stale" || freshness.currentGitHead === null)) {
    const why = freshness.currentGitHead === null ? `the code's git HEAD can't be read in ${codebaseRoot}` : judgement.reason;
    throw new CLIError(`The index is stale: ${why}`, ErrorCategory.USER, [...staleSuggestions(judgement, reindex), ...refusedBecause]);
  }
  return {
    analyzer,
    // `fresh` by the rule, not by HEAD equality, for callers that describe it (describeIndex).
    freshness: { ...freshness, fresh: !readsStale } as Extract<IndexFreshness, { indexed: true }> & { currentGitHead: string },
    index: options.indexedFirst ? { ...judgement, indexedFirst: options.indexedFirst } : judgement,
    staleFiles: indexStaleFiles(judgement),
  };
}
