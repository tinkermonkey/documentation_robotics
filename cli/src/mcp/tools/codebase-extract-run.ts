/**
 * The saved run (#2670): what a codebase_extract run read, kept so that a decision, an accepted link or a preview is
 * planned from it without reading the code again, and so that a later run of the same range reads only what changed.
 *
 * It holds what was read, never what was decided: the graph as extraction returned it, git's account of the range, the
 * text of the files planning asks about, and the evidence lists that come from scanning the code. The model, the plan,
 * the project's rules and the recorded rejections are read fresh by every call.
 *
 * Saved runs live in `.dr/analyzers/extract/runs/`, which git ignores: they hold source text, uncommitted code included.
 * A file is named by its content, so no run replaces another; the records that name it (a changeset's, the waiting cards', the
 * last run's, the last preview's) are what makes it current. There is no migration: a run this DR can't read is read again.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { IndexFreshness } from "../../analyzers/active-analyzer.js";
import { CARD_VERSION } from "../../analyzers/cards/build.js";
import type { ExtractionGraph } from "../../analyzers/cards/extract.js";
import type { CodeChangesResult } from "../../analyzers/code-changes.js";
import type { RangeSize } from "../../analyzers/range-size.js";
import { fileMatches } from "../../analyzers/suggestions.js";
import { getCliVersion } from "../../utils/spec-version.js";
import type { IndexJudgement } from "./codebase-shared.js";

/** Raised when what a saved run holds, or how it is written, changes: a run of another format is read again, never converted. */
export const SAVED_RUN_FORMAT = 5;

/** How long a saved run no record names is kept: a call that is reading it, or about to name it, may still be going. */
const UNNAMED_KEPT_MS = 60 * 60 * 1000;

/** What planning asks of one file, as the run read it: its text, null when it was gone. */
export interface FileFacts {
  text: string | null;
}

/** Everything a run read. `Scans` and `Detection` are codebase-extract.ts's own: this module stores them as they are. */
export interface SavedRun<Detection = unknown, Scans = unknown> {
  format: number;
  /** The DR that wrote it, and its card builder: another version may read the same graph differently. */
  dr: string;
  cardVersion: number;
  /** The analyzer and its version that indexed the code (`cbm@0.13.0`). */
  analyzer: string;
  /** The rest of what shapes a card besides its file's code (DR's version, `.cbmignore`): {@link IncrementalBasis.readWith}. */
  readWith: string;
  /** The commit the code was read at, and the range: `since` as the run was given it, `base` the commit it starts from. */
  head: string;
  since: string | null;
  base: string | null;
  /** The state of the index the run read, as the answer says it. */
  index: { analyzer: string; freshness: Extract<IndexFreshness, { indexed: true }> & { currentGitHead: string }; judgement: IndexJudgement; staleFiles: string[] };
  /** The files of the range whose symbols were read; null for the whole codebase. */
  readFiles: string[] | null;
  /** The files the graph was asked to list the symbols of: `graph.fileSymbols` leaves out one it has nothing in. */
  checkedFiles: string[];
  graph: ExtractionGraph;
  /** Whether cluster evidence was asked for. */
  clusters: boolean;
  /** Git's account of the range, before it was cut to code; null for the whole codebase. */
  changes: Omit<CodeChangesResult, "fileAtBase" | "readAtBase"> | null;
  detection: Detection | null;
  files: Record<string, FileFacts>;
  /** The texts at the range's base planning asked for: null when the file didn't exist there; `{}` when git couldn't say. */
  baseFiles: Record<string, { text?: string | null }>;
  /** The lists read from the code itself (store, route and API client candidates); null when the run had no time for them. */
  scans: Scans | null;
  /** The routes with no file of their own the range reaches, when they could be read. */
  routes?: string[];
  /** How far back the range reaches (commits, and narrower ranges), when git could say. */
  rangeSize: RangeSize | null;
  /** The range's files `.cbmignore` leaves out of the index. */
  cbmignored: string[];
  /** The files with uncommitted changes the run read, as its record keeps them. */
  uncommitted: Record<string, string | null>;
  /** The files with uncommitted changes when the run read the code, each with its content's hash (null when gone); null when git couldn't say. */
  dirty: Record<string, string | null> | null;
  /** The files edited or committed while the run read the code: which text the graph had is not known, so they always count as changed. */
  editedDuringRead: string[];
}

const runsDir = (projectRoot: string) => path.join(projectRoot, ".dr", "analyzers", "extract", "runs");

// ---------------------------------------------------------------------------------------------
// writing and reading it

/** Sets and maps, which JSON has none of. */
function pack(_key: string, value: unknown): unknown {
  if (value instanceof Set) return { $set: [...value] };
  if (value instanceof Map) return { $map: [...value] };
  return value;
}

function unpack(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as { $set?: unknown[]; $map?: Array<[unknown, unknown]> };
    if (Array.isArray(o.$set)) return new Set(o.$set);
    if (Array.isArray(o.$map)) return new Map(o.$map);
  }
  return value;
}

/**
 * The graph as a saved run stores it. Taken as soon as extraction returns it: planning marks what it plans on the graph's
 * own objects. The Tier 0 rules it was read with have done their work by then, so they are not kept.
 */
export function packGraph(graph: ExtractionGraph): string {
  return JSON.stringify({ ...graph, config: { ...graph.config, rules: [] } }, pack);
}

/** The run as the text that is stored, before compression. */
export function packRun(run: Omit<SavedRun, "graph">, graph: string): string {
  return `{"graph":${graph},${JSON.stringify(run, pack).slice(1)}`;
}

export function unpackRun<D, S>(text: string): SavedRun<D, S> {
  return JSON.parse(text, unpack) as SavedRun<D, S>;
}

/** Saves what a run read and answers with the name records keep, and its size. Written whole or not at all. */
export async function saveRun(projectRoot: string, run: Omit<SavedRun, "graph">, graph: string): Promise<{ name: string; bytes: number }> {
  const text = packRun(run, graph);
  const name = `${createHash("sha256").update(text).digest("hex").slice(0, 32)}.json.gz`;
  const dir = runsDir(projectRoot);
  await mkdir(dir, { recursive: true });
  const data = await promisify(gzip)(text, { level: 1 });
  const temp = path.join(dir, `${name}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temp, data);
    await rename(temp, path.join(dir, name));
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return { name, bytes: data.length };
}

/**
 * The saved run a record names, or why it can't be planned from: it is gone, unreadable, or another DR or analyzer version
 * read it. `analyzerNow` is the version that built the index now, when there is one.
 */
export async function loadRun<D, S>(projectRoot: string, name: string | undefined, analyzerNow?: string): Promise<{ run: SavedRun<D, S> } | { missing: string }> {
  if (!name) return { missing: "its record names no saved run (it was made before runs were saved, or read only part of its range)" };
  if (!/^[0-9a-f]+\.json\.gz$/.test(name)) return { missing: "its record names no readable saved run" };
  const file = path.join(runsDir(projectRoot), name);
  if (!existsSync(file)) return { missing: "what it read is no longer saved in this checkout" };
  let run: SavedRun<D, S>;
  try {
    run = unpackRun<D, S>((await promisify(gunzip)(await readFile(file))).toString("utf-8"));
  } catch (error) {
    return { missing: `what it read could not be loaded (${error instanceof Error ? error.message : String(error)})` };
  }
  if (run.dr !== getCliVersion()) return { missing: `it was read by DR ${run.dr ?? "of another version"}, and this is ${getCliVersion()}` };
  if (run.format !== SAVED_RUN_FORMAT || run.cardVersion !== CARD_VERSION) return { missing: "it was saved by another build of DR, in a form this one doesn't read" };
  if (analyzerNow && run.analyzer !== analyzerNow) return { missing: `it was read from an index of ${run.analyzer}, and the index is now of ${analyzerNow}` };
  return { run };
}

/** Removes the saved runs no record in the extraction folder names, once they are old enough that no call is using them. */
export async function pruneRuns(projectRoot: string, now = Date.now()): Promise<void> {
  const dir = runsDir(projectRoot);
  const entries = await readdir(dir).catch(() => [] as string[]);
  if (!entries.length) return;
  const named = new Set<string>();
  const records = path.dirname(dir);
  for (const entry of await readdir(records)) {
    if (!entry.endsWith(".json")) continue;
    try {
      const run = (JSON.parse(await readFile(path.join(records, entry), "utf-8")) as { run?: unknown }).run;
      if (typeof run === "string") named.add(run);
    } catch {
      // Not a record that can name a run.
    }
  }
  for (const entry of entries) {
    if (named.has(entry)) continue;
    const at = await stat(path.join(dir, entry)).then((s) => s.mtimeMs, () => now);
    if (now - at > UNNAMED_KEPT_MS) await rm(path.join(dir, entry), { force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// reading files while it is made, and from it after

/** Reads files for planning and remembers what it read, so a saved run holds exactly the text its own plan was made from. */
export class FileReader {
  readonly files: Record<string, FileFacts> = {};
  constructor(private readonly codebaseRoot: string, private readonly readText: (file: string) => string) {}

  /** Reads the files a later plan from this run may ask about. */
  hold(files: Iterable<string>): void {
    for (const f of files) this.text(f);
  }

  text(file: string): string | null {
    const held = this.files[file];
    if (held) return held.text;
    let text: string | null = null;
    try {
      text = this.readText(path.join(this.codebaseRoot, file));
    } catch {
      text = null;
    }
    this.files[file] = { text };
    return text;
  }
}

/** Git's account of the range from a saved run: a base text it doesn't hold is undefined (git couldn't say), never null (it didn't exist). */
export function changesOf(run: Pick<SavedRun, "changes" | "baseFiles">): CodeChangesResult | null {
  if (!run.changes) return null;
  return { ...run.changes, fileAtBase: (file: string) => run.baseFiles[file]?.text } as CodeChangesResult;
}

/** What {@link PlanOptions.holdsFile} answers for a saved run. */
export function filesHeldBy(run: Pick<SavedRun, "files" | "baseFiles" | "checkedFiles">): (file: string, what: "exists" | "symbols" | "base") => boolean {
  const checked = new Set(run.checkedFiles);
  const has = (of: object, file: string) => Object.prototype.hasOwnProperty.call(of, file);
  return (file, what) =>
    what === "base" ? has(run.baseFiles, file) : has(run.files, file) && (what === "exists" || run.files[file].text === null || checked.has(file));
}

/** The part of a saved graph a pass over some of its files reads: their symbols, and the edges with an end in them. */
export function graphOfFiles(graph: ExtractionGraph, patterns: string[]): ExtractionGraph {
  const inside = (file: string | null | undefined) => !!file && fileMatches(file, patterns);
  return {
    ...graph,
    symbols: graph.symbols.filter((s) => inside(s.card.file_path)),
    edges: graph.edges.filter((e) => inside(e.from.file) || inside(e.to.file)),
    fileSymbols: Object.fromEntries(Object.entries(graph.fileSymbols).filter(([f]) => inside(f))),
  };
}

// ---------------------------------------------------------------------------------------------
// what changed since

/** Whether a file's content now is what the run read. */
async function sameContent(codebaseRoot: string, file: string, run: Pick<SavedRun, "files" | "dirty">): Promise<boolean> {
  const now = await readFile(path.join(codebaseRoot, file)).catch(() => null);
  const held = run.files[file];
  if (held) return held.text === null ? now === null : now !== null && now.toString("utf-8") === held.text;
  if (!run.dirty || !Object.prototype.hasOwnProperty.call(run.dirty, file)) return false;
  return (now === null ? null : createHash("sha1").update(now).digest("hex")) === run.dirty[file];
}

/**
 * The files whose content is no longer what the run read: changed by the commits since, or by uncommitted edits made,
 * changed or undone since (`uncommitted`: those no commit since changed, which only a new index sees). A file the run never
 * read as it was (edited after the index was taken) is one too. `error` when git can't say, so the run can't be planned from.
 */
export async function changedSinceRun(
  run: Pick<SavedRun, "head" | "files" | "dirty" | "index" | "editedDuringRead">,
  now: {
    codebaseRoot: string;
    head: string | null;
    changedBetween: (from: string, to: string) => string[] | undefined;
    /** The files with uncommitted changes now, each with its hash; null when git can't say. */
    dirty: Record<string, string | null> | null;
  }
): Promise<{ changed: Set<string>; uncommitted: Set<string> } | { error: string }> {
  const suspects = new Set<string>();
  const committed = new Set<string>();
  if (now.head !== run.head) {
    const between = now.head ? now.changedBetween(run.head, now.head) : undefined;
    if (!between) return { error: `git couldn't list the files changed since ${run.head.slice(0, 7)}, where it was read` };
    for (const f of between) committed.add(f);
  }
  if (!now.dirty || !run.dirty) return { error: "git couldn't list the files with uncommitted changes" };
  for (const f of [...Object.keys(now.dirty), ...Object.keys(run.dirty)]) suspects.add(f);
  const changed = new Set<string>([...run.index.judgement.editedSince, ...run.index.staleFiles, ...run.editedDuringRead]);
  for (const f of [...committed, ...suspects]) if (!changed.has(f) && !(await sameContent(now.codebaseRoot, f, run))) changed.add(f);
  return { changed, uncommitted: new Set([...changed].filter((f) => !committed.has(f))) };
}
