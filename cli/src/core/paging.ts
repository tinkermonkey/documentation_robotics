/**
 * Paging for lists a tool or command returns: the convention the MCP tools share.
 *
 * A limit is a default and a size target, never a cut-off. A list longer than its limit is returned
 * a page at a time, with its true total, how many came back, and the offset of the next page.
 * Repeating the same call with that offset returns the rest, and the pages together are the whole
 * list, each item once. Counts, summaries and verdicts are always computed over the whole list,
 * never over the page.
 *
 * In: `limit` (the most items in one result; each tool states its default in its description) and
 * `offset` (how many to skip). {@link pagingFields} gives a tool both arguments.
 *
 * Out, for a result with one paged list ({@link pageOf}):
 *
 *     "page": { "total": 362, "returned": 150, "offset": 0, "nextOffset": 150 }
 *
 * `total` is the list's true length, `nextOffset` is absent on the last page, and an offset past
 * the end is an empty last page, not an error. The fields are nested under `page` because results
 * also carry counts of other things. A tool that pages one of several possible lists names it
 * (`"of": "errors"`). The result's `more` names the exact call for the next page
 * ({@link nextPageHint}).
 *
 * Out, for a result with several lists paged together ({@link listsPager}), as `model_trace` has:
 *
 *     "page": { "offset": 0, "totals": { "dependents.direct": 231, "dependents.transitive": 0 }, "nextOffset": 200 }
 *
 * One `offset` and `limit` apply to every list, `totals` has each list's true length by name, and
 * `nextOffset` is present while any list has more, so repeating the call pages them all.
 *
 * Arguments are checked here, not only at a tool's zod schema, so a caller that builds them itself
 * cannot loop or skip: `limit` must be an integer of at least 1 and `offset` an integer of at least
 * 0 (either may be left out), and anything else throws a RangeError naming the argument. The
 * default limit a tool passes is checked the same way. An offset past the end of a list is an
 * empty last page at the list's end, in both forms; in the multi-list form `page.offset` is the
 * offset asked for, since each list may end at a different place. `nextOffset`, when present, is
 * always greater than `offset`, so following it always moves on.
 */

import { z } from "zod";
import { limitArgument } from "../mcp/argument-vocabulary.js";

export interface PageArgs {
  limit?: number;
  offset?: number;
}

/**
 * The size a compact answer aims for, in bytes: 15 KB, the same in every tool (0.24.0, "One tool
 * contract"). A target the paged answers size their pages to; `detail: "full"` and a caller's own
 * size (targetBytes, limit) go beyond it.
 */
export const COMPACT_ANSWER_BYTES = 15 * 1024;

/**
 * The entries per list under which a default verify answer is too little of a page: it then counts
 * some of its explanation or leads instead of listing them, to give the lists the room (#2673).
 */
export const USEFUL_PAGE = 5;

/** The largest n from `min` to `max` that `fits`, or `min` when none does; `fits` holds up to some n and not past it. */
export function largestFitting(min: number, max: number, fits: (n: number) => boolean): number {
  if (max <= min) return min;
  if (fits(max)) return max;
  let low = min;
  let high = max - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Where a page sits in its list. `nextOffset` is absent when nothing is left. */
export interface Page {
  /** How many items the whole list has. */
  total: number;
  /** How many of them this result holds. */
  returned: number;
  offset: number;
  nextOffset?: number;
}

/** The `limit` and `offset` arguments of a tool that pages `what` (e.g. "errors"). */
export function pagingFields(what: string, defaultLimit: string) {
  return {
    limit: limitArgument(
      `The most ${what} to return in one call (default ${defaultLimit}). A page size, not a cut-off: the result ` +
        "gives the true total, and nextOffset when there are more."
    ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        `Skip this many ${what}: repeat the call with the same arguments and the previous result's nextOffset for ` +
          "the next page."
      ),
  };
}

/**
 * The limit and offset the arguments ask for, checked: a limit is an integer of at least 1, an
 * offset an integer of at least 0. Throws a RangeError for anything else.
 */
export function checkedPageArgs(args: PageArgs, defaultLimit: number): { limit: number; offset: number } {
  const limit = args.limit ?? defaultLimit;
  const offset = args.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `${args.limit === undefined ? "default limit" : "limit"} must be an integer of at least 1, got ${String(limit)}`
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`offset must be an integer of at least 0, got ${String(offset)}`);
  }
  return { limit, offset };
}

/**
 * The page of `all` the arguments ask for (`defaultLimit` items from the start when they don't
 * say). Throws a RangeError for a limit or offset that is not a valid one (see the file's header).
 */
export function pageOf<T>(all: readonly T[], args: PageArgs, defaultLimit: number): { items: T[]; page: Page } {
  const checked = checkedPageArgs(args, defaultLimit);
  const offset = Math.min(checked.offset, all.length);
  const items = all.slice(offset, offset + checked.limit);
  const end = offset + items.length;
  return {
    items,
    page: { total: all.length, returned: items.length, offset, ...(end < all.length ? { nextOffset: end } : {}) },
  };
}

/** What a default answer may weigh: it fits one tool result (0.24.0, the size-budget contract). */
export const DEFAULT_ANSWER_BYTES = 40 * 1024;

/** A page sized by bytes: the page, and whether the byte budget cut it shorter than `limit` or the list allowed. */
export interface BytePage<T> {
  items: T[];
  page: Page;
  /** The page holds fewer items than the list had left because the next one would pass the budget. */
  byteLimited: boolean;
}

/**
 * The page of `all` the arguments ask for, sized by bytes: from `offset`, as many items as weigh at
 * most `budget` bytes together (`size` says what one weighs), and at least one, so reading on always
 * moves on. A `limit` the caller gave is taken as given, never cut by the budget (the way a page
 * size is read in the list reads: any size is accepted); without one, the page ends at the budget.
 * The reads of whole elements and reports (model_show, codebase_verify) lower a `limit` that would
 * pass the client's limit, and say so (limitAsked, limitReduced).
 * `page` is as {@link pageOf}'s, so `nextOffset` names where the next page starts.
 */
export function pageWithinBytes<T>(
  all: readonly T[],
  args: PageArgs,
  budget: number,
  size: (item: T) => number
): BytePage<T> {
  const { offset: asked } = checkedPageArgs(args, 1);
  const offset = Math.min(asked, all.length);
  if (args.limit !== undefined) return { ...pageOf(all, args, args.limit), byteLimited: false };
  let bytes = 0;
  let end = offset;
  while (end < all.length) {
    const weight = size(all[end]);
    if (end > offset && bytes + weight > budget) break;
    bytes += weight;
    end++;
  }
  return {
    items: all.slice(offset, end),
    page: { total: all.length, returned: end - offset, offset, ...(end < all.length ? { nextOffset: end } : {}) },
    byteLimited: end < all.length,
  };
}

/** The whole list as one page: for a caller that asked for everything. */
export function wholePage<T>(all: readonly T[]): { items: T[]; page: Page } {
  return { items: [...all], page: { total: all.length, returned: all.length, offset: 0 } };
}

/**
 * One line naming the call that returns the next page, or undefined when this page is the last.
 * Given the caller's arguments, it names that call exactly (`nextPageCall`); without them, it says
 * to repeat the call with the next offset.
 */
export function nextPageHint(tool: string, noun: string, page: Page, args?: Record<string, unknown>): string | undefined {
  if (page.nextOffset === undefined) return undefined;
  const left = page.total - page.nextOffset;
  const head = `${page.returned} of ${page.total} ${noun} returned (from ${page.offset}); ${left} more: `;
  return args
    ? `${head}next page: ${nextPageCall(tool, args, page.nextOffset)}.`
    : `${head}call ${tool} again with the same arguments and offset: ${page.nextOffset}.`;
}

/**
 * The exact call that returns the next page: `tool {"…the caller's arguments…","offset":n}`. The
 * arguments are the caller's own, so filters and page size carry over; undefined ones and those
 * named in `omit` (an older offset name, say) are left out, and `offset` is set to `nextOffset`.
 */
export function nextPageCall(
  tool: string,
  args: Record<string, unknown>,
  nextOffset: number,
  omit: readonly string[] = []
): string {
  const kept = Object.entries(args).filter(([key, value]) => value !== undefined && key !== "offset" && !omit.includes(key));
  return `${tool} ${JSON.stringify({ ...Object.fromEntries(kept), offset: nextOffset })}`;
}

/** Where a page sits in several lists paged together. `nextOffset` is absent when none has more. */
export interface ListsPage {
  offset: number;
  /** Each list's true length, by the name it was cut under. */
  totals: Record<string, number>;
  nextOffset?: number;
}

/**
 * Pages several lists of one result with the same limit and offset: `cut` returns a list's page and
 * records its total, and `page` describes them all once every list has been cut.
 */
export function listsPager(
  args: PageArgs,
  defaultLimit: number
): { cut<T>(name: string, list: readonly T[]): T[]; page(): ListsPage } {
  // Checked once, up front, so a bad argument throws even when no list is cut.
  const checked = checkedPageArgs(args, defaultLimit);
  const totals: Record<string, number> = {};
  let nextOffset: number | undefined;
  return {
    cut<T>(name: string, list: readonly T[]): T[] {
      const { items, page } = pageOf(list, checked, defaultLimit);
      totals[name] = page.total;
      if (page.nextOffset !== undefined) nextOffset = page.nextOffset;
      return items;
    },
    page: () => ({ offset: checked.offset, totals, ...(nextOffset !== undefined ? { nextOffset } : {}) }),
  };
}
