/**
 * An incremental since re-run (#2565, #2670): after a small commit, a since run searches the graph for only the files the
 * commits since an earlier run of the same range changed, and takes the other files' symbols from what that run read (its
 * saved run, codebase-extract-run.ts). The whole range is then planned again, with the project's rules, Tier 1, the plan and
 * the recorded decisions read fresh, so none of them has to be as it was. This module says whether the earlier run can
 * stand in for the files that aren't read again, and which files must be.
 *
 * Correctness first: a file the commits changed is always read again, and anything that could change what the graph says of
 * an unchanged file (the analyzer, DR's version, .cbmignore, rewritten history) makes the run a whole read. So does a
 * changeset landed since: the model's elements say which files besides code are in the range.
 */
import { spawnSync } from "node:child_process";

/** What an incremental run needs of an earlier run's record (codebase-extract.ts StoredCards). */
export interface PriorRun {
  changesetName: string;
  gitHead: string;
  since: string | null;
  base?: string;
  layers: string[] | null;
  baseModified?: string;
  createdAt: string;
  uncommitted?: Record<string, string | null>;
  cards: Array<{ cardId: string; file: string | null; symbol: string; label?: string }>;
  /** What the run read the cards with, so a later run knows whether its cards still stand (#2565). */
  basis?: IncrementalBasis;
}

/** What a run's cards depend on beyond its files' code: recorded with the run, compared by a later one. */
export interface IncrementalBasis {
  /** The analyzer and its version that indexed the code the run read. */
  analyzer: string;
  /** DR's version and the codebase's .cbmignore: what shapes every symbol besides its file's code. */
  readWith: string;
  /** Per file of the range, the symbols decided when the run read it (an element names it, or a recorded decision): one undone since makes its card come back. */
  decided: Record<string, string[]>;
  /** The routes with no file of their own that the range's files reached ({@link routeReach}); absent when they couldn't be read. */
  routes?: string[];
}

/** The files an incremental run reads again, and the run it carries the other cards from. */
export interface IncrementalPlan {
  prior: PriorRun;
  /** Every file to read again, sorted: the commits' changes, uncommitted files then and now, and files with a decision undone since. */
  files: string[];
  /** Why each kind of file is read again, with counts. */
  why: { changedByCommits: number; uncommitted: number; decisionsUndone: number };
}

/** An earlier run of the range that could not stand in, and why: the run reads the whole range. */
export interface WholeRead {
  prior: PriorRun;
  reason: string;
}

/** Glob characters: a file named with them can't be told apart from a pattern by the narrowing, so it is read whole. */
const GLOB = /[*?[\]{}]/;

/** Whether `ancestor` is an ancestor of (or is) `commit` in the repository at `dir`. */
export function isAncestorCommit(dir: string, ancestor: string, commit: string): boolean {
  try {
    return spawnSync("git", ["merge-base", "--is-ancestor", ancestor, commit], { cwd: dir, stdio: "pipe", timeout: 10_000 }).status === 0;
  } catch {
    return false;
  }
}

/**
 * What an incremental run re-reads, or why it can't be one (#2565). `candidates` are the earlier runs'
 * records (the same changeset's, the waiting cards, the active extraction's, the last run's), newest
 * wins among those of the same range. Null when none is of this range at another commit: there is
 * nothing to carry, and the run reads the whole range as it always has.
 */
export function incrementalRerun(input: {
  candidates: Array<PriorRun | null | undefined>;
  head: string;
  /** The merge base of this run's since and HEAD. */
  base: string;
  layers: string[] | null;
  baseModified?: string;
  basis: Pick<IncrementalBasis, "analyzer" | "readWith">;
  /** The routes with no file of their own the range's files reach now ({@link routeReach}). */
  routes: { reach: string[] } | { error: string };
  /** Whether a symbol key (decisionKey) is decided now. */
  decidedNow: (key: string) => boolean;
  /** Source files with uncommitted changes now (read or edited since the index). */
  uncommittedNow: string[];
  /** The files two commits differ in (relative to the codebase root), or undefined when git can't say. */
  changedBetween: (from: string, to: string) => string[] | undefined;
  isAncestor: (ancestor: string, commit: string) => boolean;
}): IncrementalPlan | WholeRead | null {
  const sameLayers = (a: string[] | null) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(input.layers ?? [])].sort());
  const ofRange = input.candidates
    .filter((c): c is PriorRun => !!c && !!c.since && c.base === input.base && c.gitHead !== input.head && sameLayers(c.layers))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const prior = ofRange[0];
  if (!prior) return null;
  const whole = (reason: string): WholeRead => ({ prior, reason });
  if (!prior.basis) return whole("the earlier run's record doesn't say what it read the cards with (it predates incremental re-runs, or read only part of the range)");
  if (prior.basis.analyzer !== input.basis.analyzer) return whole(`the code was indexed by ${input.basis.analyzer}, and the earlier run read ${prior.basis.analyzer}`);
  if (prior.basis.readWith !== input.basis.readWith) return whole("DR's version or the codebase's .cbmignore changed since the earlier run (the project's rules, Tier 1 and the plan are read fresh)");
  if ((prior.baseModified ?? "") !== (input.baseModified ?? "")) return whole("the base model changed since the earlier run (a changeset landed)");
  if (!input.isAncestor(prior.gitHead, input.head)) return whole(`the earlier run's commit ${prior.gitHead.slice(0, 7)} is not an ancestor of HEAD (history was rewritten)`);
  if (prior.cards.some((c) => !c.file)) return whole("the earlier run has a card with no file, which can't be carried by file");
  // A route with no file of its own takes its handler's file, so the file that defines it can change while its card's file
  // doesn't: its cards are carried only while the routes the range reaches are the ones the earlier run saw.
  if ("error" in input.routes) return whole(`${input.routes.error}, and a route's card takes its handler's file, so it can't be carried by file`);
  if (!prior.basis.routes) return whole("the earlier run couldn't read which routes the range's files reach");
  if (JSON.stringify(prior.basis.routes) !== JSON.stringify(input.routes.reach)) {
    return whole("the routes with no file of their own that the range's files reach changed since the earlier run, and such a route's card takes its handler's file, so it can't be carried by file");
  }
  const changed = input.changedBetween(prior.gitHead, input.head);
  if (!changed) return whole(`git couldn't list the files changed since ${prior.gitHead.slice(0, 7)}`);
  const files = new Set(changed);
  const uncommitted = new Set([...Object.keys(prior.uncommitted ?? {}), ...input.uncommittedNow].filter((f) => !files.has(f)));
  for (const f of uncommitted) files.add(f);
  let decisionsUndone = 0;
  for (const [file, keys] of Object.entries(prior.basis.decided)) {
    if (files.has(file) || keys.every((k) => input.decidedNow(k))) continue;
    files.add(file);
    decisionsUndone++;
  }
  if ([...files].some((f) => GLOB.test(f))) return whole("a file to read again has glob characters in its name");
  return { prior, files: [...files].sort(), why: { changedByCommits: changed.length, uncommitted: uncommitted.size, decisionsUndone } };
}

/** The query for every edge into a route: the file it comes from, the route's own file ("" or null when it has none), and the route. */
export const ROUTE_EDGE_FILES = "MATCH (a)-[r]->(x:Route) RETURN a.file_path, x.file_path, x.qualified_name";

/**
 * Which routes with no file of their own the range's files reach, as `route <- file` lines, sorted (#2565), or why they
 * couldn't be read. Such a route is built when a file of the range reaches it, and its card takes its handler's file, not
 * the file that defines it: a run records these lines, and a later run carries its cards only while they are the same.
 * `readRouteEdges` gives {@link ROUTE_EDGE_FILES}'s rows, or is undefined when the analyzer can't be asked.
 */
export async function routeReach(rangeFiles: Iterable<string>, readRouteEdges: (() => Promise<unknown[][]>) | undefined): Promise<{ reach: string[] } | { error: string }> {
  if (!readRouteEdges) return { error: "the analyzer can't be asked which routes the range's files reach" };
  let rows: unknown[][];
  try {
    rows = await readRouteEdges();
  } catch (error) {
    return { error: `the routes the range's files reach couldn't be read (${error instanceof Error ? error.message : String(error)})` };
  }
  const range = new Set(rangeFiles);
  const reach = new Set<string>();
  for (const [from, own, route] of rows) {
    if (typeof from === "string" && range.has(from) && !own && typeof route === "string") reach.add(`${route} <- ${from}`);
  }
  return { reach: [...reach].sort() };
}

/** The decided symbols of each range file, as a run records them for the next one (IncrementalBasis.decided). */
export function decidedByFile(rangeFiles: Iterable<string>, decidedKeys: Iterable<string>): Record<string, string[]> {
  const inRange = new Set(rangeFiles);
  const out: Record<string, string[]> = {};
  for (const key of decidedKeys) {
    // The key is `file#symbol`; either may hold a '#', so the file is the prefix that is a range file.
    for (let i = key.indexOf("#"); i >= 0; i = key.indexOf("#", i + 1)) {
      const file = key.slice(0, i);
      if (!inRange.has(file)) continue;
      (out[file] ??= []).push(key);
      break;
    }
  }
  for (const keys of Object.values(out)) keys.sort();
  return out;
}

/** The fields that say which item of a run's list an item is, so this pass's item replaces the earlier run's. */
const IDENTITY_FIELDS = ["id", "key", "cardId", "callee", "source", "predicate", "target", "edge", "file", "symbol", "folder", "path"];
/** The fields that place a list item in a file. */
const FILE_FIELDS = ["file", "callerFile", "calleeFile", "sourceFile", "targetFile", "viaFile"];

/** The lead lists (#2835, #2721) hold one item an element, in a set order: a merge keeps both. */
const LEAD_ORDER: Partial<Record<string, (item: { reading?: string; why?: string; callers?: number }) => number>> = {
  onChangedFiles: (l) => ["changed", "unplaced", "unchanged"].indexOf(l.reading!),
  usedByChanged: (u) => (u.callers === undefined ? 0 : 2) + (u.why === "condition" ? 0 : 1),
};

/** Whether a list item names a file this pass read again. */
function touches(item: unknown, reread: ReadonlySet<string>): boolean {
  if (!item || typeof item !== "object") return false;
  const o = item as Record<string, unknown>;
  if (FILE_FIELDS.some((f) => typeof o[f] === "string" && reread.has(o[f] as string))) return true;
  if (Array.isArray(o.locations) && o.locations.some((l) => !!l && typeof l === "object" && reread.has((l as { file?: string }).file ?? ""))) return true;
  const sources = (o.evidence as { sourceFiles?: unknown } | undefined)?.sourceFiles;
  return [o.files, sources].some((files) => Array.isArray(files) && files.some((f) => typeof f === "string" && reread.has(f)));
}

/** An item's identity: its identifying fields when it has any, else the whole item. */
function identity(item: unknown): string {
  if (!item || typeof item !== "object") return JSON.stringify(item);
  const o = item as Record<string, unknown>;
  const fields = IDENTITY_FIELDS.filter((f) => o[f] !== undefined);
  return JSON.stringify(fields.length ? fields.map((f) => [f, o[f]]) : o);
}

/**
 * This pass's leads, each keeping the run's stronger reading of the same element where that one rests on a file this pass
 * didn't read: an element sourced to two files isn't unchanged because the one read again is.
 */
function strongerReadings(carried: unknown[], now: unknown[], reread: ReadonlySet<string>): unknown[] {
  const order = LEAD_ORDER.onChangedFiles!;
  type Lead = { id: string; files?: string[]; symbols?: string[] };
  const before = new Map((carried as Lead[]).map((l) => [l.id, l]));
  return (now as Lead[]).map((lead) => {
    const was = before.get(lead.id);
    if (!was?.files?.some((f) => !reread.has(f)) || order(was as never) > order(lead as never)) return lead;
    const both = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])].sort();
    return { ...was, files: both(was.files, lead.files), ...(was.symbols || lead.symbols ? { symbols: both(was.symbols, lead.symbols) } : {}) };
  });
}

/**
 * The lists of a pass over some of a run's files: this pass's items, and the run's items it didn't read again. An earlier
 * item is dropped when it names a file this pass read again, or is the same item as one of this pass's (this pass's wins).
 */
export function mergeRunLists(
  carried: Record<string, unknown[]> | undefined,
  pass: Record<string, unknown[]>,
  reread: ReadonlySet<string>
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const key of new Set([...Object.keys(carried ?? {}), ...Object.keys(pass)])) {
    const now = pass[key] ?? [];
    const order = LEAD_ORDER[key];
    const identify = order ? (i: unknown) => (i as { id: string }).id : identity;
    const seen = new Set(now.map(identify));
    const kept = (carried?.[key] ?? []).filter((i) => !touches(i, reread) && !seen.has(identify(i)));
    const all = [...(key === "onChangedFiles" ? strongerReadings(carried?.[key] ?? [], now, reread) : now), ...kept];
    out[key] = order ? all.sort((a, b) => order(a as never) - order(b as never)) : all;
  }
  // An element whose own code a pass reads as changed is no longer one whose code didn't.
  const changed = new Set((out.onChangedFiles ?? []).filter((l) => (l as { reading?: string }).reading === "changed").map((l) => (l as { id: string }).id));
  if (out.usedByChanged) out.usedByChanged = out.usedByChanged.filter((u) => !changed.has((u as { id: string }).id));
  return out;
}
