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
 * - On the drift lists, `since` also marks whether the difference was there at the merge base
 *   (difference-at-base.ts, #2315): the absent ones come first, and the compact form lists them,
 *   in a changed file or not, with the unknown ones that have a reason of their own.
 *
 * Statuses, coverage and summary counts stay over everything: this scopes only which entries a list
 * holds and how they are ordered, and says how many it set apart in each list.
 */

import { filesMatcher } from "./project-rules.js";
import type { AtBase, DifferenceAtBase } from "./difference-at-base.js";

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
  /** With a range: whether each drift entry's difference was there at its base. */
  atBase?: DifferenceAtBase;
}

/** One list's counts under the scope. `whole` is its length before the scope; the others appear only when that part of the scope was asked. */
export interface ListScopeCount {
  whole: number;
  /** `files`: entries it left out of the list. */
  left_out?: number;
  /** `since`: entries (after `files`) in files the range changed or deleted. */
  in_range?: number;
  /** `since`: entries (after `files`) outside the range. */
  outside_range?: number;
  /** `since`, compact: entries (after `files`) the form doesn't list. */
  not_listed?: number;
  /** `since`, a drift list: entries (after `files`) by whether the difference was there at the base. */
  difference_at_base?: Record<AtBase, number>;
}

/** Absent first, then unknown, then present: what came with the range reads first. */
const AT_BASE_ORDER: Record<AtBase, number> = { absent: 0, unknown: 1, present: 2 };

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

  /** Whether `files` keeps something in these files; true with no `files`. For a count over what a list holds. */
  inFiles(files: readonly string[]): boolean {
    return !this.matchers || files.some((f) => this.matchers!.some((m) => m(f)));
  }

  /**
   * One list under the scope: narrowed by `files`, its in-range entries marked and put first, the rest
   * counted (and listed after them unless compact). `filesOf` names the files an item is in. A list that
   * `since` may only order (a conflict a change to the model alone can bring) passes `keepOutOfRange`.
   */
  list<T>(name: string, items: readonly T[], filesOf: (item: T) => readonly string[], { keepOutOfRange = false } = {}): T[] {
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
      const bucket = name.slice(name.indexOf(".") + 1);
      const rows = kept.map((k) => ({ item: k.item, inRange: k.files.some((f) => touched.has(f)), mark: this.options.atBase?.mark(bucket, k.item) }));
      count.in_range = rows.filter((r) => r.inRange).length;
      count.outside_range = rows.length - count.in_range;
      if (rows.some((r) => r.mark)) {
        count.difference_at_base = { absent: 0, unknown: 0, present: 0 };
        for (const r of rows) if (r.mark) count.difference_at_base[r.mark.difference_at_base]++;
      }
      const order = (r: (typeof rows)[number]) => (r.mark ? AT_BASE_ORDER[r.mark.difference_at_base] * 2 : 0) + (r.inRange ? 0 : 1);
      rows.sort((a, b) => order(a) - order(b));
      // An entry can be new in a file the range left alone: the model changed. An unknown with a reason of its own is listed too.
      const listed = this.compact && !keepOutOfRange ? rows.filter((r) => r.inRange || r.mark?.difference_at_base === "absent" || r.mark?.difference_at_base_why) : rows;
      if (this.compact && !keepOutOfRange) count.not_listed = rows.length - listed.length;
      // A string (a not-checked id) can't carry the marks: it is ordered and counted.
      result = listed.map((r) => (typeof r.item === "object" && r.item !== null ? ({ ...r.item, ...(r.inRange ? { in_range: true } : {}), ...r.mark } as T) : r.item));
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
export function verifyScopeBlocks(scope: VerifyScope, fullCall: string, brief = false): { range?: Record<string, unknown>; filter?: Record<string, unknown> } {
  const used = Object.entries(scope.counts).filter(([, c]) => c.whole > 0);
  const { range } = scope.options;
  const out: { range?: Record<string, unknown>; filter?: Record<string, unknown> } = {};
  if (range) {
    // In brief (an answer short of room), a list with nothing to show for the range gets no row: on a
    // large model they were most of the block, and the note counts their entries with the rest. A
    // difference list keeps its row: "none in range" must not look like "never compared".
    const rows = used.filter(([name, c]) => !(brief && scope.compact && !c.in_range && c.not_listed === c.outside_range && !/\.in_(graph|model)_only$/.test(name)));
    const lists = Object.fromEntries(
      rows.map(([name, c]) => [
        name,
        {
          in_range: c.in_range ?? 0,
          outside_range: c.outside_range ?? 0,
          ...(c.difference_at_base ? { difference_at_base: c.difference_at_base } : {}),
          ...(c.not_listed ? { not_listed: c.not_listed } : {}),
        },
      ])
    );
    const notListed = used.reduce((n, [, c]) => n + (c.not_listed ?? 0), 0);
    const atBase = scope.options.atBase;
    const totals: Record<AtBase, number> = { absent: 0, unknown: 0, present: 0 };
    for (const [, c] of used) for (const at of Object.keys(totals) as AtBase[]) totals[at] += c.difference_at_base?.[at] ?? 0;
    out.range = {
      since: range.since,
      base: short(range.base),
      changedFiles: range.changed.size,
      deletedFiles: range.deleted.size,
      detail: scope.compact ? "compact" : "full",
      ...(atBase ? { difference_at_base: { ...totals, ...(atBase.notRead ? { not_read: atBase.notRead } : {}) } } : {}),
      lists,
      note:
        "in_range: a file the entry is declared in or sourced to changed, or was deleted, in the range (a changed file marks all its entries). " +
        (atBase
          ? "difference_at_base, on the drift lists only: whether the same difference was there at the merge base (absent, present or unknown); absent comes first. " +
            (atBase.notRead ? "not_read says why it could not be read. " : "")
          : "In-range entries come first. ") +
        "This is evidence, never a decision." +
        (scope.compact
          ? ` Not listed here, only counted: ${notListed} entries, none of them in_range${atBase ? ", absent, or unknown for a reason of their own" : ""}. ${rows.length < used.length ? "A list with nothing else has no row. " : ""}${fullCall} lists them too. Statuses, coverage and summary are over everything.`
          : " Every entry is listed."),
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
