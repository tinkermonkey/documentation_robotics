/**
 * The one account of a `since` extraction's range (#2199, #2632): every file the range changed or
 * deleted, once, with whether the run read it and, when it did not, why. A reviewer knows from it
 * which diffs to read by hand, and the run's message claims nothing about a file it did not read.
 * Evidence only: nothing here stages, hides or counts a file as missing from the model.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { GIT_READ_CONFIG } from "../core/git-read-config.js";

/** How many files each list of an answer names; the count is always the full one, and `list: "rangeFiles"` has them all. */
const LIST_CAP = 40;

/**
 * What became of a file of the range:
 * - `carded`: at least one card of it is open, for the agent to decide.
 * - `read`: its symbols were read and none is an open card (modelled, decided, untouched by the range, or in layers not asked for).
 * - `noCardKinds`: the graph has nodes in it, none of a kind a card is made from (the tasks of an Ansible playbook).
 * - `staleIndex`: the file changed after the index was taken (a commit since, or an uncommitted edit), so what it says now was not read (#2672).
 * - `noGraphNodes`: the graph was asked and has no nodes in it.
 * - `notCode`: not source or infrastructure code, and no element names it.
 * - `vendored`: in a vendored or generated folder extraction leaves out.
 * - `outsidePass`: code a narrower pass left out, that no run of the range at this commit read.
 * - `deleted`: gone (or renamed away) in the range.
 */
export type RangeFileStatus = "staleIndex" | "noCardKinds" | "noGraphNodes" | "outsidePass" | "vendored" | "notCode" | "carded" | "read" | "deleted";

/** The statuses of files that still exist and that the run read nothing from, in the order they are listed. */
const NOT_READ = ["staleIndex", "noCardKinds", "noGraphNodes", "outsidePass", "vendored", "notCode"] as const;
type NotReadStatus = (typeof NOT_READ)[number];
const STATUS_ORDER: readonly RangeFileStatus[] = [...NOT_READ, "carded", "read", "deleted"];

/** One file of the range in its account. */
export interface RangeFile {
  file: string;
  status: RangeFileStatus;
  /** Symbols the run read in it (the ones a card is made from). */
  symbols?: number;
  /** Its open cards. */
  cards?: number;
  /** Symbols in it the range changed, as the analyzer found them. */
  changedSymbols?: number;
  /** Elements of the model sourced to it: its diff is the way to see whether they changed. */
  modelElements?: number;
  /** A line of the codebase's `.cbmignore` matches it: the index leaves it out on purpose. */
  cbmignored?: true;
  /** A deleted file's new path, when the range renamed it. */
  renamedTo?: string;
}

/** Files of one kind as an answer lists them: the true total, the first ones, what they are. */
export interface RangeFileList<T = string> {
  total: number;
  files: T[];
  note?: string;
}

/** The account as an answer gives it: how many files of each status, the files read, and the ones not read by reason. */
export interface RangeCoverage {
  /** Files per status; they add up to the files the range changed and deleted. */
  counts: Partial<Record<RangeFileStatus, number>>;
  /** The files whose symbols were read, those with open cards first. */
  read?: RangeFileList;
  /** The changed files the run read nothing from, by reason; absent when it read every one. */
  notRead?: Partial<Record<NotReadStatus, RangeFileList<string | Omit<RangeFile, "status">>>>;
}

/**
 * Which of `files` the codebase's `.cbmignore` excludes, read with git's own ignore matching (read-only; empty without the
 * file or git). A path outside the codebase is left out: git refuses a whole call that names one.
 */
export function cbmIgnored(codebaseRoot: string, paths: readonly string[]): Set<string> {
  const ignoreFile = path.join(codebaseRoot, ".cbmignore");
  const files = paths.filter((file) => file && !path.isAbsolute(file) && !/^\.\.(?:\/|$)/.test(path.posix.normalize(file)));
  if (!files.length || !existsSync(ignoreFile)) return new Set();
  const out = new Set<string>();
  // -c: tracked files, -o: untracked ones; -i with --exclude-from lists the ones the patterns match.
  const r = spawnSync("git", [...GIT_READ_CONFIG, "ls-files", "-z", "-c", "-o", "-i", `--exclude-from=${ignoreFile}`, "--", ...files], {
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

/** What the account of a range is worked out from. */
export interface RangeAccountInput {
  /** Every file the range changed that still exists, DR's own folders left out. */
  changed: ReadonlySet<string>;
  /** Files the range deleted or renamed away, with the new path of a renamed one. */
  deleted: ReadonlyMap<string, string | null>;
  /** The changed files this pass read (code in scope); the graph was asked about every one. */
  read: ReadonlySet<string>;
  /** Files the graph has nodes in, of any kind. */
  graphFiles: ReadonlySet<string>;
  /** Symbols read per file. */
  symbols: ReadonlyMap<string, number>;
  /** Open cards per file, the ones carried from an earlier run included. */
  cards: ReadonlyMap<string, number>;
  /** Symbols the range changed per file, when the analyzer named them. */
  changedSymbols?: ReadonlyMap<string, number>;
  /** Elements sourced to each file. */
  modelElements: ReadonlyMap<string, number>;
  /** Whether a file is code or infrastructure in the run's scope. */
  isCode: (file: string) => boolean;
  /** Whether a file is in a vendored or generated folder. */
  isVendored: (file: string) => boolean;
  /** Files changed after the index was taken: the ones a partly stale index holds (#2603), and the ones with newer uncommitted edits (#2672). */
  stale?: ReadonlySet<string>;
  /** Which of these files `.cbmignore` excludes: asked once, about the files with no graph nodes. */
  cbmignored: (files: readonly string[]) => ReadonlySet<string>;
  /** The account of the earlier run a narrower or incremental pass stands on: it speaks for the files this pass didn't read (#2565). */
  earlier?: readonly RangeFile[];
}

/** Every file of the range once, with what became of it: the files not read first, those the model names ahead. */
export function accountForRangeFiles(input: RangeAccountInput): RangeFile[] {
  const earlier = new Map((input.earlier ?? []).map((e) => [e.file, e] as const));
  const count = (key: "symbols" | "cards" | "changedSymbols" | "modelElements", n: number | undefined) => (n ? { [key]: n } : {});
  const read = (file: string): RangeFile => {
    const symbols = input.symbols.get(file) ?? 0;
    const cards = input.cards.get(file) ?? 0;
    const status = input.stale?.has(file) ? "staleIndex" : cards ? "carded" : symbols ? "read" : input.graphFiles.has(file) ? "noCardKinds" : "noGraphNodes";
    return {
      file,
      status,
      ...count("symbols", symbols),
      ...count("cards", cards),
      ...count("changedSymbols", input.changedSymbols?.get(file)),
      ...count("modelElements", input.modelElements.get(file)),
    };
  };
  const carried = (file: string): RangeFile | undefined => {
    const before = earlier.get(file);
    // Only what a run learned by reading the file is carried; the rest is worked out from the range now.
    if (!before || !["staleIndex", "carded", "read", "noCardKinds", "noGraphNodes"].includes(before.status)) return undefined;
    const { cards: _cards, modelElements: _elements, cbmignored: _ignored, ...rest } = before;
    const cards = input.cards.get(file) ?? 0;
    const status = before.status === "staleIndex" || input.stale?.has(file) ? "staleIndex" : cards ? "carded" : before.status === "carded" ? "read" : before.status;
    return { ...rest, status, ...count("cards", cards), ...count("modelElements", input.modelElements.get(file)) };
  };
  const account = [...input.changed].map(
    (file): RangeFile =>
      input.read.has(file)
        ? read(file)
        : (carried(file) ?? { file, status: input.isCode(file) ? "outsidePass" : input.isVendored(file) ? "vendored" : "notCode", ...count("modelElements", input.modelElements.get(file)) })
  );
  for (const [file, to] of input.deleted) {
    if (input.changed.has(file)) continue;
    account.push({ file, status: "deleted", ...(to ? { renamedTo: to } : {}), ...count("modelElements", input.modelElements.get(file)) });
  }
  const ignored = input.cbmignored(account.filter((f) => f.status === "noGraphNodes").map((f) => f.file));
  for (const f of account) if (f.status === "noGraphNodes" && ignored.has(f.file)) f.cbmignored = true;
  return account.sort(
    (a, b) =>
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || (b.modelElements ?? 0) - (a.modelElements ?? 0) || a.file.localeCompare(b.file)
  );
}

/** What a list of files not read says about them, where the name of the list does not say it. */
const NOT_READ_NOTES: Partial<Record<NotReadStatus, string>> = {
  staleIndex: "These files changed after the index was taken, so what they say now was not read; a card of one shows it as it was. The first step in next has the codebase_index call: make it, then run again.",
  noCardKinds:
    "The code graph has nodes in these changed files, none of a kind a card is made from (YAML tasks, for one), so nothing in them was compared with the model. changedSymbols counts the nodes the range changed; " +
    "a file with modelElements has elements sourced to it. Read their diffs yourself: nothing here says the model is wrong or complete for them.",
  noGraphNodes:
    "The code graph has no nodes in these changed files, so no card came from them. A file marked cbmignored is left out of the index by the codebase's .cbmignore (re-indexing can't help); " +
    "a file with modelElements has elements sourced to it. Read their diffs yourself: nothing here says the model is wrong or complete for them.",
  outsidePass: "Code of the range this narrower pass left out, and no run of the range at this commit read: a run without files, forAdded or layers reads it.",
};

/** The account as an answer gives it, its lists at most {@link LIST_CAP} files long. */
export function rangeCoverage(account: readonly RangeFile[]): RangeCoverage {
  const of = (status: RangeFileStatus) => account.filter((f) => f.status === status);
  const counts: RangeCoverage["counts"] = {};
  for (const f of account) counts[f.status] = (counts[f.status] ?? 0) + 1;
  const read = [...of("carded"), ...of("read")].map((f) => f.file);
  const notRead: NonNullable<RangeCoverage["notRead"]> = {};
  for (const status of NOT_READ) {
    const files = of(status);
    if (!files.length) continue;
    // A file whose reason is only its kind is its name; one the run looked at says what it found.
    const named = status === "staleIndex" || status === "noCardKinds" || status === "noGraphNodes" ? files.map(({ status: _status, ...f }) => f) : files.map((f) => f.file);
    notRead[status] = { total: files.length, files: named.slice(0, LIST_CAP), ...(NOT_READ_NOTES[status] ? { note: NOT_READ_NOTES[status] } : {}) };
  }
  return {
    counts,
    ...(read.length ? { read: { total: read.length, files: read.slice(0, LIST_CAP) } } : {}),
    ...(Object.keys(notRead).length ? { notRead } : {}),
  };
}

/** How many files of the range the run read nothing from (a deleted file has nothing to read), and how many it read. */
export function rangeReadCounts(coverage: RangeCoverage): { read: number; notRead: number } {
  return { read: coverage.read?.total ?? 0, notRead: NOT_READ.reduce((n, s) => n + (coverage.counts[s] ?? 0), 0) };
}
