/**
 * What a `since` extraction did not read (#2199): the changed files the run left out, and why, so a
 * reviewer knows which diffs to read by hand. Evidence only: nothing here stages, hides or counts a
 * file as missing from the model.
 *
 * Two kinds: files that are not code (docs, lockfiles: no element names them), and code files the
 * code graph has no nodes in. The second kind is usually a `.cbmignore` line, and matters most when
 * model elements are sourced to the file.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** How many files each list names; the count is always the full one. */
const LIST_CAP = 40;

/** A changed code file the graph has no nodes in. */
export interface UnreadFile {
  file: string;
  /** A line of the codebase's `.cbmignore` matches it: the index leaves it out on purpose. */
  cbmignored?: true;
  /** Elements of the model sourced to it: its diff is the way to see whether they changed. */
  modelElements?: number;
}

export interface RangeCoverage {
  /** Changed code files the graph has no nodes in (no card can come from them). Elements-referenced first. */
  noGraphNodes?: { total: number; files: UnreadFile[]; note: string };
  /** Changed files that are not code (documents, lockfiles, assets): left out of the cards. */
  notCode?: { total: number; files: string[] };
}

/** Which of `files` the codebase's `.cbmignore` excludes, read with git's own ignore matching (read-only; empty without the file or git). */
export function cbmIgnored(codebaseRoot: string, files: readonly string[]): Set<string> {
  const ignoreFile = path.join(codebaseRoot, ".cbmignore");
  if (!files.length || !existsSync(ignoreFile)) return new Set();
  const out = new Set<string>();
  // -c: tracked files, -o: untracked ones; -i with --exclude-from lists the ones the patterns match.
  const r = spawnSync("git", ["-c", "core.quotepath=false", "ls-files", "-z", "-c", "-o", "-i", `--exclude-from=${ignoreFile}`, "--", ...files], {
    cwd: codebaseRoot,
    encoding: "utf-8",
    stdio: "pipe",
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!r.error && r.status === 0) for (const f of r.stdout.split("\0")) if (f) out.add(f);
  // ls-files lists only files that exist: a deleted or renamed-away path is matched by its name
  // (#2239). check-ignore reads the patterns as git's lowest-precedence excludes file; a match it
  // credits to a .gitignore or a negation is not counted.
  const gone = files.filter((file) => !out.has(file) && !existsSync(path.join(codebaseRoot, file)));
  if (gone.length === 0) return out;
  const c = spawnSync(
    "git",
    ["-c", "core.quotepath=false", "-c", `core.excludesFile=${ignoreFile}`, "check-ignore", "--no-index", "-v", "-z", "--stdin"],
    { cwd: codebaseRoot, encoding: "utf-8", stdio: "pipe", input: `${gone.join("\0")}\0`, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }
  );
  // Exit 1: nothing matched. Each match is four fields: source, line, pattern, path.
  if (c.error || (c.status !== 0 && c.status !== 1)) return out;
  const fields = c.stdout.split("\0");
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [source, , pattern, file] = fields.slice(i, i + 4);
    if (path.resolve(codebaseRoot, source) === path.resolve(ignoreFile) && !pattern.startsWith("!") && file) out.add(file);
  }
  return out;
}

export interface RangeCoverageInput {
  /** Every file the range changed, DR's own folders left out. */
  rangeChanged: ReadonlySet<string>;
  /** The files the run read (code in scope). */
  read: ReadonlySet<string>;
  /** Files the graph has nodes in: a card came from them, or the graph was asked about them and answered. */
  graphFiles: ReadonlySet<string>;
  /** The files the graph was asked about (a file nobody asked about is not reported: its nodes are unknown). */
  asked: ReadonlySet<string>;
  /** Whether a file is code or infrastructure in this run's scope: a code file a narrowed run left out is not "not code". */
  isCode: (file: string) => boolean;
  /** Elements sourced to each file. */
  modelElements: ReadonlyMap<string, number>;
  /** Files `.cbmignore` excludes. */
  cbmignored: ReadonlySet<string>;
  /** Range files an earlier run found no graph nodes in, which this run carried rather than read again (#2565). */
  carriedNoNodes?: ReadonlySet<string>;
}

/** The changed files this run read no cards from, or null when it read something from every one. */
export function rangeCoverage(input: RangeCoverageInput): RangeCoverage | null {
  const noNodes: UnreadFile[] = [];
  for (const file of input.read) {
    if (!input.asked.has(file) || input.graphFiles.has(file)) continue;
    const elements = input.modelElements.get(file) ?? 0;
    noNodes.push({ file, ...(input.cbmignored.has(file) ? { cbmignored: true as const } : {}), ...(elements ? { modelElements: elements } : {}) });
  }
  for (const file of input.carriedNoNodes ?? []) {
    if (input.read.has(file)) continue;
    const elements = input.modelElements.get(file) ?? 0;
    noNodes.push({ file, ...(input.cbmignored.has(file) ? { cbmignored: true as const } : {}), ...(elements ? { modelElements: elements } : {}) });
  }
  noNodes.sort((a, b) => (b.modelElements ?? 0) - (a.modelElements ?? 0) || a.file.localeCompare(b.file));
  const notCode = [...input.rangeChanged].filter((f) => !input.read.has(f) && !input.isCode(f)).sort();
  if (!noNodes.length && !notCode.length) return null;
  return {
    ...(noNodes.length
      ? {
          noGraphNodes: {
            total: noNodes.length,
            files: noNodes.slice(0, LIST_CAP),
            note:
              "The code graph has no nodes in these changed files, so no card came from them. A file marked cbmignored is left out of the index by the codebase's .cbmignore (re-indexing can't help); " +
              "a file with modelElements has elements sourced to it. Read their diffs yourself: nothing here says the model is wrong or complete for them.",
          },
        }
      : {}),
    ...(notCode.length ? { notCode: { total: notCode.length, files: notCode.slice(0, LIST_CAP) } } : {}),
  };
}
