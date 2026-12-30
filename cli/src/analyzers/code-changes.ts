/**
 * The files a git range changed, for `codebase_extract` with `since`: what the branch (or the
 * commits since a ref) added, modified, renamed and deleted, plus uncommitted and untracked files,
 * relative to the codebase root, with the lines each changed file changed. DR's own folders
 * (`documentation-robotics/`, `.dr/`) are never part of it. Read-only git, no shell.
 */
import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { SOURCE_EXTENSIONS } from "./cards/build.js";
import type { CodeChanges, LineRanges } from "./extraction-plan.js";
import { GIT_READ_CONFIG } from "../core/git-read-config.js";
import { readBlobsAtCommit } from "../core/git-batch.js";

export interface CodeChangesResult extends CodeChanges {
  /** The commit the range starts from: the merge base of `since` and HEAD. */
  base: string;
  /**
   * `since` is a local branch that is behind its upstream, so the range reaches back past work the upstream already has (#2191):
   * what the upstream's merge base would give instead, for the answer to name.
   */
  behindUpstream?: BehindUpstream;
  /**
   * Reads these files at the base together, so the `fileAtBase` calls for them don't each start git (#2748).
   * Only for time: a caller that skips it gets each file from its own git call.
   */
  readAtBase?: (files: Iterable<string>) => void;
}

/** A local branch named by `since` that its upstream has moved past. */
export interface BehindUpstream {
  /** The branch `since` named. */
  branch: string;
  /** Its upstream (`origin/main`). */
  upstream: string;
  /** The upstream's merge base with HEAD: where the range starts if `since` names the upstream. */
  upstreamBase: string;
  /** Commits the upstream has that the local branch lacks. */
  behind: number;
  /** Files the range changes now, and files it would change from the upstream's merge base (null when git couldn't count them). */
  files: number | null;
  upstreamFiles: number | null;
}

export type { LineRanges };

/** Folders, relative to the codebase root, that hold DR's own files: never changed code. */
export const DR_OWN_DIRS: readonly string[] = Object.freeze(["documentation-robotics", ".dr"]);

/** Whether a codebase-relative path is inside one of these folders. */
export function inDirs(file: string, dirs: readonly string[]): boolean {
  return dirs.some((d) => !!d && (file === d || file.startsWith(d.replace(/\/+$/, "") + "/")));
}

/** Output git may return: a whole range's diff, a large file at the base. */
const MAX_BUFFER = 64 * 1024 * 1024;

function git(args: string[], cwd: string): { ok: true; out: string } | { ok: false; error: string } {
  const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd, encoding: "utf-8", stdio: "pipe", timeout: 30_000, maxBuffer: MAX_BUFFER });
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || `git exited ${r.status}`).trim() };
  return { ok: true, out: r.stdout };
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Parse `git diff --name-status -z` output into changed and deleted files (repo-relative). */
export function parseNameStatus(out: string, into: { changed: Set<string>; deleted: Map<string, string | null> }): void {
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const from = parts[i++];
      const to = parts[i++];
      if (code === "R" && from) {
        into.deleted.set(from, to ?? null);
        into.changed.delete(from);
      }
      if (to) {
        into.changed.add(to);
        into.deleted.delete(to);
      }
    } else {
      const file = parts[i++];
      if (!file) continue;
      if (code === "D") {
        into.deleted.set(file, null);
        into.changed.delete(file);
      } else {
        into.changed.add(file);
        into.deleted.delete(file);
      }
    }
  }
}

/**
 * Parse `git diff -U0` output into the new-side line ranges of each file (repo-relative). A file
 * the diff creates (`--- /dev/null`) is "all".
 */
export function parseHunks(out: string): Map<string, LineRanges> {
  const hunks = new Map<string, LineRanges>();
  let file: string | null = null;
  let created = false;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      created = false;
    } else if (line.startsWith("--- ")) {
      created = line === "--- /dev/null";
    } else if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? null : line.slice(4).replace(/\t$/, "").replace(/^b\//, "");
      if (file && created) hunks.set(file, "all");
    } else if (file && line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      const ranges = hunks.get(file) ?? [];
      if (!m || ranges === "all") continue;
      const start = Math.max(Number(m[1]), 1);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      // A pure deletion (count 0) changes the code around the line it follows; it is marked, so
      // the symbol that line belongs to isn't credited with code removed after it.
      ranges.push(count === 0 ? [start, start, true] : [start, start + count - 1]);
      hunks.set(file, ranges);
    }
  }
  return hunks;
}

/** Whether a symbol's lines touch a file's changed lines (a symbol with no lines counts only in a new file). */
export function changedInRange(ranges: LineRanges | undefined, start: number | null, end: number | null): boolean {
  if (!ranges) return false;
  if (ranges === "all") return true;
  if (start === null) return false;
  const last = end ?? start;
  // A deletion after line N is inside the symbol only when N is before its last line: code
  // removed after a method's closing line is its container's change, not the method's.
  return ranges.some(([a, b, deletion]) => (deletion ? a >= start && a < last : a <= last && b >= start));
}

/**
 * Files changed between the merge base of `since` and HEAD, and in the working tree, relative to
 * the codebase root. Files outside the codebase root, and DR's own folders ({@link DR_OWN_DIRS}),
 * are left out.
 *
 * @throws CLIError when the codebase is not in git or `since` is not a commit
 */
export async function codeChangesSince(codeRoot: string, since: string): Promise<CodeChangesResult> {
  const codebaseRoot = realRoot(codeRoot);
  const top = git(["rev-parse", "--show-toplevel"], codebaseRoot);
  if (!top.ok) throw new CLIError(`The code is not in a git repository: ${codebaseRoot}`, ErrorCategory.USER, ["Call codebase_extract without since"]);
  if (since.startsWith("-")) throw new CLIError(`since is not a git ref: ${since}`, ErrorCategory.USER);
  const commit = git(["rev-parse", "--verify", "--quiet", `${since}^{commit}`], codebaseRoot);
  if (!commit.ok || !commit.out.trim()) {
    throw new CLIError(`since is not a commit in this repository: ${since}`, ErrorCategory.USER, [
      "Pass a branch, tag or commit, e.g. the branch the work started from (main)",
    ]);
  }
  const mergeBase = git(["merge-base", commit.out.trim(), "HEAD"], codebaseRoot);
  const base = mergeBase.ok && mergeBase.out.trim() ? mergeBase.out.trim() : commit.out.trim();

  const repo = { changed: new Set<string>(), deleted: new Map<string, string | null>() };
  for (const args of [
    ["diff", "--name-status", "-z", "-M", base, "HEAD"],
    ["diff", "--name-status", "-z", "-M", "HEAD"],
  ]) {
    const r = git(args, codebaseRoot);
    if (!r.ok) throw new CLIError(`git ${args.join(" ")} failed: ${r.error}`, ErrorCategory.SYSTEM);
    parseNameStatus(r.out, repo);
  }
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--full-name"], top.out.trim());
  const untrackedFiles = untracked.ok ? untracked.out.split("\0").filter(Boolean) : [];
  for (const f of untrackedFiles) {
    // A file deleted or renamed away in the range and then recreated is there again.
    repo.changed.add(f);
    repo.deleted.delete(f);
  }
  // The changed lines, from the base to the working tree; an untracked file is all new.
  // Only source files count, and never DR's own folders.
  const pathspecs = [
    ...SOURCE_EXTENSIONS.map((ext) => `:(glob,icase)**/*.${ext}`),
    ...DR_OWN_DIRS.map((d) => `:(exclude)${d}`),
  ];
  const diff = git(["diff", "-U0", "-M", "--no-color", "--no-ext-diff", "--no-textconv", base, "--", ...pathspecs], codebaseRoot);
  const repoHunks = diff.ok ? parseHunks(diff.out) : new Map<string, LineRanges>();
  const hunksError = diff.ok ? undefined : diff.error.split("\n")[0];
  for (const f of untrackedFiles) repoHunks.set(f, "all");

  const prefix = toPosix(path.relative(top.out.trim(), codebaseRoot));
  const local = localFiles(top.out.trim(), codebaseRoot);
  const behindUpstream = behindItsUpstream(codebaseRoot, since, commit.out.trim(), base, local);
  const changed = new Set<string>();
  for (const f of repo.changed) {
    const l = local(f);
    if (l) changed.add(l);
  }
  const deleted = new Map<string, string | null>();
  for (const [from, to] of repo.deleted) {
    const l = local(from);
    if (l) deleted.set(l, to ? local(to) : null);
  }
  const hunks = new Map<string, LineRanges>();
  for (const [f, ranges] of repoHunks) {
    const l = local(f);
    if (l && changed.has(l)) hunks.set(l, ranges);
  }
  const topDir = top.out.trim();
  // The base is a commit: what a file held there is read once.
  const read = new Map<string, string | null | undefined>();
  const fromTop = (file: string): string => (prefix ? `${prefix}/${file}` : file);
  const readAtBase = (files: Iterable<string>): void => {
    const unread = new Map([...files].filter((f) => !read.has(f)).map((f) => [fromTop(f), f]));
    for (const [named, text] of readBlobsAtCommit(topDir, base, [...unread.keys()])) read.set(unread.get(named)!, text);
  };
  const fileAtBase = (file: string): string | null | undefined => {
    if (!read.has(file)) {
      const r = git(["show", `${base}:${fromTop(file)}`], topDir);
      // Absent at the base, or a failure git can't explain (too big, git broken): can't tell.
      let text = r.ok ? r.out : /does not exist in|exists on disk, but not in/.test(r.error) ? null : undefined;
      // `git show` reads a path it can't find as a pattern when it holds `[`, `*`, `?` or `\`, and prints
      // nothing where it should say the file was not there (a new `[id]` route): the base's tree says which.
      // Asked of the tree, not read from git's words: an older git words a missing path another way.
      if (text === "") {
        const listed = git(["--literal-pathspecs", "ls-tree", "-z", "--name-only", "--full-tree", base, "--", fromTop(file)], topDir);
        text = !listed.ok ? undefined : listed.out === "" ? null : "";
      }
      read.set(file, text);
    }
    return read.get(file);
  };
  return { base, changed, deleted, hunks, ...(hunksError ? { hunksError } : {}), ...(behindUpstream ? { behindUpstream } : {}), fileAtBase, readAtBase };
}

/** Maps a path git names (from the top of the work tree) to one relative to the codebase root: null outside it and inside DR's own folders. */
function localFiles(top: string, codebaseRoot: string): (file: string) => string | null {
  const prefix = toPosix(path.relative(top, codebaseRoot));
  return (f) => {
    const l = !prefix ? f : f.startsWith(prefix + "/") ? f.slice(prefix.length + 1) : null;
    return l && !inDirs(l, DR_OWN_DIRS) ? l : null;
  };
}

/** git names paths from the real top of the work tree, so a root reached through a symlink (macOS /var) is read by its real path. */
function realRoot(codebaseRoot: string): string {
  try {
    return realpathSync(codebaseRoot);
  } catch {
    return codebaseRoot;
  }
}

/**
 * The stale-base check without reading the range: `since` (a branch, tag or commit) against HEAD, through the same
 * `behindItsUpstream` that `codeChangesSince` uses, for a tool that reads a base ref but not its diff (project_status, #2546).
 * Undefined when `since` is no local branch behind its upstream, and when git can't say.
 */
export function baseBehindUpstream(
  codebaseRoot: string,
  since: string
): { base: string; behindUpstream: BehindUpstream } | undefined {
  if (!since || since.startsWith("-")) return undefined;
  const top = git(["rev-parse", "--show-toplevel"], codebaseRoot);
  const commit = git(["rev-parse", "--verify", "--quiet", `${since}^{commit}`], codebaseRoot);
  if (!top.ok || !commit.ok || !commit.out.trim()) return undefined;
  const mergeBase = git(["merge-base", commit.out.trim(), "HEAD"], codebaseRoot);
  const base = mergeBase.ok && mergeBase.out.trim() ? mergeBase.out.trim() : commit.out.trim();
  const behindUpstream = behindItsUpstream(codebaseRoot, since, commit.out.trim(), base, localFiles(top.out.trim(), realRoot(codebaseRoot)));
  return behindUpstream ? { base, behindUpstream } : undefined;
}

/** `sinceWarning` for a base ref read without its diff: the one sentence, or undefined when the base is not behind its upstream. */
export function baseRefWarning(codebaseRoot: string, since: string, then?: string): string | undefined {
  const stale = baseBehindUpstream(codebaseRoot, since);
  return stale ? sinceWarning({ base: stale.base, behindUpstream: stale.behindUpstream }, then) : undefined;
}

/**
 * The warning every tool that takes a `since` gives when it names a local branch behind its upstream (#2191, #2268): the range it
 * read, the range the upstream's merge base gives, and the `since` to pass to get that one. The range asked for is the one used:
 * the ref the agent named is its decision. `then` is what a tool adds about its own next call (codebase_extract: a new run).
 * One sentence in one place, so codebase_extract, codebase_verify and any tool that reads a base ref say the same thing.
 */
export function behindUpstreamWarning(b: BehindUpstream, changes: Pick<CodeChangesResult, "base">, then?: string): string {
  const reads = (n: number | null): string => (n === null ? "" : ` and reads ${n} file(s)`);
  return (
    `since: ${b.branch} is a local branch ${b.behind} commit(s) behind ${b.upstream}, so this range starts at ${changes.base.slice(0, 7)}${reads(b.files)}, earlier work included; ` +
    `from ${b.upstream} (merge base ${b.upstreamBase.slice(0, 7)}) it ${b.upstreamFiles === null ? "starts later" : `reads ${b.upstreamFiles}`}. If the work started from ${b.upstream}, call again with since: "${b.upstream}"` +
    (then ? ` (${then}).` : ".")
  );
}

/** The stale-base warning of a range, when its `since` is a local branch behind its upstream; undefined otherwise. */
export function sinceWarning(changes: Pick<CodeChangesResult, "base" | "behindUpstream">, then?: string): string | undefined {
  return changes.behindUpstream ? behindUpstreamWarning(changes.behindUpstream, changes, then) : undefined;
}

/** The files `git diff base HEAD` names that a range reads (`local`: inside the codebase root, outside DR's own folders), or null when git can't say. */
function filesBetween(codebaseRoot: string, base: string, local: (file: string) => string | null): number | null {
  const r = git(["diff", "--name-only", "-z", "-M", base, "HEAD"], codebaseRoot);
  return r.ok ? r.out.split("\0").filter((f) => f && local(f)).length : null;
}

/**
 * Whether `since` names a local branch that is behind its upstream (`<branch>@{upstream}`, else `origin/<branch>`), so the merge base it
 * gives reaches back past commits the upstream already has: a `main` not pulled in a while widens the range to earlier PRs, silently (#2191).
 * Undefined for anything else (a tag, a SHA, a remote ref, a branch level with or ahead of its upstream) and when git can't say.
 */
function behindItsUpstream(
  codebaseRoot: string,
  since: string,
  sinceCommit: string,
  base: string,
  local: (file: string) => string | null
): BehindUpstream | undefined {
  const isBranch = git(["rev-parse", "--verify", "--quiet", `refs/heads/${since}^{commit}`], codebaseRoot);
  if (!isBranch.ok || isBranch.out.trim() !== sinceCommit) return undefined;
  const tracked = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${since}@{upstream}`], codebaseRoot);
  const upstream = tracked.ok && tracked.out.trim() ? tracked.out.trim() : `origin/${since}`;
  const upstreamCommit = git(["rev-parse", "--verify", "--quiet", `refs/remotes/${upstream}^{commit}`], codebaseRoot);
  if (!upstreamCommit.ok || !upstreamCommit.out.trim() || upstreamCommit.out.trim() === sinceCommit) return undefined;
  // Only a branch the upstream has moved past: the local commit is an ancestor of the upstream's.
  if (!git(["merge-base", "--is-ancestor", sinceCommit, upstreamCommit.out.trim()], codebaseRoot).ok) return undefined;
  const upstreamBase = git(["merge-base", upstreamCommit.out.trim(), "HEAD"], codebaseRoot);
  if (!upstreamBase.ok || !upstreamBase.out.trim() || upstreamBase.out.trim() === base) return undefined;
  const behind = git(["rev-list", "--count", `${sinceCommit}..${upstreamCommit.out.trim()}`], codebaseRoot);
  const files = filesBetween(codebaseRoot, base, local);
  const upstreamFiles = filesBetween(codebaseRoot, upstreamBase.out.trim(), local);
  return {
    branch: since,
    upstream,
    upstreamBase: upstreamBase.out.trim(),
    behind: behind.ok ? Number(behind.out.trim()) || 0 : 0,
    files,
    upstreamFiles,
  };
}

/**
 * The part of a range that is code: changed and deleted files that `keep` accepts (a rename when
 * either path is kept). DR's own folders are left out already.
 */
export function scopeChanges(changes: CodeChangesResult, keep: (file: string) => boolean): CodeChangesResult {
  const changed = new Set([...changes.changed].filter(keep));
  const deleted = new Map([...changes.deleted].filter(([from, to]) => keep(from) || (to !== null && keep(to))));
  const hunks = changes.hunks ? new Map([...changes.hunks].filter(([f]) => changed.has(f))) : undefined;
  return { ...changes, changed, deleted, ...(hunks ? { hunks } : {}) };
}

/**
 * Source files with uncommitted changes (modified, added or untracked) written after `sinceMs`,
 * relative to the codebase root. An index counts as fresh while HEAD hasn't moved, so these are
 * edits the index may not have seen. Empty when git can't say.
 */
export async function sourceEditsSince(codebaseRoot: string, sinceMs: number, isSource: (file: string) => boolean): Promise<string[]> {
  const top = git(["rev-parse", "--show-toplevel"], codebaseRoot);
  if (!top.ok) return [];
  const status = git(["status", "--porcelain", "-z", "--untracked-files=all", "--", "."], codebaseRoot);
  if (!status.ok) return [];
  const prefix = toPosix(path.relative(top.out.trim(), codebaseRoot));
  const out: string[] = [];
  const parts = status.out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code[0] === "R" || code[0] === "C") i++; // the next field is the old path
    if (code.includes("D")) continue;
    const local = prefix ? (file.startsWith(prefix + "/") ? file.slice(prefix.length + 1) : null) : file;
    if (!local || !isSource(local)) continue;
    try {
      if (statSync(path.join(codebaseRoot, local)).mtimeMs > sinceMs) out.push(local);
    } catch {
      // gone since git listed it
    }
  }
  return out.sort();
}
