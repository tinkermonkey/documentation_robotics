/**
 * Keeps a project's `.dr/` folder out of git.
 *
 * `.dr/` holds the installed spec reference, analyzer state (index jobs, extraction records, the
 * CBM index metadata) and, later, decision-model settings that can carry API keys. All of it is
 * per checkout and recreated by the CLI, so it is git-ignored; `documentation-robotics/` (the model
 * and its changesets) is what a project commits.
 *
 * `dr init`, `dr upgrade` and their MCP tools call {@link ensureDotDrIgnored}: it writes `/.dr/`
 * to the project's `.gitignore` when nothing ignores the folder yet, in place of any `.dr` rule or
 * comment the file already has, and leaves alone a `.gitignore` that negates it (`!/.dr/` is the
 * developer's choice). Where a `.gitignore` it writes would not hide an analyzer's `tier1.json`
 * that holds a key, the file ends with a line that names it.
 *
 * When git already tracks files under `.dr/`, an ignore rule alone leaves the repository in a half
 * state: the files stay tracked and modified, and `git add .dr` refuses them (#1185). So that case
 * is a decision for a person ({@link DotDrIgnoreResult.decision}), and nothing is written until the
 * caller passes their choice: untrack the files, keep them tracked (ignore the rest of `.dr/`), or
 * leave everything as it is.
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { GIT_READ_CONFIG } from "./git-read-config.js";

/** The line DR adds, anchored to the project root. */
export const DOT_DR_IGNORE_LINE = "/.dr/";

/** The comment DR writes above the line it adds. */
const HEADING = "# Documentation Robotics: per-checkout spec reference and analyzer state (recreated by the CLI)";

/** The comment above the lines that keep some of `.dr/` tracked. */
const KEEP_HEADING =
  "# Documentation Robotics: .dr/ is per-checkout state; only the paths re-included below stay tracked";

/** The pattern that ignores what is in `.dr/` without ignoring the folder, so paths in it can be re-included. */
const DOT_DR_CONTENTS_LINE = "/.dr/*";

/** What to do about the files git tracks under `.dr/`. */
export type DotDrTrackedChoice = "untrack" | "keep-tracked" | "skip";

export const DOT_DR_TRACKED_CHOICES: readonly DotDrTrackedChoice[] = ["untrack", "keep-tracked", "skip"];

/** How many tracked files the decision's lines name by default; the decision itself holds them all. */
export const DOT_DR_FILES_SHOWN = 10;

/** A choice the caller takes to the user: git tracks files under `.dr/`. */
export interface DotDrDecision {
  /** Files git tracks under `.dr/` that an ignore rule covers, or would. */
  wouldIgnoreTracked: number;
  /** All of them, by path. */
  files: string[];
  /** `.dr/` is already ignored: an earlier run added the rule and left the files tracked. */
  alreadyIgnored: boolean;
  /**
   * Each choice, what it means for the next commit, and exactly what it changes: the rule lines
   * it writes to `.gitignore` (`writes`), the lines about `.dr` already there that they replace
   * (`replaces`), and how many files it removes from git's index (`untracks`). `skip` has none.
   */
  options: Array<{
    choice: DotDrTrackedChoice;
    effect: string;
    writes?: string[];
    replaces?: string[];
    untracks?: number;
    /** Why a line naming a tier1.json is among `writes` */
    why?: string;
  }>;
}

export interface DotDrIgnoreResult {
  /** The project's `.gitignore`. */
  path: string;
  /** Whether this call wrote DR's lines to the file (creating it when needed). */
  added: boolean;
  /** With `dryRun`: the call would write DR's lines. */
  wouldAdd?: boolean;
  /** With `dryRun`: the rule lines it would write (`/.dr/`, or `/.dr/*` and the re-include lines). */
  wouldWrite?: string[];
  /**
   * The lines naming a `tier1.json` that holds a key, written last because nothing else written
   * would hide it (with `dryRun`: would be). {@link keyLinesReason} says why.
   */
  keyLines?: string[];
  /** With `dryRun` and `untrack`: how many files it would remove from git's index. */
  wouldUntrack?: number;
  /** With `dryRun`: the whole `.gitignore` as the call would leave it, when it would write it. */
  wouldBecome?: string;
  /**
   * With `keep-tracked`: the untracked files, already there, that a replaced rule hides and the
   * new lines no longer ignore (with `dryRun`: would not), so `git status` shows them.
   */
  unignored?: string[];
  /**
   * Whether `.dr/` is ignored after the call. From `git check-ignore` inside a git work tree
   * (which also sees parent `.gitignore` files, `info/exclude` and the global excludes file);
   * outside git, from the project's own `.gitignore`.
   */
  ignored: boolean;
  /** The project's `.gitignore` negates `.dr/`; left as the developer wrote it. */
  negated: boolean;
  /** Files under `.dr/` git tracks after the call. */
  trackedFiles: number;
  /** Whether git answered (the project is in a git work tree and git is installed). */
  gitChecked: boolean;
  /** git isn't installed though there is a `.git`: what it tracks under `.dr/` wasn't checked. */
  gitMissing?: boolean;
  /**
   * The lines about `.dr` are in a `.gitignore` that is a link, which git doesn't read, and
   * nothing git does read ignores what is in `.dr/`.
   */
  linkedRules?: boolean;
  /**
   * Set when git tracks files under `.dr/` and no choice was passed: nothing was changed. Put it
   * to the user and call again with their choice.
   */
  decision?: DotDrDecision;
  /** The choice this call applied. */
  applied?: DotDrTrackedChoice;
  /** With `untrack`: how many files were removed from the index (they stay on disk). */
  untracked?: number;
  /** With `keep-tracked`: the re-include lines written, one per tracked path directly under `.dr/`. */
  keptTracked?: string[];
  /** The `.dr` rules and comments already in the file that DR's lines replaced (with `dryRun`: would replace). */
  replaced?: string[];
}

export interface DotDrIgnoreOptions {
  /** The user's choice when git tracks files under `.dr/`. Without it that case changes nothing. */
  tracked?: DotDrTrackedChoice;
  /** Report what the call would do; write nothing. */
  dryRun?: boolean;
}

/** How many times a git call that failed to run is tried before the failure is reported */
const GIT_ATTEMPTS = 3;

/**
 * Run git in the project. Null means git is not installed, which callers read as "not a git
 * repository". Any other failure to run it (a timeout, a spawn error on a loaded machine) is
 * retried and then thrown: what git tracks under `.dr/` decides whether an ignore rule is safe to
 * write, so "git did not answer" must never be taken for "git tracks nothing".
 */
function git(
  projectRoot: string,
  args: string[],
  input?: string
): { status: number | null; stdout: string; stderr: string } | null {
  let failure: Error | undefined;
  for (let attempt = 0; attempt < GIT_ATTEMPTS; attempt++) {
    // LC_ALL=C: what git says on a failure is read (inGitWorkTree)
    const env = { ...process.env, LC_ALL: "C" };
    const result = spawnSync("git", [...GIT_READ_CONFIG, ...args], {
      cwd: projectRoot,
      stdio: "pipe",
      encoding: "utf-8",
      timeout: 10_000,
      input,
      env,
      // Lists of untracked files run past Node's 1 MiB
      maxBuffer: 1 << 28,
    });
    if (!result.error) return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    if ((result.error as NodeJS.ErrnoException).code === "ENOENT") return null;
    failure = result.error;
  }
  throw new Error(`git ${args[0]} did not run: ${failure?.message ?? "unknown error"}`);
}

/** Whether there is something at this path, whatever it is and whether or not it can be read. */
function somethingAt(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** False too where either can't be read: git stops there. */
function sameFilesystem(parent: string, folder: string): boolean {
  try {
    return statSync(parent).dev === statSync(folder).dev;
  } catch {
    return false;
  }
}

/**
 * The nearest `.git` at or above the folder, looking where git looks: not into a folder
 * GIT_CEILING_DIRECTORIES names, nor onto another filesystem.
 */
function nearestDotGit(projectRoot: string): string | null {
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES ?? "")
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry))
    .map(realPath);
  const acrossFilesystems = /^(1|true|yes|on)$/i.test(process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "");
  let folder = realPath(projectRoot);
  for (;;) {
    const dotGit = path.join(folder, ".git");
    if (somethingAt(dotGit)) return dotGit;
    const parent = path.dirname(folder);
    if (parent === folder || ceilings.includes(parent)) return null;
    if (!acrossFilesystems && !sameFilesystem(parent, folder)) return null;
    folder = parent;
  }
}

function unreadableRepository(where: string, detail: string): CLIError {
  const aside = /not a git repository/i.test(detail) ? " If it isn't a repository, move it aside." : "";
  // git's own text last and on its own line: it may end in a command to copy
  return new CLIError(
    `git could not read the repository at ${where}, so what it tracks there is unknown. Get git status working there ` +
      `(check that .git holds a HEAD, its permissions and owner and, in a worktree, where it points), then run this again.` +
      `${aside}\ngit said: ${detail}`,
    ErrorCategory.USER
  );
}

/**
 * True inside a git work tree with git installed; false where there is no repository. Throws where
 * a repository is there and git can't read it (no HEAD, another owner's, a broken worktree link):
 * that is not "git tracks nothing".
 */
function inGitWorkTree(projectRoot: string): boolean {
  const result = git(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!result) return false;
  const gitDir = process.env.GIT_DIR;
  const dotGit = gitDir ? null : nearestDotGit(projectRoot);
  const said = (stderr: string, status: number | null) => stderr.trim() || `exit ${status}`;
  if (result.status !== 0) {
    // What git says doesn't tell the two apart: "not a git repository" is also its answer to a
    // .git it can't use. With none to find, git failing hides nothing
    if (!gitDir && !dotGit) return false;
    throw unreadableRepository(dotGit ?? `GIT_DIR (${gitDir})`, said(result.stderr, result.status));
  }
  // git passes over a .git it can't use and answers for a repository further up
  if (dotGit) {
    const own = git(projectRoot, ["rev-parse", "--resolve-git-dir", dotGit]);
    if (own && own.status !== 0) throw unreadableRepository(dotGit, said(own.stderr, own.status));
  }
  return result.stdout.trim() === "true";
}

/** Fails where a repository is there and git can't read it: an upgrade stops before it writes. */
export function assertRepositoryReadable(projectRoot: string): void {
  inGitWorkTree(projectRoot);
}

/** Whether git ignores this path. False too where git couldn't say. */
export function gitIgnores(projectRoot: string, file: string): boolean {
  return git(projectRoot, ["check-ignore", "-q", "--no-index", "--", file])?.status === 0;
}

/** git isn't installed though there is a `.git`: what git would do here can't be asked. */
function gitUnavailable(projectRoot: string): boolean {
  return git(projectRoot, ["--version"]) === null && nearestDotGit(projectRoot) !== null;
}

/**
 * The `!` line that re-includes the file or a folder it is in, as `source:line:pattern`, or null.
 * git names no rule for a file when the line is about one of its folders, so each is asked.
 */
function reincludingRule(projectRoot: string, file: string): string | null {
  for (let at = file; at !== "."; at = path.posix.dirname(at)) {
    const said = git(projectRoot, ["check-ignore", "-v", "--no-index", "--", at]);
    const rule = said?.stdout.split("\n")[0].split("\t")[0] ?? "";
    // The pattern follows the source and line number; a source path may hold a colon of its own
    if (/:\d+:!/.test(rule)) return rule;
  }
  return null;
}

/** Why a file git should never commit would reach a commit, or might. */
export type GitAddRisk =
  | { answer: "tracked" }
  /** `rule` is the `.gitignore` line that re-includes the file, as `source:line:pattern` */
  | { answer: "would-add"; rule: string | null }
  /** `detail` is git's own words; there are none where git isn't installed */
  | { answer: "unknown"; gitMissing: true }
  | { answer: "unknown"; gitMissing: false; detail: string };

/**
 * Whether git would add this file (relative to the project root; it need not exist): null where it
 * won't, because git ignores it or there is no repository. git is asked about the file itself,
 * which a rule can re-include though `.dr/` is ignored. "unknown" where there is a `.git` and git
 * couldn't answer, which is never to be read as ignored.
 */
export function gitAddRisk(projectRoot: string, file: string): GitAddRisk | null {
  try {
    if (!inGitWorkTree(projectRoot)) {
      return gitUnavailable(projectRoot) ? { answer: "unknown", gitMissing: true } : null;
    }
    // An ignore rule doesn't untrack a file: check-ignore would call a tracked one ignored all the same
    const tracked = git(projectRoot, ["ls-files", "--", file]);
    if (tracked?.status !== 0) return { answer: "unknown", gitMissing: false, detail: tracked?.stderr.trim() || "git ls-files failed" };
    if (tracked.stdout.trim()) return { answer: "tracked" };
    // Exit 0: ignored; 1: not ignored; anything else: an error.
    const ignored = git(projectRoot, ["check-ignore", "-q", "--no-index", "--", file]);
    if (ignored?.status === 0) return null;
    if (ignored?.status !== 1) return { answer: "unknown", gitMissing: false, detail: ignored?.stderr.trim() || "git check-ignore failed" };
    return { answer: "would-add", rule: reincludingRule(projectRoot, file) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // inGitWorkTree's error says what to do before quoting git: the caller says that its own way
    return { answer: "unknown", gitMissing: false, detail: message.split("git said: ").pop()! };
  }
}

/** git's verdict on `.dr/`: true ignored, false not ignored, null when git couldn't say. */
function gitSaysIgnored(projectRoot: string): boolean | null {
  // Exit 0: ignored; 1: not ignored; anything else: an error.
  const result = git(projectRoot, ["check-ignore", "-q", "--no-index", ".dr/"]);
  if (result?.status === 0) return true;
  if (result?.status === 1) return false;
  return null;
}

/** The files git tracks under `.dr/`, relative to the project root. */
function trackedUnderDotDr(projectRoot: string): string[] {
  // -z: without it git quotes a name holding a quote or a non-ASCII character
  const result = git(projectRoot, ["ls-files", "-z", "--", ".dr"]);
  if (!result) return [];
  // Inside a work tree this always succeeds: a failure is not "nothing is tracked"
  if (result.status !== 0) {
    throw new Error(`git ls-files could not list what is tracked under .dr/: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

/** The files git tracks under `.dr/`; none outside a git work tree (or with no git installed). */
export function gitTrackedDotDrFiles(projectRoot: string): string[] {
  return inGitWorkTree(projectRoot) ? trackedUnderDotDr(projectRoot) : [];
}

export function isSymbolicLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The untracked files under these paths: the ones `git status` shows, or the ones a rule hides. */
function untracked(projectRoot: string, which: "shown" | "hidden", paths: string[]): string[] {
  const result = git(projectRoot, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    ...(which === "hidden" ? ["--ignored"] : []),
    "--",
    ...paths,
  ]);
  if (!result) return [];
  if (result.status !== 0) {
    throw new Error(`git ls-files could not list the untracked files under .dr/: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

/** The ignore rules as a run leaves them */
interface IgnoreRulesAfter {
  /** What the project's `.gitignore` becomes; as it is when the run leaves it */
  gitignore?: string;
  /** The run installs the spec reference, which puts a new folder where .dr/spec is */
  replacesSpec?: boolean;
}

/** A `.gitignore` git reads in a work tree: a regular file (git doesn't follow a link to one). */
async function ignoreFileText(file: string): Promise<string | undefined> {
  try {
    return lstatSync(file).isFile() ? await readFile(file, "utf-8") : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * The ones of these paths git will ignore under the rules as the run leaves them. git answers, in a
 * scratch work tree holding the ignore files alone, against the repository's own
 * info/exclude and excludes file: the rules can't be read from the current work tree, which has
 * the lines the run replaces and may have a link where the install puts a folder.
 */
async function ignoredAfter(projectRoot: string, files: string[], after: IgnoreRulesAfter): Promise<Set<string>> {
  const where = git(projectRoot, ["rev-parse", "--show-toplevel", "--show-prefix", "--absolute-git-dir"]);
  if (!where || where.status !== 0) {
    throw new Error(`git rev-parse could not locate the repository: ${where?.stderr.trim() || "git did not run"}`);
  }
  const [top, prefix, gitDir] = where.stdout.split("\n");
  const configured = git(projectRoot, ["config", "--path", "--get", "core.excludesFile"]);
  const excludes = configured?.status === 0 ? configured.stdout.replace(/\n$/, "") : "";
  const scratch = realPath(await mkdtemp(path.join(tmpdir(), "dr-ignore-")));
  try {
    const own = `${prefix}.gitignore`;
    const ignoreFiles = new Set([own]);
    for (const file of files) {
      // A nested repository is listed as `folder/`
      const parts = `${prefix}${file}`.replace(/\/$/, "").split("/");
      for (let depth = 0; depth < parts.length; depth++) ignoreFiles.add([...parts.slice(0, depth), ".gitignore"].join("/"));
    }
    // git runs from here; the paths asked about need not exist, except a nested repository's
    // folder (listed as `folder/`): with none there git matches its rules on an empty last name
    await mkdir(path.join(scratch, prefix), { recursive: true });
    for (const file of files.filter((file) => file.endsWith("/"))) {
      await mkdir(path.join(scratch, prefix, file), { recursive: true });
    }
    const asName = (file: string) => file.replace(/\/$/, "");
    for (const file of ignoreFiles) {
      if (after.replacesSpec && file.startsWith(`${prefix}.dr/spec/`)) continue;
      // git doesn't read a linked .gitignore, so what the run writes through one has no effect
      const rewritten = file === own && !isSymbolicLink(path.join(top, file)) ? after.gitignore : undefined;
      const text = rewritten ?? (await ignoreFileText(path.join(top, file)));
      if (text === undefined) continue;
      await mkdir(path.dirname(path.join(scratch, file)), { recursive: true });
      await writeFile(path.join(scratch, file), text, "utf-8");
    }
    const asked = git(
      path.join(scratch, prefix),
      [
        // A relative excludes file is relative to the work tree, which here is the scratch one
        ...(excludes && !path.isAbsolute(excludes) ? ["-c", `core.excludesFile=${path.join(top, excludes)}`] : []),
        `--git-dir=${gitDir}`,
        `--work-tree=${scratch}`,
        "check-ignore",
        "--no-index",
        "-z",
        "--stdin",
      ],
      files.map(asName).join("\0") + "\0"
    );
    // Exit 0: some are ignored; 1: none; anything else: an error.
    if (!asked || (asked.status !== 0 && asked.status !== 1)) {
      throw new Error(`git check-ignore failed: ${asked?.stderr.trim() || "git did not run"}`);
    }
    const ignored = new Set(asked.stdout.split("\0"));
    return new Set(files.filter((file) => ignored.has(asName(file))));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Of these untracked paths, the ones `git status` doesn't show now and will under the new rules. */
async function newlyShown(projectRoot: string, files: string[], after: IgnoreRulesAfter): Promise<string[]> {
  // git tracks nothing through a linked .dr/
  if (files.length === 0 || isSymbolicLink(path.join(projectRoot, ".dr"))) return [];
  const now = new Set(untracked(projectRoot, "shown", [".dr"]));
  const hidden = files.filter((file) => !now.has(file));
  if (hidden.length === 0) return [];
  const still = await ignoredAfter(projectRoot, hidden, after);
  return hidden.filter((file) => !still.has(file));
}

/**
 * Of these paths under .dr/ that git doesn't track, the ones `git status` newly shows after a run
 * that installs the spec reference and applies `choice`: files the install adds, and ones already
 * there that a rule the choice replaces hid.
 */
export async function gitNewlyShows(
  projectRoot: string,
  files: string[],
  choice?: DotDrTrackedChoice
): Promise<string[]> {
  const rule = choice ? await ensureDotDrIgnored(projectRoot, { tracked: choice, dryRun: true }) : undefined;
  return newlyShown(projectRoot, files, { gitignore: rule?.wouldBecome, replacesSpec: true });
}

/** The path a `.gitignore` pattern names, without its negation, anchors or a trailing slash. */
function patternPath(line: string): string {
  return line.replace(/^!/, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

/** Whether a `.gitignore` line (not a comment) is a rule about `.dr` or something in it. */
function isDotDrRule(line: string): boolean {
  const pattern = patternPath(line.trim());
  return pattern === ".dr" || pattern.startsWith(".dr/");
}

/**
 * Whether a comment line names the `.dr` folder or a path in it: a word that is `.dr`, `.dr/`,
 * `/.dr/` or `.dr/spec` once the punctuation around it is set aside. `.dr-version`, `.drawio` and
 * `*.dr` (a file extension) are other things, and a comment about them is left alone.
 */
function commentNamesDotDr(line: string): boolean {
  return line
    .replace(/^#+/, "")
    .split(/\s+/)
    .map((word) => word.replace(/^[`'"(\[{<]+/, "").replace(/[`'")\]}>,.;:!?]+$/, ""))
    .some((word) => /^!?\/?\.dr(\/\S*)?$/.test(word));
}

/** A rule that ignores a `tier1.json`, which may hold keys: DR's block never takes its place (#2766). */
function ignoresKeyFile(line: string): boolean {
  return !line.startsWith("!") && /(^|\/)tier1\.json\*?$/.test(patternPath(line));
}

/**
 * The lines of a `.gitignore` that are about `.dr`: its rules, DR's own headings, and comments
 * naming the folder. A rule that keeps a `tier1.json` out of git stays the developer's.
 */
function dotDrLineIndexes(lines: string[]): number[] {
  const indexes: number[] = [];
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    if (line.startsWith("#") ? line === HEADING || line === KEEP_HEADING || commentNamesDotDr(line) : isDotDrRule(line) && !ignoresKeyFile(line)) {
      indexes.push(index);
    }
  });
  return indexes;
}

/** The re-include lines that keep the tracked files tracked: one per path directly under `.dr/`. */
function keepLines(tracked: string[]): string[] {
  const kept = new Set<string>();
  for (const file of tracked) {
    const [, first, ...rest] = file.split("/");
    if (first) kept.add(rest.length > 0 ? `!/.dr/${first}/` : `!/.dr/${first}`);
  }
  return [...kept].sort();
}

/** What a choice would change, as a decision's option carries it */
type ChoiceChanges = { writes?: string[]; replaces?: string[]; untracks?: number; why?: string };

function decisionFor(
  tracked: string[],
  alreadyIgnored: boolean,
  changes: Record<"untrack" | "keep-tracked", ChoiceChanges>
): DotDrDecision {
  const n = tracked.length;
  return {
    wouldIgnoreTracked: n,
    files: tracked,
    alreadyIgnored,
    options: [
      {
        choice: "untrack",
        ...changes.untrack,
        effect: `Ignore .dr/ and remove its ${n} file(s) from git's index (git rm -r --cached .dr; they stay on disk). The removals are staged, so the next commit drops them from the repository, and each checkout recreates .dr/ with dr. Stage the rest of the upgrade with git add -A: git refuses git add .dr once the folder is ignored.`,
      },
      {
        choice: "keep-tracked",
        ...changes["keep-tracked"],
        effect: changes["keep-tracked"].writes?.includes(DOT_DR_IGNORE_LINE)
          ? `Keep the ${n} file(s) tracked, with .dr/ ignored as a whole: no narrower line hides a tier1.json that may hold a key. Every dr upgrade then shows up as a change to them.`
          : `Keep the ${n} file(s) tracked: .gitignore ignores the rest of .dr/ (${DOT_DR_CONTENTS_LINE}) and re-includes the tracked paths, so git add .dr stages them and nothing else. Every dr upgrade then shows up as a change to them.`,
      },
      {
        choice: "skip",
        effect: alreadyIgnored
          ? `Leave .gitignore and the index as they are: the ${n} file(s) stay tracked under a rule that ignores them, so git add .dr refuses them (git add -u .dr still stages their changes).`
          : `Leave .gitignore and the index as they are: .dr/ stays unignored, and anything dr writes there shows up as untracked.`,
      },
    ],
  };
}

/** Whether tier1.json's content holds a key: anything under `credentials` but empty strings. */
export function holdsKey(content: unknown): boolean {
  const credentials = (content as { credentials?: unknown } | null)?.credentials;
  if (credentials === undefined || credentials === null) return false;
  if (typeof credentials !== "object") return credentials !== "";
  return Object.values(credentials).some((v) => v !== "" && v !== null);
}

/** The analyzers' `tier1.json` files that hold a key, or can't be read to tell. Nothing of one is kept. */
function keyedTier1Files(projectRoot: string): string[] {
  let analyzers: string[];
  try {
    analyzers = readdirSync(path.join(projectRoot, ".dr", "analyzers"));
  } catch {
    return [];
  }
  return analyzers
    .map((name) => `.dr/analyzers/${name}/tier1.json`)
    .filter((file) => {
      try {
        return holdsKey(JSON.parse(readFileSync(path.join(projectRoot, file), "utf-8")));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code !== "ENOENT" && code !== "ENOTDIR";
      }
    });
}

/**
 * The lines a write of `.gitignore` ends with so that no tier1.json holding a key is left where git
 * would add it: a line DR's block replaces may have been all that hid one (#2782). Each names the
 * file, or, where a `.gitignore` under `.dr/` outranks that, the nearest folder that hides it (git
 * reads none inside a folder it ignores). git is asked about the text as it will be, so a line that
 * would hide nothing is not written. Outside a repository only a `!` line can undo DR's rule: with
 * one it can't be told, and the file is named unless a line after the last `!` already does.
 */
async function keyFileLines(projectRoot: string, gitignore: string, gitChecked: boolean): Promise<string[]> {
  const keyed = keyedTier1Files(projectRoot);
  if (keyed.length === 0) return [];
  // A folder's name is a name, not a pattern
  const literal = (file: string) => file.replace(/[\\*?[]/g, "\\$&");
  // The `*` covers the temporary file too
  const fileLine = (file: string) => `/${literal(file)}*`;
  const folderLine = (file: string, up: number) => `/${literal(file.split("/").slice(0, -up).join("/"))}/`;
  if (!gitChecked) {
    const rules = gitignore.split(/\r?\n/);
    const reinclude = rules.reduce((last, line, index) => (line.startsWith("!") ? index : last), -1);
    if (reinclude < 0) return [];
    // A .gitignore under .dr/ could un-ignore a file a line names: name the folder of the outermost one
    const line = (file: string) => {
      const up = [3, 2, 1].find((up) => existsSync(path.join(projectRoot, ...file.split("/").slice(0, -up), ".gitignore")));
      return up ? folderLine(file, up) : fileLine(file);
    };
    return [...new Set(keyed.map(line))].filter((line) => !rules.slice(reinclude + 1).includes(line));
  }
  const shown = async (files: string[], lines: string[]): Promise<string[]> => {
    const hidden = await ignoredAfter(projectRoot, files, { gitignore: [gitignore, ...lines, ""].join("\n") });
    return files.filter((file) => !hidden.has(file));
  };
  let exposed = await shown(keyed, []);
  const lines = new Set<string>();
  // The file, its analyzer's folder, analyzers/, .dr/: the narrowest of these that hides it
  for (const up of [0, 1, 2, 3]) {
    if (exposed.length === 0) break;
    const line = (file: string) => (up === 0 ? fileLine(file) : folderLine(file, up));
    const still = await shown(exposed, [...lines, ...exposed.map(line)]);
    for (const file of exposed) if (!still.includes(file)) lines.add(line(file));
    exposed = still;
  }
  return [...lines];
}

/** Said where keeping some of `.dr/` tracked had to give way to hiding a key. */
const KEPT_UNDONE = `${DOT_DR_IGNORE_LINE} had to go last to keep a tier1.json that may hold a key hidden, because a .gitignore under .dr/ un-ignores it: git add .dr reports the folder as ignored and new files under it don't show (git add -u .dr stages changes to the tracked ones). To keep them as asked, remove that rule, then the last ${DOT_DR_IGNORE_LINE} line of .gitignore.`;

/** Why a write ends with these lines. `keeps`: the write also keeps files under `.dr/` tracked. */
export const keyLinesReason = (lines: string[], keeps = false): string =>
  `${lines.join(" and ")} ${lines.length === 1 ? "goes" : "go"} last in .gitignore: without ${lines.length === 1 ? "it" : "them"} git could add a tier1.json that may hold a key.${keeps && lines.includes(DOT_DR_IGNORE_LINE) ? ` ${KEPT_UNDONE}` : ""}`;

/**
 * Make sure the project's `.dr/` is git-ignored. Writes `/.dr/` to `<projectRoot>/.gitignore`
 * (creating it) unless git (or, outside git, that file) already ignores the folder, or the file
 * negates it. Any `.dr` rule or comment already in the file is replaced, not added to
 * (`replaced` lists them); no other line is touched. A file it writes ends with a line naming each
 * tier1.json that holds a key and would otherwise not be hidden (`keyLines`).
 *
 * When git tracks files under `.dr/`, nothing is written without `options.tracked`: the result
 * carries the `decision` to put to the user. With it, `untrack` writes the rule and removes the
 * files from the index, `keep-tracked` ignores the rest of `.dr/` and re-includes the tracked
 * paths, and `skip` changes nothing.
 */
export async function ensureDotDrIgnored(
  projectRoot: string,
  options: DotDrIgnoreOptions = {}
): Promise<DotDrIgnoreResult> {
  const file = path.join(projectRoot, ".gitignore");
  let text = "";
  try {
    text = await readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = text.split(/\r?\n/);
  const rules = rawLines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const negated = rules.some((line) => line.startsWith("!") && patternPath(line) === ".dr");
  const listed = rules.some((line) => !line.startsWith("!") && patternPath(line) === ".dr");
  // `/.dr/*` with re-included paths: the tracked files were kept on purpose (keep-tracked, or by hand)
  const keepsSome =
    rules.some((line) => !line.startsWith("!") && /^\.dr\/\*\*?$/.test(patternPath(line))) &&
    rules.some((line) => line.startsWith("!") && patternPath(line).startsWith(".dr/"));

  const gitChecked = inGitWorkTree(projectRoot);
  const gitMissing = !gitChecked && gitUnavailable(projectRoot);
  const before = gitChecked ? gitSaysIgnored(projectRoot) : null;
  const alreadyIgnored = before ?? (listed && !negated);
  const tracked = gitChecked ? trackedUnderDotDr(projectRoot) : [];

  const result: DotDrIgnoreResult = {
    path: file,
    added: false,
    ignored: alreadyIgnored,
    negated,
    trackedFiles: tracked.length,
    gitChecked,
    ...(gitMissing ? { gitMissing } : {}),
  };
  // git doesn't read a .gitignore that is a link, so DR's lines in one have no effect; an
  // exclude file of git's own may still ignore what is in .dr/
  const linked = gitChecked && isSymbolicLink(file);
  // A file directly under .dr/: `/.dr/*` doesn't match the folder itself
  const unreadLines = linked && !gitIgnores(projectRoot, ".dr/dr-probe");
  const unread = unreadLines ? { linkedRules: true } : {};

  // The developer's own arrangement: `!/.dr/`, or `/.dr/*` with paths re-included
  if (negated || keepsSome) {
    const ignored = linked ? !unreadLines : keepsSome || result.ignored;
    return { ...result, ignored, ...(keepsSome && !negated ? unread : {}) };
  }

  // The file's own lines about .dr, which DR's block takes the place of
  const indexes = dotDrLineIndexes(rawLines);
  const existing = indexes.map((index) => rawLines[index].trim());

  /** The existing lines a block takes the place of: the ones that are not themselves in the block */
  const replacedBy = (block: string[]): string[] => existing.filter((line) => !block.includes(line));

  /** The file with DR's block where its `.dr` lines were (or at its end). */
  const textWith = (block: string[]): string => {
    if (indexes.length === 0) {
      const separator = text === "" || text.endsWith(`${eol}${eol}`) ? "" : text.endsWith(eol) ? eol : `${eol}${eol}`;
      return `${text}${separator}${block.join(eol)}${eol}`;
    }
    const drop = new Set(indexes);
    const lines = rawLines.flatMap((line, index) => (index === indexes[0] ? block : drop.has(index) ? [] : [line]));
    return lines.join(eol) + (text.endsWith(eol) || lines[lines.length - 1] === "" ? "" : eol);
  };
  /** The file as a write of the block leaves it, with the lines it needs for keyed tier1.json files */
  const planned = async (block: string[]): Promise<{ text: string; keyLines: string[] }> => {
    const written = textWith(block);
    // git doesn't read through a link, so a line written there would hide nothing
    const keyLines = linked ? [] : await keyFileLines(projectRoot, written, gitChecked);
    if (keyLines.length === 0) return { text: written, keyLines };
    return { text: `${written}${written.endsWith(eol) ? "" : eol}${keyLines.join(eol)}${eol}`, keyLines };
  };
  const writeBlock = async (block: string[]): Promise<{ keyLines?: string[] }> => {
    const { text: after, keyLines } = await planned(block);
    await writeFile(file, after, "utf-8");
    return withKeyLines(keyLines);
  };
  const withKeyLines = (keyLines: string[]) => (keyLines.length > 0 ? { keyLines } : {});
  const withReplaced = (replaced: string[]) => (replaced.length > 0 ? { replaced } : {});
  /** What a dry run says a block would do: the rule lines written, and the lines they replace */
  const wouldWrite = async (block: string[]) => {
    const { text: after, keyLines } = await planned(block);
    return {
      wouldAdd: true,
      wouldWrite: [...block.filter((line) => !line.startsWith("#")), ...keyLines],
      wouldBecome: after,
      ...withKeyLines(keyLines),
      ...unread,
      ...withReplaced(replacedBy([...block, ...keyLines])),
    };
  };

  const ignoreBlock = [HEADING, DOT_DR_IGNORE_LINE];
  // Lines here that say something else about .dr than "ignore the folder": a comment that is not
  // DR's heading (a note that the spec pin stays tracked, say), or a rule for a path inside it.
  // With them the file contradicts an untrack even when git already ignores the folder (#1185).
  const saysOtherwise = existing.some((line) =>
    line.startsWith("#") ? line !== HEADING : patternPath(line) !== ".dr"
  );

  if (tracked.length > 0) {
    const choice = options.tracked;
    if (!choice) {
      const changesOf = async (block: string[] | null, untracks?: number): Promise<ChoiceChanges> => {
        const keyLines = block ? (await planned(block)).keyLines : [];
        return {
          ...(block ? { writes: [...block.filter((line) => !line.startsWith("#")), ...keyLines] } : {}),
          ...(block && replacedBy([...block, ...keyLines]).length > 0 ? { replaces: replacedBy([...block, ...keyLines]) } : {}),
          ...(untracks ? { untracks } : {}),
          ...(keyLines.length > 0 ? { why: keyLinesReason(keyLines, block?.[0] === KEEP_HEADING) } : {}),
        };
      };
      return {
        ...result,
        ...unread,
        decision: decisionFor(tracked, alreadyIgnored, {
          untrack: await changesOf(!alreadyIgnored || saysOtherwise ? ignoreBlock : null, tracked.length),
          "keep-tracked": await changesOf([KEEP_HEADING, DOT_DR_CONTENTS_LINE, ...keepLines(tracked)]),
        }),
      };
    }
    if (choice === "skip") {
      return { ...result, applied: choice };
    }
    if (choice === "keep-tracked") {
      const keptTracked = keepLines(tracked);
      const block = [KEEP_HEADING, DOT_DR_CONTENTS_LINE, ...keptTracked];
      // Asked before the write: what a rule hides under .dr/ now and will not then
      const unignored = await newlyShown(projectRoot, untracked(projectRoot, "hidden", [".dr"]), {
        gitignore: (await planned(block)).text,
      });
      const showing = unignored.length > 0 ? { unignored } : {};
      // Its re-include lines do nothing through a link, whatever else ignores .dr/
      const unreadBlock = linked ? { linkedRules: true } : {};
      if (options.dryRun) return { ...result, applied: choice, keptTracked, ...showing, ...(await wouldWrite(block)), ...unreadBlock };
      const named = await writeBlock(block);
      const replaced = replacedBy([...block, ...(named.keyLines ?? [])]);
      return {
        ...result,
        ...named,
        added: true,
        ignored: !unreadLines,
        applied: choice,
        keptTracked,
        ...unreadBlock,
        ...showing,
        ...withReplaced(replaced),
      };
    }
    // untrack. The rule is written when nothing ignores the folder yet, and also when the file's
    // own lines say otherwise, so it does not go on contradicting what was just done.
    const writes = !alreadyIgnored || saysOtherwise;
    if (options.dryRun) {
      return { ...result, applied: choice, wouldUntrack: tracked.length, ...(writes ? await wouldWrite(ignoreBlock) : {}) };
    }
    // The rule first, so a failure to untrack leaves the half state the user already had
    const named = writes ? await writeBlock(ignoreBlock) : {};
    const replaced = writes ? replacedBy([...ignoreBlock, ...(named.keyLines ?? [])]) : [];
    const removed = git(projectRoot, ["rm", "-r", "--cached", "--quiet", "--", ".dr"]);
    if (!removed || removed.status !== 0) {
      throw new Error(
        `could not untrack the files under .dr/ (git rm -r --cached .dr): ${removed?.stderr.trim() || "git did not run"}`
      );
    }
    return {
      ...result,
      ...named,
      added: writes,
      ...(writes ? unread : {}),
      ignored: gitSaysIgnored(projectRoot) ?? true,
      trackedFiles: trackedUnderDotDr(projectRoot).length,
      applied: choice,
      untracked: tracked.length,
      ...withReplaced(replaced),
    };
  }

  if (alreadyIgnored) return result;
  if (options.dryRun) return { ...result, ...(await wouldWrite(ignoreBlock)) };

  const named = await writeBlock(ignoreBlock);
  const replaced = replacedBy([...ignoreBlock, ...(named.keyLines ?? [])]);
  const after = gitChecked ? gitSaysIgnored(projectRoot) : null;
  return { ...result, ...named, added: true, ignored: after ?? true, ...unread, ...withReplaced(replaced) };
}

/**
 * The decision as lines for a person: the count, the files and each choice with its effect. The
 * first {@link DOT_DR_FILES_SHOWN} files are named, with how many more there are and how to list
 * them, unless `full` asks for all.
 */
export function dotDrDecisionLines(decision: DotDrDecision, options: { full?: boolean } = {}): string[] {
  const shown = options.full ? decision.files : decision.files.slice(0, DOT_DR_FILES_SHOWN);
  const more = decision.files.length - shown.length;
  return [
    decision.alreadyIgnored
      ? `git tracks ${decision.wouldIgnoreTracked} file(s) under .dr/, which .gitignore already ignores: they stay tracked and modified, and git add .dr refuses them.`
      : `git tracks ${decision.wouldIgnoreTracked} file(s) under .dr/, which is per-checkout state dr recreates. An ignore rule alone would not untrack them, so .gitignore was left alone.`,
    `  ${shown.join(", ")}${more > 0 ? `, and ${more} more of ${decision.files.length} (git ls-files .dr lists them all)` : ""}`,
    ...decision.options.flatMap((option) => [
      `  ${option.choice}: ${option.effect}`,
      ...(option.writes ? [`      writes to .gitignore: ${option.writes.join("  ")}`] : []),
      ...(option.why ? [`      ${option.why}`] : []),
      ...(option.replaces ? [`      removes from .gitignore: ${option.replaces.join(" | ")}`] : []),
      ...(option.untracks ? [`      removes from git's index: ${option.untracks} file(s) under .dr/`] : []),
    ]),
  ];
}

/** What the call did to `.gitignore` and the index, one line per thing (empty when it changed nothing). */
export function dotDrIgnoreNotes(result: DotDrIgnoreResult): string[] {
  const notes: string[] = [];
  const file = path.basename(result.path);
  if (result.linkedRules && result.added) {
    notes.push(`Wrote DR's lines about .dr/ through the link at ${file} (commit the change to the file it points at)`);
  } else if (result.applied === "keep-tracked" && result.added) {
    notes.push(
      result.keyLines?.includes(DOT_DR_IGNORE_LINE)
        ? `${file} now ignores .dr/ (commit the .gitignore change); the file(s) git tracks there stay tracked`
        : `${file} now ignores .dr/ except ${result.keptTracked?.map((line) => line.slice(1)).join(", ")} (commit the .gitignore change)`
    );
  } else if (result.added) {
    notes.push(
      result.ignored && result.replaced?.length && !result.keyLines && result.applied === "untrack"
        ? `${file} now says only ${DOT_DR_IGNORE_LINE} about .dr/ (commit the .gitignore change)`
        : `Added ${DOT_DR_IGNORE_LINE} to ${file} (DR's per-checkout state; commit the .gitignore change)`
    );
  }
  if (result.added && result.keyLines) notes.push(keyLinesReason(result.keyLines));
  if (result.untracked) {
    notes.push(
      `Removed ${result.untracked} file(s) under .dr/ from git's index (they stay on disk); the removals are staged for the next commit`
    );
  }
  if (result.unignored?.length) {
    const named = result.unignored.slice(0, DOT_DR_FILES_SHOWN).join(", ");
    const more = result.unignored.length - DOT_DR_FILES_SHOWN;
    notes.push(
      `git status now shows ${result.unignored.length} untracked file(s) under .dr/ that a replaced line hid: ${named}` +
        (more > 0 ? `, and ${more} more (git status --untracked-files=all .dr lists them all)` : "")
    );
  }
  if (result.replaced?.length) {
    notes.push(`Removed ${result.replaced.length} line(s) about .dr that ${file} already had: ${result.replaced.join(" | ")}`);
  }
  if (result.applied === "skip") {
    notes.push(`Left ${file} and the ${result.trackedFiles} file(s) git tracks under .dr/ as they are`);
  }
  return notes;
}

export const linkedRulesWarning = (file: string) =>
  `${file} is a link, which git doesn't read as a .gitignore, so lines about .dr/ in it have no effect: ` +
  "make it a regular file (or, where git tracks nothing under .dr/, add /.dr/ to .git/info/exclude).";

export const GIT_MISSING =
  "git isn't installed, so whether it tracks files under .dr/ wasn't checked: run git ls-files .dr before committing.";

/**
 * Notes for the user about a problem the call could not settle, one per problem (empty when
 * `.dr/` is ignored and nothing under it is tracked against the developer's wishes). A pending
 * {@link DotDrIgnoreResult.decision} is not a warning: callers put it to the user.
 */
export function dotDrIgnoreWarnings(result: DotDrIgnoreResult): string[] {
  const warnings: string[] = [];
  if (result.negated) {
    warnings.push(
      `${result.path} un-ignores .dr/ (a "!" line), so DR left it alone. .dr/ holds per-checkout state and should not be committed.`
    );
  } else if (!result.ignored && result.added && !result.linkedRules) {
    warnings.push(
      `.dr/ is still not git-ignored after adding ${DOT_DR_IGNORE_LINE} to ${result.path}: another ignore rule un-ignores it.`
    );
  }
  if (result.applied === "keep-tracked" && result.keyLines?.includes(DOT_DR_IGNORE_LINE)) warnings.push(KEPT_UNDONE);
  if (result.linkedRules) {
    warnings.push(linkedRulesWarning(result.path));
  }
  if (result.gitMissing) {
    warnings.push(GIT_MISSING);
  }
  return warnings;
}
