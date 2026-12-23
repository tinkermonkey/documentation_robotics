/**
 * What codebase_verify's `since`, `files` and `detail` ask of its lists (#2508, #2531): read one PR's
 * drift in one call. Evidence ordered and counted, never decided:
 *
 * - `files` narrows every list to the entries whose file (a path, a folder or a glob) matches, and
 *   counts what it left out per list. The agent chose the files, so this is its narrowing, as `layers`
 *   and `sections` are.
 * - `since` marks (`in_range: true`) every entry, link and row the range's changed or deleted files
 *   touch, and lists those first. The rest are counted apart and, in the compact form (the default
 *   with `since`), not listed: `detail: "full"` lists them after the in-range ones. A file is the
 *   grain: the entry's file changed somewhere in the range, which says nothing about its lines.
 *
 * Statuses, coverage and summary counts stay over everything: this scopes only which entries a list
 * holds and how they are ordered, and says how many it set apart in each list.
 */

import { filesMatcher } from "./project-rules.js";

/** What the call asked, with the range already read (analyzers/code-changes.ts codeChangesSince). */
export interface VerifyScopeOptions {
  /** `files`: a path, folder or glob from the codebase root, or a list of them. */
  files?: string | readonly string[];
  /** `since`: the ref and what git says its range changed. */
  range?: { since: string; base: string; changed: ReadonlySet<string>; deleted: ReadonlySet<string> };
  /** Only the in-range entries are listed; the rest are counted. With a range and no `detail`, this is the default. */
  compact: boolean;
  /** The files an element is sourced to, by id and by path: how a link's ends and a not-checked id are placed. */
  idFiles?: ReadonlyMap<string, readonly string[]>;
}

/** One list's counts under the scope. `whole` is its length before the scope; the others appear only when that part of the scope was asked. */
export interface ListScopeCount {
  whole: number;
  /** `files`: entries it left out of the list. */
  left_out?: number;
  /** `since`: entries (after `files`) in files the range changed or deleted. */
  in_range?: number;
  /** `since`: entries (after `files`) outside the range: listed after the in-range ones in the full form, counted only in the compact form. */
  outside_range?: number;
}

export class VerifyScope {
  readonly patterns: readonly string[] | undefined;
  /** What each scoped list held, by the name its page.totals gives it (`testing.in_graph_only`, `api.matched`). */
  readonly counts: Record<string, ListScopeCount> = {};
  private readonly matchers: Array<(file: string) => boolean> | undefined;
  private readonly touched: ReadonlySet<string> | undefined;

  constructor(readonly options: VerifyScopeOptions) {
    const patterns = options.files === undefined ? undefined : [options.files].flat();
    this.patterns = patterns && patterns.length > 0 ? patterns : undefined;
    this.matchers = this.patterns?.map(filesMatcher);
    this.touched = options.range ? new Set([...options.range.changed, ...options.range.deleted]) : undefined;
  }

  /** Whether the call asked for anything: with neither `files` nor `since`, every list passes through untouched. */
  get active(): boolean {
    return !!(this.matchers || this.touched);
  }

  get compact(): boolean {
    return !!this.touched && this.options.compact;
  }

  /** The files an element id is sourced to, when the model says. */
  filesOfId(id: string): readonly string[] {
    return this.options.idFiles?.get(id) ?? [];
  }

  /** The files of a link: its two ends'. */
  filesOfLink(link: { source: string; target: string }): string[] {
    return [...this.filesOfId(link.source), ...this.filesOfId(link.target)];
  }

  /**
   * One list under the scope: narrowed by `files`, its in-range entries marked and put first, the rest
   * counted (and listed after them unless compact). `filesOf` names the files an item is in.
   */
  list<T>(name: string, items: readonly T[], filesOf: (item: T) => readonly string[]): T[] {
    if (!this.active) return items as T[];
    const count: ListScopeCount = { whole: items.length };
    let kept = items.map((item) => ({ item, files: filesOf(item) }));
    if (this.matchers) {
      const matchers = this.matchers;
      kept = kept.filter((k) => k.files.some((f) => matchers.some((m) => m(f))));
      count.left_out = items.length - kept.length;
    }
    let result: T[];
    if (this.touched) {
      const touched = this.touched;
      const inRange = kept.filter((k) => k.files.some((f) => touched.has(f)));
      const outside = kept.filter((k) => !k.files.some((f) => touched.has(f)));
      count.in_range = inRange.length;
      count.outside_range = outside.length;
      // A string (a not-checked id) can't carry the mark: it is first in its list, and counted.
      const marked = inRange.map((k) => (typeof k.item === "object" && k.item !== null ? ({ ...k.item, in_range: true } as T) : k.item));
      result = this.compact ? marked : [...marked, ...outside.map((k) => k.item)];
    } else {
      result = kept.map((k) => k.item);
    }
    this.counts[name] = count;
    return result;
  }
}

/** A short sha for the answer. */
const short = (sha: string): string => sha.slice(0, 7);

/**
 * The `range` and `filter` blocks of an answer: what each part of the scope did to each list, with the
 * call that reads what the compact form left out. Lists the scope found empty are left out of the counts.
 */
export function verifyScopeBlocks(scope: VerifyScope, fullCall: string): { range?: Record<string, unknown>; filter?: Record<string, unknown> } {
  const used = Object.entries(scope.counts).filter(([, c]) => c.whole > 0);
  const { range } = scope.options;
  const out: { range?: Record<string, unknown>; filter?: Record<string, unknown> } = {};
  if (range) {
    const lists = Object.fromEntries(used.map(([name, c]) => [name, { in_range: c.in_range ?? 0, outside_range: c.outside_range ?? 0 }]));
    const outsideTotal = used.reduce((n, [, c]) => n + (c.outside_range ?? 0), 0);
    out.range = {
      since: range.since,
      base: short(range.base),
      changedFiles: range.changed.size,
      deletedFiles: range.deleted.size,
      detail: scope.compact ? "compact" : "full",
      lists,
      note:
        "An entry is in_range when a file it is declared in or sourced to changed (or was deleted) in the range: the file is the grain, so a file changed anywhere marks all its entries, and an entry outside the range may still be drift. " +
        "In-range entries come first. This is evidence for what the range touched, never a decision." +
        (scope.compact
          ? ` The ${outsideTotal} entries outside the range are counted here, not listed: ${fullCall} lists them after the in-range ones. Statuses, coverage and summary are over everything.`
          : " Entries outside the range follow the in-range ones, unmarked."),
    };
  }
  if (scope.patterns) {
    out.filter = {
      files: scope.patterns,
      lists: Object.fromEntries(used.filter(([, c]) => (c.left_out ?? 0) > 0).map(([name, c]) => [name, { left_out: c.left_out, kept: c.whole - (c.left_out ?? 0) }])),
      note: "Each list holds only entries in files matching these paths or globs; left_out counts the entries it set aside (links: an end of the link in a matching file keeps it). Statuses, coverage and summary are over everything.",
    };
  }
  return out;
}
